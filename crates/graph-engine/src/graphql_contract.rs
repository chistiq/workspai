//! Bounded GraphQL definition scan and compact product projection.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRING_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;

const MAX_SOURCE_BYTES: usize = 4 * 1024 * 1024;
const MAX_DEFINITIONS: usize = 50_000;
const IDENTITY_SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

#[derive(Clone, Debug, Eq, PartialEq)]
struct Definition {
    kind: String,
    name: String,
    line: u32,
    extended: bool,
}

fn put_string(out: &mut Vec<u8>, value: &str) -> Result<(), ComposeError> {
    if value.len() > MAX_COMPACT_STRING_BYTES {
        return Err(ComposeError::Limit);
    }
    let next = out
        .len()
        .checked_add(4 + value.len())
        .ok_or(ComposeError::Limit)?;
    if next > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    out.extend_from_slice(&(value.len() as u32).to_le_bytes());
    out.extend_from_slice(value.as_bytes());
    Ok(())
}

fn get_word(bytes: &[u8], at: &mut usize) -> Result<u32, ComposeError> {
    let end = at.checked_add(4).ok_or(ComposeError::Limit)?;
    let value: [u8; 4] = bytes
        .get(*at..end)
        .ok_or(ComposeError::Truncated)?
        .try_into()
        .map_err(|_| ComposeError::Truncated)?;
    *at = end;
    Ok(u32::from_le_bytes(value))
}

fn get_string(bytes: &[u8], at: &mut usize) -> Result<String, ComposeError> {
    let length = get_word(bytes, at)? as usize;
    if length > MAX_COMPACT_STRING_BYTES {
        return Err(ComposeError::Limit);
    }
    let end = at.checked_add(length).ok_or(ComposeError::Limit)?;
    let value = std::str::from_utf8(bytes.get(*at..end).ok_or(ComposeError::Truncated)?)
        .map_err(|_| ComposeError::Invalid)?
        .to_owned();
    *at = end;
    Ok(value)
}

fn without_block_strings(source: &str) -> Result<String, ComposeError> {
    let triple = Regex::new(r#"(?s)""".*?""""#).map_err(|_| ComposeError::Invalid)?;
    Ok(triple
        .replace_all(source, |captures: &regex::Captures<'_>| {
            captures[0]
                .chars()
                .map(|ch| if ch == '\n' || ch == '\r' { ch } else { ' ' })
                .collect::<String>()
        })
        .into_owned())
}

fn definitions(source: &str) -> Result<Vec<Definition>, ComposeError> {
    let stripped = without_block_strings(source)?;
    let pattern = Regex::new(r"(?m)^(extend\s+)?(schema|scalar|type|interface|union|enum|input|directive|query|mutation|subscription|fragment)\b(?:\s+([A-Za-z_][A-Za-z0-9_]*))?")
        .map_err(|_| ComposeError::Invalid)?;
    let mut result = Vec::new();
    for captures in pattern.captures_iter(&stripped) {
        let whole = captures.get(0).ok_or(ComposeError::Invalid)?;
        let kind = captures.get(2).ok_or(ComposeError::Invalid)?.as_str();
        let name = captures
            .get(3)
            .map(|m| m.as_str().to_owned())
            .unwrap_or_else(|| {
                if kind == "schema" {
                    "schema".to_owned()
                } else {
                    format!(
                        "anonymous-{}",
                        stripped[..whole.start()]
                            .bytes()
                            .filter(|b| *b == b'\n')
                            .count()
                            + 1
                    )
                }
            });
        let line = stripped[..whole.start()]
            .bytes()
            .filter(|b| *b == b'\n')
            .count()
            + 1;
        result.push(Definition {
            kind: kind.to_owned(),
            name,
            line: u32::try_from(line).map_err(|_| ComposeError::Limit)?,
            extended: captures.get(1).is_some(),
        });
        if result.len() > MAX_DEFINITIONS {
            return Err(ComposeError::Limit);
        }
    }
    Ok(result)
}

/// GQL1 bounded scan plan; Rust remains the semantic parser.
pub fn parse(source: &[u8]) -> Result<Vec<u8>, ComposeError> {
    if source.len() > MAX_SOURCE_BYTES {
        return Err(ComposeError::Limit);
    }
    let source = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let defs = definitions(source)?;
    let mut out = b"GQL1".to_vec();
    out.extend_from_slice(&(defs.len() as u32).to_le_bytes());
    for definition in defs {
        put_string(&mut out, &definition.kind)?;
        put_string(&mut out, &definition.name)?;
        out.extend_from_slice(&definition.line.to_le_bytes());
        out.extend_from_slice(&u32::from(definition.extended).to_le_bytes());
    }
    Ok(out)
}

