//! Graph engine acceleration kernel.
//!
//! Rust owns the admitted native pipeline's analysis, indexes, portable identity,
//! compact projection/admission, composition and resident transaction state.
//! TypeScript owns host I/O, request control, transport and the authoritative
//! journal. Materialized compatibility APIs retain explicit TS implementations.
//! Independent contract fixtures and product parity qualify migrated families;
//! native-only pipeline failures fail closed instead of silently dual-running.
//! This crate does not use Tree-sitter or unbounded Rayon fan-out.

#![forbid(unsafe_op_in_unsafe_fn)]

mod api_binding;
mod build_topology;
mod ci_workflow;
mod codeowners;
mod collate;
mod compact_admit;
mod compose;
#[cfg(test)]
#[cfg(test)]
mod compose_decoder_fixtures;
#[cfg(test)]
mod compose_decoder_negative;
#[cfg(not(target_arch = "wasm32"))]
mod compose_diagnostic;
mod compose_topology;
mod ecmascript_import_projection;
mod ecosystem_manifest;
mod extract;
mod fact_set;
mod generated_source;
mod governance_surfaces;
#[cfg(not(target_arch = "wasm32"))]
mod graph_compose;
mod graphql_contract;
mod host_identity;
mod identity_batch;
mod import_inventory;
mod infrastructure_as_code;
mod json_strict;
mod kubernetes_topology;
mod language_imports;
mod matrix_clause_scan;
mod matrix_ecmascript_clauses;
mod matrix_lex;
mod matrix_local_imports;
mod matrix_python_clauses;
mod module_resolution;
mod module_resolution_batch;
mod observed_edge_compact;
mod openapi_contract;
mod package_manifest;
#[cfg(not(target_arch = "wasm32"))]
mod packed_query;
mod portable_identity;
mod protobuf_contract;
mod python_scripts;
mod query_traversal;
mod repository_inventory;
mod repository_routes;
mod repository_routes_batch;
mod repository_routes_projection;
mod repository_surfaces;
#[cfg(not(target_arch = "wasm32"))]
mod session_build_membership;
#[cfg(not(target_arch = "wasm32"))]
mod session_partition_wal;
mod sha256;
mod source_entrypoints;
mod source_file_projection;
mod source_file_wire;
mod source_language;
mod source_pipeline_session;
mod source_pipeline_wire;
mod structural_call_bind;
mod structural_call_bind_batch;
mod structural_call_candidates;
mod structural_call_graph;
mod structural_source;
mod structural_source_batch;
mod structural_source_projection;
mod structural_source_session;
mod structural_source_ssa3;
mod structured_documents;
mod vscode_manifest;
mod workspace_algorithms;
mod workspace_project_graph;
mod workspace_proof_links;
mod workspace_query_index;
mod workspace_search;
mod workspace_snapshot_hash;
#[cfg(not(target_arch = "wasm32"))]
mod workspace_snapshot_stream;
#[cfg(not(target_arch = "wasm32"))]
pub use workspace_snapshot_stream::{
    serve_snapshot_json_stream, SnapshotStreamError, MAX_STREAM_SNAPSHOT_BYTES,
};
mod workspace_topology;
pub use workspace_snapshot_hash::{
    hash_canonical_json, hash_workspace_snapshot, MAX_SNAPSHOT_BYTES,
};
mod workspace_bundle;
mod workspace_composition;
mod workspace_generation;
mod workspace_merge;
pub use sha256::{hex32, Sha256};

#[cfg(not(target_arch = "wasm32"))]
pub use compose_diagnostic::{
    compose_diagnostic_enabled, diag_build_wall_begin, diag_build_wall_end, diag_emit_stderr_line,
    diag_record_bucket_ms, diag_session_reset, diag_time, RustDiagBucket,
};
#[cfg(not(target_arch = "wasm32"))]
pub use graph_compose::{
    ComposeFailure, ComposeOutput, ComposeRequest, Composer, LineageSpec, RelationSpec,
    ResidentEngine, ResidentFact, ResidentPartition,
};
#[cfg(not(target_arch = "wasm32"))]
pub use packed_query::serve_packed_queries;
#[cfg(not(target_arch = "wasm32"))]
pub use session_build_membership::{
    read_build_membership_table, ScopeMembershipEntry, REJECT_MEMBERSHIP_DUPLICATE_GENERATION,
    REJECT_MEMBERSHIP_DUPLICATE_PARTITION, REJECT_MEMBERSHIP_DUPLICATE_SCOPE,
    REJECT_MEMBERSHIP_MEMBER_LIMIT, REJECT_MEMBERSHIP_PROVIDER_MISMATCH,
    REJECT_MEMBERSHIP_SCOPE_LIMIT,
};
#[cfg(not(target_arch = "wasm32"))]
pub use session_partition_wal::SessionPartitionWal;

