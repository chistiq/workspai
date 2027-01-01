//! One inventory batch: extension classification, representative choice,
//! portable identity and compact projection; no source reads or JS fact trees.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    encode_observed_edge_compact_bounded, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use std::collections::HashSet;

pub struct Input<'a> {
    pub locator: &'a str,
    pub algorithm: &'a str,
    pub value: &'a str,
    pub digest_json: &'a str,
}
pub(crate) fn language(locator: &str) -> Option<&'static str> {
    let name = locator.rsplit('/').next().unwrap_or(locator);
    let dot = name.rfind('.').filter(|index| *index > 0)?;
    language_from_extension(&name[dot..].to_lowercase())
}
pub(crate) fn language_from_extension(extension: &str) -> Option<&'static str> {
    match extension {
        ".c" | ".h" => Some("c"),
        ".cc" | ".cpp" | ".cxx" | ".hh" | ".hpp" | ".hxx" => Some("cpp"),
        ".cjs" | ".js" | ".jsx" | ".mjs" => Some("javascript"),
        ".cts" | ".mts" | ".ts" | ".tsx" => Some("typescript"),
        ".cs" => Some("csharp"),
        ".ex" | ".exs" => Some("elixir"),
        ".go" => Some("go"),
        ".java" => Some("java"),
        ".kt" | ".kts" => Some("kotlin"),
        ".m" | ".mm" => Some("objective-c"),
        ".php" => Some("php"),
        ".py" => Some("python"),
        ".rb" => Some("ruby"),
        ".rs" => Some("rust"),
        ".swift" => Some("swift"),
        _ => None,
    }
}
/// Return only masked identifier references. This is discovery evidence and
/// does not establish test execution, coverage, or a resolved call target.
pub(crate) fn test_references(request: &serde_json::Value) -> Result<Vec<u8>, ()> {
    use crate::extract::{matrix_structural_code_view_checked, Language};
    use regex::Regex;
    use std::sync::OnceLock;

    let locator = request["locator"].as_str().ok_or(())?;
    let source = request["source"].as_str().ok_or(())?;
    if source.len() > 2 * 1024 * 1024 {
        return Err(());
    }
    let language = language(locator);
    let syntax = match language {
        Some("javascript" | "typescript") => Language::Node,
        Some("python") => Language::Python,
        Some("go") => Language::Go,
        Some("java") => Language::Java,
        Some("csharp") => Language::Dotnet,
        Some("rust") => Language::Rust,
        Some("c" | "cpp") => Language::CCpp,
        Some("objective-c") => Language::ObjectiveCMatlab,
        Some("php") => Language::Php,
        Some("ruby") => Language::Ruby,
        Some("swift") => Language::Swift,
        Some("elixir") => Language::Elixir,
        Some("kotlin") => Language::Kotlin,
        _ => return Ok(br#"{"language":null,"identifiers":[],"truncated":false}"#.to_vec()),
    };
    static REFERENCES: OnceLock<Regex> = OnceLock::new();
    let pattern = REFERENCES.get_or_init(|| {
        Regex::new(r"\b([A-Za-z_][A-Za-z0-9_]{2,79})\s*(?:\(|::|\.)|(?:[:*&]|->)\s*([A-Za-z_][A-Za-z0-9_]{2,79})\b")
            .expect("valid lexical reference pattern")
    });
    let code = matrix_structural_code_view_checked(source, syntax).map_err(|_| ())?;
    let mut seen = HashSet::new();
    let mut identifiers = Vec::new();
    let mut truncated = false;
    for captures in pattern.captures_iter(&code) {
        let Some(reference) = captures.get(1).or_else(|| captures.get(2)) else {
            continue;
        };
        if !seen.insert(reference.as_str()) {
            continue;
        }
        if identifiers.len() == 256 {
            truncated = true;
            break;
        }
        identifiers.push(reference.as_str());
    }
    serde_json::to_vec(&serde_json::json!({
        "language": language,
        "identifiers": identifiers,
        "truncated": truncated
    }))
    .map_err(|_| ())
}

pub fn project(
    scope: &str,
    provider: &str,
    version: &str,
    inputs: &[Input<'_>],
) -> Result<Vec<u8>, ComposeError> {
    if inputs.len() > 100_000 {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(scope)?;
    let IdentityResult::Accepted { id: repository, .. } =
        resolve("workspai", "repository", ".", false)
    else {
        return Err(ComposeError::Invalid);
    };
    let mut selected = Vec::new();
    let mut seen = HashSet::new();
    let mut owned = Vec::new();
    for (index, input) in inputs.iter().enumerate() {
        let Some(language) = language(input.locator) else {
            continue;
        };
        let ordinal = selected.len();
        selected.push(index as u32);
        if !seen.insert(language) {
            continue;
        }
        let IdentityResult::Accepted { id: object, .. } =
            resolve("workspai", "language", language, false)
        else {
            return Err(ComposeError::Invalid);
        };
        owned.push((
            format!("fact:source-language:{ordinal:08}:{}", input.value),
            format!("evidence:source-language:{language}"),
            object,
            input,
            index as u32,
        ));
    }
    const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
    let header_bytes = 12usize
        .checked_add(selected.len() * 4)
        .ok_or(ComposeError::Limit)?;
    if header_bytes > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut out = Vec::with_capacity(header_bytes);
    out.extend_from_slice(b"SLP2");
    out.extend_from_slice(&(selected.len() as u32).to_le_bytes());
    out.extend_from_slice(&(owned.len() as u32).to_le_bytes());
    for index in selected {
        out.extend_from_slice(&index.to_le_bytes());
    }
    for (fact, evidence, object, input, owner) in &owned {
        let framing = 12usize.checked_add(fact.len()).ok_or(ComposeError::Limit)?;
        let limit = MAX_COMPACT_INPUT_BYTES
            .checked_sub(out.len())
            .and_then(|n| n.checked_sub(framing))
            .ok_or(ComposeError::Limit)?;
        let row = ObservedEdgeCompactRow {
            semantics: None,
            fact_id: fact,
            evidence_id: evidence,
            locator: input.locator,
            digest_algorithm: input.algorithm,
            digest_value: input.value,
            input_digest_json: input.digest_json,
            object: CompactEntityRef {
                id: object,
                kind: "language",
                identity_scheme_json: SCHEME,
                scope_json: scope,
            },
            extension: None,
            second_extension: None,
        };
        let bytes = encode_observed_edge_compact_bounded(
            &ObservedEdgeCompactRequest {
                subject: CompactEntityRef {
                    id: &repository,
                    kind: "repository",
                    identity_scheme_json: SCHEME,
                    scope_json: scope,
                },
                scope_json: scope,
                provider_id: provider,
                provider_version: version,
                fact_type: "source.language",
                predicate: "uses-language",
                derivation: "extracted",
                authority: "observed",
                confidence_json: "0.9",
                rows: &[row],
            },
            limit,
        )?;
        out.extend_from_slice(&owner.to_le_bytes());
        out.extend_from_slice(&(fact.len() as u32).to_le_bytes());
        out.extend_from_slice(fact.as_bytes());
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&bytes);
    }
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inventory_filters_and_uses_first_representative_ordinal() {
        let rows = [
            Input {
                locator: "README.md",
                algorithm: "sha256",
                value: "a",
                digest_json: r#"{"algorithm":"sha256","value":"a"}"#,
            },
            Input {
                locator: "a.RS",
                algorithm: "sha256",
                value: "b",
                digest_json: r#"{"algorithm":"sha256","value":"b"}"#,
            },
            Input {
                locator: "b.rs",
                algorithm: "sha256",
                value: "c",
                digest_json: r#"{"algorithm":"sha256","value":"c"}"#,
            },
            Input {
                locator: "c.py",
                algorithm: "sha256",
                value: "d",
                digest_json: r#"{"algorithm":"sha256","value":"d"}"#,
            },
        ];
        let bytes = project(r#"{"kind":"project","projectIds":["p"]}"#, "p", "1", &rows).unwrap();
        assert_eq!(&bytes[..4], b"SLP2");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 3);
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 2);
        assert!(bytes
            .windows(b"fact:source-language:00000".len())
            .any(|s| s == b"fact:source-language:00000"));
        assert_eq!(language(".rs"), None);
        assert_eq!(language("src/main.M"), Some("objective-c"));
        assert_eq!(language("src/main.cts"), Some("typescript"));
    }
}
