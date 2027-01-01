//! Compact fact canonicalization.
//!
//! The binary input is `workspai.graph-compact-fact.v1`. This kernel emits the
//! same JSON string the TypeScript reference builds for one semantic fact. It
//! does not sort facts: JavaScript `localeCompare` remains the digest order.

use crate::json_strict;

use std::collections::HashSet;
use std::str;

pub const COMPACT_FACT_MAGIC: &[u8; 4] = b"WGF1";
pub const COMPACT_FACT_VERSION: u32 = 1;
pub const COMPACT_FACT_VARINT_VERSION: u32 = 2;
pub const MAX_COMPACT_FACTS: usize = 8_192;
pub const MAX_COMPACT_STRINGS: usize = 262_144;
pub const MAX_COMPACT_STRING_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_COMPACT_INPUT_BYTES: usize = 24 * 1024 * 1024;
pub const MAX_COMPACT_EVIDENCE: usize = 64;
pub const MAX_COMPACT_EXTENSIONS: usize = 16;
pub const MAX_COMPACT_LIFECYCLE: usize = 8;

pub(crate) const FLAG_EXTENSIONS: u32 = 1;
pub(crate) const FLAG_LITERAL_OBJECT: u32 = 2;
pub(crate) const FLAG_FRESHNESS_RENEWAL: u32 = 4;
pub(crate) const FLAG_JSON_EXTENSIONS: u32 = 8;
pub(crate) const KNOWN_FACT_FLAGS: u32 =
    FLAG_EXTENSIONS | FLAG_LITERAL_OBJECT | FLAG_FRESHNESS_RENEWAL | FLAG_JSON_EXTENSIONS;
pub(crate) const KNOWN_EVIDENCE_DIGEST_FLAGS: u32 = 1;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ComposeError {
    Truncated,
    Limit,
    Invalid,
}

impl ComposeError {
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::Truncated => -21,
            Self::Limit => -22,
            Self::Invalid => -23,
        }
    }
}

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub const COMPOSE_OUTPUT_TOO_SMALL: i32 = -26;

pub(crate) struct Reader<'a> {
    input: &'a [u8],
    at: usize,
    varint: bool,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(input: &'a [u8]) -> Self {
        Self {
            input,
            at: 0,
            varint: false,
        }
    }

    pub(crate) fn rest(&self) -> usize {
        self.input.len().saturating_sub(self.at)
    }

    pub(crate) fn fixed_u32(&mut self) -> Result<u32, ComposeError> {
        if self.rest() < 4 {
            return Err(ComposeError::Truncated);
        }
        let bytes: [u8; 4] = self.input[self.at..self.at + 4]
            .try_into()
            .map_err(|_| ComposeError::Truncated)?;
        self.at += 4;
        Ok(u32::from_le_bytes(bytes))
    }

    pub(crate) fn word(&mut self) -> Result<u32, ComposeError> {
        if !self.varint {
            return self.fixed_u32();
        }
        let mut value = 0u32;
        for shift in (0..=28).step_by(7) {
            let byte = *self.bytes(1)?.first().ok_or(ComposeError::Truncated)?;
            if shift == 28 && byte & 0xf0 != 0 {
                return Err(ComposeError::Invalid);
            }
            value |= u32::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(ComposeError::Invalid)
    }

    pub(crate) fn bytes(&mut self, length: usize) -> Result<&'a [u8], ComposeError> {
        if self.rest() < length {
            return Err(ComposeError::Truncated);
        }
        let slice = &self.input[self.at..self.at + length];
        self.at += length;
        Ok(slice)
    }
}

