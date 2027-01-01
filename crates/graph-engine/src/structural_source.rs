//! Versioned bounded lexical IR (declarations, export pairs, call sites).
//! TypeScript remains semantic authority. No full code view on the production wire.

use crate::extract::{
    match_line_declaration, scan_matrix_lex, Declaration, Language, MatrixLexSink, ScanStats,
    MAX_DECLARATIONS,
};
#[cfg(test)]
use crate::matrix_lex::MAX_MATRIX_INTERPOLATION_DEPTH;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

static LAST_INPUT_BYTES: AtomicU64 = AtomicU64::new(0);
static LAST_LEXICAL_BYTES_DECODED: AtomicU64 = AtomicU64::new(0);
static LAST_MASKED_BYTES_REVISITED: AtomicU64 = AtomicU64::new(0);
static LAST_BACKWARD_SCAN_BYTES: AtomicU64 = AtomicU64::new(0);
static LAST_CONSUMER_BYTES_DECODED: AtomicU64 = AtomicU64::new(0);
static LAST_SCANNER_PASSES: AtomicU32 = AtomicU32::new(0);
static LAST_MASKED_OUTPUT_BYTES: AtomicU64 = AtomicU64::new(0);
static LAST_SOURCE_PREPASS_COUNT: AtomicU32 = AtomicU32::new(0);
static LAST_RETAINED_CHAR_BUFFER_BYTES: AtomicU64 = AtomicU64::new(0);
static LAST_RETAINED_OFFSET_BUFFER_BYTES: AtomicU64 = AtomicU64::new(0);
static LAST_RETAINED_MASKED_VIEW_BYTES: AtomicU64 = AtomicU64::new(0);

pub(crate) fn structural_last_scan_stats() -> ScanStats {
    ScanStats {
        input_bytes: LAST_INPUT_BYTES.load(Ordering::Relaxed),
        lexical_bytes_decoded: LAST_LEXICAL_BYTES_DECODED.load(Ordering::Relaxed),
        masked_bytes_revisited: LAST_MASKED_BYTES_REVISITED.load(Ordering::Relaxed),
        backward_scan_bytes: LAST_BACKWARD_SCAN_BYTES.load(Ordering::Relaxed),
        consumer_bytes_decoded: LAST_CONSUMER_BYTES_DECODED.load(Ordering::Relaxed),
        scanner_passes: LAST_SCANNER_PASSES.load(Ordering::Relaxed),
        masked_output_bytes_allocated: LAST_MASKED_OUTPUT_BYTES.load(Ordering::Relaxed),
        source_prepass_count: LAST_SOURCE_PREPASS_COUNT.load(Ordering::Relaxed),
        retained_char_buffer_bytes: LAST_RETAINED_CHAR_BUFFER_BYTES.load(Ordering::Relaxed),
        retained_offset_buffer_bytes: LAST_RETAINED_OFFSET_BUFFER_BYTES.load(Ordering::Relaxed),
        retained_masked_view_bytes: LAST_RETAINED_MASKED_VIEW_BYTES.load(Ordering::Relaxed),
    }
}

pub(crate) fn structural_last_bytes_visited() -> u64 {
    structural_last_scan_stats().lexical_bytes_decoded
}

fn store_last_scan_stats(stats: ScanStats) {
    LAST_INPUT_BYTES.store(stats.input_bytes, Ordering::Relaxed);
    LAST_LEXICAL_BYTES_DECODED.store(stats.lexical_bytes_decoded, Ordering::Relaxed);
    LAST_MASKED_BYTES_REVISITED.store(stats.masked_bytes_revisited, Ordering::Relaxed);
    LAST_BACKWARD_SCAN_BYTES.store(stats.backward_scan_bytes, Ordering::Relaxed);
    LAST_CONSUMER_BYTES_DECODED.store(stats.consumer_bytes_decoded, Ordering::Relaxed);
    LAST_SCANNER_PASSES.store(stats.scanner_passes, Ordering::Relaxed);
    LAST_MASKED_OUTPUT_BYTES.store(stats.masked_output_bytes_allocated, Ordering::Relaxed);
    LAST_SOURCE_PREPASS_COUNT.store(stats.source_prepass_count, Ordering::Relaxed);
    LAST_RETAINED_CHAR_BUFFER_BYTES.store(stats.retained_char_buffer_bytes, Ordering::Relaxed);
    LAST_RETAINED_OFFSET_BUFFER_BYTES.store(stats.retained_offset_buffer_bytes, Ordering::Relaxed);
    LAST_RETAINED_MASKED_VIEW_BYTES.store(stats.retained_masked_view_bytes, Ordering::Relaxed);
}

pub const STRUCTURAL_SOURCE_CONTRACT_VERSION: u32 = 2;
pub const MAX_STRUCTURAL_SOURCE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_STRUCTURAL_CALL_SITES: usize = 65_536;
pub const MAX_STRUCTURAL_EXPORT_PAIRS: usize = 8_192;
/// Upper bound for encoded SSA2 payload before allocation.
pub const MAX_STRUCTURAL_WIRE_BYTES: usize = 8 * 1024 * 1024;

const WIRE_MAGIC: &[u8; 4] = b"SSA2";
const WIRE_FLAG_TRUNCATED: u8 = 1;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StructuralError {
    InvalidLanguage,
    SourceTooLarge,
    InvalidUtf8,
    TooManyDeclarations,
    TooManyCallSites,
    TooManyExportPairs,
    NestingLimit,
    OutputTooSmall,
    WireInvalid,
}

