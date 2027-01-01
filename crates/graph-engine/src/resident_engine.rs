//! Partition-resident composition.
//!
//! A one-partition edit reparses that partition, updates the slot range and
//! reverse indexes in place, and rehashes only the canonical-key suffix that
//! the edit changes. Unchanged snapshot sections are reused by inode without
//! regenerating their bytes.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use crate::sha256::Sha256;

use super::{
    compare_canonical_key, complete_output, hex32, identity_from_groups, validate_ranges,
    ComposeFailure, ComposeOutput, ComposeRequest, Entity, Fact, Identity, RememberedSegment,
    Selective, Store,
};
use std::sync::Arc;

pub struct ResidentFact<'a> {
    pub compact: Option<&'a [u8]>,
    pub canonical: Option<&'a str>,
    pub valid_until: Option<&'a str>,
}

pub struct ResidentPartition<'a> {
    pub id: &'a str,
    pub digest: [u8; 32],
    pub facts: Vec<ResidentFact<'a>>,
}

#[derive(Clone, Copy, Default)]
pub struct WorkCounters {
    pub parsed_facts: u64,
    pub visited_facts: u64,
    pub affected_facts: u64,
    pub identity_groups: u64,
    pub edges_invalidated: u64,
    pub edges_rebuilt: u64,
    pub proofs_rebuilt: u64,
    pub digest_nodes: u64,
    pub segments_regenerated: u64,
    pub resident_bytes: u64,
}

struct HeldFact {
    fact: Fact,
    key: String,
}

struct HeldPartition {
    digest: [u8; 32],
    facts: Vec<HeldFact>,
}

struct DigestLog {
    entries: Vec<(String, u32)>,
    states: Vec<Sha256>,
}

impl DigestLog {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            states: Vec::new(),
        }
    }

    fn rebuild(&mut self, mut entries: Vec<(String, u32)>) -> (String, u64) {
        let mut indexed: Vec<(u32, String)> =
            entries.drain(..).map(|(key, index)| (index, key)).collect();
        super::sort_canonical_entries(&mut indexed);
        self.entries = indexed
            .into_iter()
            .map(|(index, key)| (key, index))
            .collect();
        self.states.clear();
        self.finish_from(0)
    }

    fn apply(
        &mut self,
        removals: Vec<(String, u32)>,
        additions: Vec<(String, u32)>,
    ) -> (String, u64) {
        let mut dirty_at = self.entries.len();
        for (key, index) in removals {
            let position = self.partition_point(&key, index);
            if self
                .entries
                .get(position)
                .is_some_and(|(existing, existing_index)| {
                    existing == &key && *existing_index == index
                })
            {
                self.entries.remove(position);
                dirty_at = dirty_at.min(position);
            }
        }
        for (key, index) in additions {
            let position = self.partition_point(&key, index);
            self.entries.insert(position, (key, index));
            dirty_at = dirty_at.min(position);
        }
        self.states.truncate(dirty_at);
        self.finish_from(dirty_at)
    }

    fn partition_point(&self, key: &str, index: u32) -> usize {
        self.entries.partition_point(|(existing, existing_index)| {
            compare_canonical_key(existing, key)
                .then(existing_index.cmp(&index))
                .is_lt()
        })
    }

    fn finish_from(&mut self, start: usize) -> (String, u64) {
        let hashed = self.entries.len().saturating_sub(start) as u64;
        let mut hasher = if start == 0 {
            let mut hasher = Sha256::new();
            hasher.update(b"[");
            hasher
        } else {
            self.states[start - 1].clone()
        };
        for (offset, (key, _)) in self.entries.iter().enumerate().skip(start) {
            if offset > 0 {
                hasher.update(b",");
            }
            hasher.update(key.as_bytes());
            self.states.push(hasher.clone());
        }
        hasher.update(b"]");
        (hex32(&hasher.finish()), hashed)
    }
}

