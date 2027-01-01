//! Bounded proof-query path enumeration. Product requests use GQ3 records;
//! Rust owns validation, edge filtering and traversal. JSON remains an oracle
//! input for fixture parity.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::iter::Peekable;
use std::slice::Iter;
use std::sync::{Arc, Mutex};

pub(crate) const MAX_NODES: usize = 100_000;
pub(crate) const MAX_EDGES: usize = 500_000;
const MAX_PAGE_FACT_IDS: usize = 100_000;
const MAX_PAGE_EVIDENCE_REFS: usize = 1_000_000;
const MAX_PAGE_EVIDENCE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PAGE_FACT_ID_BYTES: usize = 8 * 1024 * 1024;
const MAX_QUERY_FACT_ID_REFS: usize = 1_000_000;
const MAX_QUERY_FACT_ID_BYTES: usize = 8 * 1024 * 1024;
const MAX_QUERY_EVIDENCE_ID_REFS: usize = 1_000_000;
const MAX_QUERY_EVIDENCE_ID_BYTES: usize = 8 * 1024 * 1024;
const MAX_QUERY_DISPUTES: usize = 100_000;
const MAX_QUERY_DISPUTE_FACT_REFS: usize = 1_000_000;
const MAX_QUERY_DISPUTE_FACT_BYTES: usize = 8 * 1024 * 1024;
const MAX_QUERY_UNRESOLVED: usize = 100_000;
const MAX_QUERY_UNRESOLVED_CANDIDATES: usize = 1_000_000;
const MAX_QUERY_UNRESOLVED_BYTES: usize = 8 * 1024 * 1024;
const MAX_PENDING: usize = 50_000;
const MAX_PATHS: usize = 1_000_000;
const MAX_HOST_ORDERING_PATHS: usize = 10_000;
const MAX_INPUT: usize = crate::compose::MAX_COMPACT_INPUT_BYTES;
const MAX_OUTPUT: usize = 16 * 1024 * 1024;
const MAX_PAGE_SIZE: usize = 1_000;
pub(crate) const MAX_SCOPE_MASK_CACHE_ENTRIES: usize = 4;
const MAX_SCOPE_MASK_CACHE_BYTES: usize = 1024 * 1024;
const MAX_SCOPE_MASK_KEY_BYTES: usize = 4096;
pub(crate) const MAX_RELATION_INDEX_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_PROOF_INDEX_BYTES: usize = 4 * 1024 * 1024;

struct Edge<'a> {
    id: &'a str,
    from: usize,
    to: usize,
    relation: &'a str,
    semantics: &'a str,
    state: &'a str,
    proof: &'a str,
    confidence: f64,
    freshness: &'a str,
}

pub(crate) enum QueryScope<'a> {
    Json(&'a Value),
    JsonText(&'a str),
    Missing,
}

pub(crate) struct QueryNode<'a> {
    pub(crate) id: &'a str,
    pub(crate) kind: &'a str,
    pub(crate) scope: QueryScope<'a>,
}

pub(crate) struct QueryEdge<'a> {
    pub(crate) id: &'a str,
    pub(crate) from: &'a str,
    pub(crate) to: &'a str,
    pub(crate) relation: &'a str,
    pub(crate) semantics: &'a str,
    pub(crate) state: &'a str,
    pub(crate) proof: &'a str,
    pub(crate) confidence: f64,
    pub(crate) freshness: &'a str,
    pub(crate) fact_ids: Vec<&'a str>,
    pub(crate) evidence_ids: Vec<&'a str>,
}

/// A query view over either stateless decoded records or an immutable packed
/// snapshot. Resident implementations can provide rows on demand and avoid
/// allocating a second full set of node/edge records for every request.
pub(crate) trait QueryRecordSource {
    fn node_count(&self) -> usize;
    fn edge_count(&self) -> usize;
    fn node(&self, index: usize) -> Result<QueryNode<'_>, ()>;
    fn edge(&self, index: usize) -> Result<QueryEdge<'_>, ()>;
    fn visit_edge_fact_ids(
        &self,
        index: usize,
        visitor: &mut dyn FnMut(&str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        for fact_id in self.edge(index)?.fact_ids {
            visitor(fact_id)?;
        }
        Ok(())
    }
    fn visit_edge_evidence_ids(
        &self,
        index: usize,
        visitor: &mut dyn FnMut(usize, &str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        for (position, evidence_id) in self.edge(index)?.evidence_ids.into_iter().enumerate() {
            visitor(position, evidence_id)?;
        }
        Ok(())
    }
}

struct BinaryQueryNode<'a> {
    id: &'a str,
    kind: &'a str,
    scope_index: Option<usize>,
}

struct BinaryQueryRecords<'a> {
    nodes: Vec<BinaryQueryNode<'a>>,
    edges: Vec<QueryEdge<'a>>,
    fact_ids: Vec<Vec<&'a str>>,
    evidence_ids: Vec<Vec<&'a str>>,
    scopes: Vec<Value>,
}

impl QueryRecordSource for BinaryQueryRecords<'_> {
    fn node_count(&self) -> usize {
        self.nodes.len()
    }

    fn edge_count(&self) -> usize {
        self.edges.len()
    }

    fn node(&self, index: usize) -> Result<QueryNode<'_>, ()> {
        let node = self.nodes.get(index).ok_or(())?;
        let scope = match node.scope_index {
            Some(index) => QueryScope::Json(self.scopes.get(index).ok_or(())?),
            None => QueryScope::Missing,
        };
        Ok(QueryNode {
            id: node.id,
            kind: node.kind,
            scope,
        })
    }

    fn edge(&self, index: usize) -> Result<QueryEdge<'_>, ()> {
        self.edges
            .get(index)
            .map(|edge| QueryEdge {
                id: edge.id,
                from: edge.from,
                to: edge.to,
                relation: edge.relation,
                semantics: edge.semantics,
                state: edge.state,
                proof: edge.proof,
                confidence: edge.confidence,
                freshness: edge.freshness,
                fact_ids: Vec::new(),
                evidence_ids: Vec::new(),
            })
            .ok_or(())
    }

    fn visit_edge_fact_ids(
        &self,
        index: usize,
        visitor: &mut dyn FnMut(&str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        for fact_id in self.fact_ids.get(index).ok_or(())? {
            visitor(fact_id)?;
        }
        Ok(())
    }

    fn visit_edge_evidence_ids(
        &self,
        index: usize,
        visitor: &mut dyn FnMut(usize, &str) -> Result<(), ()>,
    ) -> Result<(), ()> {
        for (position, evidence_id) in self.evidence_ids.get(index).ok_or(())?.iter().enumerate() {
            visitor(position, evidence_id)?;
        }
        Ok(())
    }
}

struct BinaryQueryReader<'a> {
    input: &'a [u8],
    at: usize,
}

impl<'a> BinaryQueryReader<'a> {
    fn new(input: &'a [u8]) -> Self {
        Self { input, at: 0 }
    }

    fn rest(&self) -> usize {
        self.input.len().saturating_sub(self.at)
    }

    fn bytes(&mut self, count: usize) -> Result<&'a [u8], ()> {
        let end = self.at.checked_add(count).ok_or(())?;
        let value = self.input.get(self.at..end).ok_or(())?;
        self.at = end;
        Ok(value)
    }

    fn u32(&mut self) -> Result<u32, ()> {
        Ok(u32::from_le_bytes(
            self.bytes(4)?.try_into().map_err(|_| ())?,
        ))
    }

    fn text(&mut self) -> Result<&'a str, ()> {
        let length = self.u32()? as usize;
        if length > MAX_INPUT {
            return Err(());
        }
        std::str::from_utf8(self.bytes(length)?).map_err(|_| ())
    }
}

/// Immutable lookup data for a validated resident packed snapshot. It keeps
/// graph-wide string matching and endpoint resolution out of repeated queries.
pub(crate) struct QueryTopologyIndex {
    pub(crate) node_index: HashMap<String, usize>,
    pub(crate) edge_endpoints: Vec<Option<(usize, usize)>>,
    pub(crate) edge_order: Vec<usize>,
    pub(crate) edge_order_rank: Vec<u32>,
    pub(crate) outgoing_offsets: Vec<u32>,
    pub(crate) outgoing_edges: Vec<u32>,
    pub(crate) incoming_offsets: Vec<u32>,
    pub(crate) incoming_edges: Vec<u32>,
    pub(crate) relation_index: Option<RelationIndex>,
    pub(crate) proof_index: Option<ProofIndex>,
    pub(crate) has_unresolved_endpoints: bool,
    pub(crate) duplicate_nodes: bool,
    pub(crate) duplicate_edges: bool,
    pub(crate) scope_masks: Mutex<VecDeque<(String, Arc<[bool]>)>>,
}

pub(crate) struct RelationIndex {
    pub(crate) ranges: Vec<RelationEdgeRange>,
    pub(crate) edge_indexes: Vec<u32>,
}

pub(crate) struct RelationEdgeRange {
    pub(crate) relation: String,
    pub(crate) start: usize,
    pub(crate) end: usize,
}

pub(crate) struct ProofIndex {
    /// Non-disputed, queryable edges grouped by proof rank 0..=3.
    pub(crate) ranges: Vec<ProofEdgeRange>,
    pub(crate) edge_indexes: Vec<u32>,
    /// Disputed state/proof edges are admitted only when includeDisputed is true.
    pub(crate) disputed_edge_indexes: Vec<u32>,
}

pub(crate) struct ProofEdgeRange {
    pub(crate) rank: u8,
    pub(crate) start: usize,
    pub(crate) end: usize,
}

impl QueryTopologyIndex {
    fn relation_candidate_count(&self, relations: &HashSet<&str>) -> Result<Option<usize>, ()> {
        if relations.is_empty() {
            return Ok(None);
        }
        let Some(relation_index) = self.relation_index.as_ref() else {
            return Ok(None);
        };
        let mut count = 0usize;
        for relation in relations {
            if let Ok(index) = relation_index
                .ranges
                .binary_search_by(|entry| entry.relation.as_str().cmp(relation))
            {
                let range = &relation_index.ranges[index];
                count = count
                    .checked_add(range.end.checked_sub(range.start).ok_or(())?)
                    .ok_or(())?;
            }
        }
        Ok((count < self.edge_order.len()).then_some(count))
    }

    fn proof_candidate_count(
        &self,
        minimum_proof: u8,
        include_disputed: bool,
    ) -> Result<Option<usize>, ()> {
        let Some(proof_index) = self.proof_index.as_ref() else {
            return Ok(None);
        };
        let mut count = 0usize;
        for range in proof_index
            .ranges
            .iter()
            .filter(|range| range.rank >= minimum_proof)
        {
            count = count
                .checked_add(range.end.checked_sub(range.start).ok_or(())?)
                .ok_or(())?;
        }
        if include_disputed {
            count = count
                .checked_add(proof_index.disputed_edge_indexes.len())
                .ok_or(())?;
        }
        Ok((count < self.edge_order.len()).then_some(count))
    }

    /// Selects the smaller immutable resident candidate index, then restores
    /// canonical edge order. The normal edge scan remains the fallback when
    /// neither predicate is selective or its corresponding index was not
    /// retained under the snapshot's explicit memory budget.
    pub(crate) fn query_candidates(
        &self,
        relations: &HashSet<&str>,
        minimum_proof: u8,
        include_disputed: bool,
    ) -> Result<Option<Vec<usize>>, ()> {
        // Candidate indexes must not hide a malformed edge row: the shared
        // traversal pass reports unresolved endpoints as a graph contract
        // issue, even when that edge would not match this query's predicates.
        if self.has_unresolved_endpoints {
            return Ok(None);
        }
        let relation_count = self.relation_candidate_count(relations)?;
        let proof_count = self.proof_candidate_count(minimum_proof, include_disputed)?;
        match (relation_count, proof_count) {
            (Some(relation_count), Some(proof_count)) if proof_count < relation_count => {
                self.proof_candidates(minimum_proof, include_disputed)
            }
            (Some(_), _) => self.relation_candidates(relations),
            (None, Some(_)) => self.proof_candidates(minimum_proof, include_disputed),
            (None, None) => Ok(None),
        }
    }

    pub(crate) fn proof_candidates(
        &self,
        minimum_proof: u8,
        include_disputed: bool,
    ) -> Result<Option<Vec<usize>>, ()> {
        let Some(proof_index) = self.proof_index.as_ref() else {
            return Ok(None);
        };
        let Some(count) = self.proof_candidate_count(minimum_proof, include_disputed)? else {
            return Ok(None);
        };
        let mut candidates = Vec::new();
        candidates.try_reserve_exact(count).map_err(|_| ())?;
        for range in proof_index
            .ranges
            .iter()
            .filter(|range| range.rank >= minimum_proof)
        {
            candidates.extend(
                proof_index
                    .edge_indexes
                    .get(range.start..range.end)
                    .ok_or(())?
                    .iter()
                    .map(|edge| *edge as usize),
            );
        }
        if include_disputed {
            candidates.extend(
                proof_index
                    .disputed_edge_indexes
                    .iter()
                    .map(|edge| *edge as usize),
            );
        }
        if candidates.len() != count {
            return Err(());
        }
        candidates.sort_unstable_by_key(|index| {
            self.edge_order_rank
                .get(*index)
                .copied()
                .unwrap_or(u32::MAX)
        });
        Ok(Some(candidates))
    }