impl StructuralError {
    pub const fn abi_code(self) -> i32 {
        match self {
            Self::InvalidLanguage => -11,
            Self::SourceTooLarge => -12,
            Self::TooManyDeclarations => -13,
            Self::InvalidUtf8 => -14,
            Self::OutputTooSmall => -15,
            Self::TooManyCallSites => -17,
            Self::TooManyExportPairs => -18,
            Self::NestingLimit => -19,
            Self::WireInvalid => -21,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallSiteRecord {
    pub name: String,
    /// UTF-16 code unit index matching TypeScript string indices.
    pub index: u32,
    pub line: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StructuralAnalysis {
    pub declarations: Vec<Declaration>,
    pub export_pairs: Vec<(String, String)>,
    pub call_sites: Vec<CallSiteRecord>,
    pub truncated: bool,
    pub declarations_truncated: bool,
    pub non_declaration_truncated: bool,
    pub(crate) scan_stats: ScanStats,
}

struct ExportNameMap {
    order: Vec<String>,
    map: HashMap<String, String>,
}

impl ExportNameMap {
    fn set(&mut self, exported: String, local: String) {
        if self.map.contains_key(&exported) {
            self.map.insert(exported, local);
        } else {
            self.order.push(exported.clone());
            self.map.insert(exported, local);
        }
    }

    fn into_pairs(self) -> Vec<(String, String)> {
        self.order
            .into_iter()
            .map(|exported| {
                let local = self.map.get(&exported).cloned().unwrap_or_default();
                (exported, local)
            })
            .collect()
    }
}

pub fn analyze_structural_source(
    source: &str,
    language: Language,
) -> Result<StructuralAnalysis, StructuralError> {
    crate::structural_source_session::record_structural_analysis_invocation();
    if source.len() > MAX_STRUCTURAL_SOURCE_BYTES {
        return Err(StructuralError::SourceTooLarge);
    }
    std::str::from_utf8(source.as_bytes()).map_err(|_| StructuralError::InvalidUtf8)?;
    let analysis = lex_event_scan(source, language, false, MAX_STRUCTURAL_CALL_SITES)?.0;
    store_last_scan_stats(analysis.scan_stats);
    Ok(analysis)
}

/// Same structural analysis as [`analyze_structural_source`], plus a matrix code
/// view built in the same lex pass so SSA3 encode does not remask.
pub fn analyze_structural_source_with_code_view(
    source: &str,
    language: Language,
) -> Result<(StructuralAnalysis, String), StructuralError> {
    analyze_with_code_view_limit(
        source,
        language,
        MAX_STRUCTURAL_CALL_SITES,
        MAX_STRUCTURAL_SOURCE_BYTES,
    )
}

/// Internal pipeline IR is not serialized as SSA2/SSA3. Its raw call-site budget
/// is independent of the smaller public structural wire budget.
pub(crate) const MAX_PIPELINE_CALL_SITES: usize = 262_144;
/// A 4MiB raw source admitted with latin1 may require twice as many UTF-8 bytes.
pub(crate) const MAX_PIPELINE_DECODED_SOURCE_BYTES: usize = 8 * 1024 * 1024;

pub(crate) fn analyze_pipeline_source_with_code_view(
    source: &str,
    language: Language,
) -> Result<(StructuralAnalysis, String), StructuralError> {
    analyze_with_code_view_limit(
        source,
        language,
        MAX_PIPELINE_CALL_SITES,
        MAX_PIPELINE_DECODED_SOURCE_BYTES,
    )
}

fn analyze_with_code_view_limit(
    source: &str,
    language: Language,
    call_site_limit: usize,
    source_byte_limit: usize,
) -> Result<(StructuralAnalysis, String), StructuralError> {
    crate::structural_source_session::record_structural_analysis_invocation();
    if source.len() > source_byte_limit {
        return Err(StructuralError::SourceTooLarge);
    }
    std::str::from_utf8(source.as_bytes()).map_err(|_| StructuralError::InvalidUtf8)?;
    let (mut analysis, code_view) = lex_event_scan(source, language, true, call_site_limit)?;
    analysis.scan_stats.masked_output_bytes_allocated = code_view.len() as u64;
    analysis.scan_stats.retained_masked_view_bytes = code_view.len() as u64;
    store_last_scan_stats(analysis.scan_stats);
    Ok((analysis, code_view))
}

#[inline]
fn is_call_control_name(name: &str) -> bool {
    matches!(
        name,
        "alignof"
            | "assert"
            | "case"
            | "catch"
            | "delete"
            | "elif"
            | "else"
            | "ensure"
            | "for"
            | "goto"
            | "if"
            | "new"
            | "offsetof"
            | "rescue"
            | "return"
            | "sizeof"
            | "static_assert"
            | "switch"
            | "throw"
            | "typedef"
            | "unless"
            | "until"
            | "using"
            | "when"
            | "while"
    )
}

fn lex_event_scan(
    source: &str,
    language: Language,
    retain_code_view: bool,
    call_site_limit: usize,
) -> Result<(StructuralAnalysis, String), StructuralError> {
    let mut sink = StructuralMatrixSink::new(source, language, retain_code_view, call_site_limit);
    let scan_stats = scan_matrix_lex(source, language, &mut sink).map_err(|error| match error {
        crate::matrix_lex::LexError::NestingLimit => StructuralError::NestingLimit,
    })?;
    sink.finish(scan_stats)
}

struct StructuralMatrixSink<'a> {
    source: &'a str,
    language: Language,
    truncated: bool,
    declarations_truncated: bool,
    non_declaration_truncated: bool,
    declarations: Vec<Declaration>,
    export_map: ExportNameMap,
    call_sites: Vec<CallSiteRecord>,
    line_buf: String,
    line_buf_line: u32,
    call_scan: StreamingCallScanner,
    retain_code_view: bool,
    code_view: String,
}

impl<'a> StructuralMatrixSink<'a> {
    fn new(
        source: &'a str,
        language: Language,
        retain_code_view: bool,
        call_site_limit: usize,
    ) -> Self {
        Self {
            source,
            language,
            truncated: false,
            declarations_truncated: false,
            non_declaration_truncated: false,
            declarations: Vec::new(),
            export_map: ExportNameMap {
                order: Vec::new(),
                map: HashMap::new(),
            },
            call_sites: Vec::new(),
            line_buf: String::new(),
            line_buf_line: 1,
            call_scan: StreamingCallScanner::new(language, call_site_limit),
            retain_code_view,
            code_view: if retain_code_view {
                String::with_capacity(source.len())
            } else {
                String::new()
            },
        }
    }

    fn finish(
        mut self,
        mut scan_stats: ScanStats,
    ) -> Result<(StructuralAnalysis, String), StructuralError> {
        flush_declaration_line(
            &self.line_buf,
            self.line_buf_line,
            self.language,
            &mut self.declarations,
            &mut self.truncated,
            &mut self.declarations_truncated,
        );
        self.call_scan.finish();
        if self.call_scan.take_truncated() {
            self.truncated = true;
            self.non_declaration_truncated = true;
        }
        scan_stats.consumer_bytes_decoded = self.call_scan.bytes_decoded();
        self.call_sites = self.call_scan.into_sites();
        Ok((
            StructuralAnalysis {
                declarations: self.declarations,
                export_pairs: self.export_map.into_pairs(),
                call_sites: self.call_sites,
                truncated: self.truncated,
                declarations_truncated: self.declarations_truncated,
                non_declaration_truncated: self.non_declaration_truncated,
                scan_stats,
            },
            self.code_view,
        ))
    }

    fn feed_logical(&mut self, logical: char, byte_len: u32) {
        self.call_scan.feed_logical(logical, byte_len);
    }

    fn append_code_slice(&mut self, start: usize, end: usize, line_start: u32) {
        let Some(slice) = self.source.get(start..end) else {
            return;
        };
        if self.retain_code_view {
            self.code_view.push_str(slice);
        }
        if slice.is_ascii() {
            self.append_ascii_code_bytes(slice.as_bytes(), start, end, line_start);
            return;
        }
        let mut line = line_start;
        let mut chunk_start = start;
        let mut cursor = start;
        while cursor < end {
            let Some(ch) = self
                .source
                .get(cursor..end)
                .and_then(|tail| tail.chars().next())
            else {
                return;
            };
            self.feed_logical(ch, ch.len_utf8() as u32);
            if ch == 'e'
                && self
                    .source
                    .get(cursor..end)
                    .is_some_and(|tail| tail.starts_with("export"))
            {
                let _ = self.try_export_block_at(cursor, end);
            }
            if ch == '\n' {
                self.line_buf.push_str(&self.source[chunk_start..cursor]);
                flush_declaration_line(
                    &self.line_buf,
                    line,
                    self.language,
                    &mut self.declarations,
                    &mut self.truncated,
                    &mut self.declarations_truncated,
                );
                self.line_buf.clear();
                line += 1;
                chunk_start = cursor + ch.len_utf8();
            }
            cursor += ch.len_utf8();
        }
        if chunk_start < end {
            self.line_buf.push_str(&self.source[chunk_start..end]);
            self.line_buf_line = line;
        }
    }

    /// Single-pass ASCII code span: bulk Ident runs + AfterIdent ws + Normal
    /// punctuation, with decls/exports in the same walk (no second pass).
    fn append_ascii_code_bytes(
        &mut self,
        bytes: &[u8],
        abs_start: usize,
        abs_end: usize,
        line_start: u32,
    ) {
        let dollar = self.call_scan.dollar();
        let objc = self.call_scan.objc();
        let mut line = line_start;
        let mut chunk_start = 0usize;
        let mut i = 0usize;
        while i < bytes.len() {
            // AfterIdent: bulk horizontal whitespace.
            if matches!(self.call_scan.phase, CallScanPhase::AfterIdent { .. }) {
                let run = i;
                while i < bytes.len() && ascii_horizontal_ws(bytes[i]) {
                    i += 1;
                }
                if i > run {
                    self.call_scan.advance_ascii((i - run) as u32);
                    continue;
                }
            }

            // Ident: bulk continue bytes into ident_buf.
            if matches!(self.call_scan.phase, CallScanPhase::Ident { .. }) {
                let run = i;
                while i < bytes.len() && ascii_ident_continue(bytes[i], dollar) {
                    i += 1;
                }
                if i > run {
                    self.scan_exports_in_ascii_range(bytes, abs_start, abs_end, run, i);
                    self.call_scan
                        .push_ident_ascii(&bytes[run..i], (i - run) as u32);
                    continue;
                }
            }

            // Normal: start a full Ident run in one push_str.
            if matches!(self.call_scan.phase, CallScanPhase::Normal)
                && !self.call_scan.prev_ident_continue
                && i < bytes.len()
                && ascii_ident_start(bytes[i])
            {
                let run = i;
                i += 1;
                while i < bytes.len() && ascii_ident_continue(bytes[i], dollar) {
                    i += 1;
                }
                self.scan_exports_in_ascii_range(bytes, abs_start, abs_end, run, i);
                self.call_scan
                    .begin_ident_ascii(&bytes[run..i], (i - run) as u32);
                continue;
            }

            // Normal: bulk-skip punctuation (not nl/cr/ident-start/`[` for objc).
            if matches!(self.call_scan.phase, CallScanPhase::Normal) {
                let run = i;
                while i < bytes.len() {
                    let b = bytes[i];
                    if b == b'\n' || b == b'\r' || ascii_ident_start(b) || (objc && b == b'[') {
                        break;
                    }
                    i += 1;
                }
                if i > run {
                    self.call_scan.bulk_normal_ascii(&bytes[run..i], dollar);
                    continue;
                }
            }

            let b = bytes[i];
            if b == b'e' && bytes.len() - i >= 6 && bytes[i..].starts_with(b"export") {
                let _ = self.try_export_block_at(abs_start + i, abs_end);
            }
            self.call_scan.feed_logical(b as char, 1);
            if b == b'\n' {
                // SAFETY: bytes is ASCII so slice[chunk_start..i] is valid UTF-8.
                let piece = std::str::from_utf8(&bytes[chunk_start..i]).expect("ascii");
                if self.line_buf.is_empty() {
                    flush_declaration_line(
                        piece,
                        line,
                        self.language,
                        &mut self.declarations,
                        &mut self.truncated,
                        &mut self.declarations_truncated,
                    );
                } else {
                    self.line_buf.push_str(piece);
                    flush_declaration_line(
                        &self.line_buf,
                        line,
                        self.language,
                        &mut self.declarations,
                        &mut self.truncated,
                        &mut self.declarations_truncated,
                    );
                    self.line_buf.clear();
                }
                line += 1;
                chunk_start = i + 1;
            }
            i += 1;
        }
        if chunk_start < bytes.len() {
            let piece = std::str::from_utf8(&bytes[chunk_start..]).expect("ascii");
            self.line_buf.push_str(piece);
            self.line_buf_line = line;
        }
    }

    #[inline]
    fn scan_exports_in_ascii_range(
        &mut self,
        bytes: &[u8],
        abs_start: usize,
        abs_end: usize,
        from: usize,
        to: usize,
    ) {
        let mut k = from;
        while k < to {
            if bytes[k] == b'e' && bytes.len() - k >= 6 && bytes[k..].starts_with(b"export") {
                let _ = self.try_export_block_at(abs_start + k, abs_end);
            }
            k += 1;
        }
    }

    fn append_masked_slice(&mut self, start: usize, end: usize) {
        let Some(slice) = self.source.get(start..end) else {
            return;
        };
        // ASCII masked runs are almost always spaces-equivalent: bulk-fill code_view
        // and advance the call scanner without per-character state churn.
        if slice.is_ascii() {
            let bytes = slice.as_bytes();
            let mut i = 0usize;
            while i < bytes.len() {
                if bytes[i] == b'\n' {
                    if self.retain_code_view {
                        self.code_view.push('\n');
                    }
                    self.feed_logical('\n', 1);
                    flush_declaration_line(
                        &self.line_buf,
                        self.line_buf_line,
                        self.language,
                        &mut self.declarations,
                        &mut self.truncated,
                        &mut self.declarations_truncated,
                    );
                    self.line_buf.clear();
                    self.line_buf_line = self.line_buf_line.saturating_add(1);
                    i += 1;
                    continue;
                }
                if bytes[i] == b'\r' {
                    if self.retain_code_view {
                        self.code_view.push('\r');
                    }
                    self.feed_logical('\r', 1);
                    i += 1;
                    continue;
                }
                let run_start = i;
                while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                    i += 1;
                }
                let run_len = i - run_start;
                if run_len == 0 {
                    continue;
                }
                if self.retain_code_view {
                    self.code_view.extend(std::iter::repeat(' ').take(run_len));
                }
                self.call_scan.feed_masked_ascii_spaces(run_len as u32);
            }
            return;
        }
        for (_, ch) in slice.char_indices() {
            if ch == '\n' {
                if self.retain_code_view {
                    self.code_view.push('\n');
                }
                self.feed_logical('\n', ch.len_utf8() as u32);
                flush_declaration_line(
                    &self.line_buf,
                    self.line_buf_line,
                    self.language,
                    &mut self.declarations,
                    &mut self.truncated,
                    &mut self.declarations_truncated,
                );
                self.line_buf.clear();
                self.line_buf_line = self.line_buf_line.saturating_add(1);
            } else if ch == '\r' {
                if self.retain_code_view {
                    self.code_view.push('\r');
                }
                self.feed_logical('\r', ch.len_utf8() as u32);
            } else {
                if self.retain_code_view {
                    for _ in 0..ch.len_utf16() {
                        self.code_view.push(' ');
                    }
                }
                self.feed_logical(' ', ch.len_utf8() as u32);
            }
        }
    }

    fn try_export_block_at(&mut self, export_at: usize, span_end: usize) -> Option<usize> {
        let tail = self.source.get(export_at..span_end)?;
        if !export_brace_prefix(tail) {
            return None;
        }
        let rel_brace = tail.as_bytes().iter().position(|byte| *byte == b'{')?;
        let body_start = export_at + rel_brace + 1;
        let body_tail = self.source.get(body_start..span_end)?;
        let rel_close = body_tail.as_bytes().iter().position(|byte| *byte == b'}')?;
        let body_end = body_start + rel_close;
        for part in self.source[body_start..body_end].split(',') {
            if self.export_map.order.len() >= MAX_STRUCTURAL_EXPORT_PAIRS {
                self.truncated = true;
                self.non_declaration_truncated = true;
                return Some(body_end + 1);
            }
            let item = part.trim();
            if item.is_empty() || item.starts_with("type ") {
                continue;
            }
            if let Some((exported, local)) = parse_export_alias(item) {
                self.export_map.set(exported, local);
            } else if let Some(name) = parse_simple_export_ident(item) {
                self.export_map.set(name.clone(), name);
            }
        }
        Some(body_end + 1)
    }
}

impl MatrixLexSink for StructuralMatrixSink<'_> {
    fn code_span(
        &mut self,
        _source: &str,
        start: usize,
        end: usize,
        utf16_start: u32,
        line_start: u32,
    ) {
        self.call_scan.set_span_cursor(utf16_start, line_start);
        self.append_code_slice(start, end, line_start);
    }

    fn masked_span(
        &mut self,
        _source: &str,
        start: usize,
        end: usize,
        utf16_start: u32,
        line_start: u32,
    ) {
        self.call_scan.set_span_cursor(utf16_start, line_start);
        self.append_masked_slice(start, end);
    }

    fn newline(&mut self, _byte_offset: usize, _utf16_offset: u32, _line: u32) {}
}

struct StreamingCallScanner {
    language: Language,
    call_site_limit: usize,
    sites: Vec<CallSiteRecord>,
    utf16: u32,
    line: u32,
    prev_ident_continue: bool,
    truncated: bool,
    bytes_decoded: u64,
    phase: CallScanPhase,
    /// Reused across Ident/AfterIdent so ordinary idents do not allocate per token.
    ident_buf: String,
}

enum CallScanPhase {
    Normal,
    Ident {
        start_utf16: u32,
        start_line: u32,
    },
    AfterIdent {
        start_utf16: u32,
        start_line: u32,
    },
    ObjcInIdent {
        identifier_ordinal: u32,
        name: String,
        start_utf16: u32,
        start_line: u32,
    },
    ObjcAfterIdent {
        identifier_ordinal: u32,
        name: String,
        start_utf16: u32,
        start_line: u32,
    },
    InsideObjc {
        identifier_ordinal: u32,
    },
}

impl StreamingCallScanner {
    fn new(language: Language, call_site_limit: usize) -> Self {
        Self {
            language,
            call_site_limit,
            sites: Vec::new(),
            utf16: 0,
            line: 1,
            prev_ident_continue: false,
            truncated: false,
            bytes_decoded: 0,
            phase: CallScanPhase::Normal,
            ident_buf: String::with_capacity(32),
        }
    }