fn decode_plan(bytes: &[u8]) -> Result<Vec<Definition>, ComposeError> {
    if bytes.len() > MAX_COMPACT_INPUT_BYTES || bytes.get(..4) != Some(b"GQL1") {
        return Err(ComposeError::Invalid);
    }
    let mut at = 4;
    let count = get_word(bytes, &mut at)? as usize;
    if count > MAX_DEFINITIONS || count > bytes.len().saturating_sub(at) / 16 {
        return Err(ComposeError::Limit);
    }
    let mut defs = Vec::with_capacity(count);
    for _ in 0..count {
        let kind = get_string(bytes, &mut at)?;
        if !matches!(
            kind.as_str(),
            "schema"
                | "scalar"
                | "type"
                | "interface"
                | "union"
                | "enum"
                | "input"
                | "directive"
                | "query"
                | "mutation"
                | "subscription"
                | "fragment"
        ) {
            return Err(ComposeError::Invalid);
        }
        let name = get_string(bytes, &mut at)?;
        if name.is_empty() {
            return Err(ComposeError::Invalid);
        }
        let line = get_word(bytes, &mut at)?;
        let extended = get_word(bytes, &mut at)?;
        if line == 0 || extended > 1 {
            return Err(ComposeError::Invalid);
        }
        defs.push(Definition {
            kind,
            name,
            line,
            extended: extended != 0,
        });
    }
    if at != bytes.len() {
        return Err(ComposeError::Invalid);
    }
    Ok(defs)
}

