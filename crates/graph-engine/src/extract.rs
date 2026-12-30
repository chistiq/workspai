//! Deterministic matrix declaration scan.
//!
//! This primitive owns no Graph identity, proof or authority semantics. The
//! TypeScript extractor remains the product authority; this implementation
//! exists only as a parity-gated acceleration candidate.
//!
//! Experiment A (byte-oriented mask): the no-delimiter ASCII fast path is kept
//! because it avoids `Vec<char>` when the source cannot contain quotes or
//! comments. A full byte-state scanner that still returns a copied `String` did
//! not beat end-to-end graph build cost while the current ABI requires that
//! transformed source. Experiment B (batched ABI) and Experiment C (composition
//! kernel) stay inactive until a compact admitted-fact contract shows a product
//! win. Experiment D (CSR BFS) replaced `Vec<Vec<u32>>` with prefix-sum
//! neighbor storage; keep it as the traversal primitive.

#[cfg(test)]
use std::borrow::Cow;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Language {
    Unspecified,
    Node,
    Python,
    Go,
    Java,
    Dotnet,
    Rust,
    CCpp,
    ObjectiveCMatlab,
    Php,
    Ruby,
    Swift,
    Elixir,
    Kotlin,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeclarationKind {
    Function,
    Type,
    Value,
    Method,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Declaration {
    pub name: String,
    pub kind: DeclarationKind,
    pub line: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExtractError {
    InvalidLanguage,
    SourceTooLarge,
    TooManyDeclarations,
    NestingLimit,
}

pub const MAX_DECLARATION_SOURCE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_DECLARATIONS: usize = 16_384;
pub const LANGUAGE_UNSPECIFIED: u32 = 255;

const CONTROL_START: &[&str] = &[
    "alignof",
    "assert",
    "case",
    "catch",
    "delete",
    "elif",
    "else",
    "ensure",
    "for",
    "goto",
    "if",
    "new",
    "offsetof",
    "rescue",
    "return",
    "sizeof",
    "static_assert",
    "switch",
    "throw",
    "typedef",
    "unless",
    "until",
    "using",
    "when",
    "while",
];

impl Language {
    pub fn from_abi(code: u32) -> Result<Self, ExtractError> {
        Ok(match code {
            LANGUAGE_UNSPECIFIED => Self::Unspecified,
            0 => Self::Node,
            1 => Self::Python,
            2 => Self::Go,
            3 => Self::Java,
            4 => Self::Dotnet,
            5 => Self::Rust,
            6 => Self::CCpp,
            7 => Self::ObjectiveCMatlab,
            8 => Self::Php,
            9 => Self::Ruby,
            10 => Self::Swift,
            11 => Self::Elixir,
            12 => Self::Kotlin,
            _ => return Err(ExtractError::InvalidLanguage),
        })
    }

    pub const fn abi_code(self) -> u32 {
        match self {
            Self::Unspecified => LANGUAGE_UNSPECIFIED,
            Self::Node => 0,
            Self::Python => 1,
            Self::Go => 2,
            Self::Java => 3,
            Self::Dotnet => 4,
            Self::Rust => 5,
            Self::CCpp => 6,
            Self::ObjectiveCMatlab => 7,
            Self::Php => 8,
            Self::Ruby => 9,
            Self::Swift => 10,
            Self::Elixir => 11,
            Self::Kotlin => 12,
        }
    }

    fn uses_typed_functions(self) -> bool {
        matches!(self, Self::CCpp | Self::Java | Self::Dotnet)
    }
}

impl DeclarationKind {
    pub const fn abi_code(self) -> u32 {
        match self {
            Self::Function => 0,
            Self::Type => 1,
            Self::Value => 2,
            Self::Method => 3,
        }
    }
}

impl ExtractError {
    #[cfg(target_arch = "wasm32")]
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::InvalidLanguage => -11,
            Self::SourceTooLarge => -12,
            Self::TooManyDeclarations => -13,
            Self::NestingLimit => -19,
        }
    }
}

/// Bounded declaration scan sharing local bindings with the source pipeline.
pub fn matrix_structural_code_view(source: &str, language: Language) -> String {
    mask_non_code(source, language)
}

/// Bounded declaration scan sharing local bindings with the source pipeline.
pub fn extract_declarations(
    source: &str,
    language: Language,
) -> Result<Vec<Declaration>, ExtractError> {
    if source.len() > MAX_DECLARATION_SOURCE_BYTES {
        return Err(ExtractError::SourceTooLarge);
    }
    let masked = matrix_structural_code_view_checked(source, language)
        .map_err(|_| ExtractError::NestingLimit)?;
    let mut findings = Vec::new();
    for (index, line) in masked.split('\n').enumerate() {
        let line_number = u32::try_from(index + 1).unwrap_or(u32::MAX);
        if let Some((name, kind)) = match_keyword_declaration(line) {
            findings.push(Declaration {
                name,
                kind,
                line: line_number,
            });
        } else if language.uses_typed_functions() {
            if let Some(name) = match_typed_function(line) {
                findings.push(Declaration {
                    name,
                    kind: DeclarationKind::Function,
                    line: line_number,
                });
            }
        }
        if findings.len() > MAX_DECLARATIONS {
            return Err(ExtractError::TooManyDeclarations);
        }
    }
    if language == Language::Node {
        append_flat_bindings(&masked, &mut findings)?;
        findings.sort_by_key(|item| item.line);
    }
    Ok(findings)
}

/// Extend discovery from the already masked syntax channel. These local
/// values carry no visibility or callable flags. Reject the entire binding
/// when any field is a default expression, a nested pattern or computed.
pub(crate) fn append_flat_bindings(
    code: &str,
    declarations: &mut Vec<Declaration>,
) -> Result<(), ExtractError> {
    use regex::Regex;
    use std::sync::LazyLock;
    if !code.contains('{') {
        return Ok(());
    }
    static START: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^[\t ]*(?:export[\t ]+)?(?:const|let|var)[\t ]+\{")
            .expect("flat declaration start")
    });
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[$_\p{ID_Start}][$\x{200c}\x{200d}\p{ID_Continue}]*$")
            .expect("ECMAScript identifier")
    });
    let identifier =
        |value: &str| value.len() <= 320 && NAME.is_match(value) && value.chars().count() <= 80;
    let mut line = 1u32;
    let mut offset = 0;
    for start in START.find_iter(code) {
        let rest = &code[start.end()..];
        let Some(end) = rest
            .as_bytes()
            .iter()
            .take(4097)
            .position(|b| matches!(b, b'{' | b'}'))
        else {
            continue;
        };
        if rest.as_bytes()[end] != b'}' {
            continue;
        }
        let Some(rhs) = rest[end + 1..].trim_start().strip_prefix('=') else {
            continue;
        };
        if rhs.starts_with(['=', '>']) {
            continue;
        }
        let fields = rest[..end].trim_end();
        let fields = fields.strip_suffix(',').unwrap_or(fields);
        let names = fields
            .split(',')
            .map(|field| {
                let field = field.trim();
                let local = if let Some((key, value)) = field.split_once(':') {
                    if !identifier(key.trim()) {
                        return None;
                    }
                    value.trim()
                } else {
                    field.strip_prefix("...").unwrap_or(field).trim()
                };
                identifier(local).then_some(local)
            })
            .collect::<Option<Vec<_>>>();
        let Some(names) = names else {
            continue;
        };
        line += code[offset..start.start()]
            .bytes()
            .filter(|b| *b == b'\n')
            .count() as u32;
        offset = start.start();
        for name in names {
            if declarations.len() >= MAX_DECLARATIONS {
                return Err(ExtractError::TooManyDeclarations);
            }
            declarations.push(Declaration {
                name: name.to_owned(),
                line,
                kind: DeclarationKind::Value,
            });
        }
    }
    Ok(())
}