    fn set_span_cursor(&mut self, utf16: u32, line: u32) {
        self.utf16 = utf16;
        self.line = line;
    }

    fn bytes_decoded(&self) -> u64 {
        self.bytes_decoded
    }

    #[inline]
    fn advance_ascii(&mut self, count: u32) {
        self.bytes_decoded = self.bytes_decoded.saturating_add(u64::from(count));
        self.utf16 = self.utf16.saturating_add(count);
    }

    #[inline]
    fn begin_ident_ascii(&mut self, bytes: &[u8], count: u32) {
        self.ident_buf.clear();
        self.ident_buf
            .push_str(std::str::from_utf8(bytes).expect("ascii"));
        self.phase = CallScanPhase::Ident {
            start_utf16: self.utf16,
            start_line: self.line,
        };
        self.advance_ascii(count);
        self.prev_ident_continue = bytes
            .last()
            .is_some_and(|b| ascii_ident_continue(*b, self.dollar()));
    }

    #[inline]
    fn push_ident_ascii(&mut self, bytes: &[u8], count: u32) {
        self.ident_buf
            .push_str(std::str::from_utf8(bytes).expect("ascii"));
        self.advance_ascii(count);
        self.prev_ident_continue = true;
    }

    #[inline]
    fn bulk_normal_ascii(&mut self, bytes: &[u8], dollar: bool) {
        let count = bytes.len() as u32;
        self.advance_ascii(count);
        if let Some(&last) = bytes.last() {
            self.prev_ident_continue = ascii_ident_continue(last, dollar);
        }
    }

