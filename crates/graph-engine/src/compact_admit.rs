//! Semantic admission for WGF1/WGF2 compact batches.
//!
//! Validates the complete payload against provider capabilities and declared
//! identity — not header counts alone. Facts stay in Rust-owned compact form;
//! this path does not build TypeScript fact trees.

use crate::compose::{
    parse_compact_batch, ComposeError, ParsedCompactFact, ParsedObject, MAX_COMPACT_FACTS,
    MAX_COMPACT_INPUT_BYTES,
};
use crate::json_strict;
use crate::sha256::{hex32, Sha256};
use std::collections::HashSet;

pub const COMPACT_ADMIT_REQUEST_MAGIC: &[u8; 4] = b"CA1\0";
pub const COMPACT_ADMIT_REQUEST_VERSION: u32 = 1;
pub const COMPACT_ADMIT_RECEIPT_MAGIC: &[u8; 4] = b"CAR\0";
pub const COMPACT_ADMIT_RECEIPT_VERSION: u32 = 1;

/// ABI / host rejection codes (distinct from ComposeError and other WASM ranges).
pub const ADMIT_FAMILY: i32 = -90;
pub const ADMIT_RELATION: i32 = -91;
pub const ADMIT_ENTITY: i32 = -92;
pub const ADMIT_FACT_ID: i32 = -93;
pub const ADMIT_PROVIDER: i32 = -94;
pub const ADMIT_CLAIM: i32 = -95;
pub const ADMIT_OWNERSHIP: i32 = -96;
pub const ADMIT_SCOPE: i32 = -97;
pub const ADMIT_DUPLICATE: i32 = -98;
pub const ADMIT_COUNT: i32 = -99;
pub const ADMIT_CONTEXT: i32 = -100;
pub const ADMIT_OUTPUT_TOO_SMALL: i32 = -101;
pub const ADMIT_SEMANTIC: i32 = -102;

const PORTABLE_IDENTITY_SCHEME_ID: &str = "workspai.graph.portable-entity";
const PORTABLE_IDENTITY_SCHEME_VERSION: &str = "1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CompactAdmitError {
    Wire(ComposeError),
    Context,
    Count,
    FactId,
    Duplicate,
    Family,
    Relation,
    Entity,
    Claim,
    Provider,
    Scope,
    Ownership,
    Limit,
    Semantic,
}

impl CompactAdmitError {
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::Wire(ComposeError::Truncated) => ComposeError::Truncated.abi_code(),
            Self::Wire(ComposeError::Limit) | Self::Limit => ComposeError::Limit.abi_code(),
            Self::Wire(ComposeError::Invalid) => ComposeError::Invalid.abi_code(),
            Self::Context => ADMIT_CONTEXT,
            Self::Count => ADMIT_COUNT,
            Self::FactId => ADMIT_FACT_ID,
            Self::Duplicate => ADMIT_DUPLICATE,
            Self::Family => ADMIT_FAMILY,
            Self::Relation => ADMIT_RELATION,
            Self::Entity => ADMIT_ENTITY,
            Self::Claim => ADMIT_CLAIM,
            Self::Provider => ADMIT_PROVIDER,
            Self::Scope => ADMIT_SCOPE,
            Self::Ownership => ADMIT_OWNERSHIP,
            Self::Semantic => ADMIT_SEMANTIC,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactAdmitReceipt {
    pub fact_count: u32,
    pub content_digest_hex: String,
    pub fact_ids: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct CompactAdmitCapabilities<'a> {
    pub fact_families: &'a [&'a str],
    pub relation_kinds: &'a [&'a str],
    pub entity_kinds: &'a [&'a str],
    pub allowed_claims: &'a [&'a str],
}

#[derive(Clone, Debug)]
pub struct CompactAdmitRequest<'a> {
    pub bytes: &'a [u8],
    pub provider_id: &'a str,
    pub provider_version: &'a str,
    pub max_facts: u32,
    pub declared_fact_ids: &'a [&'a str],
    pub batch_scope_json: &'a str,
    pub input_locators: &'a [&'a str],
    pub capabilities: CompactAdmitCapabilities<'a>,
}

// Context proofs are request-local: no capability/ownership authorization is
// retained across admissions. Small manifests avoid hash allocation entirely.
enum Membership<'a> {
    Linear(&'a [&'a str]),
    Indexed(HashSet<&'a str>),
}
impl<'a> Membership<'a> {
    fn new(values: &'a [&'a str]) -> Self {
        if values.len() <= 8 {
            Self::Linear(values)
        } else {
            Self::Indexed(values.iter().copied().collect())
        }
    }
    fn contains(&self, value: &str) -> bool {
        match self {
            Self::Linear(values) => values.contains(&value),
            Self::Indexed(values) => values.contains(value),
        }
    }
}
struct AdmissionMembership<'a> {
    families: Membership<'a>,
    relations: Membership<'a>,
    entities: Membership<'a>,
    claims: Membership<'a>,
    locators: Membership<'a>,
}
impl<'a> AdmissionMembership<'a> {
    fn new(request: &'a CompactAdmitRequest<'a>) -> Self {
        Self {
            families: Membership::new(request.capabilities.fact_families),
            relations: Membership::new(request.capabilities.relation_kinds),
            entities: Membership::new(request.capabilities.entity_kinds),
            claims: Membership::new(request.capabilities.allowed_claims),
            locators: Membership::new(request.input_locators),
        }
    }
}