pub(crate) fn match_line_declaration(
    line: &str,
    language: Language,
) -> Option<(String, DeclarationKind)> {
    if let Some((name, kind)) = match_keyword_declaration(line) {
        return Some((name, kind));
    }
    if language.uses_typed_functions() {
        return match_typed_function(line).map(|name| (name, DeclarationKind::Function));
    }
    None
}

/// First identifier tokens that can begin any keyword-declaration pattern.
/// Negative filter only: missing ⇒ cannot match; present ⇒ full cascade (TS parity).
const DECL_LINE_STARTERS: &[&str] = &[
    "abstract",
    "actor",
    "async",
    "class",
    "const",
    "data",
    "declare",
    "def",
    "default",
    "defmodule",
    "enum",
    "export",
    "final",
    "fn",
    "fun",
    "func",
    "function",
    "interface",
    "internal",
    "let",
    "mixin",
    "module",
    "object",
    "open",
    "override",
    "private",
    "protected",
    "protocol",
    "pub",
    "public",
    "record",
    "sealed",
    "struct",
    "trait",
    "type",
    "value",
    "var",
];

#[inline]
fn decl_line_may_match_keyword(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    match bytes[0] {
        b'@' | b'-' | b'+' => true,
        b'A'..=b'Z' | b'a'..=b'z' | b'_' | b'$' => {
            let Some((first, _)) = take_ident_dollar(rest) else {
                return false;
            };
            DECL_LINE_STARTERS.binary_search(&first).is_ok()
        }
        _ => false,
    }
}

