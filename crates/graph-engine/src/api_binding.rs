//! Bounded API handler discovery for OpenAPI operation identifiers.
//! The host supplies the already-admitted operation summaries; source scanning
//! and routed-handler semantics stay in the engine.

use crate::extract::{self, DeclarationKind, Language};
use crate::matrix_lex::{scan_matrix_lex, MatrixLexSink};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, uri_encode, IdentityResult};
use regex::Regex;
use std::collections::HashSet;

const MAX_SOURCE_BYTES: usize = 2 * 1024 * 1024;
const MAX_OPERATIONS: usize = 250_000;
const MAX_PROJECTED_BINDINGS: usize = 50_000;
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Operation {
    pub operation_id: String,
    pub method: String,
    pub route: String,
}

/// Cross-file binding candidate passed from the bounded per-file scanner.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BindingOperation {
    pub contract_locator: String,
    pub operation_id: String,
    pub title: String,
    pub method: String,
    pub route: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BindingCandidate {
    pub operation_index: u32,
    pub source_index: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BindingAdjudication {
    pub matches: Vec<(u32, u32)>,
    pub ambiguous: Vec<(u32, Vec<u32>)>,
    pub unbound: Vec<u32>,
}

/// Resolves uniqueness across the full source corpus. The caller only transports
/// per-file Rust scan results; it never decides whether a binding is ambiguous.
pub fn adjudicate(
    operations: &[BindingOperation],
    source_locators: &[String],
    candidates: &[BindingCandidate],
) -> Result<BindingAdjudication, &'static str> {
    const MAX_OPERATIONS: usize = 50_000;
    const MAX_SOURCES: usize = 100_000;
    const MAX_CANDIDATES: usize = 1_000_000;
    if operations.len() > MAX_OPERATIONS
        || source_locators.len() > MAX_SOURCES
        || candidates.len() > MAX_CANDIDATES
    {
        return Err("adjudication-limit");
    }
    let mut normalized = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let operation_index =
            usize::try_from(candidate.operation_index).map_err(|_| "candidate-operation-index")?;
        let source_index =
            usize::try_from(candidate.source_index).map_err(|_| "candidate-source-index")?;
        if operation_index >= operations.len() || source_index >= source_locators.len() {
            return Err("candidate-index-bounds");
        }
        if source_locators[source_index].is_empty() {
            return Err("candidate-source-empty");
        }
        normalized.push((candidate.operation_index, candidate.source_index));
    }
    normalized.sort_unstable_by(
        |(left_operation, left_source), (right_operation, right_source)| {
            left_operation
                .cmp(right_operation)
                .then_with(|| {
                    source_locators[*left_source as usize]
                        .cmp(&source_locators[*right_source as usize])
                })
                .then_with(|| left_source.cmp(right_source))
        },
    );
    normalized.dedup_by(|left, right| {
        left.0 == right.0 && source_locators[left.1 as usize] == source_locators[right.1 as usize]
    });

    let mut matches = Vec::new();
    let mut ambiguous = Vec::new();
    let mut unbound = Vec::new();
    let mut candidate_at = 0usize;
    for (index, _) in operations.iter().enumerate() {
        let first = candidate_at;
        while candidate_at < normalized.len() && normalized[candidate_at].0 == index as u32 {
            candidate_at += 1;
        }
        let sources = &normalized[first..candidate_at];
        match sources.len() {
            0 => unbound.push(index as u32),
            1 => matches.push((index as u32, sources[0].1)),
            _ => ambiguous.push((index as u32, sources.iter().map(|row| row.1).collect())),
        }
    }
    Ok(BindingAdjudication {
        matches,
        ambiguous,
        unbound,
    })
}

#[derive(Default)]
struct CodeRanges(Vec<(usize, usize)>);

impl MatrixLexSink for CodeRanges {
    fn code_span(&mut self, _source: &str, start: usize, end: usize, _utf16: u32, _line: u32) {
        if start < end {
            self.0.push((start, end));
        }
    }
    fn masked_span(&mut self, _source: &str, _start: usize, _end: usize, _utf16: u32, _line: u32) {}
    fn newline(&mut self, _byte: usize, _utf16: u32, _line: u32) {}
}

impl CodeRanges {
    fn contains(&self, byte: usize) -> bool {
        let index = self.0.partition_point(|(_, end)| *end <= byte);
        self.0
            .get(index)
            .is_some_and(|(start, end)| *start <= byte && byte < *end)
    }
}

