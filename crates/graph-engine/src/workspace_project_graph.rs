//! Native project-scoped knowledge graph projection and reference generation.
//!
//! A single request carries the admitted workspace graph and all requested
//! project references. Rust builds membership indexes once, then emits only
//! the requested projections/references. Host code remains responsible for
//! filesystem checks and artifact publication.

use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::value::RawValue;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

const MAX_PROJECTS: usize = 10_000;
const MAX_GRAPH_ROWS: usize = crate::workspace_merge::MAX_STREAMED_RECORDS;
const MAX_GRAPH_SESSION_COUNT: usize = 1;
// Align the transfer with the canonical persisted snapshot boundary. The old
// 224 MiB cap rejected otherwise admissible large workspace graphs.
const MAX_GRAPH_SESSION_BYTES: usize = crate::workspace_snapshot_hash::MAX_SNAPSHOT_BYTES;
pub(crate) const MAX_PROJECT_GRAPH_RESPONSE_BYTES: usize =
    crate::workspace_snapshot_hash::MAX_SNAPSHOT_BYTES;
const GRAPH_RECORD_FIELDS: [&str; 5] = [
    "entities",
    "relations",
    "proofs",
    "providers",
    "diagnostics",
];

struct RecordChunk {
    first_row: usize,
    bytes: Vec<u8>,
    spans: Vec<(u32, u32)>,
}

#[derive(Default)]
struct RecordFamily {
    row_count: usize,
    chunks: Vec<RecordChunk>,
}

type StringId = u32;

#[derive(Default)]
struct StringInterner {
    ids: HashMap<Arc<str>, StringId>,
    values: Vec<Arc<str>>,
}

impl StringInterner {
    fn intern(&mut self, value: &str) -> Result<StringId, ()> {
        if let Some(id) = self.ids.get(value) {
            return Ok(*id);
        }
        let id = u32::try_from(self.values.len()).map_err(|_| ())?;
        let owned: Arc<str> = Arc::from(value);
        self.values.push(owned.clone());
        self.ids.insert(owned, id);
        Ok(id)
    }

    fn get(&self, id: StringId) -> Result<&str, ()> {
        self.values
            .get(id as usize)
            .map(|value| value.as_ref())
            .ok_or(())
    }
}

#[derive(Default)]
struct IndexedEntity {
    id: Option<StringId>,
    kind: Option<StringId>,
    project_id: Option<StringId>,
    label: Option<StringId>,
    proof_ids: Vec<StringId>,
    proof_ids_nonempty: bool,
    runtime_registration_required: bool,
}

#[derive(Default)]
struct IndexedRelation {
    id: Option<StringId>,
    from: Option<StringId>,
    to: Option<StringId>,
    proof_ids: Vec<StringId>,
    proof_ids_nonempty: bool,
    kind: Option<StringId>,
}

#[derive(Default)]
struct IndexedProof {
    id: Option<StringId>,
    provider: Option<StringId>,
}

#[derive(Default)]
struct IndexedDiagnostic {
    entity_ids: Vec<StringId>,
    relation_ids: Vec<StringId>,
    message: Option<StringId>,
}

#[derive(Default)]
struct CompactWorkspaceProjectIndex {
    strings: StringInterner,
    entities: Vec<IndexedEntity>,
    relations: Vec<IndexedRelation>,
    proofs: Vec<IndexedProof>,
    diagnostics: Vec<IndexedDiagnostic>,
    projects_by_id: HashMap<StringId, Vec<usize>>,
    projects_by_label: HashMap<StringId, Vec<usize>>,
    entities_by_project: HashMap<StringId, Vec<usize>>,
    entities_by_id: HashMap<StringId, Vec<usize>>,
    relations_by_endpoint: HashMap<StringId, Vec<usize>>,
    proofs_by_id: HashMap<StringId, Vec<usize>>,
    diagnostics_by_entity_id: HashMap<StringId, Vec<usize>>,
    diagnostics_by_relation_id: HashMap<StringId, Vec<usize>>,
    unscoped_diagnostics: Vec<usize>,
}

struct WorkspaceGraphSession {
    /// Retains graph metadata and compact integer lookup indexes only. Full
    /// record JSON stays in byte chunks and is parsed only for selected rows.
    graph: Value,
    raw_records: [RecordFamily; GRAPH_RECORD_FIELDS.len()],
    index: CompactWorkspaceProjectIndex,
    expected_rows: [usize; GRAPH_RECORD_FIELDS.len()],
    received_rows: [usize; GRAPH_RECORD_FIELDS.len()],
    input_bytes: u64,
    merge_state: Option<crate::workspace_merge::StreamKnowledgeMerge>,
    consumed: bool,
    merge_only: bool,
}

static NEXT_GRAPH_SESSION: AtomicU32 = AtomicU32::new(1);
static GRAPH_SESSIONS: OnceLock<Mutex<HashMap<u32, WorkspaceGraphSession>>> = OnceLock::new();

fn graph_sessions() -> &'static Mutex<HashMap<u32, WorkspaceGraphSession>> {
    GRAPH_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn graph_session_lock() -> std::sync::MutexGuard<'static, HashMap<u32, WorkspaceGraphSession>> {
    graph_sessions()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn graph_record_field(field: &str) -> Option<usize> {
    GRAPH_RECORD_FIELDS
        .iter()
        .position(|candidate| *candidate == field)
}

/// Starts an explicitly scoped graph transfer. The caller sends graph record
/// families in bounded chunks and must release the returned handle on every
/// exit path. Metadata and expected row counts are fixed at open time.
pub(crate) fn open_graph_session(request: &Value, input_bytes: usize) -> Result<Vec<u8>, ()> {
    if input_bytes == 0 || input_bytes > MAX_GRAPH_SESSION_BYTES {
        return Err(());
    }
    let metadata = request
        .get("metadata")
        .and_then(Value::as_object)
        .ok_or(())?;
    if GRAPH_RECORD_FIELDS
        .iter()
        .any(|field| metadata.contains_key(*field))
    {
        return Err(());
    }
    let expected = request
        .get("expectedRows")
        .and_then(Value::as_object)
        .ok_or(())?;
    let mut expected_rows = [0usize; GRAPH_RECORD_FIELDS.len()];
    let mut total_rows = 0usize;
    for (index, field) in GRAPH_RECORD_FIELDS.iter().enumerate() {
        let count = expected
            .get(*field)
            .and_then(Value::as_u64)
            .and_then(|count| usize::try_from(count).ok())
            .ok_or(())?;
        total_rows = total_rows.checked_add(count).ok_or(())?;
        expected_rows[index] = count;
    }
    if total_rows > MAX_GRAPH_ROWS {
        return Err(());
    }
    let merge_only = match request.get("purpose") {
        None => false,
        Some(Value::String(purpose)) if purpose == "projection" => false,
        Some(Value::String(purpose)) if purpose == "merge" => true,
        _ => return Err(()),
    };
    if merge_only && (expected_rows[3] != 0 || expected_rows[4] != 0) {
        return Err(());
    }

    let graph = Value::Object(metadata.clone());

    let mut sessions = graph_session_lock();
    if sessions.len() >= MAX_GRAPH_SESSION_COUNT {
        return Err(());
    }
    let mut handle = NEXT_GRAPH_SESSION.fetch_add(1, Ordering::Relaxed);
    if handle == 0 {
        handle = NEXT_GRAPH_SESSION.fetch_add(1, Ordering::Relaxed);
    }
    while sessions.contains_key(&handle) || handle == 0 {
        handle = NEXT_GRAPH_SESSION.fetch_add(1, Ordering::Relaxed);
    }
    sessions.insert(
        handle,
        WorkspaceGraphSession {
            graph,
            raw_records: std::array::from_fn(|_| RecordFamily::default()),
            index: CompactWorkspaceProjectIndex::default(),
            expected_rows,
            received_rows: [0; GRAPH_RECORD_FIELDS.len()],
            input_bytes: input_bytes as u64,
            merge_state: merge_only.then(crate::workspace_merge::StreamKnowledgeMerge::default),
            consumed: false,
            merge_only,
        },
    );
    serde_json::to_vec(&json!({"handle":handle})).map_err(|_| ())
}

#[derive(Deserialize)]
struct RawAppendRequest<'a> {
    operation: &'a str,
    handle: u32,
    field: &'a str,
    rows: Vec<&'a RawValue>,
}

#[derive(Deserialize)]
struct EntityIndexRow {
    id: Option<Value>,
    kind: Option<Value>,
    #[serde(rename = "projectId")]
    project_id: Option<Value>,
    label: Option<Value>,
    #[serde(rename = "proofIds")]
    proof_ids: Option<Value>,
    #[serde(default)]
    attributes: Option<EntityBindingAttributes>,
}

#[derive(Deserialize)]
struct EntityBindingAttributes {
    #[serde(rename = "runtimeRegistrationRequired")]
    runtime_registration_required: Option<Value>,
}

#[derive(Deserialize)]
struct RelationIndexRow {
    id: Option<Value>,
    from: Option<Value>,
    to: Option<Value>,
    #[serde(rename = "proofIds")]
    proof_ids: Option<Value>,
    kind: Option<Value>,
}

#[derive(Deserialize)]
struct ProofIndexRow {
    id: Option<Value>,
    provider: Option<Value>,
}

#[derive(Deserialize)]
struct DiagnosticIndexRow {
    #[serde(rename = "entityIds")]
    entity_ids: Option<Value>,
    #[serde(rename = "relationIds")]
    relation_ids: Option<Value>,
    message: Option<Value>,
}

