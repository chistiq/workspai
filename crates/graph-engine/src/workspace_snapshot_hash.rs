//! Hash the persisted JSON body without retaining a second JSON tree or string.
//! Ordering matches JSON.stringify(stableSort(value)): integer keys precede
//! other keys, and the latter use UTF-16 order. Only root `integrity` is omitted.
use crate::sha256::{hex32, Sha256};
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;

pub const MAX_SNAPSHOT_BYTES: usize = 512 * 1024 * 1024;
const MAX_DEPTH: usize = 64;
const MAX_WORK_VALUES: usize = 100_000_000;
const MAX_OBJECT_KEYS: usize = 1_000_000;
const MAX_KEY_UNITS: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy)]
struct Token {
    start: usize,
    end: usize,
    canonical: bool,
}

struct Output {
    hash: Sha256,
    buffer: Vec<u8>,
    written: u64,
    #[cfg(not(target_arch = "wasm32"))]
    collected: Option<Vec<u8>>,
}
impl Output {
    fn new() -> Self {
        Self {
            hash: Sha256::new(),
            buffer: Vec::with_capacity(65536),
            written: 0,
            #[cfg(not(target_arch = "wasm32"))]
            collected: None,
        }
    }
    fn bytes(&mut self, bytes: &[u8]) {
        self.written = self.written.saturating_add(bytes.len() as u64);
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(collected) = self.collected.as_mut() {
            collected.extend_from_slice(bytes);
            return;
        }
        if self.buffer.len() + bytes.len() > 65536 {
            self.hash.update(&self.buffer);
            self.buffer.clear();
        }
        if bytes.len() >= 65536 {
            self.hash.update(bytes);
        } else {
            self.buffer.extend_from_slice(bytes);
        }
    }
    fn byte(&mut self, byte: u8) {
        self.bytes(&[byte]);
    }
    fn finish(mut self) -> String {
        self.hash.update(&self.buffer);
        hex32(&self.hash.finish())
    }
}

enum HashSegment {
    Bytes(Vec<u8>),
    Fragment(Vec<u8>, usize),
    Array {
        field: String,
        count: usize,
        depth: usize,
    },
    Text {
        field: String,
        units: usize,
    },
}

enum HashCurrent {
    Array(String, usize, usize),
    Text(String, usize),
}

struct HashTransfer {
    owner: String,
    segments: std::collections::VecDeque<HashSegment>,
    current: Option<HashCurrent>,
    pending_high: Option<u16>,
    received: usize,
    work: usize,
    poisoned: bool,
    output: Output,
}

static HASH_TRANSFER: Mutex<Option<HashTransfer>> = Mutex::new(None);

fn write_fragment(input: &[u8], depth: usize, output: &mut Output) -> Result<usize, ()> {
    if input.is_empty() || input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    std::str::from_utf8(input).map_err(|_| ())?;
    let mut parser = Parser {
        input,
        omit_root_integrity: false,
        at: 0,
        work: 0,
        retained_keys: 0,
        retained_key_units: 0,
        last_string: None,
    };
    parser.value(depth, Some(output))?;
    parser.whitespace();
    if parser.at != input.len() {
        return Err(());
    }
    Ok(parser.work)
}

fn hash_transfer_owner(request: &Value) -> Result<&str, ()> {
    request
        .get("ownerKey")
        .and_then(Value::as_str)
        .filter(|owner| !owner.is_empty() && owner.len() <= 128)
        .ok_or(())
}

