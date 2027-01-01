//! Length-prefixed compact projection wire. SF5 product requests carry inventory
//! only; Rust owns portable identity and returns WGF2. Earlier versions retain
//! resolved-fragment compatibility for observed-edge callers and test oracles.

use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRING_BYTES};
use crate::source_file_projection::{
    encode_source_file_compact, SourceFileEntityRef, SourceFileInventoryRow,
    SourceFileProjectionRequest,
};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};

pub const SOURCE_FILE_REQUEST_MAGIC: &[u8; 4] = b"SF1\0";
pub const SOURCE_FILE_REQUEST_VERSION: u32 = 1;
pub const SOURCE_FILE_OUTPUT_TOO_SMALL: i32 = -45;
pub const SOURCE_FILE_INVALID_SESSION: u32 = 0;

struct OwnedBytes {
    active_handle: u32,
    bytes: Vec<u8>,
}

static SESSION_GENERATION: AtomicU32 = AtomicU32::new(0);
static OUTPUT_SESSION: Mutex<Option<OwnedBytes>> = Mutex::new(None);

fn next_handle() -> u32 {
    let next = SESSION_GENERATION
        .fetch_add(1, Ordering::Relaxed)
        .wrapping_add(1);
    if next == SOURCE_FILE_INVALID_SESSION {
        return next.wrapping_add(1);
    }
    next
}

pub fn store_output_session(bytes: Vec<u8>) -> u32 {
    let handle = next_handle();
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
        .unwrap_or(SOURCE_FILE_INVALID_SESSION)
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
        return Err(SOURCE_FILE_OUTPUT_TOO_SMALL);
    };
    let Some(session) = guard.as_ref() else {
        return Err(SOURCE_FILE_OUTPUT_TOO_SMALL);
    };
    if handle == SOURCE_FILE_INVALID_SESSION || session.active_handle != handle {
        return Err(SOURCE_FILE_OUTPUT_TOO_SMALL);
    }
    if output.len() < session.bytes.len() {
        return Err(SOURCE_FILE_OUTPUT_TOO_SMALL);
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
    if handle == SOURCE_FILE_INVALID_SESSION || session.active_handle != handle {
        return -1;
    }
    *guard = None;
    0
}

struct Reader<'a> {
    input: &'a [u8],
    at: usize,
    strings: Option<Vec<&'a str>>,
}

impl<'a> Reader<'a> {
    fn new(input: &'a [u8]) -> Self {
        Self {
            input,
            at: 0,
            strings: None,
        }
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
        if self.strings.is_some() {
            let id = self.u32()? as usize;
            return self
                .strings
                .as_ref()
                .and_then(|table| table.get(id))
                .copied()
                .ok_or(ComposeError::Invalid);
        }
        self.inline_string()
    }

    fn inline_string(&mut self) -> Result<&'a str, ComposeError> {
        let length = self.u32()? as usize;
        if length > MAX_COMPACT_STRING_BYTES {
            return Err(ComposeError::Limit);
        }
        let bytes = self.bytes(length)?;
        std::str::from_utf8(bytes).map_err(|_| ComposeError::Invalid)
    }
}

fn read_entity<'a>(reader: &mut Reader<'a>) -> Result<SourceFileEntityRef<'a>, ComposeError> {
    Ok(SourceFileEntityRef {
        id: reader.string()?,
        kind: reader.string()?,
        identity_scheme_json: reader.string()?,
        scope_json: reader.string()?,
    })
}

