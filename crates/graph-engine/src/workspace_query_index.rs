//! Build consumer query indexes once in Rust; object references stay at the host.
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::Mutex;

const MAX_ROWS: usize = crate::MAX_NODES as usize;
const MAX_ENTRIES: usize = crate::MAX_EDGES;
const MAX_SCOPE_WORK: usize = 1_000_000;
const MAX_CACHE_BYTES: usize = 128 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 8;

/// Sorted keys and contiguous rows avoid one tree/hash allocation per alias
/// or vertex. Row order within a key remains the admitted presentation order.
struct CompactRows<T> {
    keys: Vec<u64>,
    offsets: Vec<usize>,
    rows: Vec<T>,
}

impl<T> CompactRows<T> {
    fn new(input: BTreeMap<u64, Vec<T>>) -> Self {
        let count: usize = input.values().map(Vec::len).sum();
        let mut result = Self {
            keys: Vec::with_capacity(input.len()),
            offsets: Vec::with_capacity(input.len() + 1),
            rows: Vec::with_capacity(count),
        };
        for (key, values) in input {
            result.keys.push(key);
            result.offsets.push(result.rows.len());
            result.rows.extend(values);
        }
        result.offsets.push(result.rows.len());
        result
    }
    fn get(&self, key: &u64) -> Option<&[T]> {
        let row = self.keys.binary_search(key).ok()?;
        Some(&self.rows[self.offsets[row]..self.offsets[row + 1]])
    }
    fn bytes(&self) -> usize {
        self.keys.capacity() * std::mem::size_of::<u64>()
            + self.offsets.capacity() * std::mem::size_of::<usize>()
            + self.rows.capacity() * std::mem::size_of::<T>()
    }
}

struct SelectionIndex {
    owner: String,
    bytes: usize,
    ids: Vec<u64>,
    kinds: Vec<u64>,
    projects: Vec<Option<u64>>,
    entity_by_id: HashMap<u64, usize>,
    relation_by_id: HashMap<u64, usize>,
    aliases: CompactRows<usize>,
    adjacency: CompactRows<(usize, bool)>,
    incident: CompactRows<usize>,
    scopes: BTreeMap<u64, BTreeSet<u64>>,
    endpoints: Vec<(u64, u64)>,
    order: Vec<u64>,
    entity_order: Vec<u64>,
    entity_proofs: Vec<Vec<u64>>,
    relation_proofs: Vec<Vec<u64>>,
    proof_by_id: HashMap<u64, usize>,
}

static SELECTIONS: Mutex<VecDeque<SelectionIndex>> = Mutex::new(VecDeque::new());

fn selection_lock() -> std::sync::MutexGuard<'static, VecDeque<SelectionIndex>> {
    SELECTIONS.lock().unwrap_or_else(|error| error.into_inner())
}

impl SelectionIndex {
    fn in_scope(&self, position: usize, project: Option<u64>) -> bool {
        let Some(project) = project else { return true };
        match self.projects[position] {
            Some(owner) => owner == project,
            None => self
                .scopes
                .get(&project)
                .is_some_and(|ids| ids.contains(&self.ids[position])),
        }
    }

    fn relation_in_scope(&self, position: usize, project: Option<u64>) -> bool {
        if project.is_none() {
            return true;
        }
        let (from, to) = self.endpoints[position];
        self.entity_by_id
            .get(&from)
            .is_some_and(|&row| self.in_scope(row, project))
            && self
                .entity_by_id
                .get(&to)
                .is_some_and(|&row| self.in_scope(row, project))
    }

    fn resolve(&self, exact: Option<u64>, alias: Option<u64>, project: Option<u64>) -> Value {
        if let Some(position) = exact.and_then(|id| self.relation_by_id.get(&id)).copied() {
            if self.relation_in_scope(position, project) {
                return json!({"found":true,"targetType":"relation","position":position});
            }
        }
        let matches: Vec<usize> = alias
            .and_then(|id| self.aliases.get(&id))
            .into_iter()
            .flatten()
            .copied()
            .filter(|&row| self.in_scope(row, project))
            .collect();
        if matches.len() == 1 {
            return json!({"found":true,"targetType":"entity","position":matches[0]});
        }
        json!({"found":false,"positions":matches})
    }

    fn path(&self, request: &Value, project: Option<u64>) -> Result<Value, ()> {
        let resolve = |name: &str| -> Result<Option<usize>, ()> {
            let target = request
                .get(name)
                .and_then(Value::as_array)
                .filter(|v| v.len() == 2)
                .ok_or(())?;
            let value = self.resolve(
                optional_handle(&target[0])?,
                optional_handle(&target[1])?,
                project,
            );
            Ok((value["targetType"] == "entity")
                .then(|| value["position"].as_u64().unwrap() as usize))
        };
        let source = resolve("from")?;
        let target = resolve("to")?;
        let mut hops = Vec::new();
        let mut found = false;
        if let (Some(source), Some(target)) = (source, target) {
            let source = self.ids[source];
            let target = self.ids[target];
            let mut visited = HashSet::from([source]);
            let mut previous = HashMap::new();
            let mut queue = VecDeque::from([source]);
            while let Some(current) = queue.pop_front() {
                if visited.contains(&target) {
                    break;
                }
                for &(position, reverse) in self.adjacency.get(&current).into_iter().flatten() {
                    let (from, to) = self.endpoints[position];
                    let next = if reverse { from } else { to };
                    if visited.contains(&next)
                        || !self
                            .entity_by_id
                            .get(&next)
                            .is_some_and(|&row| self.in_scope(row, project))
                    {
                        continue;
                    }
                    visited.insert(next);
                    previous.insert(next, (current, position, reverse));
                    queue.push_back(next);
                }
            }
            found = visited.contains(&target);
            if found {
                let mut current = target;
                while current != source {
                    let &(prior, position, reverse) = previous.get(&current).ok_or(())?;
                    hops.push((position, reverse));
                    current = prior;
                }
                hops.reverse();
            }
        }
        Ok(json!({"found":found,"source":source,"target":target,"hops":hops}))
    }
}