pub(crate) fn compare_keys(a: &str, b: &str) -> std::cmp::Ordering {
    let a: Vec<u16> = a.encode_utf16().collect();
    let b: Vec<u16> = b.encode_utf16().collect();
    match (array_index(&a), array_index(&b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.cmp(&b),
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn canonical_fragment_bytes(input: &[u8], depth: usize) -> Result<(Vec<u8>, usize), ()> {
    let mut output = Output::new();
    output.collected = Some(Vec::with_capacity(input.len()));
    let work = write_fragment(input, depth, &mut output)?;
    Ok((output.collected.take().ok_or(())?, work))
}

fn hash_plan(
    value: &Value,
    path: &mut Vec<String>,
    depth: usize,
    arrays: &mut BTreeMap<Vec<String>, (String, usize)>,
    texts: &mut BTreeMap<Vec<String>, (String, usize)>,
    segments: &mut std::collections::VecDeque<HashSegment>,
    order: &mut Vec<String>,
    work: &mut usize,
) -> Result<(), ()> {
    *work = work
        .checked_add(1)
        .filter(|&n| n <= MAX_WORK_VALUES)
        .ok_or(())?;
    if depth > MAX_DEPTH {
        return Err(());
    }
    if let Some((field, units)) = texts.remove(path) {
        if value.as_str() != Some("") {
            return Err(());
        }
        if units > 0 {
            order.push(field.clone());
        }
        segments.push_back(HashSegment::Text { field, units });
    } else if let Some((field, count)) = arrays.remove(path) {
        if !value.as_array().is_some_and(Vec::is_empty) {
            return Err(());
        }
        if count > 0 {
            order.push(field.clone());
        }
        segments.push_back(HashSegment::Array {
            field,
            count,
            depth,
        });
    } else if let Some(object) = value.as_object() {
        let mut entries: Vec<_> = object.iter().collect();
        entries.sort_by(|(a, _), (b, _)| compare_keys(a, b));
        segments.push_back(HashSegment::Bytes(vec![b'{']));
        let mut first = true;
        for (key, value) in entries {
            if depth == 0 && key == "integrity" {
                continue;
            }
            if !first {
                segments.push_back(HashSegment::Bytes(vec![b',']));
            }
            first = false;
            segments.push_back(HashSegment::Fragment(
                serde_json::to_vec(key).map_err(|_| ())?,
                0,
            ));
            segments.push_back(HashSegment::Bytes(vec![b':']));
            path.push(key.clone());
            hash_plan(value, path, depth + 1, arrays, texts, segments, order, work)?;
            path.pop();
        }
        segments.push_back(HashSegment::Bytes(vec![b'}']));
    } else {
        segments.push_back(HashSegment::Fragment(
            serde_json::to_vec(value).map_err(|_| ())?,
            depth,
        ));
    }
    Ok(())
}

impl HashTransfer {
    fn advance(&mut self) -> Result<(), ()> {
        while let Some(segment) = self.segments.pop_front() {
            match segment {
                HashSegment::Bytes(bytes) => self.output.bytes(&bytes),
                HashSegment::Fragment(bytes, depth) => {
                    self.work = self
                        .work
                        .checked_add(write_fragment(&bytes, depth, &mut self.output)?)
                        .filter(|&n| n <= MAX_WORK_VALUES)
                        .ok_or(())?;
                }
                HashSegment::Array {
                    field,
                    count,
                    depth,
                } => {
                    self.output.byte(b'[');
                    if count > 0 {
                        self.current = Some(HashCurrent::Array(field, count, depth));
                        return Ok(());
                    }
                    self.output.byte(b']');
                }
                HashSegment::Text { field, units } => {
                    self.output.byte(b'"');
                    if units > 0 {
                        self.current = Some(HashCurrent::Text(field, units));
                        return Ok(());
                    }
                    self.output.byte(b'"');
                }
            }
        }
        Ok(())
    }
}

/// Hash long record arrays with bounded frames, including arrays nested in
/// metadata (for example large project topology). Rust orders every object.
pub(crate) fn begin_hash_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = hash_transfer_owner(request)?;
    let metadata = request
        .get("metadata")
        .filter(|v| v.is_object())
        .ok_or(())?;
    let rows = request
        .get("expectedRows")
        .and_then(Value::as_object)
        .filter(|rows| rows.len() <= 1024)
        .ok_or(())?;
    let mut arrays = BTreeMap::new();
    let mut texts = BTreeMap::new();
    let mut total = 0usize;
    for (field, count) in rows {
        let path: Vec<String> = if field.starts_with('[') {
            serde_json::from_str(field).map_err(|_| ())?
        } else {
            vec![field.clone()]
        };
        if path.is_empty() || path.len() > MAX_DEPTH || path[0] == "integrity" {
            return Err(());
        }
        let count = count
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or(())?;
        total = total
            .checked_add(count)
            .filter(|&n| n <= crate::workspace_merge::MAX_STREAMED_RECORDS)
            .ok_or(())?;
        if arrays.insert(path, (field.clone(), count)).is_some() {
            return Err(());
        }
    }
    if let Some(strings) = request.get("expectedStrings") {
        let strings = strings
            .as_object()
            .filter(|fields| fields.len() + rows.len() <= 1024)
            .ok_or(())?;
        for (field, count) in strings {
            let path: Vec<String> = serde_json::from_str(field).map_err(|_| ())?;
            let count = count
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .filter(|&n| n <= MAX_SNAPSHOT_BYTES)
                .ok_or(())?;
            if path.is_empty()
                || path.len() > MAX_DEPTH
                || path[0] == "integrity"
                || arrays.contains_key(&path)
            {
                return Err(());
            }
            if texts.insert(path, (field.clone(), count)).is_some() {
                return Err(());
            }
        }
    }
    let mut segments = std::collections::VecDeque::new();
    let mut order = Vec::new();
    let mut work = 0usize;
    hash_plan(
        metadata,
        &mut Vec::new(),
        0,
        &mut arrays,
        &mut texts,
        &mut segments,
        &mut order,
        &mut work,
    )?;
    if !arrays.is_empty() || !texts.is_empty() {
        return Err(());
    }
    let response = serde_json::to_vec(&json!({"accepted":true,"order":order})).map_err(|_| ())?;
    let mut transfers = HASH_TRANSFER.lock().map_err(|_| ())?;
    if transfers.is_some() {
        return Err(());
    }
    let mut state = HashTransfer {
        owner: owner.to_owned(),
        segments,
        current: None,
        pending_high: None,
        received: 0,
        work,
        poisoned: false,
        output: Output::new(),
    };
    state.advance()?;
    *transfers = Some(state);
    Ok(response)
}

#[derive(Deserialize)]
struct HashAppend<'a> {
    #[serde(rename = "ownerKey")]
    owner_key: &'a str,
    #[serde(borrow)]
    field: std::borrow::Cow<'a, str>,
    #[serde(borrow)]
    rows: Vec<&'a RawValue>,
}

pub(crate) fn append_hash_transfer(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    let request: HashAppend<'_> = serde_json::from_slice(input).map_err(|_| ())?;
    let mut transfers = HASH_TRANSFER.lock().map_err(|_| ())?;
    let state = transfers
        .as_mut()
        .filter(|state| state.owner == request.owner_key && !state.poisoned)
        .ok_or(())?;
    let (expected, depth) = match state.current.as_ref() {
        Some(HashCurrent::Array(field, expected, depth)) if field == request.field.as_ref() => {
            (*expected, *depth)
        }
        _ => return Err(()),
    };
    let received = state
        .received
        .checked_add(request.rows.len())
        .filter(|&n| n <= expected)
        .ok_or(())?;
    state.poisoned = true;
    for row in request.rows {
        if state.received > 0 {
            state.output.byte(b',');
        }
        state.work = state
            .work
            .checked_add(write_fragment(
                row.get().as_bytes(),
                depth + 1,
                &mut state.output,
            )?)
            .filter(|&n| n <= MAX_WORK_VALUES)
            .ok_or(())?;
        state.received += 1;
    }
    if received == expected {
        state.output.byte(b']');
        state.current = None;
        state.received = 0;
        state.advance()?;
    }
    state.poisoned = false;
    serde_json::to_vec(&json!({"accepted":true,"rows":received})).map_err(|_| ())
}

pub(crate) fn finish_hash_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = hash_transfer_owner(request)?;
    let mut transfers = HASH_TRANSFER.lock().map_err(|_| ())?;
    let state = transfers
        .as_ref()
        .filter(|state| state.owner == owner && !state.poisoned)
        .ok_or(())?;
    if state.current.is_some() || !state.segments.is_empty() {
        return Err(());
    }
    let state = transfers.take().ok_or(())?;
    let canonical_bytes = state.output.written;
    let digest = state.output.finish();
    serde_json::to_vec(&json!({"digest":digest,"canonicalBytes":canonical_bytes})).map_err(|_| ())
}

