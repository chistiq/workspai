//! Host-facing projection flags derived once in Rust so TypeScript does not
//! re-scan source for visibility, default-export, or call-site lookbehinds.

use crate::extract::{Declaration, Language};
use crate::structural_source::CallSiteRecord;
use std::collections::HashSet;

pub const DECL_FLAG_VISIBLE: u32 = 1;
pub const DECL_FLAG_DEFAULT_EXPORT: u32 = 2;

pub const CALL_FLAG_EXCLUDE_KEYWORD: u32 = 1;
pub const CALL_FLAG_EXCLUDE_CTOR: u32 = 2;
pub const CALL_FLAG_IS_MEMBER: u32 = 4;

const DECLARATION_KEYWORD_LOOKBEHIND: u32 = 96;
const CONSTRUCTOR_LOOKBEHIND: u32 = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectedCallSite<'a> {
    pub site: &'a CallSiteRecord,
    pub flags: u32,
    pub receiver: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectedDeclaration<'a> {
    pub declaration: &'a Declaration,
    pub flags: u32,
}

pub fn project_declarations<'a>(
    source: &str,
    language: Language,
    declarations: &'a [Declaration],
    export_pairs: &[(String, String)],
    python_all: Option<&[String]>,
) -> Vec<ProjectedDeclaration<'a>> {
    if declarations.is_empty() {
        return Vec::new();
    }
    let lines = source_lines(source);
    // Large export maps otherwise cost declarations × export pairs comparisons.
    // Borrow local names; small maps retain the cheap linear path.
    let exported_locals: Option<HashSet<&str>> =
        if matches!(language, Language::Node | Language::Unspecified) && export_pairs.len() >= 16 {
            Some(
                export_pairs
                    .iter()
                    .map(|(_, local)| local.as_str())
                    .collect(),
            )
        } else {
            None
        };
    let mut out = Vec::with_capacity(declarations.len());
    for decl in declarations {
        let mut flags = 0u32;
        let visible = if let Some(locals) = &exported_locals {
            line_starts_with_export(line_at(&lines, decl.line))
                || locals.contains(decl.name.as_str())
        } else {
            is_visible_outside_file(decl, language, &lines, export_pairs, python_all)
        };
        if visible {
            flags |= DECL_FLAG_VISIBLE;
        }
        if is_direct_default_export(decl, &lines) {
            flags |= DECL_FLAG_DEFAULT_EXPORT;
        }
        out.push(ProjectedDeclaration {
            declaration: decl,
            flags,
        });
    }
    // Match TS defaultExportSymbols: if no direct `export default` on a decl line,
    // resolve `export default Name` to symbols with that name.
    if !out
        .iter()
        .any(|entry| entry.flags & DECL_FLAG_DEFAULT_EXPORT != 0)
    {
        if let Some(name) = default_export_identifier(&lines) {
            for entry in &mut out {
                if entry.declaration.name == name {
                    entry.flags |= DECL_FLAG_DEFAULT_EXPORT;
                }
            }
        }
    }
    out
}

#[cfg(test)]
fn project_declarations_reference<'a>(
    source: &str,
    language: Language,
    declarations: &'a [Declaration],
    export_pairs: &[(String, String)],
    python_all: Option<&[String]>,
) -> Vec<ProjectedDeclaration<'a>> {
    let lines = source_lines(source);
    let mut out = Vec::with_capacity(declarations.len());
    for decl in declarations {
        let mut flags = 0u32;
        if is_visible_outside_file(decl, language, &lines, export_pairs, python_all) {
            flags |= DECL_FLAG_VISIBLE;
        }
        if is_direct_default_export(decl, &lines) {
            flags |= DECL_FLAG_DEFAULT_EXPORT;
        }
        out.push(ProjectedDeclaration {
            declaration: decl,
            flags,
        });
    }
    // Match TS defaultExportSymbols: if no direct `export default` on a decl line,
    // resolve `export default Name` to symbols with that name.
    if !out
        .iter()
        .any(|entry| entry.flags & DECL_FLAG_DEFAULT_EXPORT != 0)
    {
        if let Some(name) = default_export_identifier(&lines) {
            for entry in &mut out {
                if entry.declaration.name == name {
                    entry.flags |= DECL_FLAG_DEFAULT_EXPORT;
                }
            }
        }
    }
    out
}