    pub(crate) fn relation_candidates(
        &self,
        relations: &HashSet<&str>,
    ) -> Result<Option<Vec<usize>>, ()> {
        if relations.is_empty() {
            return Ok(None);
        }
        let Some(relation_index) = self.relation_index.as_ref() else {
            return Ok(None);
        };
        let mut candidates = Vec::new();
        for relation in relations {
            if let Ok(index) = relation_index
                .ranges
                .binary_search_by(|entry| entry.relation.as_str().cmp(relation))
            {
                let range = &relation_index.ranges[index];
                let indexes = relation_index
                    .edge_indexes
                    .get(range.start..range.end)
                    .ok_or(())?;
                candidates.try_reserve(indexes.len()).map_err(|_| ())?;
                candidates.extend(indexes.iter().map(|edge| *edge as usize));
            }
        }
        if candidates.len() >= self.edge_order.len() {
            return Ok(None);
        }
        candidates.sort_unstable_by_key(|index| {
            self.edge_order_rank
                .get(*index)
                .copied()
                .unwrap_or(u32::MAX)
        });
        Ok(Some(candidates))
    }

    fn cached_scope_mask(&self, key: &str) -> Result<Option<Arc<[bool]>>, ()> {
        let mut cache = self.scope_masks.lock().map_err(|_| ())?;
        let Some(index) = cache.iter().position(|(candidate, _)| candidate == key) else {
            return Ok(None);
        };
        let entry = cache.remove(index).ok_or(())?;
        let mask = Arc::clone(&entry.1);
        cache.push_back(entry);
        Ok(Some(mask))
    }

    fn retain_scope_mask(&self, key: String, values: Vec<bool>) -> Result<Arc<[bool]>, ()> {
        if key.len() > MAX_SCOPE_MASK_KEY_BYTES || values.len() > MAX_SCOPE_MASK_CACHE_BYTES {
            return Err(());
        }
        let mask: Arc<[bool]> = values.into();
        let mut cache = self.scope_masks.lock().map_err(|_| ())?;
        if let Some(index) = cache.iter().position(|(candidate, _)| candidate == &key) {
            let entry = cache.remove(index).ok_or(())?;
            let retained = Arc::clone(&entry.1);
            cache.push_back(entry);
            return Ok(retained);
        }
        cache.push_back((key, Arc::clone(&mask)));
        let mut bytes = cache.iter().map(|(_, mask)| mask.len()).sum::<usize>();
        while cache.len() > MAX_SCOPE_MASK_CACHE_ENTRIES || bytes > MAX_SCOPE_MASK_CACHE_BYTES {
            let (_, evicted) = cache.pop_front().ok_or(())?;
            bytes = bytes.checked_sub(evicted.len()).ok_or(())?;
        }
        Ok(mask)
    }

    fn adjacency(&self, direction: &str, node: usize) -> Result<(&[u32], &[u32]), ()> {
        fn row<'a>(offsets: &'a [u32], edges: &'a [u32], node: usize) -> Result<&'a [u32], ()> {
            let start = *offsets.get(node).ok_or(())? as usize;
            let end = *offsets.get(node + 1).ok_or(())? as usize;
            edges.get(start..end).ok_or(())
        }
        let outgoing = row(&self.outgoing_offsets, &self.outgoing_edges, node)?;
        let incoming = row(&self.incoming_offsets, &self.incoming_edges, node)?;
        match direction {
            "outgoing" => Ok((outgoing, &[])),
            "incoming" => Ok((&[], incoming)),
            "both" => Ok((outgoing, incoming)),
            _ => Err(()),
        }
    }
}

enum ScopedNodes {
    All,
    Owned(Vec<bool>),
    Shared(Arc<[bool]>),
}

impl ScopedNodes {
    fn contains(&self, index: usize) -> bool {
        match self {
            Self::All => true,
            Self::Owned(mask) => mask.get(index).copied().unwrap_or(false),
            Self::Shared(mask) => mask.get(index).copied().unwrap_or(false),
        }
    }
}

enum NodeLookup<'a> {
    Request(HashMap<&'a str, usize>),
    Resident(&'a HashMap<String, usize>),
}

impl NodeLookup<'_> {
    fn get(&self, id: &str) -> Option<usize> {
        match self {
            Self::Request(index) => index.get(id).copied(),
            Self::Resident(index) => index.get(id).copied(),
        }
    }
}

struct BindingStep {
    relations: HashSet<String>,
    direction: String,
    semantics: HashSet<String>,
    target_kinds: Option<HashSet<String>>,
}

struct BindingProfile {
    source_kinds: HashSet<String>,
    steps: Vec<BindingStep>,
}

#[derive(Clone, Copy)]
struct PageWindow {
    offset: usize,
    size: usize,
}

fn string_set(value: &Value, key: &str) -> Result<HashSet<String>, ()> {
    value
        .get(key)
        .and_then(Value::as_array)
        .ok_or(())?
        .iter()
        .map(Value::as_str)
        .collect::<Option<HashSet<_>>>()
        .ok_or(())
        .map(|values| values.into_iter().map(str::to_owned).collect())
}

#[derive(Clone, Copy)]
struct PathState {
    node: usize,
    edge: Option<usize>,
    parent: Option<usize>,
    depth: usize,
}

fn path_contains(states: &[PathState], mut state_index: usize, node: usize) -> bool {
    loop {
        let state = states[state_index];
        if state.node == node {
            return true;
        }
        match state.parent {
            Some(parent) => state_index = parent,
            None => return false,
        }
    }
}

enum EdgeIndexes<'a> {
    Direct(Iter<'a, usize>),
    Eligible {
        source_indexes: Iter<'a, u32>,
        eligible: &'a [bool],
    },
}

impl Iterator for EdgeIndexes<'_> {
    type Item = usize;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            Self::Direct(indexes) => indexes.next().copied(),
            Self::Eligible {
                source_indexes,
                eligible,
            } => loop {
                let source = *source_indexes.next()? as usize;
                if *eligible.get(source)? {
                    return Some(source);
                }
            },
        }
    }
}

enum NeighborEdges<'a> {
    One(EdgeIndexes<'a>),
    Both {
        outgoing: Peekable<EdgeIndexes<'a>>,
        incoming: Peekable<EdgeIndexes<'a>>,
        canonical_rank: &'a [u32],
    },
}

impl<'a> NeighborEdges<'a> {
    fn new(
        direction: &str,
        node: usize,
        outgoing: &'a [Vec<usize>],
        incoming: &'a [Vec<usize>],
        canonical_rank: &'a [u32],
    ) -> Result<Self, ()> {
        match direction {
            "outgoing" => Ok(Self::One(EdgeIndexes::Direct(
                outgoing.get(node).ok_or(())?.iter(),
            ))),
            "incoming" => Ok(Self::One(EdgeIndexes::Direct(
                incoming.get(node).ok_or(())?.iter(),
            ))),
            "both" => Ok(Self::Both {
                outgoing: EdgeIndexes::Direct(outgoing.get(node).ok_or(())?.iter()).peekable(),
                incoming: EdgeIndexes::Direct(incoming.get(node).ok_or(())?.iter()).peekable(),
                canonical_rank,
            }),
            _ => Err(()),
        }
    }

    fn new_eligible(
        direction: &str,
        outgoing: &'a [u32],
        incoming: &'a [u32],
        eligible: &'a [bool],
        canonical_rank: &'a [u32],
    ) -> Result<Self, ()> {
        match direction {
            "outgoing" => Ok(Self::One(EdgeIndexes::Eligible {
                source_indexes: outgoing.iter(),
                eligible,
            })),
            "incoming" => Ok(Self::One(EdgeIndexes::Eligible {
                source_indexes: incoming.iter(),
                eligible,
            })),
            "both" => Ok(Self::Both {
                outgoing: EdgeIndexes::Eligible {
                    source_indexes: outgoing.iter(),
                    eligible,
                }
                .peekable(),
                incoming: EdgeIndexes::Eligible {
                    source_indexes: incoming.iter(),
                    eligible,
                }
                .peekable(),
                canonical_rank,
            }),
            _ => Err(()),
        }
    }
}

impl Iterator for NeighborEdges<'_> {
    type Item = usize;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            Self::One(edges) => edges.next(),
            Self::Both {
                outgoing,
                incoming,
                canonical_rank,
            } => match (outgoing.peek().copied(), incoming.peek().copied()) {
                (Some(left), Some(right))
                    if canonical_rank.get(left)? < canonical_rank.get(right)? =>
                {
                    outgoing.next()
                }
                (Some(left), Some(right))
                    if canonical_rank.get(right)? < canonical_rank.get(left)? =>
                {
                    incoming.next()
                }
                (Some(value), Some(_)) => {
                    outgoing.next();
                    incoming.next();
                    Some(value)
                }
                (Some(_), None) => outgoing.next(),
                (None, Some(_)) => incoming.next(),
                (None, None) => None,
            },
        }
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, ()> {
    value.get(key).and_then(Value::as_str).ok_or(())
}

fn usize_field(value: &Value, key: &str) -> Result<usize, ()> {
    value
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or(())
}

fn proof_rank(value: &str) -> Result<u8, ()> {
    match value {
        "unresolved" | "insufficient" | "disputed" => Ok(0),
        "supported" => Ok(1),
        "corroborated" => Ok(2),
        "verified" => Ok(3),
        _ => Err(()),
    }
}

fn query_issue(code: &'static str) -> Vec<u8> {
    json!({ "issue": code }).to_string().into_bytes()
}

fn visit_allowed(
    edge: &Edge<'_>,
    min_proof: u8,
    include_disputed: bool,
    relations: &HashSet<&str>,
) -> bool {
    if edge.state == "rejected" || edge.state == "unresolved" {
        return false;
    }
    if edge.state == "disputed" || edge.proof == "disputed" {
        if !include_disputed {
            return false;
        }
    } else if proof_rank(&edge.proof).unwrap_or(0) < min_proof {
        return false;
    }
    relations.is_empty() || relations.contains(edge.relation)
}

fn edge_at<'a>(
    records: &'a impl QueryRecordSource,
    topology: Option<&QueryTopologyIndex>,
    node_index: &NodeLookup<'_>,
    source_index: usize,
) -> Result<Edge<'a>, ()> {
    let value = records.edge(source_index)?;
    let (from, to) = if let Some(topology) = topology {
        topology
            .edge_endpoints
            .get(source_index)
            .copied()
            .flatten()
            .ok_or(())?
    } else {
        (
            node_index.get(value.from).ok_or(())?,
            node_index.get(value.to).ok_or(())?,
        )
    };
    Ok(Edge {
        id: value.id,
        from,
        to,
        relation: value.relation,
        semantics: value.semantics,
        state: value.state,
        proof: value.proof,
        confidence: value.confidence,
        freshness: value.freshness,
    })
}

