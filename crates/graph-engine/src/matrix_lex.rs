//! Shared matrix lex scanner (mask + structural sinks). Single byte walk, no prepass buffers.

use crate::extract::Language;

pub(crate) const MAX_MATRIX_INTERPOLATION_DEPTH: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ScanStats {
    pub input_bytes: u64,
    pub lexical_bytes_decoded: u64,
    pub masked_bytes_revisited: u64,
    pub backward_scan_bytes: u64,
    pub consumer_bytes_decoded: u64,
    pub scanner_passes: u32,
    pub masked_output_bytes_allocated: u64,
    pub source_prepass_count: u32,
    pub retained_char_buffer_bytes: u64,
    pub retained_offset_buffer_bytes: u64,
    pub retained_masked_view_bytes: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum LexError {
    NestingLimit,
}

pub(crate) trait MatrixLexSink {
    fn code_span(
        &mut self,
        source: &str,
        start: usize,
        end: usize,
        utf16_start: u32,
        line_start: u32,
    );
    fn masked_span(
        &mut self,
        source: &str,
        start: usize,
        end: usize,
        utf16_start: u32,
        line_start: u32,
    );
    fn newline(&mut self, byte_offset: usize, utf16_offset: u32, line: u32);
}

pub(crate) struct Emitter<'a, 's, S: MatrixLexSink> {
    source: &'a str,
    sink: &'s mut S,
    stats: &'s mut ScanStats,
    utf16: u32,
    line: u32,
    consumed: u64,
    open_code_byte: Option<usize>,
    open_code_utf16: u32,
    open_code_line: u32,
    masked_run_start: Option<usize>,
    masked_run_end: usize,
    masked_run_utf16: u32,
    masked_run_line: u32,
    js: JsRegexContext,
}

const JS_REGEX_PREFIX_KEYWORDS: [&str; 12] = [
    "return", "throw", "case", "else", "do", "in", "typeof", "void", "delete", "new", "await",
    "yield",
];

#[derive(Clone, Copy, Default)]
struct JsRegexContext {
    prev_non_ws: char,
    prev2_non_ws: char,
    ident_buf: [u8; 16],
    ident_len: u8,
    ident_keyword: bool,
}

impl JsRegexContext {
    fn on_code_char(&mut self, ch: char) {
        if matches!(ch, ' ' | '\t' | '\u{000b}' | '\u{000c}') {
            self.flush_ident();
            return;
        }
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' {
            if (self.ident_len as usize) < self.ident_buf.len() {
                self.ident_buf[self.ident_len as usize] = ch as u8;
                self.ident_len = self.ident_len.saturating_add(1);
            }
            self.prev2_non_ws = self.prev_non_ws;
            self.prev_non_ws = ch;
            return;
        }
        self.flush_ident();
        self.prev2_non_ws = self.prev_non_ws;
        self.prev_non_ws = ch;
    }

    fn flush_ident(&mut self) {
        if self.ident_len == 0 {
            return;
        }
        let len = self.ident_len as usize;
        let word = std::str::from_utf8(&self.ident_buf[..len]).unwrap_or("");
        self.ident_keyword = JS_REGEX_PREFIX_KEYWORDS.contains(&word) || word == "instanceof";
        self.ident_len = 0;
    }

    fn can_begin_regex(&mut self) -> bool {
        self.flush_ident();
        let previous = self.prev_non_ws;
        if previous == '\0' {
            return true;
        }
        if (previous == '+' || previous == '-')
            && (self.prev2_non_ws == '+' || self.prev2_non_ws == '-')
        {
            return false;
        }
        if matches!(previous, ')' | '\'' | '"' | '`' | ']') {
            return false;
        }
        if previous.is_ascii_alphanumeric() || previous == '_' || previous == '$' {
            return self.ident_keyword;
        }
        true
    }

    fn after_masked_regex(&mut self, last: char) {
        self.ident_len = 0;
        self.ident_keyword = false;
        self.prev2_non_ws = self.prev_non_ws;
        self.prev_non_ws = last;
    }
}

