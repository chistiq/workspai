//! Bounded Rust-owned identity merge for materialized workspace generations.
//!
//! Host code remains responsible for assembling the immutable input slices and
//! mapping conflicts to public diagnostics. Identity deduplication and content
//! conflict detection happen once here, without repeated JS canonical strings.

use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::HashSet;

#[cfg(test)]
const MAX_INPUT_BYTES: usize = 24 * 1024 * 1024;
const MAX_RECORDS: usize = 200_000;
// Streamed input is bounded by bytes independently of the one-shot JSON ABI.
pub(crate) const MAX_STREAMED_RECORDS: usize = 2_000_000;
#[cfg(test)]
const MAX_OUTPUT_BYTES: usize = 24 * 1024 * 1024;

#[derive(Deserialize)]
struct KnowledgeMergePlanRequest<'a> {
    operation: &'a str,
    #[serde(borrow, deserialize_with = "deserialize_plan_rows")]
    entities: Vec<&'a RawValue>,
    #[serde(borrow, deserialize_with = "deserialize_plan_rows")]
    relations: Vec<&'a RawValue>,
    #[serde(borrow, deserialize_with = "deserialize_plan_rows")]
    proofs: Vec<&'a RawValue>,
    topology: Option<Value>,
}

fn deserialize_plan_rows<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<&'de RawValue>, D::Error> {
    struct Rows;
    impl<'de> serde::de::Visitor<'de> for Rows {
        type Value = Vec<&'de RawValue>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("bounded knowledge graph records")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(
            self,
            mut rows: A,
        ) -> Result<Self::Value, A::Error> {
            let mut output = Vec::with_capacity(rows.size_hint().unwrap_or(0).min(MAX_RECORDS));
            while let Some(row) = rows.next_element()? {
                if output.len() >= MAX_RECORDS {
                    return Err(serde::de::Error::custom(
                        "knowledge graph record limit exceeded",
                    ));
                }
                output.push(row);
            }
            Ok(output)
        }
    }
    deserializer.deserialize_seq(Rows)
}

#[derive(Deserialize)]
struct KnowledgeMergeRow<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(rename = "proofIds", borrow)]
    proof_ids: Option<&'a RawValue>,
}

fn raw_proof_covered(value: Option<&RawValue>) -> bool {
    value.is_some_and(|value| {
        let value = value.get().trim();
        value.starts_with('[') && !value[1..].trim_start().starts_with(']')
    })
}

const MAX_STREAM_MERGE_METADATA: usize = 256 * 1024 * 1024;

#[derive(Default)]
struct StreamMergeFamily {
    by_id: HashMap<String, String>,
    selected: Vec<usize>,
    collisions: Vec<String>,
    proof_covered: usize,
}

/// Streaming identity reduction. Input bodies remain at the host, not in a
/// second resident JSON copy. Canonical SHA-256 gives the same object-key and
/// JavaScript-number equivalence as the persisted snapshot integrity boundary.
#[derive(Default)]
pub(crate) struct StreamKnowledgeMerge {
    families: [StreamMergeFamily; 3],
    metadata_bytes: usize,
}

impl StreamKnowledgeMerge {
    pub(crate) fn append(
        &mut self,
        field: usize,
        position: usize,
        raw: &RawValue,
    ) -> Result<(), ()> {
        let row: KnowledgeMergeRow<'_> = serde_json::from_str(raw.get()).map_err(|_| ())?;
        if row.id.is_empty() {
            return Err(());
        }
        let digest = crate::workspace_snapshot_hash::hash_canonical_json(raw.get().as_bytes())?;
        let family = self.families.get_mut(field).ok_or(())?;
        if let Some(previous) = family.by_id.get(row.id.as_ref()) {
            if *previous != digest {
                let id = row.id.into_owned();
                self.metadata_bytes = self
                    .metadata_bytes
                    .checked_add(id.capacity() + 32)
                    .filter(|&bytes| bytes <= MAX_STREAM_MERGE_METADATA)
                    .ok_or(())?;
                family.collisions.push(id);
            }
        } else {
            // Includes conservative hash-table/Vec allocation slack and digest
            // storage, independently of cumulative input bytes processed.
            let id = row.id.into_owned();
            self.metadata_bytes = self
                .metadata_bytes
                .checked_add(id.capacity() + 256)
                .filter(|&bytes| bytes <= MAX_STREAM_MERGE_METADATA)
                .ok_or(())?;
            family.proof_covered += usize::from(field != 2 && raw_proof_covered(row.proof_ids));
            family.by_id.insert(id, digest);
            family.selected.push(position);
        }
        Ok(())
    }

