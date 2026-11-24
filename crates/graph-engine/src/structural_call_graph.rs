//! One bounded per-request index: import/reexport candidate walk and target bind.
//! Inputs are shared once per file, never expanded into per-query candidate lists.
use crate::structural_call_bind::{resolve_indexed_call_target, CallBinding, CallSymbolRef};
use crate::structural_call_bind_batch::*;
use crate::structural_call_candidates::{ImportBindingRef, ReexportBindingRef};
use std::collections::{HashMap, HashSet};

struct File<'a> {
    locator: String,
    imported: Vec<u32>,
    defaults: Vec<u32>,
    bindings: Vec<ImportBindingRef>,
    exports: HashMap<String, String>,
    reexports: Vec<ReexportBindingRef>,
    named_imports: bool,
    python: bool,
    local_by_name: HashMap<&'a str, Vec<u32>>,
    visible_by_name: HashMap<&'a str, Vec<u32>>,
    peers_by_name: HashMap<&'a str, Vec<u32>>,
}
const MAX_RETAINED_INDEX_BYTES: usize = 4 * 1024 * 1024;
fn by_name<'a>(ids: Vec<u32>, symbols: &'a [CallSymbolRef]) -> HashMap<&'a str, Vec<u32>> {
    let mut out = HashMap::new();
    for id in ids {
        out.entry(symbols[id as usize].name.as_str())
            .or_insert_with(Vec::new)
            .push(id);
    }
    out
}