/// Fact count encoded in a WGF1 batch header (no full decode).
pub fn compact_batch_fact_count(input: &[u8]) -> Result<u32, ComposeError> {
    if input.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut reader = Reader {
        input,
        at: 0,
        varint: false,
    };
    let magic = reader.bytes(4)?;
    if magic != COMPACT_FACT_MAGIC {
        return Err(ComposeError::Invalid);
    }
    let version = reader.fixed_u32()?;
    if version != COMPACT_FACT_VERSION && version != COMPACT_FACT_VARINT_VERSION {
        return Err(ComposeError::Invalid);
    }
    reader.varint = version == COMPACT_FACT_VARINT_VERSION;
    Ok(reader.word()?)
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedEvidence<'a> {
    pub algorithm: &'a str,
    pub canonicalization: Option<&'a str>,
    pub value: &'a str,
    pub id: &'a str,
    pub locator: &'a str,
    pub source_kind: &'a str,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedEntity<'a> {
    pub id: &'a str,
    pub identity_scheme: &'a str,
    pub kind: &'a str,
    pub scope: &'a str,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ParsedObject<'a> {
    Literal { kind: &'a str, value: &'a str },
    Entity(ParsedEntity<'a>),
}

/// Borrowed view of one decoded fact. All strings point into the WGF batch buffer.
#[derive(Clone, Debug, PartialEq)]
pub struct ParsedCompactFact<'a> {
    pub authority: &'a str,
    pub confidence: &'a str,
    pub derivation: &'a str,
    pub evidence: Vec<ParsedEvidence<'a>>,
    pub extensions: Option<Vec<(&'a str, &'a str)>>,
    pub json_extensions: bool,
    pub fact_id: &'a str,
    pub fact_type: &'a str,
    pub freshness_status: &'a str,
    pub freshness_renewal: Option<&'a str>,
    pub input_digest: &'a str,
    pub object: ParsedObject<'a>,
    pub predicate: &'a str,
    pub provenance_id: &'a str,
    pub provenance_version: &'a str,
    pub scope: &'a str,
    pub subject: ParsedEntity<'a>,
    pub lifecycle: Vec<&'a str>,
}

pub(crate) fn read_compact_batch_prefix<'a>(
    reader: &mut Reader<'a>,
) -> Result<(usize, Vec<&'a str>), ComposeError> {
    let magic = reader.bytes(4)?;
    if magic != COMPACT_FACT_MAGIC {
        return Err(ComposeError::Invalid);
    }
    let version = reader.fixed_u32()?;
    if version != COMPACT_FACT_VERSION && version != COMPACT_FACT_VARINT_VERSION {
        return Err(ComposeError::Invalid);
    }
    reader.varint = version == COMPACT_FACT_VARINT_VERSION;
    let fact_count = reader.word()? as usize;
    let string_count = reader.word()? as usize;
    if fact_count > MAX_COMPACT_FACTS || string_count == 0 || string_count > MAX_COMPACT_STRINGS {
        return Err(ComposeError::Limit);
    }
    let mut strings = Vec::with_capacity(string_count);
    let mut string_bytes = 0usize;
    for _ in 0..string_count {
        let length = reader.word()? as usize;
        string_bytes = string_bytes.saturating_add(length);
        if string_bytes > MAX_COMPACT_STRING_BYTES {
            return Err(ComposeError::Limit);
        }
        let bytes = reader.bytes(length)?;
        strings.push(str::from_utf8(bytes).map_err(|_| ComposeError::Invalid)?);
    }
    if strings.first().copied() != Some("") {
        return Err(ComposeError::Invalid);
    }
    Ok((fact_count, strings))
}

fn parse_evidence_record<'a>(
    reader: &mut Reader<'a>,
    strings: &[&'a str],
) -> Result<Vec<ParsedEvidence<'a>>, ComposeError> {
    let count = reader.word()? as usize;
    if count > MAX_COMPACT_EVIDENCE {
        return Err(ComposeError::Limit);
    }
    let mut items = Vec::with_capacity(count);
    for _ in 0..count {
        let digest_flags = reader.word()?;
        if digest_flags & !KNOWN_EVIDENCE_DIGEST_FLAGS != 0 {
            return Err(ComposeError::Invalid);
        }
        let algorithm = required(strings, reader.word()?)?;
        let canonicalization = if digest_flags & 1 != 0 {
            Some(required(strings, reader.word()?)?)
        } else {
            None
        };
        items.push(ParsedEvidence {
            algorithm,
            canonicalization,
            value: required(strings, reader.word()?)?,
            id: required(strings, reader.word()?)?,
            locator: required(strings, reader.word()?)?,
            source_kind: required(strings, reader.word()?)?,
        });
    }
    Ok(items)
}

fn parse_extensions_record<'a>(
    reader: &mut Reader<'a>,
    strings: &[&'a str],
    json_values: bool,
) -> Result<Vec<(&'a str, &'a str)>, ComposeError> {
    let count = reader.word()? as usize;
    if count == 0 || count > MAX_COMPACT_EXTENSIONS {
        return Err(ComposeError::Limit);
    }
    let mut pairs = Vec::with_capacity(count);
    for _ in 0..count {
        pairs.push((
            required(strings, reader.word()?)?,
            required(strings, reader.word()?)?,
        ));
    }
    pairs.sort_by(|left, right| left.0.cmp(right.0));
    if pairs.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return Err(ComposeError::Invalid);
    }
    if json_values {
        for (_, value) in &pairs {
            json_strict::validate_extension_scalar(value)?;
        }
    }
    Ok(pairs)
}

/// Validated object indices belong to one immutable WGF string table only.
#[derive(Default)]
struct ObjectValidationCache {
    validated: HashSet<u32>,
    confidence_indices: HashSet<u32>,
}

impl ObjectValidationCache {
    fn confidence<'a>(&mut self, strings: &[&'a str], id: u32) -> Result<&'a str, ComposeError> {
        let value = required(strings, id)?;
        if !self.confidence_indices.contains(&id) {
            required_confidence(strings, id)?;
            self.confidence_indices.insert(id);
        }
        Ok(value)
    }

    fn object<'a>(&mut self, strings: &[&'a str], id: u32) -> Result<&'a str, ComposeError> {
        let value = required(strings, id)?;
        if !self.validated.contains(&id) {
            json_strict::validate_object_fragment(value)?;
            self.validated.insert(id);
        }
        Ok(value)
    }
}

fn parse_entity_record<'a>(
    reader: &mut Reader<'a>,
    strings: &[&'a str],
    objects: &mut ObjectValidationCache,
) -> Result<ParsedEntity<'a>, ComposeError> {
    Ok(ParsedEntity {
        id: required(strings, reader.word()?)?,
        identity_scheme: objects.object(strings, reader.word()?)?,
        kind: required(strings, reader.word()?)?,
        scope: objects.object(strings, reader.word()?)?,
    })
}

