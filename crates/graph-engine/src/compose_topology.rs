//! Bounded Compose repository semantics, portable identity and WGF projection.
//! The host supplies locale ranks only; source parsing and all fact construction
//! remain Rust-owned. The opaque plan avoids parsing YAML on the projection call.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, uri_encode, IdentityResult};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const MAX_SOURCE: usize = 4 * 1024 * 1024;
const MAX_INPUTS: usize = 10_000;
const MAX_SERVICES: usize = 10_000;
const MAX_DEPENDENCIES: usize = 10_000;
const MAX_FACTS: usize = 250_000;
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}
impl<'a> Reader<'a> {
    fn word(&mut self) -> Result<u32, ComposeError> {
        let bytes = self.take(4)?;
        Ok(u32::from_le_bytes(bytes.try_into().unwrap()))
    }
    fn take(&mut self, count: usize) -> Result<&'a [u8], ComposeError> {
        let end = self.at.checked_add(count).ok_or(ComposeError::Limit)?;
        let result = self.bytes.get(self.at..end).ok_or(ComposeError::Invalid)?;
        self.at = end;
        Ok(result)
    }
    fn blob(&mut self) -> Result<&'a [u8], ComposeError> {
        let length = self.word()? as usize;
        if length > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        self.take(length)
    }
    fn text(&mut self) -> Result<&'a str, ComposeError> {
        std::str::from_utf8(self.blob()?).map_err(|_| ComposeError::Invalid)
    }
    fn done(&self) -> Result<(), ComposeError> {
        if self.at == self.bytes.len() {
            Ok(())
        } else {
            Err(ComposeError::Invalid)
        }
    }
}
fn write(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), ComposeError> {
    if bytes.len() > MAX_COMPACT_INPUT_BYTES.saturating_sub(out.len()) {
        return Err(ComposeError::Limit);
    }
    out.extend_from_slice(bytes);
    Ok(())
}
fn word(out: &mut Vec<u8>, value: usize) -> Result<(), ComposeError> {
    write(
        out,
        &u32::try_from(value)
            .map_err(|_| ComposeError::Limit)?
            .to_le_bytes(),
    )
}
fn blob(out: &mut Vec<u8>, value: &[u8]) -> Result<(), ComposeError> {
    if value.len().saturating_add(4) > MAX_COMPACT_INPUT_BYTES.saturating_sub(out.len()) {
        return Err(ComposeError::Limit);
    }
    word(out, value.len())?;
    write(out, value)
}
fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, ComposeError> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or(ComposeError::Invalid)
}
fn array<'a>(value: &'a Value, key: &str) -> Result<&'a Vec<Value>, ComposeError> {
    value
        .get(key)
        .and_then(Value::as_array)
        .ok_or(ComposeError::Invalid)
}
fn parse_document(source: &[u8]) -> Result<(Vec<Value>, Vec<String>), &'static str> {
    let (yaml, document) = crate::structured_documents::single_document_with_order(source)
        .map_err(|_| "Compose YAML is not valid under the safe core schema.")?;
    if document.is_null() {
        return Ok((Vec::new(), Vec::new()));
    }
    let root = document
        .as_object()
        .ok_or("Compose document root must be a mapping.")?;
    let Some(services) = root.get("services") else {
        return Ok((Vec::new(), Vec::new()));
    };
    let services = services
        .as_object()
        .ok_or("Compose services must be a mapping.")?;
    if services.len() > MAX_SERVICES {
        return Err("Compose service count exceeds the limit.");
    }
    let mut output = Vec::new();
    let mut invalid = Vec::new();
    let native_services = yaml
        .as_mapping_get("services")
        .and_then(|value| value.as_mapping())
        .ok_or("Compose services must be a mapping.")?;
    // JSON object maps are lexically ordered; the YAML mapping carries the
    // source order required when ICU considers distinct spellings equivalent.
    for (native_name, native_value) in native_services {
        let name = native_name
            .as_str()
            .ok_or("Compose YAML is not valid under the safe core schema.")?;
        let value = services
            .get(name)
            .ok_or("Compose service definition is unavailable.")?;
        let Some(definition) = value.as_object().filter(|_| !name.trim().is_empty()) else {
            invalid.push(if name.is_empty() {
                "<empty>".to_owned()
            } else {
                name.to_owned()
            });
            continue;
        };
        let mut dependencies = Vec::new();
        match definition.get("depends_on") {
            Some(Value::Array(items)) => {
                dependencies.extend(
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                );
            }
            Some(Value::Object(_)) => {
                dependencies.extend(
                    native_value
                        .as_mapping_get("depends_on")
                        .and_then(|value| value.as_mapping())
                        .into_iter()
                        .flat_map(|items| items.keys())
                        .filter_map(|value| value.as_str())
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                );
            }
            _ => {}
        }
        let mut seen_dependencies = HashSet::new();
        dependencies.retain(|dependency| seen_dependencies.insert(dependency.clone()));
        if dependencies.len() > MAX_DEPENDENCIES {
            return Err("Compose dependency count exceeds the per-service limit.");
        }
        let image = definition
            .get("image")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        output.push(json!({ "name": name, "dependencies": dependencies, "image": image }));
    }
    Ok((output, invalid))
}