/// Decode SF1 request bytes and encode the WGF2 compact batch.
pub fn project_source_file_request(input: &[u8]) -> Result<Vec<u8>, ComposeError> {
    if input.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut reader = Reader::new(input);
    let magic = reader.bytes(4)?;
    if magic != SOURCE_FILE_REQUEST_MAGIC {
        return Err(ComposeError::Invalid);
    }
    let version = reader.u32()?;
    if version == 5 || version == 6 || version == 7 {
        return project_inventory_request(&mut reader, version >= 6, version == 7);
    }
    if version == 4 {
        let count = reader.u32()? as usize;
        if count == 0 || count > crate::compose::MAX_COMPACT_STRINGS {
            return Err(ComposeError::Limit);
        }
        if count.checked_mul(4).ok_or(ComposeError::Limit)? > reader.rest() {
            return Err(ComposeError::Truncated);
        }
        let mut table = Vec::with_capacity(count);
        let mut bytes = 0usize;
        for _ in 0..count {
            let value = reader.inline_string()?;
            bytes = bytes.checked_add(value.len()).ok_or(ComposeError::Limit)?;
            if bytes > MAX_COMPACT_STRING_BYTES {
                return Err(ComposeError::Limit);
            }
            table.push(value);
        }
        reader.strings = Some(table);
        return project_observed_edge_request(&mut reader, true);
    }
    if version == 2 || version == 3 {
        return project_observed_edge_request(&mut reader, version == 3);
    }
    if version != SOURCE_FILE_REQUEST_VERSION {
        return Err(ComposeError::Invalid);
    }
    let subject = read_entity(&mut reader)?;
    let scope_json = reader.string()?;
    let provider_id = reader.string()?;
    let provider_version = reader.string()?;
    let row_count = reader.u32()? as usize;
    // Bound before any row reservation: forged high counts must not allocate.
    if row_count == 0 || row_count > crate::compose::MAX_COMPACT_FACTS {
        return Err(ComposeError::Limit);
    }
    // Each row carries ≥10 length-prefixed strings (6 fields + 4 entity fields).
    // Empty strings still cost 4 bytes of length prefix each → 40 bytes minimum.
    const MIN_BYTES_PER_ROW: usize = 40;
    let min_body = row_count
        .checked_mul(MIN_BYTES_PER_ROW)
        .ok_or(ComposeError::Limit)?;
    if reader.rest() < min_body {
        return Err(ComposeError::Truncated);
    }
    let mut rows = Vec::with_capacity(row_count);
    for _ in 0..row_count {
        rows.push(SourceFileInventoryRow {
            fact_id: reader.string()?,
            evidence_id: reader.string()?,
            locator: reader.string()?,
            digest_algorithm: reader.string()?,
            digest_value: reader.string()?,
            input_digest_json: reader.string()?,
            object: read_entity(&mut reader)?,
        });
    }
    if reader.rest() != 0 {
        return Err(ComposeError::Invalid);
    }
    encode_source_file_compact(&SourceFileProjectionRequest {
        subject,
        scope_json,
        provider_id,
        provider_version,
        rows: &rows,
    })
}