#[derive(Deserialize)]
struct HashTextAppend<'a> {
    #[serde(rename = "ownerKey")]
    owner_key: &'a str,
    #[serde(borrow)]
    field: std::borrow::Cow<'a, str>,
    #[serde(borrow)]
    text: &'a RawValue,
}

fn emit_plain_unit(unit: u16, output: &mut Output) -> Result<(), ()> {
    match unit {
        34 => output.bytes(b"\\\""),
        92 => output.bytes(b"\\\\"),
        8 => output.bytes(b"\\b"),
        9 => output.bytes(b"\\t"),
        10 => output.bytes(b"\\n"),
        12 => output.bytes(b"\\f"),
        13 => output.bytes(b"\\r"),
        0..=31 | 0xd800..=0xdfff => output.bytes(format!("\\u{unit:04x}").as_bytes()),
        _ => {
            let mut bytes = [0; 4];
            output.bytes(
                char::from_u32(unit as u32)
                    .ok_or(())?
                    .encode_utf8(&mut bytes)
                    .as_bytes(),
            );
        }
    }
    Ok(())
}

pub(crate) fn append_hash_text(input: &[u8]) -> Result<Vec<u8>, ()> {
    if input.is_empty() || input.len() > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err(());
    }
    let request: HashTextAppend<'_> = serde_json::from_slice(input).map_err(|_| ())?;
    let text = request.text.get().as_bytes();
    std::str::from_utf8(text).map_err(|_| ())?;
    let mut parser = Parser {
        input: text,
        omit_root_integrity: false,
        at: 0,
        work: 0,
        retained_keys: 0,
        retained_key_units: 0,
        last_string: None,
    };
    let token = parser.string()?;
    parser.whitespace();
    if parser.at != text.len() {
        return Err(());
    }
    let mut transfers = HASH_TRANSFER.lock().map_err(|_| ())?;
    let state = transfers
        .as_mut()
        .filter(|state| state.owner == request.owner_key && !state.poisoned)
        .ok_or(())?;
    let expected = match state.current.as_ref() {
        Some(HashCurrent::Text(field, count)) if field == request.field.as_ref() => *count,
        _ => return Err(()),
    };
    state.poisoned = true;
    if token.canonical && !text[token.start + 1..token.end - 1].contains(&b'\\') {
        let raw = &text[token.start + 1..token.end - 1];
        let units = if raw.is_ascii() {
            raw.len()
        } else {
            std::str::from_utf8(raw)
                .map_err(|_| ())?
                .chars()
                .map(char::len_utf16)
                .sum()
        };
        state.received = state
            .received
            .checked_add(units)
            .filter(|&n| n <= expected)
            .ok_or(())?;
        if !raw.is_empty() {
            if let Some(high) = state.pending_high.take() {
                emit_plain_unit(high, &mut state.output)?;
            }
            state.output.bytes(raw);
        }
    } else {
        let mut units = StringUnits::new(text, token);
        while let Some(unit) = units.next()? {
            state.received = state
                .received
                .checked_add(1)
                .filter(|&n| n <= expected)
                .ok_or(())?;
            if let Some(high) = state.pending_high.take() {
                if (0xdc00..=0xdfff).contains(&unit) {
                    let cp = 0x10000 + (((high as u32 - 0xd800) << 10) | (unit as u32 - 0xdc00));
                    let mut bytes = [0; 4];
                    state.output.bytes(
                        char::from_u32(cp)
                            .ok_or(())?
                            .encode_utf8(&mut bytes)
                            .as_bytes(),
                    );
                    continue;
                }
                emit_plain_unit(high, &mut state.output)?;
            }
            if (0xd800..=0xdbff).contains(&unit) {
                state.pending_high = Some(unit);
            } else {
                emit_plain_unit(unit, &mut state.output)?;
            }
        }
    }
    let received = state.received;
    if received == expected {
        if let Some(high) = state.pending_high.take() {
            emit_plain_unit(high, &mut state.output)?;
        }
        state.output.byte(b'"');
        state.current = None;
        state.received = 0;
        state.advance()?;
    }
    state.poisoned = false;
    serde_json::to_vec(&json!({"accepted":true,"units":received})).map_err(|_| ())
}