fn parse_lifecycle_record<'a>(
    reader: &mut Reader<'a>,
    strings: &[&'a str],
) -> Result<Vec<&'a str>, ComposeError> {
    let count = reader.word()? as usize;
    if count > MAX_COMPACT_LIFECYCLE {
        return Err(ComposeError::Limit);
    }
    let mut items = Vec::with_capacity(count);
    for _ in 0..count {
        items.push(required(strings, reader.word()?)?);
    }
    Ok(items)
}

fn parse_fact_record<'a>(
    reader: &mut Reader<'a>,
    strings: &[&'a str],
    objects: &mut ObjectValidationCache,
) -> Result<ParsedCompactFact<'a>, ComposeError> {
    let flags = reader.word()?;
    if flags & !KNOWN_FACT_FLAGS != 0
        || (flags & FLAG_JSON_EXTENSIONS != 0 && flags & FLAG_EXTENSIONS == 0)
    {
        return Err(ComposeError::Invalid);
    }
    let authority = required(strings, reader.word()?)?;
    let confidence = objects.confidence(strings, reader.word()?)?;
    let derivation = required(strings, reader.word()?)?;
    let evidence = parse_evidence_record(reader, strings)?;
    let extensions = if flags & FLAG_EXTENSIONS != 0 {
        Some(parse_extensions_record(
            reader,
            strings,
            flags & FLAG_JSON_EXTENSIONS != 0,
        )?)
    } else {
        None
    };
    let fact_id = required(strings, reader.word()?)?;
    let fact_type = required(strings, reader.word()?)?;
    let freshness_status = required(strings, reader.word()?)?;
    let freshness_renewal = if flags & FLAG_FRESHNESS_RENEWAL != 0 {
        Some(required(strings, reader.word()?)?)
    } else {
        None
    };
    let input_digest = objects.object(strings, reader.word()?)?;
    let object = if flags & FLAG_LITERAL_OBJECT != 0 {
        let kind = required(strings, reader.word()?)?;
        let value = required_literal_value(strings, kind, reader.word()?)?;
        ParsedObject::Literal { kind, value }
    } else {
        ParsedObject::Entity(parse_entity_record(reader, strings, objects)?)
    };
    let predicate = required(strings, reader.word()?)?;
    let provenance_id = required(strings, reader.word()?)?;
    let provenance_version = required(strings, reader.word()?)?;
    let scope = objects.object(strings, reader.word()?)?;
    let subject = parse_entity_record(reader, strings, objects)?;
    let lifecycle = parse_lifecycle_record(reader, strings)?;
    Ok(ParsedCompactFact {
        authority,
        confidence,
        derivation,
        evidence,
        extensions,
        json_extensions: flags & FLAG_JSON_EXTENSIONS != 0,
        fact_id,
        fact_type,
        freshness_status,
        freshness_renewal,
        input_digest,
        object,
        predicate,
        provenance_id,
        provenance_version,
        scope,
        subject,
        lifecycle,
    })
}

pub fn canonical_from_parsed(fact: &ParsedCompactFact<'_>) -> String {
    let mut out = String::with_capacity(384);
    out.push('{');
    push_field(&mut out, "authority", true);
    push_json_string(&mut out, &fact.authority);
    push_field(&mut out, "confidence", false);
    out.push_str(&fact.confidence);
    push_field(&mut out, "derivation", false);
    push_json_string(&mut out, &fact.derivation);
    push_field(&mut out, "evidence", false);
    out.push('[');
    for (index, item) in fact.evidence.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"digest\":{\"algorithm\":");
        push_json_string(&mut out, &item.algorithm);
        if let Some(canonicalization) = &item.canonicalization {
            out.push_str(",\"canonicalization\":");
            push_json_string(&mut out, canonicalization);
        }
        out.push_str(",\"value\":");
        push_json_string(&mut out, &item.value);
        out.push_str("},\"id\":");
        push_json_string(&mut out, &item.id);
        out.push_str(",\"relativeLocator\":");
        push_json_string(&mut out, &item.locator);
        out.push_str(",\"sourceKind\":");
        push_json_string(&mut out, &item.source_kind);
        out.push('}');
    }
    out.push(']');
    if let Some(extensions) = &fact.extensions {
        push_field(&mut out, "extensions", false);
        out.push('{');
        for (index, (key, value)) in extensions.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            push_json_string(&mut out, key);
            out.push(':');
            if fact.json_extensions {
                out.push_str(value);
            } else {
                push_json_string(&mut out, value);
            }
        }
        out.push('}');
    }
    push_field(&mut out, "factId", false);
    push_json_string(&mut out, &fact.fact_id);
    push_field(&mut out, "factType", false);
    push_json_string(&mut out, &fact.fact_type);
    push_field(&mut out, "freshness", false);
    if let Some(renewal) = &fact.freshness_renewal {
        out.push_str("{\"renewal\":");
        push_json_string(&mut out, renewal);
        out.push_str(",\"status\":");
        push_json_string(&mut out, &fact.freshness_status);
        out.push('}');
    } else {
        out.push_str("{\"status\":");
        push_json_string(&mut out, &fact.freshness_status);
        out.push('}');
    }
    push_field(&mut out, "inputDigest", false);
    out.push_str(&fact.input_digest);
    push_field(&mut out, "object", false);
    match &fact.object {
        ParsedObject::Literal { kind, value } => {
            out.push_str("{\"kind\":");
            push_json_string(&mut out, kind);
            out.push_str(",\"value\":");
            out.push_str(value);
            out.push('}');
        }
        ParsedObject::Entity(entity) => {
            push_entity_json(&mut out, entity);
        }
    }
    push_field(&mut out, "predicate", false);
    push_json_string(&mut out, &fact.predicate);
    push_field(&mut out, "provenance", false);
    out.push_str("{\"id\":");
    push_json_string(&mut out, &fact.provenance_id);
    out.push_str(",\"version\":");
    push_json_string(&mut out, &fact.provenance_version);
    out.push('}');
    push_field(&mut out, "scope", false);
    out.push_str(&fact.scope);
    push_field(&mut out, "subject", false);
    push_entity_json(&mut out, &fact.subject);
    push_field(&mut out, "truthLifecycle", false);
    out.push_str("{\"invalidatedBy\":[");
    for (index, item) in fact.lifecycle.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        push_json_string(&mut out, item);
    }
    out.push_str("]}");
    out.push_str(",\"unknownZones\":[]}");
    out
}