impl<'a, 's, S: MatrixLexSink> Emitter<'a, 's, S> {
    fn new(source: &'a str, sink: &'s mut S, stats: &'s mut ScanStats) -> Self {
        Self {
            source,
            sink,
            stats,
            utf16: 0,
            line: 1,
            consumed: 0,
            open_code_byte: None,
            open_code_utf16: 0,
            open_code_line: 1,
            masked_run_start: None,
            masked_run_end: 0,
            masked_run_utf16: 0,
            masked_run_line: 1,
            js: JsRegexContext::default(),
        }
    }

    fn flush_code_through(&mut self, end_byte: usize) {
        self.flush_masked_run();
        if let Some(start) = self.open_code_byte {
            if end_byte > start {
                self.sink.code_span(
                    self.source,
                    start,
                    end_byte,
                    self.open_code_utf16,
                    self.open_code_line,
                );
            }
        }
        self.open_code_byte = None;
    }

    fn flush_masked_run(&mut self) {
        if let Some(start) = self.masked_run_start.take() {
            let end = self.masked_run_end;
            if end > start {
                self.sink.masked_span(
                    self.source,
                    start,
                    end,
                    self.masked_run_utf16,
                    self.masked_run_line,
                );
            }
        }
    }

    fn bump_byte(&mut self, byte: usize, ch: char) {
        if ch == '\n' {
            self.sink.newline(byte, self.utf16, self.line);
            self.line = self.line.saturating_add(1);
        }
        let len = ch.len_utf8() as u64;
        self.consumed = self.consumed.saturating_add(len);
        self.stats.lexical_bytes_decoded = self.consumed;
        self.utf16 = self.utf16.saturating_add(ch.len_utf16() as u32);
    }

    fn record_masked(&mut self, byte: usize, ch: char) {
        // Close pending code at `byte`, but do not flush an in-progress masked run.
        // Calling `flush_code_through` here used to invoke `flush_masked_run` on every
        // masked character and emit ~1-byte spans (catastrophic sink overhead).
        if let Some(start) = self.open_code_byte.take() {
            if byte > start {
                self.sink.code_span(
                    self.source,
                    start,
                    byte,
                    self.open_code_utf16,
                    self.open_code_line,
                );
            }
        }
        if self.masked_run_start.is_none() {
            self.masked_run_start = Some(byte);
            self.masked_run_utf16 = self.utf16;
            self.masked_run_line = self.line;
        } else if byte != self.masked_run_end {
            // Non-contiguous masked byte: flush the prior run and start a new one.
            self.flush_masked_run();
            self.masked_run_start = Some(byte);
            self.masked_run_utf16 = self.utf16;
            self.masked_run_line = self.line;
        }
        self.masked_run_end = byte.saturating_add(ch.len_utf8());
        self.bump_byte(byte, ch);
    }

    fn code_byte(&mut self, byte: usize, ch: char) {
        self.flush_masked_run();
        if self.open_code_byte.is_none() {
            self.open_code_byte = Some(byte);
            self.open_code_utf16 = self.utf16;
            self.open_code_line = self.line;
        }
        self.js.on_code_char(ch);
        self.bump_byte(byte, ch);
    }

    /// Bulk-extend an open code span over an ASCII byte run (already validated).
    /// Updates JS regex context and line/utf16 counters without per-char UTF-8 decode.
    #[inline]
    fn code_ascii_run(&mut self, start: usize, end: usize) {
        if end <= start {
            return;
        }
        self.flush_masked_run();
        if self.open_code_byte.is_none() {
            self.open_code_byte = Some(start);
            self.open_code_utf16 = self.utf16;
            self.open_code_line = self.line;
        }
        let bytes = self.source.as_bytes();
        debug_assert!(end <= bytes.len());
        let mut byte = start;
        while byte < end {
            let b = bytes[byte];
            debug_assert!(b.is_ascii());
            let ch = b as char;
            self.js.on_code_char(ch);
            if ch == '\n' {
                self.sink.newline(byte, self.utf16, self.line);
                self.line = self.line.saturating_add(1);
            }
            self.consumed = self.consumed.saturating_add(1);
            self.utf16 = self.utf16.saturating_add(1);
            byte += 1;
        }
        self.stats.lexical_bytes_decoded = self.consumed;
    }