pub struct ResidentEngine {
    store: Store,
    held: HashMap<String, HeldPartition>,
    order: Vec<String>,
    ranges: HashMap<String, (u32, u32)>,
    mentions: HashMap<u32, Vec<u32>>,
    groups: HashMap<u32, Vec<Arc<Entity>>>,
    alias_owners: HashMap<u32, Vec<u32>>,
    fact_counts: HashMap<u32, u32>,
    key_bytes: Vec<usize>,
    stale_facts: u32,
    built: Option<super::Built>,
    identity: Option<Identity>,
    digest: DigestLog,
    segments: Option<[RememberedSegment; 6]>,
    string_count: usize,
    counters: WorkCounters,
}

impl ResidentEngine {
    pub fn new() -> Result<Self, ComposeFailure> {
        Ok(Self {
            store: Store::new(0)?,
            held: HashMap::new(),
            order: Vec::new(),
            ranges: HashMap::new(),
            mentions: HashMap::new(),
            groups: HashMap::new(),
            alias_owners: HashMap::new(),
            fact_counts: HashMap::new(),
            key_bytes: Vec::new(),
            stale_facts: 0,
            built: None,
            identity: None,
            digest: DigestLog::new(),
            segments: None,
            string_count: 0,
            counters: WorkCounters::default(),
        })
    }

    pub fn reset(&mut self) {
        *self = Self::new().expect("empty resident engine");
    }

    pub fn counters(&self) -> WorkCounters {
        self.counters
    }