    /// Bulk-advance through ASCII masked spaces (comments/strings). Preserves
    /// AfterIdent across the run so `foo/*x*/()` still binds, matching per-space feeds.
    fn feed_masked_ascii_spaces(&mut self, count: u32) {
        if count == 0 {
            return;
        }
        if matches!(
            self.phase,
            CallScanPhase::InsideObjc { .. }
                | CallScanPhase::ObjcInIdent { .. }
                | CallScanPhase::ObjcAfterIdent { .. }
        ) {
            for _ in 0..count {
                self.feed_logical(' ', 1);
            }
            return;
        }
        if let CallScanPhase::Ident {
            start_utf16,
            start_line,
        } = self.phase
        {
            self.phase = CallScanPhase::AfterIdent {
                start_utf16,
                start_line,
            };
        }
        self.bytes_decoded = self.bytes_decoded.saturating_add(u64::from(count));
        self.utf16 = self.utf16.saturating_add(count);
        self.prev_ident_continue = false;
    }

    fn consume_logical(&mut self, logical: char, byte_len: u32) {
        self.bytes_decoded = self.bytes_decoded.saturating_add(u64::from(byte_len));
        self.utf16 = self.utf16.saturating_add(logical.len_utf16() as u32);
        if logical == '\n' {
            self.line = self.line.saturating_add(1);
        }
    }

