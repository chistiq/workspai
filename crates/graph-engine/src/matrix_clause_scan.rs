//! Matrix code-view channel scans (TypeScript `matchAllInMatrixCodeView` parity).

use regex::Regex;

/// UTF-16 code unit length. ASCII is byte-length (O(1) after `is_ascii`).
#[inline]
pub fn utf16_len(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    }
}

#[inline]
pub fn same_utf16_len(left: &str, right: &str) -> bool {
    utf16_len(left) == utf16_len(right)
}

#[cfg(test)]
#[inline]
fn utf16_len_prefix(text: &str, byte_end: usize) -> Option<usize> {
    let prefix = text.get(..byte_end)?;
    Some(utf16_len(prefix))
}

/// Leading whitespace byte length of `match_text` (UTF-8 safe).
#[inline]
fn leading_whitespace_bytes(match_text: &str) -> usize {
    if match_text.is_ascii() {
        match_text
            .as_bytes()
            .iter()
            .take_while(|b| b.is_ascii_whitespace())
            .count()
    } else {
        match_text
            .chars()
            .take_while(|ch| ch.is_whitespace())
            .map(|ch| ch.len_utf8())
            .sum()
    }
}

#[cfg(test)]
pub fn matrix_code_channel_aligned(
    source: &str,
    code_view: &str,
    match_text: &str,
    match_start: usize,
) -> bool {
    if match_start >= source.len() {
        return false;
    }
    let offset = leading_whitespace_bytes(match_text);
    let index = match_start + offset;
    if index >= source.len() {
        return false;
    }

    // ASCII: UTF-16 index == byte index; compare the byte/char at that offset.
    if source.is_ascii() && code_view.is_ascii() {
        return source.as_bytes().get(index) == code_view.as_bytes().get(index);
    }

    let Some(utf16_index) = utf16_len_prefix(source, index) else {
        return false;
    };
    let source_char = source.get(index..).and_then(|tail| tail.chars().next());
    let mut code_view_utf16 = 0usize;
    let mut code_view_char = None;
    for character in code_view.chars() {
        if code_view_utf16 == utf16_index {
            code_view_char = Some(character);
            break;
        }
        code_view_utf16 += character.len_utf16();
        if code_view_utf16 > utf16_index {
            return false;
        }
    }
    source_char == code_view_char
}

/// Regex matches are ordered. Advance both UTF-16 cursors instead of rescanning
/// the source prefix and masked view for each Unicode match.
struct CodeChannelCursor<'a> {
    source: &'a str,
    view: &'a str,
    ascii: bool,
    source_at: usize,
    source_utf16: usize,
    view_at: usize,
    view_utf16: usize,
    #[cfg(test)]
    decoded_bytes: usize,
}

impl<'a> CodeChannelCursor<'a> {
    fn new(source: &'a str, view: &'a str) -> Self {
        Self {
            source,
            view,
            ascii: source.is_ascii() && view.is_ascii(),
            source_at: 0,
            source_utf16: 0,
            view_at: 0,
            view_utf16: 0,
            #[cfg(test)]
            decoded_bytes: 0,
        }
    }

    fn aligned(&mut self, text: &str, start: usize) -> bool {
        let index = start + leading_whitespace_bytes(text);
        if index >= self.source.len() {
            return false;
        }
        if self.ascii {
            return self.source.as_bytes().get(index) == self.view.as_bytes().get(index);
        }
        if index < self.source_at || !self.source.is_char_boundary(index) {
            return false;
        }
        for ch in self.source[self.source_at..index].chars() {
            self.source_utf16 += ch.len_utf16();
            #[cfg(test)]
            {
                self.decoded_bytes += ch.len_utf8();
            }
        }
        self.source_at = index;
        while self.view_utf16 < self.source_utf16 {
            let Some(ch) = self.view[self.view_at..].chars().next() else {
                return false;
            };
            self.view_at += ch.len_utf8();
            self.view_utf16 += ch.len_utf16();
            #[cfg(test)]
            {
                self.decoded_bytes += ch.len_utf8();
            }
        }
        if self.view_utf16 != self.source_utf16 {
            return false;
        }
        self.source[index..].chars().next() == self.view[self.view_at..].chars().next()
    }
}

