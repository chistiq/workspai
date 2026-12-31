//! Bounded wire for the request-scoped source pipeline session (SP1).
//! Host owns I/O and control; Rust retains analysis/index/identity/projection.

use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRING_BYTES};
use crate::extract::Language;
use crate::source_pipeline_session::{
    bind_locator, computed_module_call_for_locator, finalize_indexes_with_aliases,
    module_specifiers_for_locator, open, project_locator_compact, put_analysis_with_aliases,
    release, release_all, PipelineError, PipelineLocatorBinding, INVALID_HANDLE,
};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

pub const SOURCE_PIPELINE_REQUEST_MAGIC: &[u8; 4] = b"SP2\0";
pub const SOURCE_PIPELINE_REQUEST_VERSION: u32 = 2;
pub const SOURCE_PIPELINE_OUTPUT_TOO_SMALL: i32 = -55;
pub const SOURCE_PIPELINE_INVALID_SESSION: u32 = 0;

pub const OP_PUT: u32 = 1;
pub const OP_BIND: u32 = 2;
pub const OP_FINALIZE: u32 = 3;
pub const OP_PROJECT: u32 = 4;
pub const OP_PROJECT_ROUTES: u32 = 5;
pub const OP_IMPORT_INVENTORY: u32 = 6;
pub const OP_PROJECT_IMPORTS: u32 = 7;
pub const OP_SCAN_IMPORTS: u32 = 8;
pub const OP_SCAN_LANGUAGE_IMPORTS: u32 = 9;
pub const OP_PROJECT_LANGUAGE_IMPORTS: u32 = 10;
pub const OP_PROJECT_ENTRYPOINT: u32 = 11;
pub const OP_PROJECT_LANGUAGE_INVENTORY: u32 = 12;
pub const OP_DETECT_LANGUAGE_INVENTORY: u32 = 13;
pub const OP_SELECT_ENTRYPOINT_INPUTS: u32 = 14;
pub const OP_SELECT_IMPORT_INPUTS: u32 = 15;
pub const OP_PROJECT_BUILD: u32 = 16;
pub const OP_PARSE_BUILD: u32 = 17;
pub const OP_SELECT_BUILD: u32 = 18;
pub const OP_SELECT_GOVERNANCE: u32 = 19;
pub const OP_PROJECT_GOVERNANCE: u32 = 20;
pub const OP_REPOSITORY_INVENTORY: u32 = 21;
pub const OP_PARSE_PACKAGE_MANIFEST: u32 = 22;
pub const OP_PROJECT_PACKAGE_MANIFEST: u32 = 23;
pub const OP_PROJECT_PYTHON_SCRIPTS: u32 = 26;
pub const OP_PROJECT_VSCODE_MANIFEST: u32 = 27;
pub const OP_PARSE_ECOSYSTEM_MANIFEST: u32 = 28;
pub const OP_PROJECT_ECOSYSTEM_MANIFEST: u32 = 29;
pub const OP_PARSE_GRAPHQL_CONTRACT: u32 = 30;
pub const OP_PROJECT_GRAPHQL_CONTRACT: u32 = 31;
pub const OP_PARSE_OPENAPI_CONTRACT: u32 = 32;
pub const OP_PROJECT_OPENAPI_CONTRACT: u32 = 33;
pub const OP_PARSE_STRUCTURED_DOCUMENTS: u32 = 34;
pub const OP_PROJECT_KUBERNETES_TOPOLOGY: u32 = 35;
pub const OP_PROJECT_CI_WORKFLOW: u32 = 36;
pub const OP_PROJECT_INFRASTRUCTURE: u32 = 37;
pub const OP_PARSE_CI_WORKFLOW: u32 = 38;
pub const OP_SCAN_API_BINDINGS: u32 = 39;
pub const OP_PROJECT_API_BINDINGS: u32 = 40;
pub const OP_MATCH_CODEOWNERS: u32 = 41;
pub const OP_PARSE_PROTOBUF: u32 = 42;
pub const OP_PROJECT_PROTOBUF: u32 = 43;
pub const OP_PROJECT_CODEOWNERS: u32 = 44;
pub const OP_PROJECT_COMPOSE: u32 = 45;
pub const OP_PROJECT_HOST_IDENTITY: u32 = 47;
pub const OP_CAPTURE_IDENTITY: u32 = 48;
pub const OP_ADJUDICATE_API_BINDINGS: u32 = 49;
pub const OP_QUERY_GRAPH_PATHS: u32 = 50;
pub const OP_PROJECT_WORKSPACE_FACTS: u32 = 51;
pub const OP_BUILD_WORKSPACE_BUNDLE: u32 = 55;
pub const OP_SCAN_API_BINDINGS_BATCH: u32 = 56;

struct OwnedBytes {
    active_handle: u32,
    bytes: Vec<u8>,
}

static SESSION_GENERATION: AtomicU32 = AtomicU32::new(0);
static OUTPUT_SESSION: Mutex<Option<OwnedBytes>> = Mutex::new(None);

fn next_output_handle() -> u32 {
    let next = SESSION_GENERATION
        .fetch_add(1, Ordering::Relaxed)
        .wrapping_add(1);
    if next == SOURCE_PIPELINE_INVALID_SESSION {
        next.wrapping_add(1)
    } else {
        next
    }
}

pub fn store_output_session(bytes: Vec<u8>) -> u32 {
    let handle = next_output_handle();
    if let Ok(mut slot) = OUTPUT_SESSION.lock() {
        *slot = Some(OwnedBytes {
            active_handle: handle,
            bytes,
        });
    }
    handle
}

pub fn output_session_handle() -> u32 {
    OUTPUT_SESSION
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|session| session.active_handle))
        .unwrap_or(SOURCE_PIPELINE_INVALID_SESSION)
}

pub fn output_session_byte_length(handle: u32) -> u32 {
    let Ok(guard) = OUTPUT_SESSION.lock() else {
        return 0;
    };
    let Some(session) = guard.as_ref() else {
        return 0;
    };
    if session.active_handle != handle {
        return 0;
    }
    u32::try_from(session.bytes.len()).unwrap_or(u32::MAX)
}

pub fn copy_output_session(handle: u32, output: &mut [u8]) -> Result<usize, i32> {
    let Ok(guard) = OUTPUT_SESSION.lock() else {
        return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
    };
    let Some(session) = guard.as_ref() else {
        return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
    };
    if handle == SOURCE_PIPELINE_INVALID_SESSION || session.active_handle != handle {
        return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
    }
    if output.len() < session.bytes.len() {
        return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
    }
    output[..session.bytes.len()].copy_from_slice(&session.bytes);
    Ok(session.bytes.len())
}

pub fn release_output_session(handle: u32) -> i32 {
    let Ok(mut guard) = OUTPUT_SESSION.lock() else {
        return -1;
    };
    let Some(session) = guard.as_ref() else {
        return -1;
    };
    if handle == SOURCE_PIPELINE_INVALID_SESSION || session.active_handle != handle {
        return -1;
    }
    *guard = None;
    0
}

fn finish_stateless_output(encoded: Vec<u8>, output: &mut [u8]) -> Result<i32, i32> {
    finish_stateless_output_with_limit(encoded, output, MAX_COMPACT_INPUT_BYTES)
}

fn finish_stateless_output_with_limit(
    encoded: Vec<u8>,
    output: &mut [u8],
    max_bytes: usize,
) -> Result<i32, i32> {
    if encoded.len() > max_bytes {
        return Err(ComposeError::Limit.abi_code());
    }
    let prior = output_session_handle();
    if prior != SOURCE_PIPELINE_INVALID_SESSION {
        let _ = release_output_session(prior);
    }
    if output.len() < encoded.len() {
        store_output_session(encoded);
        return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
    }
    output[..encoded.len()].copy_from_slice(&encoded);
    Ok(encoded.len() as i32)
}

