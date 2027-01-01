//! Rust-owned VS Code extension manifest classifier and compact projection.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    CompactEntityRef, ObservedEdgeCompactRequest, ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use serde_json::Value;
const MAX_SOURCE: usize = 2 * 1024 * 1024;
const MAX_COMMANDS: usize = 50_000;
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

fn identity(namespace: &str, kind: &str, locator: &str) -> Result<String, ComposeError> {
    match resolve(namespace, kind, locator, false) {
        IdentityResult::Accepted { id, .. } => Ok(id),
        _ => Err(ComposeError::Invalid),
    }
}
fn string(out: &mut Vec<u8>, value: &str) -> Result<(), ComposeError> {
    out.extend_from_slice(
        &u32::try_from(value.len())
            .map_err(|_| ComposeError::Limit)?
            .to_le_bytes(),
    );
    out.extend_from_slice(value.as_bytes());
    Ok(())
}
fn uri_component(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            output.push(byte as char);
        } else {
            output.push_str(&format!("%{byte:02X}"));
        }
    }
    output
}

#[allow(clippy::too_many_arguments)]
pub fn project(
    source: &[u8],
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
    let lower_locator = locator.to_ascii_lowercase();
    if source.len() > MAX_SOURCE
        || !(lower_locator == "package.json" || lower_locator.ends_with("/package.json"))
    {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(scope)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    let value: Value = serde_json::from_slice(source).map_err(|_| ComposeError::Invalid)?;
    let root = value.as_object().ok_or(ComposeError::Invalid)?;
    let vscode = root
        .get("engines")
        .and_then(Value::as_object)
        .and_then(|m| m.get("vscode"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
        || root.get("contributes").is_some_and(Value::is_object);
    let mut commands = Vec::new();
    if vscode {
        if let Some(array) = root
            .get("contributes")
            .and_then(Value::as_object)
            .and_then(|m| m.get("commands"))
            .and_then(Value::as_array)
        {
            for (ordinal, item) in array.iter().enumerate() {
                let Some(value) = item
                    .as_object()
                    .and_then(|m| m.get("command"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                commands.push((ordinal, value.to_owned()));
            }
        }
    }
    if commands.len() > MAX_COMMANDS {
        return Err(ComposeError::Limit);
    }
    let count = if vscode {
        commands.len().min(remaining.saturating_sub(1) as usize)
    } else {
        0
    };
    let truncated = count < commands.len();
    if vscode && remaining == 0 {
        let mut out = b"VSR1".to_vec();
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        return Ok(out);
    }
    if !vscode {
        let mut out = b"VSR1".to_vec();
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        return Ok(out);
    }
    let repo_id = identity("workspai", "repository", ".")?;
    let extension_id = identity("vscode-extension", "package", locator)?;
    let mut command_ids = Vec::with_capacity(count);
    for (_, command) in commands.iter().take(count) {
        command_ids.push(identity(
            "vscode-command",
            "api",
            &format!("commands/{}", uri_component(command)),
        )?);
    }
    let evidence = format!("evidence:vscode:{input_index:08}");
    let extension_fact = format!("fact:vscode-extension:{input_index:08}:{digest}");
    let mut ids = vec![extension_fact];
    for (ordinal, _) in commands.iter().take(count) {
        ids.push(format!(
            "fact:vscode-command:{input_index:08}:{ordinal:08}:{digest}"
        ));
    }
    let extension = CompactEntityRef {
        id: &extension_id,
        kind: "package",
        identity_scheme_json: SCHEME,
        scope_json: scope,
    };
    let mut rows = Vec::with_capacity(count + 1);
    rows.push(ObservedEdgeCompactRow {
        semantics: Some(("manifest.vscode-extension", "contains")),
        fact_id: &ids[0],
        evidence_id: &evidence,
        locator,
        digest_algorithm: algorithm,
        digest_value: digest,
        input_digest_json: digest_json,
        object: extension.clone(),
        extension: None,
        second_extension: None,
    });
    let mut subjects = vec![CompactEntityRef {
        id: &repo_id,
        kind: "repository",
        identity_scheme_json: SCHEME,
        scope_json: scope,
    }];
    let mut command_objects = Vec::with_capacity(count);
    for id in &command_ids {
        command_objects.push(CompactEntityRef {
            id,
            kind: "api",
            identity_scheme_json: SCHEME,
            scope_json: scope,
        });
    }
    for (i, (ordinal, _)) in commands.iter().take(count).enumerate() {
        rows.push(ObservedEdgeCompactRow {
            semantics: Some(("manifest.vscode-command", "exposes")),
            fact_id: &ids[i + 1],
            evidence_id: &evidence,
            locator,
            digest_algorithm: algorithm,
            digest_value: digest,
            input_digest_json: digest_json,
            object: command_objects[i].clone(),
            extension: None,
            second_extension: None,
        });
        subjects.push(extension.clone());
        let _ = ordinal;
    }
    let compact = crate::observed_edge_compact::encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: subjects[0].clone(),
            scope_json: scope,
            provider_id: provider,
            provider_version: version,
            fact_type: "manifest.vscode-extension",
            predicate: "contains",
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
    let mut out = b"VSR1".to_vec();
    out.extend_from_slice(&u32::from(truncated).to_le_bytes());
    out.extend_from_slice(&(ids.len() as u32).to_le_bytes());
    for id in ids {
        string(&mut out, &id)?
    }
    out.extend_from_slice(&(compact.len() as u32).to_le_bytes());
    out.extend_from_slice(&compact);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn emits_extension_and_commands_as_one_rust_batch() {
        let digest = "b".repeat(64);
        let json = format!(
            r#"{{"engines":{{"vscode":"^1"}},"contributes":{{"commands":[{{"command":"z"}},{{"command":"a"}},{{"title":"ignored"}}]}}}}"#
        );
        let out = project(
            json.as_bytes(),
            "extensions/demo/package.json",
            r#"{"kind":"project"}"#,
            "p",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            3,
            100,
        )
        .unwrap();
        assert_eq!(&out[..4], b"VSR1");
        assert_eq!(u32::from_le_bytes(out[4..8].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(out[8..12].try_into().unwrap()), 3);
    }
    #[test]
    fn ignores_non_extension_package_json() {
        let out = project(
            br#"{"name":"ordinary"}"#,
            "package.json",
            r#"{"kind":"project"}"#,
            "p",
            "1",
            "sha256",
            &"a".repeat(64),
            &format!(r#"{{"algorithm":"sha256","value":"{}"}}"#, "a".repeat(64)),
            0,
            10,
        )
        .unwrap();
        assert_eq!(u32::from_le_bytes(out[8..12].try_into().unwrap()), 0);
    }

    #[test]
    fn reports_truncation_when_budget_only_allows_the_extension_fact() {
        let source = br#"{"contributes":{"commands":[{"command":"first"},{"command":"second"}]}}"#;
        let digest = "c".repeat(64);
        let out = project(
            source,
            "package.json",
            r#"{"kind":"project"}"#,
            "p",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            0,
            1,
        )
        .unwrap();
        assert_eq!(u32::from_le_bytes(out[4..8].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(out[8..12].try_into().unwrap()), 1);
    }
}
