//! Homogeneous observed-edge WGF2 encoder for complete Rust-owned source
//! pipelines. Host supplies identity fragments + inventory; Rust owns fact
//! bytes so TypeScript need not rebuild GraphWorkspaceFact trees.

use crate::compose::{
    ComposeError, COMPACT_FACT_MAGIC, COMPACT_FACT_VARINT_VERSION, MAX_COMPACT_FACTS,
    MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRINGS, MAX_COMPACT_STRING_BYTES,
};

/// Matches TypeScript `FLAG_EXTENSIONS` / compose `FLAG_EXTENSIONS`.
const FLAG_EXTENSIONS: u32 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactEntityRef<'a> {
    pub id: &'a str,
    pub kind: &'a str,
    pub identity_scheme_json: &'a str,
    pub scope_json: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObservedEdgeCompactRow<'a> {
    /// Optional per-row family/predicate for a mixed source partition.
    pub semantics: Option<(&'a str, &'a str)>,
    pub fact_id: &'a str,
    pub evidence_id: &'a str,
    pub locator: &'a str,
    pub digest_algorithm: &'a str,
    pub digest_value: &'a str,
    pub input_digest_json: &'a str,
    pub object: CompactEntityRef<'a>,
    /// Optional single extension pair (key, string value), matching WGF2.
    pub extension: Option<(&'a str, &'a str)>,
    pub second_extension: Option<(&'a str, &'a str)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObservedEdgeCompactRequest<'a> {
    pub subject: CompactEntityRef<'a>,
    pub scope_json: &'a str,
    pub provider_id: &'a str,
    pub provider_version: &'a str,
    pub fact_type: &'a str,
    pub predicate: &'a str,
    pub derivation: &'a str,
    pub authority: &'a str,
    pub confidence_json: &'a str,
    pub rows: &'a [ObservedEdgeCompactRow<'a>],
}

pub(crate) struct StringTable<'a> {
    values: Vec<&'a str>,
    ids: std::collections::HashMap<&'a str, u32>,
    pub(crate) table_bytes: usize,
}

impl<'a> StringTable<'a> {
    pub(crate) fn new() -> Self {
        let mut values = Vec::new();
        values.push("");
        Self {
            values,
            ids: std::collections::HashMap::new(),
            table_bytes: 0,
        }
    }

    pub(crate) fn id(&mut self, value: &'a str) -> Result<u32, ComposeError> {
        if value.len() > MAX_COMPACT_STRING_BYTES {
            return Err(ComposeError::Limit);
        }
        if let Some(existing) = self.ids.get(value) {
            return Ok(*existing);
        }
        if self.values.len() >= MAX_COMPACT_STRINGS {
            return Err(ComposeError::Limit);
        }
        let next_table_bytes = self
            .table_bytes
            .checked_add(value.len())
            .ok_or(ComposeError::Limit)?;
        if next_table_bytes > MAX_COMPACT_STRING_BYTES {
            return Err(ComposeError::Limit);
        }
        let id = u32::try_from(self.values.len()).map_err(|_| ComposeError::Limit)?;
        self.values.push(value);
        self.ids.insert(value, id);
        self.table_bytes = next_table_bytes;
        Ok(id)
    }
}

struct ByteWriter {
    bytes: Vec<u8>,
}

impl ByteWriter {
    fn with_capacity(capacity: usize) -> Result<Self, ComposeError> {
        if capacity > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        Ok(Self {
            bytes: Vec::with_capacity(capacity),
        })
    }

    fn ensure_room(&self, extra: usize) -> Result<(), ComposeError> {
        if self.bytes.len().saturating_add(extra) > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        Ok(())
    }

    fn raw(&mut self, bytes: &[u8]) -> Result<(), ComposeError> {
        self.ensure_room(bytes.len())?;
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }

    fn fixed_u32(&mut self, value: u32) -> Result<(), ComposeError> {
        self.raw(&value.to_le_bytes())
    }

    fn var_uint(&mut self, mut value: u32) -> Result<(), ComposeError> {
        loop {
            let mut byte = (value & 0x7f) as u8;
            value >>= 7;
            if value != 0 {
                byte |= 0x80;
            }
            self.ensure_room(1)?;
            self.bytes.push(byte);
            if value == 0 {
                break;
            }
        }
        Ok(())
    }