pub(crate) fn mask_for_structural_pass(source: &str, language: Language) -> String {
    mask_non_code(source, language)
}

pub(crate) use crate::matrix_lex::{scan_matrix_lex, MatrixLexSink, ScanStats};

#[cfg(test)]
fn strip_c_block_comments(source: &str) -> Cow<'_, str> {
    // Most files need no transformed buffer. Copy spans only when a complete
    // block comment is found, preserving source lines and token boundaries.
    let Some(first) = source.find("/*") else {
        return Cow::Borrowed(source);
    };
    if !source[first + 2..].contains("*/") {
        return Cow::Borrowed(source);
    }
    let mut output = String::with_capacity(source.len());
    let mut start = 0;
    while let Some(relative) = source[start..].find("/*") {
        let open = start + relative;
        let Some(close) = source[open + 2..].find("*/") else {
            break;
        };
        let end = open + 2 + close + 2;
        output.push_str(&source[start..open]);
        for character in source[open..end].chars() {
            output.push(if matches!(character, '\r' | '\n') {
                character
            } else {
                ' '
            });
        }
        start = end;
    }
    output.push_str(&source[start..]);
    Cow::Owned(output)
}

fn mask_non_code(source: &str, language: Language) -> String {
    matrix_structural_code_view_checked(source, language).expect("matrix lex")
}

pub(crate) fn matrix_structural_code_view_checked(
    source: &str,
    language: Language,
) -> Result<String, crate::matrix_lex::LexError> {
    struct MaskStringSink {
        output: String,
        allocated: u64,
    }
    impl MatrixLexSink for MaskStringSink {
        fn code_span(
            &mut self,
            source: &str,
            start: usize,
            end: usize,
            _utf16_start: u32,
            _line_start: u32,
        ) {
            self.output.push_str(&source[start..end]);
            self.allocated = self.allocated.saturating_add((end - start) as u64);
        }
        fn masked_span(
            &mut self,
            source: &str,
            start: usize,
            end: usize,
            _utf16_start: u32,
            _line_start: u32,
        ) {
            // Blank one UTF-16 code unit per space (TypeScript `maskQuoted` parity).
            for ch in source[start..end].chars() {
                if ch == '\n' || ch == '\r' {
                    self.output.push(ch);
                } else {
                    let units = ch.len_utf16();
                    for _ in 0..units {
                        self.output.push(' ');
                    }
                }
            }
            self.allocated = self.allocated.saturating_add((end - start) as u64);
        }
        fn newline(&mut self, _byte_offset: usize, _utf16_offset: u32, _line: u32) {}
    }
    let mut sink = MaskStringSink {
        output: String::with_capacity(source.len()),
        allocated: 0,
    };
    let _stats = scan_matrix_lex(source, language, &mut sink)?;
    Ok(sink.output)
}

fn match_keyword_declaration(line: &str) -> Option<(String, DeclarationKind)> {
    let rest = ltrim_js(line);
    if !decl_line_may_match_keyword(rest) {
        return None;
    }
    if let Some(name) = match_export_async_function(rest) {
        return Some((last_identifier(&name), DeclarationKind::Function));
    }
    if let Some(name) = match_export_abstract_type(rest) {
        return Some((last_identifier(&name), DeclarationKind::Type));
    }
    if let Some(name) = match_export_declare_value(rest) {
        return Some((last_identifier(&name), DeclarationKind::Value));
    }
    if let Some(name) = match_def(rest) {
        return Some((last_identifier(&name), DeclarationKind::Function));
    }
    if let Some(name) = match_defmodule(rest) {
        return Some((last_identifier(&name), DeclarationKind::Type));
    }
    if let Some(name) = match_go_func(rest) {
        return Some((last_identifier(&name), DeclarationKind::Function));
    }
    if let Some(name) = match_kotlin_fun(rest) {
        return Some((last_identifier(&name), DeclarationKind::Function));
    }
    if let Some(name) = match_swift_func(rest) {
        return Some((last_identifier(&name), DeclarationKind::Function));
    }
    if let Some(name) = match_rust_fn(rest) {
        return Some((last_identifier(&name), DeclarationKind::Function));
    }
    if let Some(name) = match_rust_type(rest) {
        return Some((last_identifier(&name), DeclarationKind::Type));
    }
    if let Some(name) = match_nominal_type(rest) {
        return Some((last_identifier(&name), DeclarationKind::Type));
    }
    if let Some(name) = match_objc_type(rest) {
        return Some((last_identifier(&name), DeclarationKind::Type));
    }
    if let Some(name) = match_objc_method(rest) {
        return Some((last_identifier(&name), DeclarationKind::Method));
    }
    if let Some(name) = match_php_function(rest) {
        return Some((last_identifier(&name), DeclarationKind::Function));
    }
    None
}