    fn into_sites(self) -> Vec<CallSiteRecord> {
        self.sites
    }

    fn take_truncated(&mut self) -> bool {
        std::mem::replace(&mut self.truncated, false)
    }

    fn dollar(&self) -> bool {
        matches!(self.language, Language::Node | Language::Unspecified)
    }

    fn bare(&self) -> bool {
        matches!(self.language, Language::Ruby | Language::Elixir)
    }

    fn objc(&self) -> bool {
        matches!(self.language, Language::ObjectiveCMatlab)
    }

    fn push_site(&mut self, name: String, start_utf16: u32, start_line: u32) {
        if self.sites.len() >= self.call_site_limit {
            self.truncated = true;
            return;
        }
        self.sites.push(CallSiteRecord {
            name,
            index: start_utf16,
            line: start_line,
        });
    }

    fn commit_after_ident(&mut self, paren: bool, line_end: bool) {
        if let CallScanPhase::AfterIdent {
            start_utf16,
            start_line,
        } = std::mem::replace(&mut self.phase, CallScanPhase::Normal)
        {
            let take = !self.ident_buf.is_empty()
                && !is_call_control_name(&self.ident_buf)
                && (paren || (self.bare() && line_end));
            if take {
                self.push_site(self.ident_buf.clone(), start_utf16, start_line);
            }
            self.ident_buf.clear();
        }
    }

    fn finish(&mut self) {
        self.commit_after_ident(false, true);
    }

    fn feed_logical(&mut self, logical: char, byte_len: u32) {
        if matches!(
            self.phase,
            CallScanPhase::InsideObjc { .. }
                | CallScanPhase::ObjcInIdent { .. }
                | CallScanPhase::ObjcAfterIdent { .. }
        ) {
            self.feed_objc(logical);
            self.consume_logical(logical, byte_len);
            return;
        }

        if logical == '\n' {
            if let CallScanPhase::Ident {
                start_utf16,
                start_line,
            } = std::mem::replace(&mut self.phase, CallScanPhase::Normal)
            {
                self.phase = CallScanPhase::AfterIdent {
                    start_utf16,
                    start_line,
                };
            }
            self.commit_after_ident(false, true);
            self.prev_ident_continue = false;
            self.consume_logical(logical, byte_len);
            return;
        }
        if logical == '\r' {
            self.prev_ident_continue = false;
            self.consume_logical(logical, byte_len);
            return;
        }

        if let CallScanPhase::AfterIdent {
            start_utf16,
            start_line,
        } = &self.phase
        {
            let start_utf16 = *start_utf16;
            let start_line = *start_line;
            if is_horizontal_ws(logical) {
                self.consume_logical(logical, byte_len);
                return;
            }
            if logical == '(' {
                if !self.ident_buf.is_empty() && !is_call_control_name(&self.ident_buf) {
                    self.push_site(self.ident_buf.clone(), start_utf16, start_line);
                }
                self.ident_buf.clear();
                self.phase = CallScanPhase::Normal;
                self.prev_ident_continue = false;
                self.consume_logical(logical, byte_len);
                return;
            }
            self.commit_after_ident(false, false);
        }

        if self.objc() && logical == '[' && matches!(self.phase, CallScanPhase::Normal) {
            self.phase = CallScanPhase::InsideObjc {
                identifier_ordinal: 0,
            };
            self.prev_ident_continue = false;
            self.consume_logical(logical, byte_len);
            return;
        }

        if let CallScanPhase::Ident {
            start_utf16,
            start_line,
        } = &self.phase
        {
            let start_utf16 = *start_utf16;
            let start_line = *start_line;
            if is_ident_continue(logical, self.dollar()) {
                self.ident_buf.push(logical);
                self.prev_ident_continue = true;
                self.consume_logical(logical, byte_len);
                return;
            }
            if self.bare() && (logical == '!' || logical == '?') {
                self.ident_buf.push(logical);
                self.prev_ident_continue = false;
                self.consume_logical(logical, byte_len);
                return;
            }
            self.phase = CallScanPhase::AfterIdent {
                start_utf16,
                start_line,
            };
            self.prev_ident_continue = false;
            self.feed_logical(logical, byte_len);
            return;
        }

        if is_ident_start(logical) && !self.prev_ident_continue {
            self.ident_buf.clear();
            self.ident_buf.push(logical);
            self.phase = CallScanPhase::Ident {
                start_utf16: self.utf16,
                start_line: self.line,
            };
            self.prev_ident_continue = is_ident_continue(logical, self.dollar());
            self.consume_logical(logical, byte_len);
            return;
        }

        self.prev_ident_continue = is_ident_continue(logical, self.dollar());
        self.consume_logical(logical, byte_len);
    }