/// SF5 carries inventory/control context only. Identity and source.file projection
/// stay in Rust; the host never supplies repository/file identity fragments.
fn project_inventory_request(
    reader: &mut Reader<'_>,
    batched: bool,
    membership: bool,
) -> Result<Vec<u8>, ComposeError> {
    use crate::portable_identity::{resolve, IdentityResult};
    const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
    let scope_json = reader.string()?;
    let provider_id = reader.string()?;
    let provider_version = reader.string()?;
    let count = reader.u32()? as usize;
    if count == 0 || count > crate::compose::MAX_COMPACT_FACTS || (batched && count > 128) {
        return Err(ComposeError::Limit);
    }
    // Index and four length-prefixed strings per row, before any reservation.
    if count.checked_mul(20).ok_or(ComposeError::Limit)? > reader.rest() {
        return Err(ComposeError::Truncated);
    }
    let mut inventory = Vec::with_capacity(count);
    for _ in 0..count {
        inventory.push((
            reader.u32()?,
            reader.string()?,
            reader.string()?,
            reader.string()?,
            reader.string()?,
        ));
    }
    if reader.rest() != 0 {
        return Err(ComposeError::Invalid);
    }
    // Identity excludes scope. This immutable constant law is shared across
    // requests without retaining any caller data or hashing it per file.
    static REPOSITORY_ID: OnceLock<String> = OnceLock::new();
    let repository_id =
        REPOSITORY_ID.get_or_init(|| match resolve("workspai", "repository", ".", false) {
            IdentityResult::Accepted { id, .. } => id,
            _ => String::new(),
        });
    if repository_id.is_empty() {
        return Err(ComposeError::Invalid);
    }
    let mut owned = Vec::with_capacity(count);
    for (index, locator, _, digest_value, _) in &inventory {
        let IdentityResult::Accepted { id, .. } = resolve("workspai", "file", locator, false)
        else {
            return Err(ComposeError::Invalid);
        };
        owned.push((
            format!("fact:repository-file:{index:08}:{digest_value}"),
            format!("evidence:repository-file:{index:08}"),
            id,
        ));
    }
    let rows: Vec<_> = inventory
        .iter()
        .zip(&owned)
        .map(
            |((_, locator, algorithm, digest, digest_json), (fact_id, evidence_id, id))| {
                SourceFileInventoryRow {
                    fact_id,
                    evidence_id,
                    locator,
                    digest_algorithm: algorithm,
                    digest_value: digest,
                    input_digest_json: digest_json,
                    object: SourceFileEntityRef {
                        id,
                        kind: "file",
                        identity_scheme_json: SCHEME,
                        scope_json,
                    },
                }
            },
        )
        .collect();
    let request = SourceFileProjectionRequest {
        subject: SourceFileEntityRef {
            id: repository_id,
            kind: "repository",
            identity_scheme_json: SCHEME,
            scope_json,
        },
        scope_json,
        provider_id,
        provider_version,
        rows: &rows,
    };
    if !batched {
        return encode_source_file_compact(&request);
    }
    // One ABI call, but immutable locator partitions remain separate. The host
    // only unframes these wires; it never splits/decodes facts or changes owners.
    let mut output = if membership { b"SFB2" } else { b"SFB1" }.to_vec();
    output.extend_from_slice(&(if membership { 2u32 } else { 1u32 }).to_le_bytes());
    output.extend_from_slice(&(count as u32).to_le_bytes());
    output.extend_from_slice(&0u32.to_le_bytes());
    for row in &rows {
        let wire = encode_source_file_compact(&SourceFileProjectionRequest {
            rows: std::slice::from_ref(row),
            ..request.clone()
        })?;
        let needed = output
            .len()
            .checked_add(if membership { 4 + row.fact_id.len() } else { 0 })
            .and_then(|n| n.checked_add(4))
            .and_then(|n| n.checked_add(wire.len()))
            .ok_or(ComposeError::Limit)?;
        if needed > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        if membership {
            output.extend_from_slice(&(row.fact_id.len() as u32).to_le_bytes());
            output.extend_from_slice(row.fact_id.as_bytes());
        }
        output.extend_from_slice(&(wire.len() as u32).to_le_bytes());
        output.extend_from_slice(&wire);
    }
    Ok(output)
}