    pub fn commit(
        &mut self,
        partitions: &[ResidentPartition<'_>],
        request: &ComposeRequest,
        force_full: bool,
    ) -> Result<ComposeOutput, ComposeFailure> {
        let parse_started = Instant::now();
        let mut removed_fact_ids = HashSet::new();
        let mut dirty_entities = HashSet::new();
        let mut parsed_facts = 0u64;
        let mut resident_bytes = 0u64;
        let mut seen = HashSet::new();
        let mut next_order = Vec::new();
        let mut dirty_ids = HashSet::new();
        let mut digest_removals = Vec::new();
        let mut digest_additions = Vec::new();
        for partition in partitions {
            seen.insert(partition.id.to_owned());
            next_order.push(partition.id.to_owned());
            if self
                .held
                .get(partition.id)
                .is_some_and(|held| held.digest == partition.digest)
            {
                continue;
            }
            dirty_ids.insert(partition.id.to_owned());
            if let Some(previous) = self.held.remove(partition.id) {
                if let Some((start, _)) = self.ranges.get(partition.id).copied() {
                    for (offset, held) in previous.facts.iter().enumerate() {
                        digest_removals.push((held.key.clone(), start + offset as u32));
                        removed_fact_ids.insert(held.fact.fact_id);
                        remember_entities(&mut dirty_entities, &held.fact);
                    }
                }
            }
            let mut facts = Vec::new();
            for input in &partition.facts {
                let parsed = self.parse_fact(input)?;
                parsed_facts += parsed.len() as u64;
                for held in &parsed {
                    resident_bytes += held.key.len() as u64;
                    remember_entities(&mut dirty_entities, &held.fact);
                }
                facts.extend(parsed);
            }
            self.held.insert(
                partition.id.to_owned(),
                HeldPartition {
                    digest: partition.digest,
                    facts,
                },
            );
        }
        let stale: Vec<String> = self
            .held
            .keys()
            .filter(|id| !seen.contains(id.as_str()))
            .cloned()
            .collect();
        for id in stale {
            dirty_ids.insert(id.clone());
            if let Some(previous) = self.held.remove(&id) {
                if let Some((start, _)) = self.ranges.get(&id).copied() {
                    for (offset, held) in previous.facts.iter().enumerate() {
                        digest_removals.push((held.key.clone(), start + offset as u32));
                        removed_fact_ids.insert(held.fact.fact_id);
                        remember_entities(&mut dirty_entities, &held.fact);
                    }
                }
            }
        }
        self.order = next_order;
        let groups_before: Vec<(u32, Option<Vec<Arc<Entity>>>)> = dirty_entities
            .iter()
            .copied()
            .map(|id| (id, self.groups.get(&id).cloned()))
            .collect();
        let shape_stable = self.shape_stable();
        if shape_stable {
            for id in &dirty_ids {
                let Some((start, _)) = self.ranges.get(id).copied() else {
                    continue;
                };
                let replacements: Vec<(Fact, usize)> = self
                    .held
                    .get(id)
                    .map(|partition| {
                        partition
                            .facts
                            .iter()
                            .map(|held| (held.fact.clone(), held.key.len()))
                            .collect()
                    })
                    .unwrap_or_default();
                for (offset, (fact, key_len)) in replacements.into_iter().enumerate() {
                    let index = start + offset as u32;
                    digest_additions
                        .push((self.held.get(id).unwrap().facts[offset].key.clone(), index));
                    let old = std::mem::replace(
                        &mut self.store.slots[index as usize],
                        Some(fact.clone()),
                    );
                    if let Some(old) = old {
                        self.overwrite(index, &old, &fact);
                    } else {
                        self.attach(index, &fact);
                    }
                    if self.key_bytes.len() == index as usize {
                        self.key_bytes.push(key_len);
                    } else {
                        self.key_bytes[index as usize] = key_len;
                    }
                }
            }
        } else {
            self.rebuild_slots();
        }
        let ingest_ms = parse_started.elapsed().as_millis() as u64;
        if request.fact_count as usize != self.store.slots.len() || !self.store.complete() {
            return Err(ComposeFailure::Index);
        }
        crate::compose_diagnostic::diag_time(
            crate::compose_diagnostic::RustDiagBucket::ResidentCommitBookkeeping,
            || -> Result<(), ComposeFailure> {
                validate_ranges(request)?;
                let _ = self.store.intern.intern(&request.evaluated_at)?;
                Ok(())
            },
        )?;
        let selective = self.built.is_some()
            && self.identity.is_some()
            && !force_full
            && request.functional.is_empty()
            && shape_stable;
        let identity_unchanged = selective
            && groups_before
                .iter()
                .all(|(id, previous)| self.groups.get(id) == previous.as_ref());
        let (identity, identity_groups) = if identity_unchanged {
            (self.identity.clone().expect("identity"), 0)
        } else {
            let identity = crate::compose_diagnostic::diag_time(
                crate::compose_diagnostic::RustDiagBucket::IdentityGroupCalculation,
                || identity_from_groups(&mut self.store, self.groups.clone()),
            )?;
            (identity, self.groups.len() as u64)
        };
        let total = self.store.slots.len();
        let (only_slots, mut touched_fact_ids) = if selective {
            let mut seeds = dirty_entities;
            if let Some(previous) = &self.identity {
                seeds.extend(changed_entities(previous, &identity));
            }
            let (slots, fact_ids) = crate::compose_diagnostic::diag_time(
                crate::compose_diagnostic::RustDiagBucket::AffectedSetClosure,
                || self.closure(&seeds),
            );
            (Some(slots), fact_ids)
        } else {
            (None, HashSet::new())
        };
        touched_fact_ids.extend(removed_fact_ids);
        let affected = only_slots
            .as_ref()
            .map(|slots| slots.len())
            .unwrap_or(total) as u64;
        let full = only_slots.as_ref().is_none_or(|slots| slots.len() == total);
        let (fact_digest, digest_nodes, spill_bytes) = crate::compose_diagnostic::diag_time(
            crate::compose_diagnostic::RustDiagBucket::FactDigestMaintenance,
            || {
                if shape_stable && self.digest.entries.len() == total {
                    let (digest, hashed) = self.digest.apply(digest_removals, digest_additions);
                    (digest, hashed, 0)
                } else {
                    let mut entries = Vec::new();
                    for id in &self.order {
                        let Some((start, _)) = self.ranges.get(id).copied() else {
                            continue;
                        };
                        let Some(partition) = self.held.get(id) else {
                            continue;
                        };
                        for (offset, held) in partition.facts.iter().enumerate() {
                            entries.push((held.key.clone(), start + offset as u32));
                        }
                    }
                    let (digest, hashed) = self.digest.rebuild(entries);
                    (digest, hashed, 0)
                }
            },
        );
        let previous = if full { None } else { self.built.take() };
        let identity_for_build = identity.clone();
        let edge_started = Instant::now();
        let built = super::build_graph(
            &mut self.store,
            request,
            Selective {
                only_slots: if full { None } else { only_slots.as_ref() },
                previous,
                touched_fact_ids: if full { None } else { Some(&touched_fact_ids) },
                identity: Some(identity_for_build),
                fact_counts: Some(&self.fact_counts),
            },
        )?;
        let edge_ms = edge_started.elapsed().as_millis() as u64;
        let digest_ms = 0;
        let visited = if full {
            total as u64
        } else {
            only_slots
                .as_ref()
                .map(|slots| slots.len())
                .unwrap_or(total) as u64
        };
        if !full {
            if let Some(slots) = &only_slots {
                for slot in slots {
                    resident_bytes +=
                        self.key_bytes.get(*slot as usize).copied().unwrap_or(0) as u64;
                }
            }
        }
        let strings_dirty =
            self.segments.is_none() || self.store.intern.strings.len() != self.string_count;
        let nodes_dirty = self.segments.is_none() || !identity_unchanged;
        let edges_dirty = self.segments.is_none()
            || built.edges_rebuilt > 0
            || built.edges_invalidated > 0
            || !identity_unchanged;
        let dirty_segments = crate::compose_diagnostic::diag_time(
            crate::compose_diagnostic::RustDiagBucket::ResidentCommitBookkeeping,
            || {
                [
                    strings_dirty,
                    nodes_dirty,
                    edges_dirty,
                    edges_dirty,
                    nodes_dirty,
                    edges_dirty,
                ]
            },
        );
        let mut remembered = self.segments.clone().unwrap_or([
            RememberedSegment::empty(),
            RememberedSegment::empty(),
            RememberedSegment::empty(),
            RememberedSegment::empty(),
            RememberedSegment::empty(),
            RememberedSegment::empty(),
        ]);
        let output = complete_output(
            &self.store,
            request,
            fact_digest,
            spill_bytes,
            &built,
            ingest_ms,
            digest_ms,
            edge_ms,
            affected,
            parsed_facts,
            dirty_segments,
            self.segments.as_ref(),
            &mut remembered,
            Some(self.stale_facts),
        )?;
        crate::compose_diagnostic::diag_time(
            crate::compose_diagnostic::RustDiagBucket::StateFinalize,
            || -> Result<(), ComposeFailure> {
                self.string_count = self.store.intern.strings.len();
                self.segments = Some(remembered);
                self.counters = WorkCounters {
                    parsed_facts,
                    visited_facts: visited,
                    affected_facts: affected,
                    identity_groups,
                    edges_invalidated: built.edges_invalidated,
                    edges_rebuilt: built.edges_rebuilt,
                    proofs_rebuilt: built.proofs_rebuilt,
                    digest_nodes,
                    segments_regenerated: dirty_segments.iter().filter(|dirty| **dirty).count()
                        as u64,
                    resident_bytes,
                };
                let _ = std::fs::write(
                    format!("{}.work", request.packed_path),
                    format!(
                        "{{\"parsedFacts\":{},\"visitedFacts\":{},\"affectedFacts\":{},\"identityGroups\":{},\"edgesInvalidated\":{},\"edgesRebuilt\":{},\"proofsRebuilt\":{},\"digestNodes\":{},\"segmentsRegenerated\":{},\"residentBytes\":{}}}",
                        self.counters.parsed_facts,
                        self.counters.visited_facts,
                        self.counters.affected_facts,
                        self.counters.identity_groups,
                        self.counters.edges_invalidated,
                        self.counters.edges_rebuilt,
                        self.counters.proofs_rebuilt,
                        self.counters.digest_nodes,
                        self.counters.segments_regenerated,
                        self.counters.resident_bytes
                    ),
                );
                self.built = Some(built);
                self.identity = Some(identity);
                Ok(())
            },
        )?;
        Ok(output)
    }

    fn shape_stable(&self) -> bool {
        if self.ranges.len() != self.order.len() {
            return false;
        }
        let mut cursor = 0u32;
        for id in &self.order {
            let Some((start, len)) = self.ranges.get(id).copied() else {
                return false;
            };
            let Some(partition) = self.held.get(id) else {
                return false;
            };
            if start != cursor || len as usize != partition.facts.len() {
                return false;
            }
            cursor = cursor.saturating_add(len);
        }
        cursor as usize == self.store.slots.len() && !self.store.slots.is_empty()
    }

    fn rebuild_slots(&mut self) {
        self.mentions.clear();
        self.groups.clear();
        self.alias_owners.clear();
        self.fact_counts.clear();
        self.stale_facts = 0;
        self.ranges.clear();
        self.key_bytes.clear();
        let total_facts = self
            .order
            .iter()
            .filter_map(|id| self.held.get(id).map(|partition| partition.facts.len()))
            .sum::<usize>();
        let mut slots = Vec::with_capacity(total_facts);
        self.key_bytes.reserve(total_facts);
        let order = self.order.clone();
        for id in order {
            let Some(partition) = self.held.get(&id) else {
                continue;
            };
            let start = slots.len() as u32;
            let facts: Vec<(Fact, usize)> = partition
                .facts
                .iter()
                .map(|held| (held.fact.clone(), held.key.len()))
                .collect();
            for (fact, key_len) in facts {
                let index = slots.len() as u32;
                self.attach(index, &fact);
                self.key_bytes.push(key_len);
                slots.push(Some(fact));
            }
            self.ranges
                .insert(id, (start, (slots.len() as u32).saturating_sub(start)));
        }
        self.store.slots = slots;
    }

    fn overwrite(&mut self, index: u32, old: &Fact, new: &Fact) {
        if old.subject != new.subject || old.object != new.object {
            self.detach(index, old);
            self.attach(index, new);
            return;
        }
        if old.fact_id != new.fact_id {
            if let Some(count) = self.fact_counts.get_mut(&old.fact_id) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    self.fact_counts.remove(&old.fact_id);
                }
            }
            *self.fact_counts.entry(new.fact_id).or_insert(0) += 1;
        }
        let old_stale = self.store.intern.get(old.freshness) == "stale";
        let new_stale = self.store.intern.get(new.freshness) == "stale";
        if old_stale && !new_stale {
            self.stale_facts = self.stale_facts.saturating_sub(1);
        } else if new_stale && !old_stale {
            self.stale_facts = self.stale_facts.saturating_add(1);
        }
    }

    fn attach(&mut self, index: u32, fact: &Fact) {
        note_mention(&mut self.mentions, &fact.subject, index);
        self.groups
            .entry(fact.subject.id)
            .or_default()
            .push(Arc::clone(&fact.subject));
        note_alias_owners(&mut self.alias_owners, &fact.subject);
        if let Some(object) = &fact.object {
            note_mention(&mut self.mentions, object, index);
            self.groups
                .entry(object.id)
                .or_default()
                .push(Arc::clone(object));
            note_alias_owners(&mut self.alias_owners, object);
        }
        *self.fact_counts.entry(fact.fact_id).or_insert(0) += 1;
        if self.store.intern.get(fact.freshness) == "stale" {
            self.stale_facts = self.stale_facts.saturating_add(1);
        }
    }

    fn detach(&mut self, index: u32, fact: &Fact) {
        unnote_mention(&mut self.mentions, &fact.subject, index);
        remove_variant(&mut self.groups, fact.subject.id, &fact.subject);
        unnote_alias_owners(&mut self.alias_owners, &fact.subject);
        if let Some(object) = &fact.object {
            unnote_mention(&mut self.mentions, object, index);
            remove_variant(&mut self.groups, object.id, object);
            unnote_alias_owners(&mut self.alias_owners, object);
        }
        if let Some(count) = self.fact_counts.get_mut(&fact.fact_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.fact_counts.remove(&fact.fact_id);
            }
        }
        if self.store.intern.get(fact.freshness) == "stale" {
            self.stale_facts = self.stale_facts.saturating_sub(1);
        }
    }

    fn parse_fact(&mut self, input: &ResidentFact<'_>) -> Result<Vec<HeldFact>, ComposeFailure> {
        if let Some(bytes) = input.compact {
            let mut decoded = super::decode_compact_batch(bytes, &mut self.store.intern)?;
            if let Some(until) = input.valid_until {
                let interned = self.store.intern.intern(until)?;
                for (_, fact) in &mut decoded {
                    fact.valid_until = interned;
                }
            }
            return Ok(decoded
                .into_iter()
                .map(|(key, fact)| HeldFact { fact, key })
                .collect());
        }
        let Some(json) = input.canonical else {
            return Err(ComposeFailure::Parse);
        };
        let mut fact = super::parse_canonical_fact(json, &mut self.store.intern)?;
        if let Some(until) = input.valid_until {
            fact.valid_until = self.store.intern.intern(until)?;
        }
        Ok(vec![HeldFact {
            fact,
            key: json.to_owned(),
        }])
    }

    fn closure(&self, seeds: &HashSet<u32>) -> (HashSet<u32>, HashSet<u32>) {
        let mut seen_entities = HashSet::new();
        let mut queue: Vec<u32> = seeds.iter().copied().collect();
        let mut slots = HashSet::new();
        let mut fact_ids = HashSet::new();
        while let Some(entity) = queue.pop() {
            if !seen_entities.insert(entity) {
                continue;
            }
            let Some(indexes) = self.mentions.get(&entity).cloned() else {
                continue;
            };
            for index in indexes {
                if !slots.insert(index) {
                    continue;
                }
                let Some(fact) = self.store.slots[index as usize].as_ref() else {
                    continue;
                };
                fact_ids.insert(fact.fact_id);
                enqueue_entities(&mut queue, &fact.subject);
                if let Some(object) = &fact.object {
                    enqueue_entities(&mut queue, object);
                }
            }
        }
        (slots, fact_ids)
    }
}

