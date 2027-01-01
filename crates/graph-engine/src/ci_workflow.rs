//! Rust-owned CI workflow interpretation, identity and compact projection.
use crate::compose::{ComposeError, Reader, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;
use serde_json::Value;
use std::sync::{Arc, OnceLock};

const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
const MAX_ROWS: usize = 100_000;
static JENKINS_STAGE: OnceLock<Regex> = OnceLock::new();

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
fn push_unique(out: &mut Vec<String>, value: &str) {
    let value = value.trim();
    if !value.is_empty() {
        out.push(value.to_owned());
    }
}
fn object_keys(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_object)
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default()
}
fn string_list(value: Option<&Value>) -> Vec<String> {
    let Some(value) = value else {
        return Vec::new();
    };
    let mut out = Vec::new();
    match value {
        Value::Array(items) => {
            for item in items {
                if let Some(s) = item.as_str() {
                    push_unique(&mut out, s);
                }
            }
        }
        Value::Object(map) => {
            for key in map.keys() {
                push_unique(&mut out, key);
            }
        }
        Value::String(s) if !s.trim().is_empty() => push_unique(&mut out, s.trim()),
        _ => {}
    }
    out
}
fn ci_jobs(
    locator: &str,
    source: &str,
    document: Option<&Value>,
) -> Result<Vec<String>, ComposeError> {
    let name = locator.rsplit('/').next().unwrap_or(locator);
    let mut jobs = Vec::new();
    if name == "Jenkinsfile" {
        let stage = JENKINS_STAGE.get_or_init(|| {
            Regex::new(r#"\bstage\s*\(\s*[\"']([^\"']+)[\"']"#)
                .expect("static Jenkins stage pattern is valid")
        });
        for captures in stage.captures_iter(source) {
            if let Some(m) = captures.get(1) {
                push_unique(&mut jobs, m.as_str());
            }
        }
    } else if (locator.to_ascii_lowercase().contains("/prow/")
        || locator.to_ascii_lowercase().starts_with("prow/"))
        && (name.to_ascii_lowercase().ends_with(".sh")
            || name.to_ascii_lowercase().ends_with(".py"))
    {
        push_unique(&mut jobs, &name[..name.len() - 3]);
    } else if let Some(doc) = document.and_then(Value::as_object) {
        if locator
            .split('/')
            .any(|segment| segment.to_ascii_lowercase().starts_with(".gitlab-ci."))
        {
            let reserved = [
                "stages",
                "variables",
                "workflow",
                "include",
                "default",
                "image",
                "services",
                "cache",
                "before_script",
                "after_script",
            ];
            for key in doc.keys() {
                if !key.starts_with('.') && !reserved.contains(&key.as_str()) {
                    push_unique(&mut jobs, key);
                }
            }
        } else {
            for key in object_keys(doc.get("jobs")) {
                push_unique(&mut jobs, &key);
            }
            if let Some(workflows) = doc.get("workflows").and_then(Value::as_object) {
                for key in object_keys(workflows.get("jobs")) {
                    push_unique(&mut jobs, &key);
                }
            }
            for stage in string_list(doc.get("stages")) {
                push_unique(&mut jobs, &stage);
            }
        }
    }
    jobs.sort_by(|left, right| crate::collate::compare_canonical_key(left, right));
    jobs.dedup();
    Ok(jobs)
}

pub fn parse(source: &[u8], locator: &str) -> Result<Vec<u8>, ComposeError> {
    if source.len() > 4 * 1024 * 1024 {
        return Err(ComposeError::Limit);
    }
    let source_text = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let source_text = source_text.strip_prefix('\u{feff}').unwrap_or(source_text);
    let name = locator.rsplit('/').next().unwrap_or(locator);
    let document = if name == "Jenkinsfile"
        || name.to_ascii_lowercase().ends_with(".sh")
        || name.to_ascii_lowercase().ends_with(".py")
    {
        None
    } else {
        crate::structured_documents::documents(locator, source)?
            .into_iter()
            .next()
    };
    let jobs = ci_jobs(locator, source_text, document.as_ref())?;
    let jobs = if jobs.is_empty() {
        vec!["pipeline".to_owned()]
    } else {
        jobs
    };
    if jobs.len() >= MAX_ROWS {
        return Err(ComposeError::Limit);
    }
    let mut out = b"CTD1".to_vec();
    word(&mut out, jobs.len())?;
    for job in &jobs {
        string(&mut out, job)?;
    }
    if out.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub fn project(
    plan: &[u8],
    order: &[u32],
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
    crate::json_strict::validate_object_fragment(scope_json)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    if plan.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut reader = Reader::new(plan);
    if reader.bytes(4)? != b"CTD1" {
        return Err(ComposeError::Invalid);
    }
    let count = reader.fixed_u32()? as usize;
    if count == 0 || count >= MAX_ROWS || count > reader.rest() / 4 || count != order.len() {
        return Err(ComposeError::Limit);
    }
    let mut names = Vec::with_capacity(count);
    for _ in 0..count {
        let length = reader.fixed_u32()? as usize;
        let name = std::str::from_utf8(reader.bytes(length)?).map_err(|_| ComposeError::Invalid)?;
        if name.is_empty() {
            return Err(ComposeError::Invalid);
        }
        names.push(name);
    }
    if reader.rest() != 0 {
        return Err(ComposeError::Invalid);
    }
    let mut seen = vec![false; count];
    let mut jobs = Vec::with_capacity(count);
    for index in order {
        let index = *index as usize;
        if index >= count || seen[index] {
            return Err(ComposeError::Invalid);
        }
        seen[index] = true;
        jobs.push(names[index]);
    }
    let row_count = 1usize.checked_add(jobs.len()).ok_or(ComposeError::Limit)?;
    if row_count > remaining as usize || row_count > MAX_ROWS {
        return Err(ComposeError::Limit);
    }
    let scope = Arc::<str>::from(scope_json);
    let repo = entity("workspai", "repository", ".", &scope)?;
    let pipeline = entity("ci-workflow", "pipeline", locator, &scope)?;
    let mut ids = Vec::with_capacity(row_count);
    let mut subjects = Vec::with_capacity(row_count);
    let mut objects = Vec::with_capacity(row_count);
    let mut semantics = Vec::with_capacity(row_count);
    ids.push(format!("fact:ci-pipeline:{input_index:08}:{digest}"));
    subjects.push(repo.clone());
    objects.push(pipeline.clone());
    semantics.push(("delivery.ci-pipeline".to_owned(), "contains".to_owned()));
    for (job_index, job) in jobs.iter().enumerate() {
        let command = entity(
            "ci-workflow",
            "command",
            &format!("{locator}#{job}"),
            &scope,
        )?;
        ids.push(format!(
            "fact:ci-job:{input_index:08}:{job_index:08}:{digest}"
        ));
        subjects.push(pipeline.clone());
        objects.push(command);
        semantics.push(("delivery.ci-job".to_owned(), "contains".to_owned()));
    }
    let subject_refs = subjects.iter().map(Entity::as_ref).collect::<Vec<_>>();
    let object_refs = objects.iter().map(Entity::as_ref).collect::<Vec<_>>();
    let evidence = format!("evidence:ci:{input_index:08}");
    let rows = ids
        .iter()
        .enumerate()
        .map(|(i, id)| ObservedEdgeCompactRow {
            semantics: Some((&semantics[i].0, &semantics[i].1)),
            fact_id: id,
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
            fact_type: "delivery.ci-pipeline",
            predicate: "contains",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &rows,
        },
        &subject_refs,
        "delivery-declaration",
        &["input-change", "deletion"],
    )?;
    if compact.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut out = b"CTR1".to_vec();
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
    fn rejects_truncated_plans_duplicate_order_and_fact_budget() {
        let plan = parse(b"jobs: { test: {}, build: {} }", "ci.yml").unwrap();
        let digest = "ab".repeat(32);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let run = |bytes: &[u8], order: &[u32], remaining| {
            project(
                bytes,
                order,
                "ci.yml",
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
        for end in 0..plan.len() {
            assert!(run(&plan[..end], &[0, 1], 20).is_err());
        }
        assert!(run(&plan, &[0, 0], 20).is_err());
        assert!(run(&plan, &[0, 2], 20).is_err());
        assert!(run(&plan, &[0, 1], 2).is_err());
        assert!(run(&plan, &[1, 0], 3).is_ok());
    }
    #[allow(clippy::too_many_arguments)]
    fn project_source(
        source: &[u8],
        locator: &str,
        scope: &str,
        provider: &str,
        version: &str,
        algorithm: &str,
        digest: &str,
        digest_json: &str,
        index: u32,
        remaining: u32,
    ) -> Result<Vec<u8>, ComposeError> {
        let plan = parse(source, locator)?;
        let count = u32::from_le_bytes(plan[4..8].try_into().unwrap());
        project(
            &plan,
            &(0..count).collect::<Vec<_>>(),
            locator,
            scope,
            provider,
            version,
            algorithm,
            digest,
            digest_json,
            index,
            remaining,
        )
    }
    #[test]
    fn projects_workflow_jobs_and_default_pipeline_in_rust() {
        let digest = "ab".repeat(32);
        let wire = project_source(
            br#"jobs: {build: {}, test: {}}"#,
            ".github/workflows/ci.yml",
            r#"{"kind":"project"}"#,
            "provider",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            0,
            20,
        )
        .unwrap();
        assert_eq!(&wire[..4], b"CTR1");
        assert_eq!(u32::from_le_bytes(wire[4..8].try_into().unwrap()), 3);
    }
    #[test]
    fn projects_jenkins_stage_names_without_yaml_decode() {
        let digest = "cd".repeat(32);
        let wire = project_source(
            b"stage('Build') {}\nstage(\"Test\") {}",
            "Jenkinsfile",
            r#"{"kind":"project"}"#,
            "provider",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
            1,
            20,
        )
        .unwrap();
        assert_eq!(u32::from_le_bytes(wire[4..8].try_into().unwrap()), 3);
    }
}