    pub(crate) fn finish(
        &mut self,
        topology: Option<&Value>,
        input_rows: usize,
    ) -> Result<Vec<u8>, ()> {
        let topology_projected = topology.is_some();
        let mut topology = match topology {
            Some(value) => crate::workspace_topology::knowledge_projection_value(value)?,
            None => json!({"entities":[],"relations":[],"proofs":[]}),
        };
        let mut total = input_rows;
        let mut selected = serde_json::Map::new();
        let mut appended = serde_json::Map::new();
        let mut counts = serde_json::Map::new();
        let mut collisions = Vec::new();
        for (field_index, field) in ["entities", "relations", "proofs"].iter().enumerate() {
            let generated = match topology.as_object_mut().ok_or(())?.remove(*field) {
                Some(Value::Array(rows)) => rows,
                _ => return Err(()),
            };
            total = total
                .checked_add(generated.len())
                .filter(|&count| count <= MAX_STREAMED_RECORDS)
                .ok_or(())?;
            let family = &mut self.families[field_index];
            let mut added = Vec::new();
            for record in generated {
                let id = record
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .ok_or(())?;
                let raw = serde_json::to_vec(&record).map_err(|_| ())?;
                let digest = crate::workspace_snapshot_hash::hash_canonical_json(&raw)?;
                if let Some(previous) = family.by_id.get(id) {
                    if *previous != digest {
                        self.metadata_bytes = self
                            .metadata_bytes
                            .checked_add(id.len() + 32)
                            .filter(|&bytes| bytes <= MAX_STREAM_MERGE_METADATA)
                            .ok_or(())?;
                        family.collisions.push(id.to_owned());
                    }
                } else {
                    self.metadata_bytes = self
                        .metadata_bytes
                        .checked_add(id.len() + 256)
                        .filter(|&bytes| bytes <= MAX_STREAM_MERGE_METADATA)
                        .ok_or(())?;
                    family.proof_covered += usize::from(
                        field_index != 2
                            && record
                                .get("proofIds")
                                .and_then(Value::as_array)
                                .is_some_and(|ids| !ids.is_empty()),
                    );
                    family.by_id.insert(id.to_owned(), digest);
                    added.push(record);
                }
            }
            collisions.extend(
                family
                    .collisions
                    .iter()
                    .map(|id| json!({"field":field,"id":id})),
            );
            counts.insert((*field).to_owned(), json!({"count":family.selected.len()+added.len(),"proofCoveredCount":family.proof_covered}));
            selected.insert((*field).to_owned(), json!(family.selected));
            appended.insert((*field).to_owned(), json!(added));
            // No later family needs these hashes. Release before encoding the
            // next family's plan instead of waiting for the host's release.
            family.by_id = HashMap::new();
        }
        let bytes = serde_json::to_vec(&json!({"selected":selected,"appended":appended,"counts":counts,"collisions":collisions,
            "execution":{"topologyProjected":topology_projected,"materializedInputRows":0,"retainedInputBytes":0,"metadataBytes":self.metadata_bytes}
        })).map_err(|_| ())?;
        if bytes.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
            return Err(());
        }
        Ok(bytes)
    }
}

/// Keep source records in their host-owned arrays. Rust returns only the
/// selected input indexes, newly projected topology records and counts. Unique
/// input records are never expanded into a generic Value tree or returned over
/// the wire; full decoding is needed only to resolve an identity collision.
pub(crate) fn merge_knowledge_graph_plan_json(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    let request: KnowledgeMergePlanRequest<'_> = serde_json::from_slice(input).map_err(|_| ())?;
    if request.operation != "workspace-knowledge-graph-merge-plan" {
        return Err(());
    }
    merge_knowledge_graph_plan_rows(
        request.entities,
        request.relations,
        request.proofs,
        request.topology,
        MAX_RECORDS,
    )
}

