//! Batch call-target bind wire (interned symbol table + per-query index lists).
//!
//! Mirrors TypeScript resolveCallTarget for product wiring. TS remains fallback
//! when the native method is absent or the batch is rejected.

use crate::structural_call_bind::{resolve_call_target, CallBinding, CallSymbolRef};

pub const CALL_BIND_BATCH_REQUEST_MAGIC: &[u8; 4] = b"CTBR";
pub const CALL_BIND_BATCH_RESPONSE_MAGIC: &[u8; 4] = b"CTBB";
pub const CALL_BIND_BATCH_CONTRACT_VERSION: u32 = 1;
pub const MAX_CALL_BIND_SYMBOLS: u32 = 262_144;
pub const MAX_CALL_BIND_QUERIES: u32 = 262_144;
pub const MAX_CALL_BIND_INDEXES_PER_LIST: u32 = 65_536;
pub const MAX_CALL_BIND_STRING_BYTES: u32 = 4096;
pub const MAX_CALL_BIND_TOTAL_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CallBindWireError {
    InputTooSmall,
    MagicInvalid,
    VersionInvalid,
    SymbolCountInvalid,
    QueryCountInvalid,
    TotalBytesInvalid,
    TrailingBytes,
    Truncated,
    StringTooLarge,
    InvalidUtf8,
    IndexOutOfRange,
    ListTooLarge,
    OutputTooSmall,
}

impl CallBindWireError {
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::InputTooSmall => -70,
            Self::MagicInvalid => -71,
            Self::VersionInvalid => -72,
            Self::SymbolCountInvalid => -73,
            Self::QueryCountInvalid => -74,
            Self::TotalBytesInvalid => -75,
            Self::TrailingBytes => -76,
            Self::Truncated => -77,
            Self::StringTooLarge => -78,
            Self::InvalidUtf8 => -79,
            Self::IndexOutOfRange => -80,
            Self::ListTooLarge => -81,
            Self::OutputTooSmall => -82,
        }
    }
}

#[derive(Clone, Debug)]
pub struct CallBindQuery {
    pub name: String,
    pub local: Vec<u32>,
    pub imported: Vec<u32>,
    pub peers: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallBindResult {
    None,
    Ambiguous,
    Target(CallSymbolRef),
}

pub(crate) fn read_u32_le(bytes: &[u8], at: usize) -> Result<u32, CallBindWireError> {
    let chunk = bytes.get(at..at + 4).ok_or(CallBindWireError::Truncated)?;
    Ok(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
}

pub(crate) fn read_string(bytes: &[u8], cursor: &mut usize) -> Result<String, CallBindWireError> {
    read_string_borrowed(bytes, cursor).map(str::to_owned)
}

pub(crate) fn read_string_borrowed<'a>(
    bytes: &'a [u8],
    cursor: &mut usize,
) -> Result<&'a str, CallBindWireError> {
    let len = read_u32_le(bytes, *cursor)? as usize;
    *cursor += 4;
    if len > MAX_CALL_BIND_STRING_BYTES as usize {
        return Err(CallBindWireError::StringTooLarge);
    }
    let end = cursor
        .checked_add(len)
        .ok_or(CallBindWireError::Truncated)?;
    let slice = bytes
        .get(*cursor..end)
        .ok_or(CallBindWireError::Truncated)?;
    *cursor = end;
    std::str::from_utf8(slice).map_err(|_| CallBindWireError::InvalidUtf8)
}

pub(crate) fn read_index_list(
    bytes: &[u8],
    cursor: &mut usize,
) -> Result<Vec<u32>, CallBindWireError> {
    let count = read_u32_le(bytes, *cursor)?;
    *cursor += 4;
    if count > MAX_CALL_BIND_INDEXES_PER_LIST {
        return Err(CallBindWireError::ListTooLarge);
    }
    let mut out = Vec::with_capacity(count as usize);
    for _ in 0..count {
        out.push(read_u32_le(bytes, *cursor)?);
        *cursor += 4;
    }
    Ok(out)
}

fn write_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn write_string(out: &mut Vec<u8>, value: &str) {
    write_u32(out, value.len() as u32);
    out.extend_from_slice(value.as_bytes());
}

pub(crate) fn read_symbol(
    bytes: &[u8],
    cursor: &mut usize,
) -> Result<CallSymbolRef, CallBindWireError> {
    let locator = read_string(bytes, cursor)?;
    let name = read_string(bytes, cursor)?;
    let detail = read_string(bytes, cursor)?;
    let generated_flag = *bytes.get(*cursor).ok_or(CallBindWireError::Truncated)?;
    *cursor += 1;
    if generated_flag > 1 {
        return Err(CallBindWireError::Truncated);
    }
    Ok(CallSymbolRef {
        locator,
        name,
        detail,
        generated: generated_flag == 1,
    })
}

pub(crate) fn resolve_indexes<'a>(
    table: &'a [CallSymbolRef],
    indexes: &[u32],
) -> Result<Vec<CallSymbolRef>, CallBindWireError> {
    let mut out = Vec::with_capacity(indexes.len());
    for index in indexes {
        let symbol = table
            .get(*index as usize)
            .ok_or(CallBindWireError::IndexOutOfRange)?;
        out.push(symbol.clone());
    }
    Ok(out)
}