fn push_entity_json(out: &mut String, entity: &ParsedEntity<'_>) {
    out.push_str("{\"id\":");
    push_json_string(out, &entity.id);
    out.push_str(",\"identityScheme\":");
    out.push_str(&entity.identity_scheme);
    out.push_str(",\"kind\":");
    push_json_string(out, &entity.kind);
    out.push_str(",\"scope\":");
    out.push_str(&entity.scope);
    out.push('}');
}

/// Single WGF traversal: parse each fact once, map through `f`.
pub fn parse_compact_batch<'a, R, F>(input: &'a [u8], mut map: F) -> Result<Vec<R>, ComposeError>
where
    F: FnMut(ParsedCompactFact<'a>) -> Result<R, ComposeError>,
{
    if input.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    let mut reader = Reader {
        input,
        at: 0,
        varint: false,
    };
    let (fact_count, strings) = read_compact_batch_prefix(&mut reader)?;
    let mut out = Vec::with_capacity(fact_count);
    let mut objects = ObjectValidationCache::default();
    for _ in 0..fact_count {
        let parsed = parse_fact_record(&mut reader, &strings, &mut objects)?;
        out.push(map(parsed)?);
    }
    if reader.rest() != 0 {
        return Err(ComposeError::Invalid);
    }
    Ok(out)
}

pub fn compose_fact_canonical(input: &[u8]) -> Result<Vec<String>, ComposeError> {
    // Canonicalization and semantic admission share one bounded wire decoder.
    // Fragment validation belongs to this immutable table only.
    parse_compact_batch(input, |fact| Ok(canonical_from_parsed(&fact)))
}

#[cfg(test)]
fn render_fact(reader: &mut Reader<'_>, strings: &[&str]) -> Result<String, ComposeError> {
    let flags = reader.word()?;
    if flags & !KNOWN_FACT_FLAGS != 0
        || (flags & FLAG_JSON_EXTENSIONS != 0 && flags & FLAG_EXTENSIONS == 0)
    {
        return Err(ComposeError::Invalid);
    }
    let mut out = String::with_capacity(384);
    out.push('{');
    push_field(&mut out, "authority", true);
    push_json_string(&mut out, required(strings, reader.word()?)?);
    push_field(&mut out, "confidence", false);
    let (confidence, _) = required_confidence(strings, reader.word()?)?;
    out.push_str(confidence);
    push_field(&mut out, "derivation", false);
    push_json_string(&mut out, required(strings, reader.word()?)?);
    push_field(&mut out, "evidence", false);
    render_evidence(&mut out, reader, strings)?;
    if flags & FLAG_EXTENSIONS != 0 {
        push_field(&mut out, "extensions", false);
        render_extensions(&mut out, reader, strings, flags & FLAG_JSON_EXTENSIONS != 0)?;
    }
    push_field(&mut out, "factId", false);
    push_json_string(&mut out, required(strings, reader.word()?)?);
    push_field(&mut out, "factType", false);
    push_json_string(&mut out, required(strings, reader.word()?)?);
    push_field(&mut out, "freshness", false);
    let status = required(strings, reader.word()?)?;
    if flags & FLAG_FRESHNESS_RENEWAL != 0 {
        let renewal = required(strings, reader.word()?)?;
        out.push_str("{\"renewal\":");
        push_json_string(&mut out, renewal);
        out.push_str(",\"status\":");
        push_json_string(&mut out, status);
        out.push('}');
    } else {
        out.push_str("{\"status\":");
        push_json_string(&mut out, status);
        out.push('}');
    }
    push_field(&mut out, "inputDigest", false);
    out.push_str(required_object(strings, reader.word()?)?);
    push_field(&mut out, "object", false);
    if flags & FLAG_LITERAL_OBJECT != 0 {
        render_literal(&mut out, reader, strings)?;
    } else {
        render_entity(&mut out, reader, strings)?;
    }
    push_field(&mut out, "predicate", false);
    push_json_string(&mut out, required(strings, reader.word()?)?);
    push_field(&mut out, "provenance", false);
    out.push_str("{\"id\":");
    push_json_string(&mut out, required(strings, reader.word()?)?);
    out.push_str(",\"version\":");
    push_json_string(&mut out, required(strings, reader.word()?)?);
    out.push('}');
    push_field(&mut out, "scope", false);
    out.push_str(required_object(strings, reader.word()?)?);
    push_field(&mut out, "subject", false);
    render_entity(&mut out, reader, strings)?;
    push_field(&mut out, "truthLifecycle", false);
    render_lifecycle(&mut out, reader, strings)?;
    out.push_str(",\"unknownZones\":[]}");
    Ok(out)
}

#[cfg(test)]
fn render_evidence(
    out: &mut String,
    reader: &mut Reader<'_>,
    strings: &[&str],
) -> Result<(), ComposeError> {
    let count = reader.word()? as usize;
    if count > MAX_COMPACT_EVIDENCE {
        return Err(ComposeError::Limit);
    }
    out.push('[');
    for index in 0..count {
        if index > 0 {
            out.push(',');
        }
        let digest_flags = reader.word()?;
        if digest_flags & !KNOWN_EVIDENCE_DIGEST_FLAGS != 0 {
            return Err(ComposeError::Invalid);
        }
        out.push_str("{\"digest\":{\"algorithm\":");
        push_json_string(out, required(strings, reader.word()?)?);
        if digest_flags & 1 != 0 {
            out.push_str(",\"canonicalization\":");
            push_json_string(out, required(strings, reader.word()?)?);
        }
        out.push_str(",\"value\":");
        push_json_string(out, required(strings, reader.word()?)?);
        out.push_str("},\"id\":");
        push_json_string(out, required(strings, reader.word()?)?);
        out.push_str(",\"relativeLocator\":");
        push_json_string(out, required(strings, reader.word()?)?);
        out.push_str(",\"sourceKind\":");
        push_json_string(out, required(strings, reader.word()?)?);
        out.push('}');
    }
    out.push(']');
    Ok(())
}

#[cfg(test)]
fn render_extensions(
    out: &mut String,
    reader: &mut Reader<'_>,
    strings: &[&str],
    json_values: bool,
) -> Result<(), ComposeError> {
    let count = reader.word()? as usize;
    if count == 0 || count > MAX_COMPACT_EXTENSIONS {
        return Err(ComposeError::Limit);
    }
    let mut pairs = Vec::with_capacity(count);
    for _ in 0..count {
        pairs.push((
            required(strings, reader.word()?)?,
            required(strings, reader.word()?)?,
        ));
    }
    pairs.sort_by(|left, right| left.0.cmp(right.0));
    out.push('{');
    for (index, (key, value)) in pairs.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        push_json_string(out, key);
        out.push(':');
        if json_values {
            json_strict::validate_extension_scalar(value)?;
            out.push_str(value);
        } else {
            push_json_string(out, value);
        }
    }
    out.push('}');
    Ok(())
}

