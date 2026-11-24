//! Bounded batch module locator resolution (Node/Python). Available inventory once;
//! queries return resolved portable locators or empty.

use crate::extract::Language;
use crate::module_resolution::resolve_local_specifier;
use std::collections::HashSet;

pub const MODULE_RESOLVE_BATCH_REQUEST_MAGIC: &[u8; 4] = b"MRBR";
pub const MODULE_RESOLVE_BATCH_RESPONSE_MAGIC: &[u8; 4] = b"MRBB";
pub const MODULE_RESOLVE_BATCH_CONTRACT_VERSION: u32 = 1;
pub const MAX_MODULE_RESOLVE_AVAILABLE: u32 = 65_536;
pub const MAX_MODULE_RESOLVE_QUERIES: u32 = 262_144;
pub const MAX_MODULE_RESOLVE_STRING_BYTES: u32 = 4096;
pub const MAX_MODULE_RESOLVE_TOTAL_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ModuleResolveWireError {
    InputTooSmall,
    MagicInvalid,
    VersionInvalid,
    AvailableCountInvalid,
    QueryCountInvalid,
    TotalBytesInvalid,
    TrailingBytes,
    Truncated,
    StringTooLarge,
    InvalidUtf8,
    LanguageInvalid,
    OutputTooSmall,
}

impl ModuleResolveWireError {
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::InputTooSmall => -50,
            Self::MagicInvalid => -51,
            Self::VersionInvalid => -52,
            Self::AvailableCountInvalid => -53,
            Self::QueryCountInvalid => -54,
            Self::TotalBytesInvalid => -55,
            Self::TrailingBytes => -56,
            Self::Truncated => -57,
            Self::StringTooLarge => -58,
            Self::InvalidUtf8 => -59,
            Self::LanguageInvalid => -60,
            Self::OutputTooSmall => -61,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ModuleResolveQuery {
    pub language: Language,
    pub from_locator: String,
    pub specifier: String,
}

fn read_u32_le(bytes: &[u8], at: usize) -> Result<u32, ModuleResolveWireError> {
    let chunk = bytes
        .get(at..at + 4)
        .ok_or(ModuleResolveWireError::Truncated)?;
    Ok(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
}

fn read_string<'a>(bytes: &'a [u8], cursor: &mut usize) -> Result<&'a str, ModuleResolveWireError> {
    let len = read_u32_le(bytes, *cursor)? as usize;
    *cursor += 4;
    if len > MAX_MODULE_RESOLVE_STRING_BYTES as usize {
        return Err(ModuleResolveWireError::StringTooLarge);
    }
    let end = cursor
        .checked_add(len)
        .ok_or(ModuleResolveWireError::Truncated)?;
    let slice = bytes
        .get(*cursor..end)
        .ok_or(ModuleResolveWireError::Truncated)?;
    *cursor = end;
    std::str::from_utf8(slice).map_err(|_| ModuleResolveWireError::InvalidUtf8)
}

pub fn decode_module_resolve_batch_request(
    input: &[u8],
) -> Result<(HashSet<String>, Vec<ModuleResolveQuery>), ModuleResolveWireError> {
    if input.len() < 16 {
        return Err(ModuleResolveWireError::InputTooSmall);
    }
    if &input[..4] != MODULE_RESOLVE_BATCH_REQUEST_MAGIC {
        return Err(ModuleResolveWireError::MagicInvalid);
    }
    let version = read_u32_le(input, 4)?;
    if version != MODULE_RESOLVE_BATCH_CONTRACT_VERSION {
        return Err(ModuleResolveWireError::VersionInvalid);
    }
    let available_count = read_u32_le(input, 8)?;
    let query_count = read_u32_le(input, 12)?;
    if available_count > MAX_MODULE_RESOLVE_AVAILABLE {
        return Err(ModuleResolveWireError::AvailableCountInvalid);
    }
    if query_count > MAX_MODULE_RESOLVE_QUERIES {
        return Err(ModuleResolveWireError::QueryCountInvalid);
    }
    if input.len() as u64 > MAX_MODULE_RESOLVE_TOTAL_BYTES {
        return Err(ModuleResolveWireError::TotalBytesInvalid);
    }
    let mut cursor = 16usize;
    let mut available = HashSet::with_capacity(available_count as usize);
    for _ in 0..available_count {
        available.insert(read_string(input, &mut cursor)?.to_owned());
    }
    let mut queries = Vec::with_capacity(query_count as usize);
    for _ in 0..query_count {
        let language_abi = read_u32_le(input, cursor)?;
        cursor += 4;
        let language = Language::from_abi(language_abi)
            .map_err(|_| ModuleResolveWireError::LanguageInvalid)?;
        let from_locator = read_string(input, &mut cursor)?.to_owned();
        let specifier = read_string(input, &mut cursor)?.to_owned();
        queries.push(ModuleResolveQuery {
            language,
            from_locator,
            specifier,
        });
    }
    if cursor != input.len() {
        return Err(ModuleResolveWireError::TrailingBytes);
    }
    Ok((available, queries))
}

