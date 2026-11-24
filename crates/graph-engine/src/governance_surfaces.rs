//! Inventory governance profiles. Source bytes are admitted by host I/O; no
//! source text parsing is required to declare document/decision surfaces.
use crate::compose::ComposeError;
use crate::ecmascript_import_projection::ImportProjectionContext;
use crate::observed_edge_compact::{
    encode_observed_edge_compact_custom_source, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;
use std::sync::OnceLock;
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
pub fn eligible(profile: u32, locator: &str) -> Result<bool, ComposeError> {
    if profile == 2 {
        return Ok(crate::repository_surfaces::eligible(locator));
    }
    static DOC: OnceLock<Regex> = OnceLock::new();
    static ADR: OnceLock<Regex> = OnceLock::new();
    let regex=match profile {
  0=>DOC.get_or_init(||Regex::new(r"(?i)(?:^|/)(?:README|ARCHITECTURE|CONTRIBUTING|SECURITY)\.md(?:\r\n|[\r\n\u{2028}\u{2029}])?$").unwrap()),
  1=>ADR.get_or_init(||Regex::new(r"(?i)(?:^|/)(?:(?:adr|adrs|decisions)/[^\r\n\u{2028}\u{2029}]+|ADR[-_0-9][^\r\n\u{2028}\u{2029}]+)\.md(?:\r\n|[\r\n\u{2028}\u{2029}])?$").unwrap()),
  _=>return Err(ComposeError::Invalid),
 };
    Ok(regex.is_match(locator))
}
pub fn project(profile: u32, c: &ImportProjectionContext<'_>) -> Result<Vec<u8>, ComposeError> {
    if profile == 2 {
        return crate::repository_surfaces::project(c);
    }
    if !eligible(profile, c.locator)? {
        return Err(ComposeError::Invalid);
    }
    crate::json_strict::validate_object_fragment(c.scope_json)?;
    crate::json_strict::validate_object_fragment(c.input_digest_json)?;
    let max = if profile == 0 { 10_000 } else { 20_000 };
    if c.remaining > max {
        return Err(ComposeError::Limit);
    }
    let mut out = b"EIP1".to_vec();
    out.resize(24, 0);
    if c.remaining == 0 {
        out[12..16].copy_from_slice(&1u32.to_le_bytes());
        return Ok(out);
    }
    let IdentityResult::Accepted { id: subject, .. } =
        resolve("workspai", "repository", ".", false)
    else {
        return Err(ComposeError::Invalid);
    };
    let (namespace, kind, family, predicate, prefix) = if profile == 0 {
        (
            "workspai",
            "document",
            "governance.document",
            "documented-by",
            "documentation",
        )
    } else {
        (
            "architecture-decision",
            "decision",
            "governance.decision",
            "decided-by",
            "adr",
        )
    };
    let IdentityResult::Accepted { id: object, .. } = resolve(namespace, kind, c.locator, false)
    else {
        return Err(ComposeError::Invalid);
    };
    let fact = format!("fact:{prefix}:{:08}:{}", c.input_index, c.digest_value);
    let evidence = format!("evidence:{prefix}:{:08}", c.input_index);
    let row = ObservedEdgeCompactRow {
        semantics: None,
        fact_id: &fact,
        evidence_id: &evidence,
        locator: c.locator,
        digest_algorithm: c.digest_algorithm,
        digest_value: c.digest_value,
        input_digest_json: c.input_digest_json,
        object: CompactEntityRef {
            id: &object,
            kind,
            identity_scheme_json: SCHEME,
            scope_json: c.scope_json,
        },
        extension: None,
        second_extension: None,
    };
    let bytes = encode_observed_edge_compact_custom_source(
        &ObservedEdgeCompactRequest {
            subject: CompactEntityRef {
                id: &subject,
                kind: "repository",
                identity_scheme_json: SCHEME,
                scope_json: c.scope_json,
            },
            scope_json: c.scope_json,
            provider_id: c.provider_id,
            provider_version: c.provider_version,
            fact_type: family,
            predicate,
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &[row],
        },
        "document",
    )?;
    let needed = 36usize
        .checked_add(fact.len())
        .and_then(|n| n.checked_add(bytes.len()))
        .ok_or(ComposeError::Limit)?;
    if needed > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    out.reserve(needed - out.len());
    out[16..20].copy_from_slice(&1u32.to_le_bytes());
    out[20..24].copy_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(fact.len() as u32).to_le_bytes());
    out.extend_from_slice(fact.as_bytes());
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&bytes);
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn locator_profiles() {
        for (profile, path, expected) in [
            (0, "README.md", true),
            (0, "src/SeCuRiTy.md", true),
            (0, "SECURıTY.md", false),
            (0, "readme.md\n", true),
            (0, "readme.md\n\n", false),
            (0, "README.mdx", false),
            (1, "docs/adr/0001-design.md", true),
            (1, "ADR-1.md", true),
            (1, "ADR-.md", false),
            (1, "decisions/a/b.md", true),
            (1, "docs/adr/README.md", true),
            (1, "adrs/a\nb.md", false),
        ] {
            assert_eq!(
                eligible(profile, path).unwrap(),
                expected,
                "{profile}:{path}"
            );
        }
        assert!(eligible(3, "README.md").is_err());
    }
    #[test]
    fn portable_identity_projection_and_budget() {
        let digest = "a".repeat(64);
        let input = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let c = ImportProjectionContext {
            locator: "docs/adr/é.md",
            scope_json: r#"{"kind":"workspace"}"#,
            provider_id: "p",
            provider_version: "1",
            digest_algorithm: "sha256",
            digest_value: &digest,
            input_digest_json: &input,
            input_index: 7,
            remaining: 1,
            specifiers: &[],
        };
        let bytes = project(1, &c).unwrap();
        assert!(bytes.starts_with(b"EIP1"));
        assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        assert!(project(0, &c).is_err());
        let none = project(1, &ImportProjectionContext { remaining: 0, ..c }).unwrap();
        assert_eq!(none.len(), 24);
        assert_eq!(none[12], 1);
    }
}