pub fn project_call_sites<'a>(
    source: &str,
    sites: &'a [CallSiteRecord],
) -> Vec<ProjectedCallSite<'a>> {
    if sites.is_empty() {
        return Vec::new();
    }
    let index = Utf16Index::new(source);
    let mut out = Vec::with_capacity(sites.len());
    for site in sites {
        let mut flags = 0u32;
        if is_keyword_declaration_name(&index, site.index) {
            flags |= CALL_FLAG_EXCLUDE_KEYWORD;
        }
        if is_constructor_call(&index, site.index) {
            flags |= CALL_FLAG_EXCLUDE_CTOR;
        }
        let mut receiver = None;
        if let Some(dot) = member_dot_unit(&index, site.index) {
            flags |= CALL_FLAG_IS_MEMBER;
            receiver = receiver_before_dot(&index, dot);
        }
        out.push(ProjectedCallSite {
            site,
            flags,
            receiver,
        });
    }
    out
}

struct Utf16Index<'a> {
    source: &'a str,
    /// byte offset for each UTF-16 code unit boundary (len = utf16_len + 1).
    /// Empty when `ascii` — UTF-16 units equal bytes.
    byte_at_unit: Vec<usize>,
    ascii: bool,
}

impl<'a> Utf16Index<'a> {
    fn new(source: &'a str) -> Self {
        if source.is_ascii() {
            return Self {
                source,
                byte_at_unit: Vec::new(),
                ascii: true,
            };
        }
        let mut byte_at_unit = Vec::with_capacity(source.len() + 1);
        byte_at_unit.push(0);
        for (byte_idx, ch) in source.char_indices() {
            let width = ch.len_utf16();
            let next = byte_idx + ch.len_utf8();
            for _ in 0..width {
                byte_at_unit.push(next);
            }
        }
        Self {
            source,
            byte_at_unit,
            ascii: false,
        }
    }

    fn prefix_before(&self, utf16_index: u32, max_units: u32) -> &str {
        if self.ascii {
            let end = (utf16_index as usize).min(self.source.len());
            let start = if max_units == 0 || end as u32 <= max_units {
                0
            } else {
                end - max_units as usize
            };
            return &self.source[start..end];
        }
        let end_unit = utf16_index as usize;
        if end_unit == 0 || self.byte_at_unit.is_empty() {
            return "";
        }
        let end_unit = end_unit.min(self.byte_at_unit.len() - 1);
        let start_unit = if max_units == 0 || end_unit as u32 <= max_units {
            0
        } else {
            end_unit - max_units as usize
        };
        let start_byte = self.byte_at_unit[start_unit];
        let end_byte = self.byte_at_unit[end_unit];
        &self.source[start_byte..end_byte]
    }
}

fn is_keyword_declaration_name(index: &Utf16Index<'_>, utf16_index: u32) -> bool {
    keyword_declaration_in_window(index.prefix_before(utf16_index, DECLARATION_KEYWORD_LOOKBEHIND))
}

fn trim_js_whitespace_end(input: &str) -> &str {
    input.trim_end_matches(|ch| {
        matches!(
            ch,
            '\t' | '\n'
                | '\r'
                | '\u{000b}'
                | '\u{000c}'
                | ' '
                | '\u{00a0}'
                | '\u{1680}'
                | '\u{2000}'
                ..='\u{200a}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202f}'
                    | '\u{205f}'
                    | '\u{3000}'
                    | '\u{feff}'
        )
    })
}