pub(crate) fn abort_hash_transfer(request: &Value) -> Result<Vec<u8>, ()> {
    let owner = hash_transfer_owner(request)?;
    let mut transfers = HASH_TRANSFER.lock().map_err(|_| ())?;
    if transfers.as_ref().is_some_and(|state| state.owner == owner) {
        *transfers = None;
    }
    Ok(b"{\"released\":true}".to_vec())
}

struct Parser<'a> {
    input: &'a [u8],
    omit_root_integrity: bool,
    at: usize,
    work: usize,
    retained_keys: usize,
    retained_key_units: usize,
    last_string: Option<Token>,
}
impl<'a> Parser<'a> {
    fn whitespace(&mut self) {
        while self
            .input
            .get(self.at)
            .is_some_and(|b| matches!(b, b' ' | b'\n' | b'\r' | b'\t'))
        {
            self.at += 1;
        }
    }
    fn take(&mut self, byte: u8) -> Result<(), ()> {
        self.whitespace();
        if self.input.get(self.at) != Some(&byte) {
            return Err(());
        }
        self.at += 1;
        Ok(())
    }
    fn hex(&mut self) -> Result<u16, ()> {
        let mut n = 0u16;
        for _ in 0..4 {
            let b = *self.input.get(self.at).ok_or(())?;
            n = (n << 4)
                | match b {
                    b'0'..=b'9' => (b - b'0') as u16,
                    b'a'..=b'f' => (b - b'a' + 10) as u16,
                    b'A'..=b'F' => (b - b'A' + 10) as u16,
                    _ => return Err(()),
                };
            self.at += 1;
        }
        Ok(n)
    }
    fn string(&mut self) -> Result<Token, ()> {
        self.whitespace();
        let start = self.at;
        self.take(b'"')?;
        let mut canonical = true;
        loop {
            let b = *self.input.get(self.at).ok_or(())?;
            self.at += 1;
            match b {
                b'"' => {
                    let token = Token {
                        start,
                        end: self.at,
                        canonical,
                    };
                    self.last_string = Some(token);
                    return Ok(token);
                }
                b'\\' => {
                    let escape = *self.input.get(self.at).ok_or(())?;
                    self.at += 1;
                    match escape {
                        b'"' | b'\\' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                        b'/' => canonical = false,
                        b'u' => {
                            canonical = false;
                            self.hex()?;
                        }
                        _ => return Err(()),
                    }
                }
                0..=31 => return Err(()),
                _ => {}
            }
        }
    }
    fn number(&mut self) -> Result<Token, ()> {
        let start = self.at;
        if self.input.get(self.at) == Some(&b'-') {
            self.at += 1;
        }
        match self.input.get(self.at) {
            Some(b'0') => self.at += 1,
            Some(b'1'..=b'9') => {
                self.at += 1;
                while self.input.get(self.at).is_some_and(u8::is_ascii_digit) {
                    self.at += 1;
                }
            }
            _ => return Err(()),
        }
        if self.input.get(self.at) == Some(&b'.') {
            self.at += 1;
            let digits = self.at;
            while self.input.get(self.at).is_some_and(u8::is_ascii_digit) {
                self.at += 1;
            }
            if self.at == digits {
                return Err(());
            }
        }
        if self
            .input
            .get(self.at)
            .is_some_and(|b| matches!(b, b'e' | b'E'))
        {
            self.at += 1;
            if self
                .input
                .get(self.at)
                .is_some_and(|b| matches!(b, b'+' | b'-'))
            {
                self.at += 1;
            }
            let digits = self.at;
            while self.input.get(self.at).is_some_and(u8::is_ascii_digit) {
                self.at += 1;
            }
            if self.at == digits {
                return Err(());
            }
        }
        Ok(Token {
            start,
            end: self.at,
            canonical: false,
        })
    }
    fn value(&mut self, depth: usize, mut out: Option<&mut Output>) -> Result<(), ()> {
        self.work += 1;
        if depth > MAX_DEPTH || self.work > MAX_WORK_VALUES {
            return Err(());
        }
        self.whitespace();
        match *self.input.get(self.at).ok_or(())? {
            b'{' => {
                self.at += 1;
                // Skip scans do not allocate property tables. Output scans
                // retain ranges only for the current object's direct values.
                let mut entries = BTreeMap::new();
                let mut key_units = 0usize;
                self.whitespace();
                if self.input.get(self.at) != Some(&b'}') {
                    loop {
                        let key = self.string()?;
                        self.take(b':')?;
                        self.whitespace();
                        let start = self.at;
                        self.value(depth + 1, None)?;
                        let end = self.at;
                        let string_value = self
                            .last_string
                            .filter(|token| token.start == start && token.end == end);
                        if out.is_some() {
                            let units = decode_string(self.input, key)?;
                            if !entries.contains_key(&units) {
                                self.retained_keys += 1;
                                self.retained_key_units += units.len();
                                key_units += units.len();
                                if self.retained_keys > MAX_OBJECT_KEYS
                                    || self.retained_key_units > MAX_KEY_UNITS
                                {
                                    return Err(());
                                }
                            }
                            // JSON.parse uses the last occurrence of a key.
                            entries.insert(units, (key, start, end, string_value));
                        }
                        self.whitespace();
                        match self.input.get(self.at) {
                            Some(b',') => self.at += 1,
                            Some(b'}') => break,
                            _ => return Err(()),
                        }
                    }
                }
                self.take(b'}')?;
                let resume = self.at;
                if let Some(out) = out.as_mut() {
                    let key_count = entries.len();
                    let mut ordered: Vec<_> = entries.into_iter().collect();
                    ordered.sort_by(|(a, _), (b, _)| match (array_index(a), array_index(b)) {
                        (Some(a), Some(b)) => a.cmp(&b),
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        (None, None) => a.cmp(b),
                    });
                    out.byte(b'{');
                    let mut first = true;
                    for (key, (token, start, end, string_value)) in ordered {
                        if self.omit_root_integrity
                            && depth == 0
                            && key.iter().copied().eq("integrity".encode_utf16())
                        {
                            continue;
                        }
                        if !first {
                            out.byte(b',');
                        }
                        first = false;
                        emit_string(self.input, token, out)?;
                        out.byte(b':');
                        if let Some(value) = string_value {
                            // Reuse the validated span from collection. Large
                            // proof-detail strings need no second lexical scan.
                            emit_string(self.input, value, out)?;
                            self.at = end;
                        } else {
                            self.at = start;
                            self.value(depth + 1, Some(out))?;
                        }
                        if self.at != end {
                            return Err(());
                        }
                    }
                    out.byte(b'}');
                    self.retained_keys -= key_count;
                    self.retained_key_units -= key_units;
                }
                self.at = resume;
            }
            b'[' => {
                self.at += 1;
                if let Some(out) = out.as_mut() {
                    out.byte(b'[');
                }
                self.whitespace();
                if self.input.get(self.at) != Some(&b']') {
                    loop {
                        self.value(depth + 1, out.as_deref_mut())?;
                        self.whitespace();
                        match self.input.get(self.at) {
                            Some(b',') => {
                                self.at += 1;
                                if let Some(out) = out.as_mut() {
                                    out.byte(b',');
                                }
                            }
                            Some(b']') => break,
                            _ => return Err(()),
                        }
                    }
                }
                self.take(b']')?;
                if let Some(out) = out.as_mut() {
                    out.byte(b']');
                }
            }
            b'"' => {
                let token = self.string()?;
                if let Some(out) = out {
                    emit_string(self.input, token, out)?;
                }
            }
            b't' | b'f' | b'n' => {
                let literal: &[u8] = match self.input[self.at] {
                    b't' => b"true",
                    b'f' => b"false",
                    _ => b"null",
                };
                if self.input.get(self.at..self.at + literal.len()) != Some(literal) {
                    return Err(());
                }
                self.at += literal.len();
                if let Some(out) = out {
                    out.bytes(literal);
                }
            }
            b'-' | b'0'..=b'9' => {
                let token = self.number()?;
                if let Some(out) = out {
                    let n: f64 = std::str::from_utf8(&self.input[token.start..token.end])
                        .map_err(|_| ())?
                        .parse()
                        .map_err(|_| ())?;
                    if n == 0.0 {
                        out.byte(b'0');
                    } else if !n.is_finite() {
                        out.bytes(b"null");
                    } else {
                        out.bytes(ryu_js::Buffer::new().format_finite(n).as_bytes());
                    }
                }
            }
            _ => return Err(()),
        }
        Ok(())
    }
}