fn parse_repository(payload: &[u8]) -> Result<Vec<u8>, ComposeError> {
    if payload.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut reader = Reader {
        bytes: payload,
        at: 0,
    };
    if reader.take(4)? != b"CPT1" {
        return Err(ComposeError::Invalid);
    }
    let count = reader.word()? as usize;
    if count > MAX_INPUTS || count > payload.len().saturating_sub(reader.at) / 24 {
        return Err(ComposeError::Limit);
    }
    let mut plans = Vec::with_capacity(count);
    let mut keys = HashSet::<String>::new();
    let mut indices = HashSet::new();
    let mut total_source = 0usize;
    for _ in 0..count {
        let index = reader.word()?;
        if !indices.insert(index) {
            return Err(ComposeError::Invalid);
        }
        let locator = reader.text()?;
        let algorithm = reader.text()?;
        let digest = reader.text()?;
        let digest_json = reader.text()?;
        crate::json_strict::validate_object_fragment(digest_json)?;
        let source = reader.blob()?;
        total_source = total_source
            .checked_add(source.len())
            .ok_or(ComposeError::Limit)?;
        if total_source > MAX_SOURCE {
            return Err(ComposeError::Limit);
        }
        let mut plan = json!({ "index": index, "locator": locator, "algorithm": algorithm, "digest": digest, "digestJson": digest_json });
        match parse_document(source) {
            Ok((services, invalid)) => {
                for service in &services {
                    keys.insert(text(service, "name")?.to_owned());
                    keys.extend(
                        array(service, "dependencies")?
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned),
                    );
                }
                keys.extend(invalid.iter().cloned());
                plan["services"] = json!(services);
                plan["invalid"] = json!(invalid);
            }
            Err(message) => {
                plan["error"] = json!(message);
            }
        }
        plans.push(plan);
    }
    reader.done()?;
    let plan = serde_json::to_vec(&plans).map_err(|_| ComposeError::Invalid)?;
    if plan.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut keys = keys.into_iter().collect::<Vec<_>>();
    keys.sort();
    let mut out = b"CPO1".to_vec();
    word(&mut out, keys.len())?;
    for key in keys {
        blob(&mut out, key.as_bytes())?;
    }
    blob(&mut out, &plan)?;
    Ok(out)
}