fn matches_in_code<'a>(regex: &Regex, source: &'a str, code: &CodeRanges) -> Vec<regex::Match<'a>> {
    regex
        .find_iter(source)
        .filter(|m| code.contains(m.start()))
        .collect()
}

fn names_from_import_clause(clause: &str, output: &mut HashSet<String>) {
    let clause = clause.trim();
    if let Some((_, namespace)) = clause.split_once("* as ") {
        let name = namespace.trim();
        if valid_ident(name) {
            output.insert(name.to_owned());
        }
        return;
    }
    let mut parts = clause.splitn(2, ',');
    if let Some(default) = parts.next().map(str::trim) {
        if valid_ident(default) {
            output.insert(default.to_owned());
        }
    }
    let named = clause.find('{').and_then(|start| {
        clause[start + 1..]
            .find('}')
            .map(|end| &clause[start + 1..start + 1 + end])
    });
    if let Some(named) = named {
        for item in named.split(',').map(str::trim) {
            if item.is_empty() || item.starts_with("type ") {
                continue;
            }
            let local = item
                .split_once(" as ")
                .map(|(_, local)| local.trim())
                .unwrap_or(item);
            if valid_ident(local) {
                output.insert(local.to_owned());
            }
        }
    }
}

fn valid_ident(value: &str) -> bool {
    let mut chars = value.chars();
    chars
        .next()
        .is_some_and(|c| c == '_' || c == '$' || c.is_ascii_alphabetic())
        && chars.all(|c| c == '_' || c == '$' || c.is_ascii_alphanumeric())
}

fn collect_names(
    source: &str,
    code: &CodeRanges,
    pattern: &str,
    capture: usize,
) -> HashSet<String> {
    let Ok(regex) = Regex::new(pattern) else {
        return HashSet::new();
    };
    matches_in_code(&regex, source, code)
        .into_iter()
        .filter_map(|m| regex.captures_at(source, m.start()))
        .filter_map(|c| c.get(capture).map(|m| m.as_str().to_owned()))
        .collect()
}