fn valid_portable_identifier(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 512 {
        return false;
    }
    let first = bytes[0];
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    bytes[1..].iter().all(|byte| {
        byte.is_ascii_lowercase()
            || byte.is_ascii_digit()
            || matches!(*byte, b'.' | b'_' | b':' | b'/' | b'#' | b'@' | b'+' | b'-')
    })
}

fn valid_digest_value(value: &str) -> bool {
    let len = value.len();
    (32..=256).contains(&len)
        && value
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9'))
}

fn valid_identity_scheme_json(value: &str) -> bool {
    let Ok(fields) = json_strict::top_level_string_object(value) else {
        return false;
    };
    // The strict parser rejects duplicate/nested keys. Avoid allocating a second
    // hash table for this fixed two-field contract.
    fields.len() == 2
        && fields
            .iter()
            .any(|&(key, value)| key == "id" && value == PORTABLE_IDENTITY_SCHEME_ID)
        && fields
            .iter()
            .any(|&(key, value)| key == "version" && value == PORTABLE_IDENTITY_SCHEME_VERSION)
}

fn valid_digest_json(value: &str) -> bool {
    let Ok(fields) = json_strict::top_level_string_object(value) else {
        return false;
    };
    let field = |name| {
        fields
            .iter()
            .find(|&&(key, _)| key == name)
            .map(|&(_, value)| value)
    };
    let Some(algorithm) = field("algorithm") else {
        return false;
    };
    let Some(digest) = field("value") else {
        return false;
    };
    if !valid_portable_identifier(algorithm) || !valid_digest_value(digest) {
        return false;
    }
    match (fields.len(), field("canonicalization")) {
        (2, None) => true,
        (3, Some(canonicalization)) => valid_portable_identifier(canonicalization),
        _ => false,
    }
}

pub(crate) fn valid_lifecycle(entries: &[&str]) -> bool {
    if entries.is_empty() || entries.len() > 4 {
        return false;
    }
    let mut seen = 0u8;
    for entry in entries {
        let bit = match *entry {
            "input-change" => 1,
            "deletion" => 2,
            "expiry" => 4,
            "provider-change" => 8,
            _ => return false,
        };
        if seen & bit != 0 {
            return false;
        }
        seen |= bit;
    }
    true
}

fn valid_confidence_json(value: &str) -> bool {
    match value.parse::<f64>() {
        Ok(parsed) => parsed.is_finite() && (0.0..=1.0).contains(&parsed),
        Err(_) => false,
    }
}

fn valid_claim(derivation: &str, authority: &str) -> bool {
    matches!(
        derivation,
        "observed" | "extracted" | "declared" | "computed" | "inferred" | "generated" | "imported"
    ) && matches!(authority, "observed" | "declared" | "verified" | "inferred")
        && !(derivation == "inferred" && authority == "verified")
}

#[derive(Default)]
struct ValidatedFragments<'a> {
    identity_schemes: HashSet<&'a str>,
    input_digests: HashSet<&'a str>,
    confidences: HashSet<&'a str>,
    identifiers: HashSet<&'a str>,
    digest_values: HashSet<&'a str>,
}

impl<'a> ValidatedFragments<'a> {
    // Immutable borrowed strings; these proofs never outlive this admission
    // request and do not cache context-dependent capabilities or ownership.
    fn identifier(&mut self, value: &'a str) -> bool {
        self.identifiers.contains(value)
            || (valid_portable_identifier(value) && self.identifiers.insert(value))
    }

    fn digest_value(&mut self, value: &'a str) -> bool {
        self.digest_values.contains(value)
            || (valid_digest_value(value) && self.digest_values.insert(value))
    }

    fn confidence(&mut self, value: &'a str) -> bool {
        self.confidences.contains(value)
            || (valid_confidence_json(value) && self.confidences.insert(value))
    }

    fn identity_scheme(&mut self, value: &'a str) -> bool {
        self.identity_schemes.contains(value)
            || (valid_identity_scheme_json(value) && self.identity_schemes.insert(value))
    }

    fn input_digest(&mut self, value: &'a str) -> bool {
        self.input_digests.contains(value)
            || (valid_digest_json(value) && self.input_digests.insert(value))
    }
}

fn admit_entity<'a>(
    entity: &crate::compose::ParsedEntity<'a>,
    request: &CompactAdmitRequest<'_>,
    fragments: &mut ValidatedFragments<'a>,
    membership: &AdmissionMembership<'_>,
) -> Result<(), CompactAdmitError> {
    if !fragments.identifier(entity.id) || !fragments.identifier(entity.kind) {
        return Err(CompactAdmitError::Semantic);
    }
    if !fragments.identity_scheme(entity.identity_scheme) {
        return Err(CompactAdmitError::Semantic);
    }
    if !membership.entities.contains(entity.kind) {
        return Err(CompactAdmitError::Entity);
    }
    if !request.batch_scope_json.is_empty() && entity.scope != request.batch_scope_json {
        return Err(CompactAdmitError::Scope);
    }
    Ok(())
}