    fn finish(&mut self) {
        self.flush_masked_run();
        self.flush_code_through(self.source.len());
        self.stats.lexical_bytes_decoded = self.consumed;
    }
}

pub(crate) fn scan_matrix_lex<S: MatrixLexSink>(
    source: &str,
    language: Language,
    sink: &mut S,
) -> Result<ScanStats, LexError> {
    let mut stats = ScanStats {
        input_bytes: u64::try_from(source.len()).unwrap_or(u64::MAX),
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
    };
    let mut emitter = Emitter::new(source, sink, &mut stats);
    match language {
        Language::Python => drive_python(source, &mut emitter)?,
        Language::Ruby | Language::Elixir => drive_quoted(source, QuoteMode::Hash, &mut emitter)?,
        Language::Go => drive_quoted(source, QuoteMode::Go, &mut emitter)?,
        Language::Node | Language::Unspecified => {
            drive_quoted(source, QuoteMode::Js, &mut emitter)?
        }
        _ => drive_quoted(source, QuoteMode::CLike, &mut emitter)?,
    }
    emitter.finish();
    debug_assert_eq!(stats.lexical_bytes_decoded, stats.input_bytes);
    debug_assert_eq!(stats.masked_bytes_revisited, 0);
    debug_assert_eq!(stats.backward_scan_bytes, 0);
    Ok(stats)
}

#[derive(Clone, Copy)]
enum QuoteMode {
    Js,
    Go,
    CLike,
    Hash,
}

#[derive(Clone, Copy)]
enum LiteralFrame {
    Template,
    Python {
        quote: char,
        triple: bool,
        interpolating: bool,
    },
}

#[derive(Clone, Copy)]
struct ScanFrame {
    mode: QuoteMode,
    until: Option<char>,
    brace_depth: u32,
    python: bool,
    literal: Option<LiteralFrame>,
    interpolation_depth: usize,
}

fn push_frame(stack: &mut Vec<ScanFrame>, mut frame: ScanFrame) -> Result<(), LexError> {
    let depth = stack.last().map_or(0, |parent| parent.interpolation_depth);
    frame.interpolation_depth = depth + usize::from(frame.until == Some('}'));
    if frame.interpolation_depth >= MAX_MATRIX_INTERPOLATION_DEPTH {
        return Err(LexError::NestingLimit);
    }
    stack.push(frame);
    Ok(())
}

fn drive_quoted<S: MatrixLexSink>(
    source: &str,
    mode: QuoteMode,
    emitter: &mut Emitter<S>,
) -> Result<(), LexError> {
    let mut stack = vec![ScanFrame {
        mode,
        until: None,
        brace_depth: 0,
        python: false,
        literal: None,
        interpolation_depth: 0,
    }];
    scan_frames(source, emitter, &mut stack, &mut 0)
}

fn drive_python<S: MatrixLexSink>(source: &str, emitter: &mut Emitter<S>) -> Result<(), LexError> {
    let mut stack = vec![ScanFrame {
        mode: QuoteMode::CLike,
        until: None,
        brace_depth: 0,
        python: true,
        literal: None,
        interpolation_depth: 0,
    }];
    scan_frames(source, emitter, &mut stack, &mut 0)
}

fn scan_one_step<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
) -> Result<bool, LexError> {
    if stack.is_empty() || *pos >= source.len() {
        return Ok(false);
    }
    let frame_index = stack.len() - 1;
    if let Some(literal) = stack[frame_index].literal {
        return match literal {
            LiteralFrame::Template => step_template(source, emitter, stack, pos),
            LiteralFrame::Python {
                quote,
                triple,
                interpolating,
            } => step_python_string(source, emitter, stack, pos, quote, triple, interpolating),
        };
    }
    if stack[frame_index].python {
        handle_python_frame(source, emitter, stack, pos, frame_index)
    } else {
        handle_quoted_frame(source, emitter, stack, pos, frame_index)
    }
}

fn scan_frames<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
) -> Result<(), LexError> {
    while stack.len() > 0 && *pos < source.len() {
        if !scan_one_step(source, emitter, stack, pos)? {
            break;
        }
    }
    Ok(())
}