#[derive(Clone)]
struct Entity {
    id: Arc<str>,
    kind: &'static str,
}
impl Entity {
    fn new(namespace: &str, kind: &'static str, locator: &str) -> Result<Self, ComposeError> {
        let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
            return Err(ComposeError::Invalid);
        };
        Ok(Self {
            id: Arc::from(id),
            kind,
        })
    }
    fn reference<'a>(&'a self, scope: &'a str) -> CompactEntityRef<'a> {
        CompactEntityRef {
            id: &self.id,
            kind: self.kind,
            identity_scheme_json: SCHEME,
            scope_json: scope,
        }
    }
}
struct Row {
    subject: Entity,
    object: Entity,
    family: &'static str,
    predicate: &'static str,
}
fn append(
    rows: &mut Vec<Row>,
    remaining: usize,
    subject: Entity,
    object: Entity,
    family: &'static str,
    predicate: &'static str,
) -> Result<(), &'static str> {
    if rows.len() >= remaining {
        return Err("Compose fact limit exceeded.");
    }
    rows.push(Row {
        subject,
        object,
        family,
        predicate,
    });
    Ok(())
}
fn service_entity(
    cache: &mut HashMap<(&'static str, String), Entity>,
    kind: &'static str,
    name: &str,
) -> Result<Entity, &'static str> {
    let key = (kind, name.to_owned());
    if let Some(entity) = cache.get(&key) {
        return Ok(entity.clone());
    }
    let (namespace, prefix) = match kind {
        "container" => ("compose-container", "containers"),
        "image" => ("compose-image", "images"),
        _ => ("compose-service", "services"),
    };
    let entity = Entity::new(namespace, kind, &format!("{prefix}/{}", uri_encode(name)))
        .map_err(|_| "Compose service identity could not be resolved.")?;
    cache.insert(key, entity.clone());
    Ok(entity)
}
fn build_rows(
    cache: &mut HashMap<(&'static str, String), Entity>,
    plan: &Value,
    declared: &HashSet<&str>,
    ranks: &HashMap<&str, usize>,
    remaining: usize,
    rows: &mut Vec<Row>,
    unresolved: &mut Vec<Value>,
) -> Result<(), &'static str> {
    let services = array(plan, "services").map_err(|_| "Compose input missing.")?;
    let locator = text(plan, "locator").map_err(|_| "Compose input missing.")?;
    let mut services = services.iter().collect::<Vec<_>>();
    services.sort_by_key(|service| ranks[text(service, "name").unwrap()]);
    let repo = Entity::new("workspai", "repository", ".")
        .map_err(|_| "Compose repository identity could not be resolved.")?;
    let file = Entity::new("workspai", "file", locator)
        .map_err(|_| "Compose file identity could not be resolved.")?;
    for service in services {
        let name = text(service, "name").map_err(|_| "Compose input missing.")?;
        let service_ref = service_entity(cache, "service", name)?;
        let container_ref = service_entity(cache, "container", name)?;
        append(
            rows,
            remaining,
            repo.clone(),
            service_ref.clone(),
            "runtime.compose-service",
            "contains",
        )?;
        append(
            rows,
            remaining,
            service_ref.clone(),
            file.clone(),
            "runtime.compose-configuration",
            "configured-by",
        )?;
        append(
            rows,
            remaining,
            service_ref.clone(),
            container_ref.clone(),
            "runtime.compose-container",
            "deployed-as",
        )?;
        if let Some(image) = service.get("image").and_then(Value::as_str) {
            append(
                rows,
                remaining,
                container_ref.clone(),
                service_entity(cache, "image", image)?,
                "runtime.compose-image",
                "requires",
            )?;
        }
        let mut dependencies = array(service, "dependencies")
            .map_err(|_| "Compose input missing.")?
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect::<Vec<_>>();
        dependencies.sort_by_key(|name| ranks[name]);
        for dependency in dependencies {
            append(
                rows,
                remaining,
                service_ref.clone(),
                service_entity(cache, "service", dependency)?,
                "runtime.compose-dependency",
                "depends-on",
            )?;
            if !declared.contains(dependency) {
                unresolved.push(json!([name, dependency]));
            }
        }
    }
    Ok(())
}
fn project_repository(
    scope: &str,
    provider: &str,
    version: &str,
    payload: &[u8],
    remaining: u32,
) -> Result<Vec<u8>, ComposeError> {
    crate::json_strict::validate_object_fragment(scope)?;
    if remaining as usize > MAX_FACTS || payload.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut reader = Reader {
        bytes: payload,
        at: 0,
    };
    if reader.take(4)? != b"CPP1" {
        return Err(ComposeError::Invalid);
    }
    let plan_bytes = reader.blob()?;
    let plans: Vec<Value> =
        serde_json::from_slice(plan_bytes).map_err(|_| ComposeError::Invalid)?;
    if plans.len() > MAX_INPUTS {
        return Err(ComposeError::Limit);
    }
    let rank_count = reader.word()? as usize;
    if rank_count > MAX_FACTS || rank_count > payload.len().saturating_sub(reader.at) / 4 {
        return Err(ComposeError::Limit);
    }
    let mut ranks = HashMap::with_capacity(rank_count);
    for _ in 0..rank_count {
        let key = reader.text()?;
        let rank = reader.word()? as usize;
        if rank >= rank_count || ranks.insert(key, rank).is_some() {
            return Err(ComposeError::Invalid);
        }
    }
    reader.done()?;
    let mut expected_keys = HashSet::new();
    let mut declared = HashSet::new();
    let mut indices = HashSet::new();
    for plan in &plans {
        if !indices.insert(
            plan.get("index")
                .and_then(Value::as_u64)
                .filter(|v| *v <= u32::MAX as u64)
                .ok_or(ComposeError::Invalid)?,
        ) {
            return Err(ComposeError::Invalid);
        }
        text(plan, "locator")?;
        text(plan, "algorithm")?;
        text(plan, "digest")?;
        crate::json_strict::validate_object_fragment(text(plan, "digestJson")?)?;
        if let Some(error) = plan.get("error") {
            if !error.is_string() {
                return Err(ComposeError::Invalid);
            }
            continue;
        }
        let services = array(plan, "services")?;
        if services.len() > MAX_SERVICES {
            return Err(ComposeError::Limit);
        }
        for service in services {
            let name = text(service, "name")?;
            expected_keys.insert(name);
            declared.insert(name);
            let dependencies = array(service, "dependencies")?;
            if dependencies.len() > MAX_DEPENDENCIES {
                return Err(ComposeError::Limit);
            }
            for dependency in dependencies {
                expected_keys.insert(dependency.as_str().ok_or(ComposeError::Invalid)?);
            }
            if !matches!(
                service.get("image"),
                Some(Value::Null) | Some(Value::String(_))
            ) {
                return Err(ComposeError::Invalid);
            }
        }
        for invalid in array(plan, "invalid")? {
            expected_keys.insert(invalid.as_str().ok_or(ComposeError::Invalid)?);
        }
    }
    if expected_keys.len() != ranks.len()
        || expected_keys.iter().any(|key| !ranks.contains_key(key))
    {
        return Err(ComposeError::Invalid);
    }
    let mut out = b"CPL2".to_vec();
    word(&mut out, plans.len())?;
    let mut remaining = remaining as usize;
    let mut entities = HashMap::new();
    for plan in &plans {
        let input_index = plan["index"].as_u64().unwrap() as u32;
        let locator = text(plan, "locator")?;
        let digest = text(plan, "digest")?;
        let mut rows = Vec::new();
        let mut unresolved = Vec::new();
        let mut invalid = Vec::new();
        let mut error = plan.get("error").and_then(Value::as_str);
        if error.is_none() {
            error = build_rows(
                &mut entities,
                plan,
                &declared,
                &ranks,
                remaining,
                &mut rows,
                &mut unresolved,
            )
            .err();
            if error.is_none() {
                invalid = array(plan, "invalid")?
                    .iter()
                    .map(|v| v.as_str().unwrap())
                    .collect::<Vec<_>>();
                invalid.sort_by_key(|name| ranks[name]);
            }
        }
        remaining -= rows.len();
        let ids = (0..rows.len())
            .map(|index| format!("fact:compose-topology:{input_index:08}:{index:08}:{digest}"))
            .collect::<Vec<_>>();
        let evidence = format!("evidence:compose-topology:{input_index:08}");
        word(&mut out, input_index as usize)?;
        let quality = serde_json::to_vec(
            &json!({ "error": error, "invalid": invalid, "unresolved": unresolved }),
        )
        .map_err(|_| ComposeError::Invalid)?;
        blob(&mut out, &quality)?;
        word(&mut out, rows.len().div_ceil(512))?;
        for (chunk_index, rows) in rows.chunks(512).enumerate() {
            let start = chunk_index * 512;
            let ids = &ids[start..start + rows.len()];
            let subjects = rows
                .iter()
                .map(|row| row.subject.reference(scope))
                .collect::<Vec<_>>();
            let compact_rows = rows
                .iter()
                .enumerate()
                .map(|(index, row)| ObservedEdgeCompactRow {
                    semantics: Some((row.family, row.predicate)),
                    fact_id: &ids[index],
                    evidence_id: &evidence,
                    locator,
                    digest_algorithm: text(plan, "algorithm").unwrap(),
                    digest_value: digest,
                    input_digest_json: text(plan, "digestJson").unwrap(),
                    object: row.object.reference(scope),
                    extension: None,
                    second_extension: None,
                })
                .collect::<Vec<_>>();
            let compact = encode_declared_mixed_compact_with_lifecycle(
                &ObservedEdgeCompactRequest {
                    subject: subjects[0].clone(),
                    scope_json: scope,
                    provider_id: provider,
                    provider_version: version,
                    fact_type: "runtime.compose-service",
                    predicate: "contains",
                    derivation: "extracted",
                    authority: "declared",
                    confidence_json: "1",
                    rows: &compact_rows,
                },
                &subjects,
                "runtime-declaration",
                &["input-change", "deletion", "provider-change"],
            )?;
            word(&mut out, ids.len())?;
            for id in ids {
                blob(&mut out, id.as_bytes())?;
            }
            blob(&mut out, &compact)?;
        }
    }
    Ok(out)
}

