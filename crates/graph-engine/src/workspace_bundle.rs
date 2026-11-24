//! Single-request workspace merge, generation and quality pipeline.
//!
//! The host sends the project/overlay rows once. Rust keeps the intermediate
//! merged graph in the engine and returns one bounded bundle, avoiding three
//! full graph JSON round trips across the WASM boundary.

use serde_json::{json, Map, Value};
use std::collections::HashMap;

const MAX_INPUT_BYTES: usize = 24 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 24 * 1024 * 1024;
pub const ERROR_INPUT: i32 = -120;
pub const ERROR_MERGE: i32 = -121;
pub const ERROR_GENERATION: i32 = -122;
pub const ERROR_QUALITY: i32 = -123;
pub const ERROR_OUTPUT_LIMIT: i32 = -124;

fn copy_fields(source: &Value, target: &mut Map<String, Value>, fields: &[&str]) -> Result<(), ()> {
    for field in fields {
        target.insert((*field).to_owned(), source.get(*field).ok_or(())?.clone());
    }
    Ok(())
}

fn apply_host_ordering(merged: &mut Value, ordering: &Value) -> Result<(), i32> {
    for field in ["nodes", "edges", "assertions", "disputes", "unresolved"] {
        let order = ordering
            .get(field)
            .and_then(Value::as_array)
            .ok_or(ERROR_INPUT)?;
        let mut rank = HashMap::<&str, usize>::with_capacity(order.len());
        for (index, id) in order.iter().enumerate() {
            rank.entry(id.as_str().ok_or(ERROR_INPUT)?).or_insert(index);
        }
        let records = merged
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .ok_or(ERROR_MERGE)?;
        if rank.len() != records.len()
            || records.iter().any(|record| {
                record
                    .get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|id| !rank.contains_key(id))
            })
        {
            return Err(ERROR_INPUT);
        }
        records.sort_by_key(|record| {
            rank.get(record.get("id").and_then(Value::as_str).unwrap_or_default())
                .copied()
                .unwrap_or(usize::MAX)
        });
    }
    for field in ["ontology", "diagnostics"] {
        let order = ordering
            .get(field)
            .and_then(Value::as_array)
            .ok_or(ERROR_INPUT)?;
        let mut rank = HashMap::<String, usize>::with_capacity(order.len());
        for (index, key) in order.iter().enumerate() {
            rank.entry(key.as_str().ok_or(ERROR_INPUT)?.to_owned())
                .or_insert(index);
        }
        let records = merged
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .ok_or(ERROR_MERGE)?;
        if rank.len() != records.len() {
            return Err(ERROR_INPUT);
        }
        let mut keyed = records
            .drain(..)
            .map(|record| {
                let key = serde_json::to_string(&record).map_err(|_| ERROR_MERGE)?;
                let position = rank.get(&key).copied().ok_or(ERROR_INPUT)?;
                Ok((position, record))
            })
            .collect::<Result<Vec<_>, i32>>()?;
        keyed.sort_by_key(|(position, _)| *position);
        *records = keyed.into_iter().map(|(_, record)| record).collect();
    }
    Ok(())
}

