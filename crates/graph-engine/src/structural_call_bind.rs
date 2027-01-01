//! Call-target resolution (local → authored import → authored peer → generated).
//!
//! Mirrors TypeScript `resolveCallTarget` / `preferCallable` in
//! `packages/graph/src/providers/source-declarations.ts`. Product wiring and
//! proof that the TS binder does not re-run after native success are separate
//! follow-ups; this module locks semantic parity for the resolution kernel.

#![allow(dead_code)]

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallSymbolRef {
    pub locator: String,
    pub name: String,
    pub detail: String,
    pub generated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallBinding {
    Target(CallSymbolRef),
    Ambiguous,
}

/// Slice API adapter to the single borrowed resolution algorithm.
pub fn resolve_call_target(
    name: &str,
    local: &[CallSymbolRef],
    imported: &[CallSymbolRef],
    peers: &[CallSymbolRef],
) -> Option<CallBinding> {
    resolve_indexed_call_target(
        local.iter().filter(|s| s.name == name),
        imported.iter(),
        peers.iter().filter(|s| s.name == name),
    )
}

#[cfg(test)]
fn resolve_call_target_reference(
    name: &str,
    local: &[CallSymbolRef],
    imported: &[CallSymbolRef],
    peers: &[CallSymbolRef],
) -> Option<CallBinding> {
    if let Some(hit) = prefer_callable(&named(local, name)) {
        return Some(hit);
    }
    let authored_imported: Vec<CallSymbolRef> = imported
        .iter()
        .filter(|symbol| !symbol.generated)
        .cloned()
        .collect();
    if let Some(hit) = prefer_callable(&authored_imported) {
        return Some(hit);
    }
    let authored_peers: Vec<CallSymbolRef> = named(
        &peers
            .iter()
            .filter(|symbol| !symbol.generated)
            .cloned()
            .collect::<Vec<_>>(),
        name,
    );
    if let Some(hit) = prefer_callable(&authored_peers) {
        return Some(hit);
    }
    let generated: Vec<CallSymbolRef> = imported
        .iter()
        .chain(named(peers, name).iter())
        .filter(|symbol| symbol.generated)
        .cloned()
        .collect();
    prefer_callable(&generated)
}

#[cfg(test)]
fn named(symbols: &[CallSymbolRef], name: &str) -> Vec<CallSymbolRef> {
    symbols
        .iter()
        .filter(|symbol| symbol.name == name)
        .cloned()
        .collect()
}

#[cfg(test)]
fn unique_symbols(matches: &[CallSymbolRef]) -> Vec<CallSymbolRef> {
    let mut seen = std::collections::BTreeSet::new();
    let mut unique = Vec::new();
    for symbol in matches {
        let key = format!("{}:{}:{}", symbol.locator, symbol.detail, symbol.name);
        if !seen.insert(key) {
            continue;
        }
        unique.push(symbol.clone());
    }
    unique
}

#[cfg(test)]
fn prefer_callable(matches: &[CallSymbolRef]) -> Option<CallBinding> {
    let unique = unique_symbols(matches);
    if unique.is_empty() {
        return None;
    }
    if unique.len() == 1 {
        return Some(CallBinding::Target(unique.into_iter().next().unwrap()));
    }
    let behavioral: Vec<CallSymbolRef> = unique
        .iter()
        .filter(|symbol| symbol.detail == "function" || symbol.detail == "method")
        .cloned()
        .collect();
    if behavioral.len() == 1 {
        return Some(CallBinding::Target(behavioral.into_iter().next().unwrap()));
    }
    if behavioral.len() > 1 {
        return Some(CallBinding::Ambiguous);
    }
    let types: Vec<CallSymbolRef> = unique
        .iter()
        .filter(|symbol| symbol.detail == "type")
        .cloned()
        .collect();
    if types.len() == 1 {
        return Some(CallBinding::Target(types.into_iter().next().unwrap()));
    }
    Some(CallBinding::Ambiguous)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sym(locator: &str, name: &str, detail: &str, generated: bool) -> CallSymbolRef {
        CallSymbolRef {
            locator: locator.to_string(),
            name: name.to_string(),
            detail: detail.to_string(),
            generated,
        }
    }

    #[test]
    fn borrowed_resolver_matches_owned_precedence_matrix() {
        let symbols = [
            sym("a.ts", "foo", "function", false),
            sym("b.ts", "foo", "function", false),
            sym("c.ts", "foo", "type", false),
            sym("d.ts", "foo", "method", true),
            sym("e.ts", "bar", "function", false),
        ];
        // All small subset combinations exercise ambiguity, type preference,
        // generated candidates, unrelated names and local/import/peer precedence.
        for local_mask in 0..32 {
            for import_mask in 0..32 {
                for peer_mask in [0, 1, 3, 8, 16, 31] {
                    let pool = |mask: usize| {
                        symbols
                            .iter()
                            .enumerate()
                            .filter(|(i, _)| mask & (1 << i) != 0)
                            .map(|(_, s)| s.clone())
                            .collect::<Vec<_>>()
                    };
                    let local = pool(local_mask);
                    let imported = pool(import_mask);
                    let peers = pool(peer_mask);
                    assert_eq!(
                        resolve_call_target("foo", &local, &imported, &peers),
                        resolve_call_target_reference("foo", &local, &imported, &peers)
                    );
                    assert_eq!(
                        resolve_call_target_reference("foo", &local, &imported, &peers),
                        resolve_indexed_call_target(
                            local.iter().filter(|s| s.name == "foo"),
                            imported.iter(),
                            peers.iter().filter(|s| s.name == "foo")
                        )
                    );
                }
            }
        }
    }

    #[test]
    fn local_unique_wins_over_import() {
        let local = [sym("a.ts", "foo", "function", false)];
        let imported = [sym("b.ts", "foo", "function", false)];
        let hit = resolve_call_target("foo", &local, &imported, &[]).unwrap();
        assert_eq!(hit, CallBinding::Target(local[0].clone()));
    }

    #[test]
    fn authored_import_before_generated_peer() {
        let imported = [sym("lib.ts", "foo", "function", false)];
        let peers = [sym("gen.ts", "foo", "function", true)];
        let hit = resolve_call_target("foo", &[], &imported, &peers).unwrap();
        assert_eq!(hit, CallBinding::Target(imported[0].clone()));
    }

    #[test]
    fn ambiguous_when_two_authored_functions_share_name() {
        let imported = [
            sym("a.ts", "foo", "function", false),
            sym("b.ts", "foo", "function", false),
        ];
        let hit = resolve_call_target("foo", &[], &imported, &[]).unwrap();
        assert_eq!(hit, CallBinding::Ambiguous);
    }

    #[test]
    fn prefers_single_behavioral_among_mixed_details() {
        let local = [
            sym("a.ts", "foo", "type", false),
            sym("a.ts", "foo", "function", false),
        ];
        let hit = resolve_call_target("foo", &local, &[], &[]).unwrap();
        assert_eq!(
            hit,
            CallBinding::Target(sym("a.ts", "foo", "function", false))
        );
    }

    #[test]
    fn falls_back_to_generated_when_no_authored() {
        let peers = [sym("gen.ts", "foo", "function", true)];
        let hit = resolve_call_target("foo", &[], &[], &peers).unwrap();
        assert_eq!(hit, CallBinding::Target(peers[0].clone()));
    }

    #[test]
    fn none_when_name_missing() {
        let local = [sym("a.ts", "bar", "function", false)];
        assert!(resolve_call_target("foo", &local, &[], &[]).is_none());
    }
}

/// Borrowed candidate pools: no per-query owned symbol vectors or String copies.
pub fn resolve_indexed_call_target<'a>(
    local: impl Iterator<Item = &'a CallSymbolRef>,
    imported: impl Iterator<Item = &'a CallSymbolRef> + Clone,
    peers: impl Iterator<Item = &'a CallSymbolRef> + Clone,
) -> Option<CallBinding> {
    fn prefer<'a>(pool: impl Iterator<Item = &'a CallSymbolRef>) -> Option<CallBinding> {
        let mut seen = std::collections::HashSet::new();
        let mut first = None;
        let mut behavioral = None;
        let mut ty = None;
        let mut n = 0;
        let mut nb = 0;
        let mut nt = 0;
        for s in pool {
            if !seen.insert((s.locator.as_str(), s.detail.as_str(), s.name.as_str())) {
                continue;
            }
            n += 1;
            first.get_or_insert(s);
            if s.detail == "function" || s.detail == "method" {
                nb += 1;
                behavioral = Some(s);
            }
            if s.detail == "type" {
                nt += 1;
                ty = Some(s);
            }
        }
        let selected = if n == 0 {
            return None;
        } else if n == 1 {
            first
        } else if nb == 1 {
            behavioral
        } else if nb > 1 {
            None
        } else if nt == 1 {
            ty
        } else {
            None
        };
        Some(
            selected
                .map(|s| CallBinding::Target(s.clone()))
                .unwrap_or(CallBinding::Ambiguous),
        )
    }
    prefer(local)
        .or_else(|| prefer(imported.clone().filter(|s| !s.generated)))
        .or_else(|| prefer(peers.clone().filter(|s| !s.generated)))
        .or_else(|| prefer(imported.chain(peers).filter(|s| s.generated)))
}