/// Reads append requests without materializing the full generic JSON tree.
/// Rows are borrowed as RawValue slices, copied once into the resident chunk,
/// and only the fields needed for selection are decoded into the compact index.
pub(crate) fn append_graph_session_json(input: &[u8]) -> Result<Vec<u8>, ()> {
    let request: RawAppendRequest<'_> = serde_json::from_slice(input).map_err(|_| ())?;
    if request.operation != "workspace-project-graph-append" || request.handle == 0 {
        return Err(());
    }
    let handle = request.handle;
    let field = request.field;
    let field_index = graph_record_field(field).ok_or(())?;

    let mut sessions = graph_session_lock();
    let session = sessions.get_mut(&handle).ok_or(())?;
    if session.consumed {
        return Err(());
    }
    let new_input_bytes = session
        .input_bytes
        .checked_add(input.len() as u64)
        .ok_or(())?;
    let new_received_rows = session.received_rows[field_index]
        .checked_add(request.rows.len())
        .ok_or(())?;
    if (!session.merge_only && new_input_bytes > MAX_GRAPH_SESSION_BYTES as u64)
        || new_received_rows > session.expected_rows[field_index]
    {
        return Err(());
    }
    // A rejected append may already have touched compact indexes. Poison the
    // session until the entire append commits; only release is valid on error.
    session.consumed = true;

    let first_row = session.raw_records[field_index].row_count;
    if let Some(merge) = session.merge_state.as_mut() {
        for (offset, row) in request.rows.iter().enumerate() {
            if !row.get().trim_start().starts_with('{') {
                return Err(());
            }
            merge.append(field_index, first_row + offset, row)?;
        }
        session.raw_records[field_index].row_count = new_received_rows;
        session.input_bytes = new_input_bytes;
        session.received_rows[field_index] = new_received_rows;
        session.consumed = false;
        return serde_json::to_vec(&json!({"accepted":true,"rows":new_received_rows}))
            .map_err(|_| ());
    }
    let mut raw_chunk = Vec::with_capacity(input.len());
    let mut spans = Vec::with_capacity(request.rows.len());
    for (offset, row) in request.rows.iter().enumerate() {
        let row_bytes = row.get().as_bytes();
        if !row.get().trim_start().starts_with('{') {
            return Err(());
        }
        let start = u32::try_from(raw_chunk.len()).map_err(|_| ())?;
        raw_chunk.extend_from_slice(row_bytes);
        let end = u32::try_from(raw_chunk.len()).map_err(|_| ())?;
        spans.push((start, end));
        if !session.merge_only {
            index_graph_row_raw(&mut session.index, field, row.get(), first_row + offset)?;
        }
    }
    if !request.rows.is_empty() {
        let family = session.raw_records.get_mut(field_index).ok_or(())?;
        family.chunks.push(RecordChunk {
            first_row,
            bytes: raw_chunk,
            spans,
        });
        family.row_count = new_received_rows;
    }
    session.input_bytes = new_input_bytes;
    session.received_rows[field_index] = new_received_rows;
    session.consumed = false;
    serde_json::to_vec(&json!({"accepted":true,"rows":new_received_rows})).map_err(|_| ())
}

fn complete_graph_session(session: &WorkspaceGraphSession) -> bool {
    !session.consumed && session.received_rows == session.expected_rows
}