fn match_export_async_function(rest: &str) -> Option<String> {
    let rest = optional_keyword_ws(rest, "export")?;
    let rest = optional_keyword_ws(rest, "default")?;
    let rest = optional_keyword_ws(rest, "async")?;
    let rest = require_keyword_ws(rest, "function")?;
    take_ident_dollar(rest).map(|(name, _)| name.to_owned())
}

fn match_export_abstract_type(rest: &str) -> Option<String> {
    let rest = optional_keyword_ws(rest, "export")?;
    let rest = optional_keyword_ws(rest, "default")?;
    let rest = optional_keyword_ws(rest, "abstract")?;
    let rest = require_one_keyword_ws(rest, &["class", "interface", "enum", "type"])?;
    take_ident_dollar(rest).map(|(name, _)| name.to_owned())
}

fn match_export_declare_value(rest: &str) -> Option<String> {
    let rest = optional_keyword_ws(rest, "export")?;
    let rest = optional_keyword_ws(rest, "declare")?;
    let rest = require_one_keyword_ws(rest, &["const", "let", "var"])?;
    take_ident_dollar(rest).map(|(name, _)| name.to_owned())
}

fn match_def(rest: &str) -> Option<String> {
    let rest = optional_keyword_ws(rest, "async")?;
    let rest = require_keyword_ws(rest, "def")?;
    let (name, tail) = take_ident(rest)?;
    let mut name = name.to_owned();
    if let Some(mark) = tail.chars().next() {
        if mark == '!' || mark == '?' {
            name.push(mark);
        }
    }
    Some(name)
}

fn match_defmodule(rest: &str) -> Option<String> {
    let rest = require_keyword_ws(rest, "defmodule")?;
    take_elixir_module(rest).map(|(name, _)| name.to_owned())
}