/// A borrowed immutable source/view pair validated once per analysis.
/// Fields stay private: cached alignment cannot be transplanted to other text.
pub(crate) struct ValidatedCodeChannel<'a> {
    source: &'a str,
    view: &'a str,
    ascii: bool,
}

impl<'a> ValidatedCodeChannel<'a> {
    pub(crate) fn new(source: &'a str, view: &'a str) -> Option<Self> {
        let source_ascii = source.is_ascii();
        let view_ascii = view.is_ascii();
        let source_len = if source_ascii {
            source.len()
        } else {
            source.encode_utf16().count()
        };
        let view_len = if view_ascii {
            view.len()
        } else {
            view.encode_utf16().count()
        };
        if source_len != view_len {
            return None;
        }
        Some(Self {
            source,
            view,
            ascii: source_ascii && view_ascii,
        })
    }
    pub(crate) fn source(&self) -> &'a str {
        self.source
    }
    fn cursor(&self) -> CodeChannelCursor<'a> {
        CodeChannelCursor {
            source: self.source,
            view: self.view,
            ascii: self.ascii,
            source_at: 0,
            source_utf16: 0,
            view_at: 0,
            view_utf16: 0,
            #[cfg(test)]
            decoded_bytes: 0,
        }
    }
    pub(crate) fn captures<F>(&self, pattern: &Regex, mut visit: F)
    where
        F: FnMut(regex::Captures<'a>),
    {
        self.any_capture(pattern, |caps| {
            visit(caps);
            false
        });
    }
    pub(crate) fn any_capture<F>(&self, pattern: &Regex, mut predicate: F) -> bool
    where
        F: FnMut(regex::Captures<'a>) -> bool,
    {
        let mut cursor = self.cursor();
        for caps in pattern.captures_iter(self.source) {
            let Some(m) = caps.get(0) else {
                continue;
            };
            if cursor.aligned(m.as_str(), m.start()) && predicate(caps) {
                return true;
            }
        }
        false
    }
}

pub fn matrix_find_all_channel<'a>(
    source: &'a str,
    code_view: &'a str,
    pattern: &Regex,
) -> Vec<regex::Match<'a>> {
    if !same_utf16_len(source, code_view) {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut cursor = CodeChannelCursor::new(source, code_view);
    for m in pattern.find_iter(source) {
        if cursor.aligned(m.as_str(), m.start()) {
            out.push(m);
        }
    }
    out
}

/// Like [`matrix_find_all_channel`], but yields captures once (no find+recapture).
pub fn matrix_for_each_channel_capture<'a, F>(
    source: &'a str,
    code_view: &'a str,
    pattern: &Regex,
    visit: F,
) where
    F: FnMut(regex::Captures<'a>),
{
    if let Some(channel) = ValidatedCodeChannel::new(source, code_view) {
        channel.captures(pattern, visit);
    }
}

pub fn reexport_star_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?m)^[^\S\r\n]*export\s+\*\s+from\s+['"]([^'"\r\n]+)['"]"#)
            .expect("reexport-star-pattern")
    })
}

pub fn reexport_named_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?m)^[^\S\r\n]*export\s+\{([^}]*)\}\s+from\s+['"]([^'"\r\n]+)['"]"#)
            .expect("reexport-named-pattern")
    })
}

/// Combined star|named re-export in one pass (group1=star spec, group2=named body, group3=named spec).
pub fn reexport_combined_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?m)^[^\S\r\n]*export\s+(?:\*\s+from\s+['"]([^'"\r\n]+)['"]|\{([^}]*)\}\s+from\s+['"]([^'"\r\n]+)['"])"#,
        )
        .expect("reexport-combined-pattern")
    })
}

pub fn import_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?m)^[^\S\r\n]*import\s+([A-Za-z_$*{][^;]*?)\s+from\s+['"]([^'"\r\n]+)['"]"#)
            .expect("import-pattern")
    })
}

/// Single-line import form (no `[\s\S]` span). Use when no incomplete import lines exist.
pub fn import_pattern_single_line() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?m)^[^\S\r\n]*import\s+([A-Za-z_$*{][^\n;]*?)\s+from\s+['"]([^'"\r\n]+)['"]"#,
        )
        .expect("import-pattern-single-line")
    })
}

