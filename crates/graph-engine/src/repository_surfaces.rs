//! Inventory-only surface classification and portable fact projection.
//! The host carries locators and opaque WGF; it does not classify or resolve IDs.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::ecmascript_import_projection::ImportProjectionContext;
use crate::observed_edge_compact::{
    encode_mixed_sources, CompactEntityRef, ObservedEdgeCompactRequest, ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;
use std::sync::OnceLock;
#[derive(Clone, Copy, Debug, PartialEq)]
struct Surface {
    kind: &'static str,
    family: &'static str,
    predicate: &'static str,
    source: &'static str,
}
fn classify(locator: &str) -> Vec<Surface> {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns=PATTERNS.get_or_init(|| [
        r"(?:^|/)(?:openapi|swagger|asyncapi)(?:\.[^/]+)?\.(?:json|ya?ml)$|(?:^|/)contracts?/[^/]+\.(?:json|ya?ml|proto|graphql|gql)$|\.(?:proto|graphql|gql)$",
        r"^(?:openapi|swagger|asyncapi)(?:\.[^.]+)?\.(?:json|ya?ml)$",
        r"(?:^|/)(?:openapi|swagger|asyncapi)(?:/|$)",
        r"\.(?:json|ya?ml)$",
        r"\.(?:mat|fig|mlx|mlapp|mltbx|mlappinstall|mlpkginstall|p)$|\.mex[a-z0-9_]*$",
        r"(?:^|/)(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$",
        r"(?:^|/)\.devcontainer(?:/|$)",
        r"^dockerfile(?:\.[^\r\n\x{2028}\x{2029}]+)?$|\.tf$|^chart\.ya?ml$",
        r"(?:^|/)(?:k8s|kubernetes)/[^/]+\.ya?ml$",
        r"(?:^|/)(?:\.github/workflows|\.circleci|\.buildkite|\.tekton)/[^/]+\.ya?ml$|(?:^|/)prow/[^/]+\.(?:sh|py)$",
        r"^(?:\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|jenkinsfile|bitbucket-pipelines\.ya?ml|\.woodpecker\.ya?ml|\.drone\.ya?ml|\.travis\.ya?ml|appveyor\.ya?ml|circle\.yml)$",
    ].iter().enumerate().map(|(i,s)| Regex::new(&if matches!(i,1|2|3|5|6|7|9|10) {format!("(?i){s}")} else {(*s).to_owned()}).unwrap()).collect());
    let path = locator.to_lowercase();
    let name = path.rsplit('/').next().unwrap_or(&path);
    // Match the original non-multiline ECMAScript end anchors strictly.
    let terminal = |re: &Regex, s: &str| re.is_match(s);
    let mut rows = Vec::with_capacity(5);
    if terminal(&patterns[0], &path)
        || terminal(&patterns[1], name)
        || (patterns[2].is_match(&path) && terminal(&patterns[3], name))
    {
        rows.push(Surface {
            kind: "contract",
            family: "declaration.contract",
            predicate: "declares",
            source: "contract-declaration",
        });
    }
    if terminal(&patterns[4], &path) {
        rows.push(Surface {
            kind: "artifact",
            family: "artifact.matlab",
            predicate: "declares",
            source: "matlab-artifact",
        });
    }
    if name == "dockerfile"
        || name.starts_with("dockerfile.")
        || terminal(&patterns[5], &path)
        || (!patterns[6].is_match(&path) && terminal(&patterns[7], name))
        || terminal(&patterns[8], &path)
    {
        rows.push(Surface {
            kind: "container",
            family: "declaration.runtime",
            predicate: "declares",
            source: "runtime-declaration",
        });
    }
    if terminal(&patterns[9], &path) || terminal(&patterns[10], name) {
        rows.push(Surface {
            kind: "workflow",
            family: "delivery.workflow",
            predicate: "contains",
            source: "delivery-declaration",
        });
    }
    let is_test = path
        .split('/')
        .any(|s| matches!(s, "test" | "tests" | "spec" | "specs" | "__tests__"))
        || name.rfind('.').filter(|p| *p > 0).is_some_and(|p| {
            let stem = &name[..p];
            stem.ends_with(".test")
                || stem.ends_with(".spec")
                || stem.ends_with("_test")
                || stem.starts_with("test_")
        });
    if is_test {
        rows.push(Surface {
            kind: "test",
            family: "delivery.test",
            predicate: "contains",
            source: "test-source",
        });
    }
    rows
}
pub fn eligible(locator: &str) -> bool {
    !classify(locator).is_empty()
}
pub fn project(c: &ImportProjectionContext<'_>) -> Result<Vec<u8>, ComposeError> {
    let surfaces = classify(c.locator);
    if surfaces.is_empty() || c.remaining < surfaces.len() as u32 || c.remaining > 100_000 {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(c.scope_json)?;
    crate::json_strict::validate_object_fragment(c.input_digest_json)?;
    let IdentityResult::Accepted { id: repository, .. } =
        resolve("workspai", "repository", ".", false)
    else {
        return Err(ComposeError::Invalid);
    };
    let mut objects = Vec::with_capacity(surfaces.len());
    let mut facts = Vec::with_capacity(surfaces.len());
    for (index, surface) in surfaces.iter().enumerate() {
        let IdentityResult::Accepted { id: object, .. } = resolve(
            &format!("repository-{}", surface.kind),
            surface.kind,
            c.locator,
            false,
        ) else {
            return Err(ComposeError::Invalid);
        };
        objects.push(object);
        facts.push(format!(
            "fact:repository-surface:{:08}:{:02}:{}",
            c.input_index, index, c.digest_value
        ));
    }
    let evidence = format!("evidence:repository-surface:{:08}", c.input_index);
    let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
    let rows: Vec<_> = surfaces
        .iter()
        .enumerate()
        .map(|(i, s)| ObservedEdgeCompactRow {
            semantics: Some((s.family, s.predicate)),
            fact_id: &facts[i],
            evidence_id: &evidence,
            locator: c.locator,
            digest_algorithm: c.digest_algorithm,
            digest_value: c.digest_value,
            input_digest_json: c.input_digest_json,
            object: CompactEntityRef {
                id: &objects[i],
                kind: s.kind,
                identity_scheme_json: scheme,
                scope_json: c.scope_json,
            },
            extension: None,
            second_extension: None,
        })
        .collect();
    let kinds: Vec<_> = surfaces.iter().map(|s| s.source).collect();
    let bytes = encode_mixed_sources(
        &ObservedEdgeCompactRequest {
            subject: CompactEntityRef {
                id: &repository,
                kind: "repository",
                identity_scheme_json: scheme,
                scope_json: c.scope_json,
            },
            scope_json: c.scope_json,
            provider_id: c.provider_id,
            provider_version: c.provider_version,
            fact_type: surfaces[0].family,
            predicate: surfaces[0].predicate,
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &rows,
        },
        &kinds,
    )?;
    let needed = facts
        .iter()
        .try_fold(32usize, |n, f| {
            n.checked_add(4 + f.len()).ok_or(ComposeError::Limit)
        })?
        .checked_add(bytes.len())
        .ok_or(ComposeError::Limit)?;
    if needed > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    };
    let mut out = Vec::with_capacity(needed);
    out.extend_from_slice(b"EIP1");
    out.resize(24, 0);
    out[16..20].copy_from_slice(&(facts.len() as u32).to_le_bytes());
    out[20..24].copy_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(facts.len() as u32).to_le_bytes());
    for fact in facts {
        out.extend_from_slice(&(fact.len() as u32).to_le_bytes());
        out.extend_from_slice(fact.as_bytes());
    }
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&bytes);
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlapping_classification_and_exclusions() {
        assert_eq!(
            classify("tests/contract.proto")
                .iter()
                .map(|s| s.kind)
                .collect::<Vec<_>>(),
            vec!["contract", "test"]
        );
        assert_eq!(
            classify(".github/workflows/test_ci.yml")
                .iter()
                .map(|s| s.kind)
                .collect::<Vec<_>>(),
            vec!["workflow", "test"]
        );
        assert_eq!(classify("tests/Dockerfile").len(), 2);
        assert!(!eligible(".devcontainer/Chart.yaml"));
        assert!(eligible("nested/OPENAPI/foo.json"));
        assert!(eligible("a.MEXW64"));
        assert!(!eligible("a.mexΩ"));
        assert!(!eligible("ordinary.ts"));
        assert!(!eligible("a/openapi.json\n"));
        assert!(!eligible("a/openapi.json\n\n"));
        assert!(eligible("ſwagger.yaml"));
        assert!(eligible("Jenkinſfile"));
    }
}