#[cfg(test)]
fn render_entity(
    out: &mut String,
    reader: &mut Reader<'_>,
    strings: &[&str],
) -> Result<(), ComposeError> {
    out.push_str("{\"id\":");
    push_json_string(out, required(strings, reader.word()?)?);
    out.push_str(",\"identityScheme\":");
    out.push_str(required_object(strings, reader.word()?)?);
    out.push_str(",\"kind\":");
    push_json_string(out, required(strings, reader.word()?)?);
    out.push_str(",\"scope\":");
    out.push_str(required_object(strings, reader.word()?)?);
    out.push('}');
    Ok(())
}

#[cfg(test)]
fn render_literal(
    out: &mut String,
    reader: &mut Reader<'_>,
    strings: &[&str],
) -> Result<(), ComposeError> {
    let kind = required(strings, reader.word()?)?;
    let value = required_literal_value(strings, kind, reader.word()?)?;
    out.push_str("{\"kind\":");
    push_json_string(out, kind);
    out.push_str(",\"value\":");
    out.push_str(value);
    out.push('}');
    Ok(())
}

#[cfg(test)]
fn render_lifecycle(
    out: &mut String,
    reader: &mut Reader<'_>,
    strings: &[&str],
) -> Result<(), ComposeError> {
    let count = reader.word()? as usize;
    if count > MAX_COMPACT_LIFECYCLE {
        return Err(ComposeError::Limit);
    }
    out.push_str("{\"invalidatedBy\":[");
    for index in 0..count {
        if index > 0 {
            out.push(',');
        }
        push_json_string(out, required(strings, reader.word()?)?);
    }
    out.push_str("]}");
    Ok(())
}

pub(crate) fn required<'a>(strings: &[&'a str], id: u32) -> Result<&'a str, ComposeError> {
    strings
        .get(id as usize)
        .copied()
        .ok_or(ComposeError::Invalid)
        .and_then(|value| {
            if value.is_empty() {
                Err(ComposeError::Invalid)
            } else {
                Ok(value)
            }
        })
}