    fn feed_objc(&mut self, logical: char) {
        if logical == ']' {
            if let CallScanPhase::ObjcInIdent {
                identifier_ordinal,
                name,
                start_utf16,
                start_line,
            } = std::mem::replace(&mut self.phase, CallScanPhase::Normal)
            {
                if identifier_ordinal == 1 && !name.is_empty() && !is_call_control_name(&name) {
                    self.push_site(name, start_utf16, start_line);
                }
            }
            if let CallScanPhase::ObjcAfterIdent {
                identifier_ordinal,
                name,
                start_utf16,
                start_line,
            } = std::mem::replace(&mut self.phase, CallScanPhase::Normal)
            {
                let selector = identifier_ordinal == 1;
                if selector && !name.is_empty() && !is_call_control_name(&name) {
                    self.push_site(name, start_utf16, start_line);
                }
            }
            self.phase = CallScanPhase::Normal;
            return;
        }
        if logical == '\n' {
            return;
        }
        match std::mem::replace(&mut self.phase, CallScanPhase::Normal) {
            CallScanPhase::InsideObjc { identifier_ordinal } => {
                if is_ident_start(logical) {
                    self.phase = CallScanPhase::ObjcInIdent {
                        identifier_ordinal,
                        name: logical.to_string(),
                        start_utf16: self.utf16,
                        start_line: self.line,
                    };
                } else {
                    self.phase = CallScanPhase::InsideObjc { identifier_ordinal };
                }
            }
            CallScanPhase::ObjcInIdent {
                identifier_ordinal,
                mut name,
                start_utf16,
                start_line,
            } => {
                if is_ident_continue(logical, false) {
                    name.push(logical);
                    self.phase = CallScanPhase::ObjcInIdent {
                        identifier_ordinal,
                        name,
                        start_utf16,
                        start_line,
                    };
                    return;
                }
                self.phase = CallScanPhase::ObjcAfterIdent {
                    identifier_ordinal,
                    name,
                    start_utf16,
                    start_line,
                };
                self.feed_objc(logical);
            }
            CallScanPhase::ObjcAfterIdent {
                identifier_ordinal,
                name,
                start_utf16,
                start_line,
            } => {
                if is_horizontal_ws(logical) {
                    self.phase = CallScanPhase::ObjcAfterIdent {
                        identifier_ordinal,
                        name,
                        start_utf16,
                        start_line,
                    };
                    return;
                }
                let selector =
                    identifier_ordinal == 1 || (identifier_ordinal > 1 && logical == ':');
                if selector && !name.is_empty() && !is_call_control_name(&name) {
                    self.push_site(name, start_utf16, start_line);
                }
                let next_ordinal = identifier_ordinal.saturating_add(1);
                if logical == ':' {
                    self.phase = CallScanPhase::ObjcInIdent {
                        identifier_ordinal: next_ordinal,
                        name: String::new(),
                        start_utf16: self.utf16,
                        start_line: self.line,
                    };
                    return;
                }
                if is_ident_start(logical) {
                    self.phase = CallScanPhase::ObjcInIdent {
                        identifier_ordinal: next_ordinal,
                        name: logical.to_string(),
                        start_utf16: self.utf16,
                        start_line: self.line,
                    };
                    return;
                }
                self.phase = CallScanPhase::InsideObjc {
                    identifier_ordinal: next_ordinal,
                };
            }
            other => {
                self.phase = other;
            }
        }
    }
}

fn export_brace_prefix(tail: &str) -> bool {
    tail.starts_with("export {")
        || tail.starts_with("export{")
        || tail.starts_with("export\t{")
        || tail.starts_with("export\n{")
}

fn flush_declaration_line(
    line: &str,
    line_number: u32,
    language: Language,
    declarations: &mut Vec<Declaration>,
    truncated: &mut bool,
    declarations_truncated: &mut bool,
) {
    if let Some((name, kind)) = match_line_declaration(line, language) {
        if declarations.len() >= MAX_DECLARATIONS {
            *truncated = true;
            *declarations_truncated = true;
        } else {
            // Keep a bounded prefix so callers can publish proven facts while
            // marking the omitted suffix unknown. Clearing the whole vector at
            // the limit discarded valid work and made the pipeline fail closed
            // without a useful truncation result.
            declarations.push(Declaration {
                name,
                kind,
                line: line_number,
            });
        }
    }
}

fn parse_export_alias(item: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = item.split_whitespace().collect();
    if parts.len() == 3 && parts[1] == "as" {
        return Some((parts[2].to_owned(), parts[0].to_owned()));
    }
    None
}

fn parse_simple_export_ident(item: &str) -> Option<String> {
    let name = item.trim();
    let mut chars = name.chars();
    let first = chars.next()?;
    if !matches!(first, 'A'..='Z' | 'a'..='z' | '_' | '$') {
        return None;
    }
    if chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$') {
        Some(name.to_owned())
    } else {
        None
    }
}

pub fn encode_structural_wire_bounded(
    analysis: &StructuralAnalysis,
    output_capacity: usize,
) -> Result<Vec<u8>, StructuralError> {
    let decl_count = analysis.declarations.len();
    let export_count = analysis.export_pairs.len();
    let call_count = analysis.call_sites.len();
    if decl_count > MAX_DECLARATIONS
        || export_count > MAX_STRUCTURAL_EXPORT_PAIRS
        || call_count > MAX_STRUCTURAL_CALL_SITES
    {
        return Err(StructuralError::WireInvalid);
    }

    let mut string_table = Vec::new();
    let mut string_index = HashMap::new();
    for d in &analysis.declarations {
        intern_string(&mut string_table, &mut string_index, &d.name);
    }
    for (exported, local) in &analysis.export_pairs {
        intern_string(&mut string_table, &mut string_index, exported);
        intern_string(&mut string_table, &mut string_index, local);
    }
    for c in &analysis.call_sites {
        intern_string(&mut string_table, &mut string_index, &c.name);
    }

    let table_len = string_table.len();
    let needed = 4
        + 4
        + 1
        + 1
        + 4
        + table_len
        + 4
        + decl_count * 13
        + 4
        + export_count * 8
        + 4
        + call_count * 12;
    if needed > MAX_STRUCTURAL_WIRE_BYTES || needed > output_capacity {
        return Err(StructuralError::OutputTooSmall);
    }

    let mut out = Vec::with_capacity(needed);
    out.extend_from_slice(WIRE_MAGIC);
    out.extend_from_slice(&STRUCTURAL_SOURCE_CONTRACT_VERSION.to_le_bytes());
    out.push(if analysis.truncated {
        WIRE_FLAG_TRUNCATED
    } else {
        0
    });
    out.push(0);
    out.extend_from_slice(&(table_len as u32).to_le_bytes());
    out.extend_from_slice(&string_table);

    out.extend_from_slice(&(decl_count as u32).to_le_bytes());
    for d in &analysis.declarations {
        out.extend_from_slice(&d.line.to_le_bytes());
        out.push(d.kind.abi_code() as u8);
        out.extend_from_slice(
            &string_offset(&string_index, &d.name)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(&0u32.to_le_bytes());
    }

    out.extend_from_slice(&(export_count as u32).to_le_bytes());
    for (exported, local) in &analysis.export_pairs {
        out.extend_from_slice(
            &string_offset(&string_index, exported)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(
            &string_offset(&string_index, local)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
    }

    out.extend_from_slice(&(call_count as u32).to_le_bytes());
    for c in &analysis.call_sites {
        out.extend_from_slice(
            &string_offset(&string_index, &c.name)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(&c.index.to_le_bytes());
        out.extend_from_slice(&c.line.to_le_bytes());
    }

    if out.len() != needed || out.len() > output_capacity {
        return Err(StructuralError::OutputTooSmall);
    }
    Ok(out)
}

fn intern_string(
    string_table: &mut Vec<u8>,
    string_index: &mut HashMap<String, u32>,
    value: &str,
) -> u32 {
    if let Some(offset) = string_index.get(value) {
        return *offset;
    }
    let offset = string_table.len() as u32;
    string_index.insert(value.to_owned(), offset);
    string_table.extend_from_slice(value.as_bytes());
    string_table.push(0);
    offset
}

fn string_offset(string_index: &HashMap<String, u32>, value: &str) -> Option<u32> {
    string_index.get(value).copied()
}

pub fn encode_structural_wire(analysis: &StructuralAnalysis) -> Vec<u8> {
    encode_structural_wire_bounded(analysis, MAX_STRUCTURAL_WIRE_BYTES).unwrap_or_default()
}

fn is_ident_start(ch: char) -> bool {
    matches!(ch, 'A'..='Z' | 'a'..='z' | '_' | '$')
}

fn is_ident_continue(ch: char, dollar: bool) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || (dollar && ch == '$')
}

fn is_horizontal_ws(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\u{000b}' | '\u{000c}')
}

#[inline]
fn ascii_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$'
}

#[inline]
fn ascii_ident_continue(b: u8, dollar: bool) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || (dollar && b == b'$')
}

#[inline]
fn ascii_horizontal_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | 0x0b | 0x0c)
}