fn admit_fact<'a>(
    fact: &ParsedCompactFact<'a>,
    request: &CompactAdmitRequest<'_>,
    seen_ids: &mut HashSet<&'a str>,
    encoded_ids: &mut Vec<&'a str>,
    fragments: &mut ValidatedFragments<'a>,
    membership: &AdmissionMembership<'_>,
) -> Result<(), CompactAdmitError> {
    if !valid_portable_identifier(fact.fact_id)
        || !valid_portable_identifier(fact.fact_type)
        || !valid_portable_identifier(fact.predicate)
    {
        return Err(CompactAdmitError::Semantic);
    }
    if !seen_ids.insert(fact.fact_id) {
        return Err(CompactAdmitError::Duplicate);
    }
    encoded_ids.push(fact.fact_id);

    if !membership.families.contains(fact.fact_type) {
        return Err(CompactAdmitError::Family);
    }
    if !membership.relations.contains(fact.predicate) {
        return Err(CompactAdmitError::Relation);
    }
    admit_entity(&fact.subject, request, fragments, membership)?;
    match &fact.object {
        ParsedObject::Entity(entity) => admit_entity(entity, request, fragments, membership)?,
        ParsedObject::Literal { .. } => {}
    }
    if !fragments.confidence(fact.confidence) {
        return Err(CompactAdmitError::Semantic);
    }
    if !valid_claim(fact.derivation, fact.authority) {
        return Err(CompactAdmitError::Claim);
    }
    if !request.capabilities.allowed_claims.is_empty()
        && !membership.claims.contains(fact.authority)
        && !membership.claims.contains(fact.derivation)
    {
        return Err(CompactAdmitError::Claim);
    }
    if fact.provenance_id != request.provider_id
        || fact.provenance_version != request.provider_version
    {
        return Err(CompactAdmitError::Provider);
    }
    if !fragments.identifier(fact.provenance_id) || !fragments.identifier(fact.provenance_version) {
        return Err(CompactAdmitError::Semantic);
    }
    if !request.batch_scope_json.is_empty() {
        if fact.scope != request.batch_scope_json {
            return Err(CompactAdmitError::Scope);
        }
    }
    if !fragments.input_digest(fact.input_digest) {
        return Err(CompactAdmitError::Semantic);
    }
    if fact.evidence.is_empty() {
        return Err(CompactAdmitError::Ownership);
    }
    for evidence in &fact.evidence {
        if !valid_portable_identifier(evidence.id)
            || !fragments.identifier(evidence.source_kind)
            || !fragments.identifier(evidence.algorithm)
            || !fragments.digest_value(evidence.value)
        {
            return Err(CompactAdmitError::Semantic);
        }
        if let Some(canonicalization) = evidence.canonicalization {
            if !fragments.identifier(canonicalization) {
                return Err(CompactAdmitError::Semantic);
            }
        }
        if !request.input_locators.is_empty() && !membership.locators.contains(evidence.locator) {
            return Err(CompactAdmitError::Ownership);
        }
    }
    if !matches!(fact.freshness_status, "current" | "stale" | "unknown") {
        return Err(CompactAdmitError::Semantic);
    }
    if !valid_lifecycle(&fact.lifecycle) {
        return Err(CompactAdmitError::Semantic);
    }
    Ok(())
}

/// Admit a compact batch: full decode + capability/identity/ownership binding.
pub fn admit_compact_batch(
    request: &CompactAdmitRequest<'_>,
) -> Result<CompactAdmitReceipt, CompactAdmitError> {
    if request.bytes.is_empty() || request.bytes.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(CompactAdmitError::Limit);
    }
    if request.max_facts == 0 {
        return Err(CompactAdmitError::Context);
    }
    // Provider maxFacts may exceed the compact wire ceiling; enforce the tighter
    // of the two against the declared/encoded count, not against the limit field.
    let effective_max = (request.max_facts as usize).min(MAX_COMPACT_FACTS);
    if request.declared_fact_ids.is_empty() || request.declared_fact_ids.len() > effective_max {
        return Err(CompactAdmitError::Count);
    }
    let mut declared = HashSet::with_capacity(request.declared_fact_ids.len());
    for id in request.declared_fact_ids {
        if id.is_empty() || !declared.insert(*id) {
            return Err(CompactAdmitError::Duplicate);
        }
    }

    let mut seen_ids = HashSet::with_capacity(request.declared_fact_ids.len());
    let mut encoded_ids = Vec::with_capacity(request.declared_fact_ids.len());
    let mut fragments = ValidatedFragments::default();
    let membership = AdmissionMembership::new(request);
    let mut semantic: Option<CompactAdmitError> = None;
    let walk = parse_compact_batch(request.bytes, |fact| {
        match admit_fact(
            &fact,
            request,
            &mut seen_ids,
            &mut encoded_ids,
            &mut fragments,
            &membership,
        ) {
            Ok(()) => Ok(()),
            Err(error) => {
                if semantic.is_none() {
                    semantic = Some(error);
                }
                Err(ComposeError::Invalid)
            }
        }
    });
    if let Err(wire) = walk {
        return Err(semantic.unwrap_or(CompactAdmitError::Wire(wire)));
    }

    if encoded_ids.len() != declared.len() {
        return Err(CompactAdmitError::Count);
    }
    if encoded_ids.len() > effective_max {
        return Err(CompactAdmitError::Count);
    }
    for id in &encoded_ids {
        if !declared.contains(id) {
            return Err(CompactAdmitError::FactId);
        }
    }

    let mut hasher = Sha256::new();
    hasher.update(request.bytes);
    let digest = hasher.finish();
    Ok(CompactAdmitReceipt {
        fact_count: encoded_ids.len() as u32,
        content_digest_hex: hex32(&digest),
        fact_ids: encoded_ids.into_iter().map(str::to_owned).collect(),
    })
}

