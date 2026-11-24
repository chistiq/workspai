//! Versioned bounded batch repository-routes observation (RRBR/RRBB).

use crate::repository_routes::{
    may_contain_route_token, observe_routes, syntax_view, RouteObservation,
};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

pub const ROUTES_BATCH_REQUEST_MAGIC: &[u8; 4] = b"RRBR";
pub const ROUTES_BATCH_RESPONSE_MAGIC: &[u8; 4] = b"RRBB";
pub const ROUTES_BATCH_CONTRACT_VERSION: u32 = 1;
pub const MAX_ROUTES_BATCH_ITEMS: u32 = 512;
pub const MAX_ROUTES_BATCH_TOTAL_SOURCE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_ROUTES_BATCH_TOTAL_OUTPUT_BYTES: u64 = 8 * 1024 * 1024;

const REQUEST_HEADER_BYTES: usize = 16;
const ITEM_DESCRIPTOR_BYTES: usize = 12;
const RESPONSE_HEADER_BYTES: usize = 16;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WireError {
    InputTooSmall,
    MagicInvalid,
    VersionInvalid,
    ItemCountInvalid,
    TotalSourceBytesInvalid,
    TrailingBytes,
    TableTruncated,
    OffsetOverflow,
    LengthOverflow,
    RangeOutOfBounds,
    RangeOverlap,
    TotalOutputTooLarge,
    OutputTooSmall,
    ExtensionInvalid,
    InvalidUtf8,
}

impl WireError {
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::InputTooSmall => -70,
            Self::MagicInvalid => -71,
            Self::VersionInvalid => -72,
            Self::ItemCountInvalid => -73,
            Self::TotalSourceBytesInvalid => -74,
            Self::TrailingBytes => -75,
            Self::TableTruncated => -76,
            Self::OffsetOverflow => -77,
            Self::LengthOverflow => -78,
            Self::RangeOutOfBounds => -79,
            Self::RangeOverlap => -80,
            Self::TotalOutputTooLarge => -81,
            Self::OutputTooSmall => -82,
            Self::ExtensionInvalid => -83,
            Self::InvalidUtf8 => -84,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ExtensionCode(u32);

impl ExtensionCode {
    pub fn as_extension(self) -> Option<&'static str> {
        Some(match self.0 {
            1 => ".ts",
            2 => ".tsx",
            3 => ".js",
            4 => ".jsx",
            5 => ".mjs",
            6 => ".cjs",
            7 => ".mts",
            8 => ".cts",
            9 => ".py",
            10 => ".go",
            11 => ".java",
            12 => ".cs",
            13 => ".ex",
            14 => ".exs",
            15 => ".kt",
            16 => ".kts",
            _ => return None,
        })
    }

