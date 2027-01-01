//! Bounded OpenAPI/Swagger/AsyncAPI YAML+JSON parse and compact projection.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRING_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use saphyr::{LoadableYamlNode, Scalar, Yaml};
use serde_json::{Map, Number, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const MAX_OPENAPI_BYTES: usize = 4 * 1024 * 1024;
const MAX_DOCUMENTS: usize = 256;
const MAX_NODES: usize = 500_000;
const MAX_DEPTH: usize = 128;
const MAX_FACTS: usize = 250_000;
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

fn yaml_json(node: &Yaml<'_>, depth: usize, budget: &mut usize) -> Result<Value, ComposeError> {
    if depth > MAX_DEPTH || *budget == 0 {
        return Err(ComposeError::Limit);
    }
    *budget -= 1;
    match node {
        Yaml::Value(Scalar::Null) => Ok(Value::Null),
        Yaml::Value(Scalar::Boolean(value)) => Ok(Value::Bool(*value)),
        Yaml::Value(Scalar::Integer(value)) => Ok(Value::Number((*value).into())),
        Yaml::Value(Scalar::FloatingPoint(value)) => Number::from_f64(value.into_inner())
            .map(Value::Number)
            .ok_or(ComposeError::Invalid),
        Yaml::Value(Scalar::String(value)) | Yaml::Representation(value, _, _) => {
            Ok(Value::String(value.to_string()))
        }
        Yaml::Sequence(items) => items
            .iter()
            .map(|item| yaml_json(item, depth + 1, budget))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array),
        Yaml::Mapping(items) => {
            let mut output = Map::new();
            for (key, value) in items {
                let Some(key) = key.as_str() else {
                    return Err(ComposeError::Invalid);
                };
                if output.contains_key(key) {
                    return Err(ComposeError::Invalid);
                }
                output.insert(key.to_owned(), yaml_json(value, depth + 1, budget)?);
            }
            Ok(Value::Object(output))
        }
        Yaml::Tagged(_, value) => yaml_json(value, depth + 1, budget),
        Yaml::Alias(_) | Yaml::BadValue => Err(ComposeError::Invalid),
    }
}