fn framework_imports(source: &str, code: &CodeRanges) -> HashSet<String> {
    static IMPORT: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let regex = IMPORT.get_or_init(|| {
        Regex::new(r#"(?m)^[^\S\r\n]*import\s+([\s\S]*?)\s+from\s+['\"]([^'\"\r\n]+)['\"]"#)
            .unwrap()
    });
    let allowed = [
        "express",
        "fastify",
        "koa",
        "hono",
        "@hono/hono",
        "koa-router",
        "@koa/router",
        "restify",
        "polka",
        "@tinyhttp/app",
        "oak",
        "@oak/oak",
    ];
    let mut names = HashSet::new();
    for m in matches_in_code(regex, source, code) {
        let Some(caps) = regex.captures_at(source, m.start()) else {
            continue;
        };
        let specifier = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if !allowed.iter().any(|name| {
            specifier == *name
                || specifier
                    .strip_prefix(name)
                    .is_some_and(|rest| rest.starts_with('/'))
        }) {
            continue;
        }
        if let Some(clause) = caps.get(1) {
            let clause = clause.as_str().trim();
            if !clause.starts_with("type ") {
                names_from_import_clause(clause, &mut names);
            }
        }
    }
    names
}

fn registered_routes(
    source: &str,
    code: &CodeRanges,
    framework_names: &HashSet<String>,
    factories: &HashSet<String>,
    collections: &HashSet<String>,
) -> HashSet<(String, String, String)> {
    static ROUTES: std::sync::OnceLock<Vec<Regex>> = std::sync::OnceLock::new();
    let patterns = ROUTES.get_or_init(|| {
        ['\'', '"', '`']
            .into_iter()
            .map(|quote| {
                let q = regex::escape(&quote.to_string());
                Regex::new(&format!(
                    r"(?i)\b([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(\s*{q}([^\r\n]*){q}\s*,\s*(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\b"
                ))
                .expect("static API route pattern")
            })
            .collect()
    });
    let mut routes = HashSet::new();
    for regex in patterns {
        for matched in matches_in_code(regex, source, code) {
            let Some(captures) = regex.captures_at(source, matched.start()) else {
                continue;
            };
            let receiver = captures.get(1).map(|m| m.as_str()).unwrap_or("");
            if collections.contains(receiver)
                || !(framework_names.contains(receiver) || factories.contains(receiver))
            {
                continue;
            }
            let method = captures
                .get(2)
                .map(|m| m.as_str().to_ascii_lowercase())
                .unwrap_or_default();
            let route = captures.get(3).map(|m| m.as_str()).unwrap_or("");
            let handler = captures.get(4).map(|m| m.as_str()).unwrap_or("");
            routes.insert((method, route.to_owned(), handler.to_owned()));
        }
    }
    routes
}

fn factory_receivers(
    source: &str,
    code: &CodeRanges,
    framework_names: &HashSet<String>,
) -> HashSet<String> {
    let Ok(regex) = Regex::new(
        r"(?m)^[^\S\r\n]*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:new\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(",
    ) else {
        return HashSet::new();
    };
    matches_in_code(&regex, source, code)
        .into_iter()
        .filter_map(|matched| regex.captures_at(source, matched.start()))
        .filter_map(|captures| {
            let receiver = captures.get(1)?.as_str();
            let factory = captures.get(2)?.as_str();
            framework_names
                .contains(factory)
                .then(|| receiver.to_owned())
        })
        .collect()
}

/// Returns operation indexes registered by this authored Node source file.
pub fn scan(
    locator: &str,
    source: &str,
    operations: &[Operation],
) -> Result<Vec<u32>, &'static str> {
    if source.len() > MAX_SOURCE_BYTES {
        return Err("source-limit");
    }
    if operations.len() > MAX_OPERATIONS {
        return Err("operation-limit");
    }
    if crate::generated_source::generated_path(locator)
        || crate::generated_source::generated_header(source)
    {
        return Ok(Vec::new());
    }
    let declarations =
        extract::extract_declarations(source, Language::Node).map_err(|_| "source-declarations")?;
    let mut code = CodeRanges::default();
    scan_matrix_lex(source, Language::Node, &mut code).map_err(|_| "source-lex")?;
    let collections = collect_names(
        source,
        &code,
        r"(?m)^[^\S\r\n]*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*new\s+(?:globalThis\.)?(?:Map|Set|WeakMap|WeakSet|Headers|URLSearchParams)\b",
        1,
    );
    let framework_names = framework_imports(source, &code);
    let factories = factory_receivers(source, &code, &framework_names);
    let routes = registered_routes(source, &code, &framework_names, &factories, &collections);
    let declared = declarations
        .iter()
        .filter(|item| {
            matches!(
                item.kind,
                DeclarationKind::Function | DeclarationKind::Method | DeclarationKind::Value
            )
        })
        .map(|item| item.name.as_str())
        .collect::<HashSet<_>>();
    let mut output = Vec::new();
    for (index, operation) in operations.iter().enumerate() {
        let method = operation.method.to_ascii_lowercase();
        let exact = routes.contains(&(
            method.clone(),
            operation.route.clone(),
            operation.operation_id.clone(),
        ));
        let wildcard = matches!(
            method.as_str(),
            "get" | "put" | "post" | "delete" | "patch" | "options" | "head" | "trace"
        ) && ["use", "all"].iter().any(|verb| {
            routes.contains(&(
                (*verb).to_owned(),
                operation.route.clone(),
                operation.operation_id.clone(),
            ))
        });
        if declared.contains(operation.operation_id.as_str()) && (exact || wildcard) {
            output.push(u32::try_from(index).map_err(|_| "operation-limit")?);
        }
    }
    Ok(output)
}

#[derive(Clone, Copy)]
pub struct ProjectionRow<'a> {
    pub title: &'a str,
    pub method: &'a str,
    pub route: &'a str,
    pub locator: &'a str,
    pub digest_algorithm: &'a str,
    pub digest_value: &'a str,
    pub digest_json: &'a str,
}

struct OwnedReference {
    id: String,
    kind: String,
    scope: String,
}

impl OwnedReference {
    fn as_ref(&self) -> CompactEntityRef<'_> {
        CompactEntityRef {
            id: &self.id,
            kind: &self.kind,
            identity_scheme_json: SCHEME,
            scope_json: &self.scope,
        }
    }
}

fn reference(
    namespace: &str,
    kind: &str,
    locator: &str,
    scope: &str,
) -> Result<OwnedReference, &'static str> {
    let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
        return Err("identity-rejected");
    };
    Ok(OwnedReference {
        id,
        kind: kind.to_owned(),
        scope: scope.to_owned(),
    })
}