    pub fn from_extension(ext: &str) -> Option<u32> {
        Some(match ext {
            ".ts" => 1,
            ".tsx" => 2,
            ".js" => 3,
            ".jsx" => 4,
            ".mjs" => 5,
            ".cjs" => 6,
            ".mts" => 7,
            ".cts" => 8,
            ".py" => 9,
            ".go" => 10,
            ".java" => 11,
            ".cs" => 12,
            ".ex" => 13,
            ".exs" => 14,
            ".kt" => 15,
            ".kts" => 16,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct RoutesBatchItemSpec {
    pub extension_code: u32,
    pub offset: u32,
    pub length: u32,
}

pub struct RoutesBatchRequestView<'a> {
    pub items: Vec<RoutesBatchItemSpec>,
    pub source_blob: &'a [u8],
}

struct OwnedBytes {
    active_handle: u32,
    bytes: Vec<u8>,
}

static SESSION_GENERATION: AtomicU32 = AtomicU32::new(0);
static ROUTES_BATCH_SESSION: Mutex<Option<OwnedBytes>> = Mutex::new(None);

pub const INVALID_SESSION_HANDLE: u32 = 0;

fn next_handle() -> u32 {
    let next = SESSION_GENERATION
        .fetch_add(1, Ordering::Relaxed)
        .wrapping_add(1);
    if next == INVALID_SESSION_HANDLE {
        next.wrapping_add(1)
    } else {
        next
    }
}

#[allow(dead_code)] // WASM overflow path / host copy helpers
pub fn store_routes_batch_session(bytes: Vec<u8>) -> u32 {
    let handle = next_handle();
    if let Ok(mut slot) = ROUTES_BATCH_SESSION.lock() {
        *slot = Some(OwnedBytes {
            active_handle: handle,
            bytes,
        });
    }
    handle
}

pub fn routes_batch_session_handle() -> u32 {
    ROUTES_BATCH_SESSION
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|s| s.active_handle))
        .unwrap_or(INVALID_SESSION_HANDLE)
}

#[allow(dead_code)]
pub fn routes_batch_session_byte_length(handle: u32) -> u32 {
    let Ok(guard) = ROUTES_BATCH_SESSION.lock() else {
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

#[allow(dead_code)]
pub fn copy_routes_batch_session(handle: u32, output: &mut [u8]) -> Result<usize, i32> {
    let Ok(guard) = ROUTES_BATCH_SESSION.lock() else {
        return Err(WireError::OutputTooSmall.abi_code());
    };
    let Some(session) = guard.as_ref() else {
        return Err(WireError::OutputTooSmall.abi_code());
    };
    if handle == INVALID_SESSION_HANDLE || session.active_handle != handle {
        return Err(WireError::OutputTooSmall.abi_code());
    }
    if output.len() < session.bytes.len() {
        return Err(WireError::OutputTooSmall.abi_code());
    }
    output[..session.bytes.len()].copy_from_slice(&session.bytes);
    Ok(session.bytes.len())
}

pub fn release_routes_batch_session(handle: u32) -> i32 {
    let Ok(mut guard) = ROUTES_BATCH_SESSION.lock() else {
        return -1;
    };
    let Some(session) = guard.as_ref() else {
        return -1;
    };
    if handle == INVALID_SESSION_HANDLE || session.active_handle != handle {
        return -1;
    }
    *guard = None;
    0
}

fn read_u32_le(bytes: &[u8], at: usize) -> Result<u32, WireError> {
    let chunk = bytes.get(at..at + 4).ok_or(WireError::TableTruncated)?;
    Ok(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
}

pub fn decode_routes_batch_request(input: &[u8]) -> Result<RoutesBatchRequestView<'_>, WireError> {
    if input.len() < REQUEST_HEADER_BYTES {
        return Err(WireError::InputTooSmall);
    }
    if &input[..4] != ROUTES_BATCH_REQUEST_MAGIC {
        return Err(WireError::MagicInvalid);
    }
    let version = read_u32_le(input, 4)?;
    if version != ROUTES_BATCH_CONTRACT_VERSION {
        return Err(WireError::VersionInvalid);
    }
    let item_count = read_u32_le(input, 8)?;
    if item_count == 0 || item_count > MAX_ROUTES_BATCH_ITEMS {
        return Err(WireError::ItemCountInvalid);
    }
    let total_source = read_u32_le(input, 12)? as u64;
    if total_source > MAX_ROUTES_BATCH_TOTAL_SOURCE_BYTES {
        return Err(WireError::TotalSourceBytesInvalid);
    }
    let table_bytes = (item_count as u64)
        .checked_mul(ITEM_DESCRIPTOR_BYTES as u64)
        .ok_or(WireError::OffsetOverflow)?;
    let header_end = (REQUEST_HEADER_BYTES as u64)
        .checked_add(table_bytes)
        .ok_or(WireError::OffsetOverflow)? as usize;
    let expected_len = header_end
        .checked_add(total_source as usize)
        .ok_or(WireError::LengthOverflow)?;
    if input.len() < expected_len {
        return Err(WireError::TableTruncated);
    }
    if input.len() > expected_len {
        return Err(WireError::TrailingBytes);
    }
    let source_blob = &input[header_end..expected_len];
    let mut items = Vec::with_capacity(item_count as usize);
    let mut occupied: Vec<(u32, u32)> = Vec::new();
    for index in 0..item_count {
        let base = REQUEST_HEADER_BYTES + (index as usize) * ITEM_DESCRIPTOR_BYTES;
        let extension_code = read_u32_le(input, base)?;
        if ExtensionCode(extension_code).as_extension().is_none() {
            return Err(WireError::ExtensionInvalid);
        }
        let offset = read_u32_le(input, base + 4)?;
        let length = read_u32_le(input, base + 8)?;
        let end = (offset as u64)
            .checked_add(length as u64)
            .ok_or(WireError::OffsetOverflow)?;
        if end > total_source {
            return Err(WireError::RangeOutOfBounds);
        }
        occupied.push((offset, length));
        items.push(RoutesBatchItemSpec {
            extension_code,
            offset,
            length,
        });
    }
    occupied.sort_by_key(|(start, _)| *start);
    for pair in occupied.windows(2) {
        let (a_start, a_len) = pair[0];
        let (b_start, _) = pair[1];
        let a_end = (a_start as u64).saturating_add(a_len as u64);
        if (b_start as u64) < a_end {
            return Err(WireError::RangeOverlap);
        }
    }
    Ok(RoutesBatchRequestView { items, source_blob })
}

fn encode_item_body(status: i32, observation: &RouteObservation) -> Result<Vec<u8>, WireError> {
    let mut needed = 20usize;
    for route in &observation.routes {
        needed = needed
            .checked_add(8)
            .and_then(|n| n.checked_add(route.method.len()))
            .and_then(|n| n.checked_add(route.path.len()))
            .ok_or(WireError::TotalOutputTooLarge)?;
    }
    if needed as u64 > MAX_ROUTES_BATCH_TOTAL_OUTPUT_BYTES {
        return Err(WireError::TotalOutputTooLarge);
    }
    let mut out = Vec::with_capacity(needed);
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&observation.proven_dynamic.to_le_bytes());
    out.extend_from_slice(&observation.unproven_route_shaped.to_le_bytes());
    out.extend_from_slice(&observation.extra_candidates.to_le_bytes());
    out.extend_from_slice(&(observation.routes.len() as u32).to_le_bytes());
    for route in &observation.routes {
        let method = route.method.as_bytes();
        let path = route.path.as_bytes();
        out.extend_from_slice(&(method.len() as u32).to_le_bytes());
        out.extend_from_slice(method);
        out.extend_from_slice(&(path.len() as u32).to_le_bytes());
        out.extend_from_slice(path);
    }
    Ok(out)
}

fn encode_routes_batch_response(bodies: &[Vec<u8>]) -> Result<Vec<u8>, WireError> {
    let item_count = bodies.len();
    if item_count == 0 || item_count > MAX_ROUTES_BATCH_ITEMS as usize {
        return Err(WireError::ItemCountInvalid);
    }
    let mut payload: u64 = 0;
    for body in bodies {
        payload = payload
            .checked_add(body.len() as u64)
            .ok_or(WireError::TotalOutputTooLarge)?;
    }
    let total = (RESPONSE_HEADER_BYTES as u64)
        .checked_add(payload)
        .ok_or(WireError::TotalOutputTooLarge)?;
    if total > MAX_ROUTES_BATCH_TOTAL_OUTPUT_BYTES {
        return Err(WireError::TotalOutputTooLarge);
    }
    let mut out = Vec::with_capacity(total as usize);
    out.extend_from_slice(ROUTES_BATCH_RESPONSE_MAGIC);
    out.extend_from_slice(&ROUTES_BATCH_CONTRACT_VERSION.to_le_bytes());
    out.extend_from_slice(&(item_count as u32).to_le_bytes());
    out.extend_from_slice(&(total as u32).to_le_bytes());
    for body in bodies {
        out.extend_from_slice(body);
    }
    Ok(out)
}

/// Execute RRBR request: `syntax_view` then `observe_literal_routes` per item.
pub fn execute_routes_batch(input: &[u8]) -> Result<Vec<u8>, WireError> {
    let prior = routes_batch_session_handle();
    if prior != INVALID_SESSION_HANDLE {
        let _ = release_routes_batch_session(prior);
    }
    let request = decode_routes_batch_request(input)?;
    let mut bodies = Vec::with_capacity(request.items.len());
    for item in &request.items {
        let start = item.offset as usize;
        let end = start.saturating_add(item.length as usize);
        let slice = request.source_blob.get(start..end).unwrap_or(&[]);
        let source = match std::str::from_utf8(slice) {
            Ok(text) => text,
            Err(_) => {
                let empty = RouteObservation {
                    routes: Vec::new(),
                    proven_dynamic: 0,
                    unproven_route_shaped: 0,
                    extra_candidates: 0,
                };
                bodies.push(encode_item_body(WireError::InvalidUtf8.abi_code(), &empty)?);
                continue;
            }
        };
        let ext = ExtensionCode(item.extension_code)
            .as_extension()
            .ok_or(WireError::ExtensionInvalid)?;
        if !may_contain_route_token(source) {
            let empty = RouteObservation {
                routes: Vec::new(),
                proven_dynamic: 0,
                unproven_route_shaped: 0,
                extra_candidates: 0,
            };
            bodies.push(encode_item_body(0, &empty)?);
            continue;
        }
        let view = syntax_view(source, ext);
        let observation = observe_routes(&view, ext);
        bodies.push(encode_item_body(0, &observation)?);
    }
    encode_routes_batch_response(&bodies)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack_request(items: &[(&str, &str)]) -> Vec<u8> {
        let mut blob = Vec::new();
        let mut table = Vec::new();
        for (ext, source) in items {
            let code = ExtensionCode::from_extension(ext).expect("ext");
            let offset = blob.len() as u32;
            let bytes = source.as_bytes();
            table.push((code, offset, bytes.len() as u32));
            blob.extend_from_slice(bytes);
        }
        let item_count = items.len() as u32;
        let mut out = Vec::new();
        out.extend_from_slice(ROUTES_BATCH_REQUEST_MAGIC);
        out.extend_from_slice(&ROUTES_BATCH_CONTRACT_VERSION.to_le_bytes());
        out.extend_from_slice(&item_count.to_le_bytes());
        out.extend_from_slice(&(blob.len() as u32).to_le_bytes());
        for (code, offset, len) in table {
            out.extend_from_slice(&code.to_le_bytes());
            out.extend_from_slice(&offset.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
        }
        out.extend_from_slice(&blob);
        out
    }

    fn read_u32(bytes: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    }

    fn read_i32(bytes: &[u8], at: usize) -> i32 {
        i32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    }

    #[test]
    fn batch_roundtrip_express_snippet() {
        let source =
            "import express from 'express';\nconst app = express();\napp.get('/health', h);\n";
        let request = pack_request(&[(".ts", source)]);
        let response = execute_routes_batch(&request).expect("execute");
        assert_eq!(&response[..4], ROUTES_BATCH_RESPONSE_MAGIC);
        assert_eq!(read_u32(&response, 4), ROUTES_BATCH_CONTRACT_VERSION);
        assert_eq!(read_u32(&response, 8), 1);
        let mut cursor = RESPONSE_HEADER_BYTES;
        let status = read_i32(&response, cursor);
        cursor += 4;
        assert_eq!(status, 0);
        let proven = read_u32(&response, cursor);
        cursor += 4;
        let unproven = read_u32(&response, cursor);
        cursor += 4;
        let extra = read_u32(&response, cursor);
        cursor += 4;
        let route_count = read_u32(&response, cursor);
        cursor += 4;
        assert_eq!((proven, unproven, extra, route_count), (0, 0, 0, 1));
        let method_len = read_u32(&response, cursor) as usize;
        cursor += 4;
        let method = std::str::from_utf8(&response[cursor..cursor + method_len]).unwrap();
        cursor += method_len;
        let path_len = read_u32(&response, cursor) as usize;
        cursor += 4;
        let path = std::str::from_utf8(&response[cursor..cursor + path_len]).unwrap();
        assert_eq!((method, path), ("GET", "/health"));
    }
}