/// True when an `import` line may continue on later lines before `from`.
#[inline]
pub fn import_may_span_lines(source: &str) -> bool {
    for line in source.lines() {
        let trimmed = line.trim_start_matches([' ', '\t']);
        if !trimmed.starts_with("import") {
            continue;
        }
        let after = &trimmed["import".len()..];
        let after = after.trim_start_matches([' ', '\t']);
        // Side-effect: import 'x' / import "x"
        if after.starts_with('\'') || after.starts_with('"') {
            continue;
        }
        if line.contains(" from ") {
            continue;
        }
        return true;
    }
    false
}

pub fn python_import_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?m)^\s*from\s+(\.[A-Za-z_]\w*|[A-Za-z_][\w.]*)\s+import\s+(\*|\([^)]*\)|[^\n#]+)",
        )
        .expect("python-import-pattern")
    })
}

/// TypeScript `ECMASCRIPT_STATIC_IMPORT_PATTERN` channel parity (specifier = group 1).
/// Covers side-effect `import 'x'`, `import … from 'x'`, and `export … from 'x'`.
pub fn static_module_specifier_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?mu)^[^\S\r\n]*(?:import\s+(?:[^'";]+?\s+from\s+)?|export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\p{XID_Start}_$][\p{XID_Continue}$\u{200c}\u{200d}]*)?|\{[^}]*\})\s+from\s+)['"]([^'"\r\n]+)['"]"#,
        )
        .expect("static-module-specifier-pattern")
    })
}

/// TypeScript `LITERAL_COMMONJS_REQUIRE` (specifier = group 1 or 2).
pub fn require_call_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"\brequire\s*\(\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")\s*\)"#)
            .expect("require-call-pattern")
    })
}

/// TypeScript `LITERAL_DYNAMIC_IMPORT` (specifier = group 1 or 2).
pub fn dynamic_import_call_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"\bimport\s*\(\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")\s*\)"#)
            .expect("dynamic-import-call-pattern")
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn validated_channel_early_exit_and_pair_isolation() {
        let pattern = Regex::new("import").unwrap();
        let first = ValidatedCodeChannel::new("import import", "import import").unwrap();
        let mut calls = 0;
        assert!(first.any_capture(&pattern, |_| {
            calls += 1;
            true
        }));
        assert_eq!(calls, 1);
        let masked = ValidatedCodeChannel::new("import import", "             ").unwrap();
        assert!(!masked.any_capture(&pattern, |_| panic!("masked token admitted")));
        assert!(ValidatedCodeChannel::new("🎉", " ").is_none());
        assert!(ValidatedCodeChannel::new("🎉", "  ").is_some());
    }

    use super::*;

    #[test]
    fn unicode_dense_channel_alignment_is_linear_and_matches_reference() {
        let source = "const emoji = '🎉'; require('pkg'); // require('decoy')\r\n".repeat(2500);
        let view =
            crate::extract::matrix_structural_code_view(&source, crate::extract::Language::Node);
        let mut cursor = CodeChannelCursor::new(&source, &view);
        let mut accepted = 0;
        for m in require_call_pattern().find_iter(&source) {
            let actual = cursor.aligned(m.as_str(), m.start());
            assert_eq!(
                actual,
                matrix_code_channel_aligned(&source, &view, m.as_str(), m.start())
            );
            if actual {
                accepted += 1;
            }
        }
        assert_eq!(accepted, 2500);
        assert!(cursor.decoded_bytes <= source.len() + view.len());
        let mut captures = 0;
        matrix_for_each_channel_capture(&source, &view, require_call_pattern(), |_| captures += 1);
        assert_eq!(captures, accepted);
        assert_eq!(
            matrix_find_all_channel(&source, &view, require_call_pattern()).len(),
            accepted
        );
    }

    #[test]
    fn ascii_channel_aligns_without_full_utf16_scan() {
        let source = "import { a } from './x.js';\n";
        let code_view = source;
        let matches = matrix_find_all_channel(source, code_view, import_pattern());
        assert_eq!(matches.len(), 1);
        assert!(matrix_code_channel_aligned(
            source,
            code_view,
            matches[0].as_str(),
            matches[0].start()
        ));
    }

    #[test]
    fn rejects_when_code_view_masks_import() {
        let source = "import { a } from './x.js';\n";
        let code_view = " ".repeat(source.len());
        assert!(matrix_find_all_channel(source, &code_view, import_pattern()).is_empty());
    }
}