pub(crate) fn required_object<'a>(strings: &[&'a str], id: u32) -> Result<&'a str, ComposeError> {
    let value = required(strings, id)?;
    json_strict::validate_object_fragment(value)?;
    Ok(value)
}

pub(crate) fn required_confidence<'a>(
    strings: &[&'a str],
    id: u32,
) -> Result<(&'a str, f64), ComposeError> {
    let value = required(strings, id)?;
    let number = json_strict::validate_number_fragment(value)?;
    Ok((value, number))
}

pub(crate) fn required_literal_value<'a>(
    strings: &[&'a str],
    kind: &str,
    value_id: u32,
) -> Result<&'a str, ComposeError> {
    let value = required(strings, value_id)?;
    json_strict::validate_literal_value_fragment(kind, value)?;
    Ok(value)
}

#[cfg(test)]
fn validate_literal_value_fragment(kind: &str, value: &str) -> Result<(), ComposeError> {
    json_strict::validate_literal_value_fragment(kind, value)
}

pub(crate) fn push_field(out: &mut String, name: &str, first: bool) {
    if !first {
        out.push(',');
    }
    push_json_string(out, name);
    out.push(':');
}

pub(crate) fn push_json_string(out: &mut String, value: &str) {
    out.push('"');
    for character in value.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            other if (other as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", other as u32));
            }
            other => out.push(other),
        }
    }
    out.push('"');
}

pub fn pack_fact_canonical(facts: &[String]) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&(facts.len() as u32).to_le_bytes());
    for fact in facts {
        let encoded = fact.as_bytes();
        bytes.extend_from_slice(&(encoded.len() as u32).to_le_bytes());
        bytes.extend_from_slice(encoded);
    }
    bytes
}

#[cfg(test)]
mod object_cache_tests {
    use super::*;

