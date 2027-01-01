//! Native digest construction for a merged workspace generation.

use crate::sha256::{hex32, Sha256};
use serde_json::{json, Map, Value};

#[cfg(test)]
const MAX_INPUT_BYTES: usize = 24 * 1024 * 1024;
#[cfg(test)]
const MAX_OUTPUT_BYTES: usize = 24 * 1024 * 1024;
const MAX_ITEMS: usize = 200_000;
const CANONICALIZATION: &str = "workspai.graph.canonical-json.v1";

fn array<'a>(request: &'a Value, field: &str) -> Result<&'a Vec<Value>, ()> {
    request.get(field).and_then(Value::as_array).ok_or(())
}

fn digest(value: &Value) -> Result<Value, ()> {
    let canonical = serde_json::to_vec(value).map_err(|_| ())?;
    let mut hash = Sha256::new();
    hash.update(&canonical);
    Ok(json!({
        "algorithm": "sha256",
        "value": hex32(&hash.finish()),
        "canonicalization": CANONICALIZATION,
    }))
}

fn strip_evaluated_at(values: &[Value], proof_key: &str) -> Result<Vec<Value>, ()> {
    values
        .iter()
        .map(|value| {
            let mut cloned = value.clone();
            let proof = cloned
                .as_object_mut()
                .and_then(|object| object.get_mut(proof_key))
                .and_then(Value::as_object_mut)
                .ok_or(())?;
            proof.remove("evaluatedAt");
            Ok(cloned)
        })
        .collect()
}