fn handle_quoted_frame<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
    frame_index: usize,
) -> Result<bool, LexError> {
    let byte = *pos;
    let bytes = source.as_bytes();
    // ASCII bulk: extend code until the next lex delimiter without per-byte UTF-8 decode.
    if bytes.get(byte).is_some_and(|b| b.is_ascii()) {
        let until_brace = stack[frame_index].until == Some('}');
        let js = matches!(stack[frame_index].mode, QuoteMode::Js);
        let mut i = byte;
        while i < bytes.len() {
            let b = bytes[i];
            if !b.is_ascii() {
                break;
            }
            match b {
                b'\'' | b'"' | b'`' | b'/' => break,
                b'#' if matches!(stack[frame_index].mode, QuoteMode::Hash) => break,
                b'{' | b'}' if until_brace => break,
                b'$' if js && bytes.get(i + 1) == Some(&b'{') => break,
                _ => i += 1,
            }
        }
        if i > byte {
            emitter.code_ascii_run(byte, i);
            *pos = i;
            return Ok(true);
        }
    }

    let ch = source[*pos..].chars().next().unwrap_or('\0');
    let mode = stack[frame_index].mode;
    if stack[frame_index].until == Some('}') && ch == '}' && stack[frame_index].brace_depth == 0 {
        if ch != '\n' && ch != '\r' {
            emitter.record_masked(byte, ch);
        }
        *pos += ch.len_utf8();
        stack.pop();
        return Ok(true);
    }
    if stack[frame_index].until == Some('}') && ch == '{' {
        stack[frame_index].brace_depth = stack[frame_index].brace_depth.saturating_add(1);
    } else if stack[frame_index].until == Some('}')
        && ch == '}'
        && stack[frame_index].brace_depth > 0
    {
        stack[frame_index].brace_depth = stack[frame_index].brace_depth.saturating_sub(1);
    }

    if ch == '/'
        && source.as_bytes().get(*pos + 1) == Some(&b'/')
        && !matches!(mode, QuoteMode::Hash)
    {
        mask_line_comment(source, emitter, pos);
        return Ok(true);
    }
    if ch == '#' && matches!(mode, QuoteMode::Hash) {
        mask_line_comment(source, emitter, pos);
        return Ok(true);
    }
    if ch == '/'
        && source.as_bytes().get(*pos + 1) == Some(&b'*')
        && !matches!(mode, QuoteMode::Hash)
    {
        mask_block_comment(source, emitter, pos);
        return Ok(true);
    }
    if ch == '/'
        && matches!(mode, QuoteMode::Js)
        && source.as_bytes().get(*pos + 1) != Some(&b'/')
        && source.as_bytes().get(*pos + 1) != Some(&b'*')
        && emitter.js.can_begin_regex()
    {
        mask_regex(source, emitter, pos);
        return Ok(true);
    }
    if matches!(mode, QuoteMode::Js) && ch == '$' && source.as_bytes().get(*pos + 1) == Some(&b'{')
    {
        emitter.code_byte(byte, ch);
        *pos += 1;
        let byte = *pos;
        let open = source[*pos..].chars().next().unwrap_or('\0');
        emitter.code_byte(byte, open);
        *pos += open.len_utf8();
        push_frame(
            stack,
            ScanFrame {
                mode,
                until: Some('}'),
                brace_depth: 0,
                python: false,
                literal: None,
                interpolation_depth: 0,
            },
        )?;
        return Ok(true);
    }
    if ch == '\'' || ch == '"' {
        mask_simple_string(source, emitter, pos, ch, false);
        return Ok(true);
    }
    if ch == '`' && matches!(mode, QuoteMode::Js) {
        mask_template(source, emitter, stack, pos, mode)?;
        return Ok(true);
    }
    if ch == '`' && matches!(mode, QuoteMode::Go) {
        mask_simple_string(source, emitter, pos, '`', true);
        return Ok(true);
    }
    emitter.code_byte(byte, ch);
    *pos += ch.len_utf8();
    Ok(true)
}