fn remember_entities(seeds: &mut HashSet<u32>, fact: &Fact) {
    enqueue_entities_set(seeds, &fact.subject);
    if let Some(object) = &fact.object {
        enqueue_entities_set(seeds, object);
    }
}

fn enqueue_entities(queue: &mut Vec<u32>, entity: &Entity) {
    queue.push(entity.id);
    for (alias, _) in &entity.aliases {
        queue.push(*alias);
    }
}

fn enqueue_entities_set(seeds: &mut HashSet<u32>, entity: &Entity) {
    seeds.insert(entity.id);
    for (alias, _) in &entity.aliases {
        seeds.insert(*alias);
    }
}

fn note_mention(mentioned: &mut HashMap<u32, Vec<u32>>, entity: &Entity, index: u32) {
    mentioned.entry(entity.id).or_default().push(index);
    for (alias, _) in &entity.aliases {
        mentioned.entry(*alias).or_default().push(index);
    }
}

fn unnote_mention(mentioned: &mut HashMap<u32, Vec<u32>>, entity: &Entity, index: u32) {
    remove_index(mentioned, entity.id, index);
    for (alias, _) in &entity.aliases {
        remove_index(mentioned, *alias, index);
    }
}

fn remove_index(mentioned: &mut HashMap<u32, Vec<u32>>, id: u32, index: u32) {
    let Some(indexes) = mentioned.get_mut(&id) else {
        return;
    };
    if let Some(position) = indexes.iter().position(|item| *item == index) {
        indexes.swap_remove(position);
    }
    if indexes.is_empty() {
        mentioned.remove(&id);
    }
}

