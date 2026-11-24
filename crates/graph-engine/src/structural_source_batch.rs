//! Versioned bounded batch structural analysis (SSA3 per item, input order preserved).

use crate::extract::Language;
use crate::structural_source::{
    analyze_structural_source_with_code_view, StructuralAnalysis, StructuralError,
    MAX_STRUCTURAL_SOURCE_BYTES, MAX_STRUCTURAL_WIRE_BYTES,
};
use crate::structural_source_ssa3::encode_structural_wire_ssa3_bounded;

pub const STRUCTURAL_BATCH_REQUEST_MAGIC: &[u8; 4] = b"SSBR";
pub const STRUCTURAL_BATCH_RESPONSE_MAGIC: &[u8; 4] = b"SSBB";
pub const STRUCTURAL_BATCH_CONTRACT_VERSION: u32 = 1;
pub const MAX_STRUCTURAL_BATCH_ITEMS: u32 = 512;
pub const MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_STRUCTURAL_BATCH_TOTAL_OUTPUT_BYTES: u64 = 8 * 1024 * 1024;

const REQUEST_HEADER_BYTES: usize = 16;
const ITEM_DESCRIPTOR_BYTES: usize = 12;
const RESPONSE_HEADER_BYTES: usize = 16;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BatchWireError {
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
}

impl BatchWireError {
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::InputTooSmall => -24,
            Self::MagicInvalid => -25,
            Self::VersionInvalid => -37,
            Self::ItemCountInvalid => -27,
            Self::TotalSourceBytesInvalid => -28,
            Self::TrailingBytes => -29,
            Self::TableTruncated => -30,
            Self::OffsetOverflow => -31,
            Self::LengthOverflow => -32,
            Self::RangeOutOfBounds => -33,
            Self::RangeOverlap => -34,
            Self::TotalOutputTooLarge => -35,
            Self::OutputTooSmall => -36,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct BatchItemSpec {
    pub language: Language,
    pub offset: u32,
    pub length: u32,
}

pub struct BatchRequestView<'a> {
    pub items: Vec<BatchItemSpec>,
    pub source_blob: &'a [u8],
}

pub struct BatchItemResult {
    pub status: i32,
    pub wire: Vec<u8>,
}

/// One batch request execution: response wire and analysis count for this request only.
pub struct BatchExecution {
    pub bytes: Vec<u8>,
    pub analysis_invocations: u32,
}

pub struct BatchAnalysis {
    pub results: Vec<BatchItemResult>,
    pub analysis_invocations: u32,
}