/// OAP1 plan contains JSON-compatible YAML documents. Duplicate keys, aliases,
/// non-string mapping keys, excessive depth and unsupported scalar values fail closed.
pub fn parse(source: &[u8], fallback_title: &str) -> Result<Vec<u8>, ComposeError> {
    if source.len() > MAX_OPENAPI_BYTES {
        return Err(ComposeError::Limit);
    }
    let source = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let docs = Yaml::load_from_str(source).map_err(|_| ComposeError::Invalid)?;
    if docs.len() > MAX_DOCUMENTS {
        return Err(ComposeError::Limit);
    }
    let mut budget = MAX_NODES;
    let values = docs
        .iter()
        .map(|doc| yaml_json(doc, 0, &mut budget))
        .collect::<Result<Vec<_>, _>>()?;
    let mut locale_keys = HashSet::<String>::new();
    let mut operations = Vec::<Value>::new();
    for document in &values {
        let Some(record) = document.as_object() else {
            continue;
        };
        let is_openapi = ["openapi", "swagger"]
            .iter()
            .any(|key| truthy(record.get(*key)));
        let title = obj(record.get("info"))
            .and_then(|info| info.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or(fallback_title);
        let schemas = obj(record.get("components"))
            .and_then(|components| obj(components.get("schemas")))
            .or_else(|| obj(record.get("definitions")));
        if let Some(schemas) = schemas {
            locale_keys.extend(schemas.keys().cloned());
        }
        if let Some(paths) = obj(record.get("paths")) {
            for (route, methods) in paths {
                locale_keys.insert(route.clone());
                if let Some(methods) = methods.as_object() {
                    for (method, operation) in methods {
                        locale_keys.insert(method.clone());
                        if !is_openapi
                            || ![
                                "get", "put", "post", "delete", "options", "head", "patch", "trace",
                            ]
                            .contains(&method.to_lowercase().as_str())
                        {
                            continue;
                        }
                        let Some(operation_id) = obj(Some(operation))
                            .and_then(|operation| operation.get("operationId"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|id| !id.is_empty())
                        else {
                            continue;
                        };
                        operations.push(serde_json::json!({
                            "operationId": operation_id,
                            "title": title,
                            "method": method.to_uppercase(),
                            "route": route,
                        }));
                    }
                }
            }
        }
        locale_keys.extend(
            obj(record.get("channels"))
                .into_iter()
                .flat_map(|channels| channels.keys().cloned()),
        );
    }
    let mut locale_keys = locale_keys.into_iter().collect::<Vec<_>>();
    locale_keys.sort();
    let json = serde_json::to_vec(&serde_json::json!({
        "documents": values,
        "localeKeys": locale_keys,
        "operations": operations,
    }))
    .map_err(|_| ComposeError::Invalid)?;
    if json.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut output = Vec::with_capacity(8 + json.len());
    output.extend_from_slice(b"OAP1");
    output.extend_from_slice(&(json.len() as u32).to_le_bytes());
    output.extend_from_slice(&json);
    Ok(output)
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
    if value.len() > MAX_COMPACT_STRING_BYTES {
        return Err(ComposeError::Limit);
    }
    word(out, value.len())?;
    out.extend_from_slice(value.as_bytes());
    Ok(())
}
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) if s.is_empty() => false,
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => false,
        _ => true,
    }
}
fn obj(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}
fn sorted<'a>(
    values: impl Iterator<Item = &'a String>,
    ranks: &HashMap<&str, usize>,
) -> Result<Vec<&'a String>, ComposeError> {
    let mut values = values.collect::<Vec<_>>();
    if values
        .iter()
        .any(|value| !ranks.contains_key(value.as_str()))
    {
        return Err(ComposeError::Invalid);
    }
    values.sort_by_key(|value| ranks[value.as_str()]);
    Ok(values)
}
fn component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
#[derive(Clone)]
struct OwnedEntity {
    id: String,
    kind: String,
    scope: Arc<str>,
}
impl OwnedEntity {
    fn as_ref(&self) -> CompactEntityRef<'_> {
        CompactEntityRef {
            id: &self.id,
            kind: &self.kind,
            identity_scheme_json: SCHEME,
            scope_json: &self.scope,
        }
    }
}
fn identity(
    namespace: &str,
    kind: &str,
    locator: &str,
    scope: &Arc<str>,
) -> Result<OwnedEntity, ComposeError> {
    let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
        return Err(ComposeError::Invalid);
    };
    Ok(OwnedEntity {
        id,
        kind: kind.to_owned(),
        scope: scope.clone(),
    })
}