/// Computes all workspace generation digests in one bounded Rust request.
/// The request contains already identity-merged and contract-ordered records.
#[cfg(test)]
fn build_workspace_generation(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > MAX_INPUT_BYTES {
        return Err(());
    }
    let request: Value = serde_json::from_slice(input).map_err(|_| ())?;
    let generation = build_workspace_generation_value(&request)?;
    let bytes = serde_json::to_vec(&generation).map_err(|_| ())?;
    if bytes.len() > MAX_OUTPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn build_workspace_generation_value(request: &Value) -> Result<Value, ()> {
    let ontology = array(request, "ontology")?;
    let nodes = array(request, "nodes")?;
    let edges = array(request, "edges")?;
    let assertions = array(request, "assertions")?;
    let disputes = array(request, "disputes")?;
    let unresolved = array(request, "unresolved")?;
    let diagnostics = array(request, "diagnostics")?;
    let project_inputs = array(request, "inputs")?;
    let project_proof = array(request, "projectProofPolicyDigests")?;
    let project_facts = array(request, "projectFactSetDigests")?;
    let project_providers = array(request, "projectProviderSetDigests")?;
    let project_policies = array(request, "projectCompositionPolicyDigests")?;
    let total = [
        ontology,
        nodes,
        edges,
        assertions,
        disputes,
        unresolved,
        diagnostics,
        project_inputs,
        project_proof,
        project_facts,
        project_providers,
        project_policies,
    ]
    .iter()
    .try_fold(0usize, |sum, values| sum.checked_add(values.len()))
    .ok_or(())?;
    if total > MAX_ITEMS {
        return Err(());
    }
    let graph_schema = request
        .get("graphSchema")
        .filter(|value| value.is_object())
        .ok_or(())?;
    let architecture_epoch = request
        .get("architectureEpoch")
        .and_then(Value::as_str)
        .ok_or(())?;
    let graph_version = request
        .get("graphVersion")
        .and_then(Value::as_str)
        .ok_or(())?;
    let workspace_policy = request
        .get("workspacePolicy")
        .filter(|value| value.is_object())
        .ok_or(())?;
    let overlay_proof = request.get("overlayProofPolicyDigest").ok_or(())?;
    let overlay_facts = request.get("overlayFactSetDigest").ok_or(())?;
    let overlay_providers = request.get("overlayProviderSetDigest").ok_or(())?;
    let generated_at = request
        .get("generatedAt")
        .and_then(Value::as_str)
        .ok_or(())?;
    let mut parents: Vec<String> = request
        .get("parents")
        .and_then(Value::as_array)
        .ok_or(())?
        .iter()
        .map(|value| value.as_str().map(str::to_owned).ok_or(()))
        .collect::<Result<_, _>>()?;
    if parents.is_empty() || parents.len() > MAX_ITEMS {
        return Err(());
    }
    parents.sort();

    let mut proof_values = project_proof.clone();
    proof_values.push(overlay_proof.clone());
    let mut fact_values = project_facts.clone();
    fact_values.push(overlay_facts.clone());
    let mut provider_values = project_providers.clone();
    provider_values.push(overlay_providers.clone());
    let generation_base = json!({
        "graphSchema": graph_schema,
        "architectureEpoch": architecture_epoch,
        "ontologySetDigest": digest(&Value::Array(ontology.clone()))?,
        "proofPolicySetDigest": digest(&Value::Array(proof_values))?,
        "inputsDigest": digest(&Value::Array(project_inputs.clone()))?,
        "factSetDigest": digest(&Value::Array(fact_values))?,
        "providerSetDigest": digest(&Value::Array(provider_values))?,
        "compositionPolicyDigest": digest(&json!({
            "workspacePolicy": workspace_policy,
            "projectPolicies": project_policies,
        }))?,
    });
    let mut graph_payload = Map::new();
    graph_payload.insert("contract".to_owned(), graph_schema.clone());
    graph_payload.insert(
        "graphVersion".to_owned(),
        Value::String(graph_version.to_owned()),
    );
    graph_payload.insert("generation".to_owned(), generation_base.clone());
    graph_payload.insert("ontology".to_owned(), Value::Array(ontology.clone()));
    graph_payload.insert("nodes".to_owned(), Value::Array(nodes.clone()));
    graph_payload.insert(
        "edges".to_owned(),
        Value::Array(strip_evaluated_at(edges, "proof")?),
    );
    graph_payload.insert(
        "assertions".to_owned(),
        Value::Array(strip_evaluated_at(assertions, "proof")?),
    );
    graph_payload.insert("disputes".to_owned(), Value::Array(disputes.clone()));
    graph_payload.insert("unresolved".to_owned(), Value::Array(unresolved.clone()));
    graph_payload.insert("diagnostics".to_owned(), Value::Array(diagnostics.clone()));
    let content_digest = digest(&Value::Object(graph_payload))?;
    let digest_value = content_digest
        .get("value")
        .and_then(Value::as_str)
        .ok_or(())?;
    let generation_reference = json!({
        "id": format!("generation:{}", &digest_value[..32]),
        "generatedAt": generated_at,
        "contentDigest": content_digest,
        "parents": parents,
    });
    let mut generation = generation_base.as_object().ok_or(())?.clone();
    generation.insert("reference".to_owned(), generation_reference);
    Ok(Value::Object(generation))
}

#[cfg(test)]
mod tests {
    use super::build_workspace_generation;
    use serde_json::Value;

    #[test]
    fn constructs_stable_workspace_digest_fields_and_reference() {
        let digest = serde_json::json!({ "algorithm":"sha256", "value":"a".repeat(64), "canonicalization":"workspai.graph.canonical-json.v1" });
        let input = serde_json::json!({
            "graphSchema":{"id":"graph","version":"1"}, "graphVersion":"1", "architectureEpoch":"epoch",
            "ontology":[], "nodes":[], "edges":[], "assertions":[], "disputes":[], "unresolved":[], "diagnostics":[],
            "inputs":[{"identity":"project:a"}], "projectProofPolicyDigests":[digest], "overlayProofPolicyDigest":digest,
            "projectFactSetDigests":[digest], "overlayFactSetDigest":digest,
            "projectProviderSetDigests":[digest], "overlayProviderSetDigest":digest,
            "workspacePolicy":{"architectureEpoch":"epoch"}, "projectCompositionPolicyDigests":[digest],
            "generatedAt":"2026-10-19T00:00:00.000Z", "parents":["generation:p"],
        });
        let output: Value = serde_json::from_slice(
            &build_workspace_generation(&serde_json::to_vec(&input).unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(output["reference"]["id"].as_str().unwrap().len(), 43);
        assert_eq!(output["reference"]["parents"][0], "generation:p");
        assert_eq!(
            output["ontologySetDigest"]["canonicalization"],
            "workspai.graph.canonical-json.v1"
        );
    }
}