pub(crate) fn project_graph_session(request: &Value) -> Result<Vec<u8>, ()> {
    let handle = request
        .get("handle")
        .and_then(Value::as_u64)
        .and_then(|handle| u32::try_from(handle).ok())
        .filter(|handle| *handle != 0)
        .ok_or(())?;
    let project_id = text(request, "projectId").ok_or(())?;
    let mut sessions = graph_session_lock();
    let session = sessions.get_mut(&handle).ok_or(())?;
    if !complete_graph_session(session) || session.merge_only {
        return Err(());
    }
    let (stable_id, project_name) = match compact_project_identity(&session.index, project_id) {
        Ok(identity) => identity,
        Err(error) => return serde_json::to_vec(&error_value(error)).map_err(|_| ()),
    };
    let selected = match select_compact_project_rows(
        &session.index,
        project_id,
        session.raw_records[3].row_count,
    ) {
        Ok(selected) => selected,
        Err(error) => return serde_json::to_vec(&error_value(error)).map_err(|_| ()),
    };
    session.consumed = true;
    let bytes = match resident_project_view(session, &selected, stable_id, project_name) {
        Ok(view) => serde_json::to_vec(&view).map_err(|_| ())?,
        Err(error) => serde_json::to_vec(&error_value(error)).map_err(|_| ())?,
    };
    session.raw_records = std::array::from_fn(|_| RecordFamily::default());
    session.index = CompactWorkspaceProjectIndex::default();
    session.graph = Value::Null;
    if bytes.len() > MAX_PROJECT_GRAPH_RESPONSE_BYTES {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn references_graph_session(request: &Value) -> Result<Vec<u8>, ()> {
    let handle = request
        .get("handle")
        .and_then(Value::as_u64)
        .and_then(|handle| u32::try_from(handle).ok())
        .filter(|handle| *handle != 0)
        .ok_or(())?;
    let descriptors = rows(request, "projects")?;
    if descriptors.len() > MAX_PROJECTS {
        return Err(());
    }
    let output = {
        let sessions = graph_session_lock();
        let session = sessions.get(&handle).ok_or(())?;
        if !complete_graph_session(session) || session.merge_only {
            return Err(());
        }
        let mut output = Vec::with_capacity(descriptors.len());
        for descriptor in descriptors {
            let project_id = text(descriptor, "projectId").ok_or(())?;
            let (stable_id, project_name) =
                match compact_project_identity(&session.index, project_id) {
                    Ok(identity) => identity,
                    Err(error) => return serde_json::to_vec(&error_value(error)).map_err(|_| ()),
                };
            let providers_len = session.raw_records[3].row_count;
            let selection =
                match select_compact_project_rows(&session.index, project_id, providers_len) {
                    Ok(selection) => selection,
                    Err(error) => return serde_json::to_vec(&error_value(error)).map_err(|_| ()),
                };
            let projection =
                resident_project_view(session, &selection, stable_id.clone(), project_name.clone())
                    .map_err(|_| ())?;
            match reference_for_projection(
                &session.graph,
                &projection,
                &project_name,
                &stable_id,
                request,
                descriptor,
            ) {
                Ok(reference) => output.push(reference),
                Err(error) => return serde_json::to_vec(&error_value(error)).map_err(|_| ()),
            }
        }
        output
    };
    let bytes = serde_json::to_vec(&json!({"references":output})).map_err(|_| ())?;
    if bytes.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn merge_graph_session(request: &Value) -> Result<Vec<u8>, ()> {
    let handle = request
        .get("handle")
        .and_then(Value::as_u64)
        .and_then(|handle| u32::try_from(handle).ok())
        .filter(|handle| *handle != 0)
        .ok_or(())?;
    let mut sessions = graph_session_lock();
    let session = sessions.get_mut(&handle).ok_or(())?;
    if !complete_graph_session(session) || !session.merge_only {
        return Err(());
    }
    session.consumed = true;
    let input_rows = session.received_rows[..3].iter().sum();
    session.merge_state.as_mut().ok_or(())?.finish(
        request.get("topology").filter(|value| !value.is_null()),
        input_rows,
    )
}

pub(crate) fn release_graph_session(request: &Value) -> Result<Vec<u8>, ()> {
    let handle = request
        .get("handle")
        .and_then(Value::as_u64)
        .and_then(|handle| u32::try_from(handle).ok())
        .filter(|handle| *handle != 0)
        .ok_or(())?;
    let removed = graph_session_lock().remove(&handle).is_some();
    serde_json::to_vec(&json!({"released":removed})).map_err(|_| ())
}

pub(crate) fn release_all_graph_sessions() {
    graph_session_lock().clear();
}

struct ProjectRowSelection {
    entities: Vec<usize>,
    relations: Vec<usize>,
    proofs: Vec<usize>,
    diagnostics: Vec<usize>,
    providers: Vec<usize>,
}

fn intern_optional_value(
    index: &mut CompactWorkspaceProjectIndex,
    value: Option<Value>,
) -> Result<Option<StringId>, ()> {
    match value {
        Some(Value::String(value)) => index.strings.intern(&value).map(Some),
        _ => Ok(None),
    }
}

fn intern_string_array_value(
    index: &mut CompactWorkspaceProjectIndex,
    value: Option<Value>,
) -> Result<Vec<StringId>, ()> {
    match value {
        Some(Value::Array(values)) => values
            .into_iter()
            .filter_map(|value| match value {
                Value::String(value) => Some(value),
                _ => None,
            })
            .map(|value| index.strings.intern(&value))
            .collect(),
        _ => Ok(Vec::new()),
    }
}

fn add_compact_index(index: &mut HashMap<StringId, Vec<usize>>, key: Option<StringId>, row: usize) {
    if let Some(key) = key {
        index.entry(key).or_default().push(row);
    }
}

fn index_graph_row_raw(
    index: &mut CompactWorkspaceProjectIndex,
    field: &str,
    row: &str,
    row_index: usize,
) -> Result<(), ()> {
    match field {
        "entities" => {
            let row: EntityIndexRow = serde_json::from_str(row).map_err(|_| ())?;
            let entity = IndexedEntity {
                id: intern_optional_value(index, row.id)?,
                kind: intern_optional_value(index, row.kind)?,
                project_id: intern_optional_value(index, row.project_id)?,
                label: intern_optional_value(index, row.label)?,
                proof_ids_nonempty: row
                    .proof_ids
                    .as_ref()
                    .and_then(Value::as_array)
                    .is_some_and(|ids| !ids.is_empty()),
                proof_ids: intern_string_array_value(index, row.proof_ids)?,
                runtime_registration_required: row
                    .attributes
                    .and_then(|attributes| attributes.runtime_registration_required)
                    == Some(Value::Bool(true)),
            };
            add_compact_index(&mut index.entities_by_project, entity.project_id, row_index);
            add_compact_index(&mut index.entities_by_id, entity.id, row_index);
            if entity
                .kind
                .is_some_and(|kind| index.strings.get(kind) == Ok("project"))
            {
                add_compact_index(&mut index.projects_by_id, entity.project_id, row_index);
                add_compact_index(&mut index.projects_by_label, entity.label, row_index);
            }
            index.entities.push(entity);
        }
        "relations" => {
            let row: RelationIndexRow = serde_json::from_str(row).map_err(|_| ())?;
            let relation = IndexedRelation {
                id: intern_optional_value(index, row.id)?,
                from: intern_optional_value(index, row.from)?,
                to: intern_optional_value(index, row.to)?,
                proof_ids_nonempty: row
                    .proof_ids
                    .as_ref()
                    .and_then(Value::as_array)
                    .is_some_and(|ids| !ids.is_empty()),
                proof_ids: intern_string_array_value(index, row.proof_ids)?,
                kind: intern_optional_value(index, row.kind)?,
            };
            add_compact_index(&mut index.relations_by_endpoint, relation.from, row_index);
            if relation.to != relation.from {
                add_compact_index(&mut index.relations_by_endpoint, relation.to, row_index);
            }
            index.relations.push(relation);
        }
        "proofs" => {
            let row: ProofIndexRow = serde_json::from_str(row).map_err(|_| ())?;
            let proof = IndexedProof {
                id: intern_optional_value(index, row.id)?,
                provider: intern_optional_value(index, row.provider)?,
            };
            add_compact_index(&mut index.proofs_by_id, proof.id, row_index);
            index.proofs.push(proof);
        }
        "diagnostics" => {
            let row: DiagnosticIndexRow = serde_json::from_str(row).map_err(|_| ())?;
            let diagnostic = IndexedDiagnostic {
                entity_ids: intern_string_array_value(index, row.entity_ids)?,
                relation_ids: intern_string_array_value(index, row.relation_ids)?,
                message: intern_optional_value(index, row.message)?,
            };
            let scoped = !diagnostic.entity_ids.is_empty() || !diagnostic.relation_ids.is_empty();
            if !scoped {
                index.unscoped_diagnostics.push(row_index);
            }
            for id in &diagnostic.entity_ids {
                add_compact_index(&mut index.diagnostics_by_entity_id, Some(*id), row_index);
            }
            for id in &diagnostic.relation_ids {
                add_compact_index(&mut index.diagnostics_by_relation_id, Some(*id), row_index);
            }
            index.diagnostics.push(diagnostic);
        }
        "providers" => {}
        _ => return Err(()),
    }
    Ok(())
}

fn resolve_compact_project(
    index: &CompactWorkspaceProjectIndex,
    requested: &str,
) -> Result<StringId, String> {
    let exact = index
        .strings
        .ids
        .get(requested)
        .and_then(|id| index.projects_by_id.get(id));
    let exact_count = exact.map_or(0, Vec::len);
    if exact_count == 1 {
        return index
            .strings
            .ids
            .get(requested)
            .copied()
            .ok_or_else(|| "GRAPH_PROJECT_GRAPH_INVALID".to_owned());
    }
    if exact_count > 1 {
        return Err(format!("GRAPH_PROJECT_ID_DUPLICATE: {requested}"));
    }
    let named = index
        .strings
        .ids
        .get(requested)
        .and_then(|id| index.projects_by_label.get(id));
    let named_count = named.map_or(0, Vec::len);
    if named_count > 1 {
        return Err(format!("GRAPH_PROJECT_NAME_AMBIGUOUS: {requested}"));
    }
    if let Some(row) = named.and_then(|rows| rows.first()) {
        let project_id = index
            .entities
            .get(*row)
            .and_then(|entity| entity.project_id);
        if let Some(project_id) = project_id {
            return Ok(project_id);
        }
    }
    if index
        .strings
        .ids
        .get(requested)
        .is_some_and(|id| index.entities_by_project.contains_key(id))
    {
        return index
            .strings
            .ids
            .get(requested)
            .copied()
            .ok_or_else(|| "GRAPH_PROJECT_GRAPH_INVALID".to_owned());
    }
    Err(format!("GRAPH_PROJECT_NOT_FOUND: {requested}"))
}

fn diagnostic_summary_selected(
    diagnostic: &IndexedDiagnostic,
    entity_ids: &HashSet<StringId>,
    relation_ids: &HashSet<StringId>,
    project_id: StringId,
    index: &CompactWorkspaceProjectIndex,
) -> bool {
    if diagnostic
        .entity_ids
        .iter()
        .any(|id| entity_ids.contains(id))
        || diagnostic
            .relation_ids
            .iter()
            .any(|id| relation_ids.contains(id))
    {
        return true;
    }
    if !diagnostic.entity_ids.is_empty() || !diagnostic.relation_ids.is_empty() {
        return false;
    }
    let message = diagnostic
        .message
        .and_then(|message| index.strings.get(message).ok())
        .unwrap_or_default();
    let project_id = index.strings.get(project_id).unwrap_or_default();
    !has_project_word(message) || message.contains(project_id)
}

fn compact_project_identity(
    index: &CompactWorkspaceProjectIndex,
    requested: &str,
) -> Result<(String, String), String> {
    let id = resolve_compact_project(index, requested)?;
    let stable_id = index
        .strings
        .get(id)
        .map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?
        .to_owned();
    let name = index
        .projects_by_id
        .get(&id)
        .and_then(|rows| rows.first())
        .and_then(|row| index.entities[*row].label)
        .and_then(|label| index.strings.get(label).ok())
        .unwrap_or(&stable_id)
        .to_owned();
    Ok((stable_id, name))
}

fn select_compact_project_rows(
    index: &CompactWorkspaceProjectIndex,
    requested: &str,
    providers_len: usize,
) -> Result<ProjectRowSelection, String> {
    let project_id = resolve_compact_project(index, requested)?;
    let owned_entity_ids: HashSet<StringId> = index
        .entities_by_project
        .get(&project_id)
        .into_iter()
        .flatten()
        .filter_map(|row| index.entities.get(*row).and_then(|entity| entity.id))
        .collect();
    let mut relations: HashSet<usize> = HashSet::new();
    for entity_id in &owned_entity_ids {
        if let Some(rows) = index.relations_by_endpoint.get(entity_id) {
            relations.extend(rows.iter().copied());
        }
    }
    let mut relations: Vec<usize> = relations.into_iter().collect();
    relations.sort_unstable();

    let mut entity_ids = owned_entity_ids;
    let mut relation_ids = HashSet::with_capacity(relations.len());
    let mut proof_ids = HashSet::new();
    for row in &relations {
        if let Some(relation) = index.relations.get(*row) {
            entity_ids.extend(relation.from);
            entity_ids.extend(relation.to);
            relation_ids.extend(relation.id);
            proof_ids.extend(relation.proof_ids.iter().copied());
        }
    }
    let mut entities = HashSet::new();
    for id in &entity_ids {
        if let Some(rows) = index.entities_by_id.get(id) {
            entities.extend(rows.iter().copied());
        }
    }
    let mut entities: Vec<usize> = entities.into_iter().collect();
    entities.sort_unstable();
    for row in &entities {
        if let Some(entity) = index.entities.get(*row) {
            proof_ids.extend(entity.proof_ids.iter().copied());
        }
    }
    let mut proofs = HashSet::new();
    for id in &proof_ids {
        if let Some(rows) = index.proofs_by_id.get(id) {
            proofs.extend(rows.iter().copied());
        }
    }
    let mut proofs: Vec<usize> = proofs.into_iter().collect();
    proofs.sort_unstable();

    let mut diagnostics: HashSet<usize> = index.unscoped_diagnostics.iter().copied().collect();
    for entity_id in &entity_ids {
        if let Some(rows) = index.diagnostics_by_entity_id.get(entity_id) {
            diagnostics.extend(rows.iter().copied());
        }
    }
    for relation_id in &relation_ids {
        if let Some(rows) = index.diagnostics_by_relation_id.get(relation_id) {
            diagnostics.extend(rows.iter().copied());
        }
    }
    let mut diagnostics: Vec<usize> = diagnostics.into_iter().collect();
    diagnostics.sort_unstable();
    diagnostics.retain(|row| {
        index.diagnostics.get(*row).is_some_and(|diagnostic| {
            diagnostic_summary_selected(diagnostic, &entity_ids, &relation_ids, project_id, index)
        })
    });

    Ok(ProjectRowSelection {
        entities,
        relations,
        proofs,
        diagnostics,
        providers: (0..providers_len).collect(),
    })
}

fn materialize_record_family(
    family: &RecordFamily,
    selected_rows: &[usize],
) -> Result<Vec<Value>, ()> {
    let mut result = Vec::with_capacity(selected_rows.len());
    let mut chunk_index = 0usize;
    for row in selected_rows {
        if *row >= family.row_count {
            return Err(());
        }
        while family
            .chunks
            .get(chunk_index)
            .is_some_and(|chunk| *row >= chunk.first_row + chunk.spans.len())
        {
            chunk_index += 1;
        }
        let chunk = family.chunks.get(chunk_index).ok_or(())?;
        if *row < chunk.first_row {
            return Err(());
        }
        let (start, end) = *chunk.spans.get(*row - chunk.first_row).ok_or(())?;
        let value =
            serde_json::from_slice(chunk.bytes.get(start as usize..end as usize).ok_or(())?)
                .map_err(|_| ())?;
        result.push(value);
    }
    Ok(result)
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn rows<'a>(value: &'a Value, key: &str) -> Result<&'a [Value], ()> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or(())
}

fn canonical_hash(value: &Value) -> Result<String, ()> {
    let bytes = serde_json::to_vec(value).map_err(|_| ())?;
    crate::workspace_snapshot_hash::hash_canonical_json(&bytes)
}

fn error_value(message: String) -> Value {
    json!({"error":message})
}

#[cfg(test)]
fn add_index<'a>(index: &mut HashMap<&'a str, Vec<usize>>, key: Option<&'a str>, row: usize) {
    if let Some(key) = key {
        index.entry(key).or_default().push(row);
    }
}

#[cfg(test)]
struct WorkspaceProjectGraphIndex<'a> {
    graph: &'a Value,
    entities: &'a [Value],
    relations: &'a [Value],
    proofs: &'a [Value],
    diagnostics: &'a [Value],
    projects_by_id: HashMap<&'a str, Vec<usize>>,
    projects_by_label: HashMap<&'a str, Vec<usize>>,
    entities_by_project: HashMap<&'a str, Vec<usize>>,
    entities_by_id: HashMap<&'a str, Vec<usize>>,
    relations_by_endpoint: HashMap<&'a str, Vec<usize>>,
    proofs_by_id: HashMap<&'a str, Vec<usize>>,
    diagnostics_by_entity_id: HashMap<&'a str, Vec<usize>>,
    diagnostics_by_relation_id: HashMap<&'a str, Vec<usize>>,
    unscoped_diagnostics: Vec<usize>,
}