pub fn build_workspace_bundle(input: &[u8]) -> Result<Vec<u8>, i32> {
    if input.is_empty() || input.len() > MAX_INPUT_BYTES {
        return Err(ERROR_INPUT);
    }
    let request: Value = serde_json::from_slice(input).map_err(|_| ERROR_INPUT)?;
    let mut merge_request = Map::new();
    copy_fields(
        &request,
        &mut merge_request,
        &[
            "nodes",
            "edges",
            "assertions",
            "disputes",
            "unresolved",
            "ontology",
            "diagnostics",
        ],
    )
    .map_err(|_| ERROR_INPUT)?;
    let mut merged =
        crate::workspace_merge::merge_workspace_records_value(&Value::Object(merge_request))
            .map_err(|_| ERROR_MERGE)?;
    apply_host_ordering(&mut merged, request.get("ordering").ok_or(ERROR_INPUT)?)?;
    let conflicts = merged
        .get("conflicts")
        .and_then(Value::as_array)
        .ok_or(ERROR_MERGE)?;
    if !conflicts.is_empty() {
        let output =
            serde_json::to_vec(&json!({ "merged": merged })).map_err(|_| ERROR_OUTPUT_LIMIT)?;
        return (output.len() <= MAX_OUTPUT_BYTES)
            .then_some(output)
            .ok_or(ERROR_OUTPUT_LIMIT);
    }

    let merged_fields = [
        "nodes",
        "edges",
        "assertions",
        "disputes",
        "unresolved",
        "ontology",
        "diagnostics",
    ];
    let mut generation_request = Map::new();
    let generation_source = request.get("generation").unwrap_or(&request);
    copy_fields(
        generation_source,
        &mut generation_request,
        &[
            "graphSchema",
            "graphVersion",
            "architectureEpoch",
            "inputs",
            "projectProofPolicyDigests",
            "overlayProofPolicyDigest",
            "projectFactSetDigests",
            "overlayFactSetDigest",
            "projectProviderSetDigests",
            "overlayProviderSetDigest",
            "workspacePolicy",
            "projectCompositionPolicyDigests",
            "generatedAt",
            "parents",
        ],
    )
    .map_err(|_| ERROR_INPUT)?;
    copy_fields(&merged, &mut generation_request, &merged_fields).map_err(|_| ERROR_MERGE)?;
    let generation = crate::workspace_generation::build_workspace_generation_value(&Value::Object(
        generation_request,
    ))
    .map_err(|_| ERROR_GENERATION)?;
    let generation_reference = generation.get("reference").ok_or(ERROR_GENERATION)?;

    let merged_object = merged.as_object().ok_or(ERROR_MERGE)?;
    let quality = crate::workspace_merge::aggregate_workspace_quality_parts(
        request
            .get("qualityContract")
            .filter(|value| value.is_object())
            .ok_or(ERROR_INPUT)?,
        generation_reference,
        request
            .get("qualities")
            .and_then(Value::as_array)
            .ok_or(ERROR_INPUT)?,
        merged_object
            .get("nodes")
            .and_then(Value::as_array)
            .ok_or(ERROR_MERGE)?,
        merged_object
            .get("edges")
            .and_then(Value::as_array)
            .ok_or(ERROR_MERGE)?,
        merged_object
            .get("assertions")
            .and_then(Value::as_array)
            .ok_or(ERROR_MERGE)?,
        merged_object
            .get("disputes")
            .and_then(Value::as_array)
            .ok_or(ERROR_MERGE)?,
        merged_object
            .get("unresolved")
            .and_then(Value::as_array)
            .ok_or(ERROR_MERGE)?,
    )
    .map_err(|_| ERROR_QUALITY)?;

    // `merged` is needed by the output, so move it after borrowed generation
    // and quality reductions instead of cloning every nested graph row.
    let mut merged_graph = merged;
    let merged_object = merged_graph.as_object_mut().ok_or(ERROR_MERGE)?;
    merged_object.remove("conflicts");
    merged_object.insert("conflicts".to_owned(), Value::Array(Vec::new()));
    let output = serde_json::to_vec(&json!({
        "merged": merged_graph,
        "generation": generation,
        "quality": quality,
    }))
    .map_err(|_| ERROR_OUTPUT_LIMIT)?;
    if output.len() > MAX_OUTPUT_BYTES {
        return Err(ERROR_OUTPUT_LIMIT);
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::build_workspace_bundle;
    use serde_json::{json, Value};

    #[test]
    fn merges_hashes_and_reduces_quality_in_one_request() {
        let digest = json!({
            "algorithm":"sha256",
            "value":"a".repeat(64),
            "canonicalization":"workspai.graph.canonical-json.v1"
        });
        let input = json!({
            "nodes": [], "edges": [], "assertions": [], "disputes": [],
            "unresolved": [], "ontology": [], "diagnostics": [],
            "graphSchema":{"id":"graph","version":"1"},
            "graphVersion":"1", "architectureEpoch":"epoch",
            "inputs":[{"identity":"project:a"}],
            "projectProofPolicyDigests":[digest], "overlayProofPolicyDigest":digest,
            "projectFactSetDigests":[digest], "overlayFactSetDigest":digest,
            "projectProviderSetDigests":[digest], "overlayProviderSetDigest":digest,
            "workspacePolicy":{"architectureEpoch":"epoch"},
            "projectCompositionPolicyDigests":[digest],
            "generatedAt":"2026-10-19T00:00:00.000Z", "parents":["generation:p"],
            "qualityContract":{"id":"quality","version":"1"},
            "qualities":[{
                "integrity":"pass", "determinism":"pass",
                "proofStates":{"supported":0,"corroborated":0,"verified":0,"disputed":0,"insufficient":0,"unresolved":0},
                "coverage":[],"unknownZones":[],"unsupportedZones":[],"staleZones":[],"providerFailures":[]
            }]
            ,"ordering":{
                "nodes":[],"edges":[],"assertions":[],"disputes":[],"unresolved":[],
                "ontology":[],"diagnostics":[]
            }
        });
        let output: Value = serde_json::from_slice(
            &build_workspace_bundle(&serde_json::to_vec(&input).unwrap()).unwrap(),
        )
        .unwrap();
        assert!(output["merged"].is_object());
        assert_eq!(
            output["generation"]["reference"]["parents"][0],
            "generation:p"
        );
        assert_eq!(
            output["quality"]["generation"],
            output["generation"]["reference"]
        );
    }

    #[test]
    fn reports_identity_conflicts_without_running_later_stages() {
        let input = json!({
            "nodes":[{"id":"same","kind":"a"},{"id":"same","kind":"b"}],
            "edges":[],"assertions":[],"disputes":[],"unresolved":[],
            "ontology":[],"diagnostics":[],
            "ordering":{
                "nodes":["same"],"edges":[],"assertions":[],"disputes":[],"unresolved":[],
                "ontology":[],"diagnostics":[]
            }
        });
        let output: Value = serde_json::from_slice(
            &build_workspace_bundle(&serde_json::to_vec(&input).unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(output["merged"]["conflicts"][0]["field"], "nodes");
    }
}