fn keyword_declaration_in_window(window: &str) -> bool {
    let trimmed = trim_js_whitespace_end(window);
    // The TS regex may begin at the keyword boundary itself. Qualifiers such
    // as `pub` must not turn `pub fn name(` into a call to `name`.
    trimmed.len() < window.len()
        && ["function", "def", "func", "fun", "fn"]
            .iter()
            .any(|keyword| ends_with_token(trimmed, keyword))
}

fn is_constructor_call(index: &Utf16Index<'_>, utf16_index: u32) -> bool {
    let window = index.prefix_before(utf16_index, CONSTRUCTOR_LOOKBEHIND);
    let trimmed = trim_js_whitespace_end(window);
    trimmed.len() < window.len() && ends_with_token(trimmed, "new")
}

#[allow(dead_code)]
fn is_member_call(index: &Utf16Index<'_>, utf16_index: u32) -> bool {
    member_dot_unit(index, utf16_index).is_some()
}

#[allow(dead_code)]
fn member_receiver(index: &Utf16Index<'_>, utf16_index: u32) -> Option<String> {
    let dot = member_dot_unit(index, utf16_index)?;
    receiver_before_dot(index, dot)
}

fn receiver_before_dot(index: &Utf16Index<'_>, dot: u32) -> Option<String> {
    let prefix = index.prefix_before(dot, u32::MAX);
    let bytes = prefix.as_bytes();
    let mut cursor = bytes.len();
    while cursor > 0 && matches!(bytes[cursor - 1], b' ' | b'\t') {
        cursor -= 1;
    }
    if cursor > 0 && bytes[cursor - 1] == b'?' {
        cursor -= 1;
        while cursor > 0 && matches!(bytes[cursor - 1], b' ' | b'\t') {
            cursor -= 1;
        }
    }
    let end = cursor;
    while cursor > 0 && is_ident_byte(bytes[cursor - 1]) {
        cursor -= 1;
    }
    if cursor == end {
        return None;
    }
    let name = &prefix[cursor..end];
    if name.is_empty() {
        None
    } else {
        Some(name.to_owned())
    }
}

fn member_dot_unit(index: &Utf16Index<'_>, utf16_index: u32) -> Option<u32> {
    if utf16_index == 0 {
        return None;
    }
    let prefix = index.prefix_before(utf16_index, u32::MAX);
    let bytes = prefix.as_bytes();
    let mut cursor = bytes.len();
    while cursor > 0 && matches!(bytes[cursor - 1], b' ' | b'\t') {
        cursor -= 1;
    }
    if cursor == 0 || bytes[cursor - 1] != b'.' {
        return None;
    }
    let after = &prefix[cursor..];
    let after_units: u32 = after.chars().map(|ch| ch.len_utf16() as u32).sum();
    Some(utf16_index.saturating_sub(after_units + 1))
}

pub fn parse_python_all_names(code_view: &str) -> Vec<String> {
    // Mirror TS parseMatrixPythonAllNames on a masked view.
    let bytes = code_view.as_bytes();
    let mut names = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let rest = &code_view[index..];
        let Some(rel) = find_python_all_assignment(rest) else {
            break;
        };
        let abs = index + rel;
        if let Some(body) = python_all_collection_body(&code_view[abs..]) {
            for name in quoted_identifiers(body) {
                if !names.iter().any(|existing| existing == &name) {
                    names.push(name);
                }
            }
        }
        // The matched ASCII token ends at a UTF-8 boundary. Do not walk or
        // repeatedly rescan the unmatched suffix one byte at a time.
        index = abs + "__all__".len();
    }
    names
}

fn source_lines(source: &str) -> Vec<&str> {
    // Byte delimiter search avoids decoding every Unicode scalar just to find LF.
    let mut lines: Vec<_> = source.split('\n').collect();
    let terminated = lines.len() - 1;
    for line in &mut lines[..terminated] {
        if let Some(without_cr) = line.strip_suffix('\r') {
            *line = without_cr;
        }
    }
    lines
}

