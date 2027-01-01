//! Bounded host-evidence interpretation and portable identity projection.
//! TypeScript supplies raw evidence and controls lifecycle; no JS fact trees.
use crate::compose::ComposeError;
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};

const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

fn entity(namespace: &str, kind: &str, locator: &str) -> Result<String, ComposeError> {
    match resolve(namespace, kind, locator, false) {
        IdentityResult::Accepted { id, .. } => Ok(id),
        _ => Err(ComposeError::Invalid),
    }
}

fn branch(head: &str) -> Option<&str> {
    let name = head.strip_prefix("ref: refs/heads/")?;
    (!name.is_empty()
        && name.len() <= 512
        && !name.starts_with(['.', '/'])
        && !name.ends_with(['.', '/'])
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("@{")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b)))
    .then_some(name)
}

fn workspace(source: &[u8]) -> Option<String> {
    let value: serde_json::Value =
        serde_json::from_slice(source.strip_prefix(b"\xef\xbb\xbf").unwrap_or(source)).ok()?;
    let object = value.as_object()?;
    if object.len() != 1 {
        return None;
    }
    let name = object.get("workspaceId")?.as_str()?;
    let bytes = name.as_bytes();
    (!bytes.is_empty()
        && bytes.len() <= 256
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(b))
        && name != "."
        && name != "..")
        .then(|| name.to_owned())
}

/// HIR1: status u32 (0 unsupported / 1 projected), then one length-prefixed
/// fact id and compact WGF when projected. Raw evidence is bounded before parse.
#[allow(clippy::too_many_arguments)]
pub fn project(
    mode: u32,
    source: &[u8],
    locator: &str,
    scope: &str,
    provider: &str,
    version: &str,
    algorithm: &str,
    digest: &str,
    digest_json: &str,
) -> Result<Vec<u8>, ComposeError> {
    if source.len() > 4096 || locator.len() > 4096 {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(scope)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    let (family, source_kind, derivation, subject_kind, subject, object_kind, object) = match mode {
        0 => {
            let head = std::str::from_utf8(source)
                .map_err(|_| ComposeError::Invalid)?
                .trim_matches(|ch| matches!(ch, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'));
            let target = if let Some(name) = branch(head) {
                Some(("branch", format!("refs/heads/{name}")))
            } else if matches!(head.len(), 40 | 64)
                && head
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                Some(("revision", format!("revision:{head}")))
            } else {
                None
            };
            let Some((kind, target)) = target else {
                return Ok(b"HIR1\0\0\0\0".to_vec());
            };
            (
                "git.head",
                "git-head",
                "observed",
                "repository",
                entity("workspai", "repository", ".")?,
                kind,
                entity("git", kind, &target)?,
            )
        }
        1 => {
            let Some(name) = workspace(source) else {
                return Ok(b"HIR1\0\0\0\0".to_vec());
            };
            (
                "scope.containment",
                "workspace-identity",
                "declared",
                "workspace",
                entity("workspai", "workspace", &name)?,
                "repository",
                entity("workspai", "repository", ".")?,
            )
        }
        _ => return Err(ComposeError::Invalid),
    };
    let prefix = if mode == 0 {
        "git-head"
    } else {
        "scope-containment"
    };
    let fact_id = format!("fact:{prefix}:{digest}");
    let evidence_id = format!("evidence:{prefix}");
    let subject_ref = CompactEntityRef {
        id: &subject,
        kind: subject_kind,
        identity_scheme_json: SCHEME,
        scope_json: scope,
    };
    let rows = [ObservedEdgeCompactRow {
        semantics: None,
        fact_id: &fact_id,
        evidence_id: &evidence_id,
        locator,
        digest_algorithm: algorithm,
        digest_value: digest,
        input_digest_json: digest_json,
        object: CompactEntityRef {
            id: &object,
            kind: object_kind,
            identity_scheme_json: SCHEME,
            scope_json: scope,
        },
        extension: None,
        second_extension: None,
    }];
    let wire = encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: subject_ref.clone(),
            scope_json: scope,
            provider_id: provider,
            provider_version: version,
            fact_type: family,
            predicate: "contains",
            derivation,
            authority: derivation,
            confidence_json: "1",
            rows: &rows,
        },
        &[subject_ref],
        source_kind,
        &["input-change", "deletion"],
    )?;
    let mut out = Vec::with_capacity(16 + fact_id.len() + wire.len());
    out.extend_from_slice(b"HIR1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(fact_id.len() as u32).to_le_bytes());
    out.extend_from_slice(fact_id.as_bytes());
    out.extend_from_slice(&(wire.len() as u32).to_le_bytes());
    out.extend_from_slice(&wire);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(mode: u32, source: &[u8]) -> Result<Vec<u8>, ComposeError> {
        project(
            mode,
            source,
            if mode == 0 {
                ".git/HEAD"
            } else {
                "workspai.workspace-identity"
            },
            r#"{"kind":"project","projectIds":["p"]}"#,
            "provider",
            "1",
            "sha256",
            &"ab".repeat(32),
            &format!(r#"{{"algorithm":"sha256","value":"{}"}}"#, "ab".repeat(32)),
        )
    }
    #[test]
    fn branch_revision_and_workspace_projection() {
        for (mode, source) in [
            (0, "ref: refs/heads/feature/main\n"),
            (0, &"a".repeat(40)),
            (1, r#"{"workspaceId":"platform-workspace"}"#),
        ] {
            let out = run(mode, source.as_bytes()).unwrap();
            assert_eq!(&out[..8], b"HIR1\x01\0\0\0");
            let id_len = u32::from_le_bytes(out[8..12].try_into().unwrap()) as usize;
            let len_at = 12 + id_len;
            let wire = &out[len_at + 4..];
            assert_eq!(crate::compose::compact_batch_fact_count(wire), Ok(1));
        }
    }
    #[test]
    fn malformed_unknown_and_bounded() {
        for source in [
            "ref: refs/heads/../secret",
            "ref: refs/tags/v1",
            "A123",
            "ref: refs/heads/main.lock",
        ] {
            assert_eq!(run(0, source.as_bytes()).unwrap(), b"HIR1\0\0\0\0");
        }
        assert_eq!(
            run(1, br#"{"workspaceId":"x","extra":1}"#).unwrap(),
            b"HIR1\0\0\0\0"
        );
        assert_eq!(run(1, &[0xff]).unwrap(), b"HIR1\0\0\0\0");
        assert!(run(0, &[0xff]).is_err());
        assert!(run(0, &vec![b'x'; 4097]).is_err());
        assert!(run(2, b"x").is_err());
    }
}
