//! ECMAScript re-export and import clauses (TypeScript matrix oracle parity).

use crate::extract::{matrix_structural_code_view, Language};
use crate::matrix_clause_scan::{
    dynamic_import_call_pattern, import_may_span_lines, import_pattern, import_pattern_single_line,
    reexport_combined_pattern, require_call_pattern, static_module_specifier_pattern,
    ValidatedCodeChannel,
};
use std::collections::BTreeSet;

pub const MAX_ECMASCRIPT_REEXPORT_CLAUSES: usize = 1_024;
pub const MAX_ECMASCRIPT_IMPORT_CLAUSES: usize = 1_024;
pub const MAX_ECMASCRIPT_CLAUSE_NAMES: usize = 512;
pub const MAX_ECMASCRIPT_MODULE_SPECIFIERS: usize = 4_096;
/// Wire count sentinel: moduleSpecifiers section is not authoritative (unique-cap overflow).
pub const MODULE_SPECIFIERS_OVERFLOW_SENTINEL: u32 = u32::MAX;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ModuleSpecifierList {
    /// Unique sorted; length ≤ [`MAX_ECMASCRIPT_MODULE_SPECIFIERS`].
    Complete(Vec<String>),
    /// At least one additional unique specifier existed beyond the cap.
    Overflow,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EcmascriptReexportName {
    pub exported: String,
    pub source_exported: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EcmascriptReexportClause {
    pub specifier: String,
    pub names: Vec<EcmascriptReexportName>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EcmascriptImportName {
    pub local: String,
    pub exported: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EcmascriptImportClause {
    pub specifier: String,
    pub names: Vec<EcmascriptImportName>,
}

fn node_language(language: Language) -> bool {
    matches!(language, Language::Node | Language::Unspecified)
}

fn compiler_alias_candidate(specifier: &str) -> bool {
    use crate::module_resolution::{classify_module_specifier, ModuleSpecifierClass};
    classify_module_specifier(specifier) == ModuleSpecifierClass::Package
        && !specifier.contains(':')
}

pub fn ecmascript_reexport_clauses(
    source: &str,
    language: Language,
) -> Vec<EcmascriptReexportClause> {
    if !node_language(language) {
        return Vec::new();
    }
    let code_view = matrix_structural_code_view(source, language);
    ecmascript_reexport_clauses_with_code_view(source, language, &code_view)
}

pub fn ecmascript_reexport_clauses_with_code_view(
    source: &str,
    language: Language,
    code_view: &str,
) -> Vec<EcmascriptReexportClause> {
    if !node_language(language) {
        return Vec::new();
    }
    let Some(channel) = ValidatedCodeChannel::new(source, code_view) else {
        return Vec::new();
    };
    ecmascript_reexport_clauses_with_channel(language, &channel, false)
}

pub(crate) fn ecmascript_reexport_clauses_with_channel(
    language: Language,
    channel: &ValidatedCodeChannel<'_>,
    include_compiler_aliases: bool,
) -> Vec<EcmascriptReexportClause> {
    let source = channel.source();
    if !node_language(language) {
        return Vec::new();
    }
    // Cheap reject: re-export clauses always contain these tokens.
    if !source.contains("export") || !source.contains("from") {
        return Vec::new();
    }
    // Preserve host oracle order: all star clauses (file order), then named (file order).
    let mut star_clauses = Vec::new();
    let mut named_clauses = Vec::new();
    let reexport_re = reexport_combined_pattern();
    channel.captures(reexport_re, |caps| {
        if let Some(star_spec) = caps.get(1) {
            if star_clauses.len() + named_clauses.len() >= MAX_ECMASCRIPT_REEXPORT_CLAUSES {
                return;
            }
            let specifier = star_spec.as_str();
            if !specifier.starts_with('.')
                && (!include_compiler_aliases || !compiler_alias_candidate(specifier))
            {
                return;
            }
            star_clauses.push(EcmascriptReexportClause {
                specifier: specifier.to_owned(),
                names: vec![EcmascriptReexportName {
                    exported: "*".to_owned(),
                    source_exported: "*".to_owned(),
                }],
            });
            return;
        }
        if star_clauses.len() + named_clauses.len() >= MAX_ECMASCRIPT_REEXPORT_CLAUSES {
            return;
        }
        let body = caps.get(2).map(|x| x.as_str()).unwrap_or("");
        let specifier = caps.get(3).map(|x| x.as_str()).unwrap_or("");
        if !specifier.starts_with('.')
            && (!include_compiler_aliases || !compiler_alias_candidate(specifier))
        {
            return;
        }
        let names = parse_reexport_name_list(body);
        if names.is_empty() {
            return;
        }
        named_clauses.push(EcmascriptReexportClause {
            specifier: specifier.to_owned(),
            names,
        });
    });
    let mut clauses = star_clauses;
    clauses.extend(named_clauses);
    dedupe_reexport_clauses(&mut clauses);
    clauses
}

pub fn ecmascript_import_clauses(source: &str, language: Language) -> Vec<EcmascriptImportClause> {
    if !node_language(language) {
        return Vec::new();
    }
    let code_view = matrix_structural_code_view(source, language);
    ecmascript_import_clauses_with_code_view(source, language, &code_view)
}

pub fn ecmascript_import_clauses_with_code_view(
    source: &str,
    language: Language,
    code_view: &str,
) -> Vec<EcmascriptImportClause> {
    if !node_language(language) {
        return Vec::new();
    }
    let Some(channel) = ValidatedCodeChannel::new(source, code_view) else {
        return Vec::new();
    };
    ecmascript_import_clauses_with_channel(language, &channel, false)
}

pub(crate) fn ecmascript_import_clauses_with_channel(
    language: Language,
    channel: &ValidatedCodeChannel<'_>,
    include_compiler_aliases: bool,
) -> Vec<EcmascriptImportClause> {
    let source = channel.source();
    if !node_language(language) {
        return Vec::new();
    }
    if !source.contains("import") || !source.contains("from") {
        return Vec::new();
    }
    let mut clauses = Vec::new();
    let import_re = if import_may_span_lines(source) {
        import_pattern()
    } else {
        import_pattern_single_line()
    };
    channel.captures(import_re, |caps| {
        if clauses.len() >= MAX_ECMASCRIPT_IMPORT_CLAUSES {
            return;
        }
        let clause = caps.get(1).map(|x| x.as_str()).unwrap_or("").trim();
        if clause.starts_with("type ") || clause == "type" {
            return;
        }
        let specifier = caps.get(2).map(|x| x.as_str()).unwrap_or("");
        if !specifier.starts_with('.')
            && (!include_compiler_aliases || !compiler_alias_candidate(specifier))
        {
            return;
        }
        let names = parse_import_clause_names(clause).unwrap_or_default();
        if names.is_empty() {
            return;
        }
        clauses.push(EcmascriptImportClause {
            specifier: specifier.to_owned(),
            names,
        });
    });
    clauses
}

/// Unique sorted module specifiers matching TypeScript `ecmascript-imports` scan
/// (static import/export-from + require + dynamic import; all classes, not relative-only).
///
/// Overflow is fail-closed: never return a silently truncated complete list.
pub fn ecmascript_module_specifiers(source: &str, language: Language) -> ModuleSpecifierList {
    if !node_language(language) {
        return ModuleSpecifierList::Complete(Vec::new());
    }
    let code_view = matrix_structural_code_view(source, language);
    ecmascript_module_specifiers_with_code_view(source, language, &code_view)
}

pub fn ecmascript_module_specifiers_with_code_view(
    source: &str,
    language: Language,
    code_view: &str,
) -> ModuleSpecifierList {
    ecmascript_module_specifiers_with_code_view_bounded(
        source,
        language,
        code_view,
        MAX_ECMASCRIPT_MODULE_SPECIFIERS,
    )
}

pub(crate) fn ecmascript_module_specifiers_with_code_view_bounded(
    source: &str,
    language: Language,
    code_view: &str,
    limit: usize,
) -> ModuleSpecifierList {
    if !node_language(language) {
        return ModuleSpecifierList::Complete(Vec::new());
    }
    let Some(channel) = ValidatedCodeChannel::new(source, code_view) else {
        return ModuleSpecifierList::Complete(Vec::new());
    };
    ecmascript_module_specifiers_with_channel(language, &channel, limit)
}

pub(crate) fn ecmascript_module_specifiers_with_channel<'a>(
    language: Language,
    channel: &ValidatedCodeChannel<'a>,
    limit: usize,
) -> ModuleSpecifierList {
    ecmascript_module_targets_with_channel(language, channel, limit).0
}

pub(crate) const JS_CALL_SPACE: &str = r"[\t\n\x0B\x0C\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

fn computed_literal_pattern() -> &'static regex::Regex {
    static LITERAL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    LITERAL.get_or_init(|| {
        regex::Regex::new(&format!(r#"^(?:require|import){JS_CALL_SPACE}*\({JS_CALL_SPACE}*(?:'[^'"\r\n]+'|"[^'"\r\n]+"){JS_CALL_SPACE}*\)"#)).unwrap()
    })
}

/// One call-channel traversal produces literal targets AND computed evidence.
/// Literal module matching intentionally retains Unicode word/space semantics,
/// while computed calls retain ASCII word boundaries and ECMAScript whitespace.
pub(crate) fn ecmascript_module_targets_with_channel<'a>(
    language: Language,
    channel: &ValidatedCodeChannel<'a>,
    limit: usize,
) -> (ModuleSpecifierList, bool) {
    use std::sync::OnceLock;
    if !node_language(language) {
        return (ModuleSpecifierList::Complete(Vec::new()), false);
    }
    static CALLS: OnceLock<regex::Regex> = OnceLock::new();
    static HEAD: OnceLock<regex::Regex> = OnceLock::new();
    let calls = CALLS.get_or_init(|| {
        regex::Regex::new(&format!(r#"(?P<literal>\b(?:require|import)\s*\(\s*(?:'(?P<single>[^'\r\n]+)'|"(?P<double>[^"\r\n]+)")\s*\))|(?P<head>(?-u:\b)(?:require|import){JS_CALL_SPACE}*\()"#)).unwrap()
    });
    let head = HEAD.get_or_init(|| {
        regex::Regex::new(&format!(r"^(?:require|import){JS_CALL_SPACE}*\(")).unwrap()
    });
    let mut seen = BTreeSet::new();
    let mut overflow = false;
    let mut insert = |spec: &'a str| {
        if overflow || spec.is_empty() || seen.contains(spec) {
            return;
        }
        if seen.len() >= limit {
            overflow = true;
            return;
        }
        seen.insert(spec);
    };
    channel.captures(static_module_specifier_pattern(), |caps| {
        if let Some(spec) = caps.get(1) {
            insert(spec.as_str());
        }
    });
    let mut computed = false;
    channel.captures(calls, |caps| {
        let spec = caps.name("single").or_else(|| caps.name("double"));
        if let Some(spec) = spec {
            insert(spec.as_str());
        }
        if !computed {
            let matched = caps.get(0).unwrap();
            // A literal capture already proves the complete call shape. ASCII
            // whitespace agrees between Rust and ECMAScript; avoid running two
            // anchored regexes again for this overwhelmingly common case.
            // Non-ASCII whitespace still uses the exact JS-space contract.
            if let Some(spec) = spec {
                let before = &channel.source()[matched.start()..spec.start()];
                let after = &channel.source()[spec.end()..matched.end()];
                if before.is_ascii() && after.is_ascii() {
                    let other_quote = if caps.name("single").is_some() {
                        '"'
                    } else {
                        '\''
                    };
                    computed = spec.as_str().contains(other_quote);
                    return;
                }
            }
            let start = matched.start();
            let suffix = &channel.source()[start..];
            computed = head.is_match(suffix) && !computed_literal_pattern().is_match(suffix);
        }
    });
    let list = if overflow {
        ModuleSpecifierList::Overflow
    } else {
        ModuleSpecifierList::Complete(seen.into_iter().map(str::to_owned).collect())
    };
    (list, computed)
}

#[cfg(test)]
fn module_specifiers_separate_reference<'a>(
    language: Language,
    channel: &ValidatedCodeChannel<'a>,
    limit: usize,
) -> ModuleSpecifierList {
    if !node_language(language) {
        return ModuleSpecifierList::Complete(Vec::new());
    }
    let mut seen = BTreeSet::new();
    let mut overflow = false;
    let mut insert = |spec: &'a str| {
        if overflow || spec.is_empty() {
            return;
        }
        if seen.contains(spec) {
            return;
        }
        if seen.len() >= limit {
            overflow = true;
            return;
        }
        seen.insert(spec);
    };
    channel.captures(static_module_specifier_pattern(), |caps| {
        if let Some(spec) = caps.get(1) {
            insert(spec.as_str());
        }
    });
    channel.captures(require_call_pattern(), |caps| {
        let spec = caps
            .get(1)
            .or_else(|| caps.get(2))
            .map(|m| m.as_str())
            .unwrap_or("");
        insert(spec);
    });
    channel.captures(dynamic_import_call_pattern(), |caps| {
        let spec = caps
            .get(1)
            .or_else(|| caps.get(2))
            .map(|m| m.as_str())
            .unwrap_or("");
        insert(spec);
    });
    if overflow {
        ModuleSpecifierList::Overflow
    } else {
        ModuleSpecifierList::Complete(seen.into_iter().map(str::to_owned).collect())
    }
}

/// Computed module targets are quality evidence, independent of literal-list overflow.
/// Reuses the pipeline code channel; never remasks the source.
pub fn has_computed_module_call_with_code_view(source: &str, code_view: &str) -> bool {
    let Some(channel) = ValidatedCodeChannel::new(source, code_view) else {
        return false;
    };
    has_computed_module_call_with_channel(&channel)
}

pub(crate) fn has_computed_module_call_with_channel(channel: &ValidatedCodeChannel<'_>) -> bool {
    let source = channel.source();
    use std::sync::OnceLock;
    static CALL: OnceLock<regex::Regex> = OnceLock::new();
    // ECMAScript \s includes BOM and excludes NEL; Rust's Unicode \s differs.
    const JS_SPACE: &str = r"[\t\n\x0B\x0C\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
    let call = CALL.get_or_init(|| {
        regex::Regex::new(&format!(r"(?-u:\b)(?:require|import){JS_SPACE}*\(")).unwrap()
    });
    let literal = computed_literal_pattern();
    channel.any_capture(call, |caps| {
        let start = caps.get(0).unwrap().start();
        !literal.is_match(&source[start..])
    })
}

fn dedupe_reexport_clauses(clauses: &mut Vec<EcmascriptReexportClause>) {
    let mut seen = Vec::new();
    clauses.retain(|clause| {
        let key = (
            clause.specifier.clone(),
            clause
                .names
                .iter()
                .map(|n| (n.exported.clone(), n.source_exported.clone()))
                .collect::<Vec<_>>(),
        );
        if seen.contains(&key) {
            return false;
        }
        seen.push(key);
        true
    });
}

fn parse_import_clause_names(clause: &str) -> Option<Vec<EcmascriptImportName>> {
    let mut names = Vec::new();
    if let Some(ns) = clause.strip_prefix("* as ") {
        let local = parse_ident(ns.trim())?;
        names.push(EcmascriptImportName {
            local,
            exported: "*".to_owned(),
        });
        return Some(names);
    }
    if let Some((default_name, named_inner)) = split_default_and_named(clause) {
        names.push(EcmascriptImportName {
            local: default_name,
            exported: "default".to_owned(),
        });
        names.extend(parse_import_name_list(&named_inner));
        return Some(names);
    }
    if clause.starts_with('{') {
        let inner = clause.trim_start_matches('{').trim_end_matches('}');
        names.extend(parse_import_name_list(inner));
        return Some(names);
    }
    if let Some(default_only) = parse_ident(clause) {
        names.push(EcmascriptImportName {
            local: default_only,
            exported: "default".to_owned(),
        });
        return Some(names);
    }
    None
}

fn split_default_and_named(clause: &str) -> Option<(String, String)> {
    let comma = clause.find(',')?;
    let default_part = clause.get(..comma)?.trim();
    let named_part = clause.get(comma + 1..)?.trim();
    if !named_part.starts_with('{') {
        return None;
    }
    let default_name = parse_ident(default_part)?;
    let inner = named_part.trim_start_matches('{').trim_end_matches('}');
    Some((default_name, inner.to_owned()))
}

fn parse_import_name_list(inner: &str) -> Vec<EcmascriptImportName> {
    let mut names = Vec::new();
    for part in inner.split(',') {
        if names.len() >= MAX_ECMASCRIPT_CLAUSE_NAMES {
            break;
        }
        let item = part.trim();
        if item.is_empty() || item.starts_with("type ") {
            continue;
        }
        if let Some((exported, local)) = parse_as_alias(item) {
            names.push(EcmascriptImportName { local, exported });
            continue;
        }
        if let Some(name) = parse_ident(item) {
            names.push(EcmascriptImportName {
                local: name.clone(),
                exported: name,
            });
        }
    }
    names
}

fn parse_reexport_name_list(body: &str) -> Vec<EcmascriptReexportName> {
    let mut names = Vec::new();
    for part in body.split(',') {
        if names.len() >= MAX_ECMASCRIPT_CLAUSE_NAMES {
            break;
        }
        let item = part.trim();
        if item.is_empty() || item.starts_with("type ") {
            continue;
        }
        if let Some((source_exported, exported)) = parse_as_alias(item) {
            names.push(EcmascriptReexportName {
                exported,
                source_exported,
            });
            continue;
        }
        if let Some(name) = parse_ident(item) {
            names.push(EcmascriptReexportName {
                exported: name.clone(),
                source_exported: name,
            });
        }
    }
    names
}

fn parse_as_alias(item: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = item.split_whitespace().collect();
    if parts.len() == 3 && parts[1] == "as" {
        let left = parse_ident(parts[0])?;
        let right = parse_ident(parts[2])?;
        return Some((left, right));
    }
    None
}

fn parse_ident(value: &str) -> Option<String> {
    let value = value.trim();
    let mut chars = value.chars();
    let first = chars.next()?;
    if !matches!(first, 'A'..='Z' | 'a'..='z' | '_' | '$') {
        return None;
    }
    if chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$') {
        Some(value.to_owned())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn combined_module_scan_matches_separate_contracts() {
        let mut cases: Vec<String> = [
            "import a from 'a'; export { a } from 'b'; require('c'); import('d');",
            "require(import('inner')); require(name); import('pkg', opts);",
            "const s = \"require('decoy')\"; // import(name)\nimport('real');",
            "const s = `text ${require('inside')}`; require('outside');",
            "require('a\"b'); import(\"a'b\"); require('');",
            "érequire('hidden'); xrequire('hidden'); require('seen');",
            "export * from 'same'; require('same'); import('same');",
            "// 🎉\r\n import('x'); require(argument);",
        ]
        .iter()
        .map(|source| source.to_string())
        .collect();
        for space in [
            "", " ", "\t", "\n", "\r\n", "\u{0085}", "\u{feff}", "\u{00a0}", "\u{2028}",
        ] {
            for keyword in ["require", "import"] {
                for prefix in ["", "é", "x", ".", "\"", "// "] {
                    cases.push(format!(
                        "{prefix}{keyword}{space}('pkg');\n{keyword}{space}(name);"
                    ));
                }
            }
        }
        for source in cases {
            let view = matrix_structural_code_view(&source, Language::Node);
            let channel = ValidatedCodeChannel::new(&source, &view).unwrap();
            for limit in [0, 1, 2, 4096] {
                let expected = (
                    module_specifiers_separate_reference(Language::Node, &channel, limit),
                    has_computed_module_call_with_channel(&channel),
                );
                assert_eq!(
                    ecmascript_module_targets_with_channel(Language::Node, &channel, limit),
                    expected,
                    "limit={limit}, source={source:?}"
                );
            }
        }
    }

    #[test]
    #[ignore = "explicit alternating release-mode module-channel microbenchmark"]
    fn benchmark_combined_module_channel() {
        use std::{hint::black_box, time::Instant};
        let source =
            "import a from './a'; export { a } from './a'; require('pkg'); import('other');\n"
                .repeat(1000);
        let view = matrix_structural_code_view(&source, Language::Node);
        let channel = ValidatedCodeChannel::new(&source, &view).unwrap();
        let mut old = Vec::new();
        let mut shared = Vec::new();
        for round in 0..20 {
            for new in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let start = Instant::now();
                let result = if new {
                    ecmascript_module_targets_with_channel(Language::Node, &channel, 4096)
                } else {
                    (
                        module_specifiers_separate_reference(Language::Node, &channel, 4096),
                        has_computed_module_call_with_channel(&channel),
                    )
                };
                black_box(result);
                let elapsed = start.elapsed().as_nanos();
                if new {
                    shared.push(elapsed);
                } else {
                    old.push(elapsed);
                }
            }
        }
        old.sort_unstable();
        shared.sort_unstable();
        eprintln!(
            "module_scan_separate_ns={} combined_ns={}",
            old[10], shared[10]
        );
    }

    #[test]
    #[ignore = "controlled shared-channel CPU measurement; not product wall evidence"]
    fn shared_channel_cpu_measurement() {
        let source="const s = \"🎉\"; import('literal');\nimport {x} from './dep';\nexport {x} from './peer';\nrequire(target);\n".repeat(1000);
        let view = matrix_structural_code_view(&source, Language::Node);
        let run = |shared: bool| {
            if shared {
                let channel = ValidatedCodeChannel::new(&source, &view).unwrap();
                (
                    ecmascript_import_clauses_with_channel(Language::Node, &channel, false),
                    ecmascript_reexport_clauses_with_channel(Language::Node, &channel, false),
                    ecmascript_module_specifiers_with_channel(Language::Node, &channel, 4096),
                    has_computed_module_call_with_channel(&channel),
                )
            } else {
                (
                    ecmascript_import_clauses_with_code_view(&source, Language::Node, &view),
                    ecmascript_reexport_clauses_with_code_view(&source, Language::Node, &view),
                    ecmascript_module_specifiers_with_code_view(&source, Language::Node, &view),
                    has_computed_module_call_with_code_view(&source, &view),
                )
            }
        };
        assert_eq!(run(false), run(true));
        let mut old = Vec::new();
        let mut new = Vec::new();
        for round in 0..20 {
            for shared in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let start = std::time::Instant::now();
                std::hint::black_box(run(shared));
                if shared {
                    new.push(start.elapsed().as_nanos());
                } else {
                    old.push(start.elapsed().as_nanos());
                }
            }
        }
        old.sort_unstable();
        new.sort_unstable();
        println!(
            "shared_channel_cpu_ns separate={} shared={}",
            old[10], new[10]
        );
    }

    #[test]
    fn shared_channel_matches_public_boundaries_and_computed_evidence() {
        let source = "const s = \"🎉 import x from './fake'\";\nimport {x} from './dep';\nexport {x} from './peer';\nrequire(target); import('literal');";
        let view = matrix_structural_code_view(source, Language::Node);
        let channel = ValidatedCodeChannel::new(source, &view).unwrap();
        assert_eq!(
            ecmascript_import_clauses_with_channel(Language::Node, &channel, false),
            ecmascript_import_clauses_with_code_view(source, Language::Node, &view)
        );
        assert_eq!(
            ecmascript_reexport_clauses_with_channel(Language::Node, &channel, false),
            ecmascript_reexport_clauses_with_code_view(source, Language::Node, &view)
        );
        assert_eq!(
            ecmascript_module_specifiers_with_channel(Language::Node, &channel, 4096),
            ecmascript_module_specifiers_with_code_view(source, Language::Node, &view)
        );
        assert!(has_computed_module_call_with_channel(&channel));
        assert!(ValidatedCodeChannel::new(source, "short").is_none());
    }

    use super::*;

    #[test]
    fn computed_module_calls_preserve_masked_channel_and_literal_semantics() {
        for (source, expected) in [
            ("require('pkg'); import(\"other\");", false),
            ("require(name);", true),
            ("require\u{feff}(name);", true),
            ("require\u{0085}(name);", false),
            ("import(`pkg`);", true),
            ("// import(name)\nconst s = 'require(name)';", false),
            ("const emoji = '🎉'; import(name);", true),
            ("require('');", true),
            ("import('pkg', options);", true),
        ] {
            let view = matrix_structural_code_view(source, Language::Node);
            assert_eq!(
                has_computed_module_call_with_code_view(source, &view),
                expected,
                "{source}"
            );
        }
    }

    #[test]
    fn side_effect_import_does_not_swallow_following_multiline_binding() {
        for side_effect in ["import 'styles.css';\n", "import 'styles.css'\n"] {
            let source =
                format!("{side_effect}import {{\n useConfig as config\n}} from './context';\n");
            let clauses = ecmascript_import_clauses(&source, Language::Node);
            assert_eq!(clauses.len(), 1);
            assert_eq!(clauses[0].specifier, "./context");
            assert_eq!(clauses[0].names[0].local, "config");
            assert_eq!(clauses[0].names[0].exported, "useConfig");
        }
    }

    #[test]
    fn reexport_star_and_named() {
        let source = "export * from './all.js';\nexport { a as b } from './mod.js';\n";
        let clauses = ecmascript_reexport_clauses(source, Language::Node);
        assert_eq!(clauses.len(), 2);
        assert_eq!(clauses[0].specifier, "./all.js");
        assert_eq!(clauses[1].names[0].exported, "b");
    }

    #[test]
    fn unicode_in_masked_comment_preserves_following_import_channel() {
        let source = "// masked emoji 🎉\nimport { localCall } from './local.js';\n";
        let clauses = ecmascript_import_clauses(source, Language::Node);
        assert_eq!(clauses.len(), 1);
        assert_eq!(clauses[0].specifier, "./local.js");
        assert_eq!(clauses[0].names[0].local, "localCall");
    }

    #[test]
    fn multiline_import_still_binds_relative_names() {
        let source = "import {\n first,\n second\n} from './dep';\n";
        assert!(crate::matrix_clause_scan::import_may_span_lines(source));
        let clauses = ecmascript_import_clauses(source, Language::Node);
        assert_eq!(clauses.len(), 1);
        assert_eq!(clauses[0].specifier, "./dep");
        assert_eq!(clauses[0].names.len(), 2);
    }

    #[test]
    fn single_line_import_uses_fast_path() {
        let source = "import { a } from './x.js';\nimport pkg from 'react';\n";
        assert!(!crate::matrix_clause_scan::import_may_span_lines(source));
        let clauses = ecmascript_import_clauses(source, Language::Node);
        assert_eq!(clauses.len(), 1);
        assert_eq!(clauses[0].specifier, "./x.js");
    }

    #[test]
    fn module_specifiers_include_package_require_and_dynamic() {
        let source = r#"
import 'side-effect';
import { a } from './local.js';
export { b } from 'pkg-export';
const x = require('lodash');
const y = import('./dyn.js');
"#;
        let ModuleSpecifierList::Complete(specs) =
            ecmascript_module_specifiers(source, Language::Node)
        else {
            panic!("expected complete");
        };
        assert_eq!(
            specs,
            vec![
                "./dyn.js".to_owned(),
                "./local.js".to_owned(),
                "lodash".to_owned(),
                "pkg-export".to_owned(),
                "side-effect".to_owned(),
            ]
        );
    }

    #[test]
    fn module_specifiers_skip_masked_string_channel() {
        let source =
            "const s = \"import { a } from './nope.js';\";\nimport { b } from './yes.js';\n";
        let ModuleSpecifierList::Complete(specs) =
            ecmascript_module_specifiers(source, Language::Node)
        else {
            panic!("expected complete");
        };
        assert_eq!(specs, vec!["./yes.js".to_owned()]);
    }

    #[test]
    fn module_specifiers_overflow_is_not_silently_truncated() {
        let mut source = String::new();
        for index in 0..MAX_ECMASCRIPT_MODULE_SPECIFIERS {
            source.push_str(&format!("import 'pkg-{index}';\n"));
        }
        let ModuleSpecifierList::Complete(at_cap) =
            ecmascript_module_specifiers(&source, Language::Node)
        else {
            panic!("4096 unique must be complete");
        };
        assert_eq!(at_cap.len(), MAX_ECMASCRIPT_MODULE_SPECIFIERS);

        source.push_str(&format!(
            "import 'pkg-{}';\n",
            MAX_ECMASCRIPT_MODULE_SPECIFIERS
        ));
        assert_eq!(
            ecmascript_module_specifiers(&source, Language::Node),
            ModuleSpecifierList::Overflow
        );
    }

    #[test]
    fn module_specifiers_duplicates_do_not_trip_overflow() {
        let mut source = String::new();
        for index in 0..MAX_ECMASCRIPT_MODULE_SPECIFIERS {
            source.push_str(&format!("import 'pkg-{index}';\n"));
        }
        // Repeats of already-seen unique names must not overflow.
        source.push_str("import 'pkg-0';\nimport 'pkg-1';\n");
        let ModuleSpecifierList::Complete(specs) =
            ecmascript_module_specifiers(&source, Language::Node)
        else {
            panic!("duplicates under the unique cap must stay complete");
        };
        assert_eq!(specs.len(), MAX_ECMASCRIPT_MODULE_SPECIFIERS);
    }
}