/// Request bounds and indexes are validated before allocating adjacency lists.
pub fn execute(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > MAX_INPUT {
        return Err(());
    }
    // The CLI emits this operation with its discriminator first. Deserialize
    // its large document payload directly into typed records instead of
    // allocating a second generic serde_json::Value tree for every attribute.
    if input.starts_with(b"{\"operation\":\"workspace-search-index-open\"") {
        return crate::workspace_search::open_json(input);
    }
    if input.starts_with(b"{\"operation\":\"workspace-search-index-append\"") {
        return crate::workspace_search::append_transfer_json(input);
    }
    if input.starts_with(b"{\"operation\":\"workspace-query-index-append\"") {
        return crate::workspace_query_index::append_transfer(input);
    }
    if input.starts_with(b"{\"operation\":\"workspace-proof-links-append\"") {
        return crate::workspace_proof_links::append(input);
    }
    if input.starts_with(b"{\"operation\":\"workspace-snapshot-hash-append\"") {
        return crate::workspace_snapshot_hash::append_hash_transfer(input);
    }
    if input.starts_with(b"{\"operation\":\"workspace-snapshot-hash-text\"") {
        return crate::workspace_snapshot_hash::append_hash_text(input);
    }
    if input.starts_with(b"{\"operation\":\"workspace-project-graph-append\"") {
        return crate::workspace_project_graph::append_graph_session_json(input);
    }
    if input.starts_with(b"{\"operation\":\"workspace-knowledge-graph-merge-plan\"") {
        return crate::workspace_merge::merge_knowledge_graph_plan_json(input);
    }
    if input.starts_with(b"GQ1\0") || input.starts_with(b"GQ2\0") || input.starts_with(b"GQ3\0") {
        return execute_binary(
            input,
            input.starts_with(b"GQ2\0") || input.starts_with(b"GQ3\0"),
            input.starts_with(b"GQ3\0"),
        );
    }
    let request: Value = serde_json::from_slice(input).map_err(|_| ())?;
    if request.get("operation").and_then(Value::as_str)
        == Some("workspace-knowledge-graph-merge-plan")
    {
        return crate::workspace_merge::merge_knowledge_graph_plan_json(input);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-search-index-open") {
        return crate::workspace_search::open(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-search-index-score") {
        return crate::workspace_search::score(&request);
    }
    match request.get("operation").and_then(Value::as_str) {
        Some("workspace-test-source-references") => {
            return crate::source_language::test_references(&request);
        }
        Some("workspace-proof-links-begin") => {
            return crate::workspace_proof_links::begin(&request)
        }
        Some("workspace-proof-links-append") => return crate::workspace_proof_links::append(input),
        Some("workspace-proof-links-end") => return crate::workspace_proof_links::end(&request),
        Some("workspace-query-index-begin") => {
            return crate::workspace_query_index::begin_transfer(&request);
        }
        Some("workspace-query-index-append") => {
            return crate::workspace_query_index::append_transfer(input);
        }
        Some("workspace-query-index-commit") => {
            return crate::workspace_query_index::commit_transfer(&request);
        }
        Some("workspace-query-index-abort") => {
            return crate::workspace_query_index::abort_transfer(&request);
        }
        Some("workspace-snapshot-hash-begin") => {
            return crate::workspace_snapshot_hash::begin_hash_transfer(&request)
        }
        Some("workspace-snapshot-hash-append") => {
            return crate::workspace_snapshot_hash::append_hash_transfer(input)
        }
        Some("workspace-snapshot-hash-text") => {
            return crate::workspace_snapshot_hash::append_hash_text(input)
        }
        Some("workspace-snapshot-hash-finish") => {
            return crate::workspace_snapshot_hash::finish_hash_transfer(&request)
        }
        Some("workspace-snapshot-hash-abort") => {
            return crate::workspace_snapshot_hash::abort_hash_transfer(&request)
        }
        Some("workspace-search-index-begin") => {
            return crate::workspace_search::begin_transfer(&request)
        }
        Some("workspace-search-index-append") => {
            return crate::workspace_search::append_transfer_json(input)
        }
        Some("workspace-search-index-commit") => {
            return crate::workspace_search::commit_transfer(&request)
        }
        Some("workspace-search-index-abort") => {
            return crate::workspace_search::abort_transfer(&request)
        }
        _ => {}
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-query-index") {
        return crate::workspace_query_index::execute(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-query-select") {
        return crate::workspace_query_index::select(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-query-index-release") {
        return crate::workspace_query_index::release(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-shortest-path") {
        return crate::workspace_algorithms::shortest_path(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-traversal") {
        return crate::workspace_algorithms::traverse(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-centrality") {
        return crate::workspace_algorithms::centrality(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-dependency-finalize") {
        return crate::workspace_topology::finalize(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-dependency-cycle") {
        return crate::workspace_topology::has_cycle(&request);
    }
    if request.get("operation").and_then(Value::as_str)
        == Some("workspace-dependency-static-candidates")
    {
        return crate::workspace_topology::static_candidates(&request);
    }
    if request.get("operation").and_then(Value::as_str)
        == Some("workspace-dependency-import-candidates")
    {
        return crate::workspace_topology::import_candidates(&request);
    }
    if request.get("operation").and_then(Value::as_str)
        == Some("workspace-topology-knowledge-projection")
    {
        return crate::workspace_topology::knowledge_projection(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-project-graph-open") {
        return crate::workspace_project_graph::open_graph_session(&request, input.len());
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-project-graph-project") {
        return crate::workspace_project_graph::project_graph_session(&request);
    }
    if request.get("operation").and_then(Value::as_str)
        == Some("workspace-project-graph-references")
    {
        return crate::workspace_project_graph::references_graph_session(&request);
    }
    if request.get("operation").and_then(Value::as_str)
        == Some("workspace-project-graph-merge-plan")
    {
        return crate::workspace_project_graph::merge_graph_session(&request);
    }
    if request.get("operation").and_then(Value::as_str) == Some("workspace-project-graph-release") {
        return crate::workspace_project_graph::release_graph_session(&request);
    }
    execute_value(&request)
}

fn execute_binary(
    input: &[u8],
    carries_facts: bool,
    carries_evidence: bool,
) -> Result<Vec<u8>, ()> {
    let mut reader = BinaryQueryReader::new(input);
    let magic = reader.bytes(4)?;
    if (carries_evidence && magic != b"GQ3\0")
        || (carries_facts && !carries_evidence && magic != b"GQ2\0")
        || (!carries_facts && magic != b"GQ1\0")
    {
        return Err(());
    }
    let node_count = reader.u32()? as usize;
    let edge_count = reader.u32()? as usize;
    let scope_count = reader.u32()? as usize;
    if node_count == 0
        || node_count > MAX_NODES
        || edge_count > MAX_EDGES
        || scope_count > node_count
        || scope_count > reader.rest() / 4
    {
        return Err(());
    }
    let mut scopes = Vec::new();
    scopes.try_reserve_exact(scope_count).map_err(|_| ())?;
    for _ in 0..scope_count {
        scopes.push(serde_json::from_str(reader.text()?).map_err(|_| ())?);
    }
    if node_count > reader.rest() / 12 {
        return Err(());
    }
    let mut nodes = Vec::new();
    nodes.try_reserve_exact(node_count).map_err(|_| ())?;
    for _ in 0..node_count {
        let id = reader.text()?;
        let kind = reader.text()?;
        let scope_index = reader.u32()?;
        let scope_index = if scope_index == u32::MAX {
            None
        } else {
            let index = scope_index as usize;
            if index >= scopes.len() {
                return Err(());
            }
            Some(index)
        };
        nodes.push(BinaryQueryNode {
            id,
            kind,
            scope_index,
        });
    }
    if edge_count > reader.rest() / 40 {
        return Err(());
    }
    let mut edges = Vec::new();
    edges.try_reserve_exact(edge_count).map_err(|_| ())?;
    let mut fact_ids = Vec::new();
    fact_ids.try_reserve_exact(edge_count).map_err(|_| ())?;
    let mut evidence_ids = Vec::new();
    evidence_ids.try_reserve_exact(edge_count).map_err(|_| ())?;
    let mut total_fact_ids = 0usize;
    let mut total_fact_id_bytes = 0usize;
    let mut total_evidence_ids = 0usize;
    let mut total_evidence_id_bytes = 0usize;
    for _ in 0..edge_count {
        let id = reader.text()?;
        let from = reader.text()?;
        let to = reader.text()?;
        let relation = reader.text()?;
        let semantics = reader.text()?;
        let state = reader.text()?;
        let proof = reader.text()?;
        let freshness = reader.text()?;
        let confidence = f64::from_le_bytes(reader.bytes(8)?.try_into().map_err(|_| ())?);
        let mut edge_fact_ids = Vec::new();
        if carries_facts {
            let fact_count = reader.u32()? as usize;
            total_fact_ids = total_fact_ids
                .checked_add(fact_count)
                .filter(|count| *count <= MAX_QUERY_FACT_ID_REFS)
                .ok_or(())?;
            if fact_count > reader.rest() / 4 {
                return Err(());
            }
            edge_fact_ids
                .try_reserve_exact(fact_count)
                .map_err(|_| ())?;
            for _ in 0..fact_count {
                let fact_id = reader.text()?;
                if fact_id.is_empty() || fact_id.len() > 4096 {
                    return Err(());
                }
                total_fact_id_bytes = total_fact_id_bytes
                    .checked_add(fact_id.len())
                    .filter(|bytes| *bytes <= MAX_QUERY_FACT_ID_BYTES)
                    .ok_or(())?;
                edge_fact_ids.push(fact_id);
            }
        }
        let mut edge_evidence_ids = Vec::new();
        if carries_evidence {
            let evidence_count = reader.u32()? as usize;
            total_evidence_ids = total_evidence_ids
                .checked_add(evidence_count)
                .filter(|count| *count <= MAX_QUERY_EVIDENCE_ID_REFS)
                .ok_or(())?;
            edge_evidence_ids
                .try_reserve_exact(evidence_count)
                .map_err(|_| ())?;
            for _ in 0..evidence_count {
                let evidence_id = reader.text()?;
                if evidence_id.is_empty() || evidence_id.len() > 4096 {
                    return Err(());
                }
                total_evidence_id_bytes = total_evidence_id_bytes
                    .checked_add(evidence_id.len())
                    .filter(|bytes| *bytes <= MAX_QUERY_EVIDENCE_ID_BYTES)
                    .ok_or(())?;
                edge_evidence_ids.push(evidence_id);
            }
        }
        edges.push(QueryEdge {
            id,
            from,
            to,
            relation,
            semantics,
            state,
            proof,
            confidence,
            freshness,
            fact_ids: Vec::new(),
            evidence_ids: Vec::new(),
        });
        fact_ids.push(edge_fact_ids);
        evidence_ids.push(edge_evidence_ids);
    }
    let query: Value = serde_json::from_str(reader.text()?).map_err(|_| ())?;
    if reader.rest() != 0 {
        return Err(());
    }
    execute_record_source(
        &query,
        &BinaryQueryRecords {
            nodes,
            edges,
            fact_ids,
            evidence_ids,
            scopes,
        },
        None,
    )
}

/// Execute the same validated traversal against a request assembled by the
/// resident packed-query engine. Keeping the semantic implementation shared
/// prevents the snapshot path from drifting from the stateless SP2 contract.
pub(crate) fn execute_value(request: &Value) -> Result<Vec<u8>, ()> {
    let node_values = request.get("nodes").and_then(Value::as_array).ok_or(())?;
    let edge_values = request.get("edges").and_then(Value::as_array).ok_or(())?;
    let query = request.get("query").ok_or(())?;
    let nodes = node_values
        .iter()
        .map(|node| {
            Ok(QueryNode {
                id: text(node, "id")?,
                kind: text(node, "kind")?,
                scope: node
                    .get("scope")
                    .map(QueryScope::Json)
                    .unwrap_or(QueryScope::Missing),
            })
        })
        .collect::<Result<Vec<_>, ()>>()?;
    let source_edges = edge_values
        .iter()
        .map(|edge| {
            Ok(QueryEdge {
                id: text(edge, "id")?,
                from: text(edge, "from")?,
                to: text(edge, "to")?,
                relation: text(edge, "relation")?,
                semantics: edge
                    .get("semantics")
                    .and_then(Value::as_str)
                    .unwrap_or("mixed"),
                state: text(edge, "state")?,
                proof: text(edge, "proof")?,
                confidence: edge
                    .get("confidence")
                    .and_then(Value::as_f64)
                    .unwrap_or(1.0),
                freshness: edge
                    .get("freshness")
                    .and_then(Value::as_str)
                    .unwrap_or("current"),
                fact_ids: edge
                    .get("facts")
                    .and_then(Value::as_array)
                    .map(|facts| facts.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default(),
                evidence_ids: edge
                    .get("evidence")
                    .or_else(|| edge.get("proof").and_then(|proof| proof.get("evidence")))
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.get("id").and_then(Value::as_str))
                            .collect()
                    })
                    .unwrap_or_default(),
            })
        })
        .collect::<Result<Vec<_>, ()>>()?;
    execute_records(query, &nodes, &source_edges)
}

pub(crate) fn execute_records(
    query: &Value,
    nodes: &[QueryNode<'_>],
    source_edges: &[QueryEdge<'_>],
) -> Result<Vec<u8>, ()> {
    execute_records_with_topology(query, nodes, source_edges, None)
}

pub(crate) fn execute_records_with_topology(
    query: &Value,
    nodes: &[QueryNode<'_>],
    source_edges: &[QueryEdge<'_>],
    topology: Option<&QueryTopologyIndex>,
) -> Result<Vec<u8>, ()> {
    struct SliceRecords<'a> {
        nodes: &'a [QueryNode<'a>],
        edges: &'a [QueryEdge<'a>],
    }
    impl QueryRecordSource for SliceRecords<'_> {
        fn node_count(&self) -> usize {
            self.nodes.len()
        }
        fn edge_count(&self) -> usize {
            self.edges.len()
        }
        fn node(&self, index: usize) -> Result<QueryNode<'_>, ()> {
            let node = self.nodes.get(index).ok_or(())?;
            Ok(QueryNode {
                id: node.id,
                kind: node.kind,
                scope: match &node.scope {
                    QueryScope::Json(value) => QueryScope::Json(value),
                    QueryScope::JsonText(text) => QueryScope::JsonText(text),
                    QueryScope::Missing => QueryScope::Missing,
                },
            })
        }
        fn edge(&self, index: usize) -> Result<QueryEdge<'_>, ()> {
            let edge = self.edges.get(index).ok_or(())?;
            Ok(QueryEdge {
                id: edge.id,
                from: edge.from,
                to: edge.to,
                relation: edge.relation,
                semantics: edge.semantics,
                state: edge.state,
                proof: edge.proof,
                confidence: edge.confidence,
                freshness: edge.freshness,
                fact_ids: Vec::new(),
                evidence_ids: Vec::new(),
            })
        }
        fn visit_edge_fact_ids(
            &self,
            index: usize,
            visitor: &mut dyn FnMut(&str) -> Result<(), ()>,
        ) -> Result<(), ()> {
            for fact_id in &self.edges.get(index).ok_or(())?.fact_ids {
                visitor(fact_id)?;
            }
            Ok(())
        }
        fn visit_edge_evidence_ids(
            &self,
            index: usize,
            visitor: &mut dyn FnMut(usize, &str) -> Result<(), ()>,
        ) -> Result<(), ()> {
            for (position, evidence_id) in self
                .edges
                .get(index)
                .ok_or(())?
                .evidence_ids
                .iter()
                .enumerate()
            {
                visitor(position, evidence_id)?;
            }
            Ok(())
        }
    }
    execute_record_source(
        query,
        &SliceRecords {
            nodes,
            edges: source_edges,
        },
        topology,
    )
}

pub(crate) fn execute_record_source(
    query: &Value,
    records: &impl QueryRecordSource,
    topology: Option<&QueryTopologyIndex>,
) -> Result<Vec<u8>, ()> {
    let node_count = records.node_count();
    let edge_count = records.edge_count();
    if node_count == 0 || node_count > MAX_NODES || edge_count > MAX_EDGES {
        return Err(());
    }
    let kind = text(query, "kind")?;
    let direction = text(query, "direction")?;
    if !["outgoing", "incoming", "both"].contains(&direction) {
        return Err(());
    }
    let subject = query.get("subject").and_then(Value::as_str);
    let target = query.get("target").and_then(Value::as_str);
    let dispute_fact_ids = match query.get("disputeFactIds") {
        Some(value) => Some(value.as_array().ok_or(())?.as_slice()),
        None => None,
    };
    let unresolved_candidate_ids = match query.get("unresolvedCandidateIds") {
        Some(value) => Some(value.as_array().ok_or(())?.as_slice()),
        None => None,
    };
    if let Some(disputes) = dispute_fact_ids {
        if disputes.len() > MAX_QUERY_DISPUTES {
            return Err(());
        }
        let mut total_refs = 0usize;
        let mut total_bytes = 0usize;
        for dispute in disputes {
            let fact_ids = dispute.as_array().ok_or(())?;
            total_refs = total_refs
                .checked_add(fact_ids.len())
                .filter(|count| *count <= MAX_QUERY_DISPUTE_FACT_REFS)
                .ok_or(())?;
            for fact_id in fact_ids {
                let fact_id = fact_id.as_str().ok_or(())?;
                if fact_id.is_empty() || fact_id.len() > 4096 {
                    return Err(());
                }
                total_bytes = total_bytes
                    .checked_add(fact_id.len())
                    .filter(|bytes| *bytes <= MAX_QUERY_DISPUTE_FACT_BYTES)
                    .ok_or(())?;
            }
        }
    }
    if let Some(unresolved) = unresolved_candidate_ids {
        if unresolved.len() > MAX_QUERY_UNRESOLVED {
            return Err(());
        }
        let mut total_candidates = 0usize;
        let mut total_bytes = 0usize;
        for candidates in unresolved {
            let candidates = candidates.as_array().ok_or(())?;
            total_candidates = total_candidates
                .checked_add(candidates.len())
                .filter(|count| *count <= MAX_QUERY_UNRESOLVED_CANDIDATES)
                .ok_or(())?;
            for candidate in candidates {
                let candidate = candidate.as_str().ok_or(())?;
                if candidate.is_empty() || candidate.len() > 4096 {
                    return Err(());
                }
                total_bytes = total_bytes
                    .checked_add(candidate.len())
                    .filter(|bytes| *bytes <= MAX_QUERY_UNRESOLVED_BYTES)
                    .ok_or(())?;
            }
        }
    }
    let include_disputed = query
        .get("includeDisputed")
        .and_then(Value::as_bool)
        .ok_or(())?;
    let minimum_proof = proof_rank(text(query, "minimumProof")?)?;
    let budget = query.get("budget").ok_or(())?;
    let max_depth = usize_field(budget, "maxDepth")?;
    let max_nodes = usize_field(budget, "maxNodes")?;
    let max_edges = usize_field(budget, "maxEdges")?;
    let max_evidence = match budget.get("maxEvidence") {
        Some(value) => value
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .ok_or(())?,
        None => 100_000,
    };
    if max_depth == 0
        || max_depth > 64
        || max_nodes == 0
        || max_nodes > MAX_NODES
        || max_edges == 0
        || max_edges > MAX_EDGES
        || max_evidence == 0
        || max_evidence > 100_000
    {
        return Err(());
    }
    let page_value = query.get("page");
    let page_size = page_value
        .and_then(|page| page.get("size"))
        .map(|value| {
            value
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .ok_or(())
        })
        .transpose()?
        .unwrap_or(100);
    let page_offset = page_value
        .and_then(|page| page.get("offset"))
        .map(|value| {
            value
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .ok_or(())
        })
        .transpose()?
        .unwrap_or(0);
    if page_size == 0 || page_size > MAX_PAGE_SIZE || page_offset > u32::MAX as usize {
        return Err(());
    }
    let page = PageWindow {
        offset: page_offset,
        size: page_size,
    };
    let relations: HashSet<&str> = query
        .get("relations")
        .and_then(Value::as_array)
        .ok_or(())?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()
        .ok_or(())?;
    let binding = if kind == "bindings" {
        let profile = query.get("bindingProfile").ok_or(())?;
        let source_kinds = string_set(profile, "sourceKinds")?;
        let source_steps = profile.get("steps").and_then(Value::as_array).ok_or(())?;
        if source_kinds.is_empty() || source_steps.is_empty() || source_steps.len() > 64 {
            return Err(());
        }
        let mut steps = Vec::with_capacity(source_steps.len());
        for step in source_steps {
            let step_direction = text(step, "direction")?.to_owned();
            if !["outgoing", "incoming", "both"].contains(&step_direction.as_str()) {
                return Err(());
            }
            let step_relations = string_set(step, "relations")?;
            let step_semantics = string_set(step, "semantics")?;
            if step_relations.is_empty() || step_semantics.is_empty() {
                return Err(());
            }
            let target_kinds = match step.get("targetKinds") {
                None => None,
                Some(value) => Some(
                    value
                        .as_array()
                        .ok_or(())?
                        .iter()
                        .map(Value::as_str)
                        .collect::<Option<HashSet<_>>>()
                        .ok_or(())?
                        .into_iter()
                        .map(str::to_owned)
                        .collect(),
                ),
            };
            steps.push(BindingStep {
                relations: step_relations,
                direction: step_direction,
                semantics: step_semantics,
                target_kinds,
            });
        }
        Some(BindingProfile {
            source_kinds,
            steps,
        })
    } else {
        None
    };

    // Keep the parsed request as the owner of text. These borrowed slices live
    // only for this execution and avoid duplicating every node/edge string into
    // the traversal index.
    let mut node_ids = Vec::with_capacity(node_count);
    let mut node_kinds = Vec::with_capacity(node_count);
    let mut contract_topology_candidate_indexes =
        (kind == "contract-topology").then(Vec::<usize>::new);
    let mut request_node_index = topology
        .is_none()
        .then(|| HashMap::with_capacity(node_count));
    let query_scope_json = query
        .get("scope")
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| ())?;
    let scope_cache_key = query_scope_json
        .as_ref()
        .filter(|scope| scope.len() <= MAX_SCOPE_MASK_KEY_BYTES);
    let cached_scope = match (topology, scope_cache_key) {
        (Some(index), Some(key)) => index.cached_scope_mask(key)?,
        _ => None,
    };
    let mut scoped_values = (query_scope_json.is_some() && cached_scope.is_none())
        .then(|| Vec::with_capacity(node_count));
    for index in 0..node_count {
        let node = records.node(index)?;
        let id = node.id;
        let kind = node.kind;
        let in_scope = if let Some(cached) = cached_scope.as_ref() {
            cached.get(index).copied().ok_or(())?
        } else {
            match (&node.scope, query.get("scope")) {
                (_, None) => true,
                (QueryScope::Json(node_scope), Some(scope)) => *node_scope == scope,
                (QueryScope::JsonText(node_scope), Some(_)) => {
                    query_scope_json.as_deref() == Some(*node_scope)
                }
                (QueryScope::Missing, Some(_)) => false,
            }
        };
        if id.is_empty() {
            return Err(());
        }
        if let Some(node_index) = request_node_index.as_mut() {
            if node_index.insert(id, index).is_some() {
                return Ok(query_issue("GRAPH_QUERY_GRAPH_NODE_DUPLICATE"));
            }
        }
        node_ids.push(id);
        node_kinds.push(kind);
        if in_scope && matches!(kind, "api" | "contract" | "endpoint" | "schema") {
            if let Some(candidates) = contract_topology_candidate_indexes.as_mut() {
                candidates.push(index);
            }
        }
        if let Some(scoped_values) = scoped_values.as_mut() {
            scoped_values.push(in_scope);
        }
    }
    let scoped = match (query_scope_json.is_some(), cached_scope, scoped_values) {
        (false, _, _) => ScopedNodes::All,
        (true, Some(mask), _) => ScopedNodes::Shared(mask),
        (true, None, Some(values)) => match (topology, scope_cache_key) {
            (Some(index), Some(key)) => {
                ScopedNodes::Shared(index.retain_scope_mask(key.clone(), values)?)
            }
            _ => ScopedNodes::Owned(values),
        },
        _ => return Err(()),
    };
    if topology.is_some_and(|index| index.duplicate_nodes) {
        return Ok(query_issue("GRAPH_QUERY_GRAPH_NODE_DUPLICATE"));
    }
    let node_index = match (request_node_index, topology) {
        (Some(index), None) => NodeLookup::Request(index),
        (None, Some(index)) => NodeLookup::Resident(&index.node_index),
        _ => return Err(()),
    };
    let binding_step_count = binding.as_ref().map_or(0, |profile| profile.steps.len());
    let binding_eligible_indexes: Vec<usize> = binding
        .as_ref()
        .map(|profile| {
            node_kinds
                .iter()
                .enumerate()
                .filter_map(|(index, node_kind)| {
                    (scoped.contains(index)
                        && profile.source_kinds.contains(*node_kind)
                        && subject.is_none_or(|subject| node_ids[index] == subject))
                    .then_some(index)
                })
                .collect()
        })
        .unwrap_or_default();
    let mut eligible_edges = vec![false; edge_count];
    let mut eligible_edge_count = 0usize;
    let mut source_edge_ids = topology
        .is_none()
        .then(|| HashSet::with_capacity(edge_count));
    // Entry-point queries only need `declares` / `exposes` edges grouped by
    // their target. Building this index during the validated edge pass avoids
    // rescanning the full JSON edge array once for every candidate node.
    let mut declarations_by_target =
        (kind == "entry-points").then(|| vec![Vec::<usize>::new(); node_count]);
    if topology.is_some_and(|index| index.duplicate_edges) {
        return Ok(query_issue("GRAPH_QUERY_GRAPH_EDGE_DUPLICATE"));
    }
    let indexed_candidates = topology
        .map(|index| index.query_candidates(&relations, minimum_proof, include_disputed))
        .transpose()?
        .flatten();
    let edge_scan_count = indexed_candidates.as_ref().map_or(edge_count, Vec::len);
    for ordinal in 0..edge_scan_count {
        let source_index = if let Some(candidates) = indexed_candidates.as_ref() {
            *candidates.get(ordinal).ok_or(())?
        } else {
            match topology {
                Some(index) => *index.edge_order.get(ordinal).ok_or(())?,
                None => ordinal,
            }
        };
        let edge = match edge_at(records, topology, &node_index, source_index) {
            Ok(edge) => edge,
            Err(()) => return Ok(query_issue("GRAPH_QUERY_GRAPH_EDGE_UNRESOLVED")),
        };
        if source_edge_ids
            .as_mut()
            .is_some_and(|ids| !ids.insert(edge.id))
        {
            return Ok(query_issue("GRAPH_QUERY_GRAPH_EDGE_DUPLICATE"));
        }
        proof_rank(edge.proof)?;
        if !edge.confidence.is_finite()
            || !(0.0..=1.0).contains(&edge.confidence)
            || !["current", "stale", "unknown"].contains(&edge.freshness)
        {
            return Err(());
        }
        if visit_allowed(&edge, minimum_proof, include_disputed, &relations) {
            if ["declares", "exposes"].contains(&edge.relation) {
                if let Some(declarations_by_target) = declarations_by_target.as_mut() {
                    declarations_by_target[edge.to].push(source_index);
                }
            }
            if scoped.contains(edge.from) && scoped.contains(edge.to) {
                eligible_edges[source_index] = true;
                eligible_edge_count += 1;
            }
        }
    }
    // queryGraph's TypeScript contract orders eligible edges by locale ID before
    // traversal. Rust's shared collation contract is the same one used by graph IDs.
    let (request_edge_order, request_edge_rank) = if topology.is_none() {
        let mut keyed = Vec::with_capacity(eligible_edge_count);
        for source_index in 0..edge_count {
            if eligible_edges[source_index] {
                keyed.push((source_index, records.edge(source_index)?.id));
            }
        }
        keyed.sort_by(|left, right| crate::collate::compare_canonical_key(left.1, right.1));
        let mut rank = vec![u32::MAX; edge_count];
        let mut order = Vec::with_capacity(keyed.len());
        for (canonical_rank, (source_index, _)) in keyed.into_iter().enumerate() {
            rank[source_index] = u32::try_from(canonical_rank).map_err(|_| ())?;
            order.push(source_index);
        }
        (Some(order), Some(rank))
    } else {
        (None, None)
    };
    if let Some(subject) = subject {
        let Some(index) = node_index.get(subject) else {
            return Ok(query_issue("GRAPH_QUERY_SUBJECT_UNKNOWN"));
        };
        if !scoped.contains(index) {
            return Ok(query_issue("GRAPH_QUERY_SUBJECT_OUTSIDE_SCOPE"));
        }
    }
    if target.is_some_and(|target| node_index.get(target).is_none()) {
        return Ok(query_issue("GRAPH_QUERY_TARGET_UNKNOWN"));
    }
    if kind == "entry-points" {
        let mut states = Vec::<PathState>::new();
        let mut paths = Vec::<usize>::new();
        for (to, node_kind) in node_kinds.iter().enumerate() {
            if !scoped.contains(to) || !["api", "command", "endpoint"].contains(node_kind) {
                continue;
            }
            let declarations = std::mem::take(&mut declarations_by_target.as_mut().ok_or(())?[to]);
            let mut keyed = declarations
                .into_iter()
                .map(|index| Ok((index, records.edge(index)?.id)))
                .collect::<Result<Vec<_>, ()>>()?;
            keyed.sort_by(|left, right| crate::collate::compare_canonical_key(left.1, right.1));
            let declarations = keyed
                .into_iter()
                .map(|(index, _)| index)
                .collect::<Vec<_>>();
            if declarations.is_empty() {
                paths.push(states.len());
                states.push(PathState {
                    node: to,
                    edge: None,
                    parent: None,
                    depth: 0,
                });
            } else {
                for source_index in declarations {
                    let edge = edge_at(records, topology, &node_index, source_index)?;
                    let parent = states.len();
                    states.push(PathState {
                        node: edge.from,
                        edge: None,
                        parent: None,
                        depth: 0,
                    });
                    paths.push(states.len());
                    states.push(PathState {
                        node: to,
                        edge: Some(source_index),
                        parent: Some(parent),
                        depth: 1,
                    });
                }
            }
        }
        return encode(
            &paths,
            &states,
            &node_ids,
            records,
            topology,
            &node_index,
            eligible_edge_count,
            node_count,
            0,
            HashSet::new(),
            page,
            &[],
            contract_topology_candidate_indexes
                .as_deref()
                .unwrap_or(&[]),
            0,
            kind == "operational-risk",
            kind == "entry-points",
            dispute_fact_ids,
            unresolved_candidate_ids,
            max_evidence,
            subject,
        );
    }

    let request_adjacency = if let Some(order) = request_edge_order.as_deref() {
        let mut outgoing = vec![Vec::<usize>::new(); node_count];
        let mut incoming = vec![Vec::<usize>::new(); node_count];
        for index in order {
            let edge = edge_at(records, topology, &node_index, *index)?;
            outgoing[edge.from].push(*index);
            incoming[edge.to].push(*index);
        }
        Some((outgoing, incoming))
    } else {
        None
    };

    let mut starts = Vec::new();
    if target.is_some_and(|target| node_index.get(target).is_none()) {
        return Ok(query_issue("GRAPH_QUERY_TARGET_UNKNOWN"));
    }
    if let Some(subject) = subject {
        let index = node_index.get(subject).ok_or(())?;
        if !scoped.contains(index) {
            return Err(());
        }
        if binding
            .as_ref()
            .is_some_and(|profile| !profile.source_kinds.contains(node_kinds[index]))
        {
            return encode(
                &[],
                &[],
                &node_ids,
                records,
                topology,
                &node_index,
                eligible_edge_count,
                0,
                0,
                HashSet::new(),
                page,
                &binding_eligible_indexes,
                contract_topology_candidate_indexes
                    .as_deref()
                    .unwrap_or(&[]),
                binding_step_count,
                kind == "operational-risk",
                kind == "entry-points",
                dispute_fact_ids,
                unresolved_candidate_ids,
                max_evidence,
                Some(subject),
            );
        }
        starts.push(index);
    } else {
        for index in 0..node_count {
            if !scoped.contains(index) {
                continue;
            }
            let eligible = match kind {
                "contract-topology" => {
                    ["api", "contract", "endpoint", "schema"].contains(&node_kinds[index])
                }
                "architecture-conformance" => {
                    ["workspace", "repository", "project", "service"].contains(&node_kinds[index])
                }
                _ => true,
            };
            let binding_source = binding
                .as_ref()
                .is_none_or(|profile| profile.source_kinds.contains(node_kinds[index]));
            if eligible && binding_source {
                starts.push(index);
            }
        }
        starts.sort_by(|a, b| crate::collate::compare_canonical_key(&node_ids[*a], &node_ids[*b]));
    }
    let starts_truncated = starts.len() > max_nodes;
    starts.truncate(max_nodes);

    let mut states = Vec::<PathState>::with_capacity(starts.len());
    states.extend(starts.iter().map(|node| PathState {
        node: *node,
        edge: None,
        parent: None,
        depth: 0,
    }));
    let mut queue = VecDeque::from((0..states.len()).collect::<Vec<_>>());
    let mut visited_nodes: HashSet<usize> = starts.iter().copied().collect();
    let mut visited_edges = 0usize;
    let mut truncation = HashSet::<&str>::new();
    if starts_truncated {
        truncation.insert("nodes");
    }
    let mut paths = Vec::<usize>::new();
    while let Some(current_index) = queue.pop_front() {
        let current = states[current_index];
        let current_node = current.node;
        if current.depth >= max_depth {
            truncation.insert("depth");
            continue;
        }
        let indexes = match (topology, request_adjacency.as_ref()) {
            (Some(topology), None) => {
                let (outgoing, incoming) = topology.adjacency(direction, current_node)?;
                NeighborEdges::new_eligible(
                    direction,
                    outgoing,
                    incoming,
                    &eligible_edges,
                    &topology.edge_order_rank,
                )?
            }
            (None, Some((outgoing, incoming))) => NeighborEdges::new(
                direction,
                current_node,
                outgoing,
                incoming,
                request_edge_rank.as_deref().ok_or(())?,
            )?,
            _ => return Err(()),
        };
        for source_index in indexes {
            let edge = edge_at(records, topology, &node_index, source_index)?;
            let binding_step = binding
                .as_ref()
                .and_then(|profile| profile.steps.get(current.depth));
            if binding.is_some() && binding_step.is_none() {
                continue;
            }
            let next = if direction != "incoming" && edge.from == current_node {
                edge.to
            } else if direction != "outgoing" && edge.to == current_node {
                edge.from
            } else {
                continue;
            };
            if let Some(step) = binding_step {
                let follows_step_direction = match step.direction.as_str() {
                    "outgoing" => edge.from == current_node,
                    "incoming" => edge.to == current_node,
                    "both" => edge.from == current_node || edge.to == current_node,
                    _ => false,
                };
                if !follows_step_direction
                    || !step.relations.contains(edge.relation)
                    || !step.semantics.contains(edge.semantics)
                    || step
                        .target_kinds
                        .as_ref()
                        .is_some_and(|kinds| !kinds.contains(node_kinds[next]))
                {
                    continue;
                }
            }
            if kind == "contract-topology"
                && ![
                    "api",
                    "contract",
                    "endpoint",
                    "file",
                    "gate",
                    "module",
                    "project",
                    "repository",
                    "schema",
                    "service",
                    "symbol",
                    "test",
                ]
                .contains(&node_kinds[next])
            {
                continue;
            }
            visited_edges += 1;
            if visited_edges > max_edges {
                truncation.insert("edges");
                visited_edges = max_edges;
                return encode(
                    &paths,
                    &states,
                    &node_ids,
                    records,
                    topology,
                    &node_index,
                    eligible_edge_count,
                    visited_nodes.len().min(max_nodes),
                    visited_edges,
                    truncation,
                    page,
                    &binding_eligible_indexes,
                    contract_topology_candidate_indexes
                        .as_deref()
                        .unwrap_or(&[]),
                    binding_step_count,
                    kind == "operational-risk",
                    kind == "entry-points",
                    dispute_fact_ids,
                    unresolved_candidate_ids,
                    max_evidence,
                    subject,
                );
            }
            let is_cycle = path_contains(&states, current_index, next);
            let binding_complete = binding
                .as_ref()
                .is_none_or(|profile| current.depth + 1 == profile.steps.len());
            let target_reached =
                target.map_or(true, |value| node_ids[next] == value) && binding_complete;
            let mut successor_state = None;
            if (kind == "cycles" && is_cycle) || (kind != "cycles" && target_reached) {
                let state_index = states.len();
                states.push(PathState {
                    node: next,
                    edge: Some(source_index),
                    parent: Some(current_index),
                    depth: current.depth + 1,
                });
                paths.push(state_index);
                successor_state = Some(state_index);
            }
            if target.is_some_and(|value| node_ids[next] == value)
                || is_cycle
                || binding
                    .as_ref()
                    .is_some_and(|profile| current.depth + 1 >= profile.steps.len())
            {
                continue;
            }
            if !visited_nodes.contains(&next) {
                visited_nodes.insert(next);
                if visited_nodes.len() > max_nodes {
                    truncation.insert("nodes");
                    return encode(
                        &paths,
                        &states,
                        &node_ids,
                        records,
                        topology,
                        &node_index,
                        eligible_edge_count,
                        max_nodes,
                        visited_edges,
                        truncation,
                        page,
                        &binding_eligible_indexes,
                        contract_topology_candidate_indexes
                            .as_deref()
                            .unwrap_or(&[]),
                        binding_step_count,
                        kind == "operational-risk",
                        kind == "entry-points",
                        dispute_fact_ids,
                        unresolved_candidate_ids,
                        max_evidence,
                        subject,
                    );
                }
            }
            if queue.len() >= MAX_PENDING {
                truncation.insert("edges");
                return encode(
                    &paths,
                    &states,
                    &node_ids,
                    records,
                    topology,
                    &node_index,
                    eligible_edge_count,
                    visited_nodes.len().min(max_nodes),
                    visited_edges,
                    truncation,
                    page,
                    &binding_eligible_indexes,
                    contract_topology_candidate_indexes
                        .as_deref()
                        .unwrap_or(&[]),
                    binding_step_count,
                    kind == "operational-risk",
                    kind == "entry-points",
                    dispute_fact_ids,
                    unresolved_candidate_ids,
                    max_evidence,
                    subject,
                );
            }
            let state_index = successor_state.unwrap_or_else(|| {
                let state_index = states.len();
                states.push(PathState {
                    node: next,
                    edge: Some(source_index),
                    parent: Some(current_index),
                    depth: current.depth + 1,
                });
                state_index
            });
            queue.push_back(state_index);
        }
    }
    encode(
        &paths,
        &states,
        &node_ids,
        records,
        topology,
        &node_index,
        eligible_edge_count,
        visited_nodes.len(),
        visited_edges,
        truncation,
        page,
        &binding_eligible_indexes,
        contract_topology_candidate_indexes
            .as_deref()
            .unwrap_or(&[]),
        binding_step_count,
        kind == "operational-risk",
        kind == "entry-points",
        dispute_fact_ids,
        unresolved_candidate_ids,
        max_evidence,
        subject,
    )
}

fn encode(
    paths: &[usize],
    states: &[PathState],
    node_ids: &[&str],
    records: &impl QueryRecordSource,
    topology: Option<&QueryTopologyIndex>,
    node_index: &NodeLookup<'_>,
    eligible_edge_count: usize,
    visited_nodes: usize,
    visited_edges: usize,
    truncation: HashSet<&str>,
    page: PageWindow,
    binding_eligible_indexes: &[usize],
    contract_topology_candidate_indexes: &[usize],
    binding_step_count: usize,
    include_operational_risk: bool,
    entry_point_result: bool,
    dispute_fact_ids: Option<&[Value]>,
    unresolved_candidate_ids: Option<&[Value]>,
    max_evidence: usize,
    query_subject: Option<&str>,
) -> Result<Vec<u8>, ()> {
    if paths.len() > MAX_PATHS {
        return Err(());
    }
    // Keep only sortable path IDs until the requested page is known. Building
    // JSON/string arrays for every discovered path would recreate the large
    // materialization peak that native pagination is intended to avoid.
    let mut path_order = Vec::with_capacity(paths.len());
    let mut linked_nodes =
        (!contract_topology_candidate_indexes.is_empty()).then(HashSet::<usize>::new);
    let mut complete_binding_indexes = HashSet::<usize>::new();
    let mut retained_path_key_bytes = 0usize;
    for path in paths {
        if binding_step_count > 0 && states[*path].depth == binding_step_count {
            let mut root_state = *path;
            while let Some(parent) = states[root_state].parent {
                root_state = parent;
            }
            complete_binding_indexes.insert(states[root_state].node);
        }
        let mut node_indexes = Vec::new();
        let mut edge_indexes = Vec::new();
        let mut state_index = *path;
        loop {
            let state = states[state_index];
            node_indexes.push(state.node);
            if let Some(edge_index) = state.edge {
                edge_indexes.push(edge_index);
            }
            match state.parent {
                Some(parent) => state_index = parent,
                None => break,
            }
        }
        node_indexes.reverse();
        edge_indexes.reverse();
        if let Some(linked_nodes) = linked_nodes.as_mut() {
            linked_nodes.extend(node_indexes.iter().copied());
        }
        let nodes: Vec<&str> = node_indexes.iter().map(|index| node_ids[*index]).collect();
        let edge_ids = edge_indexes
            .iter()
            .map(|index| Ok(edge_at(records, topology, node_index, *index)?.id))
            .collect::<Result<Vec<_>, ()>>()?;
        // Only IDs in this path contribute to its retained key. Summing the
        // complete graph's IDs here made the cost O(paths × nodes) and could
        // reject a tiny page because unrelated nodes were counted repeatedly.
        let node_id_bytes = nodes
            .iter()
            .try_fold(0usize, |sum, id| sum.checked_add(id.len()));
        let edge_id_bytes = edge_ids
            .iter()
            .try_fold(0usize, |sum, id| sum.checked_add(id.len()));
        let key_bytes = 6usize
            .checked_add(node_id_bytes.ok_or(())?)
            .and_then(|size| size.checked_add(nodes.len().saturating_sub(1)))
            .and_then(|size| size.checked_add(edge_id_bytes?))
            .and_then(|size| size.checked_add(edge_ids.len().saturating_sub(1)))
            .ok_or(())?;
        retained_path_key_bytes = retained_path_key_bytes
            .checked_add(key_bytes)
            .filter(|size| *size <= MAX_OUTPUT)
            .ok_or(())?;
        path_order.push((
            format!("path:{}:{}", nodes.join(">"), edge_ids.join(">")),
            *path,
        ));
    }
    // WASM does not bundle ICU. Preserve the public Node localeCompare order
    // for non-ASCII IDs by asking the host to order that exceptional page.
    let host_ordering_required = path_order
        .iter()
        .any(|(path_id, _)| !crate::collate::printable_ascii(path_id));
    if host_ordering_required && path_order.len() > MAX_HOST_ORDERING_PATHS {
        return Err(());
    }
    path_order.sort_by(|left, right| crate::collate::compare_canonical_key(&left.0, &right.0));
    let total_paths = path_order.len();
    let page_end = if host_ordering_required {
        total_paths
    } else {
        page.offset.saturating_add(page.size).min(total_paths)
    };
    let page_start = if host_ordering_required {
        0
    } else {
        page.offset
    };
    let page_truncated = !host_ordering_required && page_end < total_paths;
    let selected_paths: Vec<_> = path_order
        .iter()
        .skip(page_start)
        .take(page_end.saturating_sub(page_start))
        .collect();
    // The native executor can reduce the ordinary result entity list while it
    // already reconstructs each selected path. The host still maps these
    // validated indexes to public node objects, but no longer needs a second
    // per-page Map/Set reduction. For non-ASCII paths the host must first apply
    // its ICU-compatible ordering and page selection, so it performs this
    // small result reduction after that compatibility step.
    let mut result_node_indexes = HashSet::new();
    let mut returned_node_indexes = HashSet::new();
    let mut selected_edge_indexes = Vec::new();
    let returned_paths: Vec<Value> = selected_paths
        .iter()
        .map(|(path_id, path)| -> Result<Value, ()> {
            let mut node_indexes = Vec::new();
            let mut edge_indexes = Vec::new();
            let mut state_index = *path;
            loop {
                let state = states[state_index];
                node_indexes.push(state.node);
                if let Some(edge_index) = state.edge {
                    edge_indexes.push(edge_index);
                }
                match state.parent {
                    Some(parent) => state_index = parent,
                    None => break,
                }
            }
            node_indexes.reverse();
            edge_indexes.reverse();
            selected_edge_indexes.extend(edge_indexes.iter().copied());
            if entry_point_result {
                if let Some(index) = node_indexes.last() {
                    result_node_indexes.insert(*index);
                }
            } else {
                result_node_indexes.extend(node_indexes.iter().copied());
            }
            returned_node_indexes.extend(node_indexes.iter().copied());
            let nodes: Vec<&str> = node_indexes
                .iter()
                .map(|index| node_ids[*index])
                .collect();
            let edge_ids = edge_indexes
                .iter()
                .map(|index| Ok(edge_at(records, topology, node_index, *index)?.id))
                .collect::<Result<Vec<_>, ()>>()?;
            let mut proof_summary = [0usize; 6];
            let mut semantics = None;
            let mut mixed_semantics = false;
            for edge_index in &edge_indexes {
                let edge = edge_at(records, topology, node_index, *edge_index)?;
                let proof_slot = match edge.proof {
                    "supported" => 0,
                    "corroborated" => 1,
                    "verified" => 2,
                    "disputed" => 3,
                    "insufficient" => 4,
                    "unresolved" => 5,
                    _ => return Err(()),
                };
                proof_summary[proof_slot] += 1;
                match semantics {
                    None => semantics = Some(edge.semantics),
                    Some(value) if value != edge.semantics => mixed_semantics = true,
                    Some(_) => {}
                }
            }
            let semantics = if mixed_semantics {
                "mixed"
            } else {
                semantics.unwrap_or("mixed")
            };
            let mut encoded = json!({
                "pathId":path_id,
                "nodes":nodes,
                "edges":edge_ids,
                "nodeIndexes":node_indexes,
                "edgeIndexes":edge_indexes,
                "semantics":semantics,
                "proofSummary":{
                    "supported":proof_summary[0],
                    "corroborated":proof_summary[1],
                    "verified":proof_summary[2],
                    "disputed":proof_summary[3],
                    "insufficient":proof_summary[4],
                    "unresolved":proof_summary[5],
                },
            });
            if include_operational_risk {
                let mixed = semantics == "mixed";
                let mut disputed = 0usize;
                for edge_index in &edge_indexes {
                    disputed += usize::from(
                        edge_at(records, topology, node_index, *edge_index)?.state == "disputed",
                    );
                }
                let score = if mixed {
                    Value::Null
                } else {
                    json!(100usize.min(edge_indexes.len() * 15 + disputed * 25))
                };
                let classification = if mixed {
                    "unassessed"
                } else {
                    let score = score.as_u64().ok_or(())?;
                    if score >= 75 { "critical" }
                    else if score >= 50 { "high" }
                    else if score >= 25 { "moderate" }
                    else { "low" }
                };
                let consequence_semantics = if mixed {
                    "indeterminate"
                } else if semantics == "structural" || semantics == "behavioral" {
                    semantics
                } else {
                    "indeterminate"
                };
                let mut drivers = Vec::with_capacity(edge_indexes.len());
                for (index, edge_index) in edge_indexes.iter().enumerate() {
                    let edge = edge_at(records, topology, node_index, *edge_index)?;
                    drivers.push(format!(
                        "{}:{}",
                        edge.relation,
                        node_ids[node_indexes[index + 1]]
                    ));
                }
                encoded["operationalRisk"] = json!({
                    "score": score,
                    "classification": classification,
                    "consequenceSemantics": consequence_semantics,
                    "drivers": drivers,
                    "limitations": if mixed { vec!["Mixed relation semantics cannot establish a structural or behavioral consequence."] } else { Vec::<&str>::new() },
                });
            }
            Ok(encoded)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let (evidence_references, evidence_truncated) = if host_ordering_required {
        (Value::Null, Value::Null)
    } else {
        let mut by_id: HashMap<String, (usize, usize)> = HashMap::new();
        let mut visited_refs = 0usize;
        let mut visited_bytes = 0usize;
        for edge_index in selected_edge_indexes {
            records.visit_edge_evidence_ids(edge_index, &mut |position, id| {
                if id.is_empty() || id.len() > 4096 {
                    return Err(());
                }
                visited_refs = visited_refs
                    .checked_add(1)
                    .filter(|count| *count <= MAX_PAGE_EVIDENCE_REFS)
                    .ok_or(())?;
                visited_bytes = visited_bytes
                    .checked_add(id.len())
                    .filter(|bytes| *bytes <= MAX_PAGE_EVIDENCE_BYTES)
                    .ok_or(())?;
                if !by_id.contains_key(id) {
                    by_id.try_reserve(1).map_err(|_| ())?;
                }
                by_id.insert(id.to_owned(), (edge_index, position));
                Ok(())
            })?;
        }
        let requires_host_ordering = by_id.keys().any(|id| !crate::collate::printable_ascii(id));
        if requires_host_ordering {
            (Value::Null, Value::Null)
        } else {
            let mut ordered: Vec<_> = by_id.into_iter().collect();
            ordered.sort_by(|left, right| crate::collate::compare_canonical_key(&left.0, &right.0));
            let truncated = ordered.len() > max_evidence;
            ordered.truncate(max_evidence);
            let references = ordered
                .into_iter()
                .map(|(_, (edge_index, evidence_index))| {
                    json!({"edgeIndex":edge_index,"evidenceIndex":evidence_index})
                })
                .collect::<Vec<_>>();
            (json!(references), json!(truncated))
        }
    };
    let mut returned_edge_indexes = HashSet::new();
    let mut confidence: f64 = if selected_paths.is_empty() { 0.0 } else { 1.0 };
    let mut stale = false;
    let mut unknown_freshness = false;
    for (_, path) in &selected_paths {
        let mut state_index = *path;
        loop {
            let state = states[state_index];
            if let Some(edge_index) = state.edge {
                let edge = edge_at(records, topology, node_index, edge_index)?;
                returned_edge_indexes.insert(edge_index);
                confidence = confidence.min(edge.confidence);
                stale |= edge.freshness == "stale";
                unknown_freshness |= edge.freshness == "unknown";
            }
            match state.parent {
                Some(parent) => state_index = parent,
                None => break,
            }
        }
    }
    let mut proof_states = [0usize; 6];
    for edge_index in &returned_edge_indexes {
        let edge = edge_at(records, topology, node_index, *edge_index)?;
        let slot = match edge.proof {
            "supported" => 0,
            "corroborated" => 1,
            "verified" => 2,
            "disputed" => 3,
            "insufficient" => 4,
            "unresolved" => 5,
            _ => return Err(()),
        };
        proof_states[slot] += 1;
    }
    let mut relevant_fact_ids = HashSet::<String>::new();
    let mut relevant_fact_id_bytes = 0usize;
    for edge_index in &returned_edge_indexes {
        records.visit_edge_fact_ids(*edge_index, &mut |fact_id| {
            if fact_id.is_empty() || fact_id.len() > 4096 {
                return Err(());
            }
            if relevant_fact_ids.insert(fact_id.to_owned()) {
                relevant_fact_id_bytes = relevant_fact_id_bytes
                    .checked_add(fact_id.len())
                    .filter(|size| *size <= MAX_PAGE_FACT_ID_BYTES)
                    .ok_or(())?;
                if relevant_fact_ids.len() > MAX_PAGE_FACT_IDS {
                    return Err(());
                }
            }
            Ok(())
        })?;
    }
    let mut relevant_fact_ids: Vec<String> = relevant_fact_ids.into_iter().collect();
    relevant_fact_ids.sort_unstable();
    let mut relevant_dispute_indexes = Vec::new();
    if let Some(disputes) = dispute_fact_ids {
        for (index, fact_ids) in disputes.iter().enumerate() {
            let fact_ids = fact_ids.as_array().ok_or(())?;
            if fact_ids.iter().any(|fact_id| {
                fact_id.as_str().is_some_and(|fact_id| {
                    relevant_fact_ids
                        .binary_search_by(|known| known.as_str().cmp(fact_id))
                        .is_ok()
                })
            }) {
                relevant_dispute_indexes.push(index);
            }
        }
    }
    let returned_node_ids: HashSet<&str> = returned_node_indexes
        .iter()
        .map(|index| node_ids[*index])
        .collect();
    let mut relevant_unresolved_indexes = Vec::new();
    if let Some(unresolved) = unresolved_candidate_ids {
        for (index, candidates) in unresolved.iter().enumerate() {
            let candidates = candidates.as_array().ok_or(())?;
            if candidates.iter().any(|candidate| {
                candidate
                    .as_str()
                    .is_some_and(|id| returned_node_ids.contains(id) || query_subject == Some(id))
            }) {
                relevant_unresolved_indexes.push(index);
            }
        }
    }
    let freshness = if stale {
        "stale"
    } else if unknown_freshness {
        "unknown"
    } else {
        "current"
    };
    let query_summary = json!({
        "confidence": confidence,
        "freshness": freshness,
        "proofStates": {
            "supported": proof_states[0],
            "corroborated": proof_states[1],
            "verified": proof_states[2],
            "disputed": proof_states[3],
            "insufficient": proof_states[4],
            "unresolved": proof_states[5],
        },
    });
    let mut contract_unlinked_node_indexes: Vec<usize> = contract_topology_candidate_indexes
        .iter()
        .copied()
        .filter(|index| {
            linked_nodes
                .as_ref()
                .is_none_or(|linked| !linked.contains(index))
        })
        .collect();
    contract_unlinked_node_indexes.sort_unstable();
    let mut complete_binding_indexes: Vec<usize> = complete_binding_indexes.into_iter().collect();
    complete_binding_indexes.sort_unstable();
    let mut incomplete_binding_indexes: Vec<usize> = binding_eligible_indexes
        .iter()
        .copied()
        .filter(|index| complete_binding_indexes.binary_search(index).is_err())
        .collect();
    incomplete_binding_indexes.sort_unstable();
    let mut result_node_indexes: Vec<usize> = if host_ordering_required {
        Vec::new()
    } else {
        result_node_indexes.into_iter().collect()
    };
    result_node_indexes.sort_by(|left, right| {
        crate::collate::compare_canonical_key(node_ids[*left], node_ids[*right])
    });
    let reasons: Vec<&str> = ["depth", "nodes", "edges"]
        .into_iter()
        .filter(|reason| truncation.contains(reason))
        .collect();
    let result = json!({"paths":returned_paths,"resultNodeIndexes":if host_ordering_required { Value::Null } else { json!(result_node_indexes) },"evidenceReferences":evidence_references,"evidenceTruncated":evidence_truncated,"relevantDisputeIndexes":relevant_dispute_indexes,"relevantUnresolvedIndexes":relevant_unresolved_indexes,"totalPaths":total_paths,"pageTruncated":page_truncated,"hostOrderingRequired":host_ordering_required,"contractUnlinkedNodeIndexes":contract_unlinked_node_indexes,"bindingEligibleNodeIndexes":binding_eligible_indexes,"bindingCompleteNodeIndexes":complete_binding_indexes,"bindingIncompleteNodeIndexes":incomplete_binding_indexes,"eligibleEdgeCount":eligible_edge_count,"visitedNodes":visited_nodes,"visitedEdges":visited_edges,"truncationReasons":reasons,"querySummary":query_summary});
    let bytes = serde_json::to_vec(&result).map_err(|_| ())?;
    if bytes.len() > MAX_OUTPUT {
        return Err(());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::execute;
    use serde_json::{json, Value};

    fn push_text(output: &mut Vec<u8>, value: &str) {
        output.extend_from_slice(&(value.len() as u32).to_le_bytes());
        output.extend_from_slice(value.as_bytes());
    }

    fn binary_path_request() -> Vec<u8> {
        let mut wire = b"GQ1\0".to_vec();
        wire.extend_from_slice(&2u32.to_le_bytes()); // nodes
        wire.extend_from_slice(&1u32.to_le_bytes()); // edges
        wire.extend_from_slice(&1u32.to_le_bytes()); // unique scopes
        push_text(&mut wire, r#"{"projectIds":["p"],"kind":"project"}"#);
        for id in ["a", "b"] {
            push_text(&mut wire, id);
            push_text(&mut wire, "service");
            wire.extend_from_slice(&0u32.to_le_bytes());
        }
        for text in [
            "edge:a-b",
            "a",
            "b",
            "calls",
            "behavioral",
            "accepted",
            "supported",
            "current",
        ] {
            push_text(&mut wire, text);
        }
        wire.extend_from_slice(&1.0f64.to_le_bytes());
        push_text(
            &mut wire,
            r#"{"kind":"path","subject":"a","target":"b","scope":{"kind":"project","projectIds":["p"]},"direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10},"page":{"offset":0,"size":10}}"#,
        );
        wire
    }

    #[test]
    fn graph_and_query_reference_errors_are_reported_as_contract_issues() {
        let node = json!({"id":"a","kind":"service","scope":{"kind":"project","projectIds":["p"]}});
        let edge = json!({"id":"e","from":"a","to":"a","relation":"calls","state":"accepted","proof":"supported"});
        let query = json!({"kind":"related","subject":"a","direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10}});
        let cases = [
            (
                json!({"nodes":[node.clone(),node.clone()],"edges":[],"query":query.clone()}),
                "GRAPH_QUERY_GRAPH_NODE_DUPLICATE",
            ),
            (
                json!({"nodes":[node.clone()],"edges":[edge.clone(),edge.clone()],"query":query.clone()}),
                "GRAPH_QUERY_GRAPH_EDGE_DUPLICATE",
            ),
            (
                json!({"nodes":[node.clone()],"edges":[{"id":"e","from":"missing","to":"a","relation":"calls","state":"accepted","proof":"supported"}],"query":query.clone()}),
                "GRAPH_QUERY_GRAPH_EDGE_UNRESOLVED",
            ),
            (
                json!({"nodes":[node.clone()],"edges":[],"query":{"kind":"related","subject":"missing","direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10}}}),
                "GRAPH_QUERY_SUBJECT_UNKNOWN",
            ),
            (
                json!({"nodes":[node.clone()],"edges":[],"query":{"kind":"path","subject":"a","target":"missing","direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10}}}),
                "GRAPH_QUERY_TARGET_UNKNOWN",
            ),
        ];
        for (request, expected) in cases {
            let request = serde_json::to_vec(&request).unwrap();
            let result: Value = serde_json::from_slice(&execute(&request).unwrap()).unwrap();
            assert_eq!(result["issue"], expected);
        }
    }

    #[test]
    fn binary_query_wire_matches_json_oracle_and_rejects_truncation() {
        let binary = binary_path_request();
        let binary_result = execute(&binary).expect("binary query");
        let json_request = json!({
            "nodes": [
                {"id":"a","kind":"service","scope":{"kind":"project","projectIds":["p"]}},
                {"id":"b","kind":"service","scope":{"kind":"project","projectIds":["p"]}}
            ],
            "edges": [{"id":"edge:a-b","from":"a","to":"b","relation":"calls","semantics":"behavioral","state":"accepted","proof":"supported","confidence":1.0,"freshness":"current"}],
            "query": {
                "kind":"path","subject":"a","target":"b",
                "scope":{"kind":"project","projectIds":["p"]},
                "direction":"outgoing","relations":["calls"],
                "minimumProof":"supported","includeDisputed":false,
                "budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10},
                "page":{"offset":0,"size":10}
            }
        });
        let json_result = execute(&serde_json::to_vec(&json_request).unwrap()).unwrap();
        assert_eq!(binary_result, json_result);
        assert!(execute(&binary[..binary.len() - 1]).is_err());
        let mut invalid_scope_index = binary;
        // Header (16), one length-prefixed scope, then id and kind: the scope
        // index is the final four bytes of the first node header.
        let scope_len =
            u32::from_le_bytes(invalid_scope_index[16..20].try_into().unwrap()) as usize;
        let first_node_scope_index = 20 + scope_len + 4 + 1 + 4 + 7;
        invalid_scope_index[first_node_scope_index..first_node_scope_index + 4]
            .copy_from_slice(&1u32.to_le_bytes());
        assert!(execute(&invalid_scope_index).is_err());
    }

    #[test]
    fn gq2_wire_binds_selected_fact_ids_to_query_disputes() {
        let mut wire = b"GQ2\0".to_vec();
        wire.extend_from_slice(&2u32.to_le_bytes());
        wire.extend_from_slice(&1u32.to_le_bytes());
        wire.extend_from_slice(&1u32.to_le_bytes());
        push_text(&mut wire, r#"{"projectIds":["p"],"kind":"project"}"#);
        for id in ["a", "b"] {
            push_text(&mut wire, id);
            push_text(&mut wire, "service");
            wire.extend_from_slice(&0u32.to_le_bytes());
        }
        for text in [
            "edge:a-b",
            "a",
            "b",
            "calls",
            "behavioral",
            "accepted",
            "supported",
            "current",
        ] {
            push_text(&mut wire, text);
        }
        wire.extend_from_slice(&1.0f64.to_le_bytes());
        wire.extend_from_slice(&1u32.to_le_bytes());
        push_text(&mut wire, "fact:used");
        push_text(
            &mut wire,
            r#"{"kind":"path","subject":"a","target":"b","scope":{"kind":"project","projectIds":["p"]},"direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"disputeFactIds":[["fact:used"],["fact:missing"]],"budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10},"page":{"offset":0,"size":10}}"#,
        );
        let result: Value = serde_json::from_slice(&execute(&wire).unwrap()).unwrap();
        assert_eq!(result["relevantDisputeIndexes"], json!([0]));
    }

    #[test]
    fn gq3_wire_carries_evidence_ids_for_rust_page_materialization() {
        let mut wire = b"GQ3\0".to_vec();
        wire.extend_from_slice(&2u32.to_le_bytes());
        wire.extend_from_slice(&1u32.to_le_bytes());
        wire.extend_from_slice(&1u32.to_le_bytes());
        push_text(&mut wire, r#"{"projectIds":["p"],"kind":"project"}"#);
        for id in ["a", "b"] {
            push_text(&mut wire, id);
            push_text(&mut wire, "service");
            wire.extend_from_slice(&0u32.to_le_bytes());
        }
        for text in [
            "e",
            "a",
            "b",
            "calls",
            "behavioral",
            "accepted",
            "supported",
            "current",
        ] {
            push_text(&mut wire, text);
        }
        wire.extend_from_slice(&1.0f64.to_le_bytes());
        wire.extend_from_slice(&0u32.to_le_bytes()); // facts
        wire.extend_from_slice(&2u32.to_le_bytes()); // evidence ids
        push_text(&mut wire, "ev-z");
        push_text(&mut wire, "ev-a");
        push_text(
            &mut wire,
            r#"{"kind":"path","subject":"a","target":"b","scope":{"kind":"project","projectIds":["p"]},"direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10,"maxEvidence":1},"page":{"offset":0,"size":10}}"#,
        );
        let result: Value = serde_json::from_slice(&execute(&wire).unwrap()).unwrap();
        assert_eq!(
            result["evidenceReferences"],
            json!([{"edgeIndex":0,"evidenceIndex":1}])
        );
        assert_eq!(result["evidenceTruncated"], true);
    }

    #[test]
    fn query_materializes_disputes_from_fact_ids_on_returned_page_edges() {
        let request = json!({
            "nodes": [
                {"id":"a","kind":"service","inScope":true},
                {"id":"b","kind":"service","inScope":true},
                {"id":"c","kind":"service","inScope":true}
            ],
            "edges": [
                {"id":"e1","from":"a","to":"b","relation":"calls","state":"accepted","proof":"supported","facts":["fact:used"]},
                {"id":"e2","from":"b","to":"c","relation":"calls","state":"accepted","proof":"supported","facts":["fact:other"]}
            ],
            "query": {
                "kind":"path","subject":"a","target":"b","direction":"outgoing",
                "relations":["calls"],"minimumProof":"supported","includeDisputed":false,
                "disputeFactIds":[["fact:used"],["fact:other"],["fact:absent"]],
                "unresolvedCandidateIds":[["b"],["outside"]],
                "budget":{"maxDepth":3,"maxNodes":10,"maxEdges":10},
                "page":{"offset":0,"size":10}
            }
        });
        let result: Value =
            serde_json::from_slice(&execute(&serde_json::to_vec(&request).unwrap()).unwrap())
                .unwrap();
        assert_eq!(result["relevantDisputeIndexes"], json!([0]));
        assert_eq!(result["relevantUnresolvedIndexes"], json!([0]));

        let mut subject_only = request;
        subject_only["query"]["subject"] = json!("c");
        subject_only["query"]["target"] = json!("a");
        subject_only["query"]["disputeFactIds"] = json!([]);
        subject_only["query"]["unresolvedCandidateIds"] = json!([["c"]]);
        let result: Value =
            serde_json::from_slice(&execute(&serde_json::to_vec(&subject_only).unwrap()).unwrap())
                .unwrap();
        assert_eq!(result["paths"], json!([]));
        assert_eq!(result["relevantUnresolvedIndexes"], json!([0]));
    }

    #[test]
    fn operational_risk_is_projected_in_rust_with_disputes_and_mixed_semantics() {
        let request = br#"{"nodes":[{"id":"a","kind":"service","scope":{"kind":"project","projectIds":["p"]}},{"id":"b","kind":"service","scope":{"kind":"project","projectIds":["p"]}},{"id":"c","kind":"service","scope":{"kind":"project","projectIds":["p"]}},{"id":"d","kind":"service","scope":{"kind":"project","projectIds":["p"]}}],"edges":[{"id":"e1","from":"a","to":"b","relation":"calls","semantics":"behavioral","state":"disputed","proof":"disputed"},{"id":"e2","from":"b","to":"c","relation":"reads","semantics":"behavioral","state":"accepted","proof":"supported"},{"id":"e3","from":"a","to":"d","relation":"calls","semantics":"behavioral","state":"accepted","proof":"supported"},{"id":"e4","from":"d","to":"c","relation":"contains","semantics":"structural","state":"accepted","proof":"supported"}],"query":{"kind":"operational-risk","subject":"a","direction":"outgoing","relations":["calls","reads","contains"],"minimumProof":"disputed","includeDisputed":true,"budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10},"page":{"offset":0,"size":100}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        let paths = result["paths"].as_array().unwrap();
        let disputed = paths
            .iter()
            .find(|path| path["nodes"] == json!(["a", "b", "c"]))
            .unwrap();
        assert_eq!(disputed["operationalRisk"]["score"], 55);
        assert_eq!(disputed["operationalRisk"]["classification"], "high");
        assert_eq!(
            disputed["operationalRisk"]["drivers"],
            json!(["calls:b", "reads:c"])
        );

        let mixed = paths
            .iter()
            .find(|path| path["nodes"] == json!(["a", "d", "c"]))
            .unwrap();
        assert!(mixed["operationalRisk"]["score"].is_null());
        assert_eq!(mixed["operationalRisk"]["classification"], "unassessed");
        assert_eq!(
            mixed["operationalRisk"]["consequenceSemantics"],
            "indeterminate"
        );
        assert_eq!(
            mixed["operationalRisk"]["limitations"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn enumerates_proof_filtered_paths_and_reports_budgets() {
        let request = br#"{"nodes":[{"id":"a","kind":"service","scope":{"kind":"project","projectIds":["p"]}},{"id":"b","kind":"service","scope":{"kind":"project","projectIds":["p"]}},{"id":"c","kind":"service","scope":{"kind":"project","projectIds":["p"]}}],"edges":[{"id":"e1","from":"a","to":"b","relation":"calls","state":"accepted","proof":"supported"},{"id":"e2","from":"b","to":"c","relation":"calls","state":"accepted","proof":"verified"},{"id":"e3","from":"a","to":"c","relation":"calls","state":"accepted","proof":"insufficient"}],"query":{"kind":"impact","subject":"a","direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"scope":{"kind":"project","projectIds":["p"]},"budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        assert_eq!(result["paths"].as_array().unwrap().len(), 2);
        assert_eq!(result["visitedNodes"], 3);
        assert_eq!(result["visitedEdges"], 2);
    }

    #[test]
    fn cycles_only_emit_closed_paths_and_disputed_edges_are_opt_in() {
        let request = br#"{"nodes":[{"id":"a","kind":"service","inScope":true},{"id":"b","kind":"service","inScope":true}],"edges":[{"id":"e1","from":"a","to":"b","relation":"calls","state":"accepted","proof":"supported"},{"id":"e2","from":"b","to":"a","relation":"calls","state":"disputed","proof":"disputed"}],"query":{"kind":"cycles","subject":"a","direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":true,"budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        assert_eq!(result["paths"].as_array().unwrap().len(), 1);
        assert_eq!(result["paths"][0]["nodes"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn entry_points_use_only_indexed_declaration_edges() {
        let request = br#"{"nodes":[{"id":"api-a","kind":"api","scope":{"kind":"project","projectIds":["p"]}},{"id":"api-b","kind":"endpoint","scope":{"kind":"project","projectIds":["p"]}},{"id":"svc","kind":"service","scope":{"kind":"project","projectIds":["p"]}}],"edges":[{"id":"z-declares","from":"svc","to":"api-a","relation":"declares","semantics":"declarative","state":"accepted","proof":"supported"},{"id":"a-exposes","from":"svc","to":"api-a","relation":"exposes","semantics":"declarative","state":"accepted","proof":"verified"},{"id":"unrelated","from":"api-a","to":"svc","relation":"calls","semantics":"behavioral","state":"accepted","proof":"verified"}],"query":{"kind":"entry-points","direction":"outgoing","relations":["declares","exposes"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        let paths = result["paths"].as_array().unwrap();
        assert_eq!(paths.len(), 3);
        assert_eq!(result["resultNodeIndexes"], json!([0, 1]));
        assert_eq!(paths[0]["nodes"][0], "api-b");
        assert!(paths[0]["edges"].as_array().unwrap().is_empty());
        assert_eq!(paths[1]["edges"][0], "a-exposes");
        assert_eq!(paths[2]["edges"][0], "z-declares");
    }

    #[test]
    fn applies_sorted_page_in_rust_without_returning_unconsumed_linked_nodes() {
        let request = br#"{"nodes":[{"id":"a","kind":"service","inScope":true},{"id":"b","kind":"service","inScope":true},{"id":"c","kind":"service","inScope":true}],"edges":[{"id":"z-edge","from":"a","to":"b","relation":"calls","semantics":"behavioral","state":"accepted","proof":"supported"},{"id":"a-edge","from":"a","to":"c","relation":"calls","semantics":"behavioral","state":"accepted","proof":"supported"}],"query":{"kind":"impact","subject":"a","direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10},"page":{"offset":0,"size":1}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        assert_eq!(result["totalPaths"], 2);
        assert_eq!(result["pageTruncated"], true);
        assert_eq!(result["paths"].as_array().unwrap().len(), 1);
        assert_eq!(result["paths"][0]["edges"][0], "z-edge");
        assert_eq!(result["paths"][0]["semantics"], "behavioral");
        assert_eq!(result["paths"][0]["proofSummary"]["supported"], 1);
        assert_eq!(result["resultNodeIndexes"], json!([0, 1]));
        assert!(result.get("linkedNodeIndexes").is_none());
    }

    #[test]
    fn contract_topology_returns_only_unlinked_in_scope_contract_indexes() {
        let request = br#"{"nodes":[{"id":"api-a","kind":"api","scope":{"project":"p"}},{"id":"endpoint-b","kind":"endpoint","scope":{"project":"p"}},{"id":"endpoint-outside","kind":"endpoint","scope":{"project":"other"}},{"id":"service","kind":"service","scope":{"project":"p"}}],"edges":[{"id":"declares-a","from":"service","to":"api-a","relation":"declares","semantics":"declarative","state":"accepted","proof":"supported"}],"query":{"kind":"contract-topology","scope":{"project":"p"},"direction":"both","relations":["declares"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":2,"maxNodes":20,"maxEdges":20},"page":{"offset":0,"size":20}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        assert_eq!(result["contractUnlinkedNodeIndexes"], json!([1]));
        assert!(result.get("linkedNodeIndexes").is_none());
    }

    #[test]
    fn non_ascii_paths_defer_locale_ordering_to_the_host() {
        let request = r#"{"nodes":[{"id":"α","kind":"service","inScope":true},{"id":"β","kind":"service","inScope":true},{"id":"Ω","kind":"service","inScope":true}],"edges":[{"id":"e1","from":"α","to":"β","relation":"calls","semantics":"behavioral","state":"accepted","proof":"supported"},{"id":"e2","from":"α","to":"Ω","relation":"calls","semantics":"behavioral","state":"accepted","proof":"supported"}],"query":{"kind":"impact","subject":"α","direction":"outgoing","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10},"page":{"offset":0,"size":1}}}"#.as_bytes();
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        assert_eq!(result["hostOrderingRequired"], true);
        assert_eq!(result["totalPaths"], 2);
        assert_eq!(result["pageTruncated"], false);
        assert_eq!(result["paths"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn binding_completeness_is_reported_for_all_paths_before_pagination() {
        let request = br#"{"nodes":[{"id":"api-a","kind":"endpoint","inScope":true},{"id":"api-b","kind":"endpoint","inScope":true},{"id":"api-c","kind":"endpoint","inScope":true},{"id":"symbol-a","kind":"symbol","inScope":true},{"id":"symbol-b","kind":"symbol","inScope":true},{"id":"test-a","kind":"test","inScope":true},{"id":"test-b","kind":"test","inScope":true}],"edges":[{"id":"a-implements","from":"symbol-a","to":"api-a","relation":"implements","semantics":"structural","state":"accepted","proof":"supported"},{"id":"a-verified","from":"symbol-a","to":"test-a","relation":"verified-by","semantics":"derived","state":"accepted","proof":"supported"},{"id":"b-implements","from":"symbol-b","to":"api-b","relation":"implements","semantics":"structural","state":"accepted","proof":"supported"},{"id":"b-verified","from":"symbol-b","to":"test-b","relation":"verified-by","semantics":"derived","state":"accepted","proof":"supported"}],"query":{"kind":"bindings","direction":"both","relations":[],"minimumProof":"supported","includeDisputed":false,"bindingProfile":{"sourceKinds":["endpoint"],"steps":[{"relations":["implements"],"direction":"incoming","semantics":["structural"],"targetKinds":["symbol"]},{"relations":["verified-by"],"direction":"outgoing","semantics":["derived"],"targetKinds":["test"]}]},"budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10},"page":{"offset":0,"size":1}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        assert_eq!(result["totalPaths"], 2);
        assert_eq!(result["pageTruncated"], true);
        assert_eq!(result["bindingEligibleNodeIndexes"], json!([0, 1, 2]));
        assert_eq!(result["bindingCompleteNodeIndexes"], json!([0, 1]));
        assert_eq!(result["bindingIncompleteNodeIndexes"], json!([2]));
    }

    #[test]
    fn path_key_budget_counts_only_nodes_in_each_path() {
        let mut nodes = vec![json!({"id":"start","kind":"service","inScope":true})];
        let mut edges = Vec::new();
        for index in 0..6 {
            let target = format!("target-{index}");
            nodes.push(json!({"id":target,"kind":"service","inScope":true}));
            edges.push(json!({"id":format!("edge-{index}"),"from":"start","to":target,"relation":"calls","semantics":"behavioral","state":"accepted","proof":"supported"}));
        }
        // These unrelated IDs are part of the bounded request, but must not be
        // charged again for every short path returned from the start node.
        for index in 0..5_000 {
            nodes.push(json!({"id":format!("unrelated-{index}-{}", "x".repeat(1_000)),"kind":"file","inScope":true}));
        }
        let request = json!({
            "nodes": nodes,
            "edges": edges,
            "query": {
                "kind":"impact",
                "subject":"start",
                "direction":"outgoing",
                "relations":["calls"],
                "minimumProof":"supported",
                "includeDisputed":false,
                "budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10},
                "page":{"offset":0,"size":10}
            }
        });
        let bytes = serde_json::to_vec(&request).unwrap();
        let result: Value = serde_json::from_slice(&execute(&bytes).unwrap()).unwrap();
        assert_eq!(result["totalPaths"], 6);
        assert_eq!(result["paths"].as_array().unwrap().len(), 6);
    }

    #[test]
    fn page_evidence_is_deduped_sorted_and_truncated_in_rust() {
        let request = json!({
            "nodes": [
                {"id":"a","kind":"service","inScope":true},
                {"id":"b","kind":"service","inScope":true},
                {"id":"c","kind":"service","inScope":true}
            ],
            "edges": [
                {"id":"e1","from":"a","to":"b","relation":"calls","state":"accepted","proof":"supported","evidence":[{"id":"ev-z"},{"id":"ev-a"}]},
                {"id":"e2","from":"b","to":"c","relation":"calls","state":"accepted","proof":"supported","evidence":[{"id":"ev-a"},{"id":"ev-m"}]}
            ],
            "query": {
                "kind":"path","subject":"a","target":"c","direction":"outgoing",
                "relations":["calls"],"minimumProof":"supported","includeDisputed":false,
                "budget":{"maxDepth":2,"maxNodes":10,"maxEdges":10,"maxEvidence":2},
                "page":{"offset":0,"size":10}
            }
        });
        let result: Value =
            serde_json::from_slice(&execute(&serde_json::to_vec(&request).unwrap()).unwrap())
                .unwrap();
        assert_eq!(
            result["evidenceReferences"],
            json!([
                {"edgeIndex":1,"evidenceIndex":0},
                {"edgeIndex":1,"evidenceIndex":1}
            ])
        );
        assert_eq!(result["evidenceTruncated"], true);
    }

    #[test]
    fn non_ascii_evidence_defers_collation_to_the_host() {
        let request = json!({
            "nodes": [
                {"id":"a","kind":"service","inScope":true},
                {"id":"b","kind":"service","inScope":true}
            ],
            "edges": [{"id":"e","from":"a","to":"b","relation":"calls","state":"accepted","proof":"supported","evidence":[{"id":"证据"}]}],
            "query": {
                "kind":"path","subject":"a","target":"b","direction":"outgoing",
                "relations":["calls"],"minimumProof":"supported","includeDisputed":false,
                "budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10,"maxEvidence":10},
                "page":{"offset":0,"size":10}
            }
        });
        let result: Value =
            serde_json::from_slice(&execute(&serde_json::to_vec(&request).unwrap()).unwrap())
                .unwrap();
        assert_eq!(result["evidenceReferences"], Value::Null);
        assert_eq!(result["evidenceTruncated"], Value::Null);
    }

    #[test]
    fn bidirectional_neighbors_merge_without_duplicate_self_loops() {
        let request = br#"{"nodes":[{"id":"a","kind":"service","inScope":true},{"id":"b","kind":"service","inScope":true},{"id":"c","kind":"service","inScope":true}],"edges":[{"id":"e1","from":"a","to":"b","relation":"calls","state":"accepted","proof":"supported"},{"id":"e2","from":"b","to":"b","relation":"calls","state":"accepted","proof":"supported"},{"id":"e3","from":"c","to":"b","relation":"calls","state":"accepted","proof":"supported"}],"query":{"kind":"related","subject":"b","direction":"both","relations":["calls"],"minimumProof":"supported","includeDisputed":false,"budget":{"maxDepth":1,"maxNodes":10,"maxEdges":10}}}"#;
        let result: Value = serde_json::from_slice(&execute(request).unwrap()).unwrap();
        let paths = result["paths"].as_array().unwrap();
        assert_eq!(paths.len(), 3);
        assert_eq!(result["visitedEdges"], 3);
        assert_eq!(
            paths.iter().filter(|path| path["edges"][0] == "e2").count(),
            1
        );
    }
}