    #[test]
    fn object_cache_is_table_local_and_rejects_invalid_fragments_and_indices() {
        let strings = [r#"{"kind":"project"}"#, r#"{"kind":}"#, "[]", ""];
        let mut cache = ObjectValidationCache::default();
        for _ in 0..1000 {
            assert_eq!(cache.object(&strings, 0), Ok(strings[0]));
        }
        assert_eq!(cache.validated.len(), 1);
        for id in [1, 2, 3, 4, u32::MAX] {
            assert!(cache.object(&strings, id).is_err());
        }
        assert_eq!(cache.validated.len(), 1);
        // Another request has its own table: a reused index cannot bypass validation.
        let mut next = ObjectValidationCache::default();
        assert!(next.object(&["not-json"], 0).is_err());
        assert!(next.validated.is_empty());
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn confidence_cache_is_local_and_only_records_valid_fragments() {
        let mut cache = ObjectValidationCache::default();
        let table = ["", "1", "NaN", "0.5", "false"];
        assert_eq!(cache.confidence(&table, 1).unwrap(), "1");
        assert_eq!(cache.confidence(&table, 1).unwrap(), "1");
        assert_eq!(cache.confidence_indices.len(), 1);
        assert!(cache.confidence(&table, 2).is_err());
        assert!(cache.confidence(&table, 4).is_err());
        assert!(cache.confidence(&table, 99).is_err());
        assert_eq!(cache.confidence_indices.len(), 1);
        let mut other = ObjectValidationCache::default();
        assert!(other.confidence(&["", "false"], 1).is_err());
    }

    use super::*;

    fn push_u32(bytes: &mut Vec<u8>, value: u32) {
        bytes.extend_from_slice(&value.to_le_bytes());
    }

    fn push_string(table: &mut Vec<String>, value: &str) -> u32 {
        table.push(value.to_owned());
        (table.len() - 1) as u32
    }

    #[test]
    fn canonical_entity_fact_matches_sorted_reference_json() {
        let mut table = vec![String::new()];
        let authority = push_string(&mut table, "observed");
        let confidence = push_string(&mut table, "1");
        let derivation = push_string(&mut table, "extracted");
        let algorithm = push_string(&mut table, "sha256");
        let digest_value = push_string(&mut table, "ab");
        let evidence_id = push_string(&mut table, "evidence:1");
        let locator = push_string(&mut table, "src/a.ts");
        let source_kind = push_string(&mut table, "source-file");
        let fact_id = push_string(&mut table, "fact:1");
        let fact_type = push_string(&mut table, "source.static-import");
        let freshness = push_string(&mut table, "current");
        let input_digest = push_string(&mut table, "{\"algorithm\":\"sha256\",\"value\":\"ab\"}");
        let object_id = push_string(&mut table, "module:left");
        let scheme = push_string(
            &mut table,
            "{\"id\":\"workspai.graph.portable-entity\",\"version\":\"1\"}",
        );
        let object_kind = push_string(&mut table, "module");
        let scope = push_string(
            &mut table,
            "{\"kind\":\"project\",\"projectIds\":[\"app\"]}",
        );
        let predicate = push_string(&mut table, "imports");
        let provider = push_string(&mut table, "provider");
        let version = push_string(&mut table, "1");
        let subject_id = push_string(&mut table, "file:src/a.ts");
        let subject_kind = push_string(&mut table, "file");
        let lifecycle = push_string(&mut table, "input-change");
        let extension_key = push_string(&mut table, "moduleSpecifier");
        let extension_value = push_string(&mut table, "./left");

        let mut bytes = Vec::new();
        bytes.extend_from_slice(COMPACT_FACT_MAGIC);
        push_u32(&mut bytes, COMPACT_FACT_VERSION);
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, table.len() as u32);
        for value in &table {
            push_u32(&mut bytes, value.len() as u32);
            bytes.extend_from_slice(value.as_bytes());
        }
        push_u32(&mut bytes, FLAG_EXTENSIONS);
        for id in [authority, confidence, derivation] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, 0);
        for id in [algorithm, digest_value, evidence_id, locator, source_kind] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, extension_key);
        push_u32(&mut bytes, extension_value);
        for id in [fact_id, fact_type, freshness, input_digest] {
            push_u32(&mut bytes, id);
        }
        for id in [
            object_id,
            scheme,
            object_kind,
            scope,
            predicate,
            provider,
            version,
            scope,
        ] {
            push_u32(&mut bytes, id);
        }
        for id in [subject_id, scheme, subject_kind, scope] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, lifecycle);

        let rendered = compose_fact_canonical(&bytes).expect("fact");
        assert_eq!(rendered.len(), 1);
        assert!(rendered[0].contains("\"moduleSpecifier\":\"./left\""));
        assert!(rendered[0].contains("\"unknownZones\":[]"));
        assert!(rendered[0].starts_with("{\"authority\":\"observed\""));
        assert!(rendered[0].ends_with("\"unknownZones\":[]}"));
    }

    fn canonical_via_render(input: &[u8]) -> Result<Vec<String>, ComposeError> {
        let mut reader = Reader {
            input,
            at: 0,
            varint: false,
        };
        if reader.bytes(4)? != COMPACT_FACT_MAGIC {
            return Err(ComposeError::Invalid);
        }
        let version = reader.fixed_u32()?;
        if version != COMPACT_FACT_VERSION && version != COMPACT_FACT_VARINT_VERSION {
            return Err(ComposeError::Invalid);
        }
        reader.varint = version == COMPACT_FACT_VARINT_VERSION;
        let fact_count = reader.word()? as usize;
        let string_count = reader.word()? as usize;
        let mut owned = Vec::with_capacity(string_count);
        for _ in 0..string_count {
            let length = reader.word()? as usize;
            let bytes = reader.bytes(length)?;
            owned.push(
                str::from_utf8(bytes)
                    .map_err(|_| ComposeError::Invalid)?
                    .to_owned(),
            );
        }
        let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
        let mut facts = Vec::with_capacity(fact_count);
        for _ in 0..fact_count {
            facts.push(render_fact(&mut reader, &refs)?);
        }
        if reader.rest() != 0 {
            return Err(ComposeError::Invalid);
        }
        Ok(facts)
    }

    #[test]
    fn parse_path_matches_render_path_on_fixture() {
        let mut table = vec![String::new()];
        let authority = push_string(&mut table, "observed");
        let confidence = push_string(&mut table, "1");
        let derivation = push_string(&mut table, "extracted");
        let algorithm = push_string(&mut table, "sha256");
        let digest_value = push_string(&mut table, "ab");
        let evidence_id = push_string(&mut table, "evidence:1");
        let locator = push_string(&mut table, "src/a.ts");
        let source_kind = push_string(&mut table, "source-file");
        let fact_id = push_string(&mut table, "fact:1");
        let fact_type = push_string(&mut table, "source.static-import");
        let freshness = push_string(&mut table, "current");
        let input_digest = push_string(&mut table, "{\"algorithm\":\"sha256\",\"value\":\"ab\"}");
        let object_id = push_string(&mut table, "module:left");
        let scheme = push_string(
            &mut table,
            "{\"id\":\"workspai.graph.portable-entity\",\"version\":\"1\"}",
        );
        let object_kind = push_string(&mut table, "module");
        let scope = push_string(
            &mut table,
            "{\"kind\":\"project\",\"projectIds\":[\"app\"]}",
        );
        let predicate = push_string(&mut table, "imports");
        let provider = push_string(&mut table, "provider");
        let version = push_string(&mut table, "1");
        let subject_id = push_string(&mut table, "file:src/a.ts");
        let subject_kind = push_string(&mut table, "file");
        let lifecycle = push_string(&mut table, "input-change");
        let extension_key = push_string(&mut table, "moduleSpecifier");
        let extension_value = push_string(&mut table, "./left");

        let mut bytes = Vec::new();
        bytes.extend_from_slice(COMPACT_FACT_MAGIC);
        push_u32(&mut bytes, COMPACT_FACT_VERSION);
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, table.len() as u32);
        for value in &table {
            push_u32(&mut bytes, value.len() as u32);
            bytes.extend_from_slice(value.as_bytes());
        }
        push_u32(&mut bytes, FLAG_EXTENSIONS);
        for id in [authority, confidence, derivation] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, 0);
        for id in [algorithm, digest_value, evidence_id, locator, source_kind] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, extension_key);
        push_u32(&mut bytes, extension_value);
        for id in [fact_id, fact_type, freshness, input_digest] {
            push_u32(&mut bytes, id);
        }
        for id in [
            object_id,
            scheme,
            object_kind,
            scope,
            predicate,
            provider,
            version,
            scope,
        ] {
            push_u32(&mut bytes, id);
        }
        for id in [subject_id, scheme, subject_kind, scope] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, lifecycle);

        let parsed = compose_fact_canonical(&bytes).expect("parsed");
        let rendered = canonical_via_render(&bytes).expect("rendered");
        assert_eq!(parsed, rendered);
    }

    #[test]
    fn rejects_trailing_bytes_after_facts() {
        let mut bytes = Vec::from(*COMPACT_FACT_MAGIC);
        push_u32(&mut bytes, COMPACT_FACT_VERSION);
        push_u32(&mut bytes, 0);
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, 0);
        bytes.push(0xff);
        assert_eq!(compose_fact_canonical(&bytes), Err(ComposeError::Invalid));
    }

    #[test]
    fn rejects_invalid_utf8_in_string_table() {
        let mut bytes = Vec::from(*COMPACT_FACT_MAGIC);
        push_u32(&mut bytes, COMPACT_FACT_VERSION);
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, 1);
        bytes.push(0xff);
        assert_eq!(compose_fact_canonical(&bytes), Err(ComposeError::Invalid));
    }

    #[test]
    fn rejects_out_of_range_string_index() {
        let mut table = vec![String::new(), "x".to_owned()];
        let mut bytes = Vec::from(*COMPACT_FACT_MAGIC);
        push_u32(&mut bytes, COMPACT_FACT_VERSION);
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, table.len() as u32);
        for value in &table {
            push_u32(&mut bytes, value.len() as u32);
            bytes.extend_from_slice(value.as_bytes());
        }
        push_u32(&mut bytes, 0);
        push_u32(&mut bytes, 99);
        assert_eq!(compose_fact_canonical(&bytes), Err(ComposeError::Invalid));
    }

    #[test]
    fn extensions_are_sorted_in_canonical_output() {
        let mut table = vec![String::new()];
        let authority = push_string(&mut table, "observed");
        let confidence = push_string(&mut table, "1");
        let derivation = push_string(&mut table, "extracted");
        let z_key = push_string(&mut table, "z");
        let a_key = push_string(&mut table, "a");
        let z_val = push_string(&mut table, "1");
        let a_val = push_string(&mut table, "2");
        let fact_id = push_string(&mut table, "fact:1");
        let fact_type = push_string(&mut table, "t");
        let freshness = push_string(&mut table, "current");
        let input_digest = push_string(&mut table, "{\"algorithm\":\"sha256\",\"value\":\"ab\"}");
        let object_id = push_string(&mut table, "module:left");
        let scheme = push_string(
            &mut table,
            "{\"id\":\"workspai.graph.portable-entity\",\"version\":\"1\"}",
        );
        let object_kind = push_string(&mut table, "module");
        let scope = push_string(
            &mut table,
            "{\"kind\":\"project\",\"projectIds\":[\"app\"]}",
        );
        let predicate = push_string(&mut table, "imports");
        let provider = push_string(&mut table, "provider");
        let version = push_string(&mut table, "1");
        let subject_id = push_string(&mut table, "file:src/a.ts");
        let subject_kind = push_string(&mut table, "file");

        let mut bytes = Vec::new();
        bytes.extend_from_slice(COMPACT_FACT_MAGIC);
        push_u32(&mut bytes, COMPACT_FACT_VERSION);
        push_u32(&mut bytes, 1);
        push_u32(&mut bytes, table.len() as u32);
        for value in &table {
            push_u32(&mut bytes, value.len() as u32);
            bytes.extend_from_slice(value.as_bytes());
        }
        push_u32(&mut bytes, FLAG_EXTENSIONS);
        for id in [authority, confidence, derivation] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 0);
        push_u32(&mut bytes, 2);
        push_u32(&mut bytes, z_key);
        push_u32(&mut bytes, z_val);
        push_u32(&mut bytes, a_key);
        push_u32(&mut bytes, a_val);
        for id in [fact_id, fact_type, freshness, input_digest] {
            push_u32(&mut bytes, id);
        }
        for id in [
            object_id,
            scheme,
            object_kind,
            scope,
            predicate,
            provider,
            version,
            scope,
        ] {
            push_u32(&mut bytes, id);
        }
        for id in [subject_id, scheme, subject_kind, scope] {
            push_u32(&mut bytes, id);
        }
        push_u32(&mut bytes, 0);

        let rendered = compose_fact_canonical(&bytes).expect("canonical");
        assert!(rendered[0].contains("\"a\":\"2\",\"z\":\"1\""));
    }

    #[test]
    fn rejects_truncated_input() {
        assert_eq!(compose_fact_canonical(b"WGF"), Err(ComposeError::Truncated));
    }

    #[test]
    fn rejects_unterminated_varint() {
        let mut bytes = Vec::from(*COMPACT_FACT_MAGIC);
        push_u32(&mut bytes, COMPACT_FACT_VARINT_VERSION);
        bytes.extend_from_slice(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x80]);
        assert_eq!(compose_fact_canonical(&bytes), Err(ComposeError::Invalid));
    }
}