fn match_go_func(rest: &str) -> Option<String> {
    let rest = require_keyword_ws(rest, "func")?;
    let rest = ltrim_js(optional_paren_group(rest));
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_kotlin_fun(rest: &str) -> Option<String> {
    let rest = zero_or_more_keywords_ws(
        rest,
        &[
            "public",
            "private",
            "internal",
            "protected",
            "open",
            "override",
        ],
    );
    let rest = require_keyword_ws(rest, "fun")?;
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_swift_func(rest: &str) -> Option<String> {
    let rest =
        zero_or_more_keywords_ws(rest, &["public", "private", "internal", "open", "override"]);
    let rest = require_keyword_ws(rest, "func")?;
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_rust_fn(rest: &str) -> Option<String> {
    let rest = optional_rust_visibility(rest);
    let rest = optional_keyword_ws(rest, "async")?;
    let rest = require_keyword_ws(rest, "fn")?;
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_rust_type(rest: &str) -> Option<String> {
    let rest = optional_rust_visibility(rest);
    let rest = require_one_keyword_ws(rest, &["struct", "trait", "enum", "type"])?;
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_nominal_type(rest: &str) -> Option<String> {
    let rest = zero_or_more_keywords_ws(
        rest,
        &[
            "public",
            "private",
            "protected",
            "internal",
            "abstract",
            "final",
            "open",
            "data",
            "sealed",
            "value",
        ],
    );
    let rest = require_one_keyword_ws(
        rest,
        &[
            "class",
            "interface",
            "record",
            "enum",
            "object",
            "struct",
            "protocol",
            "actor",
            "mixin",
            "module",
        ],
    )?;
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_objc_type(rest: &str) -> Option<String> {
    if !rest.starts_with('@') {
        return None;
    }
    let rest = &rest[1..];
    let rest = require_one_keyword_ws(rest, &["interface", "implementation", "protocol"])?;
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_objc_method(rest: &str) -> Option<String> {
    let rest = ltrim_js(rest);
    let first = rest.chars().next()?;
    if first != '-' && first != '+' {
        return None;
    }
    let rest = ltrim_js(&rest[first.len_utf8()..]);
    let rest = require_paren_group(rest)?;
    let rest = ltrim_js(rest);
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_php_function(rest: &str) -> Option<String> {
    let rest = if let Some(after) = require_keyword_ws(rest, "public") {
        after
    } else if let Some(after) = require_keyword_ws(rest, "private") {
        after
    } else if let Some(after) = require_keyword_ws(rest, "protected") {
        after
    } else {
        rest
    };
    let rest = require_keyword_ws(rest, "function")?;
    take_ident(rest).map(|(name, _)| name.to_owned())
}

fn match_typed_function(line: &str) -> Option<String> {
    let trimmed = ltrim_js(line);
    if matches_control_start(trimmed) {
        return None;
    }
    let rest = optional_template(trimmed).unwrap_or(trimmed);
    let mut cursor = rest;
    let mut tokens = 0;
    while tokens < 8 {
        let Some((_token, after_token)) = take_type_token(cursor) else {
            break;
        };
        let Some(after_ws) = take_required_ws(after_token) else {
            break;
        };
        tokens += 1;
        cursor = after_ws;
        if let Some(name) = finish_typed_name(cursor) {
            return Some(name);
        }
    }
    None
}

fn finish_typed_name(rest: &str) -> Option<String> {
    let (name, after_name) = take_qualified_ident(rest)?;
    let after_ws = ltrim_js(after_name);
    if !after_ws.starts_with('(') {
        return None;
    }
    if matches_control_start(&name) {
        return None;
    }
    Some(last_identifier(&name))
}

fn optional_template(rest: &str) -> Option<&str> {
    let Some(after) = consume_keyword(rest, "template") else {
        return Some(rest);
    };
    let after = ltrim_js(after);
    if !after.starts_with('<') {
        return None;
    }
    let bytes = after.as_bytes();
    let mut index = 1;
    while index < bytes.len() {
        match bytes[index] {
            b';' | b'{' | b'}' => return None,
            b'>' => {
                let close = index + 1;
                return Some(ltrim_js(&after[close..]));
            }
            _ => index += 1,
        }
    }
    None
}

fn optional_rust_visibility(rest: &str) -> &str {
    let Some(after) = consume_keyword(rest, "pub") else {
        return rest;
    };
    let after_parens = optional_paren_group(after);
    take_required_ws(after_parens).unwrap_or(rest)
}

fn optional_paren_group(rest: &str) -> &str {
    require_paren_group(rest).unwrap_or(rest)
}

fn require_paren_group(rest: &str) -> Option<&str> {
    if !rest.starts_with('(') {
        return None;
    }
    let close = rest.find(')')?;
    Some(&rest[close + 1..])
}

fn optional_keyword_ws<'a>(rest: &'a str, keyword: &str) -> Option<&'a str> {
    match consume_keyword(rest, keyword) {
        Some(after) => Some(take_required_ws(after).unwrap_or(rest)),
        None => Some(rest),
    }
}

fn require_keyword_ws<'a>(rest: &'a str, keyword: &str) -> Option<&'a str> {
    take_required_ws(consume_keyword(rest, keyword)?)
}

fn require_one_keyword_ws<'a>(rest: &'a str, keywords: &[&str]) -> Option<&'a str> {
    for keyword in keywords {
        if let Some(after) = require_keyword_ws(rest, keyword) {
            return Some(after);
        }
    }
    None
}

fn zero_or_more_keywords_ws<'a>(mut rest: &'a str, keywords: &[&str]) -> &'a str {
    loop {
        let mut matched = false;
        for keyword in keywords {
            if let Some(after) = require_keyword_ws(rest, keyword) {
                rest = after;
                matched = true;
                break;
            }
        }
        if !matched {
            return rest;
        }
    }
}

fn consume_keyword<'a>(rest: &'a str, keyword: &str) -> Option<&'a str> {
    if !rest.starts_with(keyword) {
        return None;
    }
    let after = &rest[keyword.len()..];
    if after
        .chars()
        .next()
        .is_some_and(|char| is_word(char) || char == '$')
    {
        return None;
    }
    Some(after)
}