fn optional_handle(value: &Value) -> Result<Option<u64>, ()> {
    if value.is_null() {
        Ok(None)
    } else {
        value.as_u64().map(Some).ok_or(())
    }
}

pub fn select(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = request.get("ownerKey").and_then(Value::as_str).ok_or(())?;
    let mut entries = selection_lock();
    let Some(position) = entries.iter().position(|entry| entry.owner == owner) else {
        return serde_json::to_vec(&json!({"ready":false})).map_err(|_| ());
    };
    // Touch on every consumer, not only on index creation.
    let index = entries.remove(position).ok_or(())?;
    entries.push_back(index);
    let index = entries.back().ok_or(())?;
    let project = optional_handle(request.get("project").ok_or(())?)?;
    let query = request.get("query").and_then(Value::as_str).ok_or(())?;
    let mut result = match query {
        "entities" => {
            let kind = optional_handle(request.get("kind").ok_or(())?)?;
            let positions: Vec<usize> = (0..index.ids.len())
                .filter(|&row| {
                    index.in_scope(row, project) && kind.is_none_or(|kind| index.kinds[row] == kind)
                })
                .collect();
            json!({"positions":positions})
        }
        "resolve" => index.resolve(
            optional_handle(request.get("exact").ok_or(())?)?,
            optional_handle(request.get("alias").ok_or(())?)?,
            project,
        ),
        "path" => index.path(request, project)?,
        "incident" => {
            let owner = optional_handle(request.get("id").ok_or(())?)?;
            let mut relations = Vec::new();
            let mut neighbors = Vec::new();
            if let Some(owner) = owner.filter(|id| {
                index
                    .entity_by_id
                    .get(id)
                    .is_some_and(|&row| index.in_scope(row, project))
            }) {
                for &(relation, reverse) in
                    index.adjacency.get(&owner).into_iter().flatten().take(96)
                {
                    let (from, to) = index.endpoints[relation];
                    let neighbor = if reverse { from } else { to };
                    if let Some(&row) = index.entity_by_id.get(&neighbor) {
                        if index.in_scope(row, project) {
                            relations.push(relation);
                            neighbors.push(row);
                        }
                    }
                }
            }
            json!({"relations":relations,"neighbors":neighbors})
        }

        "scope" => {
            let id = optional_handle(request.get("id").ok_or(())?)?;
            let entity_project = optional_handle(request.get("entityProject").ok_or(())?)?;
            let matches = project.is_none()
                || match entity_project {
                    Some(owner) => Some(owner) == project,
                    None => project
                        .and_then(|scope| index.scopes.get(&scope))
                        .is_some_and(|ids| id.is_some_and(|id| ids.contains(&id))),
                };
            json!({"matches":matches})
        }
        "relations" => {
            let selected = request
                .get("selected")
                .and_then(Value::as_array)
                .filter(|rows| rows.len() <= 100)
                .ok_or(())?;
            let per_owner = request
                .get("perOwner")
                .and_then(Value::as_u64)
                .filter(|&n| n <= 20)
                .ok_or(())?;
            let mut selected_ids = HashSet::new();
            for position in selected {
                let position = position
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|&n| n < index.ids.len())
                    .ok_or(())?;
                selected_ids.insert(index.ids[position]);
            }
            let mut positions = BTreeSet::new();
            if per_owner > 0 {
                for owner in &selected_ids {
                    let mut count = 0;
                    // Search follows original relation order, independent of
                    // locale-sensitive shortest-path tie breaking.
                    for &row in index.incident.get(owner).into_iter().flatten() {
                        let (from, to) = index.endpoints[row];
                        if !(from == *owner || (to == *owner && !selected_ids.contains(&from)))
                            || !index.relation_in_scope(row, project)
                        {
                            continue;
                        }
                        positions.insert(row);
                        count += 1;
                        if count >= per_owner {
                            break;
                        }
                    }
                }
            }
            let candidates: Vec<usize> = positions.into_iter().collect();
            let agent = match request.get("agent") {
                None => false,
                Some(value) => value.as_bool().ok_or(())?,
            };
            let sources = &candidates[..if agent {
                candidates.len().min(12)
            } else {
                candidates.len()
            }];
            let selected_rows: Vec<usize> = selected
                .iter()
                .map(|row| row.as_u64().unwrap() as usize)
                .collect();
            let mut related = Vec::new();
            let mut related_seen = HashSet::new();
            for &row in sources {
                let (from, to) = index.endpoints[row];
                for id in [from, to] {
                    if !selected_ids.contains(&id) && related_seen.insert(id) {
                        if let Some(&row) = index.entity_by_id.get(&id) {
                            related.push(row);
                        }
                    }
                }
            }
            related.sort_by_key(|&row| index.entity_order[row]);
            let related_count = related.len();
            if agent {
                related.truncate(12);
            }
            let proof_lists: Vec<&[u64]> = selected_rows
                .iter()
                .map(|&row| index.entity_proofs[row].as_slice())
                .chain(
                    sources
                        .iter()
                        .map(|&row| index.relation_proofs[row].as_slice()),
                )
                .collect();
            let mut all_proofs = Vec::new();
            let mut proof_seen = HashSet::new();
            for proofs in &proof_lists {
                for &id in *proofs {
                    if proof_seen.insert(id) {
                        all_proofs.push(id);
                    }
                }
            }
            let mut included = Vec::new();
            let mut included_set = HashSet::new();
            if agent {
                let file_kind = request.get("fileKind").and_then(Value::as_u64);
                let (mut priority, remaining): (Vec<_>, Vec<_>) =
                    (0..proof_lists.len()).partition(|&position| {
                        selected_rows
                            .get(position)
                            .is_some_and(|&row| Some(index.kinds[row]) == file_kind)
                    });
                priority.extend(remaining);
                'rounds: for offset in 0..4 {
                    for &position in &priority {
                        let proofs = proof_lists[position];
                        if let Some(&id) = proofs.get(offset) {
                            if included_set.insert(id) {
                                included.push(id);
                            }
                            if included.len() >= 8 {
                                break 'rounds;
                            }
                        }
                    }
                }
            } else {
                included = all_proofs.clone();
                included_set = proof_seen;
            }
            let mut proof_rows: Vec<(usize, u64)> = included
                .iter()
                .filter_map(|&id| index.proof_by_id.get(&id).map(|&row| (row, id)))
                .collect();
            proof_rows.sort_by_key(|&(_, id)| index.order[id as usize]);
            let proof_positions: Vec<usize> = proof_rows.into_iter().map(|(row, _)| row).collect();
            let mut omitted_references = 0usize;
            let proof_selections: Vec<Vec<usize>> = if agent {
                proof_lists
                    .iter()
                    .map(|proofs| {
                        let selected: Vec<usize> = proofs
                            .iter()
                            .enumerate()
                            .filter_map(|(position, id)| {
                                included_set.contains(id).then_some(position)
                            })
                            .take(4)
                            .collect();
                        omitted_references += proofs.len() - selected.len();
                        selected
                    })
                    .collect()
            } else {
                Vec::new()
            };
            let mut omitted_aliases = 0usize;
            let mut omitted_attributes = 0usize;
            let mut entity_plans = Vec::new();
            if agent {
                let inputs = request
                    .get("projectionInputs")
                    .and_then(Value::as_array)
                    .filter(|rows| rows.len() == selected_rows.len())
                    .ok_or(())?;
                let mut attribute_work = 0usize;
                for input in inputs {
                    let alias_count = input
                        .get("aliasCount")
                        .and_then(Value::as_u64)
                        .and_then(|n| usize::try_from(n).ok())
                        .ok_or(())?;
                    omitted_aliases = omitted_aliases
                        .checked_add(alias_count.saturating_sub(8))
                        .ok_or(())?;
                    let attributes = input
                        .get("attributes")
                        .and_then(Value::as_array)
                        .ok_or(())?;
                    attribute_work = attribute_work
                        .checked_add(attributes.len())
                        .filter(|&n| n <= MAX_ENTRIES)
                        .ok_or(())?;
                    let mut patches = Vec::new();
                    for attribute in attributes {
                        let pair = attribute
                            .as_array()
                            .filter(|row| row.len() == 2 && row[0].is_string())
                            .ok_or(())?;
                        if let Some(values) = pair[1].as_array() {
                            if values.len() > 8 {
                                omitted_attributes =
                                    omitted_attributes.checked_add(values.len() - 8).ok_or(())?;
                                patches.push(json!({"key":pair[0],"limit":8}));
                            }
                        } else if let Some(value) = pair[1].as_str() {
                            if value.encode_utf16().take(257).count() > 256 {
                                omitted_attributes = omitted_attributes.checked_add(1).ok_or(())?;
                                patches.push(json!({"key":pair[0],"limit":256}));
                            }
                        }
                    }
                    entity_plans
                        .push(json!({"aliasCount":alias_count.min(8),"attributes":patches}));
                }
            }
            json!({"positions":sources,"candidateCount":candidates.len(),
                "relatedPositions":related,"relatedCount":related_count,"proofPositions":proof_positions,
                "entityProofPositions":proof_selections.get(..selected_rows.len()).unwrap_or(&[]),
                "relationProofPositions":proof_selections.get(selected_rows.len()..).unwrap_or(&[]),
                "entityPlans":entity_plans,
                "omitted":{"relations":candidates.len()-sources.len(),"relatedEntities":related_count-related.len(),
                    "proofs":all_proofs.len()-included.len(),"proofReferences":omitted_references,
                    "aliases":omitted_aliases,"attributeValues":omitted_attributes}})
        }
        _ => return Err(()),
    };
    result
        .as_object_mut()
        .ok_or(())?
        .insert("ready".to_owned(), json!(true));
    serde_json::to_vec(&result).map_err(|_| ())
}