pub fn execute_call_bind_batch(input: &[u8]) -> Result<Vec<u8>, CallBindWireError> {
    if input.len() < 16 {
        return Err(CallBindWireError::InputTooSmall);
    }
    if input.len() as u64 > MAX_CALL_BIND_TOTAL_BYTES {
        return Err(CallBindWireError::TotalBytesInvalid);
    }
    if &input[0..4] != CALL_BIND_BATCH_REQUEST_MAGIC {
        return Err(CallBindWireError::MagicInvalid);
    }
    if read_u32_le(input, 4)? == 2 {
        return crate::structural_call_graph::execute_indexed_call_graph(input);
    }
    if read_u32_le(input, 4)? != CALL_BIND_BATCH_CONTRACT_VERSION {
        return Err(CallBindWireError::VersionInvalid);
    }
    let symbol_count = read_u32_le(input, 8)?;
    let query_count = read_u32_le(input, 12)?;
    if symbol_count > MAX_CALL_BIND_SYMBOLS {
        return Err(CallBindWireError::SymbolCountInvalid);
    }
    if query_count > MAX_CALL_BIND_QUERIES {
        return Err(CallBindWireError::QueryCountInvalid);
    }
    let mut cursor = 16;
    let mut symbols = Vec::with_capacity(symbol_count as usize);
    for _ in 0..symbol_count {
        symbols.push(read_symbol(input, &mut cursor)?);
    }
    let mut queries = Vec::with_capacity(query_count as usize);
    for _ in 0..query_count {
        let name = read_string(input, &mut cursor)?;
        let local = read_index_list(input, &mut cursor)?;
        let imported = read_index_list(input, &mut cursor)?;
        let peers = read_index_list(input, &mut cursor)?;
        queries.push(CallBindQuery {
            name,
            local,
            imported,
            peers,
        });
    }
    if cursor != input.len() {
        return Err(CallBindWireError::TrailingBytes);
    }

    let mut results = Vec::with_capacity(queries.len());
    for query in &queries {
        let local = resolve_indexes(&symbols, &query.local)?;
        let imported = resolve_indexes(&symbols, &query.imported)?;
        let peers = resolve_indexes(&symbols, &query.peers)?;
        let binding = resolve_call_target(&query.name, &local, &imported, &peers);
        results.push(match binding {
            None => CallBindResult::None,
            Some(CallBinding::Ambiguous) => CallBindResult::Ambiguous,
            Some(CallBinding::Target(target)) => CallBindResult::Target(target),
        });
    }

    encode_results(results)
}

pub(crate) fn encode_results(results: Vec<CallBindResult>) -> Result<Vec<u8>, CallBindWireError> {
    let mut out = Vec::with_capacity(16 + results.len() * 8);
    out.extend_from_slice(CALL_BIND_BATCH_RESPONSE_MAGIC);
    write_u32(&mut out, CALL_BIND_BATCH_CONTRACT_VERSION);
    write_u32(&mut out, results.len() as u32);
    write_u32(&mut out, 0); // reserved
    for result in results {
        match result {
            CallBindResult::None => out.push(0),
            CallBindResult::Ambiguous => out.push(1),
            CallBindResult::Target(target) => {
                out.push(2);
                write_string(&mut out, &target.locator);
                write_string(&mut out, &target.name);
                write_string(&mut out, &target.detail);
                out.push(if target.generated { 1 } else { 0 });
            }
        }
    }
    if out.len() as u64 > MAX_CALL_BIND_TOTAL_BYTES {
        return Err(CallBindWireError::TotalBytesInvalid);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_string_test(out: &mut Vec<u8>, value: &str) {
        write_u32(out, value.len() as u32);
        out.extend_from_slice(value.as_bytes());
    }

    fn write_symbol(out: &mut Vec<u8>, locator: &str, name: &str, detail: &str, generated: bool) {
        write_string_test(out, locator);
        write_string_test(out, name);
        write_string_test(out, detail);
        out.push(if generated { 1 } else { 0 });
    }

    fn write_indexes(out: &mut Vec<u8>, indexes: &[u32]) {
        write_u32(out, indexes.len() as u32);
        for index in indexes {
            write_u32(out, *index);
        }
    }

    #[test]
    fn batch_local_wins_and_ambiguous() {
        let mut req = Vec::new();
        req.extend_from_slice(CALL_BIND_BATCH_REQUEST_MAGIC);
        write_u32(&mut req, CALL_BIND_BATCH_CONTRACT_VERSION);
        write_u32(&mut req, 3); // symbols
        write_u32(&mut req, 2); // queries
        write_symbol(&mut req, "a.ts", "foo", "function", false);
        write_symbol(&mut req, "b.ts", "foo", "function", false);
        write_symbol(&mut req, "c.ts", "foo", "function", false);
        // query 0: local=[0], imported=[1]
        write_string_test(&mut req, "foo");
        write_indexes(&mut req, &[0]);
        write_indexes(&mut req, &[1]);
        write_indexes(&mut req, &[]);
        // query 1: imported=[1,2] ambiguous
        write_string_test(&mut req, "foo");
        write_indexes(&mut req, &[]);
        write_indexes(&mut req, &[1, 2]);
        write_indexes(&mut req, &[]);

        let response = execute_call_bind_batch(&req).expect("batch");
        assert_eq!(&response[0..4], CALL_BIND_BATCH_RESPONSE_MAGIC);
        assert_eq!(
            read_u32_le(&response, 4).unwrap(),
            CALL_BIND_BATCH_CONTRACT_VERSION
        );
        assert_eq!(read_u32_le(&response, 8).unwrap(), 2);
        let mut cursor = 16;
        assert_eq!(response[cursor], 2); // target
        cursor += 1;
        let loc_len = read_u32_le(&response, cursor).unwrap() as usize;
        cursor += 4 + loc_len;
        let name_len = read_u32_le(&response, cursor).unwrap() as usize;
        cursor += 4 + name_len;
        let detail_len = read_u32_le(&response, cursor).unwrap() as usize;
        cursor += 4 + detail_len + 1; // generated
        assert_eq!(response[cursor], 1); // ambiguous
    }
}
