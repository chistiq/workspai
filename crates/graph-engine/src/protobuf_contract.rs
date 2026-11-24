//! Bounded Protobuf source topology parser and compact fact projector.
//! The host owns file I/O and lifecycle reporting only.

use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRING_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};

const MAX_SOURCE_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOKENS: usize = 1_000_000;
const MAX_DECLARATIONS: usize = 100_000;
const MAX_NESTING: usize = 4096;
const MAX_OUTPUT_BYTES: usize = crate::compose::MAX_COMPACT_INPUT_BYTES;
const IDENTITY_SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    Word(String),
    Quoted(String),
    Symbol(char),
}

fn tokenize(source: &str) -> Result<Vec<Token>, &'static str> {
    let bytes = source.as_bytes();
    let mut tokens = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let byte = bytes[at];
        if byte.is_ascii_whitespace() {
            at += 1;
            continue;
        }
        if byte == b'/' && bytes.get(at + 1) == Some(&b'/') {
            at += 2;
            while at < bytes.len() && !matches!(bytes[at], b'\r' | b'\n') {
                at += 1;
            }
            continue;
        }
        if byte == b'/' && bytes.get(at + 1) == Some(&b'*') {
            at += 2;
            let mut closed = false;
            while at + 1 < bytes.len() {
                if bytes[at] == b'*' && bytes[at + 1] == b'/' {
                    at += 2;
                    closed = true;
                    break;
                }
                at += 1;
            }
            if !closed {
                return Err("unterminated-comment");
            }
            continue;
        }
        if byte == b'"' {
            at += 1;
            let mut value = String::new();
            let mut closed = false;
            while at < bytes.len() {
                match bytes[at] {
                    b'\\' => {
                        at += 1;
                        let escaped = *bytes.get(at).ok_or("unterminated-string")?;
                        value.push('\\');
                        if escaped.is_ascii() {
                            value.push(escaped as char);
                            at += 1;
                        } else {
                            let rest =
                                std::str::from_utf8(&bytes[at..]).map_err(|_| "invalid-utf8")?;
                            let ch = rest.chars().next().ok_or("invalid-utf8")?;
                            value.push(ch);
                            at += ch.len_utf8();
                        }
                    }
                    b'"' => {
                        at += 1;
                        closed = true;
                        break;
                    }
                    byte if byte.is_ascii() => {
                        value.push(byte as char);
                        at += 1;
                    }
                    _ => {
                        let rest = std::str::from_utf8(&bytes[at..]).map_err(|_| "invalid-utf8")?;
                        let ch = rest.chars().next().ok_or("invalid-utf8")?;
                        value.push(ch);
                        at += ch.len_utf8();
                    }
                }
            }
            if !closed {
                return Err("unterminated-string");
            }
            tokens.push(Token::Quoted(value));
        } else if b"{}();.=<>[]".contains(&byte) {
            tokens.push(Token::Symbol(byte as char));
            at += 1;
        } else {
            let start = at;
            while at < bytes.len()
                && !bytes[at].is_ascii_whitespace()
                && !b"{}();.=<>[]\"".contains(&bytes[at])
            {
                if bytes[at] == b'/' && matches!(bytes.get(at + 1), Some(b'/') | Some(b'*')) {
                    break;
                }
                at += 1;
            }
            if at == start {
                return Err("invalid-token");
            }
            let word = std::str::from_utf8(&bytes[start..at]).map_err(|_| "invalid-utf8")?;
            tokens.push(Token::Word(word.to_owned()));
        }
        if tokens.len() > MAX_TOKENS {
            return Err("token-limit");
        }
    }
    Ok(tokens)
}

fn ident(value: &str) -> bool {
    let mut chars = value.chars();
    chars
        .next()
        .is_some_and(|ch| ch == '_' || ch.is_ascii_alphabetic())
        && chars.all(|ch| ch == '_' || ch.is_ascii_alphanumeric())
}

fn qualified(tokens: &[Token], at: &mut usize) -> Result<String, &'static str> {
    let Some(Token::Word(first)) = tokens.get(*at) else {
        return Err("expected-identifier");
    };
    if !ident(first) {
        return Err("invalid-identifier");
    }
    let mut value = first.clone();
    *at += 1;
    while tokens.get(*at) == Some(&Token::Symbol('.')) {
        *at += 1;
        let Some(Token::Word(part)) = tokens.get(*at) else {
            return Err("expected-qualified-identifier");
        };
        if !ident(part) {
            return Err("invalid-qualified-identifier");
        }
        value.push('.');
        value.push_str(part);
        *at += 1;
    }
    Ok(value)
}