fn is_visible_outside_file(
    symbol: &Declaration,
    language: Language,
    lines: &[&str],
    export_pairs: &[(String, String)],
    python_all: Option<&[String]>,
) -> bool {
    match language {
        Language::Go => symbol
            .name
            .chars()
            .next()
            .map(|ch| ch.is_uppercase())
            .unwrap_or(false),
        Language::Python => {
            if let Some(all) = python_all {
                return all.iter().any(|name| name == &symbol.name);
            }
            !symbol.name.starts_with('_')
        }
        Language::Node | Language::Unspecified => {
            let line = line_at(lines, symbol.line);
            if line_starts_with_export(line) {
                return true;
            }
            export_pairs.iter().any(|(_, local)| local == &symbol.name)
        }
        Language::Rust => {
            let line = line_at(lines, symbol.line);
            trimmed_starts_with_pub(line)
        }
        Language::Java | Language::Kotlin | Language::Dotnet => {
            let line = line_at(lines, symbol.line);
            !contains_word(line, "private")
        }
        _ => true,
    }
}

fn is_direct_default_export(symbol: &Declaration, lines: &[&str]) -> bool {
    let line = line_at(lines, symbol.line);
    trimmed_starts_with(line, "export") && contains_word_after_export_default(line)
}

fn default_export_identifier(lines: &[&str]) -> Option<String> {
    for line in lines {
        let trimmed = trim_start_spaces(line);
        let Some(rest) = strip_js_keyword_prefix(trimmed, "export") else {
            continue;
        };
        let Some(rest) = strip_js_keyword_prefix(trim_start_spaces(rest), "default") else {
            continue;
        };
        let rest = trim_start_spaces(rest);
        // Skip anonymous declaration forms only:
        //   export default function …
        //   export default class …
        //   export default async function …
        // Bare `export default async;` remains a valid identifier binding.
        if is_js_keyword_token(rest, "function") || is_js_keyword_token(rest, "class") {
            continue;
        }
        if is_js_keyword_token(rest, "async") {
            let after_async = trim_start_spaces(&rest["async".len()..]);
            if is_js_keyword_token(after_async, "function")
                || is_js_keyword_token(after_async, "class")
            {
                continue;
            }
        }
        if let Some(name) = take_js_ident(rest) {
            if !name.is_empty() {
                return Some(name.to_owned());
            }
        }
    }
    None
}

/// Strip `keyword` only when it is a full JS identifier token (word boundary).
fn strip_js_keyword_prefix<'a>(input: &'a str, keyword: &str) -> Option<&'a str> {
    if !is_js_keyword_token(input, keyword) {
        return None;
    }
    Some(&input[keyword.len()..])
}

fn is_js_keyword_token(input: &str, keyword: &str) -> bool {
    if !input.starts_with(keyword) {
        return false;
    }
    match input.as_bytes().get(keyword.len()) {
        None => true,
        Some(byte) => !is_ident_byte(*byte),
    }
}

fn line_at<'a>(lines: &[&'a str], line: u32) -> &'a str {
    let index = line.saturating_sub(1) as usize;
    lines.get(index).copied().unwrap_or("")
}

fn line_starts_with_export(line: &str) -> bool {
    trimmed_starts_with(line, "export")
}

fn trimmed_starts_with_pub(line: &str) -> bool {
    let trimmed = trim_start_spaces(line);
    trimmed.starts_with("pub")
        && trimmed
            .as_bytes()
            .get(3)
            .map(|b| b.is_ascii_whitespace() || *b == b'(')
            .unwrap_or(false)
}

fn trimmed_starts_with(line: &str, token: &str) -> bool {
    trim_start_spaces(line).starts_with(token)
}

fn trim_start_spaces(line: &str) -> &str {
    line.trim_start_matches(|ch: char| ch == ' ' || ch == '\t')
}