pub fn release(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = request.get("ownerKey").and_then(Value::as_str).ok_or(())?;
    selection_lock().retain(|entry| entry.owner != owner);
    Ok(b"{\"released\":true}".to_vec())
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InputEntity {
    id: u64,
    aliases: Vec<u64>,
    #[serde(default)]
    scopes: Vec<u64>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryInput {
    #[serde(default)]
    owner_key: Option<String>,
    string_count: u64,
    entities: Vec<InputEntity>,
    relations: Vec<(u64, u64)>,
    #[serde(default)]
    entity_projects: Vec<Option<u64>>,
    #[serde(default)]
    entity_kinds: Vec<u64>,
    #[serde(default)]
    relation_ids: Vec<u64>,
    #[serde(default)]
    order: Vec<u64>,
    #[serde(default)]
    entity_order: Option<Vec<u64>>,
    #[serde(default)]
    entity_proofs: Option<Vec<Vec<u64>>>,
    #[serde(default)]
    relation_proofs: Option<Vec<Vec<u64>>>,
    #[serde(default)]
    proof_ids: Vec<u64>,
}

impl QueryInput {
    fn retained_bytes(&self) -> usize {
        let words = self.entity_projects.capacity()
            + self.entity_kinds.capacity()
            + self.relation_ids.capacity()
            + self.order.capacity()
            + self.proof_ids.capacity()
            + self.entity_order.as_ref().map_or(0, Vec::capacity);
        let entity_bytes: usize = self
            .entities
            .iter()
            .map(|e| (e.aliases.capacity() + e.scopes.capacity()) * 8)
            .sum();
        let proof_bytes: usize = [&self.entity_proofs, &self.relation_proofs]
            .iter()
            .filter_map(|v| v.as_ref())
            .map(|v| {
                v.capacity() * std::mem::size_of::<Vec<u64>>()
                    + v.iter().map(|row| row.capacity() * 8).sum::<usize>()
            })
            .sum();
        // Option<u64> has a discriminant; all other columns are plain words.
        words * 8
            + self.entity_projects.capacity() * 8
            + entity_bytes
            + proof_bytes
            + self.entities.capacity() * std::mem::size_of::<InputEntity>()
            + self.relations.capacity() * 16
            + 4096
    }
}

pub fn execute(request: &Value) -> Result<Vec<u8>, ()> {
    build_index(QueryInput::deserialize(request).map_err(|_| ())?)
}

fn build_index(mut input: QueryInput) -> Result<Vec<u8>, ()> {
    let string_count = input.string_count;
    if string_count > MAX_ENTRIES as u64
        || input.entities.len() > MAX_ROWS
        || input.relations.len() > crate::MAX_EDGES
        || input.retained_bytes() > MAX_CACHE_BYTES
    {
        return Err(());
    }
    // Bound temporary tree construction as well as the final compact cache.
    // Existing resident/search caches can coexist with this construction.
    let alias_entries: usize = input
        .entities
        .iter()
        .map(|entity| entity.aliases.len())
        .sum();
    let construction_bytes = input
        .retained_bytes()
        .checked_add(alias_entries.checked_mul(128).ok_or(())?)
        .ok_or(())?
        .checked_add(input.relations.len().checked_mul(192).ok_or(())?)
        .ok_or(())?
        .checked_add(input.entities.len().checked_mul(64).ok_or(())?)
        .ok_or(())?;
    if construction_bytes > 256 * 1024 * 1024 {
        return Err(());
    }
    let handle = |n: u64| if n < string_count { Ok(n) } else { Err(()) };
    let mut aliases: BTreeMap<u64, Vec<usize>> = BTreeMap::new();
    let mut adjacency: BTreeMap<u64, Vec<(usize, bool)>> = BTreeMap::new();
    let mut seeds: BTreeMap<u64, BTreeSet<u64>> = BTreeMap::new();
    let mut scopes: BTreeMap<u64, BTreeSet<u64>> = BTreeMap::new();
    let mut alias_count = 0usize;
    let mut membership_count = 0usize;
    let mut scope_work = 0usize;
    for (position, entity) in input.entities.iter_mut().enumerate() {
        let id = handle(entity.id)?;
        alias_count = alias_count
            .checked_add(entity.aliases.len())
            .filter(|&n| n <= MAX_ENTRIES)
            .ok_or(())?;
        entity.aliases.sort_unstable();
        entity.aliases.dedup();
        for alias in entity.aliases.drain(..) {
            aliases.entry(handle(alias)?).or_default().push(position);
        }
        if entity.scopes.len() > 2 {
            return Err(());
        }
        for key in entity.scopes.drain(..) {
            let key = handle(key)?;
            seeds.entry(id).or_default().insert(key);
            if scopes.entry(key).or_default().insert(id) {
                membership_count += 1;
            }
        }
    }
    for (position, &(from, to)) in input.relations.iter().enumerate() {
        let (from, to) = (handle(from)?, handle(to)?);
        adjacency.entry(from).or_default().push((position, false));
        adjacency.entry(to).or_default().push((position, true));
        for (seed, neighbor) in [(from, to), (to, from)] {
            if let Some(keys) = seeds.get(&seed) {
                for key in keys {
                    scope_work += 1;
                    if scope_work > MAX_SCOPE_WORK {
                        return Err(());
                    }
                    if scopes.entry(*key).or_default().insert(neighbor) {
                        membership_count += 1;
                        if membership_count > MAX_SCOPE_WORK {
                            return Err(());
                        }
                    }
                }
            }
        }
    }
    drop(seeds);
    let Some(owner) = input.owner_key else {
        return serde_json::to_vec(&json!({
            "aliases":aliases.into_iter().collect::<Vec<_>>(),
            "adjacency":adjacency.into_iter().collect::<Vec<_>>(),
            "scopes":scopes.into_iter().collect::<Vec<_>>()
        }))
        .map_err(|_| ());
    };
    if owner.is_empty()
        || owner.len() > 128
        || input.entity_projects.len() != input.entities.len()
        || input.entity_kinds.len() != input.entities.len()
        || input.relation_ids.len() != input.relations.len()
        || input.order.len() as u64 != string_count
    {
        return Err(());
    }
    for &id in input
        .entity_kinds
        .iter()
        .chain(&input.relation_ids)
        .chain(&input.order)
        .chain(&input.proof_ids)
    {
        handle(id)?;
    }
    for &project in &input.entity_projects {
        if let Some(id) = project {
            handle(id)?;
        }
    }
    let ids: Vec<u64> = input.entities.iter().map(|entity| entity.id).collect();
    let entity_count = ids.len();
    drop(input.entities);
    let entity_order = input
        .entity_order
        .unwrap_or_else(|| (0..entity_count as u64).collect());
    if entity_order.len() != entity_count || entity_order.iter().any(|&n| n >= entity_count as u64)
    {
        return Err(());
    }
    let entity_proofs = input
        .entity_proofs
        .unwrap_or_else(|| vec![Vec::new(); entity_count]);
    let relation_proofs = input
        .relation_proofs
        .unwrap_or_else(|| vec![Vec::new(); input.relations.len()]);
    if entity_proofs.len() != entity_count || relation_proofs.len() != input.relations.len() {
        return Err(());
    }
    let mut proof_reference_count = 0usize;
    for row in entity_proofs.iter().chain(&relation_proofs) {
        proof_reference_count = proof_reference_count
            .checked_add(row.len())
            .filter(|&n| n <= MAX_ENTRIES)
            .ok_or(())?;
        for &id in row {
            handle(id)?;
        }
    }
    if input.proof_ids.len() > MAX_ENTRIES {
        return Err(());
    }
    let proof_by_id: HashMap<u64, usize> = input
        .proof_ids
        .into_iter()
        .enumerate()
        .map(|(row, id)| (id, row))
        .collect();
    for rows in adjacency.values_mut() {
        rows.sort_by_key(|&(row, reverse)| {
            let (from, to) = input.relations[row];
            (
                input.order[if reverse { from } else { to } as usize],
                input.order[input.relation_ids[row] as usize],
            )
        });
    }
    let mut incident: BTreeMap<u64, Vec<usize>> = BTreeMap::new();
    for (row, &(from, to)) in input.relations.iter().enumerate() {
        incident.entry(from).or_default().push(row);
        if from != to {
            incident.entry(to).or_default().push(row);
        }
    }
    let entity_by_id: HashMap<u64, usize> = ids
        .iter()
        .copied()
        .enumerate()
        .map(|(row, id)| (id, row))
        .collect();
    let relation_by_id: HashMap<u64, usize> = input
        .relation_ids
        .iter()
        .copied()
        .enumerate()
        .map(|(row, id)| (id, row))
        .collect();
    let aliases = CompactRows::new(aliases);
    let adjacency = CompactRows::new(adjacency);
    let incident = CompactRows::new(incident);
    let bytes = 4096
        + owner.capacity()
        + aliases.bytes()
        + adjacency.bytes()
        + incident.bytes()
        + (ids.capacity()
            + input.entity_kinds.capacity()
            + input.order.capacity()
            + entity_order.capacity())
            * 8
        + input.entity_projects.capacity() * std::mem::size_of::<Option<u64>>()
        + input.relations.capacity() * 16
        + (entity_by_id.capacity() + relation_by_id.capacity() + proof_by_id.capacity()) * 32
        + scopes.len() * 128
        + scopes.values().map(|rows| rows.len() * 64).sum::<usize>()
        + (entity_proofs.capacity() + relation_proofs.capacity()) * std::mem::size_of::<Vec<u64>>()
        + entity_proofs
            .iter()
            .chain(&relation_proofs)
            .map(|rows| rows.capacity() * 8)
            .sum::<usize>();
    if bytes > MAX_CACHE_BYTES {
        return Err(());
    }
    let entry = SelectionIndex {
        owner,
        bytes,
        ids,
        kinds: input.entity_kinds,
        projects: input.entity_projects,
        entity_by_id,
        relation_by_id,
        aliases,
        adjacency,
        incident,
        scopes,
        endpoints: input.relations,
        order: input.order,
        entity_order,
        entity_proofs,
        relation_proofs,
        proof_by_id,
    };
    let mut entries = selection_lock();
    // Remove the old generation only once its replacement has been fully admitted.
    entries.retain(|old| old.owner != entry.owner);
    while entries.len() >= MAX_CACHE_ENTRIES
        || entries
            .iter()
            .map(|entry| entry.bytes)
            .sum::<usize>()
            .saturating_add(bytes)
            > MAX_CACHE_BYTES
    {
        entries.pop_front().ok_or(())?;
    }
    entries.push_back(entry);
    serde_json::to_vec(&json!({"ready":true,"retainedBytes":bytes})).map_err(|_| ())
}

const TRANSFER_FIELDS: [&str; 10] = [
    "entities",
    "relations",
    "entityProjects",
    "entityKinds",
    "relationIds",
    "entityProofs",
    "relationProofs",
    "proofIds",
    "entityOrder",
    "order",
];
struct QueryTransfer {
    owner: String,
    expected: BTreeMap<String, usize>,
    input: QueryInput,
    poisoned: bool,
}
static TRANSFER: Mutex<Option<QueryTransfer>> = Mutex::new(None);

fn transfer_owner(request: &Value) -> Result<&str, ()> {
    request
        .get("ownerKey")
        .and_then(Value::as_str)
        .filter(|owner| !owner.is_empty() && owner.len() <= 128)
        .ok_or(())
}

pub(crate) fn begin_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = transfer_owner(request)?;
    let count = request
        .get("stringCount")
        .and_then(Value::as_u64)
        .filter(|&count| count <= MAX_ENTRIES as u64)
        .ok_or(())?;
    let expected: BTreeMap<String, usize> =
        serde_json::from_value(request.get("expectedRows").ok_or(())?.clone()).map_err(|_| ())?;
    if expected.len() != TRANSFER_FIELDS.len()
        || TRANSFER_FIELDS
            .iter()
            .any(|key| !expected.contains_key(*key))
        || expected.values().any(|&count| count > MAX_ENTRIES)
        || expected["entities"] > MAX_ROWS
        || expected["order"] as u64 != count
        || [
            "entityProjects",
            "entityKinds",
            "entityProofs",
            "entityOrder",
        ]
        .iter()
        .any(|key| expected[*key] != expected["entities"])
        || ["relationIds", "relationProofs"]
            .iter()
            .any(|key| expected[*key] != expected["relations"])
    {
        return Err(());
    }
    let mut transfer = TRANSFER.lock().map_err(|_| ())?;
    if transfer.is_some() {
        return Err(());
    }
    *transfer = Some(QueryTransfer {
        owner: owner.to_owned(),
        expected,
        input: QueryInput {
            owner_key: Some(owner.to_owned()),
            string_count: count,
            ..QueryInput::default()
        },
        poisoned: false,
    });
    Ok(b"{\"accepted\":true}".to_vec())
}

#[derive(Deserialize)]
struct QueryAppend<'a> {
    #[serde(rename = "ownerKey")]
    owner_key: &'a str,
    field: &'a str,
    #[serde(borrow)]
    rows: &'a RawValue,
}