fn put_word(out: &mut Vec<u8>, value: usize) -> Result<(), &'static str> {
    out.extend_from_slice(
        &u32::try_from(value)
            .map_err(|_| "output-limit")?
            .to_le_bytes(),
    );
    Ok(())
}

fn put_string(out: &mut Vec<u8>, value: &str) -> Result<(), &'static str> {
    put_word(out, value.len())?;
    out.extend_from_slice(value.as_bytes());
    Ok(())
}

/// PBF1: optional package string; imports; schema names; services and sorted rpc methods.
pub fn parse(source: &[u8]) -> Result<Vec<u8>, &'static str> {
    if source.len() > MAX_SOURCE_BYTES {
        return Err("source-limit");
    }
    let source = std::str::from_utf8(source).map_err(|_| "invalid-utf8")?;
    let tokens = tokenize(source)?;
    let mut package = None;
    let mut imports = Vec::new();
    let mut schemas = Vec::new();
    let mut services = Vec::<(String, Vec<String>)>::new();
    let mut brace_depth = 0usize;
    let mut at = 0usize;
    while at < tokens.len() {
        match tokens.get(at) {
            Some(Token::Symbol('{')) => {
                brace_depth = brace_depth.checked_add(1).ok_or("nesting-limit")?;
                if brace_depth > MAX_NESTING {
                    return Err("nesting-limit");
                }
                at += 1;
            }
            Some(Token::Symbol('}')) => {
                brace_depth = brace_depth.checked_sub(1).ok_or("unbalanced-brace")?;
                at += 1;
            }
            Some(Token::Word(word)) if word == "package" && brace_depth == 0 => {
                at += 1;
                let parsed = qualified(&tokens, &mut at)?;
                if tokens.get(at) != Some(&Token::Symbol(';')) || package.is_some() {
                    return Err("invalid-package");
                }
                package = Some(parsed);
                at += 1;
            }
            Some(Token::Word(word)) if word == "import" && brace_depth == 0 => {
                at += 1;
                if matches!(tokens.get(at), Some(Token::Word(mode)) if mode == "public" || mode == "weak")
                {
                    at += 1;
                }
                let Some(Token::Quoted(import)) = tokens.get(at) else {
                    return Err("invalid-import");
                };
                if import.is_empty() {
                    return Err("empty-import");
                }
                imports.push(import.clone());
                at += 1;
                if tokens.get(at) != Some(&Token::Symbol(';')) {
                    return Err("invalid-import");
                }
                at += 1;
            }
            Some(Token::Word(word)) if word == "message" || word == "enum" => {
                // Keywords may be field names inside a message. A declaration
                // has a separate name followed by a body; fields do not.
                if brace_depth > 0
                    && !matches!(
                        (tokens.get(at + 1), tokens.get(at + 2)),
                        (Some(Token::Word(_)), Some(Token::Symbol('{')))
                    )
                {
                    at += 1;
                    continue;
                }
                at += 1;
                let Some(Token::Word(name)) = tokens.get(at) else {
                    return Err("invalid-schema");
                };
                if !ident(name) {
                    return Err("invalid-schema");
                }
                schemas.push(name.clone());
                at += 1;
                if tokens.get(at) != Some(&Token::Symbol('{')) {
                    return Err("invalid-schema-body");
                }
                at += 1;
                brace_depth = brace_depth.checked_add(1).ok_or("nesting-limit")?;
                if brace_depth > MAX_NESTING {
                    return Err("nesting-limit");
                }
            }
            Some(Token::Word(word)) if word == "service" && brace_depth == 0 => {
                at += 1;
                let Some(Token::Word(name)) = tokens.get(at) else {
                    return Err("invalid-service");
                };
                if !ident(name) {
                    return Err("invalid-service");
                }
                let name = name.clone();
                at += 1;
                if tokens.get(at) != Some(&Token::Symbol('{')) {
                    return Err("invalid-service-body");
                }
                at += 1;
                let mut depth = 1usize;
                let mut methods = Vec::new();
                while at < tokens.len() && depth > 0 {
                    if tokens.get(at) == Some(&Token::Symbol('{')) {
                        depth += 1;
                        if depth > MAX_NESTING {
                            return Err("nesting-limit");
                        }
                        at += 1;
                        continue;
                    }
                    if tokens.get(at) == Some(&Token::Symbol('}')) {
                        depth -= 1;
                        at += 1;
                        continue;
                    }
                    if depth == 1 && tokens.get(at) == Some(&Token::Word("rpc".into())) {
                        at += 1;
                        let Some(Token::Word(method)) = tokens.get(at) else {
                            return Err("invalid-rpc");
                        };
                        if !ident(method) {
                            return Err("invalid-rpc");
                        }
                        methods.push(method.clone());
                        at += 1;
                        if tokens.get(at) != Some(&Token::Symbol('(')) {
                            return Err("invalid-rpc-signature");
                        }
                    } else {
                        at += 1;
                    }
                }
                if depth != 0 {
                    return Err("unbalanced-service");
                }
                methods.sort();
                methods.dedup();
                services.push((name, methods));
            }
            _ => {
                at += 1;
            }
        }
        if imports.len() + schemas.len() + services.len() > MAX_DECLARATIONS {
            return Err("declaration-limit");
        }
    }
    if brace_depth != 0 {
        return Err("unbalanced-brace");
    }
    imports.sort();
    imports.dedup();
    schemas.sort();
    schemas.dedup();
    services.sort_by(|a, b| a.0.cmp(&b.0));
    let mut size = 4usize + 4 + package.as_ref().map_or(0, |value| 4 + value.len()) + 4 + 4 + 4;
    for value in imports.iter().chain(schemas.iter()) {
        size = size.checked_add(4 + value.len()).ok_or("output-limit")?;
    }
    for (name, methods) in &services {
        size = size.checked_add(8 + name.len()).ok_or("output-limit")?;
        for method in methods {
            size = size.checked_add(4 + method.len()).ok_or("output-limit")?;
        }
    }
    if size > MAX_OUTPUT_BYTES {
        return Err("output-limit");
    }
    let mut out = Vec::with_capacity(size);
    out.extend_from_slice(b"PBF1");
    out.push(u8::from(package.is_some()));
    out.extend_from_slice(&[0, 0, 0]);
    if let Some(package) = package {
        put_string(&mut out, &package)?;
    }
    put_word(&mut out, imports.len())?;
    for value in &imports {
        put_string(&mut out, value)?;
    }
    put_word(&mut out, schemas.len())?;
    for value in &schemas {
        put_string(&mut out, value)?;
    }
    put_word(&mut out, services.len())?;
    for (name, methods) in &services {
        put_string(&mut out, name)?;
        put_word(&mut out, methods.len())?;
        for method in methods {
            put_string(&mut out, method)?;
        }
    }
    debug_assert_eq!(out.len(), size);
    Ok(out)
}

