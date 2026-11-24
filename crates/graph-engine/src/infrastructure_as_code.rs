//! Rust-owned Dockerfile, Terraform and Helm interpretation and compact projection.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    CompactEntityRef, ObservedEdgeCompactRequest, ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;
use serde_json::Value;
use std::sync::{Arc, OnceLock};

const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
const MAX_ROWS: usize = 250_000;
static DOCKER_FROM: OnceLock<Regex> = OnceLock::new();
static TF_RESOURCE: OnceLock<Regex> = OnceLock::new();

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
struct Row {
    id: String,
    fact_type: String,
    predicate: String,
    subject: Entity,
    object: Entity,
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
fn encode_component(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            output.push(byte as char);
        } else {
            output.push('%');
            output.push_str(&format!("{byte:02X}"));
        }
    }
    output
}
fn resource_kind(resource_type: &str) -> &'static str {
    let lower = resource_type.to_ascii_lowercase();
    if ["db", "sql", "rds", "database"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        "database"
    } else if ["queue", "kafka", "sqs", "pubsub", "servicebus"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        "queue"
    } else {
        "deployment"
    }
}
fn add_row(
    rows: &mut Vec<Row>,
    limit: usize,
    id: String,
    fact_type: &str,
    predicate: &str,
    subject: Entity,
    object: Entity,
) -> Result<(), ComposeError> {
    if rows.len() >= limit {
        return Err(ComposeError::Limit);
    }
    rows.push(Row {
        id,
        fact_type: fact_type.to_owned(),
        predicate: predicate.to_owned(),
        subject,
        object,
    });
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
    let source = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let lower = locator.to_ascii_lowercase();
    let name = locator.rsplit('/').next().unwrap_or(locator);
    let scope = Arc::<str>::from(scope_json);
    let repo = entity("workspai", "repository", ".", &scope)?;
    let limit = (remaining as usize).min(MAX_ROWS);
    let mut rows = Vec::<Row>::new();
    let mut index = 0usize;
    if name.eq_ignore_ascii_case("Dockerfile")
        || name.to_ascii_lowercase().starts_with("dockerfile.")
    {
        let container = entity(
            "infrastructure",
            "container",
            &format!("dockerfile/{locator}"),
            &scope,
        )?;
        add_row(
            &mut rows,
            limit,
            format!("fact:iac:{input_index:08}:{index:08}:{digest}"),
            "runtime.dockerfile",
            "deployed-as",
            repo.clone(),
            container.clone(),
        )?;
        index += 1;
        let from = DOCKER_FROM.get_or_init(|| {
            Regex::new(r"(?im)^\s*FROM\s+([^\s]+)(?:\s+AS\s+([^\s]+))?")
                .expect("static Dockerfile FROM regex")
        });
        for captures in from.captures_iter(source) {
            let Some(image) = captures.get(1).map(|m| m.as_str()) else {
                continue;
            };
            let image_entity = entity(
                "infrastructure",
                "image",
                &format!("images/{}", encode_component(image)),
                &scope,
            )?;
            add_row(
                &mut rows,
                limit,
                format!("fact:iac:{input_index:08}:{index:08}:{digest}"),
                "runtime.dockerfile",
                "requires",
                container.clone(),
                image_entity,
            )?;
            index += 1;
        }
    } else if lower.ends_with(".tf") {
        let resource = TF_RESOURCE.get_or_init(|| {
            Regex::new(r#"(?m)^\s*resource\s+[\"']([^\"']+)[\"']\s+[\"']([^\"']+)[\"']"#)
                .expect("static Terraform resource regex")
        });
        for captures in resource.captures_iter(source) {
            let kind_name = captures.get(1).map(|m| m.as_str()).unwrap_or("resource");
            let resource_name = captures.get(2).map(|m| m.as_str()).unwrap_or("unnamed");
            let kind = resource_kind(kind_name);
            let object = entity(
                "infrastructure",
                kind,
                &format!("terraform/{kind_name}/{resource_name}"),
                &scope,
            )?;
            let predicate = if kind == "deployment" {
                "deployed-as"
            } else {
                "declares"
            };
            add_row(
                &mut rows,
                limit,
                format!("fact:iac:{input_index:08}:{index:08}:{digest}"),
                "runtime.terraform",
                predicate,
                repo.clone(),
                object,
            )?;
            index += 1;
        }
    } else {
        let document = crate::structured_documents::documents(locator, source.as_bytes())?
            .into_iter()
            .next()
            .unwrap_or(Value::Null);
        let chart = document
            .as_object()
            .and_then(|object| object.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(name);
        let object = entity(
            "infrastructure",
            "deployment",
            &format!("helm/{}", encode_component(chart)),
            &scope,
        )?;
        add_row(
            &mut rows,
            limit,
            format!("fact:iac:{input_index:08}:{index:08}:{digest}"),
            "runtime.helm-chart",
            "deployed-as",
            repo.clone(),
            object,
        )?;
    }
    if rows.len() > remaining as usize || rows.len() > MAX_ROWS {
        return Err(ComposeError::Limit);
    }
    let compact = if rows.is_empty() {
        Vec::new()
    } else {
        let subjects = rows
            .iter()
            .map(|row| row.subject.as_ref())
            .collect::<Vec<_>>();
        let objects = rows
            .iter()
            .map(|row| row.object.as_ref())
            .collect::<Vec<_>>();
        let evidence = format!("evidence:iac:{input_index:08}");
        let wire_rows = rows
            .iter()
            .enumerate()
            .map(|(i, row)| ObservedEdgeCompactRow {
                semantics: Some((&row.fact_type, &row.predicate)),
                fact_id: &row.id,
                evidence_id: &evidence,
                locator,
                digest_algorithm: algorithm,
                digest_value: digest,
                input_digest_json: digest_json,
                object: objects[i].clone(),
                extension: None,
                second_extension: None,
            })
            .collect::<Vec<_>>();
        let base = ObservedEdgeCompactRequest {
            subject: repo.as_ref(),
            scope_json,
            provider_id: provider,
            provider_version: version,
            fact_type: "runtime.infrastructure",
            predicate: "declares",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &wire_rows,
        };
        crate::observed_edge_compact::encode_declared_mixed_compact_with_lifecycle(
            &base,
            &subjects,
            "runtime-declaration",
            &["input-change", "deletion"],
        )?
    };
    if compact.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut out = b"IAC1".to_vec();
    word(&mut out, rows.len())?;
    for row in &rows {
        string(&mut out, &row.id)?;
    }
    word(&mut out, compact.len())?;
    out.extend_from_slice(&compact);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_utf8_and_fact_overflow_before_projection() {
        let digest = "ab".repeat(32);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let run = |source: &[u8], remaining| {
            project(
                source,
                "Dockerfile",
                r#"{"kind":"project"}"#,
                "provider",
                "1",
                "sha256",
                &digest,
                &digest_json,
                0,
                remaining,
            )
        };
        assert!(run(&[0xff], 10).is_err());
        assert!(matches!(run(b"FROM node:24", 1), Err(ComposeError::Limit)));
        assert!(run(b"FROM node:24", 2).is_ok());
        assert_eq!(encode_component("a/b: \u{e9}"), "a%2Fb%3A%20%C3%A9");
    }
    fn project_fixture(source: &[u8], locator: &str, index: u32) -> Vec<u8> {
        let digest = "ef".repeat(32);
        project(
            source,
            locator,
            r#"{"kind":"project"}"#,
            "provider",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            index,
            20,
        )
        .unwrap()
    }
    #[test]
    fn projects_dockerfile_images_and_terraform_resources() {
        let docker = project_fixture(
            b"FROM node:24 AS builder\nFROM nginx:stable\n",
            "Dockerfile",
            0,
        );
        assert_eq!(u32::from_le_bytes(docker[4..8].try_into().unwrap()), 3);
        let tf = project_fixture(b"resource \"aws_db_instance\" \"primary\" {}\nresource \"aws_sqs_queue\" \"events\" {}", "infra.tf", 1);
        assert_eq!(u32::from_le_bytes(tf[4..8].try_into().unwrap()), 2);
    }
    #[test]
    fn projects_helm_chart_and_rejects_invalid_yaml() {
        let chart = project_fixture(b"name: checkout\napiVersion: v2\n", "Chart.yaml", 2);
        assert_eq!(u32::from_le_bytes(chart[4..8].try_into().unwrap()), 1);
        let digest = "ef".repeat(32);
        assert!(project(
            b"name: [\n",
            "Chart.yaml",
            r#"{"kind":"project"}"#,
            "provider",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            2,
            20
        )
        .is_err());
    }
}