fn note_alias_owners(owners: &mut HashMap<u32, Vec<u32>>, entity: &Entity) {
    for (alias, _) in &entity.aliases {
        owners.entry(*alias).or_default().push(entity.id);
    }
}

fn unnote_alias_owners(owners: &mut HashMap<u32, Vec<u32>>, entity: &Entity) {
    for (alias, _) in &entity.aliases {
        remove_index(owners, *alias, entity.id);
    }
}

fn remove_variant(groups: &mut HashMap<u32, Vec<Arc<Entity>>>, id: u32, entity: &Entity) {
    let Some(variants) = groups.get_mut(&id) else {
        return;
    };
    if let Some(position) = variants.iter().position(|item| item.as_ref() == entity) {
        variants.swap_remove(position);
    }
    if variants.is_empty() {
        groups.remove(&id);
    }
}

fn changed_entities(previous: &Identity, next: &Identity) -> HashSet<u32> {
    let mut changed = HashSet::new();
    let mut ids = HashSet::new();
    ids.extend(previous.resolved.keys().copied());
    ids.extend(next.resolved.keys().copied());
    ids.extend(previous.invalid.iter().copied());
    ids.extend(next.invalid.iter().copied());
    for id in ids {
        let previous_root = previous.resolved.get(&id).copied();
        let next_root = next.resolved.get(&id).copied();
        if previous_root != next_root
            || previous.invalid.contains(&id) != next.invalid.contains(&id)
        {
            changed.insert(id);
            if let Some(root) = previous_root {
                changed.insert(root);
            }
            if let Some(root) = next_root {
                changed.insert(root);
            }
        }
    }
    let previous_by_id = node_fields(previous);
    let next_by_id = node_fields(next);
    let mut node_ids = HashSet::new();
    node_ids.extend(previous_by_id.keys().copied());
    node_ids.extend(next_by_id.keys().copied());
    for id in node_ids {
        if previous_by_id.get(&id) != next_by_id.get(&id) {
            changed.insert(id);
        }
    }
    changed
}