fn array_index(key: &[u16]) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key[0] == b'0' as u16) {
        return None;
    }
    let mut n = 0u32;
    for c in key {
        if !(48..=57).contains(c) {
            return None;
        }
        n = n.checked_mul(10)?.checked_add((*c - 48) as u32)?;
    }
    (n != u32::MAX).then_some(n)
}

struct StringUnits<'a> {
    parser: Parser<'a>,
    end: usize,
    low: Option<u16>,
}
impl<'a> StringUnits<'a> {
    fn new(input: &'a [u8], token: Token) -> Self {
        Self {
            parser: Parser {
                input,
                omit_root_integrity: false,
                at: token.start + 1,
                work: 0,
                retained_keys: 0,
                retained_key_units: 0,
                last_string: None,
            },
            end: token.end - 1,
            low: None,
        }
    }
    fn next(&mut self) -> Result<Option<u16>, ()> {
        if let Some(low) = self.low.take() {
            return Ok(Some(low));
        }
        let p = &mut self.parser;
        if p.at == self.end {
            return Ok(None);
        }
        if p.at > self.end {
            return Err(());
        }
        let first = p.input[p.at];
        p.at += 1;
        if first == b'\\' {
            let escape = p.input[p.at];
            p.at += 1;
            return Ok(Some(match escape {
                b'u' => p.hex()?,
                b'"' => 34,
                b'\\' => 92,
                b'/' => 47,
                b'b' => 8,
                b'f' => 12,
                b'n' => 10,
                b'r' => 13,
                b't' => 9,
                _ => return Err(()),
            }));
        }
        if first < 128 {
            return Ok(Some(first as u16));
        }
        let width = match first {
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => return Err(()),
        };
        let start = p.at - 1;
        let bytes = p.input.get(start..start + width).ok_or(())?;
        let cp = std::str::from_utf8(bytes)
            .map_err(|_| ())?
            .chars()
            .next()
            .ok_or(())? as u32;
        p.at = start + width;
        if cp <= 0xffff {
            Ok(Some(cp as u16))
        } else {
            let n = cp - 0x10000;
            self.low = Some(0xdc00 | ((n & 1023) as u16));
            Ok(Some(0xd800 | ((n >> 10) as u16)))
        }
    }
}
fn decode_string(input: &[u8], token: Token) -> Result<Vec<u16>, ()> {
    let mut stream = StringUnits::new(input, token);
    let mut units = Vec::new();
    while let Some(unit) = stream.next()? {
        if units.len() >= MAX_KEY_UNITS {
            return Err(());
        }
        units.push(unit);
    }
    Ok(units)
}
fn emit_string(input: &[u8], token: Token, out: &mut Output) -> Result<(), ()> {
    if token.canonical {
        out.bytes(&input[token.start..token.end]);
        return Ok(());
    }
    // Normalize escapes in constant extra space, even for large string values.
    let mut stream = StringUnits::new(input, token);
    out.byte(b'"');
    let mut pending = stream.next()?;
    while let Some(unit) = pending {
        pending = stream.next()?;
        match unit {
            34 => out.bytes(b"\\\""),
            92 => out.bytes(b"\\\\"),
            8 => out.bytes(b"\\b"),
            9 => out.bytes(b"\\t"),
            10 => out.bytes(b"\\n"),
            12 => out.bytes(b"\\f"),
            13 => out.bytes(b"\\r"),
            0..=31 => out.bytes(format!("\\u{unit:04x}").as_bytes()),
            0xd800..=0xdbff if pending.is_some_and(|n| (0xdc00..=0xdfff).contains(&n)) => {
                let low = pending.ok_or(())?;
                let cp = 0x10000 + (((unit as u32 - 0xd800) << 10) | (low as u32 - 0xdc00));
                pending = stream.next()?;
                let mut bytes = [0; 4];
                out.bytes(
                    char::from_u32(cp)
                        .ok_or(())?
                        .encode_utf8(&mut bytes)
                        .as_bytes(),
                );
            }
            0xd800..=0xdfff => out.bytes(format!("\\u{unit:04x}").as_bytes()),
            _ => {
                let mut bytes = [0; 4];
                out.bytes(
                    char::from_u32(unit as u32)
                        .ok_or(())?
                        .encode_utf8(&mut bytes)
                        .as_bytes(),
                );
            }
        }
    }
    out.byte(b'"');
    Ok(())
}