fn handle_python_frame<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
    frame_index: usize,
) -> Result<bool, LexError> {
    let byte = *pos;
    let ch = source[*pos..].chars().next().unwrap_or('\0');
    if stack[frame_index].until == Some('}') && ch == '}' && stack[frame_index].brace_depth == 0 {
        emitter.record_masked(byte, ch);
        *pos += ch.len_utf8();
        stack.pop();
        return Ok(true);
    }
    if stack[frame_index].until == Some('}') && ch == '{' {
        stack[frame_index].brace_depth = stack[frame_index].brace_depth.saturating_add(1);
    } else if stack[frame_index].until == Some('}')
        && ch == '}'
        && stack[frame_index].brace_depth > 0
    {
        stack[frame_index].brace_depth = stack[frame_index].brace_depth.saturating_sub(1);
    }
    if ch == '#' {
        mask_line_comment(source, emitter, pos);
        return Ok(true);
    }
    if ch == '\'' || ch == '"' {
        mask_python_string(source, emitter, stack, pos, byte, ch)?;
        return Ok(true);
    }
    if matches!(ch, 'r' | 'R' | 'u' | 'U' | 'f' | 'F' | 'b' | 'B') {
        if let Some(quote) = python_string_opener(source, *pos) {
            mask_python_string(source, emitter, stack, pos, byte, quote)?;
            return Ok(true);
        }
    }
    emitter.code_byte(byte, ch);
    *pos += ch.len_utf8();
    Ok(true)
}

fn python_string_opener(source: &str, prefix_start: usize) -> Option<char> {
    let mut cursor = prefix_start;
    while cursor < source.len() {
        let ch = source[cursor..].chars().next()?;
        if !"rRuUfFbB".contains(ch) {
            break;
        }
        cursor += ch.len_utf8();
    }
    if cursor == prefix_start {
        return None;
    }
    let quote = source[cursor..].chars().next()?;
    if quote == '\'' || quote == '"' {
        Some(quote)
    } else {
        None
    }
}

fn mask_line_comment<S: MatrixLexSink>(source: &str, emitter: &mut Emitter<S>, pos: &mut usize) {
    while *pos < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        if ch == '\n' || ch == '\r' {
            break;
        }
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
    }
    emitter.flush_masked_run();
}

fn mask_block_comment<S: MatrixLexSink>(source: &str, emitter: &mut Emitter<S>, pos: &mut usize) {
    if *pos < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
    }
    if *pos < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
    }
    while *pos + 1 < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        if ch == '*' && source.as_bytes().get(*pos + 1) == Some(&b'/') {
            emitter.record_masked(byte, ch);
            *pos += ch.len_utf8();
            let byte = *pos;
            let ch = source[*pos..].chars().next().unwrap_or('\0');
            *pos += ch.len_utf8();
            emitter.record_masked(byte, ch);
            break;
        }
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
    }
    emitter.flush_masked_run();
}

fn mask_simple_string<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    pos: &mut usize,
    quote: char,
    raw: bool,
) {
    if *pos < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
    }
    while *pos < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        if !raw && ch == '\\' {
            emitter.record_masked(byte, ch);
            *pos += ch.len_utf8();
            if *pos < source.len() {
                let byte = *pos;
                let ch = source[*pos..].chars().next().unwrap_or('\0');
                *pos += ch.len_utf8();
                emitter.record_masked(byte, ch);
            }
            continue;
        }
        if ch == quote {
            emitter.record_masked(byte, ch);
            *pos += ch.len_utf8();
            break;
        }
        if quote != '`' && (ch == '\n' || ch == '\r') {
            break;
        }
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
    }
    emitter.flush_masked_run();
    emitter.js.prev_non_ws = quote;
}