struct AdmitReader<'a> {
    input: &'a [u8],
    at: usize,
}

impl<'a> AdmitReader<'a> {
    fn new(input: &'a [u8]) -> Self {
        Self { input, at: 0 }
    }

    fn rest(&self) -> usize {
        self.input.len().saturating_sub(self.at)
    }

    fn u32(&mut self) -> Result<u32, CompactAdmitError> {
        if self.rest() < 4 {
            return Err(CompactAdmitError::Context);
        }
        let bytes: [u8; 4] = self.input[self.at..self.at + 4]
            .try_into()
            .map_err(|_| CompactAdmitError::Context)?;
        self.at += 4;
        Ok(u32::from_le_bytes(bytes))
    }

    fn bytes(&mut self, length: usize) -> Result<&'a [u8], CompactAdmitError> {
        if self.rest() < length {
            return Err(CompactAdmitError::Context);
        }
        let slice = &self.input[self.at..self.at + length];
        self.at += length;
        Ok(slice)
    }

    fn string(&mut self) -> Result<&'a str, CompactAdmitError> {
        let length = self.u32()? as usize;
        if length > MAX_COMPACT_INPUT_BYTES {
            return Err(CompactAdmitError::Limit);
        }
        let bytes = self.bytes(length)?;
        std::str::from_utf8(bytes).map_err(|_| CompactAdmitError::Context)
    }

    fn string_list(&mut self, max: usize) -> Result<Vec<&'a str>, CompactAdmitError> {
        let count = self.u32()? as usize;
        if count > max {
            return Err(CompactAdmitError::Limit);
        }
        // Every string requires at least a length word. Reject forged counts
        // before reserving, even when they are below the contractual ceiling.
        if count > self.rest() / 4 {
            return Err(CompactAdmitError::Context);
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.string()?);
        }
        Ok(out)
    }
}

/// Decode CA1 request bytes and run semantic admission.
pub fn admit_compact_request(input: &[u8]) -> Result<CompactAdmitReceipt, CompactAdmitError> {
    if input.len() > MAX_COMPACT_INPUT_BYTES.saturating_add(64 * 1024) {
        return Err(CompactAdmitError::Limit);
    }
    let mut reader = AdmitReader::new(input);
    let magic = reader.bytes(4)?;
    if magic != COMPACT_ADMIT_REQUEST_MAGIC {
        return Err(CompactAdmitError::Context);
    }
    if reader.u32()? != COMPACT_ADMIT_REQUEST_VERSION {
        return Err(CompactAdmitError::Context);
    }
    let provider_id = reader.string()?;
    let provider_version = reader.string()?;
    let max_facts = reader.u32()?;
    let batch_scope_json = reader.string()?;
    let declared_fact_ids = reader.string_list(MAX_COMPACT_FACTS)?;
    let fact_families = reader.string_list(256)?;
    let relation_kinds = reader.string_list(256)?;
    let entity_kinds = reader.string_list(256)?;
    let allowed_claims = reader.string_list(64)?;
    let input_locators = reader.string_list(MAX_COMPACT_FACTS)?;
    let wgf_len = reader.u32()? as usize;
    if wgf_len == 0 || wgf_len > MAX_COMPACT_INPUT_BYTES {
        return Err(CompactAdmitError::Limit);
    }
    let bytes = reader.bytes(wgf_len)?;
    if reader.rest() != 0 {
        return Err(CompactAdmitError::Context);
    }
    admit_compact_batch(&CompactAdmitRequest {
        bytes,
        provider_id,
        provider_version,
        max_facts,
        declared_fact_ids: &declared_fact_ids,
        batch_scope_json,
        input_locators: &input_locators,
        capabilities: CompactAdmitCapabilities {
            fact_families: &fact_families,
            relation_kinds: &relation_kinds,
            entity_kinds: &entity_kinds,
            allowed_claims: &allowed_claims,
        },
    })
}