    fn finish(self) -> Result<Vec<u8>, ComposeError> {
        if self.bytes.len() > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        Ok(self.bytes)
    }
}

/// The observed-edge record has at most 36 words (one evidence digest,
/// canonicalization, one extension and two lifecycle members). Keep a little
/// headroom, but reject contract growth rather than indexing past the buffer.
/// This scratch buffer is reused on the stack and emitted immediately; there
/// is no retained row plan or per-fact word Vec.
struct RowWords {
    words: [u32; 40],
    len: usize,
}

impl RowWords {
    fn new() -> Self {
        Self {
            words: [0; 40],
            len: 0,
        }
    }

    fn push(&mut self, value: u32) -> Result<(), ComposeError> {
        let slot = self.words.get_mut(self.len).ok_or(ComposeError::Limit)?;
        *slot = value;
        self.len += 1;
        Ok(())
    }

    fn as_slice(&self) -> &[u32] {
        &self.words[..self.len]
    }
}

fn var_uint_len(mut value: u32) -> usize {
    let mut n = 1usize;
    while value >= 0x80 {
        value >>= 7;
        n += 1;
    }
    n
}

/// Encode a homogeneous observed-edge fact batch as WGF2 compact bytes.
///
/// Word layout matches `encodeCompactFactBatch` / compose decoder:
/// authority, confidence, derivation, evidence…, [extensions…], factId,
/// factType, freshness, inputDigest, object, predicate, provenance, scope,
/// subject, lifecycle.
pub fn encode_observed_edge_compact(
    request: &ObservedEdgeCompactRequest<'_>,
) -> Result<Vec<u8>, ComposeError> {
    encode_observed_edge_compact_with_lifecycle(request, &["input-change", "deletion"])
}