pub fn execute(
    mode: u32,
    scope: &str,
    provider: &str,
    version: &str,
    payload: &[u8],
    remaining: u32,
) -> Result<Vec<u8>, ComposeError> {
    match mode {
        0 => parse_repository(payload),
        1 => project_repository(scope, provider, version, payload, remaining),
        _ => Err(ComposeError::Invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request(sources: &[&[u8]]) -> Vec<u8> {
        let mut out = b"CPT1".to_vec();
        word(&mut out, sources.len()).unwrap();
        for (index, source) in sources.iter().enumerate() {
            word(&mut out, index).unwrap();
            for value in [
                "compose.yaml",
                "sha256",
                &"ab".repeat(32),
                &format!(r#"{{"algorithm":"sha256","value":"{}"}}"#, "ab".repeat(32)),
            ] {
                blob(&mut out, value.as_bytes()).unwrap();
            }
            blob(&mut out, source).unwrap();
        }
        out
    }
    fn projection_payload(parsed: &[u8]) -> Vec<u8> {
        let mut reader = Reader {
            bytes: parsed,
            at: 4,
        };
        let count = reader.word().unwrap();
        let mut keys = Vec::new();
        for _ in 0..count {
            keys.push(reader.text().unwrap());
        }
        keys.sort_by(|a, b| crate::collate::compare_canonical_key(a, b));
        let plan = reader.blob().unwrap();
        let mut result = b"CPP1".to_vec();
        blob(&mut result, plan).unwrap();
        word(&mut result, keys.len()).unwrap();
        for (rank, key) in keys.into_iter().enumerate() {
            blob(&mut result, key.as_bytes()).unwrap();
            word(&mut result, rank).unwrap();
        }
        result
    }
    #[test]
    fn cross_file_dependencies_share_declarations_and_project_without_source_rescan() {
        let parsed = parse_repository(&request(&[
            b"services:\n  api:\n    image: nginx:latest\n    depends_on: [db, absent]\n",
            b"services:\n  db: {}\n",
        ]))
        .unwrap();
        let projected = project_repository(
            r#"{"kind":"project"}"#,
            "provider",
            "1",
            &projection_payload(&parsed),
            MAX_FACTS as u32,
        )
        .unwrap();
        let mut reader = Reader {
            bytes: &projected,
            at: 4,
        };
        assert_eq!(reader.word().unwrap(), 2);
        assert_eq!(reader.word().unwrap(), 0);
        let quality: Value = serde_json::from_slice(reader.blob().unwrap()).unwrap();
        assert_eq!(quality["unresolved"], json!([["api", "absent"]]));
        assert_eq!(reader.word().unwrap(), 1);
        assert_eq!(reader.word().unwrap(), 6);
        for _ in 0..6 {
            reader.text().unwrap();
        }
        let compact = reader.blob().unwrap();
        assert!(compact.starts_with(b"WGF"));
    }
    #[test]
    fn rejects_malformed_framing_and_permutation_before_projection() {
        assert!(parse_repository(b"CPT1\xff\xff\xff\xff").is_err());
        let parsed = parse_repository(&request(&[b"services:\n  api: {}\n"])).unwrap();
        let mut payload = projection_payload(&parsed);
        payload.extend_from_slice(&[0]);
        assert!(project_repository("{}", "provider", "1", &payload, 10).is_err());
        let last = payload.len() - 2;
        payload.truncate(last + 1);
        payload[last] = b'z';
        assert!(project_repository("{}", "provider", "1", &payload, 10).is_err());
    }
    #[test]
    fn preserves_invalid_service_and_invalid_document_quality() {
        let parsed = parse_repository(&request(&[
            b"services:\n  invalid: []\n  api: {}\n",
            b"services: []\n",
            b"services: {}\n---\nnull\n",
        ]))
        .unwrap();
        let mut reader = Reader {
            bytes: &parsed,
            at: 4,
        };
        for _ in 0..reader.word().unwrap() {
            reader.text().unwrap();
        }
        let plans: Value = serde_json::from_slice(reader.blob().unwrap()).unwrap();
        assert_eq!(plans[0]["invalid"], json!(["invalid"]));
        assert_eq!(plans[1]["error"], "Compose services must be a mapping.");
        assert_eq!(
            plans[2]["error"],
            "Compose YAML is not valid under the safe core schema."
        );
    }
    #[test]
    fn enforces_total_source_budget_before_yaml_parse() {
        assert!(parse_repository(&request(&[&vec![b' '; MAX_SOURCE], b" "])).is_err());
    }
}