#[cfg(test)]
mod tests {
    #[test]
    fn declaration_overflow_retains_bounded_prefix_and_marks_truncation() {
        let source = (0..super::MAX_DECLARATIONS + 1)
            .map(|index| format!("export function item_{index}() {{}}\n"))
            .collect::<String>();
        let (analysis, _) =
            super::analyze_pipeline_source_with_code_view(&source, crate::extract::Language::Node)
                .expect("bounded source should produce a usable prefix");
        assert_eq!(analysis.declarations.len(), super::MAX_DECLARATIONS);
        assert!(analysis.truncated);
        assert!(analysis.declarations_truncated);
        assert!(!analysis.non_declaration_truncated);
        assert_eq!(analysis.declarations.first().unwrap().name, "item_0");
        assert_eq!(
            analysis.declarations.last().unwrap().name,
            format!("item_{}", super::MAX_DECLARATIONS - 1)
        );
    }

    #[test]
    fn pipeline_decoded_budget_preserves_public_structural_cap() {
        let source = format!(
            "export function kept() {{}}\n//{}",
            "é".repeat(2 * 1024 * 1024 + 1)
        );
        assert!(matches!(
            super::analyze_structural_source_with_code_view(
                &source,
                crate::extract::Language::Node
            ),
            Err(super::StructuralError::SourceTooLarge)
        ));
        let (analysis, _) =
            super::analyze_pipeline_source_with_code_view(&source, crate::extract::Language::Node)
                .unwrap();
        assert!(analysis.declarations.iter().any(|d| d.name == "kept"));
        let over = " ".repeat(super::MAX_PIPELINE_DECODED_SOURCE_BYTES + 1);
        assert!(matches!(
            super::analyze_pipeline_source_with_code_view(&over, crate::extract::Language::Node),
            Err(super::StructuralError::SourceTooLarge)
        ));
    }

    use super::*;

    #[test]
    fn structural_path_forbids_full_source_scan_helpers() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/structural_source.rs");
        let source = std::fs::read_to_string(path).expect("read structural_source.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(&source);
        for needle in [
            ".find(",
            "build_masked_view_chars",
            "match_indices",
            "drive_matrix_lex_scan",
            "matrix_structural_code_view",
            "extract_declarations",
            "scan_exports_in_range",
            "utf16_index_at_byte",
        ] {
            assert!(
                !production.contains(needle),
                "forbidden `{needle}` in structural path"
            );
        }
    }

    #[test]
    fn calls_survive_multiple_masked_spans_after_identifier() {
        let source = "Optional 'doughnut' (default)\nfoo /*first*/ /*second*/ ();\n";
        let analysis = analyze_structural_source(source, Language::Rust).expect("analyze");
        let names: Vec<_> = analysis
            .call_sites
            .iter()
            .map(|site| site.name.as_str())
            .collect();
        assert_eq!(names, ["Optional", "foo"]);
    }

    #[test]
    fn scan_stats_single_pass_honest() {
        let source = "foo();\n";
        let analysis = analyze_structural_source(source, Language::Node).expect("analyze");
        let stats = analysis.scan_stats;
        assert_eq!(stats.scanner_passes, 1);
        assert_eq!(stats.input_bytes, source.len() as u64);
        assert_eq!(stats.masked_output_bytes_allocated, 0);
        assert_eq!(stats.source_prepass_count, 0);
        assert_eq!(stats.retained_char_buffer_bytes, 0);
        assert_eq!(stats.retained_offset_buffer_bytes, 0);
        assert_eq!(stats.retained_masked_view_bytes, 0);
        assert_eq!(stats.lexical_bytes_decoded, source.len() as u64);
        assert_eq!(stats.masked_bytes_revisited, 0);
        assert_eq!(stats.backward_scan_bytes, 0);
        assert!(stats.consumer_bytes_decoded <= stats.input_bytes);
    }

    #[test]
    fn export_duplicate_last_wins_order_preserved() {
        let source = "export { a, b as a };\n";
        let analysis = analyze_structural_source(source, Language::Node).expect("analyze");
        assert_eq!(analysis.export_pairs.len(), 1);
        assert_eq!(analysis.export_pairs[0].0, "a");
        assert_eq!(analysis.export_pairs[0].1, "b");
    }

    #[test]
    fn call_site_uses_utf16_index() {
        let source = "foo();\n";
        let analysis = analyze_structural_source(source, Language::Node).expect("analyze");
        assert_eq!(
            analysis.call_sites.len(),
            1,
            "calls={:?}",
            analysis.call_sites
        );
        assert_eq!(analysis.call_sites[0].index, 0);
        assert_eq!(analysis.call_sites[0].name, "foo");
    }

    #[test]
    fn objc_bracket_selector_call_site() {
        let source = "- (void)run { [self ping]; }\n";
        let analysis =
            analyze_structural_source(source, Language::ObjectiveCMatlab).expect("analyze");
        assert_eq!(
            analyze_structural_source("[self ping]", Language::ObjectiveCMatlab)
                .expect("bracket only")
                .call_sites
                .len(),
            1,
            "bracket-only subscanner"
        );
        assert_eq!(analysis.call_sites.len(), 1);
        assert_eq!(analysis.call_sites[0].name, "ping");
    }