fn hash_json(input: &[u8], omit_root_integrity: bool) -> Result<String, ()> {
    if input.is_empty() || input.len() > MAX_SNAPSHOT_BYTES {
        return Err(());
    }
    std::str::from_utf8(input).map_err(|_| ())?;
    let mut parser = Parser {
        input,
        omit_root_integrity,
        at: 0,
        work: 0,
        retained_keys: 0,
        retained_key_units: 0,
        last_string: None,
    };
    parser.whitespace();
    if input.get(parser.at) != Some(&b'{') {
        return Err(());
    }
    let mut output = Output::new();
    parser.value(0, Some(&mut output))?;
    parser.whitespace();
    if parser.at != input.len() {
        return Err(());
    }
    Ok(output.finish())
}

/// Hash canonical JSON exactly as `JSON.stringify(stableSort(value))` without
/// applying the workspace snapshot's root-integrity omission rule.
pub fn hash_canonical_json(input: &[u8]) -> Result<String, ()> {
    hash_json(input, false)
}

pub fn hash_workspace_snapshot(input: &[u8]) -> Result<String, ()> {
    hash_json(input, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    static TRANSFER_TEST: Mutex<()> = Mutex::new(());

    #[test]
    fn streamed_metadata_retains_exact_ieee754_ratios_after_wire_decode() {
        let _guard = TRANSFER_TEST.lock().unwrap();
        let body = br#"{"quality":{"coverage":0.09090909090909091,"success":0.15384615384615385,"negative":-0.0,"small":1e-21,"large":1.2345678901234567e21}}"#;
        let metadata: Value = serde_json::from_slice(body).unwrap();
        let request = json!({"ownerKey":"float-roundtrip","metadata":metadata,"expectedRows":{}});
        begin_hash_transfer(&request).unwrap();
        let result: Value = serde_json::from_slice(
            &finish_hash_transfer(&json!({"ownerKey":"float-roundtrip"})).unwrap(),
        )
        .unwrap();
        assert_eq!(result["digest"], hash_workspace_snapshot(body).unwrap());
    }

    #[test]
    fn streamed_graph_hash_matches_whole_json_with_nested_arrays_and_canonical_keys() {
        let _guard = TRANSFER_TEST.lock().unwrap();
        let owner = "streamed-hash-fixture";
        let whole = json!({"integrity":{"old":true},"10":false,"2":[{"z":1.0,"a":"\u{e9}🎉"},-0.0],
            "entities":[{"id":"a","n":1.0},{"id":"b","aliases":["x","y"]}],
            "projectTopology":{"edges":[["a","b"]],"nodes":[]},"z":{"nested":[]},"empty":[]});
        let mut metadata = whole.clone();
        metadata.as_object_mut().unwrap().remove("integrity");
        let arrays = BTreeMap::from([
            ("[\"2\"]".to_owned(), whole["2"].as_array().unwrap().clone()),
            (
                "[\"entities\"]".to_owned(),
                whole["entities"].as_array().unwrap().clone(),
            ),
            (
                "[\"projectTopology\",\"edges\"]".to_owned(),
                whole["projectTopology"]["edges"]
                    .as_array()
                    .unwrap()
                    .clone(),
            ),
            ("[\"projectTopology\",\"nodes\"]".to_owned(), vec![]),
            ("[\"z\",\"nested\"]".to_owned(), vec![]),
            ("[\"empty\"]".to_owned(), vec![]),
        ]);
        metadata["2"] = json!([]);
        metadata["entities"] = json!([]);
        metadata["projectTopology"]["edges"] = json!([]);
        let expected: BTreeMap<&str, usize> = arrays
            .iter()
            .map(|(key, rows)| (key.as_str(), rows.len()))
            .collect();
        let opened: Value = serde_json::from_slice(
            &begin_hash_transfer(
                &json!({"ownerKey":owner,"metadata":metadata,"expectedRows":expected}),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(finish_hash_transfer(&json!({"ownerKey":owner})).is_err());
        assert!(
            append_hash_transfer(br#"{"ownerKey":"foreign","field":"entities","rows":[]}"#)
                .is_err()
        );
        for field in opened["order"].as_array().unwrap() {
            let field = field.as_str().unwrap();
            for row in &arrays[field] {
                append_hash_transfer(
                    &serde_json::to_vec(&json!({"ownerKey":owner,"field":field,"rows":[row]}))
                        .unwrap(),
                )
                .unwrap();
            }
        }
        let result: Value =
            serde_json::from_slice(&finish_hash_transfer(&json!({"ownerKey":owner})).unwrap())
                .unwrap();
        assert_eq!(
            result["digest"],
            hash_workspace_snapshot(&serde_json::to_vec(&whole).unwrap()).unwrap()
        );
        assert!(result["canonicalBytes"].as_u64().unwrap() > 100);
        assert!(finish_hash_transfer(&json!({"ownerKey":owner})).is_err());
        abort_hash_transfer(&json!({"ownerKey":owner})).unwrap();
        begin_hash_transfer(
            &json!({"ownerKey":owner,"metadata":{"entities":[]},"expectedRows":{"entities":1}}),
        )
        .unwrap();
        let deep = format!("{}0{}", "[".repeat(64), "]".repeat(64));
        let bad = format!("{{\"ownerKey\":\"{owner}\",\"field\":\"entities\",\"rows\":[{deep}]}}");
        assert!(append_hash_transfer(bad.as_bytes()).is_err());
        assert!(finish_hash_transfer(&json!({"ownerKey":owner})).is_err());
        abort_hash_transfer(&json!({"ownerKey":owner})).unwrap();
    }
    #[test]
    fn streamed_text_preserves_escaping_surrogates_and_owner_boundaries() {
        let _guard = TRANSFER_TEST.lock().unwrap();
        let owner = "streamed-text";
        let field = "[\"value\"]";
        let chunks = [
            r#""a\n\"\\\ud83c""#,
            r#""\udf89\ud800""#,
            r#""""#,
            r#""z\udfff""#,
        ];
        let whole = br#"{"value":"a\n\"\\\ud83c\udf89\ud800z\udfff"}"#;
        begin_hash_transfer(&json!({
            "ownerKey":owner,"metadata":{"value":""},"expectedRows":{},
            "expectedStrings":{field:9}
        }))
        .unwrap();
        for (index, chunk) in chunks.iter().enumerate() {
            let request = format!(
                "{{\"ownerKey\":\"{owner}\",\"field\":{},\"text\":{chunk}}}",
                serde_json::to_string(field).unwrap()
            );
            let foreign = request.replace(owner, "foreign");
            assert!(append_hash_text(foreign.as_bytes()).is_err());
            assert!(
                append_hash_text(request.as_bytes()).is_ok(),
                "chunk {index}"
            );
        }
        let result: Value =
            serde_json::from_slice(&finish_hash_transfer(&json!({"ownerKey":owner})).unwrap())
                .unwrap();
        assert_eq!(result["digest"], hash_workspace_snapshot(whole).unwrap());
        begin_hash_transfer(&json!({"ownerKey":owner,"metadata":{"value":""},"expectedRows":{},"expectedStrings":{field:1}})).unwrap();
        let oversized =
            serde_json::to_vec(&json!({"ownerKey":owner,"field":field,"text":"ab"})).unwrap();
        assert!(append_hash_text(&oversized).is_err());
        assert!(finish_hash_transfer(&json!({"ownerKey":owner})).is_err());
        abort_hash_transfer(&json!({"ownerKey":owner})).unwrap();
    }
    fn digest(bytes: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(bytes);
        hex32(&h.finish())
    }
    #[test]
    fn canonical_order_and_root_only_omission() {
        let source=br#"{"z":1,"10":"ten","2":"two","nested":{"integrity":5,"b":2,"a":1},"integrity":{"ignored":true},"a":4}"#;
        let expected =
            br#"{"2":"two","10":"ten","a":4,"nested":{"a":1,"b":2,"integrity":5},"z":1}"#;
        assert_eq!(hash_workspace_snapshot(source), Ok(digest(expected)));
    }

    #[test]
    fn canonical_hash_can_include_root_integrity_for_reference_payloads() {
        let source = br#"{"z":2,"integrity":{"algorithm":"sha256"},"a":1}"#;
        let canonical = br#"{"a":1,"integrity":{"algorithm":"sha256"},"z":2}"#;
        assert_eq!(hash_canonical_json(source), Ok(digest(canonical)));
        assert_eq!(
            hash_workspace_snapshot(source),
            Ok(digest(br#"{"a":1,"z":2}"#))
        );
    }
    #[test]
    fn javascript_numbers_and_duplicate_decoded_keys() {
        assert_eq!(
            hash_workspace_snapshot(br#"{"a":1,"\u0061":-0,"v":[1.0,1e21,1e-7,1e400]}"#),
            Ok(digest(br#"{"a":0,"v":[1,1e+21,1e-7,null]}"#))
        );
    }
    #[test]
    fn unicode_and_lone_surrogates() {
        let source = br#"{"\ud800":"\uD800","\ud83c\udf89":"\/\u000a\u0061","\ue000":1}"#;
        let expected = "{\"\\ud800\":\"\\ud800\",\"🎉\":\"/\\na\",\"\u{e000}\":1}";
        assert_eq!(
            hash_workspace_snapshot(source),
            Ok(digest(expected.as_bytes()))
        );
    }
    #[test]
    fn malformed_and_deep_inputs_reject() {
        for text in [
            "{}x",
            "{\"a\":01}",
            "{\"a\":1,}",
            "{\"a\":[1,]}",
            "{\"a\":1.}",
            "{\"a\":truefalse}",
            "{\"a\":\"\\q\"}",
            "{\"a\":\"\\u000\"}",
        ] {
            assert!(hash_workspace_snapshot(text.as_bytes()).is_err(), "{text}");
        }
        let source = format!("{{\"v\":{}0{}}}", "[".repeat(65), "]".repeat(65));
        assert!(hash_workspace_snapshot(source.as_bytes()).is_err());
    }
}