fn append_column<T: serde::de::DeserializeOwned>(
    target: &mut Vec<T>,
    rows: &RawValue,
    expected: usize,
) -> Result<usize, ()> {
    let rows: Vec<T> = serde_json::from_str(rows.get()).map_err(|_| ())?;
    let count = target
        .len()
        .checked_add(rows.len())
        .filter(|&count| count <= expected)
        .ok_or(())?;
    target.extend(rows);
    Ok(count)
}

pub(crate) fn append_transfer(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    let request: QueryAppend<'_> = serde_json::from_slice(input).map_err(|_| ())?;
    let mut transfer = TRANSFER.lock().map_err(|_| ())?;
    let state = transfer
        .as_mut()
        .filter(|state| state.owner == request.owner_key && !state.poisoned)
        .ok_or(())?;
    let expected = *state.expected.get(request.field).ok_or(())?;
    state.poisoned = true;
    let input = &mut state.input;
    let rows = match request.field {
        "entities" => append_column(&mut input.entities, request.rows, expected)?,
        "relations" => append_column(&mut input.relations, request.rows, expected)?,
        "entityProjects" => append_column(&mut input.entity_projects, request.rows, expected)?,
        "entityKinds" => append_column(&mut input.entity_kinds, request.rows, expected)?,
        "relationIds" => append_column(&mut input.relation_ids, request.rows, expected)?,
        "entityProofs" => append_column(
            input.entity_proofs.get_or_insert_with(Vec::new),
            request.rows,
            expected,
        )?,
        "relationProofs" => append_column(
            input.relation_proofs.get_or_insert_with(Vec::new),
            request.rows,
            expected,
        )?,
        "proofIds" => append_column(&mut input.proof_ids, request.rows, expected)?,
        "entityOrder" => append_column(
            input.entity_order.get_or_insert_with(Vec::new),
            request.rows,
            expected,
        )?,
        "order" => append_column(&mut input.order, request.rows, expected)?,
        _ => return Err(()),
    };
    if input.retained_bytes() > MAX_CACHE_BYTES {
        return Err(());
    }
    state.poisoned = false;
    serde_json::to_vec(&json!({"accepted":true,"rows":rows})).map_err(|_| ())
}