fn mask_regex<S: MatrixLexSink>(source: &str, emitter: &mut Emitter<S>, pos: &mut usize) {
    let mut last = '/';
    if *pos < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
        last = ch;
    }
    let mut in_class = false;
    while *pos < source.len() {
        let byte = *pos;
        let ch = source[*pos..].chars().next().unwrap_or('\0');
        if ch == '\\' {
            emitter.record_masked(byte, ch);
            *pos += ch.len_utf8();
            if *pos < source.len() {
                let byte = *pos;
                let ch = source[*pos..].chars().next().unwrap_or('\0');
                *pos += ch.len_utf8();
                emitter.record_masked(byte, ch);
                last = ch;
            }
            continue;
        }
        if ch == '[' && !in_class {
            in_class = true;
            emitter.record_masked(byte, ch);
            *pos += ch.len_utf8();
            last = ch;
            continue;
        }
        if ch == ']' && in_class {
            in_class = false;
            emitter.record_masked(byte, ch);
            *pos += ch.len_utf8();
            last = ch;
            continue;
        }
        if !in_class && (ch == '\n' || ch == '\r') {
            break;
        }
        if ch == '/' && !in_class {
            emitter.record_masked(byte, ch);
            *pos += ch.len_utf8();
            last = ch;
            while *pos < source.len() {
                let byte = *pos;
                let flag = source[*pos..].chars().next().unwrap_or('\0');
                if !flag.is_ascii_alphabetic() {
                    break;
                }
                *pos += flag.len_utf8();
                emitter.record_masked(byte, flag);
                last = flag;
            }
            break;
        }
        *pos += ch.len_utf8();
        emitter.record_masked(byte, ch);
        last = ch;
    }
    emitter.flush_masked_run();
    emitter.js.after_masked_regex(last);
}

fn mask_template<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
    mode: QuoteMode,
) -> Result<(), LexError> {
    let byte = *pos;
    let ch = source[*pos..].chars().next().unwrap_or('\0');
    *pos += ch.len_utf8();
    emitter.record_masked(byte, ch);
    push_frame(
        stack,
        ScanFrame {
            mode,
            until: None,
            brace_depth: 0,
            python: false,
            literal: Some(LiteralFrame::Template),
            interpolation_depth: 0,
        },
    )
}

fn step_template<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
) -> Result<bool, LexError> {
    let byte = *pos;
    let ch = source[*pos..].chars().next().unwrap_or('\0');
    if ch == '\\' {
        emitter.record_masked(byte, ch);
        *pos += ch.len_utf8();
        if *pos < source.len() {
            let next = source[*pos..].chars().next().unwrap_or('\0');
            if next != '\n' && next != '\r' {
                let byte = *pos;
                *pos += next.len_utf8();
                emitter.record_masked(byte, next);
            }
        }
        return Ok(true);
    }
    if ch == '`' {
        emitter.record_masked(byte, ch);
        *pos += ch.len_utf8();
        emitter.flush_masked_run();
        emitter.js.prev_non_ws = '`';
        stack.pop();
        return Ok(true);
    }
    if ch == '$' && source.as_bytes().get(*pos + 1) == Some(&b'{') {
        emitter.record_masked(byte, ch);
        emitter.record_masked(*pos + 1, '{');
        *pos += 2;
        emitter.flush_masked_run();
        let mode = stack.last().unwrap().mode;
        push_frame(
            stack,
            ScanFrame {
                mode,
                until: Some('}'),
                brace_depth: 0,
                python: false,
                literal: None,
                interpolation_depth: 0,
            },
        )?;
        return Ok(true);
    }
    emitter.record_masked(byte, ch);
    *pos += ch.len_utf8();
    Ok(true)
}

fn mask_python_string<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
    prefix_start: usize,
    quote: char,
) -> Result<(), LexError> {
    let mut cursor = prefix_start;
    let mut interpolating = false;
    while cursor < source.len() {
        let ch = source[cursor..].chars().next().unwrap_or('\0');
        if "rRuUfFbB".contains(ch) {
            if ch == 'f' || ch == 'F' {
                interpolating = true;
            }
            emitter.record_masked(cursor, ch);
            cursor += ch.len_utf8();
            continue;
        }
        break;
    }
    *pos = cursor;
    let triple = source[*pos..].chars().nth(1) == Some(quote)
        && source[*pos..].chars().nth(2) == Some(quote);
    let quote_len = if triple { 3 } else { 1 };
    for _ in 0..quote_len {
        if *pos < source.len() {
            let byte = *pos;
            let ch = source[*pos..].chars().next().unwrap_or('\0');
            *pos += ch.len_utf8();
            emitter.record_masked(byte, ch);
        }
    }
    push_frame(
        stack,
        ScanFrame {
            mode: QuoteMode::CLike,
            until: None,
            brace_depth: 0,
            python: true,
            literal: Some(LiteralFrame::Python {
                quote,
                triple,
                interpolating,
            }),
            interpolation_depth: 0,
        },
    )
}