pub(crate) fn merge_knowledge_graph_plan_rows(
    entities: Vec<&RawValue>,
    relations: Vec<&RawValue>,
    proofs: Vec<&RawValue>,
    topology: Option<Value>,
    max_records: usize,
) -> Result<Vec<u8>, ()> {
    let mut total = entities
        .len()
        .checked_add(relations.len())
        .and_then(|total| total.checked_add(proofs.len()))
        .filter(|total| *total <= max_records && max_records <= MAX_STREAMED_RECORDS)
        .ok_or(())?;
    let topology_projected = topology.is_some();
    let mut topology = match topology {
        Some(topology) => crate::workspace_topology::knowledge_projection_value(&topology)?,
        None => json!({"entities":[],"relations":[],"proofs":[]}),
    };
    let mut selected = serde_json::Map::new();
    let mut appended = serde_json::Map::new();
    let mut counts = serde_json::Map::new();
    let mut collisions = Vec::new();
    let mut materialized_input_rows = 0usize;
    for (field, rows) in [
        ("entities", entities),
        ("relations", relations),
        ("proofs", proofs),
    ] {
        let generated = match topology.as_object_mut().ok_or(())?.remove(field) {
            Some(Value::Array(values)) => values,
            _ => return Err(()),
        };
        total = total
            .checked_add(generated.len())
            .filter(|total| *total <= max_records)
            .ok_or(())?;
        let mut by_id =
            HashMap::<Cow<'_, str>, usize>::with_capacity(rows.len().min(65_536) + generated.len());
        let mut kept = Vec::with_capacity(rows.len().min(65_536));
        let mut added = Vec::<Value>::with_capacity(generated.len());
        let mut proof_covered_count = 0usize;
        for (position, raw) in rows.iter().enumerate() {
            let row: KnowledgeMergeRow<'_> = serde_json::from_str(raw.get()).map_err(|_| ())?;
            if row.id.is_empty() {
                return Err(());
            }
            if let Some(previous) = by_id.get(row.id.as_ref()) {
                // Repeated source proofs dominate large repository transfers.
                // Identical wire bodies need no generic JSON materialization.
                if rows[*previous].get() != raw.get() {
                    let first: Value =
                        serde_json::from_str(rows[*previous].get()).map_err(|_| ())?;
                    let current: Value = serde_json::from_str(raw.get()).map_err(|_| ())?;
                    materialized_input_rows += 2;
                    if !json_equal(&first, &current) {
                        collisions.push(json!({"field":field,"id":row.id}));
                    }
                }
            } else {
                proof_covered_count +=
                    usize::from(field != "proofs" && raw_proof_covered(row.proof_ids));
                by_id.insert(row.id, position);
                kept.push(position);
            }
        }
        for record in generated {
            let id = record
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or(())?;
            if let Some(previous) = by_id.get(id) {
                let equal = if *previous < rows.len() {
                    let first: Value =
                        serde_json::from_str(rows[*previous].get()).map_err(|_| ())?;
                    materialized_input_rows += 1;
                    json_equal(&first, &record)
                } else {
                    json_equal(&added[*previous - rows.len()], &record)
                };
                if !equal {
                    collisions.push(json!({"field":field,"id":id}));
                }
            } else {
                proof_covered_count += usize::from(
                    field != "proofs"
                        && record
                            .get("proofIds")
                            .and_then(Value::as_array)
                            .is_some_and(|ids| !ids.is_empty()),
                );
                by_id.insert(Cow::Owned(id.to_owned()), rows.len() + added.len());
                added.push(record);
            }
        }
        counts.insert(
            field.to_owned(),
            json!({"count":kept.len() + added.len(),"proofCoveredCount":proof_covered_count}),
        );
        selected.insert(field.to_owned(), json!(kept));
        appended.insert(field.to_owned(), Value::Array(added));
    }
    let bytes = serde_json::to_vec(&json!({
        "selected":selected,"appended":appended,"counts":counts,"collisions":collisions,
        "execution":{"topologyProjected":topology_projected,"materializedInputRows":materialized_input_rows}
    })).map_err(|_| ())?;
    if bytes.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

fn json_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left
            .as_f64()
            .zip(right.as_f64())
            .is_some_and(|(a, b)| a == b),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len() && left.iter().zip(right).all(|(a, b)| json_equal(a, b))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right.get(key).is_some_and(|other| json_equal(value, other))
                })
        }
        _ => left == right,
    }
}

fn merge_identity_records(input: &Value, field: &str) -> Result<(Vec<Value>, Vec<Value>), ()> {
    let records = input.get(field).and_then(Value::as_array).ok_or(())?;
    let mut by_id: HashMap<&str, usize> = HashMap::with_capacity(records.len());
    let mut merged: Vec<Value> = Vec::with_capacity(records.len());
    let mut conflicts = Vec::new();

    for record in records {
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or(())?;
        if let Some(index) = by_id.get(id).copied() {
            if !json_equal(&merged[index], record) {
                conflicts.push(json!({"field": field, "id": id}));
            }
        } else {
            by_id.insert(id, merged.len());
            merged.push(record.clone());
        }
    }
    Ok((merged, conflicts))
}