#[cfg(test)]
impl<'a> WorkspaceProjectGraphIndex<'a> {
    fn new(graph: &'a Value) -> Result<Self, String> {
        let entities =
            rows(graph, "entities").map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
        let relations =
            rows(graph, "relations").map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
        let proofs = rows(graph, "proofs").map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
        let diagnostics =
            rows(graph, "diagnostics").map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
        rows(graph, "providers").map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
        if entities
            .len()
            .saturating_add(relations.len())
            .saturating_add(proofs.len())
            .saturating_add(diagnostics.len())
            > MAX_GRAPH_ROWS
        {
            return Err("GRAPH_PROJECT_GRAPH_LIMIT".to_owned());
        }

        let mut projects_by_id = HashMap::new();
        let mut projects_by_label = HashMap::new();
        let mut entities_by_project = HashMap::new();
        let mut entities_by_id = HashMap::new();
        for (row, entity) in entities.iter().enumerate() {
            add_index(&mut entities_by_project, text(entity, "projectId"), row);
            add_index(&mut entities_by_id, text(entity, "id"), row);
            if text(entity, "kind") == Some("project") {
                add_index(&mut projects_by_id, text(entity, "projectId"), row);
                add_index(&mut projects_by_label, text(entity, "label"), row);
            }
        }
        let mut relations_by_endpoint = HashMap::new();
        for (row, relation) in relations.iter().enumerate() {
            add_index(&mut relations_by_endpoint, text(relation, "from"), row);
            if text(relation, "to") != text(relation, "from") {
                add_index(&mut relations_by_endpoint, text(relation, "to"), row);
            }
        }
        let mut proofs_by_id = HashMap::new();
        for (row, proof) in proofs.iter().enumerate() {
            add_index(&mut proofs_by_id, text(proof, "id"), row);
        }
        let mut diagnostics_by_entity_id = HashMap::new();
        let mut diagnostics_by_relation_id = HashMap::new();
        let mut unscoped_diagnostics = Vec::new();
        for (row, diagnostic) in diagnostics.iter().enumerate() {
            let entity_ids = diagnostic.get("entityIds").and_then(Value::as_array);
            let relation_ids = diagnostic.get("relationIds").and_then(Value::as_array);
            let scoped = entity_ids.is_some_and(|ids| !ids.is_empty())
                || relation_ids.is_some_and(|ids| !ids.is_empty());
            if !scoped {
                unscoped_diagnostics.push(row);
            }
            for id in entity_ids.into_iter().flatten().filter_map(Value::as_str) {
                add_index(&mut diagnostics_by_entity_id, Some(id), row);
            }
            for id in relation_ids.into_iter().flatten().filter_map(Value::as_str) {
                add_index(&mut diagnostics_by_relation_id, Some(id), row);
            }
        }

        Ok(Self {
            graph,
            entities,
            relations,
            proofs,
            diagnostics,
            projects_by_id,
            projects_by_label,
            entities_by_project,
            entities_by_id,
            relations_by_endpoint,
            proofs_by_id,
            diagnostics_by_entity_id,
            diagnostics_by_relation_id,
            unscoped_diagnostics,
        })
    }
}

#[cfg(test)]
fn resolve_project(
    index: &WorkspaceProjectGraphIndex<'_>,
    requested: &str,
) -> Result<(String, String), String> {
    let exact = index.projects_by_id.get(requested);
    let exact_count = exact.map_or(0, Vec::len);
    if exact_count == 1 {
        let row = exact
            .and_then(|rows| rows.first())
            .copied()
            .ok_or_else(|| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
        let entity = &index.entities[row];
        return Ok((
            requested.to_owned(),
            text(entity, "label").unwrap_or(requested).to_owned(),
        ));
    }
    if exact_count > 1 {
        return Err(format!("GRAPH_PROJECT_ID_DUPLICATE: {requested}"));
    }
    let named = index.projects_by_label.get(requested);
    let named_count = named.map_or(0, Vec::len);
    if named_count > 1 {
        return Err(format!("GRAPH_PROJECT_NAME_AMBIGUOUS: {requested}"));
    }
    if let Some(row) = named.and_then(|rows| rows.first()) {
        let entity = &index.entities[*row];
        if let Some(id) = text(entity, "projectId").filter(|id| !id.is_empty()) {
            return Ok((
                id.to_owned(),
                text(entity, "label").unwrap_or_default().to_owned(),
            ));
        }
    }
    if index.entities_by_project.contains_key(requested) {
        return Ok((requested.to_owned(), requested.to_owned()));
    }
    Err(format!("GRAPH_PROJECT_NOT_FOUND: {requested}"))
}

#[cfg(test)]
fn intersects_ids(values: Option<&Value>, ids: &HashSet<String>) -> bool {
    values
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|id| ids.contains(id))
}

fn has_project_word(message: &str) -> bool {
    let bytes = message.as_bytes();
    let needle = b"project";
    bytes
        .windows(needle.len())
        .enumerate()
        .any(|(start, part)| {
            if !part.eq_ignore_ascii_case(needle) {
                return false;
            }
            let word = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
            let before = start
                .checked_sub(1)
                .and_then(|index| bytes.get(index))
                .copied();
            let after = bytes.get(start + needle.len()).copied();
            !before.is_some_and(word) && !after.is_some_and(word)
        })
}

#[cfg(test)]
fn diagnostic_selected(
    diagnostic: &Value,
    entity_ids: &HashSet<String>,
    relation_ids: &HashSet<String>,
    project_id: &str,
) -> bool {
    if intersects_ids(diagnostic.get("entityIds"), entity_ids)
        || intersects_ids(diagnostic.get("relationIds"), relation_ids)
    {
        return true;
    }
    let has_scoped_ids = diagnostic
        .get("entityIds")
        .and_then(Value::as_array)
        .is_some_and(|values| !values.is_empty())
        || diagnostic
            .get("relationIds")
            .and_then(Value::as_array)
            .is_some_and(|values| !values.is_empty());
    if has_scoped_ids {
        return false;
    }
    let message = text(diagnostic, "message").unwrap_or_default();
    !has_project_word(message) || message.contains(project_id)
}

fn ratio(numerator: usize, denominator: usize) -> f64 {
    if denominator == 0 {
        1.0
    } else {
        numerator as f64 / denominator as f64
    }
}

fn binding_dimension(eligible: &HashSet<String>, bound: &HashSet<String>) -> Value {
    let eligible_count = eligible.len();
    let bound_count = eligible.iter().filter(|id| bound.contains(*id)).count();
    json!({
        "eligibleCount":eligible_count,
        "boundCount":bound_count,
        "unknownCount":eligible_count.saturating_sub(bound_count),
        "coverageRatio":if eligible_count == 0 { Value::Null } else { json!(bound_count as f64 / eligible_count as f64) }
    })
}

fn binding_coverage(entities: &[&Value], relations: &[&Value]) -> Value {
    let mut project_ids = HashSet::new();
    let mut endpoint_ids = HashSet::new();
    let mut api_ids = HashSet::new();
    let mut entity_kind = HashMap::with_capacity(entities.len());
    for entity in entities {
        let (Some(id), Some(kind)) = (text(entity, "id"), text(entity, "kind")) else {
            continue;
        };
        entity_kind.insert(id.to_owned(), kind.to_owned());
        match kind {
            "project" => {
                project_ids.insert(id.to_owned());
            }
            "endpoint" => {
                endpoint_ids.insert(id.to_owned());
            }
            "api"
                if entity
                    .get("projectId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty())
                    && entity
                        .get("attributes")
                        .and_then(|attrs| attrs.get("runtimeRegistrationRequired"))
                        == Some(&Value::Bool(true)) =>
            {
                api_ids.insert(id.to_owned());
            }
            _ => {}
        }
    }
    let mut implemented_endpoints = HashSet::new();
    let mut registered_apis = HashSet::new();
    let mut tested_projects = HashSet::new();
    let mut deployed_projects = HashSet::new();
    let mut owned_projects = HashSet::new();
    for relation in relations {
        let (Some(kind), Some(from), Some(to)) = (
            text(relation, "kind"),
            text(relation, "from"),
            text(relation, "to"),
        ) else {
            continue;
        };
        if kind == "implements"
            || (kind == "defines"
                && entity_kind.get(from).is_some_and(|value| value == "file")
                && entity_kind.get(to).is_some_and(|value| value == "endpoint"))
        {
            if endpoint_ids.contains(from) {
                implemented_endpoints.insert(from.to_owned());
            } else if endpoint_ids.contains(to) {
                implemented_endpoints.insert(to.to_owned());
            }
        }
        if kind == "implements"
            && (entity_kind
                .get(from)
                .is_some_and(|value| value == "runtime-unit")
                || entity_kind
                    .get(to)
                    .is_some_and(|value| value == "runtime-unit"))
        {
            if api_ids.contains(from) {
                registered_apis.insert(from.to_owned());
            } else if api_ids.contains(to) {
                registered_apis.insert(to.to_owned());
            }
        }
        let target = match kind {
            "tests" => Some(&mut tested_projects),
            "deploys" => Some(&mut deployed_projects),
            "owns" => Some(&mut owned_projects),
            _ => None,
        };
        if let Some(target) = target {
            if project_ids.contains(from) {
                target.insert(from.to_owned());
            }
            if project_ids.contains(to) {
                target.insert(to.to_owned());
            }
        }
    }
    json!({
        "apiImplementation":binding_dimension(&endpoint_ids, &implemented_endpoints),
        "apiRuntimeRegistration":binding_dimension(&api_ids, &registered_apis),
        "projectTests":binding_dimension(&project_ids, &tested_projects),
        "projectDeployment":binding_dimension(&project_ids, &deployed_projects),
        "projectOwnership":binding_dimension(&project_ids, &owned_projects)
    })
}

fn explicit_unknown_count(diagnostics: &[&Value]) -> usize {
    diagnostics.iter().fold(0usize, |count, diagnostic| {
        let code = text(diagnostic, "code").unwrap_or_default();
        if !(code.contains("unknown")
            || code.contains("unresolved")
            || code.contains("limit_reached")
            || code.ends_with(".empty_result"))
        {
            return count;
        }
        let entity_count = diagnostic
            .get("entityIds")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let relation_count = diagnostic
            .get("relationIds")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        count.saturating_add(entity_count.max(relation_count).max(1))
    })
}

fn provider_completeness(providers: &[Value]) -> Value {
    let (mut complete, mut bounded, mut not_applicable, mut failed) =
        (0usize, 0usize, 0usize, 0usize);
    for provider in providers {
        let status = text(provider, "status").unwrap_or_default();
        let coverage = provider.get("inputCoverage").and_then(Value::as_array);
        if status == "failed" {
            failed += 1;
        } else if status == "skipped"
            || coverage.is_some_and(|items| {
                items
                    .iter()
                    .all(|item| text(item, "status") == Some("not-applicable"))
            })
        {
            not_applicable += 1;
        } else if status == "partial"
            || coverage.is_some_and(|items| {
                items
                    .iter()
                    .any(|item| text(item, "status") == Some("bounded"))
            })
        {
            bounded += 1;
        } else {
            complete += 1;
        }
    }
    json!({"complete":complete,"bounded":bounded,"notApplicable":not_applicable,"failed":failed})
}

struct ProjectGraphView<'a, T: Serialize = &'a Value> {
    metadata: &'a Map<String, Value>,
    entities: Vec<T>,
    relations: Vec<T>,
    proofs: Vec<T>,
    diagnostics: Vec<T>,
    providers: Vec<Value>,
    quality: Value,
    integrity: Option<Value>,
}

impl<T: Serialize> Serialize for ProjectGraphView<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        for (key, value) in self.metadata {
            if !matches!(
                key.as_str(),
                "integrity"
                    | "entities"
                    | "relations"
                    | "proofs"
                    | "providers"
                    | "diagnostics"
                    | "quality"
            ) {
                map.serialize_entry(key, value)?;
            }
        }
        map.serialize_entry("entities", &self.entities)?;
        map.serialize_entry("relations", &self.relations)?;
        map.serialize_entry("proofs", &self.proofs)?;
        map.serialize_entry("providers", &self.providers)?;
        map.serialize_entry("diagnostics", &self.diagnostics)?;
        map.serialize_entry("quality", &self.quality)?;
        if let Some(integrity) = &self.integrity {
            map.serialize_entry("integrity", integrity)?;
        }
        map.end()
    }
}