pub(crate) fn commit_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = transfer_owner(request)?;
    let mut transfer = TRANSFER.lock().map_err(|_| ())?;
    let state = transfer
        .as_ref()
        .filter(|state| state.owner == owner && !state.poisoned)
        .ok_or(())?;
    let input = &state.input;
    let counts = [
        input.entities.len(),
        input.relations.len(),
        input.entity_projects.len(),
        input.entity_kinds.len(),
        input.relation_ids.len(),
        input.entity_proofs.as_ref().map_or(0, Vec::len),
        input.relation_proofs.as_ref().map_or(0, Vec::len),
        input.proof_ids.len(),
        input.entity_order.as_ref().map_or(0, Vec::len),
        input.order.len(),
    ];
    if TRANSFER_FIELDS
        .iter()
        .zip(counts)
        .any(|(key, count)| state.expected[*key] != count)
    {
        return Err(());
    }
    let state = transfer.take().ok_or(())?;
    drop(transfer);
    build_index(state.input)
}

pub(crate) fn abort_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = transfer_owner(request)?;
    let mut transfer = TRANSFER.lock().map_err(|_| ())?;
    if transfer.as_ref().is_some_and(|state| state.owner == owner) {
        *transfer = None;
    }
    Ok(b"{\"released\":true}".to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    static CACHE_TEST: Mutex<()> = Mutex::new(());

    #[test]
    fn streamed_columns_publish_atomically_and_reject_foreign_or_incomplete_input() {
        let _guard = CACHE_TEST.lock().unwrap();
        let owner = "streamed-query-index";
        let request = json!({"ownerKey":owner,"stringCount":8,
            "entities":[{"id":0,"aliases":[0],"scopes":[4]},{"id":1,"aliases":[1]}],
            "relations":[[0,1]],"entityProjects":[4,null],"entityKinds":[5,5],"relationIds":[2],
            "entityProofs":[[6],[6]],"relationProofs":[[6]],"proofIds":[6],"entityOrder":[0,1],"order":[0,1,2,3,4,5,6,7]
        });
        let expected: BTreeMap<_, _> = TRANSFER_FIELDS
            .iter()
            .map(|key| (*key, request[*key].as_array().unwrap().len()))
            .collect();
        let begin = json!({"ownerKey":owner,"stringCount":8,"expectedRows":expected});
        begin_transfer(&begin).unwrap();
        assert!(commit_transfer(&json!({"ownerKey":owner})).is_err());
        let select_request =
            json!({"ownerKey":owner,"query":"path","project":4,"from":[0,0],"to":[1,1]});
        assert_eq!(
            serde_json::from_slice::<Value>(&select(&select_request).unwrap()).unwrap()["ready"],
            false
        );
        for field in TRANSFER_FIELDS {
            let rows = request[field].as_array().unwrap();
            for chunk in rows.chunks(2) {
                let append =
                    serde_json::to_vec(&json!({"ownerKey":owner,"field":field,"rows":chunk}))
                        .unwrap();
                let foreign =
                    serde_json::to_vec(&json!({"ownerKey":"foreign","field":field,"rows":chunk}))
                        .unwrap();
                assert!(append_transfer(&foreign).is_err());
                append_transfer(&append).unwrap();
            }
        }
        let result: Value =
            serde_json::from_slice(&commit_transfer(&json!({"ownerKey":owner})).unwrap()).unwrap();
        assert_eq!(result["ready"], true);
        assert!(result["retainedBytes"].as_u64().unwrap() < 65536);
        let path: Value = serde_json::from_slice(&select(&select_request).unwrap()).unwrap();
        assert_eq!(path["hops"], json!([[0, false]]));
        begin_transfer(&begin).unwrap();
        assert!(append_transfer(&serde_json::to_vec(&json!({"ownerKey":owner,"field":"entities","rows":[{"id":0,"aliases":[]},{"id":1,"aliases":[]},{"id":2,"aliases":[]}]})).unwrap()).is_err());
        assert!(commit_transfer(&json!({"ownerKey":owner})).is_err());
        assert_eq!(
            serde_json::from_slice::<Value>(&select(&select_request).unwrap()).unwrap(),
            path
        );
        abort_transfer(&json!({"ownerKey":owner})).unwrap();
        release(&json!({"ownerKey":owner})).unwrap();
    }

    #[test]
    fn compact_resident_index_admits_more_than_one_hundred_thousand_vertices() {
        let _guard = CACHE_TEST.lock().unwrap();
        let count = 100_001;
        let input = QueryInput {
            owner_key: Some("compact-large-index".to_owned()),
            string_count: count as u64,
            entities: (0..count)
                .map(|id| InputEntity {
                    id: id as u64,
                    aliases: vec![id as u64],
                    scopes: vec![],
                })
                .collect(),
            entity_projects: vec![None; count],
            entity_kinds: vec![0; count],
            order: (0..count as u64).collect(),
            ..QueryInput::default()
        };
        let result: Value = serde_json::from_slice(&build_index(input).unwrap()).unwrap();
        assert_eq!(result["ready"], true);
        assert!(result["retainedBytes"].as_u64().unwrap() < 24 * 1024 * 1024);
        release(&json!({"ownerKey":"compact-large-index"})).unwrap();
    }

    #[test]
    fn resident_queries_preserve_scope_path_order_relation_ownership_and_eviction() {
        let _guard = CACHE_TEST.lock().unwrap();
        let base = json!({"ownerKey":"resident-query-test", "stringCount":12,
            "entities":[
                {"id":0,"aliases":[0,8],"scopes":[5]},
                {"id":1,"aliases":[1,8]},
                {"id":2,"aliases":[2]},
                {"id":3,"aliases":[3]}
            ],
            "entityProjects":[5,null,6,null],"entityKinds":[7,7,7,7],
            "relations":[[0,1],[1,2],[0,3],[3,2],[0,0],[0,1],[1,9]],
            "relationIds":[4,4,4,4,4,4,4],
            "order":[0,3,2,1,4,5,6,7,8,9,10,11]
        });
        execute(&base).unwrap();
        let call = |request: Value| {
            let mut request = request;
            request["ownerKey"] = json!("resident-query-test");
            serde_json::from_slice::<Value>(&select(&request).unwrap()).unwrap()
        };
        assert_eq!(
            call(json!({"query":"entities","project":5,"kind":null}))["positions"],
            json!([0, 1, 3])
        );
        assert_eq!(
            call(json!({"query":"entities","project":999,"kind":null}))["positions"],
            json!([])
        );
        assert_eq!(
            call(json!({"query":"resolve","project":5,"exact":null,"alias":8}))["positions"],
            json!([0, 1])
        );
        let path = call(json!({"query":"path","project":null,"from":[0,0],"to":[2,2]}));
        assert_eq!(path["hops"], json!([[2, false], [3, false]]));
        let scoped = call(json!({"query":"path","project":5,"from":[0,0],"to":[2,2]}));
        assert_eq!(scoped["found"], false);
        assert_eq!(scoped["source"], 0);
        assert_eq!(scoped["target"], Value::Null);
        assert_eq!(
            call(json!({"query":"relations","project":5,"selected":[0,1],"perOwner":1}))
                ["positions"],
            json!([0])
        );
        assert_eq!(
            call(json!({"query":"relations","project":5,"selected":[0],"perOwner":20}))
                ["positions"],
            json!([0, 2, 4, 5])
        );
        assert_eq!(
            call(json!({"query":"scope","project":5,"entityProject":6,"id":1}))["matches"],
            false
        );
        assert_eq!(
            call(json!({"query":"scope","project":5,"entityProject":null,"id":1}))["matches"],
            true
        );
        assert!(select(&json!({"ownerKey":"resident-query-test","query":"relations","project":null,"selected":[100],"perOwner":1})).is_err());
        // Cache eviction is explicit and recoverable; stale ownership never
        // returns another graph's rows, even with identical numeric handles.
        for n in 0..MAX_CACHE_ENTRIES {
            let mut request = base.clone();
            request["ownerKey"] = json!(format!("resident-query-evict-{n}"));
            execute(&request).unwrap();
        }
        assert_eq!(
            call(json!({"query":"entities","project":null,"kind":null}))["ready"],
            false
        );
        execute(&base).unwrap();
        assert_eq!(
            call(json!({"query":"entities","project":null,"kind":null}))["positions"],
            json!([0, 1, 2, 3])
        );
        release(&json!({"ownerKey":"resident-query-test"})).unwrap();
        assert_eq!(
            call(json!({"query":"entities","project":null,"kind":null}))["ready"],
            false
        );
        // Source proofs are not vertices: real graphs can have more than
        // one distinct evidence record per relation.
        let large_proofs = json!({"ownerKey":"resident-query-proof-cardinality", "stringCount":100_002,
            "entities":[{"id":0,"aliases":[0]}], "relations":[],
            "entityProjects":[null],"entityKinds":[0],"relationIds":[],
            "proofIds":(1..=100_001).collect::<Vec<u64>>(),
            "order":(0..100_002).collect::<Vec<u64>>()});
        assert!(execute(&large_proofs).is_ok());
        release(&json!({"ownerKey":"resident-query-proof-cardinality"})).unwrap();
        let mut malformed = base;
        malformed["entityKinds"] = json!([999, 7, 7, 7]);
        assert!(execute(&malformed).is_err());
        let mut projection = malformed;
        projection["entityKinds"] = json!([7, 7, 7, 7]);
        projection["entityProofs"] = json!([[10, 11, 10], [], [], []]);
        projection["relationProofs"] = json!([[11], [], [], [], [], [], []]);
        projection["proofIds"] = json!([10]);
        projection["entityOrder"] = json!([3, 2, 1, 0]);
        execute(&projection).unwrap();
        let result = call(
            json!({"query":"relations","project":null,"selected":[0],"perOwner":1,"agent":true,
                "projectionInputs":[{"aliasCount":10,"attributes":[["text","x".repeat(255)+"🎉"],["values",[0,1,2,3,4,5,6,7,8]]]}]
            }),
        );
        assert_eq!(result["positions"], json!([0]));
        assert_eq!(result["relatedPositions"], json!([1]));
        assert_eq!(result["proofPositions"], json!([0]));
        assert_eq!(result["entityProofPositions"], json!([[0, 1, 2]]));
        assert_eq!(result["relationProofPositions"], json!([[0]]));
        assert_eq!(
            result["entityPlans"],
            json!([{"aliasCount":8,"attributes":[{"key":"text","limit":256},{"key":"values","limit":8}]}])
        );
        assert_eq!(result["omitted"]["aliases"], 2);
        assert_eq!(result["omitted"]["attributeValues"], 2);
        assert_eq!(result["omitted"]["proofs"], 0);
        release(&json!({"ownerKey":"resident-query-test"})).unwrap();
    }

    #[test]
    fn duplicate_aliases_parallel_edges_self_loops_and_one_hop_scopes() {
        let request = json!({"stringCount":8,"entities":[
            {"id":0, "aliases":[0,0], "scopes":[4,5]},
            {"id":1, "aliases":[0,6]},
            {"id":2, "aliases":[]}
        ], "relations":[[0,1],[0,1],[1,2],[0,0],[0,3]]});
        let result: Value = serde_json::from_slice(&execute(&request).unwrap()).unwrap();
        let aliases: BTreeMap<u64, Vec<usize>> =
            serde_json::from_value::<Vec<(u64, Vec<usize>)>>(result["aliases"].clone())
                .unwrap()
                .into_iter()
                .collect();
        assert_eq!(aliases[&0], [0, 1]);
        let scopes: BTreeMap<u64, Vec<u64>> =
            serde_json::from_value::<Vec<(u64, Vec<u64>)>>(result["scopes"].clone())
                .unwrap()
                .into_iter()
                .collect();
        assert_eq!(scopes[&4], [0, 1, 3]);
        let adjacency: BTreeMap<u64, Vec<(usize, bool)>> =
            serde_json::from_value::<Vec<(u64, Vec<(usize, bool)>)>>(result["adjacency"].clone())
                .unwrap()
                .into_iter()
                .collect();
        assert_eq!(
            adjacency[&0],
            [(0, false), (1, false), (3, false), (3, true), (4, false)]
        );
    }

    #[test]
    fn duplicate_project_ids_and_parallel_edges_cannot_bypass_scope_work_budget() {
        let entities: Vec<Value> = (1..=1001)
            .map(|n| json!({"id":0,"aliases":[],"scopes":[n]}))
            .collect();
        let relations: Vec<Value> = (0..1000).map(|_| json!([0, 1002])).collect();
        assert!(
            execute(&json!({"stringCount":1003,"entities":entities,"relations":relations}))
                .is_err()
        );
    }

    #[test]
    fn rejects_malformed_rows_even_when_they_would_not_be_queried() {
        for bad in [
            json!({"stringCount":2,"entities":[],"relations":[[0]]}),
            json!({"stringCount":1,"entities":[{"id":0,"aliases":[1]}],"relations":[]}),
            json!({"stringCount":3,"entities":[{"id":0,"aliases":[],"scopes":[0,1,2]}],"relations":[]}),
        ] {
            assert!(execute(&bad).is_err());
        }
    }
}