/// Merge already-materialized workspace graph records by canonical identity.
/// Repeated identities with unequal JSON content are reported as conflicts;
/// the first record is retained so the host can return stable diagnostics.
#[cfg(test)]
fn merge_workspace_records(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > MAX_INPUT_BYTES {
        return Err(());
    }
    let request: Value = serde_json::from_slice(input).map_err(|_| ())?;
    let merged = merge_workspace_records_value(&request)?;
    let bytes = serde_json::to_vec(&merged).map_err(|_| ())?;
    if bytes.len() > MAX_OUTPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn merge_workspace_records_value(request: &Value) -> Result<Value, ()> {
    let fields = ["nodes", "edges", "assertions", "disputes", "unresolved"];
    let total = fields
        .iter()
        .try_fold(0usize, |count, field| {
            count.checked_add(request.get(*field)?.as_array()?.len())
        })
        .ok_or(())?;
    if total > MAX_RECORDS {
        return Err(());
    }

    let mut merged = serde_json::Map::new();
    let mut conflicts = Vec::new();
    for field in fields {
        let (records, mut field_conflicts) = merge_identity_records(request, field)?;
        merged.insert(field.to_owned(), Value::Array(records));
        conflicts.append(&mut field_conflicts);
    }
    let ontology = array_field(request, "ontology")?;
    let diagnostics = array_field(request, "diagnostics")?;
    if total
        .checked_add(ontology.len())
        .and_then(|count| count.checked_add(diagnostics.len()))
        .is_none_or(|count| count > MAX_RECORDS)
    {
        return Err(());
    }
    merged.insert(
        "ontology".to_owned(),
        Value::Array(unique_values(&[ontology])?),
    );
    merged.insert(
        "diagnostics".to_owned(),
        Value::Array(unique_values(&[diagnostics])?),
    );
    merged.insert("conflicts".to_owned(), Value::Array(conflicts));
    Ok(Value::Object(merged))
}

/// Merge the final CLI workspace-knowledge-graph record families by their
/// canonical IDs. This is the materialization boundary after per-project
/// compatibility rendering: TypeScript supplies records and presentation
/// metadata; Rust owns deduplication, collision detection, and aggregate
/// counts so the host does not hash every record a second time.
#[cfg(test)]
pub(crate) fn merge_knowledge_graph_records_value(mut request: Value) -> Result<Value, ()> {
    let object = request.as_object_mut().ok_or(())?;
    let fields = ["entities", "relations", "proofs"];
    let mut record_groups = Vec::with_capacity(fields.len());
    let mut total = 0usize;
    for field in fields {
        let rows = match object.remove(field) {
            Some(Value::Array(rows)) => rows,
            _ => return Err(()),
        };
        total = total.checked_add(rows.len()).ok_or(())?;
        if total > MAX_RECORDS {
            return Err(());
        }
        record_groups.push(rows);
    }

    let mut output = serde_json::Map::new();
    let mut collisions = Vec::new();
    let mut counts = serde_json::Map::new();
    for (field, rows) in fields.into_iter().zip(record_groups) {
        let (records, field_collisions) = merge_identity_records_owned(rows, field)?;
        let proof_covered_count = if field == "entities" || field == "relations" {
            records
                .iter()
                .filter(|record| {
                    record
                        .get("proofIds")
                        .and_then(Value::as_array)
                        .is_some_and(|ids| !ids.is_empty())
                })
                .count()
        } else {
            0
        };
        counts.insert(
            field.to_owned(),
            json!({
                "count": records.len(),
                "proofCoveredCount": proof_covered_count,
            }),
        );
        output.insert(field.to_owned(), Value::Array(records));
        collisions.extend(field_collisions);
    }
    output.insert("collisions".to_owned(), Value::Array(collisions));
    output.insert("counts".to_owned(), Value::Object(counts));
    Ok(Value::Object(output))
}

#[cfg(test)]
fn merge_identity_records_owned(
    records: Vec<Value>,
    field: &str,
) -> Result<(Vec<Value>, Vec<Value>), ()> {
    let mut by_id: HashMap<String, usize> = HashMap::with_capacity(records.len());
    let mut merged: Vec<Value> = Vec::with_capacity(records.len());
    let mut conflicts = Vec::new();

    for record in records {
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or(())?;
        if let Some(index) = by_id.get(id).copied() {
            if !json_equal(&merged[index], &record) {
                conflicts.push(json!({"field": field, "id": id}));
            }
        } else {
            by_id.insert(id.to_owned(), merged.len());
            merged.push(record);
        }
    }
    Ok((merged, conflicts))
}

fn unique_values(groups: &[&Vec<Value>]) -> Result<Vec<Value>, ()> {
    let total = groups
        .iter()
        .try_fold(0usize, |count, group| count.checked_add(group.len()))
        .ok_or(())?;
    if total > MAX_RECORDS {
        return Err(());
    }
    let mut seen = HashSet::with_capacity(total);
    let mut values = Vec::with_capacity(total);
    for value in groups.iter().flat_map(|group| group.iter()) {
        let key = serde_json::to_string(value).map_err(|_| ())?;
        if seen.insert(key) {
            values.push(value.clone());
        }
    }
    Ok(values)
}

fn array_field<'a>(value: &'a Value, key: &str) -> Result<&'a Vec<Value>, ()> {
    value.get(key).and_then(Value::as_array).ok_or(())
}