fn read_u32_le(bytes: &[u8], at: usize) -> Result<u32, BatchWireError> {
    let chunk = bytes
        .get(at..at + 4)
        .ok_or(BatchWireError::TableTruncated)?;
    Ok(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
}

pub fn decode_batch_request(input: &[u8]) -> Result<BatchRequestView<'_>, BatchWireError> {
    if input.len() < REQUEST_HEADER_BYTES {
        return Err(BatchWireError::InputTooSmall);
    }
    if &input[..4] != STRUCTURAL_BATCH_REQUEST_MAGIC {
        return Err(BatchWireError::MagicInvalid);
    }
    let version = read_u32_le(input, 4)?;
    if version != STRUCTURAL_BATCH_CONTRACT_VERSION {
        return Err(BatchWireError::VersionInvalid);
    }
    let item_count = read_u32_le(input, 8)?;
    if item_count == 0 || item_count > MAX_STRUCTURAL_BATCH_ITEMS {
        return Err(BatchWireError::ItemCountInvalid);
    }
    let total_source = read_u32_le(input, 12)? as u64;
    if total_source > MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES {
        return Err(BatchWireError::TotalSourceBytesInvalid);
    }
    let table_bytes = (item_count as u64)
        .checked_mul(ITEM_DESCRIPTOR_BYTES as u64)
        .ok_or(BatchWireError::OffsetOverflow)?;
    let header_end = (REQUEST_HEADER_BYTES as u64)
        .checked_add(table_bytes)
        .ok_or(BatchWireError::OffsetOverflow)? as usize;
    let expected_len = header_end
        .checked_add(total_source as usize)
        .ok_or(BatchWireError::LengthOverflow)?;
    if input.len() < expected_len {
        return Err(BatchWireError::TableTruncated);
    }
    if input.len() > expected_len {
        return Err(BatchWireError::TrailingBytes);
    }
    let source_blob = &input[header_end..expected_len];
    let mut items = Vec::with_capacity(item_count as usize);
    let mut occupied: Vec<(u32, u32)> = Vec::new();
    for index in 0..item_count {
        let base = REQUEST_HEADER_BYTES + (index as usize) * ITEM_DESCRIPTOR_BYTES;
        let language_code = read_u32_le(input, base)?;
        let language =
            Language::from_abi(language_code).map_err(|_| BatchWireError::ItemCountInvalid)?;
        let offset = read_u32_le(input, base + 4)?;
        let length = read_u32_le(input, base + 8)?;
        if length as usize > MAX_STRUCTURAL_SOURCE_BYTES {
            return Err(BatchWireError::LengthOverflow);
        }
        let end = (offset as u64)
            .checked_add(length as u64)
            .ok_or(BatchWireError::OffsetOverflow)?;
        if end > total_source {
            return Err(BatchWireError::RangeOutOfBounds);
        }
        occupied.push((offset, length));
        items.push(BatchItemSpec {
            language,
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
            return Err(BatchWireError::RangeOverlap);
        }
    }
    Ok(BatchRequestView { items, source_blob })
}

pub fn execute_batch_analyze_and_encode(input: &[u8]) -> Result<BatchExecution, BatchWireError> {
    let prior = crate::structural_source_session::batch_session_handle();
    if prior != crate::structural_source_session::INVALID_SESSION_HANDLE {
        crate::structural_source_session::release_batch_session(prior);
    }
    let request = decode_batch_request(input)?;
    let analysis = analyze_batch_request(&request);
    crate::structural_source_session::set_last_batch_analysis_invocation_count(
        analysis.analysis_invocations,
    );
    let needed = batch_response_wire_size(&analysis.results)?;
    let mut out = vec![0u8; needed];
    encode_batch_response(&analysis.results, &mut out)?;
    crate::structural_source_session::set_last_batch_timing(0, 0);
    Ok(BatchExecution {
        bytes: out,
        analysis_invocations: analysis.analysis_invocations,
    })
}

pub fn structural_wire_upper_bound_for_source_len(
    source_byte_length: usize,
) -> Result<usize, StructuralError> {
    if source_byte_length > MAX_STRUCTURAL_SOURCE_BYTES {
        return Err(StructuralError::SourceTooLarge);
    }
    const HEADER: usize = 14;
    const MAX_DECL: usize = 16_384;
    const MAX_EXPORT: usize = 8_192;
    const MAX_CALL: usize = 65_536;
    let string_table = source_byte_length.saturating_mul(2).saturating_add(1);
    let body = 4 + MAX_DECL * 13 + 4 + MAX_EXPORT * 8 + 4 + MAX_CALL * 12 + 4;
    let total = HEADER.saturating_add(string_table).saturating_add(body);
    Ok(total.min(MAX_STRUCTURAL_WIRE_BYTES))
}

pub fn measure_structural_wire_bytes(
    source: &str,
    _language: Language,
) -> Result<usize, StructuralError> {
    structural_wire_upper_bound_for_source_len(source.len())
}

pub fn analyze_batch_request(request: &BatchRequestView<'_>) -> BatchAnalysis {
    let mut analysis_invocations = 0u32;
    let results = request
        .items
        .iter()
        .map(|item| {
            let start = item.offset as usize;
            let end = start.saturating_add(item.length as usize);
            let slice = request.source_blob.get(start..end).unwrap_or(&[]);
            let source = match std::str::from_utf8(slice) {
                Ok(text) => text,
                Err(_) => {
                    return BatchItemResult {
                        status: StructuralError::InvalidUtf8.abi_code(),
                        wire: Vec::new(),
                    };
                }
            };
            analysis_invocations = analysis_invocations.saturating_add(1);
            match analyze_structural_source_with_code_view(source, item.language) {
                Ok((analysis, code_view)) => {
                    encode_item_wire(source, item.language, &analysis, &code_view)
                }
                Err(error) => BatchItemResult {
                    status: error.abi_code(),
                    wire: Vec::new(),
                },
            }
        })
        .collect();
    BatchAnalysis {
        results,
        analysis_invocations,
    }
}

fn encode_item_wire(
    source: &str,
    language: Language,
    analysis: &StructuralAnalysis,
    code_view: &str,
) -> BatchItemResult {
    match encode_structural_wire_ssa3_bounded(
        source,
        language,
        analysis,
        code_view,
        MAX_STRUCTURAL_WIRE_BYTES,
    ) {
        Ok(wire) => BatchItemResult { status: 0, wire },
        Err(error) => BatchItemResult {
            status: error.abi_code(),
            wire: Vec::new(),
        },
    }
}

pub fn batch_response_wire_size(results: &[BatchItemResult]) -> Result<usize, BatchWireError> {
    let item_count = results.len();
    if item_count == 0 || item_count > MAX_STRUCTURAL_BATCH_ITEMS as usize {
        return Err(BatchWireError::ItemCountInvalid);
    }
    let mut total_wire: u64 = 0;
    for item in results {
        total_wire = total_wire
            .checked_add(item.wire.len() as u64)
            .ok_or(BatchWireError::TotalOutputTooLarge)?;
    }
    if total_wire > MAX_STRUCTURAL_BATCH_TOTAL_OUTPUT_BYTES {
        return Err(BatchWireError::TotalOutputTooLarge);
    }
    let table_bytes = (item_count as u64)
        .checked_mul(ITEM_DESCRIPTOR_BYTES as u64)
        .ok_or(BatchWireError::OffsetOverflow)?;
    (RESPONSE_HEADER_BYTES as u64)
        .checked_add(table_bytes)
        .and_then(|v| v.checked_add(total_wire))
        .ok_or(BatchWireError::OutputTooSmall)
        .and_then(|v| usize::try_from(v).map_err(|_| BatchWireError::OutputTooSmall))
}

pub fn encode_batch_response(
    results: &[BatchItemResult],
    output: &mut [u8],
) -> Result<usize, BatchWireError> {
    let needed = batch_response_wire_size(results)?;
    if output.len() < needed {
        return Err(BatchWireError::OutputTooSmall);
    }
    let item_count = results.len();
    let mut total_wire: u64 = 0;
    for item in results {
        total_wire = total_wire
            .checked_add(item.wire.len() as u64)
            .ok_or(BatchWireError::TotalOutputTooLarge)?;
    }
    output[..4].copy_from_slice(STRUCTURAL_BATCH_RESPONSE_MAGIC);
    output[4..8].copy_from_slice(&STRUCTURAL_BATCH_CONTRACT_VERSION.to_le_bytes());
    output[8..12].copy_from_slice(&(item_count as u32).to_le_bytes());
    output[12..16].copy_from_slice(&(total_wire as u32).to_le_bytes());
    let mut wire_offset: u32 = 0;
    let mut cursor = RESPONSE_HEADER_BYTES + item_count * ITEM_DESCRIPTOR_BYTES;
    for (index, item) in results.iter().enumerate() {
        let base = RESPONSE_HEADER_BYTES + index * ITEM_DESCRIPTOR_BYTES;
        let status = if item.wire.is_empty() {
            item.status
        } else {
            item.wire.len() as i32
        };
        output[base..base + 4].copy_from_slice(&status.to_le_bytes());
        output[base + 4..base + 8].copy_from_slice(&wire_offset.to_le_bytes());
        output[base + 8..base + 12].copy_from_slice(&(item.wire.len() as u32).to_le_bytes());
        if !item.wire.is_empty() {
            output[cursor..cursor + item.wire.len()].copy_from_slice(&item.wire);
            cursor += item.wire.len();
            wire_offset = wire_offset
                .checked_add(item.wire.len() as u32)
                .ok_or(BatchWireError::OffsetOverflow)?;
        }
    }
    Ok(needed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack_request(items: &[(Language, &str)]) -> Vec<u8> {
        let mut blob = Vec::new();
        let mut table = Vec::new();
        for (language, source) in items {
            let offset = blob.len() as u32;
            let bytes = source.as_bytes();
            table.push((language.abi_code(), offset, bytes.len() as u32));
            blob.extend_from_slice(bytes);
        }
        let item_count = items.len() as u32;
        let mut out = Vec::new();
        out.extend_from_slice(STRUCTURAL_BATCH_REQUEST_MAGIC);
        out.extend_from_slice(&STRUCTURAL_BATCH_CONTRACT_VERSION.to_le_bytes());
        out.extend_from_slice(&item_count.to_le_bytes());
        out.extend_from_slice(&(blob.len() as u32).to_le_bytes());
        for (lang, offset, len) in table {
            out.extend_from_slice(&lang.to_le_bytes());
            out.extend_from_slice(&offset.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
        }
        out.extend_from_slice(&blob);
        out
    }

    #[test]
    fn batch_roundtrip_two_items_preserves_order() {
        let request_bytes = pack_request(&[
            (Language::Node, "foo();\n"),
            (Language::Python, "def bar():\n  pass\n"),
        ]);
        let view = decode_batch_request(&request_bytes).unwrap();
        assert_eq!(view.items.len(), 2);
        let analysis = analyze_batch_request(&view);
        assert_eq!(analysis.results.len(), 2);
        assert!(analysis.results[0].wire.starts_with(b"SSA3"));
        assert!(analysis.results[1].wire.starts_with(b"SSA3"));
        let mut out = vec![0u8; 4096];
        let written = encode_batch_response(&analysis.results, &mut out).expect("encode");
        assert_eq!(&out[..4], STRUCTURAL_BATCH_RESPONSE_MAGIC);
        assert!(written > RESPONSE_HEADER_BYTES);
    }

    #[test]
    fn batch_analysis_invocation_count_matches_item_count_test() {
        let request_bytes = pack_request(&[
            (Language::Node, "foo();\n"),
            (Language::Python, "def bar():\n  pass\n"),
        ]);
        let execution = execute_batch_analyze_and_encode(&request_bytes).expect("encode");
        assert_eq!(execution.analysis_invocations, 2);
        // The request-local receipt is authoritative. The last-batch diagnostic
        // can be overwritten by another parallel request and is not a receipt.
    }

    #[test]
    fn batch_encode_once_without_second_analysis() {
        let request_bytes = pack_request(&[(Language::Node, "export { a };\n")]);
        let execution = execute_batch_analyze_and_encode(&request_bytes).expect("encode");
        assert!(execution.bytes.starts_with(STRUCTURAL_BATCH_RESPONSE_MAGIC));
        assert_eq!(execution.analysis_invocations, 1);
        // The request-local receipt is authoritative. The last-batch diagnostic
        // can be overwritten by another parallel request and is not a receipt.
    }

    #[test]
    fn batch_rejects_trailing_request_bytes() {
        let mut bytes = pack_request(&[(Language::Node, "x")]);
        bytes.push(0);
        assert!(matches!(
            decode_batch_request(&bytes),
            Err(BatchWireError::TrailingBytes)
        ));
    }

    #[test]
    fn batch_analysis_invocations_skip_invalid_utf8_items() {
        let mut blob = Vec::new();
        blob.extend_from_slice(b"valid();\n");
        blob.push(0xff);
        let first_len = 9u32;
        let mut request_bytes = Vec::new();
        request_bytes.extend_from_slice(STRUCTURAL_BATCH_REQUEST_MAGIC);
        request_bytes.extend_from_slice(&STRUCTURAL_BATCH_CONTRACT_VERSION.to_le_bytes());
        request_bytes.extend_from_slice(&2u32.to_le_bytes());
        request_bytes.extend_from_slice(&(blob.len() as u32).to_le_bytes());
        request_bytes.extend_from_slice(&Language::Node.abi_code().to_le_bytes());
        request_bytes.extend_from_slice(&0u32.to_le_bytes());
        request_bytes.extend_from_slice(&first_len.to_le_bytes());
        request_bytes.extend_from_slice(&Language::Node.abi_code().to_le_bytes());
        request_bytes.extend_from_slice(&first_len.to_le_bytes());
        request_bytes.extend_from_slice(&1u32.to_le_bytes());
        request_bytes.extend_from_slice(&blob);
        let execution = execute_batch_analyze_and_encode(&request_bytes).expect("encode");
        assert_eq!(execution.analysis_invocations, 1);
    }

    #[test]
    fn batch_rejects_overlapping_ranges() {
        let mut out = Vec::new();
        out.extend_from_slice(STRUCTURAL_BATCH_REQUEST_MAGIC);
        out.extend_from_slice(&STRUCTURAL_BATCH_CONTRACT_VERSION.to_le_bytes());
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&4u32.to_le_bytes());
        out.extend_from_slice(&Language::Node.abi_code().to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&3u32.to_le_bytes());
        out.extend_from_slice(&Language::Node.abi_code().to_le_bytes());
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(b"abcd");
        assert!(matches!(
            decode_batch_request(&out),
            Err(BatchWireError::RangeOverlap)
        ));
    }
}