/// Traversal retains symbol indexes only. Symbols and their strings belong to
/// one request table; alias/reexport expansion cannot clone their payloads.
fn candidate_ids(
    call: &str,
    bindings: impl Iterator<Item = usize>,
    root: &File<'_>,
    files: &[File<'_>],
    file_ids: &HashMap<&str, usize>,
) -> Vec<u32> {
    struct Walk<'a, 's> {
        call: &'a str,
        files: &'a [File<'s>],
        file_ids: &'a HashMap<&'s str, usize>,
        visited: HashSet<(usize, String)>,
        unique: HashSet<u32>,
        ids: Vec<u32>,
    }
    impl Walk<'_, '_> {
        fn add(&mut self, ids: &[u32]) {
            for &id in ids {
                if self.unique.insert(id) {
                    self.ids.push(id);
                }
            }
        }
        fn visit(&mut self, locator: &str, exported: &str, local: &str, depth: u32) {
            // Imported names are referenced through their local binding. An
            // exported name matching the call token must not bypass an alias
            // such as `import { foo as alias }`.
            if (exported != "*" && local != self.call) || depth > 8 {
                return;
            }
            let Some(&file_id) = self.file_ids.get(locator) else {
                return;
            };
            if !self.visited.insert((file_id, exported.to_owned())) {
                return;
            }
            let file = &self.files[file_id];
            if exported == "*" {
                if local == "*" || local == self.call {
                    if let Some(ids) = file.visible_by_name.get(self.call) {
                        self.add(ids);
                    }
                }
            } else if exported == "default" {
                self.add(&file.defaults);
            } else {
                let mapped = file
                    .exports
                    .get(exported)
                    .map(String::as_str)
                    .unwrap_or(exported);
                let pool = if file.python {
                    &file.local_by_name
                } else {
                    &file.visible_by_name
                };
                if let Some(ids) = pool.get(mapped) {
                    self.add(ids);
                }
            }
            let wanted = if exported == "*" { self.call } else { exported };
            for edge in &file.reexports {
                if edge.exported_name != "*" && edge.exported_name != wanted {
                    continue;
                }
                let next = if edge.exported_name == "*" || edge.source_exported_name == "*" {
                    wanted
                } else {
                    &edge.source_exported_name
                };
                self.visit(&edge.locator, next, self.call, depth + 1);
            }
        }
    }
    let mut walk = Walk {
        call,
        files,
        file_ids,
        visited: HashSet::new(),
        unique: HashSet::new(),
        ids: Vec::new(),
    };
    for i in bindings {
        let b = &root.bindings[i];
        walk.visit(&b.locator, &b.exported_name, &b.local_name, 0);
    }
    walk.ids
}
fn count(
    input: &[u8],
    at: &mut usize,
    max: u32,
    minimum: usize,
) -> Result<usize, CallBindWireError> {
    let n = read_u32_le(input, *at)? as usize;
    *at += 4;
    if n > max as usize
        || n.checked_mul(minimum)
            .ok_or(CallBindWireError::TotalBytesInvalid)?
            > input.len().saturating_sub(*at)
    {
        return Err(CallBindWireError::ListTooLarge);
    }
    Ok(n)
}
fn pool(
    input: &[u8],
    at: &mut usize,
    symbols: &[CallSymbolRef],
    retained: &mut usize,
) -> Result<Vec<u32>, CallBindWireError> {
    let n = count(input, at, MAX_CALL_BIND_INDEXES_PER_LIST, 4)?;
    *retained = retained
        .checked_add(n * 4)
        .ok_or(CallBindWireError::TotalBytesInvalid)?;
    if *retained > MAX_RETAINED_INDEX_BYTES {
        return Err(CallBindWireError::TotalBytesInvalid);
    }
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let id = read_u32_le(input, *at)?;
        *at += 4;
        if id as usize >= symbols.len() {
            return Err(CallBindWireError::IndexOutOfRange);
        }
        out.push(id);
    }
    Ok(out)
}
pub fn execute_indexed_call_graph(input: &[u8]) -> Result<Vec<u8>, CallBindWireError> {
    let ns = read_u32_le(input, 8)?;
    let nq = read_u32_le(input, 12)?;
    if ns > MAX_CALL_BIND_SYMBOLS || nq > MAX_CALL_BIND_QUERIES {
        return Err(CallBindWireError::QueryCountInvalid);
    }
    let mut at = 16;
    let nf = count(input, &mut at, 16_384, 28)?;
    if ns as usize > input.len().saturating_sub(at) / 13 {
        return Err(CallBindWireError::Truncated);
    }
    let mut symbols = Vec::with_capacity(ns as usize);
    for _ in 0..ns {
        symbols.push(read_symbol(input, &mut at)?);
    }
    let symbol_ids: HashMap<(&str, &str, &str, bool), u32> = symbols
        .iter()
        .enumerate()
        .map(|(i, s)| {
            (
                (
                    s.locator.as_str(),
                    s.name.as_str(),
                    s.detail.as_str(),
                    s.generated,
                ),
                i as u32,
            )
        })
        .collect();
    let mut retained = 0usize;
    let mut files = Vec::with_capacity(nf);
    let mut seen = HashSet::new();
    for _ in 0..nf {
        let locator = read_string(input, &mut at)?;
        if !seen.insert(locator.clone()) {
            return Err(CallBindWireError::IndexOutOfRange);
        }
        let flags = read_u32_le(input, at)?;
        at += 4;
        if flags & !3 != 0 {
            return Err(CallBindWireError::VersionInvalid);
        }
        let local = pool(input, &mut at, &symbols, &mut retained)?;
        let visible = pool(input, &mut at, &symbols, &mut retained)?;
        let defaults = pool(input, &mut at, &symbols, &mut retained)?;
        let imported = pool(input, &mut at, &symbols, &mut retained)?;
        let peers = pool(input, &mut at, &symbols, &mut retained)?;
        let n = count(input, &mut at, 65_536, 12)?;
        let mut bindings = Vec::with_capacity(n);
        for _ in 0..n {
            bindings.push(ImportBindingRef {
                locator: read_string(input, &mut at)?,
                local_name: read_string(input, &mut at)?,
                exported_name: read_string(input, &mut at)?,
            });
        }
        let n = count(input, &mut at, 65_536, 8)?;
        let mut exports = HashMap::with_capacity(n);
        for _ in 0..n {
            let k = read_string(input, &mut at)?;
            let v = read_string(input, &mut at)?;
            if exports.insert(k, v).is_some() {
                return Err(CallBindWireError::IndexOutOfRange);
            }
        }
        let n = count(input, &mut at, 65_536, 12)?;
        let mut reexports = Vec::with_capacity(n);
        for _ in 0..n {
            reexports.push(ReexportBindingRef {
                locator: read_string(input, &mut at)?,
                exported_name: read_string(input, &mut at)?,
                source_exported_name: read_string(input, &mut at)?,
            });
        }
        files.push(File {
            locator,
            imported,
            defaults,
            bindings,
            exports,
            reexports,
            named_imports: flags & 1 != 0,
            python: flags & 2 != 0,
            local_by_name: by_name(local, &symbols),
            visible_by_name: by_name(visible, &symbols),
            peers_by_name: by_name(peers, &symbols),
        });
    }
    let file_ids: HashMap<&str, usize> = files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.locator.as_str(), i))
        .collect();
    // Every memo belongs to this request; no process-global mutable indexes.
    let mut cache: HashMap<(u32, &str, &str, u32), u32> = HashMap::new();
    let mut response = Vec::with_capacity(16 + nq as usize * 4);
    response.extend_from_slice(b"CTBB");
    for n in [2, nq, 0] {
        response.extend_from_slice(&n.to_le_bytes());
    }
    if nq as usize > input.len().saturating_sub(at) / 16 {
        return Err(CallBindWireError::Truncated);
    }
    for _ in 0..nq {
        let f = read_u32_le(input, at)?;
        at += 4;
        let name = read_string_borrowed(input, &mut at)?;
        let receiver = read_string_borrowed(input, &mut at)?;
        let flags = read_u32_le(input, at)?;
        at += 4;
        if flags > 1 {
            return Err(CallBindWireError::VersionInvalid);
        }
        let file = files
            .get(f as usize)
            .ok_or(CallBindWireError::IndexOutOfRange)?;
        let key = (f, name, receiver, flags);
        let hit = if let Some(hit) = cache.get(&key) {
            *hit
        } else {
            let member = flags == 1;
            let local_member = matches!(receiver, "this" | "self" | "super");
            let bindings = file
                .bindings
                .iter()
                .enumerate()
                .filter(|(_, b)| {
                    if member {
                        !local_member && b.local_name == receiver && b.exported_name == "*"
                    } else {
                        b.exported_name != "*" || b.local_name == "*"
                    }
                })
                .map(|(i, _)| i);
            let mut imported = candidate_ids(&name, bindings, file, &files, &file_ids);
            if !member {
                imported.extend(
                    file.imported
                        .iter()
                        .copied()
                        .filter(|&id| symbols[id as usize].name == name),
                );
            }
            let local_ids = if member && !local_member && file.named_imports {
                None
            } else {
                file.local_by_name.get(name)
            };
            let peer_ids = if member {
                None
            } else {
                file.peers_by_name.get(name)
            };
            let local = local_ids
                .into_iter()
                .flatten()
                .map(|&i| &symbols[i as usize]);
            // The peer pool is name-indexed once, rather than scanning every peer per query.
            let peers = peer_ids
                .into_iter()
                .flatten()
                .map(|&i| &symbols[i as usize]);
            let hit = match resolve_indexed_call_target(
                local,
                imported.iter().map(|&id| &symbols[id as usize]),
                peers,
            ) {
                None => u32::MAX,
                Some(CallBinding::Ambiguous) => u32::MAX - 1,
                Some(CallBinding::Target(s)) => *symbol_ids
                    .get(&(
                        s.locator.as_str(),
                        s.name.as_str(),
                        s.detail.as_str(),
                        s.generated,
                    ))
                    .ok_or(CallBindWireError::IndexOutOfRange)?,
            };
            cache.insert(key, hit);
            hit
        };
        response.extend_from_slice(&hit.to_le_bytes());
    }
    if at != input.len() {
        return Err(CallBindWireError::TrailingBytes);
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn u32_(out: &mut Vec<u8>, n: u32) {
        out.extend_from_slice(&n.to_le_bytes());
    }
    fn s(out: &mut Vec<u8>, value: &str) {
        u32_(out, value.len() as u32);
        out.extend_from_slice(value.as_bytes());
    }
    fn fixture(name: &str, repeats: u32) -> Vec<u8> {
        let mut out = b"CTBR".to_vec();
        for n in [2, 1, 1, 1] {
            u32_(&mut out, n);
        }
        s(&mut out, "a.ts");
        s(&mut out, name);
        s(&mut out, "function");
        out.push(0);
        s(&mut out, "a.ts");
        u32_(&mut out, 1);
        u32_(&mut out, repeats);
        for _ in 0..repeats {
            u32_(&mut out, 0);
        }
        u32_(&mut out, 1);
        u32_(&mut out, 0);
        for _ in 0..6 {
            u32_(&mut out, 0);
        }
        u32_(&mut out, 0);
        s(&mut out, name);
        s(&mut out, "");
        u32_(&mut out, 0);
        out
    }
    #[test]
    fn index_only_candidates_match_owned_oracle_for_aliases_cycles_and_python() {
        use crate::structural_call_candidates::{
            imported_call_candidates, CallCandidateGraph, FileSymbolIndexRef,
        };
        let symbols = vec![CallSymbolRef {
            locator: "lib.ts".into(),
            name: "foo".into(),
            detail: "function".into(),
            generated: false,
        }];
        for python in [false, true] {
            let mut lib = File {
                locator: "lib.ts".into(),
                imported: vec![],
                defaults: vec![0],
                bindings: vec![],
                exports: HashMap::from([("renamed".into(), "foo".into())]),
                reexports: vec![],
                named_imports: true,
                python,
                local_by_name: by_name(vec![0], &symbols),
                visible_by_name: by_name(if python { vec![] } else { vec![0] }, &symbols),
                peers_by_name: HashMap::new(),
            };
            // A star cycle and a selected named alias coexist; the selected
            // edge must preserve the caller alias without binding other calls.
            lib.reexports.push(ReexportBindingRef {
                locator: "barrel.ts".into(),
                exported_name: "*".into(),
                source_exported_name: "*".into(),
            });
            let barrel = File {
                locator: "barrel.ts".into(),
                imported: vec![],
                defaults: vec![],
                bindings: vec![],
                exports: HashMap::new(),
                reexports: vec![
                    ReexportBindingRef {
                        locator: "lib.ts".into(),
                        exported_name: "renamed".into(),
                        source_exported_name: "foo".into(),
                    },
                    ReexportBindingRef {
                        locator: "lib.ts".into(),
                        exported_name: "*".into(),
                        source_exported_name: "*".into(),
                    },
                ],
                named_imports: true,
                python: false,
                local_by_name: HashMap::new(),
                visible_by_name: HashMap::new(),
                peers_by_name: HashMap::new(),
            };
            let files = vec![lib, barrel];
            let ids = files
                .iter()
                .enumerate()
                .map(|(i, f)| (f.locator.as_str(), i))
                .collect();
            let mut oracle = CallCandidateGraph::default();
            for file in &files {
                let pool = |map: &HashMap<&str, Vec<u32>>| {
                    map.iter()
                        .map(|(name, ids)| {
                            (
                                name.to_string(),
                                ids.iter().map(|&id| symbols[id as usize].clone()).collect(),
                            )
                        })
                        .collect()
                };
                oracle.indexes.insert(
                    file.locator.clone(),
                    FileSymbolIndexRef {
                        defaults: file
                            .defaults
                            .iter()
                            .map(|&id| symbols[id as usize].clone())
                            .collect(),
                        all_by_name: pool(&file.local_by_name),
                        visible_by_name: pool(&file.visible_by_name),
                        language_python: file.python,
                        ..FileSymbolIndexRef::default()
                    },
                );
                oracle
                    .export_maps
                    .insert(file.locator.clone(), file.exports.clone());
                oracle
                    .reexports_by_file
                    .insert(file.locator.clone(), file.reexports.clone());
            }
            for locator in ["lib.ts", "barrel.ts", "unavailable.ts"] {
                for exported in ["foo", "renamed", "default", "*"] {
                    for local in ["foo", "alias", "*"] {
                        for call in ["foo", "alias", "missing"] {
                            let bindings = vec![ImportBindingRef {
                                locator: locator.into(),
                                exported_name: exported.into(),
                                local_name: local.into(),
                            }];
                            let mut root = File {
                                locator: "root.ts".into(),
                                imported: vec![],
                                defaults: vec![],
                                bindings,
                                exports: HashMap::new(),
                                reexports: vec![],
                                named_imports: true,
                                python: false,
                                local_by_name: HashMap::new(),
                                visible_by_name: HashMap::new(),
                                peers_by_name: HashMap::new(),
                            };
                            // Duplicate imports must not multiply candidate payloads.
                            root.bindings.push(root.bindings[0].clone());
                            let result: Vec<_> = candidate_ids(call, 0..2, &root, &files, &ids)
                                .into_iter()
                                .map(|id| symbols[id as usize].clone())
                                .collect();
                            assert_eq!(
                                result,
                                imported_call_candidates(call, &root.bindings, &oracle),
                                "{python}/{locator}/{exported}/{local}/{call}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn indexed_local_bind_and_framing_limits() {
        let wire = fixture("twin", 1);
        assert_eq!(
            read_u32_le(&execute_call_bind_batch(&wire).unwrap(), 16).unwrap(),
            0
        );
        let mut trailing = wire.clone();
        trailing.push(0);
        assert_eq!(
            execute_call_bind_batch(&trailing),
            Err(CallBindWireError::TrailingBytes)
        );
        for end in (wire.len() - 12)..wire.len() {
            assert!(execute_call_bind_batch(&wire[..end]).is_err());
        }
        let mut flags = wire.clone();
        let n = flags.len();
        flags[n - 4..].copy_from_slice(&2u32.to_le_bytes());
        assert_eq!(
            execute_call_bind_batch(&flags),
            Err(CallBindWireError::VersionInvalid)
        );
        let mut count = wire.clone();
        count[16..20].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(execute_call_bind_batch(&count).is_err());
    }
    #[test]
    fn large_symbol_references_retain_indexes_instead_of_payload_copies() {
        let wire = fixture(&"a".repeat(4096), 2048);
        assert_eq!(
            read_u32_le(&execute_call_bind_batch(&wire).unwrap(), 16).unwrap(),
            0
        );
        let symbols = [CallSymbolRef {
            locator: "a".into(),
            name: "a".into(),
            detail: "function".into(),
            generated: false,
        }];
        let input = 1u32.to_le_bytes();
        let mut at = 0;
        let mut retained = MAX_RETAINED_INDEX_BYTES;
        assert_eq!(
            pool(&input, &mut at, &symbols, &mut retained),
            Err(CallBindWireError::ListTooLarge)
        );
        let mut input = 1u32.to_le_bytes().to_vec();
        input.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(
            pool(&input, &mut 0, &symbols, &mut retained),
            Err(CallBindWireError::TotalBytesInvalid)
        );
    }
}
