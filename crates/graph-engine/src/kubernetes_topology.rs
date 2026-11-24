//! Rust-owned Kubernetes document interpretation, identity and compact projection.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;
use serde_json::Value;
use std::sync::{Arc, OnceLock};

const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
const MAX_ROWS: usize = 250_000;
static KUBERNETES_PATH: OnceLock<Regex> = OnceLock::new();
static KUBERNETES_MARKERS: OnceLock<[Regex; 3]> = OnceLock::new();

#[derive(Clone)]
struct Entity {
    id: String,
    kind: String,
    scope: Arc<str>,
}
impl Entity {
    fn as_ref(&self) -> CompactEntityRef<'_> {
        CompactEntityRef {
            id: &self.id,
            kind: &self.kind,
            identity_scheme_json: SCHEME,
            scope_json: &self.scope,
        }
    }
}
fn entity(
    namespace: &str,
    kind: &str,
    locator: &str,
    scope: &Arc<str>,
) -> Result<Entity, ComposeError> {
    let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
        return Err(ComposeError::Invalid);
    };
    Ok(Entity {
        id,
        kind: kind.to_owned(),
        scope: scope.clone(),
    })
}
fn text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
}
fn property<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    value.as_object()?.get(name)
}
fn word(out: &mut Vec<u8>, value: usize) -> Result<(), ComposeError> {
    out.extend_from_slice(
        &u32::try_from(value)
            .map_err(|_| ComposeError::Limit)?
            .to_le_bytes(),
    );
    Ok(())
}
fn string(out: &mut Vec<u8>, value: &str) -> Result<(), ComposeError> {
    word(out, value.len())?;
    out.extend_from_slice(value.as_bytes());
    Ok(())
}
#[allow(clippy::too_many_arguments)]
pub fn project(
    source: &[u8],
    locator: &str,
    scope_json: &str,
    provider: &str,
    version: &str,
    algorithm: &str,
    digest: &str,
    digest_json: &str,
    input_index: u32,
    remaining: u32,
) -> Result<Vec<u8>, ComposeError> {
    if source.len() > 4 * 1024 * 1024 {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(scope_json)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    let templated = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let source_text = templated.strip_prefix('\u{feff}').unwrap_or(templated);
    let path = KUBERNETES_PATH.get_or_init(|| {
        Regex::new(
            r"(?i)(?:^|/)(?:k8s|kubernetes|manifests)(?:/|$)|(?:^|/)charts/[^/]+/templates(?:/|$)",
        )
        .expect("static Kubernetes path pattern")
    });
    let markers = KUBERNETES_MARKERS.get_or_init(|| {
        ["apiVersion", "kind", "metadata"].map(|key| {
            Regex::new(&format!(r"(?m)^{key}\s*:")).expect("static Kubernetes marker pattern")
        })
    });
    let probable =
        path.is_match(locator) || markers.iter().all(|marker| marker.is_match(source_text));
    let unsupported = probable
        && (templated.contains("{{")
            || templated.contains("{%- ")
            || templated.contains("{%-\t")
            || templated.contains("{% ")
            || templated.contains("{%\t"));
    let documents = if unsupported || !probable {
        Vec::new()
    } else {
        crate::structured_documents::documents(locator, source)?
    };
    let scope = Arc::<str>::from(scope_json);
    let repo = entity("workspai", "repository", ".", &scope)?;
    let mut ids = Vec::<String>::new();
    let mut subjects = Vec::<Entity>::new();
    let mut objects = Vec::<Entity>::new();
    let mut semantics = Vec::<(String, String)>::new();
    let mut ordinal = 0usize;
    if !unsupported {
        for document in &documents {
            let Some(kind) = text(property(document, "kind")) else {
                continue;
            };
            let Some(api_version) = text(property(document, "apiVersion")) else {
                continue;
            };
            let metadata = property(document, "metadata").and_then(Value::as_object);
            let Some(name) = metadata
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let namespace = metadata
                .and_then(|m| m.get("namespace"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("default");
            let kind_group = if [
                "Deployment",
                "StatefulSet",
                "DaemonSet",
                "Job",
                "CronJob",
                "ReplicaSet",
            ]
            .contains(&kind)
            {
                "deployment"
            } else if ["Service", "Ingress", "Route"].contains(&kind) {
                "service"
            } else {
                "environment"
            };
            let resource = entity(
                "kubernetes",
                kind_group,
                &format!("{kind}/{namespace}/{name}"),
                &scope,
            )?;
            let environment = entity(
                "kubernetes",
                "environment",
                &format!("namespaces/{namespace}"),
                &scope,
            )?;
            let predicate = if kind_group == "deployment" {
                "deployed-as"
            } else {
                "contains"
            };
            if ids.len().saturating_add(2) > remaining as usize
                || ids.len().saturating_add(2) > MAX_ROWS
            {
                return Err(ComposeError::Limit);
            }
            ids.push(format!("fact:k8s:{input_index:08}:{ordinal:08}:{digest}"));
            ordinal += 1;
            subjects.push(repo.clone());
            objects.push(resource.clone());
            semantics.push(("runtime.kubernetes-resource".into(), predicate.into()));
            ids.push(format!(
                "fact:k8s-ns:{input_index:08}:{ordinal:08}:{digest}"
            ));
            ordinal += 1;
            subjects.push(resource);
            objects.push(environment);
            semantics.push(("runtime.kubernetes-namespace".into(), "runs-on".into()));
            let _ = api_version;
        }
    }
    let compact = if ids.is_empty() {
        Vec::new()
    } else {
        let subject_refs = subjects.iter().map(Entity::as_ref).collect::<Vec<_>>();
        let object_refs = objects.iter().map(Entity::as_ref).collect::<Vec<_>>();
        let evidence = format!("evidence:k8s:{input_index:08}");
        let rows = ids
            .iter()
            .enumerate()
            .map(|(i, _id)| ObservedEdgeCompactRow {
                semantics: Some((&semantics[i].0, &semantics[i].1)),
                fact_id: &ids[i],
                evidence_id: &evidence,
                locator,
                digest_algorithm: algorithm,
                digest_value: digest,
                input_digest_json: digest_json,
                object: object_refs[i].clone(),
                extension: None,
                second_extension: None,
            })
            .collect::<Vec<_>>();
        let compact = encode_declared_mixed_compact_with_lifecycle(
            &ObservedEdgeCompactRequest {
                subject: repo.as_ref(),
                scope_json,
                provider_id: provider,
                provider_version: version,
                fact_type: "runtime.kubernetes-resource",
                predicate: "contains",
                derivation: "declared",
                authority: "declared",
                confidence_json: "1",
                rows: &rows,
            },
            &subject_refs,
            "runtime-declaration",
            &["input-change", "deletion"],
        )?;
        if compact.len() > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        compact
    };
    let mut out = b"KTR1".to_vec();
    word(&mut out, usize::from(unsupported))?;
    word(&mut out, ids.len())?;
    for id in &ids {
        string(&mut out, id)?;
    }
    word(&mut out, compact.len())?;
    out.extend_from_slice(&compact);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projects_kubernetes_resources_and_templated_manifests_explicitly() {
        let scope = r#"{"kind":"project"}"#;
        let digest = "ab".repeat(32);
        let result = project(
            b"apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\n  namespace: prod\n",
            "k8s/deploy.yaml",
            scope,
            "provider",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            0,
            100,
        )
        .unwrap();
        assert_eq!(&result[..4], b"KTR1");
        assert_eq!(u32::from_le_bytes(result[4..8].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(result[8..12].try_into().unwrap()), 2);
        let templated = project(
            b"apiVersion: v1\nkind: Deployment\nmetadata:\n  name: {{ .Values.name }}\n",
            "k8s/deploy.yaml",
            scope,
            "provider",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            0,
            100,
        )
        .unwrap();
        assert_eq!(u32::from_le_bytes(templated[4..8].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(templated[8..12].try_into().unwrap()), 0);
    }
}