/// Builds stable API implementation identities and compact WGF bytes in Rust.
/// The response is AIP1: fact count, each stable fact ID, then WGF2 bytes.
pub fn project(
    scope_json: &str,
    provider_id: &str,
    provider_version: &str,
    rows: &[ProjectionRow<'_>],
) -> Result<(Vec<(u32, String)>, Vec<u8>), &'static str> {
    if rows.len() > MAX_PROJECTED_BINDINGS {
        return Err("projection-limit");
    }
    if provider_id != "workspai.graph.provider.api-implementation-binding"
        || provider_version.is_empty()
    {
        return Err("provider-contract");
    }
    let scope_value: serde_json::Value =
        serde_json::from_str(scope_json).map_err(|_| "scope-json")?;
    let scope_json = serde_json::to_string(&scope_value).map_err(|_| "scope-json")?;
    let mut subjects = Vec::with_capacity(rows.len());
    let mut objects = Vec::with_capacity(rows.len());
    let mut admitted_rows = Vec::with_capacity(rows.len());
    let mut source_indices = Vec::with_capacity(rows.len());
    let mut fact_ids = Vec::with_capacity(rows.len());
    let mut evidence_ids = Vec::with_capacity(rows.len());
    let mut canonical_digests = Vec::with_capacity(rows.len());
    for (source_index, row) in rows.iter().enumerate() {
        if row.digest_algorithm.is_empty() || row.digest_value.is_empty() {
            return Err("digest-empty");
        }
        let digest: serde_json::Value =
            serde_json::from_str(row.digest_json).map_err(|_| "digest-json")?;
        let digest_fields = crate::json_strict::top_level_string_object(row.digest_json)
            .map_err(|_| "digest-json")?;
        if !digest_fields
            .iter()
            .any(|(key, value)| *key == "algorithm" && *value == row.digest_algorithm)
            || !digest_fields
                .iter()
                .any(|(key, value)| *key == "value" && *value == row.digest_value)
        {
            return Err("digest-mismatch");
        }
        let canonical_digest = serde_json::to_string(&digest).map_err(|_| "digest-json")?;
        let Ok(subject) = reference("workspai", "file", row.locator, &scope_json) else {
            continue;
        };
        let endpoint_locator = format!(
            "endpoints/{}/{}{}",
            uri_encode(row.title),
            row.method,
            row.route
        );
        let Ok(object) = reference("openapi", "endpoint", &endpoint_locator, &scope_json) else {
            continue;
        };
        let index = fact_ids.len();
        subjects.push(subject);
        objects.push(object);
        admitted_rows.push(*row);
        source_indices.push(u32::try_from(source_index).map_err(|_| "projection-limit")?);
        canonical_digests.push(canonical_digest);
        fact_ids.push(format!("fact:api-binding:{index:08}:{}", row.digest_value));
        evidence_ids.push(format!("evidence:api-binding:{index:08}"));
    }
    if admitted_rows.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let subject_refs = subjects
        .iter()
        .map(OwnedReference::as_ref)
        .collect::<Vec<_>>();
    let object_refs = objects
        .iter()
        .map(OwnedReference::as_ref)
        .collect::<Vec<_>>();
    let compact_rows = admitted_rows
        .iter()
        .enumerate()
        .map(|(index, row)| ObservedEdgeCompactRow {
            semantics: None,
            fact_id: &fact_ids[index],
            evidence_id: &evidence_ids[index],
            locator: row.locator,
            digest_algorithm: row.digest_algorithm,
            digest_value: row.digest_value,
            input_digest_json: &canonical_digests[index],
            object: object_refs[index].clone(),
            extension: None,
            second_extension: None,
        })
        .collect::<Vec<_>>();
    let encoded = encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: subject_refs.first().ok_or("empty-projection")?.clone(),
            scope_json: &scope_json,
            provider_id,
            provider_version,
            fact_type: "contract.api-implementation",
            predicate: "implements",
            derivation: "extracted",
            authority: "observed",
            confidence_json: "0.8",
            rows: &compact_rows,
        },
        &subject_refs,
        "source-file",
        &["input-change", "deletion"],
    )
    .map_err(|_| "compact-encode")?;
    Ok((source_indices.into_iter().zip(fact_ids).collect(), encoded))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn op(id: &str) -> Operation {
        Operation {
            operation_id: id.into(),
            method: "GET".into(),
            route: "/items".into(),
        }
    }

    #[test]
    fn binds_imported_router_handler_and_ignores_decoys() {
        let source = "import { Router } from 'express';\nconst router = Router();\nfunction listItems() {}\nrouter.get('/items', listItems);\nconst map = new Map();\nmap.get('/items', listItems);\n// router.get('/items', listItems)\n";
        assert_eq!(
            scan("src/routes.ts", source, &[op("listItems")]).unwrap(),
            vec![0]
        );
        assert!(scan("src/routes.ts", "import { Router } from 'express';\nconst router = Router();\nfunction other() {}\nrouter.get('/items', listItems);", &[op("listItems")]).unwrap().is_empty());
        assert!(scan("src/routes.g.ts", source, &[op("listItems")])
            .unwrap()
            .is_empty());
        let aliased = "import { Router as makeRouter } from 'express';\nconst router = makeRouter();\nfunction listItems() {}\nrouter.get('/items', listItems);";
        assert_eq!(
            scan("src/routes.ts", aliased, &[op("listItems")]).unwrap(),
            vec![0]
        );
    }

    #[test]
    fn projects_portable_api_binding_identity_and_rejects_forged_digest_json() {
        let rows = [ProjectionRow {
            title: "Catalog API",
            method: "GET",
            route: "/items",
            locator: "src/routes.ts",
            digest_algorithm: "sha256",
            digest_value: "aabbcc",
            digest_json: r#"{"algorithm":"sha256","value":"aabbcc"}"#,
        }];
        let (ids, wire) = project(
            r#"{"kind":"project","projectIds":["project:test"]}"#,
            "workspai.graph.provider.api-implementation-binding",
            "0.1.0-candidate",
            &rows,
        )
        .unwrap();
        assert_eq!(ids, [(0, "fact:api-binding:00000000:aabbcc".to_owned())]);
        assert_eq!(&wire[..4], crate::compose::COMPACT_FACT_MAGIC);

        let forged = [ProjectionRow {
            digest_json: r#"{"algorithm":"sha256","value":"wrong"}"#,
            ..rows[0]
        }];
        assert_eq!(
            project(
                r#"{"kind":"project","projectIds":["project:test"]}"#,
                "workspai.graph.provider.api-implementation-binding",
                "0.1.0-candidate",
                &forged,
            ),
            Err("digest-mismatch")
        );

        let rejected_identity = [ProjectionRow {
            title: "../../outside",
            ..rows[0]
        }];
        let (ids, empty_wire) = project(
            r#"{"kind":"project","projectIds":["project:test"]}"#,
            "workspai.graph.provider.api-implementation-binding",
            "0.1.0-candidate",
            &rejected_identity,
        )
        .unwrap();
        assert!(ids.is_empty());
        assert!(empty_wire.is_empty());
    }

    #[test]
    fn adjudicates_unique_ambiguous_and_unbound_operations_across_files() {
        let operations = vec![
            BindingOperation {
                contract_locator: "api/openapi.json".into(),
                operation_id: "getOne".into(),
                title: "API".into(),
                method: "GET".into(),
                route: "/one".into(),
            },
            BindingOperation {
                contract_locator: "api/openapi.json".into(),
                operation_id: "getMany".into(),
                title: "API".into(),
                method: "GET".into(),
                route: "/many".into(),
            },
            BindingOperation {
                contract_locator: "api/openapi.json".into(),
                operation_id: "create".into(),
                title: "API".into(),
                method: "POST".into(),
                route: "/items".into(),
            },
        ];
        let sources = vec![
            "src/one.ts".into(),
            "src/two.ts".into(),
            "src/one.ts".into(),
        ];
        let candidates = vec![
            BindingCandidate {
                operation_index: 0,
                source_index: 0,
            },
            BindingCandidate {
                operation_index: 0,
                source_index: 2,
            },
            BindingCandidate {
                operation_index: 0,
                source_index: 0,
            },
            BindingCandidate {
                operation_index: 1,
                source_index: 0,
            },
            BindingCandidate {
                operation_index: 1,
                source_index: 1,
            },
        ];
        let result = adjudicate(&operations, &sources, &candidates).unwrap();
        assert_eq!(result.matches, [(0, 0)]);
        assert_eq!(result.ambiguous, [(1, vec![0, 1])]);
        assert_eq!(result.unbound, [2]);
    }

    #[test]
    fn adjudication_rejects_candidate_indices_outside_the_request() {
        let operations = [BindingOperation {
            contract_locator: "api.json".into(),
            operation_id: "x".into(),
            title: "API".into(),
            method: "GET".into(),
            route: "/".into(),
        }];
        let sources = ["src/a.ts".into()];
        assert_eq!(
            adjudicate(
                &operations,
                &sources,
                &[BindingCandidate {
                    operation_index: 0,
                    source_index: 1
                }]
            ),
            Err("candidate-index-bounds")
        );
    }
}