fn matches_control_start(rest: &str) -> bool {
    CONTROL_START
        .iter()
        .any(|keyword| consume_keyword(rest, keyword).is_some())
}

fn take_ident(rest: &str) -> Option<(&str, &str)> {
    take_ident_with(rest, false)
}

fn take_ident_dollar(rest: &str) -> Option<(&str, &str)> {
    take_ident_with(rest, true)
}

fn take_ident_with(rest: &str, dollar: bool) -> Option<(&str, &str)> {
    let mut chars = rest.char_indices();
    let (_, first) = chars.next()?;
    if !first.is_ascii_alphabetic() && first != '_' && !(dollar && first == '$') {
        return None;
    }
    let mut end = first.len_utf8();
    for (index, char) in chars {
        if is_word(char) || (dollar && char == '$') {
            end = index + char.len_utf8();
        } else {
            break;
        }
    }
    Some((&rest[..end], &rest[end..]))
}

fn take_qualified_ident(rest: &str) -> Option<(String, &str)> {
    let (first, mut tail) = take_ident(rest)?;
    let mut name = first.to_owned();
    while tail.starts_with("::") {
        let after = &tail[2..];
        let Some((next, rest_after)) = take_ident(after) else {
            break;
        };
        name.push_str("::");
        name.push_str(next);
        tail = rest_after;
    }
    Some((name, tail))
}

fn take_elixir_module(rest: &str) -> Option<(&str, &str)> {
    let mut chars = rest.char_indices();
    let (_, first) = chars.next()?;
    if !first.is_ascii_uppercase() {
        return None;
    }
    let mut end = first.len_utf8();
    for (index, char) in chars {
        if is_word(char) || char == '.' {
            end = index + char.len_utf8();
        } else {
            break;
        }
    }
    Some((&rest[..end], &rest[end..]))
}

fn take_type_token(rest: &str) -> Option<(&str, &str)> {
    let mut chars = rest.char_indices();
    let (_, first) = chars.next()?;
    if !is_type_token_char(first) {
        return None;
    }
    let mut end = first.len_utf8();
    for (index, char) in chars {
        if is_type_token_char(char) {
            end = index + char.len_utf8();
        } else {
            break;
        }
    }
    Some((&rest[..end], &rest[end..]))
}

fn is_type_token_char(char: char) -> bool {
    is_word(char)
        || matches!(
            char,
            ':' | '@' | '*' | '&' | '<' | '>' | ',' | '.' | '[' | ']' | '?'
        )
}

fn take_required_ws(rest: &str) -> Option<&str> {
    let trimmed = ltrim_js(rest);
    if trimmed.len() == rest.len() {
        None
    } else {
        Some(trimmed)
    }
}

fn ltrim_js(value: &str) -> &str {
    value.trim_start_matches(is_js_whitespace)
}

fn last_identifier(name: &str) -> String {
    name.rsplit("::").next().unwrap_or(name).to_owned()
}

fn is_word(char: char) -> bool {
    char.is_ascii_alphanumeric() || char == '_'
}

