//! Rust-owned projection for the `[project.scripts]` table in pyproject.toml.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;
use std::collections::HashSet;
const MAX_SOURCE: usize = 2 * 1024 * 1024;
const MAX_ROWS: usize = 20_000;
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

fn uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push_str(&format!("{byte:02X}"));
        }
    }
    out
}

fn identity(namespace: &str, kind: &str, locator: &str) -> Result<String, ComposeError> {
    match resolve(namespace, kind, locator, false) {
        IdentityResult::Accepted { id, .. } => Ok(id),
        _ => Err(ComposeError::Invalid),
    }
}

fn string(out: &mut Vec<u8>, value: &str) -> Result<(), ComposeError> {
    let len = u32::try_from(value.len()).map_err(|_| ComposeError::Limit)?;
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(value.as_bytes());
    Ok(())
}

/// Request bytes arrive as SP2 arguments. The result PSR1 contains an omission
/// flag, ordered fact ids, and one compact WGF2 batch.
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
    if source.len() > MAX_SOURCE || !locator.to_ascii_lowercase().ends_with("pyproject.toml") {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(scope_json)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    let source = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let mut active = false;
    let entry =
        Regex::new(r#"^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*["']([^"']+)["']"#)
            .unwrap();
    let header_re = Regex::new(r"^\s*\[([^\]]+)\]\s*(?:#.*)?$").unwrap();
    let mut seen = HashSet::new();
    let mut scripts = Vec::new();
    for line in source.lines() {
        if let Some(header) = header_re.captures(line).and_then(|c| c.get(1)) {
            active = header.as_str().trim() == "project.scripts";
            continue;
        }
        if !active || line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if let Some(c) = entry.captures(line) {
            let key = c
                .get(1)
                .or_else(|| c.get(2))
                .or_else(|| c.get(3))
                .unwrap()
                .as_str();
            if seen.insert(key.to_owned()) {
                scripts.push(key.to_owned());
            }
        }
    }
    let count = scripts.len().min(remaining as usize).min(MAX_ROWS);
    let truncated = count < scripts.len();
    if count == 0 {
        let mut out = b"PSR1".to_vec();
        out.extend_from_slice(&u32::from(truncated).to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        return Ok(out);
    }
    let repo_id = identity("workspai", "repository", ".")?;
    let mut apis = Vec::with_capacity(count);
    let mut ids = Vec::with_capacity(count);
    let evidence = format!("evidence:python-manifest:{input_index:08}");
    for (index, script) in scripts.iter().take(count).enumerate() {
        apis.push(identity(
            "python-console-script",
            "api",
            &format!("scripts/{}", uri_component(script)),
        )?);
        ids.push(format!(
            "fact:python-script:{input_index:08}:{index:08}:{digest_value}"
        ));
    }
    let objects: Vec<_> = apis
        .iter()
        .map(|id| CompactEntityRef {
            id,
            kind: "api",
            identity_scheme_json: SCHEME,
            scope_json,
        })
        .collect();
    let rows: Vec<_> = objects
        .iter()
        .enumerate()
        .map(|(index, object)| ObservedEdgeCompactRow {
            semantics: None,
            fact_id: &ids[index],
            evidence_id: &evidence,
            locator,
            digest_algorithm,
            digest_value,
            input_digest_json: digest_json,
            object: object.clone(),
            extension: None,
            second_extension: None,
        })
        .collect();
    let subjects = vec![
        CompactEntityRef {
            id: &repo_id,
            kind: "repository",
            identity_scheme_json: SCHEME,
            scope_json,
        };
        rows.len()
    ];
    let compact = encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: CompactEntityRef {
                id: &repo_id,
                kind: "repository",
                identity_scheme_json: SCHEME,
                scope_json,
            },
            scope_json,
            provider_id,
            provider_version,
            fact_type: "manifest.python-script",
            predicate: "exposes",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &rows,
        },
        &subjects,
        "package-manifest",
        &["input-change", "deletion"],
    )?;
    if compact.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut out = b"PSR1".to_vec();
    out.extend_from_slice(&u32::from(truncated).to_le_bytes());
    out.extend_from_slice(&(ids.len() as u32).to_le_bytes());
    for id in ids {
        string(&mut out, &id)?;
    }
    out.extend_from_slice(&(compact.len() as u32).to_le_bytes());
    out.extend_from_slice(&compact);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn emits_ordered_native_fact_batch_from_project_scripts() {
        let result = project(
            b"[project]\nname='x'\n[project.scripts]\nzeta='app:z'\nalpha='app:a'\n[tool]\nno='x:y'\n",
            "pyproject.toml",
            r#"{"kind":"project"}"#,
            "provider",
            "1",
            "sha256",
            &"a".repeat(64),
            &format!(r#"{{"algorithm":"sha256","value":"{}"}}"#, "a".repeat(64)),
            2,
            100,
        )
        .unwrap();
        assert_eq!(&result[..4], b"PSR1");
        assert_eq!(u32::from_le_bytes(result[4..8].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(result[8..12].try_into().unwrap()), 2);
    }
}