struct Entity {
    id: String,
    kind: String,
    scope: String,
}
impl Entity {
    fn reference(&self) -> CompactEntityRef<'_> {
        CompactEntityRef {
            id: &self.id,
            kind: &self.kind,
            identity_scheme_json: IDENTITY_SCHEME,
            scope_json: &self.scope,
        }
    }
}
fn entity(namespace: &str, kind: &str, locator: &str, scope: &str) -> Result<Entity, ComposeError> {
    let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
        return Err(ComposeError::Invalid);
    };
    Ok(Entity {
        id,
        kind: kind.to_owned(),
        scope: scope.to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn project(
    plan: &[u8],
    locator: &str,
    scope: &str,
    provider: &str,
    version: &str,
    algorithm: &str,
    digest: &str,
    digest_json: &str,
    input_index: u32,
    remaining: u32,
) -> Result<Vec<u8>, ComposeError> {
    let defs = decode_plan(plan)?;
    crate::json_strict::validate_object_fragment(scope)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    if remaining == 0 || remaining > 250_000 {
        return Err(ComposeError::Limit);
    }
    let repository = entity("workspai", "repository", ".", scope)?;
    let file = entity("workspai", "file", locator, scope)?;
    let api_needed = defs.iter().any(|d| {
        !d.extended
            && (d.kind == "schema"
                || (d.kind == "type"
                    && matches!(d.name.as_str(), "Query" | "Mutation" | "Subscription")))
    });
    let api = if api_needed {
        Some(entity("graphql", "api", "api", scope)?)
    } else {
        None
    };
    struct Row {
        fact_id: String,
        fact_type: String,
        predicate: String,
        subject: Entity,
        object: Entity,
    }
    let mut rows = Vec::new();
    let evidence = format!("evidence:graphql:{input_index:08}");
    let mut add =
        |fact_id: String, fact_type: &str, predicate: &str, subject: &Entity, object: Entity| {
            rows.push(Row {
                fact_id,
                fact_type: fact_type.to_owned(),
                predicate: predicate.to_owned(),
                subject: Entity {
                    id: subject.id.clone(),
                    kind: subject.kind.clone(),
                    scope: scope.to_owned(),
                },
                object,
            });
        };
    add(
        format!("fact:graphql-file:{input_index:08}:{digest}"),
        "contract.graphql-schema",
        "contains",
        &repository,
        Entity {
            id: file.id.clone(),
            kind: file.kind.clone(),
            scope: scope.to_owned(),
        },
    );
    if let Some(api) = api.as_ref() {
        add(
            format!("fact:graphql-api:{input_index:08}:{digest}"),
            "contract.graphql-schema",
            "exposes",
            &repository,
            Entity {
                id: api.id.clone(),
                kind: api.kind.clone(),
                scope: scope.to_owned(),
            },
        );
    }
    for (index, definition) in defs.iter().enumerate() {
        let (namespace, kind, fact_type, prefix) = match definition.kind.as_str() {
            "schema" | "scalar" | "type" | "interface" | "union" | "enum" | "input"
            | "directive" => (
                "graphql",
                "schema",
                "contract.graphql-schema",
                "fact:graphql-schema",
            ),
            "query" | "mutation" | "subscription" | "fragment" => (
                "graphql",
                "symbol",
                "contract.graphql-operation",
                "fact:graphql-op",
            ),
            _ => return Err(ComposeError::Invalid),
        };
        if matches!(
            definition.kind.as_str(),
            "query" | "mutation" | "subscription" | "fragment"
        ) {
            let object = entity(
                namespace,
                kind,
                &format!("{locator}:{}:{}", definition.kind, definition.name),
                scope,
            )?;
            add(
                format!("{prefix}:{input_index:08}:{index:08}:{digest}"),
                fact_type,
                "defines",
                &file,
                Entity {
                    id: object.id.clone(),
                    kind: object.kind.clone(),
                    scope: scope.to_owned(),
                },
            );
            if let Some(api) = api.as_ref() {
                add(
                    format!("fact:graphql-consume:{input_index:08}:{index:08}:{digest}"),
                    fact_type,
                    "consumes",
                    &object,
                    Entity {
                        id: api.id.clone(),
                        kind: api.kind.clone(),
                        scope: scope.to_owned(),
                    },
                );
            }
        } else {
            let object = entity(
                namespace,
                kind,
                &format!("{locator}:{}:{}", definition.kind, definition.name),
                scope,
            )?;
            add(
                format!("{prefix}:{input_index:08}:{index:08}:{digest}"),
                fact_type,
                "defines",
                &file,
                object,
            );
        }
    }
    if rows.len() > remaining as usize {
        return Err(ComposeError::Limit);
    }
    let compact_rows = rows
        .iter()
        .map(|r| ObservedEdgeCompactRow {
            semantics: Some((&r.fact_type, &r.predicate)),
            fact_id: &r.fact_id,
            evidence_id: &evidence,
            locator,
            digest_algorithm: algorithm,
            digest_value: digest,
            input_digest_json: digest_json,
            object: r.object.reference(),
            extension: None,
            second_extension: None,
        })
        .collect::<Vec<_>>();
    let subjects = rows
        .iter()
        .map(|r| r.subject.reference())
        .collect::<Vec<_>>();
    let compact = encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: repository.reference(),
            scope_json: scope,
            provider_id: provider,
            provider_version: version,
            fact_type: "contract.graphql-schema",
            predicate: "contains",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &compact_rows,
        },
        &subjects,
        "contract-declaration",
        &["input-change", "deletion"],
    )?;
    if compact.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut out = b"GQR1".to_vec();
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    for row in &rows {
        put_string(&mut out, &row.fact_id)?;
    }
    out.extend_from_slice(&(compact.len() as u32).to_le_bytes());
    out.extend_from_slice(&compact);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scans_definitions_and_ignores_descriptions() {
        let plan = parse(
            b"\"\"\"\ntype Fake { x: String }\n\"\"\"\ntype Query { x: String }\nquery load { x }",
        )
        .unwrap();
        let defs = decode_plan(&plan).unwrap();
        assert_eq!(
            defs.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
            ["Query", "load"]
        );
        assert!(defs.iter().all(|d| d.line >= 4));
    }
    #[test]
    fn malformed_utf8_and_forged_plan_reject() {
        assert_eq!(parse(&[0xff]), Err(ComposeError::Invalid));
        assert_eq!(decode_plan(b"GQL1\0\0\0\0tail"), Err(ComposeError::Invalid));
    }
    #[test]
    fn compact_projection_emits_native_api_and_consumption_edges() {
        let plan = parse(b"type Query { ok: Boolean }\nquery Read { ok }").unwrap();
        let digest = "ab".repeat(32);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let output = project(
            &plan,
            "schema.graphql",
            r#"{"kind":"project"}"#,
            "graphql",
            "0.1",
            "sha256",
            &digest,
            &digest_json,
            0,
            10,
        )
        .unwrap();
        assert_eq!(&output[..4], b"GQR1");
        let count = u32::from_le_bytes(output[4..8].try_into().unwrap()) as usize;
        assert_eq!(count, 5);
        let mut at = 8;
        for _ in 0..count {
            assert!(!get_string(&output, &mut at).unwrap().is_empty());
        }
        let compact_len = get_word(&output, &mut at).unwrap() as usize;
        assert_eq!(compact_len + at, output.len());
        assert_eq!(
            crate::compose::compact_batch_fact_count(&output[at..]),
            Ok(5)
        );
    }
}
