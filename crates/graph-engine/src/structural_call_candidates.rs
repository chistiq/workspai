//! Imported call-candidate walk (import bindings → export maps → reexport chains).
//!
//! Mirrors TypeScript `importedCallCandidates` / `symbolsForExportedName` in
//! `packages/graph/src/providers/source-declarations.ts`.

#![allow(dead_code)]

use crate::structural_call_bind::CallSymbolRef;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportBindingRef {
    pub locator: String,
    pub local_name: String,
    pub exported_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReexportBindingRef {
    pub locator: String,
    pub exported_name: String,
    pub source_exported_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PythonShadowRange {
    pub name: String,
    /// Inclusive source line at which the local binding becomes visible.
    pub start_line: u32,
    /// Exclusive source line at which the lexical scope ends.
    pub end_line: u32,
}

#[derive(Debug, Clone, Default)]
pub struct FileSymbolIndexRef {
    pub visible_by_name: BTreeMap<String, Vec<CallSymbolRef>>,
    pub all_by_name: BTreeMap<String, Vec<CallSymbolRef>>,
    pub defaults: Vec<CallSymbolRef>,
    pub language_python: bool,
    /// Rust-derived, bounded Python instance metadata used for conservative
    /// receiver-method binding in the resident source pipeline.
    pub python_instance_types: HashMap<String, String>,
    /// Module-level names reassigned in this file.
    pub python_shadowed_names: HashSet<String>,
    /// Function-local bindings; these only shadow imported receivers in their
    /// own lexical scope, so an unrelated function can still resolve them.
    pub python_local_shadow_ranges: Vec<PythonShadowRange>,
    pub python_methods_by_class: HashMap<String, HashMap<String, Vec<CallSymbolRef>>>,
}

#[derive(Debug, Clone, Default)]
pub struct CallCandidateGraph {
    pub indexes: HashMap<String, FileSymbolIndexRef>,
    pub export_maps: HashMap<String, HashMap<String, String>>,
    pub reexports_by_file: HashMap<String, Vec<ReexportBindingRef>>,
}

pub fn imported_call_candidates(
    call_name: &str,
    bindings: &[ImportBindingRef],
    graph: &CallCandidateGraph,
) -> Vec<CallSymbolRef> {
    let mut matches = Vec::new();
    let mut seen = HashSet::new();
    for binding in bindings {
        matches.extend(symbols_for_exported_name(
            &binding.locator,
            &binding.exported_name,
            &binding.local_name,
            call_name,
            graph,
            &mut seen,
            0,
        ));
    }
    unique_declared_symbols(matches)
}

fn unique_declared_symbols(symbols: Vec<CallSymbolRef>) -> Vec<CallSymbolRef> {
    let mut seen = BTreeSet::new();
    let mut unique = Vec::new();
    for symbol in symbols {
        let key = format!("{}:{}:{}", symbol.locator, symbol.detail, symbol.name);
        if !seen.insert(key) {
            continue;
        }
        unique.push(symbol);
    }
    unique
}

fn symbols_for_exported_name(
    locator: &str,
    exported_name: &str,
    local_name: &str,
    call_name: &str,
    graph: &CallCandidateGraph,
    seen: &mut HashSet<String>,
    depth: u32,
) -> Vec<CallSymbolRef> {
    // An imported binding is invoked by its local name. Matching the exported
    // name here makes `import { callTool as mcpCallTool }` also claim calls to
    // the unrelated local identifier `callTool`.
    if exported_name != "*" && local_name != call_name {
        return Vec::new();
    }
    if depth > 8 {
        return Vec::new();
    }
    let token = format!("{locator}\0{exported_name}\0{call_name}");
    if !seen.insert(token) {
        return Vec::new();
    }
    let mut matches = Vec::new();
    if let Some(index) = graph.indexes.get(locator) {
        if exported_name == "*" {
            if local_name == "*" || local_name == call_name {
                if let Some(symbols) = index.visible_by_name.get(call_name) {
                    matches.extend(symbols.iter().cloned());
                }
            }
        } else if local_name == call_name {
            if exported_name == "default" {
                matches.extend(index.defaults.iter().cloned());
            } else {
                let mapped = graph
                    .export_maps
                    .get(locator)
                    .and_then(|map| map.get(exported_name))
                    .map(|value| value.as_str())
                    .unwrap_or(exported_name);
                let pool = if index.language_python {
                    &index.all_by_name
                } else {
                    &index.visible_by_name
                };
                if let Some(symbols) = pool.get(mapped) {
                    matches.extend(symbols.iter().cloned());
                }
            }
        }
    }
    let wanted = if exported_name == "*" {
        call_name
    } else {
        exported_name
    };
    if let Some(reexports) = graph.reexports_by_file.get(locator) {
        for reexport in reexports {
            let follows_star = reexport.exported_name == "*";
            let follows_named = reexport.exported_name == wanted;
            if !follows_star && !follows_named {
                continue;
            }
            let next_exported = if follows_star {
                wanted
            } else if reexport.source_exported_name == "*" {
                wanted
            } else {
                reexport.source_exported_name.as_str()
            };
            // Preserve the caller alias after following a selected export edge.
            let next_local = call_name;
            matches.extend(symbols_for_exported_name(
                &reexport.locator,
                next_exported,
                next_local,
                call_name,
                graph,
                seen,
                depth + 1,
            ));
        }
    }
    matches
}

/// Borrowed, deduplicated traversal. No intermediate owned candidate vectors:
/// repeated/reexported edges cannot multiply retained symbol strings.
pub fn imported_call_candidates_borrowed<'a>(
    call_name: &'a str,
    bindings: impl Iterator<Item = &'a ImportBindingRef>,
    graph: &'a CallCandidateGraph,
) -> Vec<&'a CallSymbolRef> {
    struct Walk<'a> {
        graph: &'a CallCandidateGraph,
        call: &'a str,
        seen: HashSet<(&'a str, &'a str)>,
        unique: HashSet<(&'a str, &'a str, &'a str)>,
        matches: Vec<&'a CallSymbolRef>,
    }
    impl<'a> Walk<'a> {
        fn add(&mut self, symbols: &'a [CallSymbolRef]) {
            for symbol in symbols {
                if self
                    .unique
                    .insert((&symbol.locator, &symbol.detail, &symbol.name))
                {
                    self.matches.push(symbol);
                }
            }
        }
        fn visit(&mut self, locator: &'a str, exported: &'a str, local: &str, depth: u32) {
            if (exported != "*" && local != self.call)
                || depth > 8
                || !self.seen.insert((locator, exported))
            {
                return;
            }
            if let Some(index) = self.graph.indexes.get(locator) {
                if exported == "*" {
                    if local == "*" || local == self.call {
                        if let Some(symbols) = index.visible_by_name.get(self.call) {
                            self.add(symbols);
                        }
                    }
                } else if exported == "default" {
                    self.add(&index.defaults);
                } else {
                    let mapped = self
                        .graph
                        .export_maps
                        .get(locator)
                        .and_then(|m| m.get(exported))
                        .map(String::as_str)
                        .unwrap_or(exported);
                    let pool = if index.language_python {
                        &index.all_by_name
                    } else {
                        &index.visible_by_name
                    };
                    if let Some(symbols) = pool.get(mapped) {
                        self.add(symbols);
                    }
                }
            }
            let wanted = if exported == "*" { self.call } else { exported };
            if let Some(reexports) = self.graph.reexports_by_file.get(locator) {
                for edge in reexports {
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
    }
    let mut walk = Walk {
        graph,
        call: call_name,
        seen: HashSet::new(),
        unique: HashSet::new(),
        matches: Vec::new(),
    };
    for binding in bindings {
        walk.visit(
            &binding.locator,
            &binding.exported_name,
            &binding.local_name,
            0,
        );
    }
    walk.matches
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sym(locator: &str, name: &str, detail: &str) -> CallSymbolRef {
        CallSymbolRef {
            locator: locator.to_string(),
            name: name.to_string(),
            detail: detail.to_string(),
            generated: false,
        }
    }

    fn graph_with_lib_foo() -> CallCandidateGraph {
        let mut indexes = HashMap::new();
        let mut visible = BTreeMap::new();
        visible.insert("foo".to_string(), vec![sym("lib.ts", "foo", "function")]);
        indexes.insert(
            "lib.ts".to_string(),
            FileSymbolIndexRef {
                visible_by_name: visible.clone(),
                all_by_name: visible,
                defaults: Vec::new(),
                language_python: false,
                ..FileSymbolIndexRef::default()
            },
        );
        CallCandidateGraph {
            indexes,
            export_maps: HashMap::new(),
            reexports_by_file: HashMap::new(),
        }
    }

    #[test]
    fn named_import_matches_exported_symbol() {
        let graph = graph_with_lib_foo();
        let bindings = [ImportBindingRef {
            locator: "lib.ts".to_string(),
            local_name: "foo".to_string(),
            exported_name: "foo".to_string(),
        }];
        let hits = imported_call_candidates("foo", &bindings, &graph);
        assert_eq!(
            hits,
            imported_call_candidates_borrowed("foo", bindings.iter(), &graph)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        );
        assert_eq!(hits, vec![sym("lib.ts", "foo", "function")]);
    }

    #[test]
    fn aliased_import_only_binds_its_local_name() {
        let mut indexes = HashMap::new();
        let target = sym("lib.ts", "callTool", "function");
        indexes.insert(
            "lib.ts".to_string(),
            FileSymbolIndexRef {
                visible_by_name: BTreeMap::from([("callTool".to_owned(), vec![target.clone()])]),
                all_by_name: BTreeMap::from([("callTool".to_owned(), vec![target.clone()])]),
                ..FileSymbolIndexRef::default()
            },
        );
        let graph = CallCandidateGraph {
            indexes,
            ..CallCandidateGraph::default()
        };
        let binding = ImportBindingRef {
            locator: "lib.ts".to_owned(),
            local_name: "mcpCallTool".to_owned(),
            exported_name: "callTool".to_owned(),
        };

        assert_eq!(
            imported_call_candidates("mcpCallTool", std::slice::from_ref(&binding), &graph),
            vec![target]
        );
        assert!(imported_call_candidates("callTool", &[binding], &graph).is_empty());
    }

    #[test]
    fn star_import_resolves_call_name_in_module() {
        let graph = graph_with_lib_foo();
        let bindings = [ImportBindingRef {
            locator: "lib.ts".to_string(),
            local_name: "*".to_string(),
            exported_name: "*".to_string(),
        }];
        let hits = imported_call_candidates("foo", &bindings, &graph);
        assert_eq!(
            hits,
            imported_call_candidates_borrowed("foo", bindings.iter(), &graph)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        );
        assert_eq!(hits, vec![sym("lib.ts", "foo", "function")]);
    }

    #[test]
    fn namespace_import_skips_free_calls() {
        let graph = graph_with_lib_foo();
        let bindings = [ImportBindingRef {
            locator: "lib.ts".to_string(),
            local_name: "ns".to_string(),
            exported_name: "*".to_string(),
        }];
        let hits = imported_call_candidates("foo", &bindings, &graph);
        assert_eq!(
            hits,
            imported_call_candidates_borrowed("foo", bindings.iter(), &graph)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        );
        assert!(hits.is_empty());
    }

    #[test]
    fn default_import_uses_defaults_pool() {
        let mut indexes = HashMap::new();
        indexes.insert(
            "lib.ts".to_string(),
            FileSymbolIndexRef {
                visible_by_name: BTreeMap::new(),
                all_by_name: BTreeMap::new(),
                defaults: vec![sym("lib.ts", "Main", "function")],
                language_python: false,
                ..FileSymbolIndexRef::default()
            },
        );
        let graph = CallCandidateGraph {
            indexes,
            export_maps: HashMap::new(),
            reexports_by_file: HashMap::new(),
        };
        let bindings = [ImportBindingRef {
            locator: "lib.ts".to_string(),
            local_name: "Main".to_string(),
            exported_name: "default".to_string(),
        }];
        let hits = imported_call_candidates("Main", &bindings, &graph);
        assert_eq!(hits, vec![sym("lib.ts", "Main", "function")]);
    }

    #[test]
    fn reexport_star_follows_into_source_module() {
        let mut indexes = HashMap::new();
        let mut visible = BTreeMap::new();
        visible.insert("foo".to_string(), vec![sym("src.ts", "foo", "function")]);
        indexes.insert(
            "src.ts".to_string(),
            FileSymbolIndexRef {
                visible_by_name: visible.clone(),
                all_by_name: visible,
                defaults: Vec::new(),
                language_python: false,
                ..FileSymbolIndexRef::default()
            },
        );
        indexes.insert("barrel.ts".to_string(), FileSymbolIndexRef::default());
        let mut reexports_by_file = HashMap::new();
        reexports_by_file.insert(
            "barrel.ts".to_string(),
            vec![ReexportBindingRef {
                locator: "src.ts".to_string(),
                exported_name: "*".to_string(),
                source_exported_name: "*".to_string(),
            }],
        );
        let graph = CallCandidateGraph {
            indexes,
            export_maps: HashMap::new(),
            reexports_by_file,
        };
        let bindings = [ImportBindingRef {
            locator: "barrel.ts".to_string(),
            local_name: "foo".to_string(),
            exported_name: "foo".to_string(),
        }];
        let hits = imported_call_candidates("foo", &bindings, &graph);
        assert_eq!(
            hits,
            imported_call_candidates_borrowed("foo", bindings.iter(), &graph)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        );
        assert_eq!(hits, vec![sym("src.ts", "foo", "function")]);
    }

    #[test]
    fn export_map_renames_local_symbol() {
        let mut indexes = HashMap::new();
        let mut visible = BTreeMap::new();
        visible.insert("impl".to_string(), vec![sym("lib.ts", "impl", "function")]);
        indexes.insert(
            "lib.ts".to_string(),
            FileSymbolIndexRef {
                visible_by_name: visible.clone(),
                all_by_name: visible,
                defaults: Vec::new(),
                language_python: false,
                ..FileSymbolIndexRef::default()
            },
        );
        let mut export_maps = HashMap::new();
        let mut map = HashMap::new();
        map.insert("foo".to_string(), "impl".to_string());
        export_maps.insert("lib.ts".to_string(), map);
        let graph = CallCandidateGraph {
            indexes,
            export_maps,
            reexports_by_file: HashMap::new(),
        };
        let bindings = [ImportBindingRef {
            locator: "lib.ts".to_string(),
            local_name: "foo".to_string(),
            exported_name: "foo".to_string(),
        }];
        let hits = imported_call_candidates("foo", &bindings, &graph);
        assert_eq!(
            hits,
            imported_call_candidates_borrowed("foo", bindings.iter(), &graph)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        );
        assert_eq!(hits, vec![sym("lib.ts", "impl", "function")]);
    }

    #[test]
    fn cycle_does_not_loop_forever() {
        let mut indexes = HashMap::new();
        indexes.insert("a.ts".to_string(), FileSymbolIndexRef::default());
        indexes.insert("b.ts".to_string(), FileSymbolIndexRef::default());
        let mut reexports_by_file = HashMap::new();
        reexports_by_file.insert(
            "a.ts".to_string(),
            vec![ReexportBindingRef {
                locator: "b.ts".to_string(),
                exported_name: "*".to_string(),
                source_exported_name: "*".to_string(),
            }],
        );
        reexports_by_file.insert(
            "b.ts".to_string(),
            vec![ReexportBindingRef {
                locator: "a.ts".to_string(),
                exported_name: "*".to_string(),
                source_exported_name: "*".to_string(),
            }],
        );
        let graph = CallCandidateGraph {
            indexes,
            export_maps: HashMap::new(),
            reexports_by_file,
        };
        let bindings = [ImportBindingRef {
            locator: "a.ts".to_string(),
            local_name: "foo".to_string(),
            exported_name: "foo".to_string(),
        }];
        let hits = imported_call_candidates("foo", &bindings, &graph);
        assert_eq!(
            hits,
            imported_call_candidates_borrowed("foo", bindings.iter(), &graph)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        );
        assert!(hits.is_empty());
    }
}