fn is_js_whitespace(char: char) -> bool {
    matches!(
        char,
        '\t' | '\n' | '\u{000B}' | '\u{000C}' | '\r' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(source: &str, language: Language) -> Vec<String> {
        extract_declarations(source, language)
            .expect("valid source")
            .into_iter()
            .map(|item| item.name)
            .collect()
    }

    #[test]
    fn declaration_locations_agree_with_the_pipeline_for_local_bindings() {
        let declarations = extract_declarations(
            "/* const {hidden} = fake; */\nconst { original: alias, value } = source;\nconst tail = value;",
            Language::Node,
        ).unwrap();
        assert_eq!(
            declarations
                .iter()
                .map(|d| (d.name.as_str(), d.line))
                .collect::<Vec<_>>(),
            [("alias", 2), ("value", 2), ("tail", 3)]
        );
    }

    #[test]
    fn nested_literals_use_explicit_frames_and_checked_limits() {
        for (open, close, language) in [
            ("`x${", "}`", Language::Node),
            ("f'{", "}'", Language::Python),
        ] {
            let source = format!("{}target(){}", open.repeat(1000), close.repeat(1000));
            let masked = matrix_structural_code_view_checked(&source, language).unwrap();
            assert!(masked.contains("target()"));
            assert_eq!(masked.encode_utf16().count(), source.encode_utf16().count());
            let too_deep = format!("{}target(){}", open.repeat(4100), close.repeat(4100));
            assert_eq!(
                extract_declarations(&too_deep, language),
                Err(ExtractError::NestingLimit)
            );
        }
    }

    #[test]
    fn extracts_one_declaration_per_official_offline_language() {
        assert!(
            names("export function listItems(): void {}\n", Language::Node)
                .contains(&"listItems".into())
        );
        assert!(names("def list_items():\n    return 1\n", Language::Python)
            .contains(&"list_items".into()));
        assert!(
            names("package a\nfunc ListItems() {}\n", Language::Go).contains(&"ListItems".into())
        );
        assert!(names(
            "class ListItems {\n    String health() { return \"ok\"; }\n}\n",
            Language::Java
        )
        .contains(&"ListItems".into()));
        assert!(names(
            "class ListItems {\n    public static string Status() => \"ok\";\n}\n",
            Language::Dotnet
        )
        .contains(&"ListItems".into()));
        assert!(names("fn list_items() {}\n", Language::Rust).contains(&"list_items".into()));
        assert!(names("int list_items() { return 0; }\n", Language::CCpp)
            .contains(&"list_items".into()));
        assert!(names(
            "@interface ListItems : NSObject\n- (NSString *)health;\n@end\n",
            Language::ObjectiveCMatlab
        )
        .contains(&"ListItems".into()));
        assert!(names(
            "<?php\nfunction list_items(): string { return \"ok\"; }\n",
            Language::Php
        )
        .contains(&"list_items".into()));
        assert!(
            names("def list_items\n  'ok'\nend\n", Language::Ruby).contains(&"list_items".into())
        );
        assert!(
            names("func listItems() -> String { \"ok\" }\n", Language::Swift)
                .contains(&"listItems".into())
        );
        assert!(names(
            "defmodule ListItems do\n  def health(), do: :ok\nend\n",
            Language::Elixir
        )
        .contains(&"ListItems".into()));
        assert!(names(
            "class ListItems {\n  fun health() = \"ok\"\n}\n",
            Language::Kotlin
        )
        .contains(&"ListItems".into()));
    }

    #[test]
    fn does_not_invent_control_flow_or_unspecified_imports() {
        assert_eq!(
            names(
                "int ready() { return 1; }\nif (ready()) { return; }\n",
                Language::CCpp
            ),
            vec!["ready".to_owned()]
        );
        assert_eq!(
            extract_declarations(
                "import 'package:billing/core.dart';\n",
                Language::Unspecified
            )
            .expect("valid source"),
            Vec::new()
        );
        assert_eq!(
            names(
                "export function startStorefront(): void {\n  return {\n    catalog: handleCatalogRequest('storefront'),\n  };\n}\n",
                Language::Node
            ),
            vec!["startStorefront".to_owned()]
        );
    }

    #[test]
    fn preserves_physical_lines_and_comment_token_boundaries() {
        let source = "/* header\r\n * comment 🦀\r\n */\r\nexport/* note */function actual() {}\r\n// function hidden() {}\r\nfunction next() {}";
        let declarations = extract_declarations(source, Language::Node).unwrap();
        assert_eq!(declarations.len(), 2);
        assert_eq!(declarations[0].name, "actual");
        assert_eq!(declarations[0].line, 4);
        assert_eq!(declarations[1].line, 6);
        assert!(names("funct/* split */ion fake() {}", Language::Node).is_empty());
        assert_eq!(
            names("function kept() {} /* unfinished", Language::Node),
            vec!["kept"]
        );
        assert_eq!(
            names(
                "`function phantom() {}`\nexport default function actual() {}\n",
                Language::Node
            ),
            vec!["actual".to_owned()]
        );
        assert_eq!(
            names(
                "const r = /function phantom() {}/;\nexport function actual() {}\n",
                Language::Node
            ),
            vec!["r".to_owned(), "actual".to_owned()]
        );
        assert_eq!(
            names(
                "export function example() { return /function phantom() {}/; }\n",
                Language::Node
            ),
            vec!["example".to_owned()]
        );
        assert_eq!(
            names(
                "def actual():\n    \"\"\"\ndef phantom():\n        pass\n    \"\"\"\n    return 1\n",
                Language::Python
            ),
            vec!["actual".to_owned()]
        );
    }

    #[test]
    fn borrows_unmodified_source_and_bounds_dense_input() {
        assert!(matches!(
            strip_c_block_comments("function f() {}"),
            Cow::Borrowed(_)
        ));
        assert!(matches!(
            strip_c_block_comments("/* unfinished"),
            Cow::Borrowed(_)
        ));
        assert_eq!(extract_declarations("", Language::Node).unwrap(), vec![]);
        assert_eq!(
            extract_declarations(
                &"function f() {}\n".repeat(MAX_DECLARATIONS + 1),
                Language::Node
            ),
            Err(ExtractError::TooManyDeclarations)
        );
    }

    #[test]
    fn rejects_oversized_source() {
        let source = "a".repeat(MAX_DECLARATION_SOURCE_BYTES + 1);
        assert_eq!(
            extract_declarations(&source, Language::Node),
            Err(ExtractError::SourceTooLarge)
        );
    }

    #[test]
    fn mask_preserves_calls_after_template_interpolation() {
        let source = "function wrap() { const _ = `${42}`; c0(); }\n";
        let masked = matrix_structural_code_view(source, Language::Node);
        assert!(masked.contains("c0"), "masked={masked:?}");
    }

    fn js_utf16_code_unit_count(text: &str) -> usize {
        text.chars().map(|ch| ch.len_utf16()).sum()
    }

    #[test]
    fn matrix_code_view_preserves_js_utf16_length_for_supplementary_chars() {
        let source = "const s = \"🎉\";\nfoo();\n";
        let masked = matrix_structural_code_view(source, Language::Node);
        assert_eq!(
            js_utf16_code_unit_count(&masked),
            js_utf16_code_unit_count(source),
            "masked={masked:?}"
        );
        assert!(masked.contains("foo"), "masked={masked:?}");
    }

    #[test]
    fn matrix_lex_decodes_full_source_for_template_smoke() {
        struct FullSink {
            decoded: u64,
        }
        impl MatrixLexSink for FullSink {
            fn code_span(
                &mut self,
                _source: &str,
                start: usize,
                end: usize,
                _utf16_start: u32,
                _line_start: u32,
            ) {
                self.decoded = self.decoded.saturating_add((end - start) as u64);
            }
            fn masked_span(
                &mut self,
                _source: &str,
                start: usize,
                end: usize,
                _utf16_start: u32,
                _line_start: u32,
            ) {
                self.decoded = self.decoded.saturating_add((end - start) as u64);
            }
            fn newline(&mut self, _byte_offset: usize, _utf16_offset: u32, _line: u32) {}
        }
        let source = "function wrap() { const _ = `${42}`; c0(); }\n";
        let mut sink = FullSink { decoded: 0 };
        let stats = scan_matrix_lex(source, Language::Node, &mut sink).expect("scan");
        assert_eq!(
            stats.lexical_bytes_decoded,
            source.len() as u64,
            "sink decoded={}",
            sink.decoded
        );
    }

    #[test]
    fn decl_line_starter_prefilter_preserves_keyword_hits() {
        assert!(DECL_LINE_STARTERS.windows(2).all(|w| w[0] < w[1]));
        let hits = [
            "export function foo() {}",
            "  async function bar() {}",
            "export default function baz() {}",
            "const x = 1;",
            "def hello():",
            "defmodule Foo do",
            "func (r *T) Method() {}",
            "pub(crate) fn inner() {}",
            "pub struct S;",
            "@interface Foo",
            "-(void)doThing",
            "public function phpFn() {}",
            "default function bareDefault() {}",
        ];
        for line in hits {
            assert!(
                match_keyword_declaration(line).is_some(),
                "expected hit for {line:?}"
            );
        }
        let misses = [
            "return x;",
            "if (x) {}",
            "foo();",
            "  .map(x => x)",
            "{",
            "",
            "    // comment-like but code channel",
            "this.x = 1;",
            "await bar();",
            "import x from 'y';",
        ];
        for line in misses {
            assert!(
                match_keyword_declaration(line).is_none(),
                "expected miss for {line:?}"
            );
        }
    }

    #[test]
    fn language_abi_codes_match_the_official_offline_matrix_order() {
        assert_eq!(
            Language::from_abi(LANGUAGE_UNSPECIFIED).unwrap(),
            Language::Unspecified
        );
        assert_eq!(Language::Node.abi_code(), 0);
        assert_eq!(Language::Kotlin.abi_code(), 12);
        assert_eq!(DeclarationKind::Function.abi_code(), 0);
        assert_eq!(DeclarationKind::Method.abi_code(), 3);
        assert!(Language::from_abi(99).is_err());
    }
}