// Version 2 extends the existing bounded transport/session; it never changes
// version 1 source.file semantics. Semantic admission still runs under the
// current provider manifest at the product boundary.
fn project_observed_edge_request(
    reader: &mut Reader<'_>,
    mixed: bool,
) -> Result<Vec<u8>, ComposeError> {
    use crate::observed_edge_compact::{
        encode_observed_edge_compact, CompactEntityRef, ObservedEdgeCompactRequest,
        ObservedEdgeCompactRow,
    };
    fn entity<'a>(reader: &mut Reader<'a>) -> Result<CompactEntityRef<'a>, ComposeError> {
        Ok(CompactEntityRef {
            id: reader.string()?,
            kind: reader.string()?,
            identity_scheme_json: reader.string()?,
            scope_json: reader.string()?,
        })
    }
    let subject = entity(reader)?;
    let scope_json = reader.string()?;
    let provider_id = reader.string()?;
    let provider_version = reader.string()?;
    let fact_type = reader.string()?;
    let predicate = reader.string()?;
    let derivation = reader.string()?;
    let authority = reader.string()?;
    let confidence_json = reader.string()?;
    let count = reader.u32()? as usize;
    if count == 0 || count > crate::compose::MAX_COMPACT_FACTS {
        return Err(ComposeError::Limit);
    }
    // Ten mandatory string prefixes and one extension tag, before allocation.
    if reader.rest() < count.checked_mul(44).ok_or(ComposeError::Limit)? {
        return Err(ComposeError::Truncated);
    }
    let mut rows = Vec::with_capacity(count);
    for _ in 0..count {
        let semantics = if mixed {
            match reader.u32()? {
                0 => None,
                1 => Some(("source.declaration", "defines")),
                2 => Some(("source.export", "exports")),
                3 => Some(("source.call", "calls")),
                4 => Some(("source.static-import", "imports")),
                _ => return Err(ComposeError::Invalid),
            }
        } else {
            None
        };
        let fact_id = reader.string()?;
        let evidence_id = reader.string()?;
        let locator = reader.string()?;
        let digest_algorithm = reader.string()?;
        let digest_value = reader.string()?;
        let input_digest_json = reader.string()?;
        let object = entity(reader)?;
        let extension = match reader.u32()? {
            0 => None,
            1 => Some((reader.string()?, reader.string()?)),
            _ => return Err(ComposeError::Invalid),
        };
        rows.push(ObservedEdgeCompactRow {
            semantics,
            fact_id,
            evidence_id,
            locator,
            digest_algorithm,
            digest_value,
            input_digest_json,
            object,
            extension,
            second_extension: None,
        });
    }
    if reader.rest() != 0 {
        return Err(ComposeError::Invalid);
    }
    encode_observed_edge_compact(&ObservedEdgeCompactRequest {
        subject,
        scope_json,
        provider_id,
        provider_version,
        fact_type,
        predicate,
        derivation,
        authority,
        confidence_json,
        rows: &rows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexed_request_table_limits_precede_retention() {
        let mut input = SOURCE_FILE_REQUEST_MAGIC.to_vec();
        input.extend_from_slice(&4u32.to_le_bytes());
        input.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(
            project_source_file_request(&input),
            Err(ComposeError::Limit)
        );
        input[8..12]
            .copy_from_slice(&((crate::compose::MAX_COMPACT_STRINGS + 1) as u32).to_le_bytes());
        assert_eq!(
            project_source_file_request(&input),
            Err(ComposeError::Limit)
        );
        input[8..12].copy_from_slice(&2u32.to_le_bytes());
        assert_eq!(
            project_source_file_request(&input),
            Err(ComposeError::Truncated)
        );
        let length = MAX_COMPACT_STRING_BYTES / 2 + 1;
        for _ in 0..2 {
            input.extend_from_slice(&(length as u32).to_le_bytes());
            input.resize(input.len() + length, b'a');
        }
        assert_eq!(
            project_source_file_request(&input),
            Err(ComposeError::Limit)
        );
    }

    fn push_u32(out: &mut Vec<u8>, value: u32) {
        out.extend_from_slice(&value.to_le_bytes());
    }

    fn push_str(out: &mut Vec<u8>, value: &str) {
        push_u32(out, value.len() as u32);
        out.extend_from_slice(value.as_bytes());
    }

    fn push_entity(out: &mut Vec<u8>, id: &str, kind: &str, scheme: &str, scope: &str) {
        push_str(out, id);
        push_str(out, kind);
        push_str(out, scheme);
        push_str(out, scope);
    }

    fn inventory_request(locator: &str) -> (Vec<u8>, usize) {
        let mut out = SOURCE_FILE_REQUEST_MAGIC.to_vec();
        push_u32(&mut out, 5);
        for value in [r#"{"kind":"workspace"}"#, "provider:test", "1"] {
            push_str(&mut out, value);
        }
        let count_at = out.len();
        push_u32(&mut out, 1);
        push_u32(&mut out, 42);
        for value in [
            locator,
            "sha256",
            "ab",
            r#"{"algorithm":"sha256","value":"ab","canonicalization":"custom-v1"}"#,
        ] {
            push_str(&mut out, value);
        }
        (out, count_at)
    }

    #[test]
    fn inventory_identity_matches_resolved_source_file_oracle() {
        use crate::portable_identity::{resolve, IdentityResult};
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"workspace"}"#;
        for locator in ["src/a.ts", "src/e\u{301}🎉.ts", "src/%41.ts"] {
            let (request, _) = inventory_request(locator);
            let IdentityResult::Accepted { id: subject, .. } =
                resolve("workspai", "repository", ".", false)
            else {
                panic!("repository");
            };
            let IdentityResult::Accepted { id: object, .. } =
                resolve("workspai", "file", locator, false)
            else {
                panic!("file");
            };
            let mut oracle = SOURCE_FILE_REQUEST_MAGIC.to_vec();
            push_u32(&mut oracle, 1);
            push_entity(&mut oracle, &subject, "repository", scheme, scope);
            for value in [scope, "provider:test", "1"] {
                push_str(&mut oracle, value);
            }
            push_u32(&mut oracle, 1);
            for value in [
                "fact:repository-file:00000042:ab",
                "evidence:repository-file:00000042",
                locator,
                "sha256",
                "ab",
                r#"{"algorithm":"sha256","value":"ab","canonicalization":"custom-v1"}"#,
            ] {
                push_str(&mut oracle, value);
            }
            push_entity(&mut oracle, &object, "file", scheme, scope);
            let native = project_source_file_request(&request).unwrap();
            let reference = project_source_file_request(&oracle).unwrap();
            assert_eq!(native, reference);
        }
    }

    #[test]
    fn inventory_invalid_identity_and_bad_framing_reject() {
        for locator in ["../secret", "/absolute", "src/../secret", "C:/secret"] {
            assert_eq!(
                project_source_file_request(&inventory_request(locator).0),
                Err(ComposeError::Invalid)
            );
        }
        let (request, count_at) = inventory_request("src/a.ts");
        for count in [0, u32::MAX] {
            let mut bad = request.clone();
            bad[count_at..count_at + 4].copy_from_slice(&count.to_le_bytes());
            assert_eq!(project_source_file_request(&bad), Err(ComposeError::Limit));
        }
        assert_eq!(
            project_source_file_request(&request[..request.len() - 1]),
            Err(ComposeError::Truncated)
        );
        let mut bad = request;
        bad.push(0);
        assert_eq!(
            project_source_file_request(&bad),
            Err(ComposeError::Invalid)
        );
    }

    #[test]
    fn inventory_batch_preserves_single_locator_wire_and_bounds_before_reservation() {
        let (mut input, count_at) = inventory_request("src/e\u{301}🎉.ts");
        let plain = project_source_file_request(&input).unwrap();
        input[4..8].copy_from_slice(&6u32.to_le_bytes());
        let batch = project_source_file_request(&input).unwrap();
        assert_eq!(&batch[..4], b"SFB1");
        assert_eq!(u32::from_le_bytes(batch[8..12].try_into().unwrap()), 1);
        assert_eq!(
            u32::from_le_bytes(batch[16..20].try_into().unwrap()) as usize,
            plain.len()
        );
        assert_eq!(&batch[20..], &plain);
        input[count_at..count_at + 4].copy_from_slice(&129u32.to_le_bytes());
        assert_eq!(
            project_source_file_request(&input),
            Err(ComposeError::Limit)
        );
    }

    fn sf2_request() -> (Vec<u8>, usize) {
        let mut req = Vec::new();
        req.extend_from_slice(SOURCE_FILE_REQUEST_MAGIC);
        push_u32(&mut req, 2);
        push_entity(
            &mut req,
            "file:a",
            "file",
            r#"{"id":"workspai.graph.portable-entity","version":"1"}"#,
            r#"{"kind":"workspace"}"#,
        );
        for value in [
            r#"{"kind":"workspace"}"#,
            "provider:test",
            "1",
            "source.declaration",
            "defines",
            "extracted",
            "observed",
            "0.7",
        ] {
            push_str(&mut req, value);
        }
        let count_at = req.len();
        push_u32(&mut req, 1);
        for value in [
            "fact:test",
            "evidence:test",
            "a.ts",
            "sha256",
            "ab",
            r#"{"algorithm":"sha256","canonicalization":"custom-v1","value":"ab"}"#,
        ] {
            push_str(&mut req, value);
        }
        push_entity(
            &mut req,
            "symbol:twin",
            "symbol",
            r#"{"id":"workspai.graph.portable-entity","version":"1"}"#,
            r#"{"kind":"workspace"}"#,
        );
        push_u32(&mut req, 1);
        push_str(&mut req, "symbolName");
        push_str(&mut req, "twin🎉");
        (req, count_at)
    }

    #[test]
    fn sf2_preserves_string_extensions_and_digest_canonicalization() {
        let (req, _) = sf2_request();
        let wire = project_source_file_request(&req).unwrap();
        let canonical = crate::compose::compose_fact_canonical(&wire).unwrap();
        assert!(canonical[0].contains(r#""symbolName":"twin🎉""#));
        assert!(canonical[0].contains(r#""canonicalization":"custom-v1""#));
    }

    #[test]
    fn sf3_mixed_semantics_are_explicit_and_unknown_tags_reject() {
        let (mut req, count_at) = sf2_request();
        req[4..8].copy_from_slice(&3u32.to_le_bytes());
        req.splice(count_at + 4..count_at + 4, 3u32.to_le_bytes());
        let wire = project_source_file_request(&req).unwrap();
        let canonical = crate::compose::compose_fact_canonical(&wire).unwrap();
        assert!(canonical[0].contains(r#""factType":"source.call""#));
        assert!(canonical[0].contains(r#""predicate":"calls""#));
        req[count_at + 4..count_at + 8].copy_from_slice(&99u32.to_le_bytes());
        assert_eq!(
            project_source_file_request(&req),
            Err(ComposeError::Invalid)
        );
    }

    #[test]
    fn sf2_rejects_counts_before_reservation_and_bad_framing() {
        let (req, count_at) = sf2_request();
        for count in [0, crate::compose::MAX_COMPACT_FACTS as u32 + 1, u32::MAX] {
            let mut corrupt = req.clone();
            corrupt[count_at..count_at + 4].copy_from_slice(&count.to_le_bytes());
            assert_eq!(
                project_source_file_request(&corrupt),
                Err(ComposeError::Limit)
            );
        }
        assert_eq!(
            project_source_file_request(&req[..req.len() - 1]),
            Err(ComposeError::Truncated)
        );
        let mut trailing = req.clone();
        trailing.push(0);
        assert_eq!(
            project_source_file_request(&trailing),
            Err(ComposeError::Invalid)
        );
        let mut unknown = req;
        unknown[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(
            project_source_file_request(&unknown),
            Err(ComposeError::Invalid)
        );
    }

    #[test]
    fn projects_sf1_request_to_wgf2() {
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest = "ab".repeat(32);
        let input_digest = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let mut req = Vec::new();
        req.extend_from_slice(SOURCE_FILE_REQUEST_MAGIC);
        push_u32(&mut req, SOURCE_FILE_REQUEST_VERSION);
        push_entity(&mut req, "repository:demo", "repository", scheme, scope);
        push_str(&mut req, scope);
        push_str(&mut req, "workspai.graph.provider.repository-files");
        push_str(&mut req, "0.1.0-candidate");
        push_u32(&mut req, 1);
        push_str(&mut req, "fact:repository-file:00000000:deadbeef");
        push_str(&mut req, "evidence:repository-file:00000000");
        push_str(&mut req, "src/a.ts");
        push_str(&mut req, "sha256");
        push_str(&mut req, &digest);
        push_str(&mut req, &input_digest);
        push_entity(&mut req, "file:src/a.ts", "file", scheme, scope);
        let bytes = project_source_file_request(&req).expect("project");
        assert!(bytes.starts_with(b"WGF1"));
    }

    #[test]
    fn rejects_oversized_row_count_before_row_reservation() {
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let mut req = Vec::new();
        req.extend_from_slice(SOURCE_FILE_REQUEST_MAGIC);
        push_u32(&mut req, SOURCE_FILE_REQUEST_VERSION);
        push_entity(&mut req, "repository:demo", "repository", scheme, scope);
        push_str(&mut req, scope);
        push_str(&mut req, "provider");
        push_str(&mut req, "1");
        // Forged count above MAX_COMPACT_FACTS with almost no body left.
        push_u32(
            &mut req,
            (crate::compose::MAX_COMPACT_FACTS as u32).saturating_add(1),
        );
        assert_eq!(project_source_file_request(&req), Err(ComposeError::Limit));
    }

    #[test]
    fn rejects_row_count_that_cannot_fit_remaining_bytes() {
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let mut req = Vec::new();
        req.extend_from_slice(SOURCE_FILE_REQUEST_MAGIC);
        push_u32(&mut req, SOURCE_FILE_REQUEST_VERSION);
        push_entity(&mut req, "repository:demo", "repository", scheme, scope);
        push_str(&mut req, scope);
        push_str(&mut req, "provider");
        push_str(&mut req, "1");
        push_u32(&mut req, 2); // claims 2 rows but no row body follows
        assert_eq!(
            project_source_file_request(&req),
            Err(ComposeError::Truncated)
        );
    }
}