/// OAR1 response: unsupported flag, fact IDs, then one WGF1 compact batch.
#[allow(clippy::too_many_arguments)]
pub fn project(
    plan: &[u8],
    locator: &str,
    scope: &str,
    provider: &str,
    version: &str,
    algorithm: &str,
    digest: &str,
    digest_json: &str,
    input_index: u32,
    remaining: u32,
    locale_order: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    if plan.len() > MAX_COMPACT_INPUT_BYTES || plan.get(..4) != Some(b"OAP1") || plan.len() < 8 {
        return Err(ComposeError::Invalid);
    }
    let json_len =
        u32::from_le_bytes(plan[4..8].try_into().map_err(|_| ComposeError::Truncated)?) as usize;
    if json_len != plan.len() - 8 {
        return Err(ComposeError::Invalid);
    }
    let envelope: Value = serde_json::from_slice(&plan[8..]).map_err(|_| ComposeError::Invalid)?;
    let docs = obj(Some(&envelope))
        .and_then(|value| value.get("documents"))
        .and_then(Value::as_array)
        .ok_or(ComposeError::Invalid)?;
    if docs.len() > MAX_DOCUMENTS || locale_order.len() > 100_000 {
        return Err(ComposeError::Limit);
    }
    let mut ranks = HashMap::with_capacity(locale_order.len());
    for (index, key) in locale_order.iter().enumerate() {
        if ranks.insert(*key, index).is_some() {
            return Err(ComposeError::Invalid);
        }
    }
    let scope = Arc::<str>::from(scope);
    let mut ids: Vec<String> = Vec::new();
    let mut subject_entities: Vec<OwnedEntity> = Vec::new();
    let mut object_entities: Vec<OwnedEntity> = Vec::new();
    let mut semantics: Vec<(String, String)> = Vec::new();
    let mut fact_index = 0usize;
    let filename = locator.rsplit('/').next().unwrap_or(locator);
    let mut admitted = false;
    for document in docs {
        let Some(record) = document.as_object() else {
            continue;
        };
        if !["openapi", "swagger", "asyncapi"]
            .iter()
            .any(|key| truthy(record.get(*key)))
        {
            continue;
        }
        admitted = true;
        let title = obj(record.get("info"))
            .and_then(|info| info.get("title"))
            .and_then(Value::as_str)
            .unwrap_or(filename);
        let service = identity(
            "openapi",
            "service",
            &format!("services/{}", component(title)),
            &scope,
        )?;
        let api = identity(
            "openapi",
            "api",
            &format!("apis/{}", component(title)),
            &scope,
        )?;
        let repo = identity("workspai", "repository", ".", &scope)?;
        let mut push = |subject: OwnedEntity,
                        predicate: &str,
                        fact_type: &str,
                        object: OwnedEntity|
         -> Result<(), ComposeError> {
            if ids.len() >= remaining as usize || ids.len() >= MAX_FACTS {
                return Err(ComposeError::Limit);
            }
            ids.push(format!(
                "fact:openapi:{input_index:08}:{fact_index:08}:{digest}"
            ));
            fact_index += 1;
            subject_entities.push(subject);
            object_entities.push(object);
            semantics.push((fact_type.to_owned(), predicate.to_owned()));
            Ok(())
        };
        push(repo, "contains", "contract.openapi-api", service.clone())?;
        push(service.clone(), "exposes", "contract.openapi-api", api)?;
        let schemas = obj(record.get("components"))
            .and_then(|c| obj(c.get("schemas")))
            .or_else(|| obj(record.get("definitions")));
        let mut schema_refs: Vec<(String, OwnedEntity)> = Vec::new();
        if let Some(schemas) = schemas {
            for name in sorted(schemas.keys(), &ranks)? {
                let schema = identity(
                    "openapi",
                    "schema",
                    &format!("schemas/{}/{}", component(title), component(name)),
                    &scope,
                )?;
                push(
                    service.clone(),
                    "declares",
                    "contract.openapi-schema",
                    schema.clone(),
                )?;
                schema_refs.push(((*name).clone(), schema));
            }
        }
        if let Some(paths) = obj(record.get("paths")) {
            for route in sorted(paths.keys(), &ranks)? {
                let Some(operations) = obj(paths.get(route.as_str())) else {
                    continue;
                };
                for method in sorted(
                    operations.keys().filter(|method| {
                        [
                            "get", "put", "post", "delete", "options", "head", "patch", "trace",
                        ]
                        .contains(&method.to_lowercase().as_str())
                    }),
                    &ranks,
                )? {
                    let endpoint_name = format!(
                        "endpoints/{}/{}{}",
                        component(title),
                        method.to_uppercase(),
                        route
                    );
                    let endpoint = identity("openapi", "endpoint", &endpoint_name, &scope)?;
                    push(
                        service.clone(),
                        "exposes",
                        "contract.openapi-endpoint",
                        endpoint.clone(),
                    )?;
                    let serialized = serde_json::to_string(&operations[method])
                        .map_err(|_| ComposeError::Invalid)?;
                    for (schema_name, schema) in &schema_refs {
                        if serialized.contains(&format!("/{schema_name}")) {
                            push(
                                endpoint.clone(),
                                "depends-on",
                                "contract.openapi-schema",
                                schema.clone(),
                            )?;
                        }
                    }
                }
            }
        }
        if let Some(channels) = obj(record.get("channels")) {
            for channel in sorted(channels.keys(), &ranks)? {
                let event = identity(
                    "asyncapi",
                    "event",
                    &format!("events/{}/{}", component(title), component(channel)),
                    &scope,
                )?;
                push(service.clone(), "exposes", "contract.asyncapi-event", event)?;
            }
        }
    }
    let mut output = Vec::new();
    output.extend_from_slice(b"OAR1");
    word(&mut output, usize::from(!admitted))?;
    word(&mut output, ids.len())?;
    for id in &ids {
        string(&mut output, id)?;
    }
    if ids.is_empty() {
        word(&mut output, 0)?;
        return Ok(output);
    }
    let subjects = subject_entities
        .iter()
        .map(OwnedEntity::as_ref)
        .collect::<Vec<_>>();
    let objects = object_entities
        .iter()
        .map(OwnedEntity::as_ref)
        .collect::<Vec<_>>();
    let pairs = semantics
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect::<Vec<_>>();
    let evidence_id = format!("evidence:openapi:{input_index:08}");
    let rows = ids
        .iter()
        .enumerate()
        .map(|(i, id)| ObservedEdgeCompactRow {
            semantics: Some(pairs[i]),
            fact_id: id,
            evidence_id: &evidence_id,
            locator,
            digest_algorithm: algorithm,
            digest_value: digest,
            input_digest_json: digest_json,
            object: objects[i].clone(),
            extension: None,
            second_extension: None,
        })
        .collect::<Vec<_>>();
    let encoded = encode_declared_mixed_compact(
        &ObservedEdgeCompactRequest {
            subject: subjects.first().cloned().ok_or(ComposeError::Invalid)?,
            scope_json: &scope,
            provider_id: provider,
            provider_version: version,
            fact_type: "contract.openapi-api",
            predicate: "contains",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &rows,
        },
        &subjects,
        "contract-declaration",
    )?;
    word(&mut output, encoded.len())?;
    output.extend_from_slice(&encoded);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn yaml_parser_handles_nested_openapi_and_rejects_duplicate_keys() {
        let plan = parse(b"openapi: 3.1.0\ninfo:\n  title: Catalog\npaths:\n  /items:\n    get:\n      operationId: list\n", "openapi.yaml").unwrap();
        assert_eq!(&plan[..4], b"OAP1");
        let length = u32::from_le_bytes(plan[4..8].try_into().unwrap()) as usize;
        let envelope: Value = serde_json::from_slice(&plan[8..8 + length]).unwrap();
        assert_eq!(envelope["operations"][0]["operationId"], "list");
        assert!(parse(b"openapi: 3.1.0\nopenapi: 3.0.0\n", "openapi.yaml").is_err());
    }
    #[test]
    fn bounded_yaml_parser_rejects_invalid_utf8_and_oversized_source() {
        assert!(parse(&[0xff], "openapi.yaml").is_err());
        assert_eq!(
            parse(&vec![b'a'; MAX_OPENAPI_BYTES + 1], "openapi.yaml"),
            Err(ComposeError::Limit)
        );
    }

    #[test]
    fn projection_emits_openapi_facts() {
        let plan = parse(b"openapi: 3.0.3\ninfo:\n  title: Catalog\npaths:\n  /items:\n    get:\n      operationId: listItems\n      responses:\n        \\\"200\\\":\n          description: ok\ncomponents:\n  schemas:\n    Item:\n      type: object\n", "openapi.yaml").unwrap();
        let order = ["/items", "get", "Item"];
        let digest = "ab".repeat(32);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let result = project(
            &plan,
            "openapi.yaml",
            r#"{"kind":"project","projectIds":["project:delivery-fixture"]}"#,
            "workspai.graph.provider.openapi-contracts",
            "0.1.0-candidate",
            "sha256",
            &digest,
            &digest_json,
            0,
            250_000,
            &order,
        );
        assert!(result.is_ok(), "projection failed: {result:?}");
    }
}