#[cfg(test)]
fn project_graph_view<'a>(
    index: &WorkspaceProjectGraphIndex<'a>,
    requested: &str,
) -> Result<(ProjectGraphView<'a>, String), String> {
    let graph = index.graph;
    let entities = index.entities;
    let relations = index.relations;
    let proofs = index.proofs;
    let (stable_project_id, project_name) = resolve_project(index, requested)?;
    let owned_entity_ids: HashSet<String> = index
        .entities_by_project
        .get(stable_project_id.as_str())
        .into_iter()
        .flatten()
        .filter_map(|row| text(&entities[*row], "id").map(str::to_owned))
        .collect();
    let mut selected_relation_rows = HashSet::new();
    for entity_id in &owned_entity_ids {
        if let Some(rows) = index.relations_by_endpoint.get(entity_id.as_str()) {
            selected_relation_rows.extend(rows.iter().copied());
        }
    }
    let mut selected_relation_rows: Vec<usize> = selected_relation_rows.into_iter().collect();
    selected_relation_rows.sort_unstable();
    let selected_relations: Vec<&Value> = selected_relation_rows
        .iter()
        .map(|row| &relations[*row])
        .collect();
    let mut selected_entity_ids = owned_entity_ids;
    let mut relation_ids = HashSet::with_capacity(selected_relations.len());
    for relation in &selected_relations {
        if let Some(id) = text(relation, "from") {
            selected_entity_ids.insert(id.to_owned());
        }
        if let Some(id) = text(relation, "to") {
            selected_entity_ids.insert(id.to_owned());
        }
        if let Some(id) = text(relation, "id") {
            relation_ids.insert(id.to_owned());
        }
    }
    let mut selected_entity_rows = HashSet::new();
    for entity_id in &selected_entity_ids {
        if let Some(rows) = index.entities_by_id.get(entity_id.as_str()) {
            selected_entity_rows.extend(rows.iter().copied());
        }
    }
    let mut selected_entity_rows: Vec<usize> = selected_entity_rows.into_iter().collect();
    selected_entity_rows.sort_unstable();
    let selected_entities: Vec<&Value> = selected_entity_rows
        .iter()
        .map(|row| &entities[*row])
        .collect();
    let selected_proof_ids: HashSet<String> = selected_entities
        .iter()
        .chain(selected_relations.iter())
        .flat_map(|item| {
            item.get("proofIds")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let mut selected_proof_rows = HashSet::new();
    for proof_id in &selected_proof_ids {
        if let Some(rows) = index.proofs_by_id.get(proof_id.as_str()) {
            selected_proof_rows.extend(rows.iter().copied());
        }
    }
    let mut selected_proof_rows: Vec<usize> = selected_proof_rows.into_iter().collect();
    selected_proof_rows.sort_unstable();
    let selected_proofs: Vec<&Value> = selected_proof_rows
        .iter()
        .map(|row| &proofs[*row])
        .collect();
    let mut selected_diagnostic_rows: HashSet<usize> =
        index.unscoped_diagnostics.iter().copied().collect();
    for entity_id in &selected_entity_ids {
        if let Some(rows) = index.diagnostics_by_entity_id.get(entity_id.as_str()) {
            selected_diagnostic_rows.extend(rows.iter().copied());
        }
    }
    for relation_id in &relation_ids {
        if let Some(rows) = index.diagnostics_by_relation_id.get(relation_id.as_str()) {
            selected_diagnostic_rows.extend(rows.iter().copied());
        }
    }
    let mut selected_diagnostic_rows: Vec<usize> = selected_diagnostic_rows.into_iter().collect();
    selected_diagnostic_rows.sort_unstable();
    let diagnostics: Vec<&Value> = selected_diagnostic_rows
        .into_iter()
        .map(|row| &index.diagnostics[row])
        .filter(|diagnostic| {
            diagnostic_selected(
                diagnostic,
                &selected_entity_ids,
                &relation_ids,
                &stable_project_id,
            )
        })
        .collect();

    finish_project_graph_view(
        graph,
        rows(graph, "providers").map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?,
        stable_project_id,
        project_name,
        selected_entities,
        selected_relations,
        selected_proofs,
        diagnostics,
        true,
    )
}

fn finish_project_graph_view<'a>(
    graph: &'a Value,
    providers_input: &'a [Value],
    stable_project_id: String,
    project_name: String,
    selected_entities: Vec<&'a Value>,
    selected_relations: Vec<&'a Value>,
    selected_proofs: Vec<&'a Value>,
    diagnostics: Vec<&'a Value>,
    seal: bool,
) -> Result<(ProjectGraphView<'a>, String), String> {
    let selected_proof_providers: HashMap<String, String> = selected_proofs
        .iter()
        .filter_map(|proof| {
            Some((
                text(proof, "id")?.to_owned(),
                text(proof, "provider")?.to_owned(),
            ))
        })
        .collect();
    let mut entities_by_provider: HashMap<String, usize> = HashMap::new();
    for entity in &selected_entities {
        let providers: HashSet<&str> = entity
            .get("proofIds")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter_map(|id| selected_proof_providers.get(id).map(String::as_str))
            .collect();
        for provider in providers {
            *entities_by_provider.entry(provider.to_owned()).or_default() += 1;
        }
    }
    let mut relations_by_provider: HashMap<String, usize> = HashMap::new();
    for relation in &selected_relations {
        let providers: HashSet<&str> = relation
            .get("proofIds")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter_map(|id| selected_proof_providers.get(id).map(String::as_str))
            .collect();
        for provider in providers {
            *relations_by_provider
                .entry(provider.to_owned())
                .or_default() += 1;
        }
    }
    let mut proof_count_by_provider: HashMap<&str, usize> = HashMap::new();
    for proof in &selected_proofs {
        if let Some(provider) = text(proof, "provider") {
            *proof_count_by_provider.entry(provider).or_default() += 1;
        }
    }
    let providers: Vec<Value> = providers_input
        .iter()
        .map(|provider| {
            let id = text(provider, "id").unwrap_or_default();
            let provider_proof_count = proof_count_by_provider.get(id).copied().unwrap_or(0);
            let mut scoped = provider.clone();
            if let Some(object) = scoped.as_object_mut() {
                object.insert(
                    "discoveredEntities".to_owned(),
                    json!(entities_by_provider.get(id).copied().unwrap_or(0)),
                );
                object.insert(
                    "discoveredRelations".to_owned(),
                    json!(relations_by_provider.get(id).copied().unwrap_or(0)),
                );
                object.insert("proofCount".to_owned(), json!(provider_proof_count));
                if let Some(coverage) = provider.get("inputCoverage").and_then(Value::as_array) {
                    let scoped_coverage: Vec<Value> = coverage
                        .iter()
                        .filter(|item| {
                            text(item, "scope") == Some("workspace")
                                || (text(item, "scope") == Some("project")
                                    && text(item, "scopeId") == Some(stable_project_id.as_str()))
                        })
                        .cloned()
                        .collect();
                    object.insert("inputCoverage".to_owned(), json!(scoped_coverage));
                }
            }
            scoped
        })
        .collect();

    let input_scopes = graph
        .get("source")
        .and_then(|source| source.get("inputs"))
        .and_then(|inputs| inputs.get("scopes"))
        .and_then(Value::as_array);
    let selected_scopes: Vec<Value> = input_scopes
        .into_iter()
        .flatten()
        .filter(|scope| {
            text(scope, "kind") == Some("workspace")
                || (text(scope, "kind") == Some("project")
                    && text(scope, "id") == Some(stable_project_id.as_str()))
        })
        .cloned()
        .collect();
    let complete_scopes = selected_scopes
        .iter()
        .filter(|scope| scope.get("truncated") != Some(&Value::Bool(true)))
        .count();
    let provider_summary = provider_completeness(&providers);
    let binding = binding_coverage(&selected_entities, &selected_relations);
    let binding_unknowns = binding
        .as_object()
        .into_iter()
        .flat_map(Map::values)
        .filter_map(|value| value.get("unknownCount").and_then(Value::as_u64))
        .sum::<u64>() as usize;
    let explicit_unknowns = explicit_unknown_count(&diagnostics);
    let quality_input = graph
        .get("quality")
        .and_then(Value::as_object)
        .ok_or_else(|| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
    let conflicts_from_diagnostics = diagnostics
        .iter()
        .filter(|diagnostic| {
            text(diagnostic, "code")
                .unwrap_or_default()
                .to_ascii_lowercase()
                .contains("conflict")
        })
        .count();
    let old_conflicts = quality_input
        .get("conflictCount")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let old_unknowns = quality_input
        .get("unknownCount")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let provider_failures = providers
        .iter()
        .filter(|provider| text(provider, "status") == Some("failed"))
        .count();
    let completeness = quality_input.get("completeness").map(|old| {
        let inventory = selected_scopes
            .iter()
            .fold((0u64, 0u64, 0u64, true), |mut sums, scope| {
                let file_count = scope.get("fileCount").and_then(Value::as_u64).unwrap_or(0);
                let eligible = scope
                    .get("eligibleFileCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(file_count);
                sums.0 = sums.0.saturating_add(file_count);
                sums.1 = sums.1.saturating_add(eligible);
                sums.2 = sums.2.saturating_add(1);
                sums.3 &= scope.get("eligibleFileCountExact") != Some(&Value::Bool(false));
                sums
            });
        let bounded_scopes = selected_scopes.len().saturating_sub(complete_scopes);
        let is_bounded = text(old, "status") == Some("bounded")
            || bounded_scopes > 0
            || provider_summary
                .get("bounded")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            || provider_summary
                .get("failed")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0;
        json!({
            "status":if is_bounded {"bounded"} else {"complete"},
            "inventory":{
                "scopeCount":inventory.2,
                "completeScopes":complete_scopes,
                "boundedScopes":bounded_scopes,
                "eligibleFiles":inventory.1,
                "indexedFiles":inventory.0,
                "eligibleFileCountExact":inventory.3
            },
            "providers":provider_summary
        })
    });
    let mut quality = json!({
        "entityCount":selected_entities.len(),
        "relationCount":selected_relations.len(),
        "proofCount":selected_proofs.len(),
        "entityProofCoverageRatio":ratio(selected_entities.iter().filter(|entity| entity.get("proofIds").and_then(Value::as_array).is_some_and(|ids| !ids.is_empty())).count(), selected_entities.len()),
        "relationProofCoverageRatio":ratio(selected_relations.iter().filter(|relation| relation.get("proofIds").and_then(Value::as_array).is_some_and(|ids| !ids.is_empty())).count(), selected_relations.len()),
        "providerSuccessRatio":ratio(providers.len().saturating_sub(provider_failures), providers.len()),
        "conflictCount":old_conflicts.max(conflicts_from_diagnostics),
        "unknownCount":old_unknowns.max(explicit_unknowns.saturating_add(binding_unknowns)),
        "bindingCoverage":binding,
        "portable":true,
        "secretValuesEmitted":false
    });
    if let (Some(object), Some(completeness)) = (quality.as_object_mut(), completeness) {
        object.insert("completeness".to_owned(), completeness);
    }

    let graph_object = graph
        .as_object()
        .ok_or_else(|| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
    let mut projection = ProjectGraphView {
        metadata: graph_object,
        entities: selected_entities,
        relations: selected_relations,
        proofs: selected_proofs,
        providers,
        diagnostics,
        quality,
        integrity: None,
    };
    if seal {
        seal_project_view(&mut projection)?;
    }
    Ok((projection, project_name))
}

fn seal_project_view<T: Serialize>(projection: &mut ProjectGraphView<'_, T>) -> Result<(), String> {
    let bytes =
        serde_json::to_vec(projection).map_err(|_| "GRAPH_PROJECT_GRAPH_HASH_FAILED".to_owned())?;
    let digest = crate::workspace_snapshot_hash::hash_workspace_snapshot(&bytes)
        .map_err(|_| "GRAPH_PROJECT_GRAPH_HASH_FAILED".to_owned())?;
    projection.integrity = Some(json!({"algorithm":"sha256","graphDigest":digest}));
    Ok(())
}

fn raw_record_family<'a>(
    family: &'a RecordFamily,
    selected: &[usize],
) -> Result<Vec<&'a RawValue>, ()> {
    let mut values = Vec::with_capacity(selected.len());
    let mut chunk_at = 0usize;
    for row in selected {
        if *row >= family.row_count {
            return Err(());
        }
        while family
            .chunks
            .get(chunk_at)
            .is_some_and(|chunk| *row >= chunk.first_row + chunk.spans.len())
        {
            chunk_at += 1;
        }
        let chunk = family.chunks.get(chunk_at).ok_or(())?;
        let offset = row.checked_sub(chunk.first_row).ok_or(())?;
        let (start, end) = chunk.spans.get(offset).ok_or(())?;
        values.push(
            serde_json::from_slice::<&RawValue>(
                chunk.bytes.get(*start as usize..*end as usize).ok_or(())?,
            )
            .map_err(|_| ())?,
        );
    }
    Ok(values)
}

/// Projection bodies remain borrowed JSON slices. Only the small fields used
/// by quality calculations are materialized; evidence/detail trees never are.
fn resident_project_view<'a>(
    session: &'a WorkspaceGraphSession,
    selected: &ProjectRowSelection,
    stable_id: String,
    project_name: String,
) -> Result<ProjectGraphView<'a, &'a RawValue>, String> {
    let invalid = || "GRAPH_PROJECT_GRAPH_INVALID".to_owned();
    let index = &session.index;
    let text = |id: Option<StringId>| id.and_then(|id| index.strings.get(id).ok());
    let proof_ids = |ids: &[StringId], nonempty: bool| {
        let mut ids: Vec<Value> = ids
            .iter()
            .filter_map(|id| index.strings.get(*id).ok())
            .map(|id| json!(id))
            .collect();
        if ids.is_empty() && nonempty {
            ids.push(Value::Null);
        }
        ids
    };
    let entities: Vec<Value> = selected.entities.iter().map(|row| {
        let entity = index.entities.get(*row).ok_or_else(invalid)?;
        Ok(json!({"id":text(entity.id),"kind":text(entity.kind),"projectId":text(entity.project_id),"proofIds":proof_ids(&entity.proof_ids, entity.proof_ids_nonempty),"attributes":{"runtimeRegistrationRequired":entity.runtime_registration_required}}))
    }).collect::<Result<_, String>>()?;
    let relations: Vec<Value> = selected.relations.iter().map(|row| {
        let relation = index.relations.get(*row).ok_or_else(invalid)?;
        Ok(json!({"id":text(relation.id),"kind":text(relation.kind),"from":text(relation.from),"to":text(relation.to),"proofIds":proof_ids(&relation.proof_ids, relation.proof_ids_nonempty)}))
    }).collect::<Result<_, String>>()?;
    let proofs: Vec<Value> = selected
        .proofs
        .iter()
        .map(|row| {
            let proof = index.proofs.get(*row).ok_or_else(invalid)?;
            Ok(json!({"id":text(proof.id),"provider":text(proof.provider)}))
        })
        .collect::<Result<_, String>>()?;
    let diagnostics = materialize_record_family(&session.raw_records[4], &selected.diagnostics)
        .map_err(|_| invalid())?;
    let providers = materialize_record_family(&session.raw_records[3], &selected.providers)
        .map_err(|_| invalid())?;
    let (summary, _) = finish_project_graph_view(
        &session.graph,
        &providers,
        stable_id,
        project_name,
        entities.iter().collect(),
        relations.iter().collect(),
        proofs.iter().collect(),
        diagnostics.iter().collect(),
        false,
    )?;
    let mut view = ProjectGraphView {
        metadata: session.graph.as_object().ok_or_else(invalid)?,
        entities: raw_record_family(&session.raw_records[0], &selected.entities)
            .map_err(|_| invalid())?,
        relations: raw_record_family(&session.raw_records[1], &selected.relations)
            .map_err(|_| invalid())?,
        proofs: raw_record_family(&session.raw_records[2], &selected.proofs)
            .map_err(|_| invalid())?,
        diagnostics: raw_record_family(&session.raw_records[4], &selected.diagnostics)
            .map_err(|_| invalid())?,
        providers: summary.providers,
        quality: summary.quality,
        integrity: None,
    };
    seal_project_view(&mut view)?;
    Ok(view)
}

#[cfg(test)]
fn project_graph(
    index: &WorkspaceProjectGraphIndex<'_>,
    requested: &str,
) -> Result<(Value, String), String> {
    let (projection, name) = project_graph_view(index, requested)?;
    let value =
        serde_json::to_value(&projection).map_err(|_| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
    Ok((value, name))
}

#[cfg(test)]
fn reference_for_project(
    index: &WorkspaceProjectGraphIndex<'_>,
    request: &Value,
    descriptor: &Value,
) -> Result<Value, String> {
    let project_id = text(descriptor, "projectId")
        .ok_or_else(|| "GRAPH_PROJECT_REFERENCE_INPUT_INVALID".to_owned())?;
    let graph = index.graph;
    let (projection, resolved_name) = project_graph_view(index, project_id)?;
    let stable_id = resolve_project(index, project_id)?.0;
    reference_for_projection(
        graph,
        &projection,
        &resolved_name,
        &stable_id,
        request,
        descriptor,
    )
}

fn reference_for_projection<T: Serialize>(
    graph: &Value,
    projection: &ProjectGraphView<'_, T>,
    resolved_name: &str,
    stable_id: &str,
    request: &Value,
    descriptor: &Value,
) -> Result<Value, String> {
    let display_name = descriptor
        .get("displayName")
        .and_then(Value::as_str)
        .unwrap_or(resolved_name);
    let schema_version = text(request, "schemaVersion")
        .ok_or_else(|| "GRAPH_PROJECT_REFERENCE_INPUT_INVALID".to_owned())?;
    let source_hash = graph
        .get("source")
        .and_then(|source| text(source, "hash"))
        .ok_or_else(|| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?;
    let payload = json!({
        "schemaVersion":schema_version,
        "generatedAt":text(graph, "generatedAt").ok_or_else(|| "GRAPH_PROJECT_GRAPH_INVALID".to_owned())?,
        "project":{"name":display_name},
        "canonical":{
            "graph":"workspace:.workspai/reports/workspace-knowledge-graph.json",
            "boundedQuery":format!("workspai workspace graph search <task-query> --scope project:{stable_id} --limit 12 --json"),
            "sourceHash":source_hash,
            "projectionHash":crate::workspace_snapshot_hash::hash_canonical_json(
                &serde_json::to_vec(&projection).map_err(|_| "GRAPH_PROJECT_GRAPH_HASH_FAILED".to_owned())?
            ).map_err(|_| "GRAPH_PROJECT_GRAPH_HASH_FAILED".to_owned())?
        },
        "summary":{
            "entityCount":projection.entities.len(),
            "relationCount":projection.relations.len(),
            "proofCount":projection.proofs.len()
        }
    });
    let payload_hash =
        canonical_hash(&payload).map_err(|_| "GRAPH_PROJECT_REFERENCE_HASH_FAILED".to_owned())?;
    let mut reference = payload
        .as_object()
        .cloned()
        .ok_or_else(|| "GRAPH_PROJECT_REFERENCE_INPUT_INVALID".to_owned())?;
    reference.insert(
        "integrity".to_owned(),
        json!({
            "algorithm":"sha256",
            "payloadHash":payload_hash,
            "portable":true,
            "absolutePathsEmitted":false
        }),
    );
    Ok(Value::Object(reference))
}

#[cfg(test)]
pub(crate) fn project(request: &Value) -> Result<Vec<u8>, ()> {
    let graph = request.get("graph").ok_or(())?;
    let project_id = text(request, "projectId").ok_or(())?;
    let result = match WorkspaceProjectGraphIndex::new(graph) {
        Ok(index) => match project_graph(&index, project_id) {
            Ok((projection, _)) => projection,
            Err(error) => error_value(error),
        },
        Err(error) => error_value(error),
    };
    let bytes = serde_json::to_vec(&result).map_err(|_| ())?;
    if bytes.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

#[cfg(test)]
pub(crate) fn references(request: &Value) -> Result<Vec<u8>, ()> {
    let graph = request.get("graph").ok_or(())?;
    let descriptors = rows(request, "projects")?;
    if descriptors.len() > MAX_PROJECTS {
        return Err(());
    }
    let index = WorkspaceProjectGraphIndex::new(graph).map_err(|_| ())?;
    let mut output = Vec::with_capacity(descriptors.len());
    for descriptor in descriptors {
        match reference_for_project(&index, request, descriptor) {
            Ok(reference) => output.push(reference),
            Err(error) => {
                return serde_json::to_vec(&error_value(error)).map_err(|_| ());
            }
        }
    }
    let bytes = serde_json::to_vec(&json!({"references":output})).map_err(|_| ())?;
    if bytes.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static SESSION_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn session_transfer_budget_matches_persisted_snapshot_boundary() {
        assert_eq!(MAX_GRAPH_SESSION_BYTES, 512 * 1024 * 1024);
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let request = json!({"purpose":"merge","metadata":{},"expectedRows":{"entities":1,"relations":0,"proofs":0,"providers":0,"diagnostics":0}});
        let response: Value =
            serde_json::from_slice(&open_graph_session(&request, 224 * 1024 * 1024).unwrap())
                .unwrap();
        let handle = response["handle"].as_u64().unwrap() as u32;
        let append = json!({"operation":"workspace-project-graph-append","handle":handle,"field":"entities","rows":[{"id":"e"}]});
        assert!(append_graph_session_json(&serde_json::to_vec(&append).unwrap()).is_ok());
        release_graph_session(&json!({"handle":handle})).unwrap();
        assert!(open_graph_session(&request, MAX_GRAPH_SESSION_BYTES + 1).is_err());
    }

    #[test]
    fn resident_projection_crosses_old_response_limit_with_bounded_append_chunks() {
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let opened: Value = serde_json::from_slice(&open_graph_session(&json!({
            "metadata":{"generatedAt":"2026-10-24T00:00:00.000Z","quality":{"portable":true}},
            "expectedRows":{"entities":1,"relations":0,"proofs":5,"providers":0,"diagnostics":0}
        }), 128).unwrap()).unwrap();
        let handle = opened["handle"].as_u64().unwrap() as u32;
        let append = |field: &str, rows: Value| {
            append_graph_session_json(&serde_json::to_vec(&json!({"operation":"workspace-project-graph-append","handle":handle,"field":field,"rows":rows})).unwrap()).unwrap();
        };
        append(
            "entities",
            json!([{"id":"project","kind":"project","projectId":"api","label":"api","proofIds":["p0","p1","p2","p3","p4"]}]),
        );
        for index in 0..5 {
            append(
                "proofs",
                json!([{"id":format!("p{index}"),"provider":"files","detail":"x".repeat(13 * 1024 * 1024)}]),
            );
        }
        let result = project_graph_session(&json!({"handle":handle,"projectId":"api"})).unwrap();
        assert!(result.len() > 64 * 1024 * 1024);
        assert!(result.len() < MAX_PROJECT_GRAPH_RESPONSE_BYTES);
        release_graph_session(&json!({"handle":handle})).unwrap();
    }

    #[test]
    fn rejected_append_cannot_reuse_partially_updated_indexes() {
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let opened: Value = serde_json::from_slice(&open_graph_session(&json!({"metadata":{},"expectedRows":{"entities":2,"relations":0,"proofs":0,"providers":0,"diagnostics":0}}), 128).unwrap()).unwrap();
        let handle = opened["handle"].as_u64().unwrap() as u32;
        let request = json!({"operation":"workspace-project-graph-append","handle":handle,"field":"entities","rows":[{"id":"p","kind":"project","projectId":"api"},[]]});
        assert!(append_graph_session_json(&serde_json::to_vec(&request).unwrap()).is_err());
        assert!(append_graph_session_json(&serde_json::to_vec(&json!({"operation":"workspace-project-graph-append","handle":handle,"field":"entities","rows":[{"id":"a"},{"id":"b"}]})).unwrap()).is_err());
        assert!(project_graph_session(&json!({"handle":handle,"projectId":"api"})).is_err());
        release_graph_session(&json!({"handle":handle})).unwrap();
    }

    #[test]
    fn streamed_merge_exceeds_one_shot_limit_without_projection_indexes_or_body_output() {
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let opened: Value = serde_json::from_slice(&open_graph_session(&json!({
            "purpose":"merge","metadata":{},"expectedRows":{"entities":25,"relations":0,"proofs":0,"providers":0,"diagnostics":0}
        }), 128).unwrap()).unwrap();
        let handle = opened["handle"].as_u64().unwrap() as u32;
        for index in 0..25 {
            let request = json!({"operation":"workspace-project-graph-append","handle":handle,"field":"entities","rows":[{"id":format!("e-{index}"),"attributes":{"detail":"x".repeat(1024*1024)}}]});
            append_graph_session_json(&serde_json::to_vec(&request).unwrap()).unwrap();
        }
        {
            let sessions = graph_session_lock();
            let session = &sessions[&handle];
            assert!(session.input_bytes > crate::compose::MAX_COMPACT_INPUT_BYTES as u64);
            assert!(session.index.entities.is_empty());
            assert!(session.index.strings.values.is_empty());
            assert!(session
                .raw_records
                .iter()
                .all(|family| family.chunks.is_empty()));
        }
        {
            let mut sessions = graph_session_lock();
            let session = sessions.get_mut(&handle).unwrap();
            // Crossing the old retained-body cap must not reject a stream
            // whose actual retained state contains only bounded metadata.
            session.input_bytes = MAX_GRAPH_SESSION_BYTES as u64;
        }
        append_graph_session_json(&serde_json::to_vec(&json!({"operation":"workspace-project-graph-append","handle":handle,"field":"entities","rows":[]})).unwrap()).unwrap();
        assert!(project_graph_session(&json!({"handle":handle,"projectId":"x"})).is_err());
        let merged = merge_graph_session(&json!({"handle":handle})).unwrap();
        assert!(merged.len() < 1024);
        let result: Value = serde_json::from_slice(&merged).unwrap();
        assert_eq!(result["counts"]["entities"]["count"], 25);
        assert_eq!(result["execution"]["materializedInputRows"], 0);
        assert_eq!(result["execution"]["retainedInputBytes"], 0);
        assert!(result["execution"]["metadataBytes"].as_u64().unwrap() < 16 * 1024);
        assert!(merge_graph_session(&json!({"handle":handle})).is_err());
        release_graph_session(&json!({"handle":handle})).unwrap();
        assert!(merge_graph_session(&json!({"handle":handle})).is_err());
    }

    fn open_test_graph(graph: &Value) -> u32 {
        let mut metadata = graph.as_object().unwrap().clone();
        let mut expected = Map::new();
        for field in GRAPH_RECORD_FIELDS {
            expected.insert(
                field.to_owned(),
                json!(metadata.remove(field).unwrap().as_array().unwrap().len()),
            );
        }
        let opened: Value = serde_json::from_slice(
            &open_graph_session(&json!({"metadata":metadata,"expectedRows":expected}), 128)
                .unwrap(),
        )
        .unwrap();
        let handle = opened["handle"].as_u64().unwrap() as u32;
        for field in GRAPH_RECORD_FIELDS {
            let request = json!({"operation":"workspace-project-graph-append","handle":handle,"field":field,"rows":graph[field]});
            append_graph_session_json(&serde_json::to_vec(&request).unwrap()).unwrap();
        }
        handle
    }

    #[test]
    fn project_reference_batch_returns_integrity_bound_summary() {
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let graph = json!({
            "schemaVersion":"workspace-knowledge-graph.v1",
            "generatedAt":"2026-10-23T12:00:00.000Z",
            "source":{"kind":"workspace-model","artifact":"workspace-model.json","hashAlgorithm":"sha256","hash":"model-hash"},
            "workspace":{"name":"demo"},
            "projectTopology":{"nodes":[],"edges":[]},
            "entities":[
                {"id":"p1","kind":"project","label":"api","projectId":"api","identity":{"key":"p1","scope":"project","aliases":[],"fingerprint":"a"},"attributes":{},"proofIds":["proof1"]},
                {"id":"f1","kind":"file","label":"src/index.ts","projectId":"api","identity":{"key":"f1","scope":"project","aliases":[],"fingerprint":"b"},"attributes":{},"proofIds":["proof1"]},
                {"id":"p2","kind":"project","label":"web","projectId":"web","identity":{"key":"p2","scope":"project","aliases":[],"fingerprint":"c"},"attributes":{},"proofIds":[]}
            ],
            "relations":[{"id":"r1","from":"p1","to":"f1","kind":"contains","derivation":"extracted","trust":"observed","confidence":"high","proofIds":["proof1"]}],
            "proofs":[{"id":"proof1","provider":"files","artifact":"src/index.ts","observedAt":"2026-10-23T12:00:00.000Z","derivation":"extracted","trust":"observed","confidence":"high","freshness":"fresh"}],
            "providers":[{"id":"files","version":"1","status":"passed","permission":"filesystem-read","discoveredEntities":2,"discoveredRelations":1,"proofCount":1,"diagnostics":[]}],
            "diagnostics":[],
            "quality":{"entityCount":3,"relationCount":1,"proofCount":1,"entityProofCoverageRatio":0.66,"relationProofCoverageRatio":1.0,"providerSuccessRatio":1.0,"conflictCount":0,"unknownCount":0,"portable":true,"secretValuesEmitted":false}
        });
        let result = references(&json!({
            "schemaVersion":"project-knowledge-graph-reference.v1",
            "graph":graph,
            "projects":[{"projectId":"api","displayName":"API"}]
        }))
        .unwrap();
        let result: Value = serde_json::from_slice(&result).unwrap();
        let reference = &result["references"][0];
        let index = WorkspaceProjectGraphIndex::new(&graph).unwrap();
        let (view, _) = project_graph_view(&index, "api").unwrap();
        assert!(std::ptr::eq(view.entities[0], &graph["entities"][0]));
        let (projection, _) = project_graph(&index, "api").unwrap();
        assert_eq!(
            reference["canonical"]["projectionHash"],
            canonical_hash(&projection).unwrap()
        );
        assert_eq!(reference["project"]["name"], "API");
        assert_eq!(reference["summary"]["entityCount"], 2);
        assert_eq!(reference["summary"]["relationCount"], 1);
        assert_eq!(reference["integrity"]["algorithm"], "sha256");
        assert_eq!(reference["integrity"]["absolutePathsEmitted"], false);
        let handle = open_test_graph(&graph);
        let descriptors = json!([{"projectId":"api","displayName":"API"},{"projectId":"web"}]);
        let direct = references(&json!({"schemaVersion":"project-knowledge-graph-reference.v1","graph":graph,"projects":descriptors})).unwrap();
        let resident = references_graph_session(&json!({"schemaVersion":"project-knowledge-graph-reference.v1","handle":handle,"projects":descriptors})).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&resident).unwrap(),
            serde_json::from_slice::<Value>(&direct).unwrap()
        );
        let projected: Value = serde_json::from_slice(
            &project_graph_session(&json!({"handle":handle,"projectId":"api"})).unwrap(),
        )
        .unwrap();
        assert_eq!(projected, projection);
        release_graph_session(&json!({"handle":handle})).unwrap();
        let payload = {
            let mut object = reference.as_object().unwrap().clone();
            object.remove("integrity");
            Value::Object(object)
        };
        assert_eq!(
            reference["integrity"]["payloadHash"],
            canonical_hash(&payload).unwrap()
        );
    }

    #[test]
    fn project_resolution_rejects_ambiguous_names_and_missing_ids() {
        let graph = json!({
            "entities":[
                {"id":"p1","kind":"project","label":"shared","projectId":"one"},
                {"id":"p2","kind":"project","label":"shared","projectId":"two"}
            ],
            "relations":[],"proofs":[],"diagnostics":[],"providers":[]
        });
        let index = WorkspaceProjectGraphIndex::new(&graph).unwrap();
        assert_eq!(
            resolve_project(&index, "shared").unwrap_err(),
            "GRAPH_PROJECT_NAME_AMBIGUOUS: shared"
        );
        assert_eq!(
            resolve_project(&index, "missing").unwrap_err(),
            "GRAPH_PROJECT_NOT_FOUND: missing"
        );
    }

    #[test]
    fn raw_resident_projection_preserves_binding_quality_and_provider_counts() {
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let graph = json!({
            "generatedAt":"2026-10-24T00:00:00.000Z","workspace":{"name":"test"},
            "source":{"hash":"source","inputs":{"scopes":[{"kind":"project","id":"api","fileCount":3}]}},
            "quality":{"conflictCount":0,"unknownCount":0,"completeness":{"status":"complete"}},
            "entities":[
                {"id":"p","kind":"project","projectId":"api","label":"API","proofIds":["proof"]},
                {"id":"a","kind":"api","projectId":"api","attributes":{"runtimeRegistrationRequired":true},"proofIds":["proof"]},
                {"id":"e","kind":"endpoint","projectId":"api","proofIds":["proof"]},
                {"id":"runtime","kind":"runtime-unit","projectId":"api","proofIds":["proof"]}
            ],
            "relations":[
                {"id":"r1","kind":"implements","from":"runtime","to":"a","proofIds":["proof"]},
                {"id":"r2","kind":"implements","from":"a","to":"e","proofIds":["proof"]}
            ],
            "proofs":[{"id":"proof","provider":"files","detail":"opaque evidence"}],
            "providers":[{"id":"files","status":"passed","inputCoverage":[{"scope":"project","scopeId":"api","status":"complete"}]}],
            "diagnostics":[{"code":"unresolved.unknown","entityIds":["a"],"message":"Unknown binding"}]
        });
        let index = WorkspaceProjectGraphIndex::new(&graph).unwrap();
        let expected = project_graph(&index, "api").unwrap().0;
        let handle = open_test_graph(&graph);
        let actual: Value = serde_json::from_slice(
            &project_graph_session(&json!({"handle":handle,"projectId":"api"})).unwrap(),
        )
        .unwrap();
        assert_eq!(actual, expected);
        assert_eq!(
            actual["quality"]["bindingCoverage"]["apiRuntimeRegistration"]["boundCount"],
            1
        );
        assert_eq!(actual["providers"][0]["proofCount"], 1);
        release_graph_session(&json!({"handle":handle})).unwrap();
    }

    #[test]
    fn streamed_merge_accepts_more_than_two_hundred_thousand_repeated_proofs() {
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let count = 200_001usize;
        let opened: Value = serde_json::from_slice(&open_graph_session(&json!({
            "purpose":"merge","metadata":{},"expectedRows":{"entities":0,"relations":0,"proofs":count,"providers":0,"diagnostics":0}
        }), 128).unwrap()).unwrap();
        let handle = opened["handle"].as_u64().unwrap();
        for size in [100_000, 100_000, 1] {
            let request = json!({"operation":"workspace-project-graph-append","handle":handle,"field":"proofs","rows":vec![json!({"id":"source-proof","artifact":"source.ts"});size]});
            append_graph_session_json(&serde_json::to_vec(&request).unwrap()).unwrap();
        }
        let merged: Value =
            serde_json::from_slice(&merge_graph_session(&json!({"handle":handle})).unwrap())
                .unwrap();
        assert_eq!(merged["selected"]["proofs"], json!([0]));
        assert_eq!(merged["counts"]["proofs"]["count"], 1);
        assert_eq!(merged["execution"]["materializedInputRows"], 0);
        release_graph_session(&json!({"handle":handle})).unwrap();
        assert!(open_graph_session(&json!({"purpose":"merge","metadata":{},"expectedRows":{"entities":0,"relations":0,"proofs":MAX_GRAPH_ROWS+1,"providers":0,"diagnostics":0}}), 128).is_err());
    }

    #[test]
    fn streamed_projection_keeps_provider_rows_and_releases_the_session() {
        let _guard = SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let metadata = json!({
            "schemaVersion":"workspace-knowledge-graph.v1",
            "generatedAt":"2026-10-23T12:00:00.000Z",
            "source":{"kind":"workspace-model","artifact":"workspace-model.json","hashAlgorithm":"sha256","hash":"model-hash"},
            "workspace":{"name":"demo"},
            "projectTopology":{"nodes":[],"edges":[]},
            "quality":{"portable":true}
        });
        let open = json!({
            "metadata":metadata,
            "expectedRows":{"entities":2,"relations":1,"proofs":1,"providers":1,"diagnostics":0}
        });
        let handle_bytes = open_graph_session(&open, 128).unwrap();
        let handle: Value = serde_json::from_slice(&handle_bytes).unwrap();
        let handle = handle["handle"].as_u64().unwrap() as u32;

        for (field, rows) in [
            (
                "entities",
                r#"[{"id":"p1","kind":"project","label":"api","projectId":"api","proofIds":["proof1"]},{"id":"f1","kind":"file","label":"src/index.ts","projectId":"api","proofIds":["proof1"]}]"#,
            ),
            (
                "relations",
                r#"[{"id":"r1","from":"p1","to":"f1","kind":"contains","proofIds":["proof1"]}]"#,
            ),
            (
                "proofs",
                r#"[{"id":"proof1","provider":"files","artifact":"src/index.ts"}]"#,
            ),
            (
                "providers",
                r#"[{"id":"files","version":"1","status":"passed","permission":"filesystem-read","discoveredEntities":2,"discoveredRelations":1,"proofCount":1,"diagnostics":[]}]"#,
            ),
            ("diagnostics", "[]"),
        ] {
            let request = format!(
                "{{\"operation\":\"workspace-project-graph-append\",\"handle\":{handle},\"field\":\"{field}\",\"rows\":{rows}}}"
            );
            let response = append_graph_session_json(request.as_bytes()).unwrap();
            let response: Value = serde_json::from_slice(&response).unwrap();
            assert_eq!(response["accepted"], true);
        }

        let projected = project_graph_session(&json!({"handle":handle,"projectId":"api"})).unwrap();
        let projected: Value = serde_json::from_slice(&projected).unwrap();
        assert_eq!(projected["providers"].as_array().unwrap().len(), 1);
        assert_eq!(projected["entities"].as_array().unwrap().len(), 2);
        assert_eq!(projected["proofs"].as_array().unwrap().len(), 1);
        assert!(project_graph_session(&json!({"handle":handle,"projectId":"api"})).is_err());
        assert_eq!(
            release_graph_session(&json!({"handle":handle})).unwrap(),
            b"{\"released\":true}"
        );
    }
}
