//! Rust-owned projection of immutable project generations into workspace facts.

use serde_json::{json, Map, Value};
use std::collections::HashSet;

const MAX_INPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_FACTS: usize = 8_192;
const MAX_STRING_BYTES: usize = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 24 * 1024 * 1024;
const IDENTITY_SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, ()> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(())
}

fn canonical(value: &Value) -> Result<String, ()> {
    serde_json::to_string(value).map_err(|_| ())
}

fn object(fields: impl IntoIterator<Item = (String, Value)>) -> Value {
    Value::Object(fields.into_iter().collect::<Map<_, _>>())
}

fn portable_artifact(value: &str) -> bool {
    !value.starts_with('/')
        && !value.starts_with('\\')
        && !value.as_bytes().get(1).is_some_and(|byte| *byte == b':')
        && !value.split(['/', '\\']).any(|part| part == "..")
}

/// Input is bounded JSON metadata; output WSF2 contains fact IDs and canonical
/// fact JSON. TypeScript only decodes these immutable records and adds the
/// host-owned build timestamp before normal batch admission.
pub fn project_workspace_facts(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > MAX_INPUT_BYTES {
        return Err(());
    }
    let request: Value = serde_json::from_slice(input).map_err(|_| ())?;
    let workspace_id = text(&request, "workspaceId")?;
    let provider_id = text(&request, "providerId")?;
    let provider_version = text(&request, "providerVersion")?;
    let scope = request
        .get("scope")
        .filter(|value| value.is_object())
        .ok_or(())?;
    let projects = request
        .get("projects")
        .and_then(Value::as_array)
        .ok_or(())?;
    let fact_count = projects.len().checked_mul(3).ok_or(())?;
    if projects.is_empty() || fact_count > MAX_FACTS {
        return Err(());
    }

    let mut seen = HashSet::with_capacity(projects.len());
    let workspace_entity = object([
        (
            "id".to_owned(),
            Value::String(format!("workspace:{workspace_id}")),
        ),
        (
            "identityScheme".to_owned(),
            serde_json::from_str(IDENTITY_SCHEME).map_err(|_| ())?,
        ),
        ("kind".to_owned(), Value::String("workspace".to_owned())),
        ("scope".to_owned(), scope.clone()),
    ]);
    let mut facts = Vec::with_capacity(fact_count);

    for (index, project) in projects.iter().enumerate() {
        let identity = text(project, "projectIdentity")?;
        if !seen.insert(identity) {
            return Err(());
        }
        let generation = text(project, "generationId")?;
        let artifact = text(project, "artifactRef")?;
        if !portable_artifact(artifact) {
            return Err(());
        }
        let membership = text(project, "membership")?;
        if !["linked", "member", "dependency"].contains(&membership) {
            return Err(());
        }
        let project_scope = project
            .get("projectScope")
            .filter(|value| value.is_object())
            .ok_or(())?;
        let digest = project
            .get("digest")
            .filter(|value| value.is_object())
            .ok_or(())?;
        let digest_algorithm = text(digest, "algorithm")?;
        let digest_value = text(digest, "value")?;
        if digest_algorithm != "sha256"
            || digest_value.len() < 32
            || digest_value.len() > 256
            || !digest_value.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(());
        }
        let digest = digest.clone();
        let membership_entity = object([
            (
                "id".to_owned(),
                Value::String(format!("workspace-membership:{workspace_id}:{identity}")),
            ),
            (
                "identityScheme".to_owned(),
                serde_json::from_str(IDENTITY_SCHEME).map_err(|_| ())?,
            ),
            ("kind".to_owned(), Value::String("project".to_owned())),
            ("scope".to_owned(), scope.clone()),
        ]);
        let project_entity = object([
            ("id".to_owned(), Value::String(identity.to_owned())),
            (
                "identityScheme".to_owned(),
                serde_json::from_str(IDENTITY_SCHEME).map_err(|_| ())?,
            ),
            ("kind".to_owned(), Value::String("project".to_owned())),
            ("scope".to_owned(), project_scope.clone()),
        ]);
        let generation_entity = object([
            (
                "id".to_owned(),
                Value::String(format!("artifact:{identity}:{generation}")),
            ),
            (
                "identityScheme".to_owned(),
                serde_json::from_str(IDENTITY_SCHEME).map_err(|_| ())?,
            ),
            ("kind".to_owned(), Value::String("artifact".to_owned())),
            ("scope".to_owned(), scope.clone()),
        ]);
        let evidence = json!([{
            "id": format!("evidence:workspace-composition:{identity}:{generation}"),
            "sourceKind": "graph-generation",
            "relativeLocator": artifact,
            "digest": digest,
        }]);
        let base = json!({
            "scope": scope,
            "evidence": evidence,
            "provenance": {"id": provider_id, "version": provider_version},
            "derivation": "declared",
            "authority": "declared",
            "confidence": 1,
            "freshness": {"status": "current"},
            "truthLifecycle": {"invalidatedBy": ["input-change"]},
            "inputDigest": digest,
            "unknownZones": [],
        });
        let specs = [
            (
                format!("fact:workspace-contains:{index:08}:{identity}"),
                "workspace.membership",
                "contains",
                workspace_entity.clone(),
                membership_entity.clone(),
                json!({"relationship": membership}),
            ),
            (
                format!("fact:workspace-project-ref:{index:08}:{identity}"),
                "workspace.project-reference",
                "depends-on",
                membership_entity.clone(),
                project_entity,
                json!({"projectIdentity": identity}),
            ),
            (
                format!("fact:workspace-generation-ref:{index:08}:{generation}"),
                "workspace.generation-reference",
                "depends-on",
                membership_entity,
                generation_entity,
                json!({
                    "graphGeneration": generation,
                    "graphDigest": digest,
                    "projectArtifact": artifact,
                }),
            ),
        ];
        for (fact_id, fact_type, predicate, subject, object, extensions) in specs {
            let mut fact = base.clone();
            let fields = fact.as_object_mut().ok_or(())?;
            fields.insert("factId".to_owned(), Value::String(fact_id));
            fields.insert("factType".to_owned(), Value::String(fact_type.to_owned()));
            fields.insert("subject".to_owned(), subject);
            fields.insert("predicate".to_owned(), Value::String(predicate.to_owned()));
            fields.insert("object".to_owned(), object);
            fields.insert("extensions".to_owned(), extensions);
            let canonical_fact = canonical(&fact)?;
            if canonical_fact.len() > MAX_STRING_BYTES {
                return Err(());
            }
            facts.push(canonical_fact);
        }
    }

    let ids_bytes = facts
        .iter()
        .try_fold(0usize, |total, fact| {
            let value: Value = serde_json::from_str(fact).ok()?;
            let id = value.get("factId")?.as_str()?;
            total
                .checked_add(8)?
                .checked_add(id.len())?
                .checked_add(fact.len())
        })
        .ok_or(())?;
    let output_len = 8usize.checked_add(ids_bytes).ok_or(())?;
    if output_len > MAX_OUTPUT_BYTES {
        return Err(());
    }
    let mut output = Vec::with_capacity(output_len);
    output.extend_from_slice(b"WSF2");
    output.extend_from_slice(&u32::try_from(facts.len()).map_err(|_| ())?.to_le_bytes());
    for fact in facts {
        let value: Value = serde_json::from_str(&fact).map_err(|_| ())?;
        let id = text(&value, "factId")?.as_bytes();
        output.extend_from_slice(&u32::try_from(id.len()).map_err(|_| ())?.to_le_bytes());
        output.extend_from_slice(id);
        output.extend_from_slice(&u32::try_from(fact.len()).map_err(|_| ())?.to_le_bytes());
        output.extend_from_slice(fact.as_bytes());
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::project_workspace_facts;
    use serde_json::Value;

    fn request(project: &str) -> Vec<u8> {
        format!(
            r#"{{"workspaceId":"ws-1","providerId":"workspai.graph.provider.workspace-composition","providerVersion":"0.1.0-candidate","scope":{{"kind":"workspace","workspaceId":"ws-1"}},"projects":[{project}]}}"#
        )
        .into_bytes()
    }

    fn decode(bytes: &[u8]) -> Vec<Value> {
        assert_eq!(&bytes[..4], b"WSF2");
        let count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let mut at = 8;
        let mut facts = Vec::with_capacity(count);
        for _ in 0..count {
            let id_len = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
            at += 4 + id_len;
            let fact_len = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
            at += 4;
            facts.push(serde_json::from_slice(&bytes[at..at + fact_len]).unwrap());
            at += fact_len;
        }
        assert_eq!(at, bytes.len());
        facts
    }

    #[test]
    fn projects_canonical_workspace_facts_with_nested_digest_extension() {
        let input = request(
            r#"{"projectIdentity":"project:alpha","projectScope":{"kind":"project","projectIds":["project:alpha"]},"generationId":"generation:1234567890abcdef","artifactRef":"graphs/alpha.wgf","membership":"member","digest":{"algorithm":"sha256","value":"0123456789abcdef0123456789abcdef","canonicalization":"workspai.graph.canonical-json.v1"}}"#,
        );
        let facts = decode(&project_workspace_facts(&input).unwrap());
        assert_eq!(facts.len(), 3);
        assert_eq!(facts[0]["factType"], "workspace.membership");
        assert_eq!(
            facts[0]["truthLifecycle"]["invalidatedBy"],
            serde_json::json!(["input-change"])
        );
        assert_eq!(facts[1]["object"]["scope"]["kind"], "project");
        assert_eq!(facts[2]["extensions"]["graphDigest"]["algorithm"], "sha256");
    }

    #[test]
    fn rejects_duplicate_membership_and_unsafe_artifact_references() {
        let project = r#"{"projectIdentity":"project:alpha","projectScope":{"kind":"project","projectIds":["project:alpha"]},"generationId":"generation:1","artifactRef":"graphs/alpha.wgf","membership":"member","digest":{"algorithm":"sha256","value":"0123456789abcdef0123456789abcdef"}}"#;
        assert!(project_workspace_facts(&request(&format!("{project},{project}"))).is_err());
        assert!(project_workspace_facts(&request(
            &project.replace("graphs/alpha.wgf", "../alpha.wgf")
        ))
        .is_err());
    }
}