fn pipeline_error_code(error: PipelineError) -> i32 {
    match error {
        PipelineError::StaleHandle => -56,
        PipelineError::Limit => -57,
        PipelineError::Invalid => -58,
        PipelineError::MissingAnalysis => -59,
        PipelineError::MissingBinding => -60,
        PipelineError::Identity => -61,
        PipelineError::NotFinalized => -62,
    }
}

struct Reader<'a> {
    input: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn new(input: &'a [u8]) -> Self {
        Self { input, at: 0 }
    }

    fn rest(&self) -> usize {
        self.input.len().saturating_sub(self.at)
    }

    fn u32(&mut self) -> Result<u32, ComposeError> {
        if self.rest() < 4 {
            return Err(ComposeError::Truncated);
        }
        let bytes: [u8; 4] = self.input[self.at..self.at + 4]
            .try_into()
            .map_err(|_| ComposeError::Truncated)?;
        self.at += 4;
        Ok(u32::from_le_bytes(bytes))
    }

    fn bytes(&mut self, length: usize) -> Result<&'a [u8], ComposeError> {
        if self.rest() < length {
            return Err(ComposeError::Truncated);
        }
        let slice = &self.input[self.at..self.at + length];
        self.at += length;
        Ok(slice)
    }

    fn string(&mut self) -> Result<&'a str, ComposeError> {
        let length = self.u32()? as usize;
        if length > MAX_COMPACT_STRING_BYTES {
            return Err(ComposeError::Limit);
        }
        let bytes = self.bytes(length)?;
        std::str::from_utf8(bytes).map_err(|_| ComposeError::Invalid)
    }
}

fn language_from_code(code: u32) -> Result<Language, ComposeError> {
    Language::from_abi(code).map_err(|_| ComposeError::Invalid)
}

pub fn open_session() -> u32 {
    open()
}

pub fn release_session(handle: u32) -> i32 {
    let _ = release_output_session(output_session_handle());
    if release(handle) {
        0
    } else {
        -1
    }
}

pub fn release_all_sessions() {
    let _ = release_output_session(output_session_handle());
    release_all();
    crate::workspace_project_graph::release_all_graph_sessions();
}