/// Rust-owned reduction of per-project quality evidence for a merged workspace graph.
/// Ordering remains a host presentation concern; all set construction/counting is native.
#[cfg(test)]
fn aggregate_workspace_quality(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > MAX_INPUT_BYTES {
        return Err(());
    }
    let request: Value = serde_json::from_slice(input).map_err(|_| ())?;
    let quality = aggregate_workspace_quality_value(&request)?;
    let bytes = serde_json::to_vec(&quality).map_err(|_| ())?;
    if bytes.len() > MAX_OUTPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn aggregate_workspace_quality_value(request: &Value) -> Result<Value, ()> {
    let qualities = array_field(request, "qualities")?;
    aggregate_workspace_quality_parts(
        request
            .get("qualityContract")
            .filter(|value| value.is_object())
            .ok_or(())?,
        request
            .get("generation")
            .filter(|value| value.is_object())
            .ok_or(())?,
        qualities,
        array_field(request, "nodes")?,
        array_field(request, "edges")?,
        array_field(request, "assertions")?,
        array_field(request, "disputes")?,
        array_field(request, "unresolved")?,
    )
}

pub(crate) fn aggregate_workspace_quality_parts(
    quality_contract: &Value,
    generation: &Value,
    qualities: &[Value],
    nodes: &[Value],
    edges: &[Value],
    assertions: &[Value],
    disputes: &[Value],
    unresolved: &[Value],
) -> Result<Value, ()> {
    if qualities.is_empty() || qualities.len() > MAX_RECORDS {
        return Err(());
    }
    let total = [nodes, edges, assertions, disputes, unresolved]
        .iter()
        .try_fold(0usize, |count, group| count.checked_add(group.len()))
        .ok_or(())?;
    if total > MAX_RECORDS {
        return Err(());
    }

    let mut integrity = "pass";
    let mut determinism = "pass";
    let mut coverage_groups = Vec::with_capacity(qualities.len());
    let mut unknown_groups = Vec::with_capacity(qualities.len());
    let mut unsupported_groups = Vec::with_capacity(qualities.len());
    let mut stale_groups = Vec::with_capacity(qualities.len());
    let mut failure_groups = Vec::with_capacity(qualities.len());
    let mut proof_states = serde_json::Map::new();
    for state in [
        "supported",
        "corroborated",
        "verified",
        "disputed",
        "insufficient",
        "unresolved",
    ] {
        proof_states.insert(state.to_owned(), Value::from(0));
    }
    for quality in qualities {
        match quality.get("integrity").and_then(Value::as_str).ok_or(())? {
            "pass" => {}
            "attention" => {
                integrity = if integrity == "blocked" {
                    "blocked"
                } else {
                    "attention"
                }
            }
            "blocked" => integrity = "blocked",
            _ => return Err(()),
        }
        if quality
            .get("determinism")
            .and_then(Value::as_str)
            .ok_or(())?
            != "pass"
        {
            determinism = "blocked";
        }
        coverage_groups.push(array_field(quality, "coverage")?);
        unknown_groups.push(array_field(quality, "unknownZones")?);
        unsupported_groups.push(array_field(quality, "unsupportedZones")?);
        stale_groups.push(array_field(quality, "staleZones")?);
        failure_groups.push(array_field(quality, "providerFailures")?);
        let states = quality
            .get("proofStates")
            .and_then(Value::as_object)
            .ok_or(())?;
        for (state, count) in states {
            let slot = proof_states.get_mut(state).ok_or(())?;
            let existing = slot.as_u64().ok_or(())?;
            let count = count.as_u64().ok_or(())?;
            *slot = Value::from(existing.checked_add(count).ok_or(())?);
        }
    }
    if !disputes.is_empty() || !unresolved.is_empty() {
        integrity = if integrity == "blocked" {
            "blocked"
        } else {
            "attention"
        };
    }
    // Graph proof states are authoritative for the merged graph, so replace the
    // sum of project reports with counts derived from the merged edge/assertion rows.
    for value in proof_states.values_mut() {
        *value = Value::from(0);
    }
    for record in edges.iter().chain(assertions.iter()) {
        let state = record
            .get("proof")
            .and_then(|proof| proof.get("state"))
            .and_then(Value::as_str)
            .ok_or(())?;
        let slot = proof_states.get_mut(state).ok_or(())?;
        *slot = Value::from(slot.as_u64().ok_or(())?.checked_add(1).ok_or(())?);
    }
    let mut connected = HashSet::with_capacity(edges.len().saturating_mul(2) + assertions.len());
    for edge in edges {
        connected.insert(
            edge.get("from")
                .and_then(Value::as_str)
                .ok_or(())?
                .to_owned(),
        );
        connected.insert(edge.get("to").and_then(Value::as_str).ok_or(())?.to_owned());
    }
    for assertion in assertions {
        for participant in assertion
            .get("participants")
            .and_then(Value::as_array)
            .ok_or(())?
        {
            connected.insert(
                participant
                    .get("entity")
                    .and_then(|entity| entity.get("id"))
                    .and_then(Value::as_str)
                    .ok_or(())?
                    .to_owned(),
            );
        }
    }
    let orphans: Vec<Value> = nodes
        .iter()
        .filter(|node| {
            node.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| !connected.contains(id))
        })
        .cloned()
        .collect();
    if orphans.len() + disputes.len() + unresolved.len() > MAX_RECORDS {
        return Err(());
    }
    let coverage = unique_values(&coverage_groups)?;
    let unknown_zones = unique_values(&unknown_groups)?;
    let unsupported_zones = unique_values(&unsupported_groups)?;
    let stale_zones = unique_values(&stale_groups)?;
    let provider_failures = unique_values(&failure_groups)?;
    let output = json!({
        "contract": quality_contract,
        "generation": generation,
        "integrity": integrity,
        "determinism": determinism,
        "incrementalEquivalence": "not-assessed",
        "coverage": coverage,
        "proofStates": proof_states,
        "unknownZones": unknown_zones,
        "unsupportedZones": unsupported_zones,
        "staleZones": stale_zones,
        "conflicts": disputes,
        "orphans": orphans,
        "providerFailures": provider_failures,
        "releaseClaims": [],
    });
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::{
        aggregate_workspace_quality, merge_knowledge_graph_plan_json,
        merge_knowledge_graph_records_value, merge_workspace_records,
    };
    use serde_json::Value;

    #[test]
    fn streamed_hash_reduction_preserves_numeric_and_object_equivalence_across_chunks() {
        use super::StreamKnowledgeMerge;
        use serde_json::{json, value::RawValue};
        let mut stream = StreamKnowledgeMerge::default();
        for (position, raw) in [
            r#"{"id":"a","n":1,"proofIds":["p"],"value":{"x":-0,"y":9007199254740993}}"#,
            r#"{"value":{"y":9007199254740992,"x":0},"proofIds":["p"],"n":1.0,"id":"\u0061"}"#,
            r#"{"id":"a","n":2,"proofIds":["p"]}"#,
        ]
        .iter()
        .enumerate()
        {
            let raw: &RawValue = serde_json::from_str(raw).unwrap();
            stream.append(0, position, raw).unwrap();
        }
        let result: Value = serde_json::from_slice(&stream.finish(None, 3).unwrap()).unwrap();
        assert_eq!(result["selected"]["entities"], json!([0]));
        assert_eq!(
            result["counts"]["entities"],
            json!({"count":1,"proofCoveredCount":1})
        );
        assert_eq!(result["collisions"], json!([{"field":"entities","id":"a"}]));
        assert_eq!(result["execution"]["retainedInputBytes"], 0);
    }

    #[test]
    fn knowledge_plan_preserves_merge_semantics_without_materializing_unique_rows() {
        let request = serde_json::json!({
            "operation":"workspace-knowledge-graph-merge-plan",
            "entities":[{"id":"e2","proofIds":["p"],"attributes":{"large":"x".repeat(16384)}},{"id":"e1","proofIds":[]}],
            "relations":[],"proofs":[{"id":"p"}],"topology":null
        });
        let output: Value = serde_json::from_slice(
            &merge_knowledge_graph_plan_json(&serde_json::to_vec(&request).unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(output["selected"]["entities"], serde_json::json!([0, 1]));
        assert_eq!(output["execution"]["materializedInputRows"], 0);
        assert_eq!(output["counts"]["entities"]["proofCoveredCount"], 1);
        assert!(output["appended"]["entities"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(!serde_json::to_string(&output).unwrap().contains("large"));
    }

    #[test]
    fn knowledge_plan_compares_only_collisions_and_keeps_javascript_numeric_equality() {
        let request = br#"{"operation":"workspace-knowledge-graph-merge-plan","entities":[{"id":"a","n":1},{"n":1.0,"id":"a"},{"id":"a","n":2}],"relations":[],"proofs":[]}"#;
        let output: Value =
            serde_json::from_slice(&merge_knowledge_graph_plan_json(request).unwrap()).unwrap();
        assert_eq!(output["selected"]["entities"], serde_json::json!([0]));
        assert_eq!(output["execution"]["materializedInputRows"], 4);
        assert_eq!(
            output["collisions"],
            serde_json::json!([{"field":"entities","id":"a"}])
        );
    }

    #[test]
    fn topology_projection_and_knowledge_merge_share_one_transaction() {
        let topology = serde_json::json!({
            "generatedAt":"2026-10-24T00:00:00.000Z","workspace":{"name":"demo"},
            "projects":[{"id":"api","path":"api"}],"projectTopology":{"edges":[]}
        });
        let projected = crate::workspace_topology::knowledge_projection_value(&topology).unwrap();
        let original = serde_json::json!({"entities":[projected["entities"][0].clone()],"relations":[],"proofs":[]});
        let mut request = original.clone();
        request["operation"] = serde_json::json!("workspace-knowledge-graph-merge-plan");
        request["topology"] = topology;
        let plan: Value = serde_json::from_slice(
            &merge_knowledge_graph_plan_json(&serde_json::to_vec(&request).unwrap()).unwrap(),
        )
        .unwrap();
        let mut expected_input = original.clone();
        let mut restored = serde_json::Map::new();
        for field in ["entities", "relations", "proofs"] {
            expected_input[field]
                .as_array_mut()
                .unwrap()
                .extend(projected[field].as_array().unwrap().iter().cloned());
            let mut rows: Vec<Value> = plan["selected"][field]
                .as_array()
                .unwrap()
                .iter()
                .map(|index| original[field][index.as_u64().unwrap() as usize].clone())
                .collect();
            rows.extend(plan["appended"][field].as_array().unwrap().iter().cloned());
            restored.insert(field.to_owned(), Value::Array(rows));
        }
        let expected = merge_knowledge_graph_records_value(expected_input).unwrap();
        for field in ["entities", "relations", "proofs"] {
            assert_eq!(restored[field], expected[field]);
        }
        assert_eq!(plan["counts"], expected["counts"]);
        assert_eq!(plan["collisions"], expected["collisions"]);
        assert_eq!(plan["execution"]["topologyProjected"], true);
    }

    #[test]
    fn merges_equal_identity_records_once_and_preserves_first_order() {
        let input = br#"{"nodes":[{"id":"b","kind":"module"},{"id":"a","kind":"module"},{"id":"b","kind":"module"}],"edges":[],"assertions":[],"disputes":[],"unresolved":[],"ontology":[{"id":"x"},{"id":"x"}],"diagnostics":[{"code":"w"},{"code":"w"}]}"#;
        let output: Value =
            serde_json::from_slice(&merge_workspace_records(input).unwrap()).unwrap();
        assert_eq!(output["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(output["nodes"][0]["id"], "b");
        assert_eq!(output["nodes"][1]["id"], "a");
        assert_eq!(output["ontology"].as_array().unwrap().len(), 1);
        assert_eq!(output["diagnostics"].as_array().unwrap().len(), 1);
        assert!(output["conflicts"].as_array().unwrap().is_empty());
    }

    #[test]
    fn reports_same_id_with_different_content() {
        let input = br#"{"nodes":[{"id":"a","kind":"module"},{"id":"a","kind":"file"}],"edges":[],"assertions":[],"disputes":[],"unresolved":[],"ontology":[],"diagnostics":[]}"#;
        let output: Value =
            serde_json::from_slice(&merge_workspace_records(input).unwrap()).unwrap();
        assert_eq!(output["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(output["conflicts"][0]["field"], "nodes");
        assert_eq!(output["conflicts"][0]["id"], "a");
    }

    #[test]
    fn merges_knowledge_graph_records_and_returns_native_coverage_counts() {
        let request = serde_json::json!({
            "entities": [
                {"id":"e2","proofIds":["p1"]},
                {"id":"e1","proofIds":[]},
                {"id":"e2","proofIds":["p1"]}
            ],
            "relations": [
                {"id":"r1","proofIds":["p1"]},
                {"id":"r2","proofIds":[]}
            ],
            "proofs": [{"id":"p1"},{"id":"p1"}]
        });
        let output = merge_knowledge_graph_records_value(request).unwrap();
        assert_eq!(output["entities"].as_array().unwrap().len(), 2);
        assert_eq!(output["relations"].as_array().unwrap().len(), 2);
        assert_eq!(output["proofs"].as_array().unwrap().len(), 1);
        assert_eq!(output["counts"]["entities"]["count"], 2);
        assert_eq!(output["counts"]["entities"]["proofCoveredCount"], 1);
        assert_eq!(output["counts"]["relations"]["proofCoveredCount"], 1);
        assert!(output["collisions"].as_array().unwrap().is_empty());
    }

    #[test]
    fn reports_knowledge_graph_identity_collisions_without_selecting_a_winner() {
        let request = serde_json::json!({
            "entities": [{"id":"same","kind":"file"},{"id":"same","kind":"module"}],
            "relations": [],
            "proofs": []
        });
        let output = merge_knowledge_graph_records_value(request).unwrap();
        assert_eq!(output["entities"].as_array().unwrap().len(), 1);
        assert_eq!(output["collisions"][0]["field"], "entities");
        assert_eq!(output["collisions"][0]["id"], "same");
    }

    #[test]
    fn rejects_invalid_knowledge_graph_records_and_total_overflow() {
        assert!(merge_knowledge_graph_records_value(serde_json::json!({
            "entities": [{"kind":"file"}], "relations": [], "proofs": []
        }))
        .is_err());
        let entities = vec![serde_json::json!({"id":"x"}); 200_001];
        assert!(merge_knowledge_graph_records_value(serde_json::json!({
            "entities": entities, "relations": [], "proofs": []
        }))
        .is_err());
    }

    #[test]
    fn treats_json_numbers_with_javascript_stringify_equivalence_as_equal() {
        let input = br#"{"nodes":[{"id":"a","weight":1},{"weight":1.0,"id":"a"}],"edges":[],"assertions":[],"disputes":[],"unresolved":[],"ontology":[],"diagnostics":[]}"#;
        let output: Value =
            serde_json::from_slice(&merge_workspace_records(input).unwrap()).unwrap();
        assert!(output["conflicts"].as_array().unwrap().is_empty());
    }

    #[test]
    fn rejects_missing_sections_and_record_overflow_before_output() {
        assert!(
            merge_workspace_records(br#"{"nodes":[],"ontology":[],"diagnostics":[]}"#).is_err()
        );
        let records = vec![serde_json::json!({"id":"x"}); 200_001];
        let input = serde_json::json!({"nodes":records,"edges":[],"assertions":[],"disputes":[],"unresolved":[],"ontology":[],"diagnostics":[]});
        assert!(merge_workspace_records(&serde_json::to_vec(&input).unwrap()).is_err());
    }

    #[test]
    fn quality_reduction_counts_merged_proofs_and_orphans() {
        let quality = serde_json::json!({
            "integrity":"pass", "determinism":"pass", "coverage":[{"dimension":"x"}],
            "unknownZones":[], "unsupportedZones":[], "staleZones":[], "providerFailures":[],
            "proofStates":{"supported":99,"corroborated":0,"verified":0,"disputed":0,"insufficient":0,"unresolved":0}
        });
        let input = serde_json::json!({
            "qualityContract":{"id":"quality","version":"1"}, "generation":{"id":"g"},
            "qualities":[quality],
            "nodes":[{"id":"a"},{"id":"orphan"}],
            "edges":[{"from":"a","to":"b","proof":{"state":"verified"}}],
            "assertions":[], "disputes":[], "unresolved":[]
        });
        let output: Value = serde_json::from_slice(
            &aggregate_workspace_quality(&serde_json::to_vec(&input).unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(output["proofStates"]["verified"], 1);
        assert_eq!(output["proofStates"]["supported"], 0);
        assert_eq!(output["orphans"][0]["id"], "orphan");
    }
}