fn contains_word(line: &str, word: &str) -> bool {
    let bytes = line.as_bytes();
    let needle = word.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    for start in 0..=bytes.len() - needle.len() {
        if &bytes[start..start + needle.len()] != needle {
            continue;
        }
        let before_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
        let after = start + needle.len();
        let after_ok = after >= bytes.len() || !is_ident_byte(bytes[after]);
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

fn contains_word_after_export_default(line: &str) -> bool {
    let trimmed = trim_start_spaces(line);
    let Some(rest) = strip_js_keyword_prefix(trimmed, "export") else {
        return false;
    };
    is_js_keyword_token(trim_start_spaces(rest), "default")
}

fn take_js_ident(input: &str) -> Option<&str> {
    let mut chars = input.char_indices();
    let (start, first) = chars.next()?;
    if !(first == '_' || first == '$' || first.is_ascii_alphabetic()) {
        return None;
    }
    let mut end = start + first.len_utf8();
    for (idx, ch) in chars {
        if ch == '_' || ch == '$' || ch.is_ascii_alphanumeric() {
            end = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    Some(&input[start..end])
}

fn is_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

fn ends_with_token(input: &str, token: &str) -> bool {
    input.ends_with(token)
        && (input.len() == token.len()
            || !is_ident_byte(input.as_bytes()[input.len() - token.len() - 1]))
}

fn find_python_all_assignment(rest: &str) -> Option<usize> {
    let bytes = rest.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        // optional leading whitespace on a logical line start is handled by caller scan
        if bytes[i..].starts_with(b"__all__") {
            let mut j = i + 7;
            while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'=' {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn python_all_collection_body(from_assignment: &str) -> Option<&str> {
    let eq = from_assignment.find('=')?;
    let mut cursor = eq + 1;
    let bytes = from_assignment.as_bytes();
    while cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'\t') {
        cursor += 1;
    }
    let open = *bytes.get(cursor)?;
    let close = match open {
        b'[' => b']',
        b'(' => b')',
        _ => return None,
    };
    cursor += 1;
    let start = cursor;
    while cursor < bytes.len() {
        if bytes[cursor] == close {
            return Some(&from_assignment[start..cursor]);
        }
        cursor += 1;
    }
    None
}

fn quoted_identifiers(body: &str) -> Vec<String> {
    let mut names = Vec::new();
    let bytes = body.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let quote = bytes[i];
        if quote == b'\'' || quote == b'"' {
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            if i < bytes.len() {
                let name = &body[start..i];
                if is_python_ident(name) {
                    names.push(name.to_owned());
                }
                i += 1;
                continue;
            }
        }
        i += 1;
    }
    names
}

fn is_python_ident(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(ch) if ch == '_' || ch.is_ascii_alphabetic() => {}
        _ => return false,
    }
    chars.all(|ch| ch == '_' || ch.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    #[test]
    fn byte_line_split_preserves_crlf_unicode_and_unterminated_cr() {
        assert_eq!(source_lines(""), vec![""]);
        assert_eq!(source_lines("🎉\r\n\r\n終\r"), vec!["🎉", "", "終\r"]);
        assert_eq!(source_lines("a\n"), vec!["a", ""]);
    }

    #[test]
    fn indexed_export_visibility_matches_linear_projection() {
        let source = "export function direct() {}\nfunction hidden() {}\n";
        let mut declarations = vec![
            Declaration {
                name: "direct".into(),
                kind: crate::extract::DeclarationKind::Function,
                line: 1,
            },
            Declaration {
                name: "hidden".into(),
                kind: crate::extract::DeclarationKind::Function,
                line: 2,
            },
        ];
        let mut pairs = Vec::new();
        for i in 0..1000 {
            declarations.push(Declaration {
                name: format!("symbol{i}"),
                kind: crate::extract::DeclarationKind::Function,
                line: 2,
            });
            if i % 2 == 0 {
                pairs.push((format!("alias{i}"), format!("symbol{i}")));
            }
        }
        pairs.push(("duplicate".into(), "symbol0".into()));
        for language in [
            Language::Node,
            Language::Unspecified,
            Language::Python,
            Language::Rust,
        ] {
            for count in [0, 15, 16, pairs.len()] {
                let actual =
                    project_declarations(source, language, &declarations, &pairs[..count], None);
                let expected = project_declarations_reference(
                    source,
                    language,
                    &declarations,
                    &pairs[..count],
                    None,
                );
                assert_eq!(
                    actual.iter().map(|e| e.flags).collect::<Vec<_>>(),
                    expected.iter().map(|e| e.flags).collect::<Vec<_>>()
                );
            }
        }
    }

    #[test]
    #[ignore = "controlled export projection CPU measurement, not product speedup"]
    fn indexed_projection_cpu_measurement() {
        let source = "function local() {}\n";
        let declarations: Vec<_> = (0..2000)
            .map(|i| Declaration {
                name: format!("symbol{i}"),
                kind: crate::extract::DeclarationKind::Function,
                line: 1,
            })
            .collect();
        let pairs: Vec<_> = (0..2000)
            .map(|i| (format!("export{i}"), format!("symbol{i}")))
            .collect();
        let mut old = Vec::new();
        let mut new = Vec::new();
        for round in 0..20 {
            for optimized in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let start = std::time::Instant::now();
                if optimized {
                    std::hint::black_box(project_declarations(
                        source,
                        Language::Node,
                        &declarations,
                        &pairs,
                        None,
                    ));
                } else {
                    std::hint::black_box(project_declarations_reference(
                        source,
                        Language::Node,
                        &declarations,
                        &pairs,
                        None,
                    ));
                }
                if optimized {
                    new.push(start.elapsed().as_nanos());
                } else {
                    old.push(start.elapsed().as_nanos());
                }
            }
        }
        old.sort_unstable();
        new.sort_unstable();
        println!(
            "export_projection_cpu_ns reference={} optimized={}",
            old[10], new[10]
        );
    }

    use super::*;
    use crate::extract::DeclarationKind;

    #[test]
    fn keyword_projection_matches_suffix_regex_with_qualifiers_and_whitespace() {
        for prefix in [
            "pub fn ",
            "pub async fn ",
            "unsafe fn ",
            "async function\n",
            "def\u{00a0}",
            "func\r\n",
            "fun\u{feff}",
        ] {
            assert!(keyword_declaration_in_window(prefix), "{prefix:?}");
        }
        for prefix in ["xfn ", "$fn ", "function", "def\u{0085}"] {
            assert!(!keyword_declaration_in_window(prefix), "{prefix:?}");
        }
        let source = "new\u{00a0}Thing()";
        let index = Utf16Index::new(source);
        assert!(is_constructor_call(&index, 4));
    }

    #[test]
    fn python_all_scan_does_not_slice_inside_utf8() {
        assert!(parse_python_all_names("value = 'é🎉'\n").is_empty());
        assert_eq!(
            parse_python_all_names("# é🎉\n__all__ = ['run']\n"),
            ["run"]
        );
    }

    #[test]
    fn node_export_line_and_map_visibility() {
        let source = "export function alpha() {}\nfunction beta() {}\nexport { beta }\n";
        let decls = vec![
            Declaration {
                name: "alpha".into(),
                kind: DeclarationKind::Function,
                line: 1,
            },
            Declaration {
                name: "beta".into(),
                kind: DeclarationKind::Function,
                line: 2,
            },
        ];
        let pairs = vec![("beta".into(), "beta".into())];
        let projected = project_declarations(source, Language::Node, &decls, &pairs, None);
        assert_eq!(projected[0].flags & DECL_FLAG_VISIBLE, DECL_FLAG_VISIBLE);
        assert_eq!(projected[1].flags & DECL_FLAG_VISIBLE, DECL_FLAG_VISIBLE);
    }

    #[test]
    fn node_export_default_identifier_marks_named_decl() {
        let source = "export function twin() {\n  return 1;\n}\nexport default twin;\n";
        let decls = vec![Declaration {
            name: "twin".into(),
            kind: DeclarationKind::Function,
            line: 1,
        }];
        let projected = project_declarations(source, Language::Node, &decls, &[], None);
        assert_eq!(
            projected[0].flags & DECL_FLAG_DEFAULT_EXPORT,
            DECL_FLAG_DEFAULT_EXPORT
        );
    }

    #[test]
    fn node_export_default_identifier_accepts_function_prefix_names() {
        for name in ["classic", "functionTwin", "classy"] {
            let source =
                format!("export function {name}() {{\n  return 1;\n}}\nexport default {name};\n");
            let decls = vec![Declaration {
                name: name.into(),
                kind: DeclarationKind::Function,
                line: 1,
            }];
            let projected = project_declarations(&source, Language::Node, &decls, &[], None);
            assert_eq!(
                projected[0].flags & DECL_FLAG_DEFAULT_EXPORT,
                DECL_FLAG_DEFAULT_EXPORT,
                "expected default export mark for {name}"
            );
        }
    }

    #[test]
    fn node_export_default_function_keyword_is_not_a_binding_name() {
        let source = "export default function alpha() {\n  return 1;\n}\n";
        let decls = vec![Declaration {
            name: "alpha".into(),
            kind: DeclarationKind::Function,
            line: 1,
        }];
        let projected = project_declarations(source, Language::Node, &decls, &[], None);
        // Direct line form marks alpha; identifier fallback must not invent "function".
        assert_eq!(
            projected[0].flags & DECL_FLAG_DEFAULT_EXPORT,
            DECL_FLAG_DEFAULT_EXPORT
        );
        assert_eq!(default_export_identifier(&source_lines(source)), None);
    }

    #[test]
    fn node_export_default_class_keyword_is_not_a_binding_name() {
        let source = "export default class Beta {}\n";
        assert_eq!(default_export_identifier(&source_lines(source)), None);
    }

    #[test]
    fn node_export_default_async_identifier_is_a_binding_name() {
        let source = "export function async() {\n  return 1;\n}\nexport default async;\n";
        let decls = vec![Declaration {
            name: "async".into(),
            kind: DeclarationKind::Function,
            line: 1,
        }];
        let projected = project_declarations(source, Language::Node, &decls, &[], None);
        assert_eq!(
            projected[0].flags & DECL_FLAG_DEFAULT_EXPORT,
            DECL_FLAG_DEFAULT_EXPORT
        );
        assert_eq!(
            default_export_identifier(&source_lines(source)).as_deref(),
            Some("async")
        );
    }

    #[test]
    fn node_export_default_async_function_keyword_is_not_a_binding_name() {
        let source = "export default async function alpha() {\n  return 1;\n}\n";
        let decls = vec![Declaration {
            name: "alpha".into(),
            kind: DeclarationKind::Function,
            line: 1,
        }];
        let projected = project_declarations(source, Language::Node, &decls, &[], None);
        assert_eq!(
            projected[0].flags & DECL_FLAG_DEFAULT_EXPORT,
            DECL_FLAG_DEFAULT_EXPORT
        );
        assert_eq!(default_export_identifier(&source_lines(source)), None);
    }

    #[test]
    fn call_lookbehinds_match_host_rules() {
        let source = "function run() {}\nnew Foo();\nobj.method();\n";
        let run_idx = source.find("run").unwrap() as u32;
        let foo_idx = source.find("Foo").unwrap() as u32;
        let method_idx = source.find("method").unwrap() as u32;
        let sites = vec![
            CallSiteRecord {
                name: "run".into(),
                index: run_idx,
                line: 1,
            },
            CallSiteRecord {
                name: "Foo".into(),
                index: foo_idx,
                line: 2,
            },
            CallSiteRecord {
                name: "method".into(),
                index: method_idx,
                line: 3,
            },
        ];
        let projected = project_call_sites(source, &sites);
        assert_ne!(projected[0].flags & CALL_FLAG_EXCLUDE_KEYWORD, 0);
        assert_ne!(projected[1].flags & CALL_FLAG_EXCLUDE_CTOR, 0);
        assert_ne!(projected[2].flags & CALL_FLAG_IS_MEMBER, 0);
        assert_eq!(projected[2].receiver.as_deref(), Some("obj"));
    }
}