    #[test]
    fn encode_respects_output_capacity() {
        let analysis = StructuralAnalysis {
            declarations: Vec::new(),
            export_pairs: Vec::new(),
            call_sites: Vec::new(),
            truncated: false,
            declarations_truncated: false,
            non_declaration_truncated: false,
            scan_stats: ScanStats {
                input_bytes: 0,
                lexical_bytes_decoded: 0,
                masked_bytes_revisited: 0,
                backward_scan_bytes: 0,
                consumer_bytes_decoded: 0,
                scanner_passes: 1,
                masked_output_bytes_allocated: 0,
                source_prepass_count: 0,
                retained_char_buffer_bytes: 0,
                retained_offset_buffer_bytes: 0,
                retained_masked_view_bytes: 0,
            },
        };
        assert!(encode_structural_wire_bounded(&analysis, 64).is_ok());
        assert!(encode_structural_wire_bounded(&analysis, 8).is_err());
    }

    #[test]
    fn ssa2_wire_magic() {
        let source = "export { run };\nfunction go() { helper(); }\n";
        let analysis = analyze_structural_source(source, Language::Node).expect("analyze");
        assert!(
            analysis.call_sites.iter().any(|c| c.name == "helper"),
            "calls={:?}",
            analysis.call_sites
        );
        let wire = encode_structural_wire(&analysis);
        assert_eq!(&wire[..4], b"SSA2");
        assert!(!wire.windows(11).any(|w| w == b"function go"));
        assert!(wire.windows(7).any(|w| w == b"helper\0"));
    }

    #[test]
    fn encode_at_exact_capacity_succeeds_one_byte_over_fails() {
        let analysis = StructuralAnalysis {
            declarations: Vec::new(),
            export_pairs: Vec::new(),
            call_sites: Vec::new(),
            truncated: false,
            declarations_truncated: false,
            non_declaration_truncated: false,
            scan_stats: ScanStats {
                input_bytes: 0,
                lexical_bytes_decoded: 0,
                masked_bytes_revisited: 0,
                backward_scan_bytes: 0,
                consumer_bytes_decoded: 0,
                scanner_passes: 1,
                masked_output_bytes_allocated: 0,
                source_prepass_count: 0,
                retained_char_buffer_bytes: 0,
                retained_offset_buffer_bytes: 0,
                retained_masked_view_bytes: 0,
            },
        };
        let needed = encode_structural_wire_bounded(&analysis, MAX_STRUCTURAL_WIRE_BYTES)
            .expect("encode")
            .len();
        assert!(encode_structural_wire_bounded(&analysis, needed).is_ok());
        assert!(encode_structural_wire_bounded(&analysis, needed.saturating_sub(1)).is_err());
    }

    fn build_adversarial_call_dense_source(call_count: usize) -> String {
        let emoji = "🎉".repeat(400);
        let mut calls = String::new();
        for index in 0..call_count {
            if index > 0 {
                calls.push(';');
            }
            use std::fmt::Write;
            write!(calls, "c{index}()").expect("format call");
        }
        format!(
            "{emoji}\r\nexport {{ z }};\r\nfunction wrap() {{\r\n  const _ = `${{42}}`;\r\n  {calls}; tail();\r\n}}\r\n"
        )
    }

    fn utf16_index_at_byte_reference(source: &str, byte: usize) -> u32 {
        source
            .char_indices()
            .take_while(|(offset, _)| *offset < byte)
            .map(|(_, ch)| ch.len_utf16() as u32)
            .sum()
    }

    fn reference_index_of_call_name(source: &str, name: &str) -> Option<u32> {
        let needle = format!("{name}(");
        let byte = source.find(&needle)?;
        Some(utf16_index_at_byte_reference(source, byte))
    }

    #[test]
    fn call_dense_smoke_without_emoji() {
        let calls = (0..5)
            .map(|i| format!("c{i}()"))
            .collect::<Vec<_>>()
            .join(";");
        let source = format!("function wrap() {{ const _ = `${{42}}`; {calls}; tail(); }}\n");
        let analysis = analyze_structural_source(&source, Language::Node).expect("analyze");
        assert!(
            analysis.call_sites.len() >= 6,
            "calls={:?}",
            analysis.call_sites
        );
    }

    #[test]
    fn nesting_limit_rejects_deep_template_interpolation() {
        let mut source = String::from("`");
        for _ in 0..=MAX_MATRIX_INTERPOLATION_DEPTH {
            source.push_str("${");
        }
        source.push('0');
        for _ in 0..=MAX_MATRIX_INTERPOLATION_DEPTH {
            source.push('}');
        }
        source.push('`');
        let err = analyze_structural_source(&source, Language::Node).expect_err("nesting");
        assert_eq!(err, StructuralError::NestingLimit);
    }

    #[test]
    fn adversarial_call_scan_utf16_cursor_linear() {
        let source = build_adversarial_call_dense_source(3500);
        let analysis = analyze_structural_source(&source, Language::Node).expect("analyze");
        let stats = analysis.scan_stats;
        assert!(stats.consumer_bytes_decoded <= stats.input_bytes);
        assert_eq!(stats.masked_bytes_revisited, 0);
        assert_eq!(stats.backward_scan_bytes, 0);
        assert!(
            analysis.call_sites.len() >= 3500,
            "calls={}",
            analysis.call_sites.len()
        );
        for name in ["c0", "c3499", "tail"] {
            let expected = reference_index_of_call_name(&source, name).expect("needle");
            let site = analysis
                .call_sites
                .iter()
                .find(|site| site.name == name)
                .unwrap_or_else(|| panic!("missing call {name}"));
            assert_eq!(site.index, expected, "index drift for {name}");
        }
    }

    #[test]
    fn reexport_embedded_export_block_still_binds() {
        let source = "const reexport = 1;reexport { a as b };
export { c };
";
        let analysis = analyze_structural_source(source, Language::Node).expect("analyze");
        let pairs = analysis.export_pairs;
        assert!(
            pairs.iter().any(|(e, l)| e == "b" && l == "a") || pairs.iter().any(|(e, _)| e == "c"),
            "pairs={pairs:?}"
        );
        // The `e` inside `reexport {` must still open an export map entry for `a as b`.
        assert!(
            pairs.iter().any(|(e, l)| e == "b" && l == "a"),
            "missing embedded export alias, pairs={pairs:?}"
        );
    }
}