pub fn encode_module_resolve_batch_response(
    resolved: &[Option<String>],
) -> Result<Vec<u8>, ModuleResolveWireError> {
    let mut total = 16usize;
    for item in resolved {
        total = total
            .checked_add(5)
            .ok_or(ModuleResolveWireError::TotalBytesInvalid)?;
        if let Some(locator) = item {
            total = total
                .checked_add(locator.len())
                .ok_or(ModuleResolveWireError::TotalBytesInvalid)?;
        }
    }
    if total as u64 > MAX_MODULE_RESOLVE_TOTAL_BYTES {
        return Err(ModuleResolveWireError::TotalBytesInvalid);
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(MODULE_RESOLVE_BATCH_RESPONSE_MAGIC);
    out.extend_from_slice(&MODULE_RESOLVE_BATCH_CONTRACT_VERSION.to_le_bytes());
    out.extend_from_slice(&(resolved.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    for item in resolved {
        match item {
            Some(locator) => {
                if locator.len() > MAX_MODULE_RESOLVE_STRING_BYTES as usize {
                    return Err(ModuleResolveWireError::StringTooLarge);
                }
                out.push(1);
                out.extend_from_slice(&(locator.len() as u32).to_le_bytes());
                out.extend_from_slice(locator.as_bytes());
            }
            None => {
                out.push(0);
                out.extend_from_slice(&0u32.to_le_bytes());
            }
        }
    }
    Ok(out)
}

pub fn execute_module_resolve_batch(input: &[u8]) -> Result<Vec<u8>, ModuleResolveWireError> {
    let (available, queries) = decode_module_resolve_batch_request(input)?;
    let resolved: Vec<Option<String>> = queries
        .into_iter()
        .map(|query| {
            resolve_local_specifier(
                &query.from_locator,
                &query.specifier,
                query.language,
                &available,
            )
        })
        .collect();
    encode_module_resolve_batch_response(&resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_string(out: &mut Vec<u8>, value: &str) {
        out.extend_from_slice(&(value.len() as u32).to_le_bytes());
        out.extend_from_slice(value.as_bytes());
    }

    #[test]
    fn resolves_batch_against_inventory() {
        let mut request = Vec::new();
        request.extend_from_slice(MODULE_RESOLVE_BATCH_REQUEST_MAGIC);
        request.extend_from_slice(&MODULE_RESOLVE_BATCH_CONTRACT_VERSION.to_le_bytes());
        request.extend_from_slice(&2u32.to_le_bytes()); // available
        request.extend_from_slice(&2u32.to_le_bytes()); // queries
        encode_string(&mut request, "src/lib.ts");
        encode_string(&mut request, "src/pkg/index.ts");
        // query 0: node ./lib.js from src/app.ts
        request.extend_from_slice(&Language::Node.abi_code().to_le_bytes());
        encode_string(&mut request, "src/app.ts");
        encode_string(&mut request, "./lib.js");
        // query 1: package specifier → none
        request.extend_from_slice(&Language::Node.abi_code().to_le_bytes());
        encode_string(&mut request, "src/app.ts");
        encode_string(&mut request, "express");

        let response = execute_module_resolve_batch(&request).expect("batch");
        assert_eq!(&response[..4], MODULE_RESOLVE_BATCH_RESPONSE_MAGIC);
        let count = u32::from_le_bytes(response[8..12].try_into().unwrap());
        assert_eq!(count, 2);
        assert_eq!(response[16], 1); // hit
        let len = u32::from_le_bytes(response[17..21].try_into().unwrap()) as usize;
        assert_eq!(&response[21..21 + len], b"src/lib.ts");
        let miss_at = 21 + len;
        assert_eq!(response[miss_at], 0);
    }
}