struct Entity {
    id: String,
    kind: String,
}

impl Entity {
    fn reference<'a>(&'a self, scope: &'a str) -> CompactEntityRef<'a> {
        CompactEntityRef {
            id: &self.id,
            kind: &self.kind,
            identity_scheme_json: IDENTITY_SCHEME,
            scope_json: scope,
        }
    }
}

fn entity(namespace: &str, kind: &str, locator: &str) -> Result<Entity, ComposeError> {
    let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
        return Err(ComposeError::Invalid);
    };
    Ok(Entity {
        id,
        kind: kind.to_owned(),
    })
}

fn put_projection_string(out: &mut Vec<u8>, value: &str) -> Result<(), ComposeError> {
    if value.len() > MAX_COMPACT_STRING_BYTES {
        return Err(ComposeError::Limit);
    }
    let length = u32::try_from(value.len()).map_err(|_| ComposeError::Limit)?;
    let next = out
        .len()
        .checked_add(4 + value.len())
        .filter(|next| *next <= MAX_COMPACT_INPUT_BYTES)
        .ok_or(ComposeError::Limit)?;
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(value.as_bytes());
    debug_assert_eq!(out.len(), next);
    Ok(())
}

/// PBR1: fact IDs followed by the authoritative compact WGF1 batch.
#[allow(clippy::too_many_arguments)]
pub fn project(
    source: &[u8],
    locator: &str,
    scope_json: &str,
    provider_id: &str,
    provider_version: &str,
    digest_algorithm: &str,
    digest_value: &str,
    digest_json: &str,
    input_index: u32,
    remaining: u32,
) -> Result<Vec<u8>, ComposeError> {
    crate::json_strict::validate_object_fragment(scope_json)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    if remaining == 0 || remaining > 500_000 {
        return Err(ComposeError::Limit);
    }
    let plan = parse(source).map_err(|_| ComposeError::Invalid)?;
    let mut at = 4usize;
    let has_package = *plan.get(at).ok_or(ComposeError::Truncated)?;
    at += 4;
    let read_word = |bytes: &[u8], cursor: &mut usize| -> Result<usize, ComposeError> {
        let end = cursor.checked_add(4).ok_or(ComposeError::Limit)?;
        let word: [u8; 4] = bytes
            .get(*cursor..end)
            .ok_or(ComposeError::Truncated)?
            .try_into()
            .map_err(|_| ComposeError::Truncated)?;
        *cursor = end;
        Ok(u32::from_le_bytes(word) as usize)
    };
    let read_string = |bytes: &[u8], cursor: &mut usize| -> Result<String, ComposeError> {
        let length = read_word(bytes, cursor)?;
        if length > MAX_COMPACT_STRING_BYTES {
            return Err(ComposeError::Limit);
        }
        let end = cursor.checked_add(length).ok_or(ComposeError::Limit)?;
        let value = std::str::from_utf8(bytes.get(*cursor..end).ok_or(ComposeError::Truncated)?)
            .map_err(|_| ComposeError::Invalid)?
            .to_owned();
        *cursor = end;
        Ok(value)
    };
    let package = if has_package == 1 {
        Some(read_string(&plan, &mut at)?)
    } else if has_package == 0 {
        None
    } else {
        return Err(ComposeError::Invalid);
    };
    let imports_count = read_word(&plan, &mut at)?;
    let mut imports = Vec::with_capacity(imports_count);
    for _ in 0..imports_count {
        imports.push(read_string(&plan, &mut at)?);
    }
    let schemas_count = read_word(&plan, &mut at)?;
    let mut schemas = Vec::with_capacity(schemas_count);
    for _ in 0..schemas_count {
        schemas.push(read_string(&plan, &mut at)?);
    }
    let services_count = read_word(&plan, &mut at)?;
    let mut services = Vec::with_capacity(services_count);
    for _ in 0..services_count {
        let name = read_string(&plan, &mut at)?;
        let method_count = read_word(&plan, &mut at)?;
        let mut methods = Vec::with_capacity(method_count);
        for _ in 0..method_count {
            methods.push(read_string(&plan, &mut at)?);
        }
        services.push((name, methods));
    }
    if at != plan.len() {
        return Err(ComposeError::Invalid);
    }

    struct Row {
        fact_id: String,
        fact_type: &'static str,
        predicate: &'static str,
        subject: Entity,
        object: Entity,
    }
    let repository = entity("workspai", "repository", ".")?;
    let contract = entity("repository-contract", "contract", locator)?;
    let mut rows = Vec::new();
    let mut add = |fact_type: &'static str,
                   predicate: &'static str,
                   subject: &Entity,
                   object: Entity|
     -> Result<(), ComposeError> {
        if rows.len() >= remaining as usize || rows.len() >= 500_000 {
            return Err(ComposeError::Limit);
        }
        let index = rows.len();
        rows.push(Row {
            fact_id: format!("fact:protobuf:{input_index:08}:{index:08}:{digest_value}"),
            fact_type,
            predicate,
            subject: Entity {
                id: subject.id.clone(),
                kind: subject.kind.clone(),
            },
            object,
        });
        Ok(())
    };
    add(
        "contract.protobuf",
        "declares",
        &repository,
        Entity {
            id: contract.id.clone(),
            kind: contract.kind.clone(),
        },
    )?;
    for imported in imports {
        add(
            "contract.protobuf-import",
            "requires",
            &contract,
            entity("repository-contract", "contract", &imported)?,
        )?;
    }
    for schema_name in schemas {
        let qualified = package
            .as_ref()
            .map_or(schema_name.clone(), |p| format!("{p}.{schema_name}"));
        let schema = entity("protobuf-schema", "schema", &qualified)?;
        add(
            "contract.protobuf-schema",
            "declares",
            &contract,
            Entity {
                id: schema.id.clone(),
                kind: schema.kind.clone(),
            },
        )?;
        add("contract.protobuf-schema", "contains", &repository, schema)?;
    }
    for (service_name, methods) in services {
        let qualified = package
            .as_ref()
            .map_or(service_name.clone(), |p| format!("{p}.{service_name}"));
        let service = entity("protobuf-service", "service", &qualified)?;
        add(
            "contract.protobuf-service",
            "contains",
            &repository,
            Entity {
                id: service.id.clone(),
                kind: service.kind.clone(),
            },
        )?;
        add(
            "contract.protobuf-service",
            "implements",
            &service,
            Entity {
                id: contract.id.clone(),
                kind: contract.kind.clone(),
            },
        )?;
        for method in methods {
            add(
                "contract.protobuf-rpc",
                "exposes",
                &service,
                entity("protobuf-rpc", "endpoint", &format!("{qualified}/{method}"))?,
            )?;
        }
    }

    let evidence = format!("evidence:protobuf:{input_index:08}");
    let compact_rows = rows
        .iter()
        .map(|row| ObservedEdgeCompactRow {
            semantics: Some((row.fact_type, row.predicate)),
            fact_id: &row.fact_id,
            evidence_id: &evidence,
            locator,
            digest_algorithm,
            digest_value,
            input_digest_json: digest_json,
            object: row.object.reference(scope_json),
            extension: None,
            second_extension: None,
        })
        .collect::<Vec<_>>();
    let subjects = rows
        .iter()
        .map(|row| row.subject.reference(scope_json))
        .collect::<Vec<_>>();
    let compact = encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: repository.reference(scope_json),
            scope_json,
            provider_id,
            provider_version,
            fact_type: "contract.protobuf",
            predicate: "contains",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &compact_rows,
        },
        &subjects,
        "contract-declaration",
        &["input-change", "deletion", "provider-change"],
    )?;
    let total = 12usize
        .checked_add(
            rows.iter()
                .try_fold(0usize, |sum, row| sum.checked_add(4 + row.fact_id.len()))
                .ok_or(ComposeError::Limit)?,
        )
        .and_then(|sum| sum.checked_add(compact.len()))
        .filter(|sum| *sum <= MAX_COMPACT_INPUT_BYTES)
        .ok_or(ComposeError::Limit)?;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(b"PBR1");
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    for row in &rows {
        put_projection_string(&mut out, &row.fact_id)?;
    }
    out.extend_from_slice(&(compact.len() as u32).to_le_bytes());
    out.extend_from_slice(&compact);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn field_keyword_names_do_not_become_declarations() {
        let source = br#"syntax = "proto3"; package grpc.health.v1;
          message Request { string service = 1; string message = 2; string enum = 3; }
          message Response { enum State { UNKNOWN = 0; } State status = 1; }
          service Health { rpc Check(Request) returns(Response); }"#;
        let bytes = parse(source).unwrap();
        assert!(bytes.windows(6).any(|s| s == b"Health"));
        assert!(bytes.windows(5).any(|s| s == b"State"));
    }
    #[test]
    fn extracts_import_schema_service_and_nested_rpc() {
        let bytes = parse(br#"syntax = "proto3"; package demo.v1; import public "common.proto"; message Outer { message Inner {} } enum State { UNKNOWN = 0; } service Greeter { rpc Hello (Request) returns (Reply) { option (x) = { a: 1 }; } }"#).unwrap();
        assert_eq!(&bytes[..4], b"PBF1");
        assert!(bytes
            .windows(b"common.proto".len())
            .any(|part| part == b"common.proto"));
        assert!(bytes.windows(b"Inner".len()).any(|part| part == b"Inner"));
        assert!(bytes.windows(b"Hello".len()).any(|part| part == b"Hello"));
    }
    #[test]
    fn comments_do_not_create_semantics_and_bad_frames_fail_closed() {
        assert!(parse(b"// service Fake { rpc Nope (X) }\nmessage Real {}\n").is_ok());
        assert_eq!(parse(b"message Broken {").unwrap_err(), "unbalanced-brace");
        assert_eq!(parse(&[0xff]).unwrap_err(), "invalid-utf8");
    }

    #[test]
    fn projection_emits_identity_and_wgf_without_host_fact_construction() {
        let digest = "ab".repeat(32);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let output = project(
            b"package demo.v1; import \"common.proto\"; message Request {} service Greeter { rpc Hello (Request) returns (Reply) {} }",
            "api/service.proto",
            r#"{"kind":"project"}"#,
            "protobuf",
            "0.1.0-candidate",
            "sha256",
            &digest,
            &digest_json,
            3,
            100,
        )
        .unwrap();
        assert_eq!(&output[..4], b"PBR1");
        let count = u32::from_le_bytes(output[4..8].try_into().unwrap()) as usize;
        assert_eq!(count, 7);
        let mut at = 8usize;
        for _ in 0..count {
            let length = u32::from_le_bytes(output[at..at + 4].try_into().unwrap()) as usize;
            at += 4;
            assert!(!std::str::from_utf8(&output[at..at + length])
                .unwrap()
                .is_empty());
            at += length;
        }
        let compact_len = u32::from_le_bytes(output[at..at + 4].try_into().unwrap()) as usize;
        at += 4;
        assert_eq!(at + compact_len, output.len());
        assert_eq!(
            crate::compose::compact_batch_fact_count(&output[at..]),
            Ok(count as u32)
        );
    }
}