pub use compact_admit::{
    admit_compact_batch, admit_compact_request, pack_compact_admit_receipt, CompactAdmitError,
    CompactAdmitReceipt, CompactAdmitRequest, ADMIT_OUTPUT_TOO_SMALL,
};
pub use compose::{
    compact_batch_fact_count, compose_fact_canonical, pack_fact_canonical, ComposeError,
};
pub use fact_set::{FactSet, FactSetError};
pub use observed_edge_compact::{
    encode_observed_edge_compact, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
pub use source_file_projection::{
    encode_source_file_compact, SourceFileEntityRef, SourceFileInventoryRow,
    SourceFileProjectionRequest,
};
pub use source_file_wire::{project_source_file_request, SOURCE_FILE_OUTPUT_TOO_SMALL};
pub use workspace_composition::project_workspace_facts;

use std::collections::VecDeque;

pub use extract::{
    extract_declarations, matrix_structural_code_view, Declaration, DeclarationKind, ExtractError,
    Language, LANGUAGE_UNSPECIFIED, MAX_DECLARATIONS, MAX_DECLARATION_SOURCE_BYTES,
};
pub use structural_source::{
    analyze_structural_source, encode_structural_wire, CallSiteRecord, StructuralAnalysis,
    StructuralError, MAX_STRUCTURAL_SOURCE_BYTES, STRUCTURAL_SOURCE_CONTRACT_VERSION,
};

pub const ABI_VERSION: u32 = 1;
pub const MAX_NODES: u32 = 1_000_000;
pub const MAX_EDGES: usize = 5_000_000;
pub const MAX_MEMORY_BYTES: u32 = 768 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TraversalError {
    InvalidNodeCount,
    InvalidStart,
    TooManyEdges,
    InvalidEdge,
    OutputTooSmall,
}

impl TraversalError {
    #[cfg(target_arch = "wasm32")]
    const fn abi_code(self) -> i32 {
        match self {
            Self::InvalidNodeCount => -1,
            Self::InvalidStart => -2,
            Self::TooManyEdges => -3,
            Self::InvalidEdge => -4,
            Self::OutputTooSmall => -5,
        }
    }
}

/// Deterministic bounded breadth-first traversal over directed edges.
///
/// Neighbors are sorted and deduplicated, so edge input order cannot alter the
/// output. This primitive owns no Graph identity, proof or authority semantics.
pub fn reachable_nodes(
    node_count: u32,
    edges: &[(u32, u32)],
    start: u32,
    max_depth: u32,
) -> Result<Vec<u32>, TraversalError> {
    if node_count == 0 || node_count > MAX_NODES {
        return Err(TraversalError::InvalidNodeCount);
    }
    if start >= node_count {
        return Err(TraversalError::InvalidStart);
    }
    if edges.len() > MAX_EDGES {
        return Err(TraversalError::TooManyEdges);
    }

    let mut offsets = vec![0usize; node_count as usize + 1];
    for &(from, to) in edges {
        if from >= node_count || to >= node_count {
            return Err(TraversalError::InvalidEdge);
        }
        offsets[from as usize + 1] += 1;
    }
    for index in 1..offsets.len() {
        offsets[index] += offsets[index - 1];
    }
    let mut neighbors = vec![0u32; offsets[node_count as usize]];
    let mut insert = offsets[..node_count as usize].to_vec();
    for &(from, to) in edges {
        let slot = insert[from as usize];
        neighbors[slot] = to;
        insert[from as usize] += 1;
    }
    let mut compact_offsets = vec![0usize; node_count as usize + 1];
    let mut compact = Vec::with_capacity(neighbors.len());
    for node in 0..node_count as usize {
        compact_offsets[node] = compact.len();
        let slice = &mut neighbors[offsets[node]..offsets[node + 1]];
        slice.sort_unstable();
        let mut previous: Option<u32> = None;
        for &neighbor in slice.iter() {
            if previous == Some(neighbor) {
                continue;
            }
            compact.push(neighbor);
            previous = Some(neighbor);
        }
    }
    compact_offsets[node_count as usize] = compact.len();

    let mut depths = vec![u32::MAX; node_count as usize];
    let mut queue = VecDeque::new();
    let mut output = Vec::new();
    depths[start as usize] = 0;
    queue.push_back(start);

    while let Some(node) = queue.pop_front() {
        let depth = depths[node as usize];
        output.push(node);
        if depth >= max_depth {
            continue;
        }
        let from = compact_offsets[node as usize];
        let to = compact_offsets[node as usize + 1];
        for &neighbor in &compact[from..to] {
            if depths[neighbor as usize] == u32::MAX {
                depths[neighbor as usize] = depth + 1;
                queue.push_back(neighbor);
            }
        }
    }

    Ok(output)
}

#[no_mangle]
pub extern "C" fn graph_engine_abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn graph_engine_memory_limit_bytes() -> u32 {
    MAX_MEMORY_BYTES
}

#[no_mangle]
pub extern "C" fn graph_engine_max_nodes() -> u32 {
    MAX_NODES
}

#[no_mangle]
pub extern "C" fn graph_engine_max_edges() -> u32 {
    MAX_EDGES as u32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_alloc_u32(length: u32) -> u32 {
    if length == 0 {
        return 0;
    }
    let Ok(capacity) = usize::try_from(length) else {
        return 0;
    };
    let mut buffer = Vec::<u32>::with_capacity(capacity);
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer as u32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_dealloc_u32(pointer: u32, capacity: u32) {
    if pointer == 0 || capacity == 0 {
        return;
    }
    // SAFETY: callers return only pointers and capacities produced by
    // graph_engine_alloc_u32, exactly once, after the engine call completes.
    unsafe {
        drop(Vec::from_raw_parts(
            pointer as *mut u32,
            0,
            capacity as usize,
        ));
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_reachable(
    node_count: u32,
    edge_words_pointer: u32,
    edge_count: u32,
    start: u32,
    max_depth: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    let Some(edge_word_count) = edge_count.checked_mul(2) else {
        return TraversalError::TooManyEdges.abi_code();
    };
    if edge_count as usize > MAX_EDGES {
        return TraversalError::TooManyEdges.abi_code();
    }
    if edge_word_count > 0 && edge_words_pointer == 0 {
        return TraversalError::InvalidEdge.abi_code();
    }
    if output_capacity > 0 && output_pointer == 0 {
        return TraversalError::OutputTooSmall.abi_code();
    }

    // SAFETY: the ABI caller allocates these ranges in this module's linear
    // memory and supplies their exact lengths. Bounds violations trap and are
    // converted into a failed adapter result by the TypeScript owner.
    let edge_words = unsafe {
        std::slice::from_raw_parts(edge_words_pointer as *const u32, edge_word_count as usize)
    };
    let edges: Vec<(u32, u32)> = edge_words
        .chunks_exact(2)
        .map(|pair| (pair[0], pair[1]))
        .collect();
    let reachable = match reachable_nodes(node_count, &edges, start, max_depth) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    if reachable.len() > output_capacity as usize {
        return TraversalError::OutputTooSmall.abi_code();
    }

    // SAFETY: output_pointer references output_capacity u32 slots allocated by
    // graph_engine_alloc_u32 and reachable length was checked above.
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u32, output_capacity as usize)
    };
    output[..reachable.len()].copy_from_slice(&reachable);
    reachable.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_alloc_u8(length: u32) -> u32 {
    if length == 0 {
        return 0;
    }
    let Ok(capacity) = usize::try_from(length) else {
        return 0;
    };
    let mut buffer = Vec::<u8>::with_capacity(capacity);
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer as u32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_dealloc_u8(pointer: u32, capacity: u32) {
    if pointer == 0 || capacity == 0 {
        return;
    }
    // SAFETY: callers return only pointers and capacities produced by
    // graph_engine_alloc_u8, exactly once, after the engine call completes.
    unsafe {
        drop(Vec::from_raw_parts(
            pointer as *mut u8,
            0,
            capacity as usize,
        ));
    }
}

#[cfg(target_arch = "wasm32")]
const EXTRACT_INVALID_UTF8: i32 = -14;
#[cfg(target_arch = "wasm32")]
const EXTRACT_OUTPUT_TOO_SMALL: i32 = -15;
#[cfg(target_arch = "wasm32")]
const EXTRACT_NAMES_TOO_SMALL: i32 = -16;

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_extract_declarations(
    source_pointer: u32,
    source_len: u32,
    language: u32,
    records_pointer: u32,
    records_capacity: u32,
    names_pointer: u32,
    names_capacity: u32,
) -> i32 {
    if source_len > 0 && source_pointer == 0 {
        return EXTRACT_INVALID_UTF8;
    }
    // SAFETY: the ABI caller allocates this exact UTF-8 range in linear memory.
    let source_bytes = if source_len == 0 {
        &[]
    } else {
        // SAFETY: nonempty input was checked for a null pointer above.
        unsafe { std::slice::from_raw_parts(source_pointer as *const u8, source_len as usize) }
    };
    let source = match std::str::from_utf8(source_bytes) {
        Ok(value) => value,
        Err(_) => return EXTRACT_INVALID_UTF8,
    };
    let language = match Language::from_abi(language) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    let findings = match extract_declarations(source, language) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    if findings.len() > records_capacity as usize {
        return EXTRACT_OUTPUT_TOO_SMALL;
    }
    let names_len: usize = findings.iter().map(|item| item.name.len()).sum();
    if names_len > names_capacity as usize {
        return EXTRACT_NAMES_TOO_SMALL;
    }
    if findings.is_empty() {
        return 0;
    }
    if records_pointer == 0 || names_pointer == 0 {
        return EXTRACT_OUTPUT_TOO_SMALL;
    }

    // SAFETY: records_pointer references records_capacity declaration slots and
    // names_pointer references names_capacity bytes allocated by the ABI caller.
    let records = unsafe {
        std::slice::from_raw_parts_mut(
            records_pointer as *mut u32,
            (records_capacity as usize).saturating_mul(4),
        )
    };
    let names = unsafe {
        std::slice::from_raw_parts_mut(names_pointer as *mut u8, names_capacity as usize)
    };
    let mut name_offset = 0usize;
    for (index, finding) in findings.iter().enumerate() {
        let base = index * 4;
        let name_bytes = finding.name.as_bytes();
        records[base] = finding.line;
        records[base + 1] = finding.kind.abi_code();
        records[base + 2] = name_offset as u32;
        records[base + 3] = name_bytes.len() as u32;
        names[name_offset..name_offset + name_bytes.len()].copy_from_slice(name_bytes);
        name_offset += name_bytes.len();
    }
    findings.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_analyze_structural_source(
    source_pointer: u32,
    source_len: u32,
    language: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::structural_source::{
        analyze_structural_source_with_code_view, StructuralError, MAX_STRUCTURAL_WIRE_BYTES,
    };
    use crate::structural_source_ssa3::encode_structural_wire_ssa3_bounded;

    if source_len > 0 && source_pointer == 0 {
        return StructuralError::InvalidUtf8.abi_code();
    }
    let source_bytes = if source_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(source_pointer as *const u8, source_len as usize) }
    };
    let source = match std::str::from_utf8(source_bytes) {
        Ok(value) => value,
        Err(_) => return StructuralError::InvalidUtf8.abi_code(),
    };
    let language = match Language::from_abi(language) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    let prior_wire = crate::structural_source_session::wire_session_handle();
    if prior_wire != crate::structural_source_session::INVALID_SESSION_HANDLE {
        crate::structural_source_session::release_wire_session(prior_wire);
    }
    let (analysis, code_view) = match analyze_structural_source_with_code_view(source, language) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    let wire = match encode_structural_wire_ssa3_bounded(
        source,
        language,
        &analysis,
        &code_view,
        MAX_STRUCTURAL_WIRE_BYTES,
    ) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    if wire.is_empty() {
        return 0;
    }
    if output_pointer == 0 || (output_capacity as usize) < wire.len() {
        crate::structural_source_session::store_wire_session(wire);
        return StructuralError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..wire.len()].copy_from_slice(&wire);
    wire.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_wire_session_handle() -> u32 {
    crate::structural_source_session::wire_session_handle()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_structural_wire_session_byte_length(handle: u32) -> u32 {
    crate::structural_source_session::wire_session_byte_length(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_structural_wire_session_copy(
    handle: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::structural_source::StructuralError;
    if output_pointer == 0 || output_capacity == 0 {
        return StructuralError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    match crate::structural_source_session::copy_wire_session(handle, output) {
        Ok(written) => written as i32,
        Err(code) => code,
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_wire_session_release(handle: u32) -> i32 {
    crate::structural_source_session::release_wire_session(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_measure_structural_wire(
    source_pointer: u32,
    source_len: u32,
    language: u32,
) -> i32 {
    use crate::structural_source::StructuralError;
    use crate::structural_source_batch::measure_structural_wire_bytes;
    if source_len > 0 && source_pointer == 0 {
        return StructuralError::InvalidUtf8.abi_code();
    }
    let source_bytes = if source_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(source_pointer as *const u8, source_len as usize) }
    };
    let source = match std::str::from_utf8(source_bytes) {
        Ok(value) => value,
        Err(_) => return StructuralError::InvalidUtf8.abi_code(),
    };
    let language = match Language::from_abi(language) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    match measure_structural_wire_bytes(source, language) {
        Ok(size) => i32::try_from(size).unwrap_or(StructuralError::OutputTooSmall.abi_code()),
        Err(error) => error.abi_code(),
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_analyze_structural_source_batch(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::structural_source_batch::{execute_batch_analyze_and_encode, BatchWireError};
    if input_len > 0 && input_pointer == 0 {
        return BatchWireError::InputTooSmall.abi_code();
    }
    let input = if input_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let response = match execute_batch_analyze_and_encode(input) {
        Ok(execution) => execution.bytes,
        Err(error) => return error.abi_code(),
    };
    if output_pointer == 0 || (output_capacity as usize) < response.len() {
        crate::structural_source_session::store_batch_session(response);
        return BatchWireError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..response.len()].copy_from_slice(&response);
    response.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_resolve_module_locators_batch(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::module_resolution_batch::{execute_module_resolve_batch, ModuleResolveWireError};
    if input_len > 0 && input_pointer == 0 {
        return ModuleResolveWireError::InputTooSmall.abi_code();
    }
    let input = if input_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let response = match execute_module_resolve_batch(input) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    if output_pointer == 0 || (output_capacity as usize) < response.len() {
        // Reuse batch session storage for oversized module-resolve responses.
        crate::structural_source_session::store_batch_session(response);
        return ModuleResolveWireError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..response.len()].copy_from_slice(&response);
    response.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_resolve_call_targets_batch(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::structural_call_bind_batch::{execute_call_bind_batch, CallBindWireError};
    if input_len > 0 && input_pointer == 0 {
        return CallBindWireError::InputTooSmall.abi_code();
    }
    let input = if input_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let response = match execute_call_bind_batch(input) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    if output_pointer == 0 || (output_capacity as usize) < response.len() {
        crate::structural_source_session::store_batch_session(response);
        return CallBindWireError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..response.len()].copy_from_slice(&response);
    response.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_repository_routes_batch(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::repository_routes_batch::{execute_routes_batch, WireError};
    if input_len > 0 && input_pointer == 0 {
        return WireError::InputTooSmall.abi_code();
    }
    let input = if input_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let response = match execute_routes_batch(input) {
        Ok(bytes) => bytes,
        Err(error) => return error.abi_code(),
    };
    if output_pointer == 0 || (output_capacity as usize) < response.len() {
        crate::repository_routes_batch::store_routes_batch_session(response);
        return WireError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..response.len()].copy_from_slice(&response);
    response.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_repository_routes_batch_session_handle() -> u32 {
    crate::repository_routes_batch::routes_batch_session_handle()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_repository_routes_batch_session_byte_length(
    handle: u32,
) -> u32 {
    crate::repository_routes_batch::routes_batch_session_byte_length(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_repository_routes_batch_session_copy(
    handle: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::repository_routes_batch::WireError;
    if output_pointer == 0 || output_capacity == 0 {
        return WireError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    match crate::repository_routes_batch::copy_routes_batch_session(handle, output) {
        Ok(written) => written as i32,
        Err(code) => code,
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_repository_routes_batch_session_release(handle: u32) -> i32 {
    crate::repository_routes_batch::release_routes_batch_session(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_batch_session_handle() -> u32 {
    crate::structural_source_session::batch_session_handle()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_structural_batch_session_byte_length(handle: u32) -> u32 {
    crate::structural_source_session::batch_session_byte_length(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_structural_batch_session_copy(
    handle: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::structural_source_batch::BatchWireError;
    if output_pointer == 0 || output_capacity == 0 {
        return BatchWireError::OutputTooSmall.abi_code();
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    match crate::structural_source_session::copy_batch_session(handle, output) {
        Ok(written) => written as i32,
        Err(code) => code,
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_batch_session_release(handle: u32) -> i32 {
    crate::structural_source_session::release_batch_session(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_batch_analysis_invocation_count() -> u32 {
    crate::structural_source_session::last_batch_analysis_invocation_count()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_batch_scan_ns() -> u64 {
    crate::structural_source_session::last_batch_scan_ns()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_batch_wire_encode_ns() -> u64 {
    crate::structural_source_session::last_batch_wire_encode_ns()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_analysis_invocation_count() -> u64 {
    crate::structural_source_session::structural_analysis_invocation_count()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_analysis_invocation_reset() {
    crate::structural_source_session::reset_structural_analysis_invocation_count();
    crate::structural_source_session::release_all_structural_sessions();
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_bytes_visited() -> u64 {
    crate::structural_source::structural_last_bytes_visited()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_scanner_passes() -> u32 {
    crate::structural_source::structural_last_scan_stats().scanner_passes
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_masked_output_bytes() -> u64 {
    crate::structural_source::structural_last_scan_stats().masked_output_bytes_allocated
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_source_prepass_count() -> u32 {
    crate::structural_source::structural_last_scan_stats().source_prepass_count
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_retained_char_buffer_bytes() -> u64 {
    crate::structural_source::structural_last_scan_stats().retained_char_buffer_bytes
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_retained_offset_buffer_bytes() -> u64 {
    crate::structural_source::structural_last_scan_stats().retained_offset_buffer_bytes
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_retained_masked_view_bytes() -> u64 {
    crate::structural_source::structural_last_scan_stats().retained_masked_view_bytes
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_lexical_bytes_decoded() -> u64 {
    crate::structural_source::structural_last_scan_stats().lexical_bytes_decoded
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_masked_bytes_revisited() -> u64 {
    crate::structural_source::structural_last_scan_stats().masked_bytes_revisited
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_backward_scan_bytes() -> u64 {
    crate::structural_source::structural_last_scan_stats().backward_scan_bytes
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_structural_last_consumer_bytes_decoded() -> u64 {
    crate::structural_source::structural_last_scan_stats().consumer_bytes_decoded
}

#[cfg(target_arch = "wasm32")]
const COMPOSE_OUTPUT_TOO_SMALL: i32 = compose::COMPOSE_OUTPUT_TOO_SMALL;

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_compose_facts(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    if input_len > 0 && input_pointer == 0 {
        return ComposeError::Invalid.abi_code();
    }
    // SAFETY: the ABI caller allocates this exact byte range in linear memory.
    let input = if input_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let facts = match compose_fact_canonical(input) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    let packed = pack_fact_canonical(&facts);
    if packed.len() > output_capacity as usize {
        return COMPOSE_OUTPUT_TOO_SMALL;
    }
    if packed.is_empty() {
        return 0;
    }
    if output_pointer == 0 {
        return COMPOSE_OUTPUT_TOO_SMALL;
    }
    // SAFETY: output_pointer references output_capacity bytes allocated by the caller.
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..packed.len()].copy_from_slice(&packed);
    packed.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_encode_source_file_compact(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::source_file_wire::{
        project_source_file_request, release_output_session, store_output_session,
        SOURCE_FILE_INVALID_SESSION, SOURCE_FILE_OUTPUT_TOO_SMALL,
    };

    if input_len > 0 && input_pointer == 0 {
        return ComposeError::Invalid.abi_code();
    }
    let input = if input_len == 0 {
        &[]
    } else {
        // SAFETY: ABI caller allocated this exact input range.
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let prior = crate::source_file_wire::output_session_handle();
    if prior != SOURCE_FILE_INVALID_SESSION {
        let _ = release_output_session(prior);
    }
    let encoded = match project_source_file_request(input) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    if encoded.is_empty() {
        return 0;
    }
    if output_pointer == 0 || (output_capacity as usize) < encoded.len() {
        store_output_session(encoded);
        return SOURCE_FILE_OUTPUT_TOO_SMALL;
    }
    // SAFETY: ABI caller allocated output_capacity bytes at output_pointer.
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..encoded.len()].copy_from_slice(&encoded);
    encoded.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_source_file_session_handle() -> u32 {
    crate::source_file_wire::output_session_handle()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_source_file_session_byte_length(handle: u32) -> u32 {
    crate::source_file_wire::output_session_byte_length(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_source_file_session_copy(
    handle: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    if output_pointer == 0 {
        return crate::source_file_wire::SOURCE_FILE_OUTPUT_TOO_SMALL;
    }
    // SAFETY: ABI caller allocated output_capacity bytes at output_pointer.
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    match crate::source_file_wire::copy_output_session(handle, output) {
        Ok(written) => written as i32,
        Err(code) => code,
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_source_file_session_release(handle: u32) -> i32 {
    crate::source_file_wire::release_output_session(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_source_pipeline_open() -> u32 {
    crate::source_pipeline_wire::open_session()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_source_pipeline_release(handle: u32) -> i32 {
    crate::source_pipeline_wire::release_session(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_source_pipeline_release_all() {
    crate::source_pipeline_wire::release_all_sessions()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_source_pipeline_command(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    if input_len > 0 && input_pointer == 0 {
        return crate::compose::ComposeError::Invalid.abi_code();
    }
    let input = if input_len == 0 {
        &[]
    } else {
        // SAFETY: ABI caller allocated this exact input range.
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let output = if output_pointer == 0 || output_capacity == 0 {
        &mut [][..]
    } else {
        // SAFETY: ABI caller allocated output_capacity bytes at output_pointer.
        unsafe {
            std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
        }
    };
    match crate::source_pipeline_wire::execute_command(input, output) {
        Ok(written) => written,
        Err(code) => code,
    }
}

/// Hash a workspace snapshot body in-place using the canonical JSON rules
/// shared with the snapshot reader. The root `integrity` member is omitted so
/// callers can refresh the seal without constructing a sorted JS object tree.
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_hash_workspace_snapshot(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    if input_pointer == 0 || output_pointer == 0 {
        return crate::compose::ComposeError::Invalid.abi_code();
    }
    if input_len == 0 || input_len as usize > crate::workspace_snapshot_hash::MAX_SNAPSHOT_BYTES {
        return crate::compose::ComposeError::Limit.abi_code();
    }
    if output_capacity < 64 {
        return crate::compose::ComposeError::Limit.abi_code();
    }
    // SAFETY: the host adapter allocates these exact input and output ranges.
    let input =
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) };
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    let Ok(digest) = crate::workspace_snapshot_hash::hash_workspace_snapshot(input) else {
        return crate::compose::ComposeError::Invalid.abi_code();
    };
    if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return crate::compose::ComposeError::Invalid.abi_code();
    }
    output[..64].copy_from_slice(digest.as_bytes());
    64
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_source_pipeline_session_handle() -> u32 {
    crate::source_pipeline_wire::output_session_handle()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_source_pipeline_session_byte_length(handle: u32) -> u32 {
    crate::source_pipeline_wire::output_session_byte_length(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_source_pipeline_session_copy(
    handle: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    if output_pointer == 0 {
        return crate::source_pipeline_wire::SOURCE_PIPELINE_OUTPUT_TOO_SMALL;
    }
    // SAFETY: ABI caller allocated output_capacity bytes at output_pointer.
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    match crate::source_pipeline_wire::copy_output_session(handle, output) {
        Ok(written) => written as i32,
        Err(code) => code,
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn graph_engine_source_pipeline_session_release(handle: u32) -> i32 {
    crate::source_pipeline_wire::release_output_session(handle)
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_resolve_identity_batch(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    if input_pointer == 0 || output_pointer == 0 {
        return crate::identity_batch::INVALID;
    }
    if input_len as usize > crate::identity_batch::MAX_BYTES {
        return crate::identity_batch::LIMIT;
    }
    // SAFETY: the host allocates both exact ABI ranges before calling.
    let input =
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) };
    let bytes = match crate::identity_batch::execute(input) {
        Ok(bytes) => bytes,
        Err(code) => return code,
    };
    if bytes.len() > output_capacity as usize {
        return crate::identity_batch::OUTPUT_SMALL;
    }
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..bytes.len()].copy_from_slice(&bytes);
    bytes.len() as i32
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn graph_engine_admit_compact_batch(
    input_pointer: u32,
    input_len: u32,
    output_pointer: u32,
    output_capacity: u32,
) -> i32 {
    use crate::compact_admit::{
        admit_compact_request, pack_compact_admit_receipt, CompactAdmitError,
        ADMIT_OUTPUT_TOO_SMALL,
    };
    use crate::source_file_wire::{
        release_output_session, store_output_session, SOURCE_FILE_INVALID_SESSION,
    };

    if input_len > 0 && input_pointer == 0 {
        return CompactAdmitError::Context.abi_code();
    }
    let input = if input_len == 0 {
        &[]
    } else {
        // SAFETY: ABI caller allocated this exact input range.
        unsafe { std::slice::from_raw_parts(input_pointer as *const u8, input_len as usize) }
    };
    let prior = crate::source_file_wire::output_session_handle();
    if prior != SOURCE_FILE_INVALID_SESSION {
        let _ = release_output_session(prior);
    }
    let receipt = match admit_compact_request(input) {
        Ok(value) => value,
        Err(error) => return error.abi_code(),
    };
    let packed = pack_compact_admit_receipt(&receipt);
    if packed.is_empty() {
        return 0;
    }
    if output_pointer == 0 || (output_capacity as usize) < packed.len() {
        store_output_session(packed);
        return ADMIT_OUTPUT_TOO_SMALL;
    }
    // SAFETY: ABI caller allocated output_capacity bytes at output_pointer.
    let output = unsafe {
        std::slice::from_raw_parts_mut(output_pointer as *mut u8, output_capacity as usize)
    };
    output[..packed.len()].copy_from_slice(&packed);
    packed.len() as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traversal_is_deterministic_across_edge_order_and_duplicates() {
        let first = reachable_nodes(6, &[(0, 2), (2, 4), (0, 1), (1, 3), (0, 1)], 0, 2)
            .expect("valid traversal");
        let second =
            reachable_nodes(6, &[(1, 3), (0, 1), (2, 4), (0, 2)], 0, 2).expect("valid traversal");
        assert_eq!(first, vec![0, 1, 2, 3, 4]);
        assert_eq!(first, second);
    }

    #[test]
    fn traversal_preserves_direction_and_depth_budget() {
        let result =
            reachable_nodes(4, &[(0, 1), (1, 2), (2, 3), (3, 0)], 1, 1).expect("valid traversal");
        assert_eq!(result, vec![1, 2]);
    }

    #[test]
    fn malformed_inputs_fail_closed() {
        assert_eq!(
            reachable_nodes(0, &[], 0, 0),
            Err(TraversalError::InvalidNodeCount)
        );
        assert_eq!(
            reachable_nodes(2, &[], 2, 0),
            Err(TraversalError::InvalidStart)
        );
        assert_eq!(
            reachable_nodes(2, &[(0, 2)], 0, 1),
            Err(TraversalError::InvalidEdge)
        );
    }

    #[test]
    fn abi_resource_limits_are_stable_and_memory_bounded() {
        assert_eq!(graph_engine_max_nodes(), 1_000_000);
        assert_eq!(graph_engine_max_edges(), 5_000_000);
        assert_eq!(graph_engine_memory_limit_bytes(), 805_306_368);
    }
}