fn step_python_string<S: MatrixLexSink>(
    source: &str,
    emitter: &mut Emitter<S>,
    stack: &mut Vec<ScanFrame>,
    pos: &mut usize,
    quote: char,
    triple: bool,
    interpolating: bool,
) -> Result<bool, LexError> {
    let byte = *pos;
    let ch = source[*pos..].chars().next().unwrap_or('\0');
    if ch == '\\' {
        emitter.record_masked(byte, ch);
        *pos += ch.len_utf8();
        if *pos < source.len() {
            let byte = *pos;
            let ch = source[*pos..].chars().next().unwrap_or('\0');
            *pos += ch.len_utf8();
            emitter.record_masked(byte, ch);
        }
        return Ok(true);
    }
    if triple
        && ch == quote
        && source.as_bytes().get(*pos + 1) == Some(&(quote as u8))
        && source.as_bytes().get(*pos + 2) == Some(&(quote as u8))
    {
        for _ in 0..3 {
            let byte = *pos;
            *pos += 1;
            emitter.record_masked(byte, quote);
        }
        emitter.flush_masked_run();
        stack.pop();
        return Ok(true);
    }
    if !triple && ch == quote {
        emitter.record_masked(byte, ch);
        *pos += ch.len_utf8();
        emitter.flush_masked_run();
        stack.pop();
        return Ok(true);
    }
    if !triple && (ch == '\n' || ch == '\r') {
        emitter.flush_masked_run();
        stack.pop();
        return Ok(true);
    }
    if interpolating && ch == '{' && source.as_bytes().get(*pos + 1) == Some(&b'{') {
        emitter.record_masked(byte, ch);
        *pos += 1;
        emitter.record_masked(*pos, '{');
        *pos += 1;
        return Ok(true);
    }
    if interpolating && ch == '{' {
        emitter.record_masked(byte, ch);
        *pos += 1;
        emitter.flush_masked_run();
        push_frame(
            stack,
            ScanFrame {
                mode: QuoteMode::CLike,
                until: Some('}'),
                brace_depth: 0,
                python: true,
                literal: None,
                interpolation_depth: 0,
            },
        )?;
        return Ok(true);
    }
    *pos += ch.len_utf8();
    emitter.record_masked(byte, ch);
    Ok(true)
}

#[cfg(test)]
mod coalesce_tests {
    use super::*;
    use crate::extract::Language;

    #[test]
    fn interpolation_dispatch_only_occurs_in_the_outer_driver() {
        let source = include_str!("matrix_lex.rs");
        let production = source.split("#[cfg(test)]").next().unwrap();
        assert_eq!(production.matches("scan_one_step(").count(), 1);
    }

    struct CountSink {
        masked_spans: usize,
        masked_bytes: usize,
    }
    impl MatrixLexSink for CountSink {
        fn code_span(&mut self, _: &str, _: usize, _: usize, _: u32, _: u32) {}
        fn masked_span(&mut self, _: &str, start: usize, end: usize, _: u32, _: u32) {
            self.masked_spans += 1;
            self.masked_bytes += end - start;
        }
        fn newline(&mut self, _: usize, _: u32, _: u32) {}
    }

    #[test]
    fn masked_runs_coalesce_contiguous_string() {
        let source = r#"const s = "hello world"; foo();"#;
        let mut sink = CountSink {
            masked_spans: 0,
            masked_bytes: 0,
        };
        scan_matrix_lex(source, Language::Node, &mut sink).expect("scan");
        // One quoted string should be a single masked span, not per-character.
        assert_eq!(sink.masked_spans, 1, "masked spans should coalesce");
        assert_eq!(sink.masked_bytes, "\"hello world\"".len());
    }

    #[test]
    fn comment_between_callee_and_paren_still_binds() {
        let source = "foo/*x*/();
";
        let analysis = crate::structural_source::analyze_structural_source(source, Language::Node)
            .expect("analyze");
        assert_eq!(analysis.call_sites.len(), 1);
        assert_eq!(analysis.call_sites[0].name, "foo");
    }
}