/// Execute one SP1 command. PROJECT returns compact length; oversized results
/// are parked in the output session (same pattern as SF1).
pub fn execute_command(input: &[u8], output: &mut [u8]) -> Result<i32, i32> {
    if input.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit.abi_code());
    }
    let mut reader = Reader::new(input);
    let magic = reader.bytes(4).map_err(|e| e.abi_code())?;
    if magic != SOURCE_PIPELINE_REQUEST_MAGIC {
        return Err(ComposeError::Invalid.abi_code());
    }
    let version = reader.u32().map_err(|e| e.abi_code())?;
    if version != SOURCE_PIPELINE_REQUEST_VERSION {
        return Err(ComposeError::Invalid.abi_code());
    }
    let op = reader.u32().map_err(|e| e.abi_code())?;
    let handle = reader.u32().map_err(|e| e.abi_code())?;
    if handle == INVALID_HANDLE
        && ![
            OP_PROJECT_ROUTES,
            OP_SCAN_LANGUAGE_IMPORTS,
            OP_PROJECT_ENTRYPOINT,
            OP_PROJECT_LANGUAGE_INVENTORY,
            OP_DETECT_LANGUAGE_INVENTORY,
            OP_SELECT_ENTRYPOINT_INPUTS,
            OP_SELECT_IMPORT_INPUTS,
            OP_PROJECT_BUILD,
            OP_PARSE_BUILD,
            OP_SELECT_BUILD,
            OP_SELECT_GOVERNANCE,
            OP_PROJECT_GOVERNANCE,
            OP_REPOSITORY_INVENTORY,
            OP_PARSE_PACKAGE_MANIFEST,
            OP_PROJECT_PACKAGE_MANIFEST,
            OP_PROJECT_PYTHON_SCRIPTS,
            OP_PROJECT_VSCODE_MANIFEST,
            OP_PARSE_ECOSYSTEM_MANIFEST,
            OP_PROJECT_ECOSYSTEM_MANIFEST,
            OP_PARSE_GRAPHQL_CONTRACT,
            OP_PROJECT_GRAPHQL_CONTRACT,
            OP_PARSE_OPENAPI_CONTRACT,
            OP_PROJECT_OPENAPI_CONTRACT,
            OP_PARSE_STRUCTURED_DOCUMENTS,
            OP_PROJECT_KUBERNETES_TOPOLOGY,
            OP_PROJECT_CI_WORKFLOW,
            OP_PROJECT_INFRASTRUCTURE,
            OP_PARSE_CI_WORKFLOW,
            OP_SCAN_API_BINDINGS,
            OP_PROJECT_API_BINDINGS,
            OP_MATCH_CODEOWNERS,
            OP_PARSE_PROTOBUF,
            OP_PROJECT_PROTOBUF,
            OP_PROJECT_CODEOWNERS,
            OP_PROJECT_COMPOSE,
            OP_PROJECT_HOST_IDENTITY,
            OP_CAPTURE_IDENTITY,
            OP_ADJUDICATE_API_BINDINGS,
            OP_QUERY_GRAPH_PATHS,
            OP_PROJECT_WORKSPACE_FACTS,
            OP_BUILD_WORKSPACE_BUNDLE,
            OP_SCAN_API_BINDINGS_BATCH,
        ]
        .contains(&op)
    {
        return Err(pipeline_error_code(PipelineError::StaleHandle));
    }
    match op {
        OP_CAPTURE_IDENTITY => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let mode = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            finish_stateless_output(
                crate::portable_identity::identity_capture(mode).map_err(|e| e.abi_code())?,
                output,
            )
        }
        OP_PROJECT_COMPOSE => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let mode = reader.u32().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let length = reader.u32().map_err(|e| e.abi_code())? as usize;
            if length > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let payload = reader.bytes(length).map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            finish_stateless_output(
                crate::compose_topology::execute(
                    mode, scope, provider, version, payload, remaining,
                )
                .map_err(|e| e.abi_code())?,
                output,
            )
        }
        OP_PROJECT_HOST_IDENTITY => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let mode = reader.u32().map_err(|e| e.abi_code())?;
            let length = reader.u32().map_err(|e| e.abi_code())? as usize;
            if length > 4096 {
                return Err(ComposeError::Limit.abi_code());
            }
            let source = reader.bytes(length).map_err(|e| e.abi_code())?;
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            finish_stateless_output(
                crate::host_identity::project(
                    mode,
                    source,
                    locator,
                    scope,
                    provider,
                    version,
                    algorithm,
                    digest,
                    digest_json,
                )
                .map_err(|e| e.abi_code())?,
                output,
            )
        }
        OP_PROJECT_CODEOWNERS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader.string().map_err(|e| e.abi_code())?;
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let input_index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut files = Vec::with_capacity(count);
            for _ in 0..count {
                files.push(reader.string().map_err(|e| e.abi_code())?.to_owned());
            }
            let owner_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if owner_count > 250_000 || owner_count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut owner_order = Vec::with_capacity(owner_count);
            for _ in 0..owner_count {
                let owner = reader.string().map_err(|e| e.abi_code())?.to_owned();
                let rank = reader.u32().map_err(|e| e.abi_code())?;
                owner_order.push((owner, rank));
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            finish_stateless_output(
                crate::codeowners::project(
                    source.as_bytes(),
                    &files,
                    locator,
                    scope,
                    provider,
                    version,
                    algorithm,
                    digest,
                    digest_json,
                    input_index,
                    remaining,
                    &owner_order,
                )
                .map_err(|e| e.abi_code())?,
                output,
            )
        }
        OP_PARSE_PACKAGE_MANIFEST => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded =
                crate::package_manifest::parse(source.as_bytes()).map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_PACKAGE_MANIFEST => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let plan = reader
                .string()
                .map_err(|e| e.abi_code())?
                .as_bytes()
                .to_vec();
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope_json = reader.string().map_err(|e| e.abi_code())?;
            let provider_id = reader.string().map_err(|e| e.abi_code())?;
            let provider_version = reader.string().map_err(|e| e.abi_code())?;
            let digest_algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest_value = reader.string().map_err(|e| e.abi_code())?;
            let input_digest_json = reader.string().map_err(|e| e.abi_code())?;
            let input_index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            let dependency_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if dependency_count > 200_000 || dependency_count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut dependencies = Vec::with_capacity(dependency_count);
            for _ in 0..dependency_count {
                dependencies.push(reader.string().map_err(|e| e.abi_code())?);
            }
            let script_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if script_count > 200_000 || script_count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut scripts = Vec::with_capacity(script_count);
            for _ in 0..script_count {
                scripts.push(reader.string().map_err(|e| e.abi_code())?);
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::package_manifest::project(
                &plan,
                locator,
                scope_json,
                provider_id,
                provider_version,
                digest_algorithm,
                digest_value,
                input_digest_json,
                input_index,
                remaining,
                &dependencies,
                &scripts,
            )
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_PYTHON_SCRIPTS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader
                .string()
                .map_err(|e| e.abi_code())?
                .as_bytes()
                .to_vec();
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::python_scripts::project(
                &source,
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
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_VSCODE_MANIFEST => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader
                .string()
                .map_err(|e| e.abi_code())?
                .as_bytes()
                .to_vec();
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::vscode_manifest::project(
                &source,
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
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PARSE_ECOSYSTEM_MANIFEST => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::ecosystem_manifest::parse(locator, source.as_bytes())
                .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_ECOSYSTEM_MANIFEST => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let plan_len = reader.u32().map_err(|e| e.abi_code())? as usize;
            if plan_len > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let plan = reader.bytes(plan_len).map_err(|e| e.abi_code())?;
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let input_index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 10_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut dependencies = Vec::with_capacity(count);
            for _ in 0..count {
                dependencies.push(reader.string().map_err(|e| e.abi_code())?);
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::ecosystem_manifest::project(
                plan,
                locator,
                scope,
                provider,
                version,
                algorithm,
                digest,
                digest_json,
                input_index,
                remaining,
                &dependencies,
            )
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PARSE_GRAPHQL_CONTRACT => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded =
                crate::graphql_contract::parse(source.as_bytes()).map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_GRAPHQL_CONTRACT => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let plan = reader.string().map_err(|e| e.abi_code())?;
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::graphql_contract::project(
                plan.as_bytes(),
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
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PARSE_OPENAPI_CONTRACT => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::openapi_contract::parse(
                source.as_bytes(),
                locator.rsplit('/').next().unwrap_or(locator),
            )
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PARSE_STRUCTURED_DOCUMENTS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::structured_documents::parse(locator, source.as_bytes())
                .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_KUBERNETES_TOPOLOGY => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::kubernetes_topology::project(
                source.as_bytes(),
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
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PARSE_CI_WORKFLOW => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded =
                crate::ci_workflow::parse(source.as_bytes(), locator).map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_SCAN_API_BINDINGS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 250_000 || count > reader.rest() / 12 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut operations = Vec::with_capacity(count);
            for _ in 0..count {
                operations.push(crate::api_binding::Operation {
                    operation_id: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    method: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    route: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                });
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let indexes = crate::api_binding::scan(locator, source, &operations)
                .map_err(|_| ComposeError::Invalid.abi_code())?;
            let mut encoded = Vec::with_capacity(8 + indexes.len() * 4);
            encoded.extend_from_slice(b"AIB1");
            encoded.extend_from_slice(&(indexes.len() as u32).to_le_bytes());
            for index in indexes {
                encoded.extend_from_slice(&index.to_le_bytes());
            }
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_SCAN_API_BINDINGS_BATCH => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let operation_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if operation_count > 250_000 || operation_count > reader.rest() / 12 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut operations = Vec::with_capacity(operation_count);
            for _ in 0..operation_count {
                operations.push(crate::api_binding::Operation {
                    operation_id: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    method: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    route: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                });
            }
            let source_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if source_count == 0 || source_count > 100_000 || source_count > reader.rest() / 8 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut sources = Vec::with_capacity(source_count);
            for _ in 0..source_count {
                sources.push((
                    reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    reader.string().map_err(|e| e.abi_code())?.to_owned(),
                ));
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let mut encoded = Vec::new();
            encoded.extend_from_slice(b"AIB2");
            encoded.extend_from_slice(&(sources.len() as u32).to_le_bytes());
            for (locator, source) in &sources {
                match crate::api_binding::scan(locator, source, &operations) {
                    Ok(indexes) => {
                        encoded.extend_from_slice(&0u32.to_le_bytes());
                        encoded.extend_from_slice(&(indexes.len() as u32).to_le_bytes());
                        for index in indexes {
                            encoded.extend_from_slice(&index.to_le_bytes());
                        }
                    }
                    Err(_) => {
                        encoded.extend_from_slice(&1u32.to_le_bytes());
                        encoded.extend_from_slice(&0u32.to_le_bytes());
                    }
                }
                if encoded.len() > MAX_COMPACT_INPUT_BYTES {
                    return Err(ComposeError::Limit.abi_code());
                }
            }
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_API_BINDINGS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let scope_json = reader.string().map_err(|e| e.abi_code())?;
            let provider_id = reader.string().map_err(|e| e.abi_code())?;
            let provider_version = reader.string().map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count == 0 || count > 50_000 || count > reader.rest() / 28 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut rows = Vec::with_capacity(count);
            for _ in 0..count {
                rows.push(crate::api_binding::ProjectionRow {
                    title: reader.string().map_err(|e| e.abi_code())?,
                    method: reader.string().map_err(|e| e.abi_code())?,
                    route: reader.string().map_err(|e| e.abi_code())?,
                    locator: reader.string().map_err(|e| e.abi_code())?,
                    digest_algorithm: reader.string().map_err(|e| e.abi_code())?,
                    digest_value: reader.string().map_err(|e| e.abi_code())?,
                    digest_json: reader.string().map_err(|e| e.abi_code())?,
                });
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let (fact_ids, facts) =
                crate::api_binding::project(scope_json, provider_id, provider_version, &rows)
                    .map_err(|_| ComposeError::Invalid.abi_code())?;
            let fact_id_bytes = fact_ids
                .iter()
                .try_fold(0usize, |total, (_, id)| {
                    total.checked_add(8)?.checked_add(id.len())
                })
                .ok_or_else(|| ComposeError::Limit.abi_code())?;
            let total_bytes = 12usize
                .checked_add(fact_id_bytes)
                .and_then(|total| total.checked_add(facts.len()))
                .filter(|total| *total <= MAX_COMPACT_INPUT_BYTES)
                .ok_or_else(|| ComposeError::Limit.abi_code())?;
            let mut encoded = Vec::with_capacity(total_bytes);
            encoded.extend_from_slice(b"AIP1");
            encoded.extend_from_slice(&(fact_ids.len() as u32).to_le_bytes());
            for (source_index, id) in &fact_ids {
                encoded.extend_from_slice(&source_index.to_le_bytes());
                encoded.extend_from_slice(&(id.len() as u32).to_le_bytes());
                encoded.extend_from_slice(id.as_bytes());
            }
            encoded.extend_from_slice(&(facts.len() as u32).to_le_bytes());
            encoded.extend_from_slice(&facts);
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_ADJUDICATE_API_BINDINGS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let operation_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if operation_count > 50_000 || operation_count > reader.rest() / 20 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut operations = Vec::with_capacity(operation_count);
            for _ in 0..operation_count {
                operations.push(crate::api_binding::BindingOperation {
                    contract_locator: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    operation_id: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    title: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    method: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                    route: reader.string().map_err(|e| e.abi_code())?.to_owned(),
                });
            }
            let source_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if source_count > 100_000 || source_count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut sources = Vec::with_capacity(source_count);
            for _ in 0..source_count {
                sources.push(reader.string().map_err(|e| e.abi_code())?.to_owned());
            }
            let candidate_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if candidate_count > 1_000_000 || candidate_count > reader.rest() / 8 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut candidates = Vec::with_capacity(candidate_count);
            for _ in 0..candidate_count {
                candidates.push(crate::api_binding::BindingCandidate {
                    operation_index: reader.u32().map_err(|e| e.abi_code())?,
                    source_index: reader.u32().map_err(|e| e.abi_code())?,
                });
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let adjudication = crate::api_binding::adjudicate(&operations, &sources, &candidates)
                .map_err(|_| ComposeError::Invalid.abi_code())?;
            let mut encoded = Vec::new();
            encoded.extend_from_slice(b"AIA1");
            encoded.extend_from_slice(&(adjudication.matches.len() as u32).to_le_bytes());
            for (operation_index, source_index) in adjudication.matches {
                encoded.extend_from_slice(&operation_index.to_le_bytes());
                encoded.extend_from_slice(&source_index.to_le_bytes());
            }
            encoded.extend_from_slice(&(adjudication.ambiguous.len() as u32).to_le_bytes());
            for (operation_index, source_indices) in adjudication.ambiguous {
                encoded.extend_from_slice(&operation_index.to_le_bytes());
                encoded.extend_from_slice(&(source_indices.len() as u32).to_le_bytes());
                for source_index in source_indices {
                    encoded.extend_from_slice(&source_index.to_le_bytes());
                }
            }
            encoded.extend_from_slice(&(adjudication.unbound.len() as u32).to_le_bytes());
            for operation_index in adjudication.unbound {
                encoded.extend_from_slice(&operation_index.to_le_bytes());
            }
            if encoded.len() > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_QUERY_GRAPH_PATHS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let request_length = reader.u32().map_err(|error| error.abi_code())? as usize;
            if request_length > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let request = reader
                .bytes(request_length)
                .map_err(|error| error.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let response = crate::query_traversal::execute(request)
                .map_err(|_| ComposeError::Invalid.abi_code())?;
            let output_limit =
                if request.starts_with(b"{\"operation\":\"workspace-project-graph-project\"") {
                    crate::workspace_project_graph::MAX_PROJECT_GRAPH_RESPONSE_BYTES
                } else {
                    MAX_COMPACT_INPUT_BYTES
                };
            finish_stateless_output_with_limit(response, output, output_limit)
        }
        OP_PROJECT_WORKSPACE_FACTS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let request = reader
                .string()
                .map_err(|error| error.abi_code())?
                .as_bytes();
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            finish_stateless_output(
                crate::workspace_composition::project_workspace_facts(request)
                    .map_err(|_| ComposeError::Invalid.abi_code())?,
                output,
            )
        }
        OP_BUILD_WORKSPACE_BUNDLE => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let request = reader
                .string()
                .map_err(|error| error.abi_code())?
                .as_bytes();
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            finish_stateless_output(
                crate::workspace_bundle::build_workspace_bundle(request).map_err(|error| error)?,
                output,
            )
        }
        OP_MATCH_CODEOWNERS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader
                .string()
                .map_err(|e| e.abi_code())?
                .as_bytes()
                .to_vec();
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut files = Vec::with_capacity(count);
            for _ in 0..count {
                files.push(reader.string().map_err(|e| e.abi_code())?.to_owned());
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::codeowners::match_files(&source, &files)
                .map_err(|_| ComposeError::Invalid.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PARSE_PROTOBUF => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::protobuf_contract::parse(source.as_bytes())
                .map_err(|_| ComposeError::Invalid.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_PROTOBUF => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let source = reader
                .string()
                .map_err(|e| e.abi_code())?
                .as_bytes()
                .to_vec();
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::protobuf_contract::project(
                &source,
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
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_CI_WORKFLOW => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let plan_len = reader.u32().map_err(|e| e.abi_code())? as usize;
            if plan_len > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let plan = reader.bytes(plan_len).map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count >= 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut order = Vec::with_capacity(count);
            for _ in 0..count {
                order.push(reader.u32().map_err(|e| e.abi_code())?);
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;

            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::ci_workflow::project(
                plan,
                &order,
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
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_INFRASTRUCTURE => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::infrastructure_as_code::project(
                source.as_bytes(),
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
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_OPENAPI_CONTRACT => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            // OAP1 is binary framed (the embedded JSON length is little-endian),
            // so it must not pass through the UTF-8 string reader.
            let plan_len = reader.u32().map_err(|e| e.abi_code())? as usize;
            if plan_len > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let plan = reader.bytes(plan_len).map_err(|e| e.abi_code())?.to_vec();
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let digest_json = reader.string().map_err(|e| e.abi_code())?;
            let index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            let key_count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if key_count > 100_000 || key_count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut keys = Vec::with_capacity(key_count);
            for _ in 0..key_count {
                keys.push(reader.string().map_err(|e| e.abi_code())?);
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::openapi_contract::project(
                &plan,
                locator,
                scope,
                provider,
                version,
                algorithm,
                digest,
                digest_json,
                index,
                remaining,
                &keys,
            )
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_SELECT_IMPORT_INPUTS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let profile = reader.u32().map_err(|e| e.abi_code())?;
            let sample = reader.u32().map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if profile > 2 || sample > 1 || count > 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut locators = Vec::with_capacity(count);
            for _ in 0..count {
                locators.push(reader.string().map_err(|e| e.abi_code())?);
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::import_inventory::select(profile, sample == 1, &locators)
                .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_SELECT_ENTRYPOINT_INPUTS => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut encoded = b"ECI1".to_vec();
            encoded.extend_from_slice(&0u32.to_le_bytes());
            let mut selected = 0u32;
            for index in 0..count {
                let locator = reader.string().map_err(|e| e.abi_code())?;
                if let Some(direct) = crate::source_entrypoints::candidate(locator) {
                    encoded.extend_from_slice(&(index as u32).to_le_bytes());
                    encoded.extend_from_slice(&u32::from(direct).to_le_bytes());
                    selected += 1;
                }
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            encoded[4..8].copy_from_slice(&selected.to_le_bytes());
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_DETECT_LANGUAGE_INVENTORY => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut applicable = false;
            for _ in 0..count {
                let locator = reader.string().map_err(|e| e.abi_code())?;
                applicable |= crate::source_language::language(locator).is_some();
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = vec![b'S', b'L', b'D', b'1', u8::from(applicable)];
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_LANGUAGE_INVENTORY => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let scope = reader.string().map_err(|e| e.abi_code())?;
            let provider = reader.string().map_err(|e| e.abi_code())?;
            let version = reader.string().map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 100_000 || count > reader.rest() / 16 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut inputs = Vec::with_capacity(count);
            for _ in 0..count {
                inputs.push(crate::source_language::Input {
                    locator: reader.string().map_err(|e| e.abi_code())?,
                    algorithm: reader.string().map_err(|e| e.abi_code())?,
                    value: reader.string().map_err(|e| e.abi_code())?,
                    digest_json: reader.string().map_err(|e| e.abi_code())?,
                });
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = crate::source_language::project(scope, provider, version, &inputs)
                .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_SCAN_LANGUAGE_IMPORTS => {
            let language = reader.string().map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            if handle != INVALID_HANDLE || reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let scanned =
                crate::language_imports::scan(source, language).map_err(|e| e.abi_code())?;
            let needed = scanned
                .specifiers
                .iter()
                .try_fold(12usize, |n, s| n.checked_add(4)?.checked_add(s.len()))
                .ok_or(ComposeError::Limit.abi_code())?;
            if needed > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut encoded = Vec::with_capacity(needed);
            encoded.extend_from_slice(b"LIS1");
            encoded.extend_from_slice(&u32::from(scanned.dynamic).to_le_bytes());
            encoded.extend_from_slice(&(scanned.specifiers.len() as u32).to_le_bytes());
            for specifier in scanned.specifiers {
                encoded.extend_from_slice(&(specifier.len() as u32).to_le_bytes());
                encoded.extend_from_slice(specifier.as_bytes());
            }
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_SCAN_IMPORTS => {
            let source = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            crate::source_pipeline_session::assert_import_session(handle)
                .map_err(pipeline_error_code)?;
            let encoded =
                crate::ecmascript_import_projection::scan(source).map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_IMPORT_INVENTORY => {
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut locators = Vec::new();
            let mut bytes = 0usize;
            for _ in 0..count {
                let value = reader.string().map_err(|e| e.abi_code())?;
                bytes = bytes
                    .checked_add(value.len())
                    .ok_or(ComposeError::Limit.abi_code())?;
                if bytes > 16 * 1024 * 1024 {
                    return Err(ComposeError::Limit.abi_code());
                }
                locators.push(value.to_owned());
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            crate::source_pipeline_session::put_import_inventory(handle, locators)
                .map_err(pipeline_error_code)?;
            Ok(0)
        }
        OP_PROJECT_IMPORTS | OP_PROJECT_LANGUAGE_IMPORTS => {
            let declared_language = if op == OP_PROJECT_LANGUAGE_IMPORTS {
                Some(reader.string().map_err(|e| e.abi_code())?)
            } else {
                None
            };
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope_json = reader.string().map_err(|e| e.abi_code())?;
            let provider_id = reader.string().map_err(|e| e.abi_code())?;
            let provider_version = reader.string().map_err(|e| e.abi_code())?;
            let digest_algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest_value = reader.string().map_err(|e| e.abi_code())?;
            let input_digest_json = reader.string().map_err(|e| e.abi_code())?;
            let input_index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 500_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut specifiers = Vec::new();
            for _ in 0..count {
                specifiers.push(reader.string().map_err(|e| e.abi_code())?);
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let context = crate::ecmascript_import_projection::ImportProjectionContext {
                locator,
                scope_json,
                provider_id,
                provider_version,
                digest_algorithm,
                digest_value,
                input_digest_json,
                input_index,
                remaining,
                specifiers: &specifiers,
            };
            let encoded = if let Some(language) = declared_language {
                crate::source_pipeline_session::project_language_import_compact(
                    handle, language, &context,
                )?
            } else {
                crate::source_pipeline_session::project_import_compact(handle, &context)?
            };
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_REPOSITORY_INVENTORY => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let count = reader.u32().map_err(|e| e.abi_code())? as usize;
            if count > 100_000 || count > reader.rest() / 4 {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut locators = Vec::with_capacity(count);
            for _ in 0..count {
                locators.push(reader.string().map_err(|e| e.abi_code())?);
            }
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded =
                crate::repository_inventory::select(&locators).map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_SELECT_GOVERNANCE | OP_PROJECT_GOVERNANCE => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let profile = reader.u32().map_err(|e| e.abi_code())?;
            if profile > 2 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = if op == OP_SELECT_GOVERNANCE {
                let count = reader.u32().map_err(|e| e.abi_code())? as usize;
                if count > 100_000 || count > reader.rest() / 4 {
                    return Err(ComposeError::Limit.abi_code());
                }
                let mut selected = Vec::new();
                for i in 0..count {
                    let locator = reader.string().map_err(|e| e.abi_code())?;
                    if crate::governance_surfaces::eligible(profile, locator)
                        .map_err(|e| e.abi_code())?
                    {
                        selected.push(i as u32);
                    }
                }
                if reader.rest() != 0 {
                    return Err(ComposeError::Invalid.abi_code());
                }
                let mut bytes = b"GSI1".to_vec();
                bytes.extend_from_slice(&(selected.len() as u32).to_le_bytes());
                for i in selected {
                    bytes.extend_from_slice(&i.to_le_bytes());
                }
                bytes
            } else {
                let locator = reader.string().map_err(|e| e.abi_code())?;
                let scope_json = reader.string().map_err(|e| e.abi_code())?;
                let provider_id = reader.string().map_err(|e| e.abi_code())?;
                let provider_version = reader.string().map_err(|e| e.abi_code())?;
                let digest_algorithm = reader.string().map_err(|e| e.abi_code())?;
                let digest_value = reader.string().map_err(|e| e.abi_code())?;
                let input_digest_json = reader.string().map_err(|e| e.abi_code())?;
                let input_index = reader.u32().map_err(|e| e.abi_code())?;
                let remaining = reader.u32().map_err(|e| e.abi_code())?;
                if reader.rest() != 0 {
                    return Err(ComposeError::Invalid.abi_code());
                }
                crate::governance_surfaces::project(
                    profile,
                    &crate::ecmascript_import_projection::ImportProjectionContext {
                        locator,
                        scope_json,
                        provider_id,
                        provider_version,
                        digest_algorithm,
                        digest_value,
                        input_digest_json,
                        input_index,
                        remaining,
                        specifiers: &[],
                    },
                )
                .map_err(|e| e.abi_code())?
            };
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PARSE_BUILD | OP_SELECT_BUILD | OP_PROJECT_BUILD => {
            if handle != INVALID_HANDLE {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = if op == OP_PARSE_BUILD {
                let locator = reader.string().map_err(|e| e.abi_code())?;
                let source = reader.string().map_err(|e| e.abi_code())?;
                if reader.rest() != 0 {
                    return Err(ComposeError::Invalid.abi_code());
                }
                crate::build_topology::scan(locator, source).map_err(|e| e.abi_code())?
            } else if op == OP_SELECT_BUILD {
                let count = reader.u32().map_err(|e| e.abi_code())? as usize;
                if count > 100_000 || count > reader.rest() / 4 {
                    return Err(ComposeError::Limit.abi_code());
                }
                let mut rows = Vec::new();
                for i in 0..count {
                    let locator = reader.string().map_err(|e| e.abi_code())?;
                    let kind = crate::build_topology::kind(locator);
                    if kind != 0 {
                        rows.push((i as u32, kind));
                    }
                }
                if reader.rest() != 0 {
                    return Err(ComposeError::Invalid.abi_code());
                }
                let mut bytes = b"BSI1".to_vec();
                bytes.extend_from_slice(&(rows.len() as u32).to_le_bytes());
                for (i, kind) in rows {
                    bytes.extend_from_slice(&i.to_le_bytes());
                    bytes.extend_from_slice(&kind.to_le_bytes());
                }
                bytes
            } else {
                let n = reader.u32().map_err(|e| e.abi_code())? as usize;
                if n > MAX_COMPACT_INPUT_BYTES {
                    return Err(ComposeError::Limit.abi_code());
                }
                let document = reader.bytes(n).map_err(|e| e.abi_code())?;
                let count = reader.u32().map_err(|e| e.abi_code())? as usize;
                if count > 100_000 || count > reader.rest() / 4 {
                    return Err(ComposeError::Limit.abi_code());
                }
                let mut order = Vec::with_capacity(count);
                for _ in 0..count {
                    order.push(reader.u32().map_err(|e| e.abi_code())?);
                }
                let locator = reader.string().map_err(|e| e.abi_code())?;
                let scope_json = reader.string().map_err(|e| e.abi_code())?;
                let provider_id = reader.string().map_err(|e| e.abi_code())?;
                let provider_version = reader.string().map_err(|e| e.abi_code())?;
                let digest_algorithm = reader.string().map_err(|e| e.abi_code())?;
                let digest_value = reader.string().map_err(|e| e.abi_code())?;
                let input_digest_json = reader.string().map_err(|e| e.abi_code())?;
                let input_index = reader.u32().map_err(|e| e.abi_code())?;
                let remaining = reader.u32().map_err(|e| e.abi_code())?;
                if reader.rest() != 0 {
                    return Err(ComposeError::Invalid.abi_code());
                }
                crate::build_topology::project(
                    document,
                    &order,
                    &crate::ecmascript_import_projection::ImportProjectionContext {
                        locator,
                        scope_json,
                        provider_id,
                        provider_version,
                        digest_algorithm,
                        digest_value,
                        input_digest_json,
                        input_index,
                        remaining,
                        specifiers: &[],
                    },
                )
                .map_err(|e| e.abi_code())?
            };
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PROJECT_ROUTES | OP_PROJECT_ENTRYPOINT => {
            let source = reader.string().map_err(|e| e.abi_code())?;
            let extension = reader.string().map_err(|e| e.abi_code())?;
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let scope_json = reader.string().map_err(|e| e.abi_code())?;
            let provider_id = reader.string().map_err(|e| e.abi_code())?;
            let provider_version = reader.string().map_err(|e| e.abi_code())?;
            let digest_algorithm = reader.string().map_err(|e| e.abi_code())?;
            let digest_value = reader.string().map_err(|e| e.abi_code())?;
            let input_digest_json = reader.string().map_err(|e| e.abi_code())?;
            let input_index = reader.u32().map_err(|e| e.abi_code())?;
            let remaining = reader.u32().map_err(|e| e.abi_code())?;
            if handle != INVALID_HANDLE || reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let encoded = if op == OP_PROJECT_ENTRYPOINT {
                if !extension.is_empty() || remaining != 1 {
                    return Err(ComposeError::Invalid.abi_code());
                }
                crate::source_entrypoints::project(
                    source,
                    &crate::ecmascript_import_projection::ImportProjectionContext {
                        locator,
                        scope_json,
                        provider_id,
                        provider_version,
                        digest_algorithm,
                        digest_value,
                        input_digest_json,
                        input_index,
                        remaining,
                        specifiers: &[],
                    },
                )
            } else {
                crate::repository_routes_projection::project(
                    &crate::repository_routes_projection::RouteProjectionContext {
                        source,
                        extension,
                        locator,
                        scope_json,
                        provider_id,
                        provider_version,
                        digest_algorithm,
                        digest_value,
                        input_digest_json,
                        input_index,
                        remaining,
                    },
                )
            }
            .map_err(|e| e.abi_code())?;
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        OP_PUT => {
            let digest = reader.string().map_err(|e| e.abi_code())?;
            let language = language_from_code(reader.u32().map_err(|e| e.abi_code())?)
                .map_err(|e| e.abi_code())?;
            let source = reader.string().map_err(|e| e.abi_code())?;
            let include_compiler_aliases = match reader.rest() {
                0 => false,
                4 if reader.u32().map_err(|error| error.abi_code())? == 1 => true,
                _ => return Err(ComposeError::Invalid.abi_code()),
            };
            put_analysis_with_aliases(handle, digest, language, source, include_compiler_aliases)
                .map_err(pipeline_error_code)?;
            Ok(0)
        }
        OP_BIND => {
            let locator = reader.string().map_err(|e| e.abi_code())?;
            let content_digest_hex = reader.string().map_err(|e| e.abi_code())?.to_owned();
            let scope_json = reader.string().map_err(|e| e.abi_code())?.to_owned();
            let provider_id = reader.string().map_err(|e| e.abi_code())?.to_owned();
            let provider_version = reader.string().map_err(|e| e.abi_code())?.to_owned();
            let input_index = reader.u32().map_err(|e| e.abi_code())?;
            let digest_algorithm = reader.string().map_err(|e| e.abi_code())?.to_owned();
            let digest_value = reader.string().map_err(|e| e.abi_code())?.to_owned();
            let input_digest_json = reader.string().map_err(|e| e.abi_code())?.to_owned();
            let language = language_from_code(reader.u32().map_err(|e| e.abi_code())?)
                .map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            bind_locator(
                handle,
                locator,
                PipelineLocatorBinding {
                    content_digest_hex,
                    language,
                    scope_json,
                    provider_id,
                    provider_version,
                    input_index,
                    digest_algorithm,
                    digest_value,
                    input_digest_json,
                },
            )
            .map_err(pipeline_error_code)?;
            Ok(0)
        }
        OP_FINALIZE => {
            let configs = if reader.rest() == 0 {
                Vec::new()
            } else {
                if reader.rest() > 2 * 1024 * 1024 {
                    return Err(ComposeError::Limit.abi_code());
                }
                let value = reader.string().map_err(|e| e.abi_code())?;
                let configs: Vec<(String, serde_json::Value)> =
                    serde_json::from_str(value).map_err(|_| ComposeError::Invalid.abi_code())?;
                if configs.len() > 1024 || reader.rest() != 0 {
                    return Err(ComposeError::Invalid.abi_code());
                }
                configs
            };
            let aliases = crate::module_resolution::CompilerAliases::from_configs(configs);
            finalize_indexes_with_aliases(handle, &aliases).map_err(pipeline_error_code)?;
            Ok(0)
        }
        OP_PROJECT => {
            let locator = reader.string().map_err(|e| e.abi_code())?;
            if reader.rest() != 0 {
                return Err(ComposeError::Invalid.abi_code());
            }
            let prior = output_session_handle();
            if prior != SOURCE_PIPELINE_INVALID_SESSION {
                let _ = release_output_session(prior);
            }
            let (compact, ids, tel) =
                project_locator_compact(handle, locator).map_err(pipeline_error_code)?;
            // SP7R: SP6R followed by bounded-analysis truncation evidence.
            // magic | fact_count | fact_ids… | compact_len | compact | specifiers
            // Empty fact sets are valid (no declarations/exports/calls).
            let specifiers =
                module_specifiers_for_locator(handle, locator).map_err(pipeline_error_code)?;
            let mut needed = 60usize
                .checked_add(compact.len())
                .ok_or(ComposeError::Limit.abi_code())?;
            for value in ids.iter().chain(specifiers.iter().flatten()) {
                if value.len() > MAX_COMPACT_STRING_BYTES {
                    return Err(ComposeError::Limit.abi_code());
                }
                needed = needed
                    .checked_add(4 + value.len())
                    .ok_or(ComposeError::Limit.abi_code())?;
            }
            if needed > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            let mut encoded = Vec::with_capacity(needed);
            encoded.extend_from_slice(b"SP7R");
            for count in [
                tel.discovered_symbols,
                tel.declaration_facts,
                tel.call_facts,
                tel.truncated_calls,
                tel.indexed_symbols,
                u32::from(tel.generated),
                tel.ambiguous_calls,
            ] {
                encoded.extend_from_slice(&count.to_le_bytes());
            }
            encoded.extend_from_slice(&(ids.len() as u32).to_le_bytes());
            for id in &ids {
                let bytes = id.as_bytes();
                if bytes.len() > MAX_COMPACT_STRING_BYTES {
                    return Err(ComposeError::Limit.abi_code());
                }
                encoded.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                encoded.extend_from_slice(bytes);
            }
            encoded.extend_from_slice(&(compact.len() as u32).to_le_bytes());
            encoded.extend_from_slice(&compact);
            match specifiers {
                None => encoded.extend_from_slice(&u32::MAX.to_le_bytes()),
                Some(list) => {
                    encoded.extend_from_slice(&(list.len() as u32).to_le_bytes());
                    for value in list {
                        encoded.extend_from_slice(&(value.len() as u32).to_le_bytes());
                        encoded.extend_from_slice(value.as_bytes());
                    }
                }
            }
            encoded.extend_from_slice(
                &u32::from(
                    computed_module_call_for_locator(handle, locator)
                        .map_err(pipeline_error_code)?,
                )
                .to_le_bytes(),
            );
            encoded.extend_from_slice(&tel.external_calls.to_le_bytes());
            encoded.extend_from_slice(&tel.excluded_calls.to_le_bytes());
            encoded.extend_from_slice(&u32::from(tel.analysis_truncated).to_le_bytes());
            if encoded.len() > MAX_COMPACT_INPUT_BYTES {
                return Err(ComposeError::Limit.abi_code());
            }
            if output.len() < encoded.len() {
                store_output_session(encoded);
                return Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL);
            }
            output[..encoded.len()].copy_from_slice(&encoded);
            Ok(encoded.len() as i32)
        }
        _ => Err(ComposeError::Invalid.abi_code()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sha256::{hex32, Sha256};

    fn digest_of(source: &str) -> String {
        let mut hash = Sha256::new();
        hash.update(source.as_bytes());
        hex32(&hash.finish()).to_string()
    }

    fn write_string(buf: &mut Vec<u8>, value: &str) {
        buf.extend_from_slice(&(value.len() as u32).to_le_bytes());
        buf.extend_from_slice(value.as_bytes());
    }

    // Stateless commands also invalidate the shared retry output. Hold the same
    // lock for the entire request / copy / release sequence in every wire test.
    #[test]
    fn workspace_projection_is_available_as_bounded_stateless_command() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let request_json = r#"{"workspaceId":"ws","providerId":"provider.workspace","providerVersion":"1","scope":{"kind":"workspace","workspaceId":"ws"},"projects":[{"projectIdentity":"project:a","projectScope":{"kind":"project","projectIds":["project:a"]},"generationId":"generation:a","artifactRef":"graphs/a.wgf","membership":"member","digest":{"algorithm":"sha256","value":"0123456789abcdef0123456789abcdef"}}]}"#;
        let mut request = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        for value in [
            SOURCE_PIPELINE_REQUEST_VERSION,
            OP_PROJECT_WORKSPACE_FACTS,
            INVALID_HANDLE,
        ] {
            request.extend_from_slice(&value.to_le_bytes());
        }
        write_string(&mut request, request_json);
        let mut output = vec![0; 16 * 1024];
        let written = execute_command(&request, &mut output).unwrap();
        assert!(written > 0);
        assert_eq!(&output[..4], b"WSF2");
        assert_eq!(u32::from_le_bytes(output[4..8].try_into().unwrap()), 3);

        let mut session_request = request.clone();
        session_request[12..16].copy_from_slice(&1u32.to_le_bytes());
        assert!(execute_command(&session_request, &mut output).is_err());
    }

    #[test]
    fn ecosystem_binary_plan_is_not_decoded_as_utf8() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let source = (0..140)
            .map(|i| format!("package{i}==1.0\n"))
            .collect::<String>();
        let plan = crate::ecosystem_manifest::parse("requirements.txt", source.as_bytes()).unwrap();
        assert!(std::str::from_utf8(&plan).is_err());
        let mut request = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        for word in [
            SOURCE_PIPELINE_REQUEST_VERSION,
            OP_PROJECT_ECOSYSTEM_MANIFEST,
            0,
        ] {
            request.extend_from_slice(&word.to_le_bytes());
        }
        request.extend_from_slice(&(plan.len() as u32).to_le_bytes());
        request.extend_from_slice(&plan);
        let digest = "ab".repeat(32);
        for text in [
            "requirements.txt",
            r#"{"kind":"project"}"#,
            "ecosystem",
            "1",
            "sha256",
            &digest,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
        ] {
            write_string(&mut request, text);
        }
        let dependencies = (0..140).map(|i| format!("package{i}")).collect::<Vec<_>>();
        for word in [0u32, 200_000, dependencies.len() as u32] {
            request.extend_from_slice(&word.to_le_bytes());
        }
        for dep in dependencies {
            write_string(&mut request, &dep);
        }
        let mut output = vec![0; 1024 * 1024];
        let written = execute_command(&request, &mut output).unwrap();
        assert!(written > 0);
        assert_eq!(&output[..4], b"EMR1");
        assert_eq!(u32::from_le_bytes(output[8..12].try_into().unwrap()), 141);
    }

    #[test]
    fn build_commands_validate_handle_framing_and_retry() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut req = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        for n in [SOURCE_PIPELINE_REQUEST_VERSION, OP_PARSE_BUILD, 0] {
            req.extend_from_slice(&n.to_le_bytes());
        }
        write_string(&mut req, "BUILD");
        write_string(&mut req, "cc_library(name='x')");
        assert_eq!(
            execute_command(&req, &mut []),
            Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL)
        );
        let h = output_session_handle();
        let mut bytes = vec![0; output_session_byte_length(h) as usize];
        assert!(copy_output_session(h, &mut bytes).is_ok());
        assert!(bytes.starts_with(b"BTD1"));
        assert_eq!(release_output_session(h), 0);
        for n in 0..req.len() {
            assert!(execute_command(&req[..n], &mut [0; 512]).is_err());
        }
        let mut forged = req.clone();
        forged[12..16].copy_from_slice(&1u32.to_le_bytes());
        assert!(execute_command(&forged, &mut [0; 512]).is_err());
        req.push(0);
        assert!(execute_command(&req, &mut [0; 512]).is_err());
    }
    #[test]
    fn import_inventory_wire_rejects_forged_fields_and_retains_retry_bytes() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut request = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        for word in [
            SOURCE_PIPELINE_REQUEST_VERSION,
            OP_SELECT_IMPORT_INPUTS,
            0,
            1,
            1,
            2,
        ] {
            request.extend_from_slice(&word.to_le_bytes());
        }
        write_string(&mut request, "src/a.rs");
        write_string(&mut request, "README.md");
        let mut out = [0u8; 128];
        let len = execute_command(&request, &mut out).unwrap() as usize;
        assert_eq!(&out[..4], b"PIN1");
        let expected = out[..len].to_vec();
        for end in 0..request.len() {
            assert!(execute_command(&request[..end], &mut out).is_err());
        }
        for (offset, value) in [(12, 1), (16, 3), (20, 2), (24, 100_001)] {
            let mut bad = request.clone();
            bad[offset..offset + 4].copy_from_slice(&u32::to_le_bytes(value));
            assert!(execute_command(&bad, &mut out).is_err());
        }
        let mut bad = request.clone();
        bad.push(0);
        assert!(execute_command(&bad, &mut out).is_err());
        bad = request.clone();
        bad[32] = 0xff;
        assert!(execute_command(&bad, &mut out).is_err());
        assert_eq!(
            execute_command(&request, &mut []),
            Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL)
        );
        let handle = output_session_handle();
        assert_eq!(copy_output_session(handle, &mut out), Ok(len));
        assert_eq!(&out[..len], expected);
        assert_eq!(release_output_session(handle), 0);
    }

    #[test]
    fn inventory_classifier_commands_validate_and_retry_without_projection() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for op in [OP_DETECT_LANGUAGE_INVENTORY, OP_SELECT_ENTRYPOINT_INPUTS] {
            let mut request = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
            for word in [SOURCE_PIPELINE_REQUEST_VERSION, op, 0, 4] {
                request.extend_from_slice(&word.to_le_bytes());
            }
            for locator in ["README.md", "src/main.RS", "binary.MLAPP", ".rs"] {
                write_string(&mut request, locator);
            }
            let mut output = [0u8; 64];
            let length = execute_command(&request, &mut output).unwrap() as usize;
            if op == OP_DETECT_LANGUAGE_INVENTORY {
                assert_eq!(&output[..length], b"SLD1\x01");
            } else {
                assert_eq!(&output[..4], b"ECI1");
                let words: Vec<u32> = output[4..length]
                    .chunks_exact(4)
                    .map(|s| u32::from_le_bytes(s.try_into().unwrap()))
                    .collect();
                assert_eq!(words, [2, 1, 0, 2, 1]);
            }
            let expected = output[..length].to_vec();
            for end in 0..request.len() {
                assert!(execute_command(&request[..end], &mut output).is_err());
            }
            let mut bad = request.clone();
            bad.push(0);
            assert!(execute_command(&bad, &mut output).is_err());
            bad = request.clone();
            bad[12..16].copy_from_slice(&1u32.to_le_bytes());
            assert!(execute_command(&bad, &mut output).is_err());
            bad = request.clone();
            bad[16..20].copy_from_slice(&100_001u32.to_le_bytes());
            assert!(execute_command(&bad, &mut output).is_err());
            bad = request.clone();
            bad[24] = 0xff;
            assert!(execute_command(&bad, &mut output).is_err());
            assert_eq!(
                execute_command(&request, &mut []),
                Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL)
            );
            let handle = output_session_handle();
            assert_ne!(handle, 0);
            assert_eq!(copy_output_session(handle, &mut output), Ok(length));
            assert_eq!(&output[..length], expected);
            assert_eq!(release_output_session(handle), 0);
        }
    }

    #[test]
    fn language_scan_wire_rejects_truncation_unknown_language_handle_and_trailing() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut request = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        for word in [SOURCE_PIPELINE_REQUEST_VERSION, OP_SCAN_LANGUAGE_IMPORTS, 0] {
            request.extend_from_slice(&word.to_le_bytes());
        }
        write_string(&mut request, "python");
        write_string(&mut request, "import os\n");
        let mut output = [0u8; 64];
        assert_eq!(execute_command(&request, &mut output), Ok(18));
        assert_eq!(&output[..4], b"LIS1");
        for end in 0..request.len() {
            assert!(execute_command(&request[..end], &mut output).is_err());
        }
        let mut bad = request.clone();
        bad.push(0);
        assert!(execute_command(&bad, &mut output).is_err());
        bad = request.clone();
        bad[12..16].copy_from_slice(&1u32.to_le_bytes());
        assert!(execute_command(&bad, &mut output).is_err());
        bad = request.clone();
        bad[20..26].copy_from_slice(b"future");
        assert!(execute_command(&bad, &mut output).is_err());
        bad = request.clone();
        bad[30] = 0xff;
        assert!(execute_command(&bad, &mut output).is_err());
        assert_eq!(
            execute_command(&request, &mut []),
            Err(SOURCE_PIPELINE_OUTPUT_TOO_SMALL)
        );
        let handle = output_session_handle();
        assert_ne!(handle, 0);
        assert_eq!(copy_output_session(handle, &mut output), Ok(18));
        assert_eq!(release_output_session(handle), 0);
    }

    #[test]
    fn wire_put_bind_finalize_project_roundtrip() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        release_all_sessions();
        let handle = open_session();
        let source = "export function alpha() {}\n";
        let digest = digest_of(source);
        let mut put = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        put.extend_from_slice(&SOURCE_PIPELINE_REQUEST_VERSION.to_le_bytes());
        put.extend_from_slice(&OP_PUT.to_le_bytes());
        put.extend_from_slice(&handle.to_le_bytes());
        write_string(&mut put, &digest);
        put.extend_from_slice(&0u32.to_le_bytes());
        write_string(&mut put, source);
        let mut out = [0u8; 8];
        assert_eq!(execute_command(&put, &mut out).unwrap(), 0);

        let mut bind = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        bind.extend_from_slice(&SOURCE_PIPELINE_REQUEST_VERSION.to_le_bytes());
        bind.extend_from_slice(&OP_BIND.to_le_bytes());
        bind.extend_from_slice(&handle.to_le_bytes());
        write_string(&mut bind, "src/a.ts");
        write_string(&mut bind, &digest);
        write_string(&mut bind, r#"{"kind":"project","projectIds":["demo"]}"#);
        write_string(&mut bind, "workspai.graph.provider.source-declarations");
        write_string(&mut bind, "0.1.0-candidate");
        bind.extend_from_slice(&0u32.to_le_bytes());
        write_string(&mut bind, "sha256");
        write_string(&mut bind, &digest);
        write_string(
            &mut bind,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
        );
        assert!(execute_command(&bind, &mut out).is_err()); // missing language
        bind.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(execute_command(&bind, &mut out).unwrap(), 0);

        let mut fin = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        fin.extend_from_slice(&SOURCE_PIPELINE_REQUEST_VERSION.to_le_bytes());
        fin.extend_from_slice(&OP_FINALIZE.to_le_bytes());
        fin.extend_from_slice(&handle.to_le_bytes());
        assert_eq!(execute_command(&fin, &mut out).unwrap(), 0);

        let mut project = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        project.extend_from_slice(&SOURCE_PIPELINE_REQUEST_VERSION.to_le_bytes());
        project.extend_from_slice(&OP_PROJECT.to_le_bytes());
        project.extend_from_slice(&handle.to_le_bytes());
        write_string(&mut project, "src/a.ts");
        let mut compact = vec![0u8; 64 * 1024];
        let written = execute_command(&project, &mut compact).unwrap();
        assert!(written > 0);
        assert!(compact[..written as usize].starts_with(b"SP7R"));
        assert_eq!(release_session(handle), 0);
    }

    #[test]
    fn openapi_parse_project_wire_roundtrip() {
        let _guard = crate::source_pipeline_session::TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let source = b"openapi: 3.0.3\ninfo:\n  title: Catalog\npaths:\n  /items:\n    get:\n      operationId: listItems\ncomponents:\n  schemas:\n    Item:\n      type: object\n";
        let mut parse = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        for word in [
            SOURCE_PIPELINE_REQUEST_VERSION,
            OP_PARSE_OPENAPI_CONTRACT,
            0,
        ] {
            parse.extend_from_slice(&word.to_le_bytes());
        }
        write_string(&mut parse, "openapi.yaml");
        write_string(&mut parse, std::str::from_utf8(source).unwrap());
        let mut plan_out = vec![0u8; 1024 * 1024];
        let plan_len = execute_command(&parse, &mut plan_out).unwrap() as usize;
        let plan = plan_out[..plan_len].to_vec();

        let digest = "ab".repeat(32);
        let mut project = SOURCE_PIPELINE_REQUEST_MAGIC.to_vec();
        for word in [
            SOURCE_PIPELINE_REQUEST_VERSION,
            OP_PROJECT_OPENAPI_CONTRACT,
            0,
        ] {
            project.extend_from_slice(&word.to_le_bytes());
        }
        project.extend_from_slice(&(plan.len() as u32).to_le_bytes());
        project.extend_from_slice(&plan);
        write_string(&mut project, "openapi.yaml");
        write_string(
            &mut project,
            r#"{"kind":"project","projectIds":["project:delivery-fixture"]}"#,
        );
        write_string(&mut project, "workspai.graph.provider.openapi-contracts");
        write_string(&mut project, "0.1.0-candidate");
        write_string(&mut project, "sha256");
        write_string(&mut project, &digest);
        write_string(
            &mut project,
            &format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#),
        );
        project.extend_from_slice(&0u32.to_le_bytes());
        project.extend_from_slice(&250_000u32.to_le_bytes());
        project.extend_from_slice(&3u32.to_le_bytes());
        for key in ["/items", "get", "Item"] {
            write_string(&mut project, key);
        }
        let mut output = vec![0u8; 1024 * 1024];
        let length = execute_command(&project, &mut output).unwrap() as usize;
        assert_eq!(&output[..4], b"OAR1");
        assert!(length > 12);
    }
}