fn node_fields(identity: &Identity) -> HashMap<u32, (u32, u32, u32, Vec<(u32, u32)>)> {
    identity
        .nodes
        .iter()
        .map(|node| {
            (
                node.id,
                (node.scheme, node.kind, node.scope, node.aliases.clone()),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::SpillSorter;
    use super::DigestLog;

    #[test]
    fn incremental_digest_matches_the_spill_sorter() {
        let keys = [("m".to_owned(), 1u32), ("a".to_owned(), 0u32)];
        let mut sorter = SpillSorter::new();
        for (key, index) in &keys {
            sorter.push(*index, key.clone()).unwrap();
        }
        let (expected, _) = sorter.digest().unwrap();
        let mut log = DigestLog::new();
        let (actual, _) = log.rebuild(keys.to_vec());
        assert_eq!(actual, expected);
    }

    #[test]
    fn digest_suffix_does_not_rehash_the_prefix() {
        let mut log = DigestLog::new();
        let (first, hashed) = log.rebuild(vec![("a".to_owned(), 0), ("z".to_owned(), 1)]);
        assert_eq!(hashed, 2);
        let (second, hashed) = log.apply(vec![("z".to_owned(), 1)], vec![("y".to_owned(), 1)]);
        assert_eq!(hashed, 1);
        assert_ne!(first, second);
        let (third, hashed) = log.rebuild(vec![("a".to_owned(), 0), ("y".to_owned(), 1)]);
        assert_eq!(hashed, 2);
        assert_eq!(second, third);
    }
}