pub(crate) fn encode_observed_edge_compact_with_lifecycle(
    request: &ObservedEdgeCompactRequest<'_>,
    lifecycle: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    encode_with_limit(request, lifecycle, MAX_COMPACT_INPUT_BYTES, None, None)
}
pub(crate) fn encode_observed_edge_compact_bounded(
    request: &ObservedEdgeCompactRequest<'_>,
    limit: usize,
) -> Result<Vec<u8>, ComposeError> {
    encode_with_limit(request, &["input-change", "deletion"], limit, None, None)
}
pub(crate) fn encode_observed_edge_compact_custom_source(
    request: &ObservedEdgeCompactRequest<'_>,
    source_kind: &str,
) -> Result<Vec<u8>, ComposeError> {
    if request.rows.is_empty() || request.rows.len() > MAX_COMPACT_FACTS {
        return Err(ComposeError::Limit);
    }
    let subjects = vec![request.subject.clone(); request.rows.len()];
    encode_with_limit(
        request,
        &["input-change", "deletion"],
        MAX_COMPACT_INPUT_BYTES,
        Some((&subjects, source_kind)),
        None,
    )
}
pub(crate) fn encode_declared_mixed_compact(
    request: &ObservedEdgeCompactRequest<'_>,
    subjects: &[CompactEntityRef<'_>],
    source_kind: &str,
) -> Result<Vec<u8>, ComposeError> {
    if subjects.len() != request.rows.len() {
        return Err(ComposeError::Invalid);
    }
    encode_with_limit(
        request,
        &["input-change", "deletion", "provider-change"],
        MAX_COMPACT_INPUT_BYTES,
        Some((subjects, source_kind)),
        None,
    )
}

/// Mixed semantics/subjects with the standard declared-fact lifecycle.
pub(crate) fn encode_declared_mixed_compact_with_lifecycle(
    request: &ObservedEdgeCompactRequest<'_>,
    subjects: &[CompactEntityRef<'_>],
    source_kind: &str,
    lifecycle: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    if subjects.len() != request.rows.len() {
        return Err(ComposeError::Invalid);
    }
    encode_with_limit(
        request,
        lifecycle,
        MAX_COMPACT_INPUT_BYTES,
        Some((subjects, source_kind)),
        None,
    )
}
/// Mixed evidence kinds without constructing separate WGF/admission batches.
pub(crate) fn encode_mixed_sources(
    request: &ObservedEdgeCompactRequest<'_>,
    source_kinds: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    if source_kinds.len() != request.rows.len() {
        return Err(ComposeError::Invalid);
    }
    encode_with_limit(
        request,
        &["input-change", "deletion"],
        MAX_COMPACT_INPUT_BYTES,
        None,
        Some(source_kinds),
    )
}
fn encode_with_limit(
    request: &ObservedEdgeCompactRequest<'_>,
    lifecycle: &[&str],
    limit: usize,
    overrides: Option<(&[CompactEntityRef<'_>], &str)>,
    source_kinds: Option<&[&str]>,
) -> Result<Vec<u8>, ComposeError> {
    encode_with_options(request, lifecycle, limit, overrides, source_kinds, false)
}

/// Typed scalar extension variant. Every supplied extension value is a validated
/// JSON scalar; the flags distinguish it from the existing raw-string format.
pub(crate) fn encode_declared_mixed_compact_json_extensions(
    request: &ObservedEdgeCompactRequest<'_>,
    subjects: &[CompactEntityRef<'_>],
    source_kind: &str,
    lifecycle: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    if subjects.len() != request.rows.len() {
        return Err(ComposeError::Invalid);
    }
    encode_with_options(
        request,
        lifecycle,
        MAX_COMPACT_INPUT_BYTES,
        Some((subjects, source_kind)),
        None,
        true,
    )
}

fn encode_with_options(
    request: &ObservedEdgeCompactRequest<'_>,
    lifecycle: &[&str],
    limit: usize,
    overrides: Option<(&[CompactEntityRef<'_>], &str)>,
    source_kinds: Option<&[&str]>,
    json_extensions: bool,
) -> Result<Vec<u8>, ComposeError> {
    if !crate::compact_admit::valid_lifecycle(lifecycle) {
        return Err(ComposeError::Invalid);
    }
    if request.rows.is_empty() || request.rows.len() > MAX_COMPACT_FACTS {
        return Err(ComposeError::Limit);
    }
    let mut table = StringTable::new();
    let mut body = ByteWriter::with_capacity(
        request
            .rows
            .len()
            .checked_mul(64)
            .ok_or(ComposeError::Limit)?,
    )?;
    // Borrowed request-local cache. All distinct fragments are still validated;
    // repeated evidence from one input does not parse the same JSON per fact.
    let mut digest_canonicalizations = std::collections::HashMap::new();

    let authority = table.id(request.authority)?;
    let confidence = table.id(request.confidence_json)?;
    let derivation = table.id(request.derivation)?;
    let fact_type = table.id(request.fact_type)?;
    let freshness = table.id("current")?;
    let predicate = table.id(request.predicate)?;
    let provider_id = table.id(request.provider_id)?;
    let provider_version = table.id(request.provider_version)?;
    let scope = table.id(request.scope_json)?;
    let subject_id = table.id(request.subject.id)?;
    let subject_scheme = table.id(request.subject.identity_scheme_json)?;
    let subject_kind = table.id(request.subject.kind)?;
    let subject_scope = table.id(request.subject.scope_json)?;
    let lifecycle_ids = lifecycle
        .iter()
        .map(|value| table.id(value))
        .collect::<Result<Vec<_>, _>>()?;
    let source_kind = table.id(overrides.map(|(_, kind)| kind).unwrap_or("source-file"))?;

    for (index, row) in request.rows.iter().enumerate() {
        let (subject_id, subject_scheme, subject_kind, subject_scope) =
            if let Some((subjects, _)) = overrides {
                let subject = &subjects[index];
                (
                    table.id(subject.id)?,
                    table.id(subject.identity_scheme_json)?,
                    table.id(subject.kind)?,
                    table.id(subject.scope_json)?,
                )
            } else {
                (subject_id, subject_scheme, subject_kind, subject_scope)
            };
        let mut flags = 0u32;
        let mut words = RowWords::new();
        words.push(authority)?;
        words.push(confidence)?;
        words.push(derivation)?;
        words.push(1)?; // evidence count
        let canonicalization =
            if let Some(value) = digest_canonicalizations.get(row.input_digest_json) {
                *value
            } else {
                let value = crate::json_strict::top_level_string_object(row.input_digest_json)?
                    .into_iter()
                    .find(|(key, _)| *key == "canonicalization")
                    .map(|(_, value)| value);
                digest_canonicalizations.insert(row.input_digest_json, value);
                value
            };
        words.push(u32::from(canonicalization.is_some()))?;
        words.push(table.id(row.digest_algorithm)?)?;
        if let Some(value) = canonicalization {
            words.push(table.id(value)?)?;
        }
        words.push(table.id(row.digest_value)?)?;
        words.push(table.id(row.evidence_id)?)?;
        words.push(table.id(row.locator)?)?;
        words.push(if let Some(kinds) = source_kinds {
            table.id(kinds[index])?
        } else {
            source_kind
        })?;
        let extensions = [row.extension, row.second_extension];
        let extension_count = extensions.iter().flatten().count();
        if extension_count > 0 {
            flags |= FLAG_EXTENSIONS;
            if json_extensions {
                flags |= crate::compose::FLAG_JSON_EXTENSIONS;
            }
            words.push(extension_count as u32)?;
            for (key, value) in extensions.into_iter().flatten() {
                if json_extensions {
                    crate::json_strict::validate_extension_scalar(value)?;
                }
                words.push(table.id(key)?)?;
                words.push(table.id(value)?)?;
            }
        }
        words.push(table.id(row.fact_id)?)?;
        words.push(match row.semantics {
            Some((family, _)) => table.id(family)?,
            None => fact_type,
        })?;
        words.push(freshness)?;
        words.push(table.id(row.input_digest_json)?)?;
        words.push(table.id(row.object.id)?)?;
        words.push(table.id(row.object.identity_scheme_json)?)?;
        words.push(table.id(row.object.kind)?)?;
        words.push(table.id(row.object.scope_json)?)?;
        words.push(match row.semantics {
            Some((_, relation)) => table.id(relation)?,
            None => predicate,
        })?;
        words.push(provider_id)?;
        words.push(provider_version)?;
        words.push(scope)?;
        words.push(subject_id)?;
        words.push(subject_scheme)?;
        words.push(subject_kind)?;
        words.push(subject_scope)?;
        words.push(lifecycle_ids.len() as u32)?;
        for id in &lifecycle_ids {
            words.push(*id)?;
        }
        body.var_uint(flags)?;
        for word in words.as_slice() {
            body.var_uint(*word)?;
        }
    }

    let fact_count = u32::try_from(request.rows.len()).map_err(|_| ComposeError::Limit)?;
    let string_count = u32::try_from(table.values.len()).map_err(|_| ComposeError::Limit)?;
    let mut planned_bytes = 4usize
        .checked_add(4)
        .and_then(|n| n.checked_add(var_uint_len(fact_count)))
        .and_then(|n| n.checked_add(var_uint_len(string_count)))
        .ok_or(ComposeError::Limit)?;
    for value in &table.values {
        let len = u32::try_from(value.len()).map_err(|_| ComposeError::Limit)?;
        planned_bytes = planned_bytes
            .checked_add(var_uint_len(len))
            .and_then(|n| n.checked_add(value.len()))
            .ok_or(ComposeError::Limit)?;
    }
    planned_bytes = planned_bytes
        .checked_add(body.bytes.len())
        .ok_or(ComposeError::Limit)?;
    if planned_bytes > MAX_COMPACT_INPUT_BYTES.min(limit) {
        return Err(ComposeError::Limit);
    }

    let mut writer = ByteWriter::with_capacity(planned_bytes)?;
    writer.raw(COMPACT_FACT_MAGIC)?;
    writer.fixed_u32(COMPACT_FACT_VARINT_VERSION)?;
    writer.var_uint(fact_count)?;
    writer.var_uint(string_count)?;
    for value in &table.values {
        let encoded = value.as_bytes();
        writer.var_uint(u32::try_from(encoded.len()).map_err(|_| ComposeError::Limit)?)?;
        writer.raw(encoded)?;
    }
    writer.raw(&body.bytes)?;
    writer.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compact_admit::{
        admit_compact_batch, CompactAdmitCapabilities, CompactAdmitRequest,
    };
    use crate::compose::{compact_batch_fact_count, compose_fact_canonical};

    #[test]
    fn encodes_and_admits_source_declaration_edge() {
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest_value = "ab".repeat(32);
        let input_digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest_value}"}}"#);
        let subject = CompactEntityRef {
            id: "file:src/a.ts",
            kind: "file",
            identity_scheme_json: scheme,
            scope_json: scope,
        };
        let object = CompactEntityRef {
            id: "symbol:src/a.ts:foo",
            kind: "symbol",
            identity_scheme_json: scheme,
            scope_json: scope,
        };
        let row = ObservedEdgeCompactRow {
            semantics: None,
            fact_id: "fact:source-declaration:00000000:00000000:deadbeef",
            evidence_id: "evidence:source-declaration:00000000",
            locator: "src/a.ts",
            digest_algorithm: "sha256",
            digest_value: &digest_value,
            input_digest_json: &input_digest_json,
            object,
            extension: Some(("symbolName", "\"foo\"")),
            second_extension: None,
        };
        let request = ObservedEdgeCompactRequest {
            subject,
            scope_json: scope,
            provider_id: "workspai.graph.provider.source-declarations",
            provider_version: "0.1.0-candidate",
            fact_type: "source.declaration",
            predicate: "defines",
            derivation: "extracted",
            authority: "observed",
            confidence_json: "0.7",
            rows: std::slice::from_ref(&row),
        };
        let bytes = encode_observed_edge_compact(&request).expect("encode");
        assert!(bytes.starts_with(b"WGF1"));
        assert_eq!(compact_batch_fact_count(&bytes).ok(), Some(1));
        let canonical = compose_fact_canonical(&bytes).expect("canonical");
        assert_eq!(canonical.len(), 1);
        assert!(canonical[0].contains("source.declaration"));
        assert!(canonical[0].contains("defines"));
        assert!(canonical[0].contains("symbolName"));

        let receipt = admit_compact_batch(&CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "workspai.graph.provider.source-declarations",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            batch_scope_json: scope,
            declared_fact_ids: &["fact:source-declaration:00000000:00000000:deadbeef"],
            capabilities: CompactAdmitCapabilities {
                fact_families: &["source.declaration"],
                relation_kinds: &["defines"],
                entity_kinds: &["file", "symbol"],
                allowed_claims: &["observed", "extracted"],
            },
            input_locators: &["src/a.ts"],
        })
        .expect("admit");
        assert_eq!(receipt.fact_count, 1);

        // Distinct fragments must not inherit the first row's cached digest
        // metadata. Exercise the largest row layout and a later invalid row.
        let canonicalized_digest = format!(
            r#"{{"algorithm":"sha256","canonicalization":"raw-bytes","value":"{digest_value}"}}"#
        );
        let rows = [
            row.clone(),
            ObservedEdgeCompactRow {
                input_digest_json: &canonicalized_digest,
                fact_id: "fact:source-export:second",
                semantics: Some(("source.export", "exports")),
                ..row.clone()
            },
            row.clone(),
        ];
        let mixed = encode_observed_edge_compact(&ObservedEdgeCompactRequest {
            rows: &rows,
            ..request.clone()
        })
        .expect("mixed digest fragments");
        let canonical = compose_fact_canonical(&mixed).expect("mixed canonical");
        assert_eq!(canonical.len(), 3);
        assert!(!canonical[0].contains("raw-bytes"));
        assert!(canonical[1].contains("raw-bytes"));
        assert!(canonical[1].contains("source.export"));
        assert!(!canonical[2].contains("raw-bytes"));

        let invalid_rows = [
            row.clone(),
            ObservedEdgeCompactRow {
                input_digest_json: "{broken}",
                ..row.clone()
            },
        ];
        assert_eq!(
            encode_observed_edge_compact(&ObservedEdgeCompactRequest {
                rows: &invalid_rows,
                ..request
            }),
            Err(ComposeError::Invalid)
        );
    }
}