/// Pack a receipt for the host (CAR\0).
pub fn pack_compact_admit_receipt(receipt: &CompactAdmitReceipt) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        64 + receipt
            .fact_ids
            .iter()
            .map(|id| id.len() + 4)
            .sum::<usize>(),
    );
    out.extend_from_slice(COMPACT_ADMIT_RECEIPT_MAGIC);
    out.extend_from_slice(&COMPACT_ADMIT_RECEIPT_VERSION.to_le_bytes());
    out.extend_from_slice(&receipt.fact_count.to_le_bytes());
    // content_digest_hex is ASCII hex for host simplicity.
    let digest = receipt.content_digest_hex.as_bytes();
    out.extend_from_slice(&(digest.len() as u32).to_le_bytes());
    out.extend_from_slice(digest);
    out.extend_from_slice(&(receipt.fact_ids.len() as u32).to_le_bytes());
    for id in &receipt.fact_ids {
        out.extend_from_slice(&(id.len() as u32).to_le_bytes());
        out.extend_from_slice(id.as_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn membership_matches_linear_for_small_large_duplicate_and_changed_contexts() {
        let owned: Vec<_> = (0..550).map(|n| format!("file:{n}")).collect();
        let refs: Vec<_> = owned.iter().map(String::as_str).collect();
        for size in [0, 1, 8, 9, 550] {
            let values = &refs[..size];
            let index = Membership::new(values);
            for candidate in refs.iter().copied().chain(["missing", ""]) {
                assert_eq!(index.contains(candidate), values.contains(&candidate));
            }
        }
        let repeated = vec!["allowed"; 16];
        assert!(Membership::new(&repeated).contains("allowed"));
        assert!(!Membership::new(&["changed"]).contains("allowed"));
    }

    #[test]
    #[ignore = "explicit alternating request-local context lookup benchmark"]
    fn benchmark_admission_membership() {
        use std::{hint::black_box, time::Instant};
        let owned: Vec<_> = (0..551).map(|n| format!("src/module-{n}.ts")).collect();
        let values: Vec<_> = owned.iter().map(String::as_str).collect();
        let mut old = Vec::new();
        let mut new = Vec::new();
        for round in 0..20 {
            for indexed in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let start = Instant::now();
                let membership = indexed.then(|| Membership::new(&values));
                for n in 0..17400 {
                    let candidate = black_box(values[n % values.len()]);
                    assert!(black_box(match &membership {
                        Some(index) => index.contains(candidate),
                        None => values.contains(&candidate),
                    }));
                }
                let ns = start.elapsed().as_nanos();
                if indexed {
                    new.push(ns)
                } else {
                    old.push(ns)
                }
            }
        }
        old.sort_unstable();
        new.sort_unstable();
        eprintln!(
            "admission_membership_linear_ns={} indexed_ns={}",
            old[10], new[10]
        );
    }

    #[test]
    fn confidence_reuse_never_admits_invalid_or_other_context_values() {
        let mut fragments = ValidatedFragments::default();
        assert!(fragments.confidence("1"));
        assert!(fragments.confidence("1"));
        assert_eq!(fragments.confidences.len(), 1);
        for invalid in ["2", "-0.1", "NaN", "false", "1junk"] {
            assert!(!fragments.confidence(invalid));
        }
        assert_eq!(fragments.confidences.len(), 1);
        assert!(!ValidatedFragments::default().confidence("2"));
    }

    #[test]
    fn repeated_identifier_and_digest_proofs_are_request_local() {
        let digest = "ab".repeat(32);
        let mut fragments = ValidatedFragments::default();
        for _ in 0..1000 {
            assert!(fragments.identifier("file:shared"));
            assert!(fragments.digest_value(&digest));
        }
        assert_eq!(fragments.identifiers.len(), 1);
        assert_eq!(fragments.digest_values.len(), 1);
        for bad in ["", "UpperCase", "with space", "nested\\escape"] {
            assert!(!fragments.identifier(bad));
        }
        assert!(!fragments.digest_value("abnothex"));
        assert_eq!(fragments.identifiers.len(), 1);
        assert_eq!(fragments.digest_values.len(), 1);
        assert!(ValidatedFragments::default().identifiers.is_empty());
    }

    #[test]
    fn lifecycle_bitmask_matches_set_contract_exhaustively() {
        let entries = [
            "input-change",
            "deletion",
            "expiry",
            "provider-change",
            "bad",
        ];
        for length in 0u32..=5 {
            for mut code in 0..entries.len().pow(length) {
                let mut list = Vec::new();
                for _ in 0..length {
                    list.push(entries[code % entries.len()]);
                    code /= entries.len();
                }
                let expected = !list.is_empty()
                    && list.iter().all(|entry| *entry != "bad")
                    && list.iter().copied().collect::<HashSet<_>>().len() == list.len();
                assert_eq!(valid_lifecycle(&list), expected, "{list:?}");
            }
        }
    }

    #[test]
    fn context_lists_reject_impossible_count_before_reservation() {
        let input = 8192u32.to_le_bytes();
        let mut reader = AdmitReader::new(&input);
        assert!(matches!(
            reader.string_list(8192),
            Err(CompactAdmitError::Context)
        ));
    }

    #[test]
    #[ignore = "explicit alternating release-mode validation microbenchmark"]
    fn benchmark_shared_identifier_digest_validation() {
        use std::{hint::black_box, time::Instant};
        let id = format!("file:{}", "abcdef0123456789".repeat(4));
        let digest = "ab".repeat(32);
        let mut baseline = Vec::new();
        let mut optimized = Vec::new();
        for round in 0..20 {
            for cached in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let mut fragments = ValidatedFragments::default();
                let start = Instant::now();
                for _ in 0..10000 {
                    let valid = if cached {
                        fragments.identifier(black_box(&id))
                            && fragments.digest_value(black_box(&digest))
                    } else {
                        valid_portable_identifier(black_box(&id))
                            && valid_digest_value(black_box(&digest))
                    };
                    assert!(black_box(valid));
                }
                let elapsed = start.elapsed().as_nanos();
                if cached {
                    optimized.push(elapsed);
                } else {
                    baseline.push(elapsed);
                }
            }
        }
        baseline.sort_unstable();
        optimized.sort_unstable();
        eprintln!(
            "shared_validation_baseline_ns={} cached_ns={}",
            baseline[10], optimized[10]
        );
    }

    use super::*;
    use crate::compose::{COMPACT_FACT_MAGIC, COMPACT_FACT_VARINT_VERSION};
    use crate::source_file_projection::{
        encode_source_file_compact, SourceFileEntityRef, SourceFileInventoryRow,
        SourceFileProjectionRequest,
    };

    fn entity<'a>(id: &'a str, kind: &'a str, scope: &'a str) -> SourceFileEntityRef<'a> {
        SourceFileEntityRef {
            id,
            kind,
            identity_scheme_json: r#"{"id":"workspai.graph.portable-entity","version":"1"}"#,
            scope_json: scope,
        }
    }

    fn encode_one() -> (Vec<u8>, String) {
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest = "ab".repeat(32);
        let input_digest = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let fact_id = format!("fact:repository-file:00000000:{digest}");
        let bytes = encode_source_file_compact(&SourceFileProjectionRequest {
            subject: entity("repository:demo", "repository", scope),
            scope_json: scope,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            rows: &[SourceFileInventoryRow {
                fact_id: &fact_id,
                evidence_id: "evidence:repository-file:00000000",
                locator: "a.ts",
                digest_algorithm: "sha256",
                digest_value: &digest,
                input_digest_json: &input_digest,
                object: entity("file:a.ts", "file", scope),
            }],
        })
        .expect("encode");
        (bytes, fact_id)
    }

    fn caps_ok<'a>() -> CompactAdmitCapabilities<'a> {
        CompactAdmitCapabilities {
            fact_families: &["source.file"],
            relation_kinds: &["contains"],
            entity_kinds: &["repository", "file"],
            allowed_claims: &["observed"],
        }
    }

    #[test]
    fn indexed_admission_revalidates_each_changed_authorization_context() {
        let (bytes, fact_id) = encode_one();
        let mut families = vec!["unused"; 10];
        families[0] = "source.file";
        let mut relations = vec!["unused"; 10];
        relations[0] = "contains";
        let mut entities = vec!["unused"; 10];
        entities[0] = "repository";
        entities[1] = "file";
        let mut claims = vec!["unused"; 10];
        claims[0] = "observed";
        let mut locators = vec!["unused.ts"; 10];
        locators[0] = "a.ts";
        let denied = vec!["denied"; 10];
        let request = CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            declared_fact_ids: &[fact_id.as_str()],
            batch_scope_json: "",
            input_locators: &locators,
            capabilities: CompactAdmitCapabilities {
                fact_families: &families,
                relation_kinds: &relations,
                entity_kinds: &entities,
                allowed_claims: &claims,
            },
        };
        assert!(admit_compact_batch(&request).is_ok());
        for expected in [
            CompactAdmitError::Family,
            CompactAdmitError::Relation,
            CompactAdmitError::Entity,
            CompactAdmitError::Claim,
            CompactAdmitError::Ownership,
        ] {
            let mut changed = request.clone();
            match expected {
                CompactAdmitError::Family => changed.capabilities.fact_families = &denied,
                CompactAdmitError::Relation => changed.capabilities.relation_kinds = &denied,
                CompactAdmitError::Entity => changed.capabilities.entity_kinds = &denied,
                CompactAdmitError::Claim => changed.capabilities.allowed_claims = &denied,
                CompactAdmitError::Ownership => changed.input_locators = &denied,
                _ => unreachable!(),
            }
            assert_eq!(admit_compact_batch(&changed), Err(expected));
            assert!(admit_compact_batch(&request).is_ok());
        }
    }

    #[test]
    fn admits_valid_source_file_batch() {
        let (bytes, fact_id) = encode_one();
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let receipt = admit_compact_batch(&CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            declared_fact_ids: &[fact_id.as_str()],
            batch_scope_json: scope,
            input_locators: &["a.ts"],
            capabilities: caps_ok(),
        })
        .expect("admit");
        assert_eq!(receipt.fact_count, 1);
        assert_eq!(receipt.fact_ids, vec![fact_id]);
        assert_eq!(receipt.content_digest_hex.len(), 64);
    }

    #[test]
    fn shared_valid_fragments_do_not_admit_later_invalid_values_or_new_context() {
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest = "ab".repeat(32);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let scheme = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
        let invalid_scheme = r#"{"id":"other.scheme","version":"1"}"#;
        let invalid_digest = r#"{"algorithm":"sha256","value":"not-hex"}"#;
        for (second_scheme, second_digest, expected) in [
            (scheme, digest_json.as_str(), None),
            (
                invalid_scheme,
                digest_json.as_str(),
                Some(CompactAdmitError::Semantic),
            ),
            (scheme, invalid_digest, Some(CompactAdmitError::Semantic)),
        ] {
            let row = SourceFileInventoryRow {
                fact_id: "fact:first",
                evidence_id: "evidence:first",
                locator: "a.ts",
                digest_algorithm: "sha256",
                digest_value: &digest,
                input_digest_json: &digest_json,
                object: entity("file:a.ts", "file", scope),
            };
            let rows = [
                row.clone(),
                SourceFileInventoryRow {
                    fact_id: "fact:second",
                    input_digest_json: second_digest,
                    object: SourceFileEntityRef {
                        identity_scheme_json: second_scheme,
                        ..entity("file:b.ts", "file", scope)
                    },
                    ..row
                },
            ];
            let bytes = encode_source_file_compact(&SourceFileProjectionRequest {
                subject: entity("repository:demo", "repository", scope),
                scope_json: scope,
                provider_id: "workspai.graph.provider.repository-files",
                provider_version: "0.1.0-candidate",
                rows: &rows,
            })
            .expect("syntactically valid wire");
            let request = CompactAdmitRequest {
                bytes: &bytes,
                provider_id: "workspai.graph.provider.repository-files",
                provider_version: "0.1.0-candidate",
                max_facts: 10,
                declared_fact_ids: &["fact:first", "fact:second"],
                batch_scope_json: scope,
                input_locators: &["a.ts"],
                capabilities: caps_ok(),
            };
            match expected {
                Some(error) => assert_eq!(admit_compact_batch(&request), Err(error)),
                None => {
                    let receipt = admit_compact_batch(&request).expect("valid shared fragments");
                    assert_eq!(receipt.fact_ids, ["fact:first", "fact:second"]);
                    let mut changed_context = request.clone();
                    changed_context.capabilities.fact_families = &["source.declaration"];
                    assert_eq!(
                        admit_compact_batch(&changed_context),
                        Err(CompactAdmitError::Family)
                    );
                    changed_context = request.clone();
                    changed_context.batch_scope_json =
                        r#"{"kind":"project","projectIds":["other"]}"#;
                    assert_eq!(
                        admit_compact_batch(&changed_context),
                        Err(CompactAdmitError::Scope)
                    );
                }
            }
        }
    }

    #[test]
    fn admits_when_provider_max_facts_exceeds_compact_ceiling() {
        let (bytes, fact_id) = encode_one();
        admit_compact_batch(&CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            max_facts: 100_000,
            declared_fact_ids: &[fact_id.as_str()],
            batch_scope_json: "",
            input_locators: &["a.ts"],
            capabilities: caps_ok(),
        })
        .expect("admit with large provider maxFacts");
    }

    #[test]
    fn rejects_out_of_range_confidence_json() {
        assert!(!valid_confidence_json("2"));
        assert!(!valid_confidence_json("-0.1"));
        assert!(valid_confidence_json("1"));
        assert!(valid_confidence_json("0.98"));
    }

    #[test]
    fn rejects_unsupported_identity_scheme_json() {
        assert!(!valid_identity_scheme_json(
            r#"{"id":"other.scheme","version":"1"}"#
        ));
        assert!(valid_identity_scheme_json(
            r#"{"id":"workspai.graph.portable-entity","version":"1"}"#
        ));
        assert!(!valid_identity_scheme_json(
            r#"{"id":{"nested":"workspai.graph.portable-entity"},"version":"1"}"#
        ));
        assert!(!valid_identity_scheme_json(&format!(
            r#"{{"nested":{{"id":"workspai.graph.portable-entity","version":"1"}}}}"#
        )));
    }

    #[test]
    fn rejects_invalid_digest_and_identifier_shapes() {
        assert!(!valid_digest_json(
            r#"{"algorithm":"sha256","value":"not-hex"}"#
        ));
        assert!(!valid_digest_json(&format!(
            r#"{{"nested":{{"algorithm":"sha256","value":"{}"}}}}"#,
            "ab".repeat(32)
        )));
        assert!(!valid_portable_identifier("fact:has space"));
        assert!(valid_portable_identifier(
            "fact:repository-file:00000000:ab"
        ));
        assert!(valid_digest_json(&format!(
            r#"{{"algorithm":"sha256","value":"{}"}}"#,
            "ab".repeat(32)
        )));
        assert!(valid_digest_json(&format!(
            r#"{{"algorithm":"sha256","value":"{}","canonicalization":"workspai.graph.semantic-fact.v1"}}"#,
            "ab".repeat(32)
        )));
        assert!(!valid_digest_json(&format!(
            r#"{{"algorithm":"sha256","value":"{}","canonicalization":"bad canon"}}"#,
            "ab".repeat(32)
        )));
        assert!(!valid_digest_json(&format!(
            r#"{{"algorithm":"sha256","value":"{}","extra":"nope"}}"#,
            "ab".repeat(32)
        )));
    }

    #[test]
    fn rejects_arbitrary_lifecycle_entries() {
        assert!(!valid_lifecycle(&["arbitrary"]));
        assert!(!valid_lifecycle(&[]));
        assert!(!valid_lifecycle(&["input-change", "input-change"]));
        assert!(valid_lifecycle(&["input-change", "deletion"]));
    }

    #[test]
    fn rejects_truncated_twelve_byte_header() {
        let (bytes, fact_id) = encode_one();
        let truncated = &bytes[..12];
        let err = admit_compact_batch(&CompactAdmitRequest {
            bytes: truncated,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            declared_fact_ids: &[fact_id.as_str()],
            batch_scope_json: "",
            input_locators: &[],
            capabilities: caps_ok(),
        })
        .expect_err("truncated");
        assert!(matches!(
            err,
            CompactAdmitError::Wire(ComposeError::Truncated)
                | CompactAdmitError::Wire(ComposeError::Invalid)
                | CompactAdmitError::Wire(ComposeError::Limit)
        ));
        // Header-only shape still looks like WGF1 v2 count=1.
        assert_eq!(&truncated[..4], COMPACT_FACT_MAGIC);
        assert_eq!(
            u32::from_le_bytes(truncated[4..8].try_into().unwrap()),
            COMPACT_FACT_VARINT_VERSION
        );
    }

    #[test]
    fn rejects_declared_fact_ids_that_differ_from_encoded() {
        let (bytes, _fact_id) = encode_one();
        let err = admit_compact_batch(&CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            declared_fact_ids: &["fact:fake"],
            batch_scope_json: "",
            input_locators: &[],
            capabilities: caps_ok(),
        })
        .expect_err("fake id");
        assert_eq!(err, CompactAdmitError::FactId);
    }

    #[test]
    fn rejects_disallowed_entity_and_relation_kinds() {
        let (bytes, fact_id) = encode_one();
        let err = admit_compact_batch(&CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            declared_fact_ids: &[fact_id.as_str()],
            batch_scope_json: "",
            input_locators: &[],
            capabilities: CompactAdmitCapabilities {
                fact_families: &["source.file"],
                relation_kinds: &["imports"],
                entity_kinds: &["repository"],
                allowed_claims: &["observed"],
            },
        })
        .expect_err("capabilities");
        assert!(matches!(
            err,
            CompactAdmitError::Relation | CompactAdmitError::Entity
        ));
    }

    #[test]
    fn rejects_provider_mismatch() {
        let (bytes, fact_id) = encode_one();
        let err = admit_compact_batch(&CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "other.provider",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            declared_fact_ids: &[fact_id.as_str()],
            batch_scope_json: "",
            input_locators: &[],
            capabilities: caps_ok(),
        })
        .expect_err("provider");
        assert_eq!(err, CompactAdmitError::Provider);
    }

    #[test]
    fn rejects_evidence_locator_outside_inputs() {
        let (bytes, fact_id) = encode_one();
        let err = admit_compact_batch(&CompactAdmitRequest {
            bytes: &bytes,
            provider_id: "workspai.graph.provider.repository-files",
            provider_version: "0.1.0-candidate",
            max_facts: 10,
            declared_fact_ids: &[fact_id.as_str()],
            batch_scope_json: "",
            input_locators: &["other.ts"],
            capabilities: caps_ok(),
        })
        .expect_err("ownership");
        assert_eq!(err, CompactAdmitError::Ownership);
    }

    #[test]
    fn ca1_roundtrip_packs_receipt() {
        let (bytes, fact_id) = encode_one();
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let mut req = Vec::new();
        req.extend_from_slice(COMPACT_ADMIT_REQUEST_MAGIC);
        req.extend_from_slice(&COMPACT_ADMIT_REQUEST_VERSION.to_le_bytes());
        for s in [
            "workspai.graph.provider.repository-files",
            "0.1.0-candidate",
        ] {
            req.extend_from_slice(&(s.len() as u32).to_le_bytes());
            req.extend_from_slice(s.as_bytes());
        }
        req.extend_from_slice(&10u32.to_le_bytes());
        req.extend_from_slice(&(scope.len() as u32).to_le_bytes());
        req.extend_from_slice(scope.as_bytes());
        req.extend_from_slice(&1u32.to_le_bytes());
        req.extend_from_slice(&(fact_id.len() as u32).to_le_bytes());
        req.extend_from_slice(fact_id.as_bytes());
        for list in [
            &["source.file"][..],
            &["contains"][..],
            &["repository", "file"][..],
            &["observed"][..],
            &["a.ts"][..],
        ] {
            req.extend_from_slice(&(list.len() as u32).to_le_bytes());
            for item in list {
                req.extend_from_slice(&(item.len() as u32).to_le_bytes());
                req.extend_from_slice(item.as_bytes());
            }
        }
        req.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        req.extend_from_slice(&bytes);
        let receipt = admit_compact_request(&req).expect("ca1");
        let packed = pack_compact_admit_receipt(&receipt);
        assert!(packed.starts_with(COMPACT_ADMIT_RECEIPT_MAGIC));
        assert_eq!(receipt.fact_count, 1);
    }
}
