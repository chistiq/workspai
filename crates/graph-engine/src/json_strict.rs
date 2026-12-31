//! Strict JSON fragment validation for compact-fact string-table fields.

use crate::compose::ComposeError;

// Match the depth guard used by serde_json. Compact facts can contain caller-
// supplied JSON fragments, so do not let a deeply nested value exhaust the
// native process stack on platforms with smaller default stacks (notably
// Windows).
const MAX_JSON_NESTING_DEPTH: usize = 128;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum JsonKind {
    Object,
    Array,
    Number,
    String,
    Boolean,
    Null,
}

fn skip_ws(input: &str, mut at: usize) -> usize {
    while at < input.len() {
        match input.as_bytes()[at] {
            b' ' | b'\t' | b'\n' | b'\r' => at += 1,
            _ => break,
        }
    }
    at
}

fn decode_hex_nibble(byte: u8) -> Result<u16, ComposeError> {
    match byte {
        b'0'..=b'9' => Ok(u16::from(byte - b'0')),
        b'a'..=b'f' => Ok(u16::from(byte - b'a' + 10)),
        b'A'..=b'F' => Ok(u16::from(byte - b'A' + 10)),
        _ => Err(ComposeError::Invalid),
    }
}

fn decode_u16_escape(input: &str, at: usize) -> Result<u16, ComposeError> {
    if at + 4 > input.len() {
        return Err(ComposeError::Invalid);
    }
    let mut value = 0u16;
    for offset in 0..4 {
        value = (value << 4) | decode_hex_nibble(input.as_bytes()[at + offset])?;
    }
    Ok(value)
}

fn is_high_surrogate(code: u16) -> bool {
    (0xD800..=0xDBFF).contains(&code)
}

fn is_low_surrogate(code: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&code)
}

fn parse_unicode_escape(input: &str, at: &mut usize) -> Result<(), ComposeError> {
    let first = decode_u16_escape(input, *at)?;
    *at += 4;
    if is_high_surrogate(first) {
        if *at + 6 > input.len()
            || input.as_bytes()[*at] != b'\\'
            || input.as_bytes()[*at + 1] != b'u'
        {
            return Err(ComposeError::Invalid);
        }
        *at += 2;
        let second = decode_u16_escape(input, *at)?;
        *at += 4;
        if !is_low_surrogate(second) {
            return Err(ComposeError::Invalid);
        }
        return Ok(());
    }
    if is_low_surrogate(first) {
        return Err(ComposeError::Invalid);
    }
    Ok(())
}

fn parse_string_escape(input: &str, at: &mut usize) -> Result<(), ComposeError> {
    if *at >= input.len() {
        return Err(ComposeError::Invalid);
    }
    let escape = input.as_bytes()[*at];
    *at += 1;
    match escape {
        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => Ok(()),
        b'u' => parse_unicode_escape(input, at),
        _ => Err(ComposeError::Invalid),
    }
}

fn parse_string(input: &str, mut at: usize) -> Result<usize, ComposeError> {
    if input.as_bytes().get(at) != Some(&b'"') {
        return Err(ComposeError::Invalid);
    }
    at += 1;
    while at < input.len() {
        let byte = input.as_bytes()[at];
        if byte == b'"' {
            return Ok(at + 1);
        }
        if byte == b'\\' {
            at += 1;
            parse_string_escape(input, &mut at)?;
            continue;
        }
        if byte < 0x20 {
            return Err(ComposeError::Invalid);
        }
        at += 1;
    }
    Err(ComposeError::Invalid)
}

fn parse_number(input: &str, mut at: usize) -> Result<(usize, f64), ComposeError> {
    let start = at;
    if input.as_bytes().get(at) == Some(&b'-') {
        at += 1;
    }
    if at >= input.len() {
        return Err(ComposeError::Invalid);
    }
    if input.as_bytes()[at] == b'0' {
        at += 1;
    } else if input.as_bytes()[at].is_ascii_digit() {
        while at < input.len() && input.as_bytes()[at].is_ascii_digit() {
            at += 1;
        }
    } else {
        return Err(ComposeError::Invalid);
    }
    if input.as_bytes().get(at) == Some(&b'.') {
        at += 1;
        if at >= input.len() || !input.as_bytes()[at].is_ascii_digit() {
            return Err(ComposeError::Invalid);
        }
        while at < input.len() && input.as_bytes()[at].is_ascii_digit() {
            at += 1;
        }
    }
    if matches!(input.as_bytes().get(at), Some(b'e' | b'E')) {
        at += 1;
        if matches!(input.as_bytes().get(at), Some(b'+' | b'-')) {
            at += 1;
        }
        if at >= input.len() || !input.as_bytes()[at].is_ascii_digit() {
            return Err(ComposeError::Invalid);
        }
        while at < input.len() && input.as_bytes()[at].is_ascii_digit() {
            at += 1;
        }
    }
    let slice = &input[start..at];
    let value: f64 = slice.parse().map_err(|_| ComposeError::Invalid)?;
    if !value.is_finite() {
        return Err(ComposeError::Invalid);
    }
    Ok((at, value))
}

fn parse_array(input: &str, mut at: usize, depth: usize) -> Result<usize, ComposeError> {
    if input.as_bytes().get(at) != Some(&b'[') {
        return Err(ComposeError::Invalid);
    }
    at += 1;
    at = skip_ws(input, at);
    if input.as_bytes().get(at) == Some(&b']') {
        return Ok(at + 1);
    }
    loop {
        at = skip_ws(input, at);
        let (_, end) = parse_value(input, at, depth)?;
        at = end;
        at = skip_ws(input, at);
        match input.as_bytes().get(at) {
            Some(b',') => {
                at += 1;
            }
            Some(b']') => return Ok(at + 1),
            _ => return Err(ComposeError::Invalid),
        }
    }
}

fn parse_literal(input: &str, at: usize, depth: usize) -> Result<(JsonKind, usize), ComposeError> {
    if input[at..].starts_with("true") {
        return Ok((JsonKind::Boolean, at + 4));
    }
    if input[at..].starts_with("false") {
        return Ok((JsonKind::Boolean, at + 5));
    }
    if input[at..].starts_with("null") {
        return Ok((JsonKind::Null, at + 4));
    }
    if input.as_bytes().get(at) == Some(&b'"') {
        let end = parse_string(input, at)?;
        return Ok((JsonKind::String, end));
    }
    if matches!(input.as_bytes().get(at), Some(b'-' | b'0'..=b'9')) {
        let (end, _) = parse_number(input, at)?;
        return Ok((JsonKind::Number, end));
    }
    if input.as_bytes().get(at) == Some(&b'{') {
        if depth >= MAX_JSON_NESTING_DEPTH {
            return Err(ComposeError::Limit);
        }
        let end = parse_object(input, at, depth + 1)?;
        return Ok((JsonKind::Object, end));
    }
    if input.as_bytes().get(at) == Some(&b'[') {
        if depth >= MAX_JSON_NESTING_DEPTH {
            return Err(ComposeError::Limit);
        }
        let end = parse_array(input, at, depth + 1)?;
        return Ok((JsonKind::Array, end));
    }
    Err(ComposeError::Invalid)
}

fn parse_object(input: &str, mut at: usize, depth: usize) -> Result<usize, ComposeError> {
    if input.as_bytes().get(at) != Some(&b'{') {
        return Err(ComposeError::Invalid);
    }
    at += 1;
    at = skip_ws(input, at);
    if input.as_bytes().get(at) == Some(&b'}') {
        return Ok(at + 1);
    }
    loop {
        at = skip_ws(input, at);
        at = parse_string(input, at)?;
        at = skip_ws(input, at);
        if input.as_bytes().get(at) != Some(&b':') {
            return Err(ComposeError::Invalid);
        }
        at += 1;
        at = skip_ws(input, at);
        let (_, end) = parse_value(input, at, depth)?;
        at = end;
        at = skip_ws(input, at);
        match input.as_bytes().get(at) {
            Some(b',') => {
                at += 1;
            }
            Some(b'}') => return Ok(at + 1),
            _ => return Err(ComposeError::Invalid),
        }
    }
}

fn parse_value(input: &str, at: usize, depth: usize) -> Result<(JsonKind, usize), ComposeError> {
    let at = skip_ws(input, at);
    if at >= input.len() {
        return Err(ComposeError::Invalid);
    }
    parse_literal(input, at, depth)
}

fn parse_exact_fragment(input: &str) -> Result<JsonKind, ComposeError> {
    let at = skip_ws(input, 0);
    let (kind, end) = parse_value(input, at, 0)?;
    if skip_ws(input, end) != input.len() {
        return Err(ComposeError::Invalid);
    }
    Ok(kind)
}

pub fn validate_object_fragment(value: &str) -> Result<(), ComposeError> {
    match parse_exact_fragment(value)? {
        JsonKind::Object => Ok(()),
        _ => Err(ComposeError::Invalid),
    }
}

/// Parse a top-level JSON object whose values are all JSON strings.
/// Rejects nested objects/arrays/numbers for values, duplicate keys, and
/// trailing junk. Returns borrowed unescaped string contents for keys that
/// contain no escape sequences (portable identifiers / digests).
pub fn top_level_string_object<'a>(
    input: &'a str,
) -> Result<Vec<(&'a str, &'a str)>, ComposeError> {
    let mut at = skip_ws(input, 0);
    if input.as_bytes().get(at) != Some(&b'{') {
        return Err(ComposeError::Invalid);
    }
    at += 1;
    at = skip_ws(input, at);
    let mut fields = Vec::new();
    if input.as_bytes().get(at) == Some(&b'}') {
        at += 1;
        if skip_ws(input, at) != input.len() {
            return Err(ComposeError::Invalid);
        }
        return Ok(fields);
    }
    loop {
        at = skip_ws(input, at);
        let key_start = at;
        if input.as_bytes().get(at) != Some(&b'"') {
            return Err(ComposeError::Invalid);
        }
        let key_end = parse_string(input, at)?;
        let key = raw_json_string_content(&input[key_start..key_end])?;
        at = skip_ws(input, key_end);
        if input.as_bytes().get(at) != Some(&b':') {
            return Err(ComposeError::Invalid);
        }
        at += 1;
        at = skip_ws(input, at);
        // Values must be JSON strings at the top level — not nested objects.
        if input.as_bytes().get(at) != Some(&b'"') {
            return Err(ComposeError::Invalid);
        }
        let value_start = at;
        let value_end = parse_string(input, at)?;
        let value = raw_json_string_content(&input[value_start..value_end])?;
        if fields.iter().any(|(existing, _)| *existing == key) {
            return Err(ComposeError::Invalid);
        }
        fields.push((key, value));
        at = skip_ws(input, value_end);
        match input.as_bytes().get(at) {
            Some(b',') => at += 1,
            Some(b'}') => {
                at += 1;
                if skip_ws(input, at) != input.len() {
                    return Err(ComposeError::Invalid);
                }
                return Ok(fields);
            }
            _ => return Err(ComposeError::Invalid),
        }
    }
}

fn raw_json_string_content(quoted: &str) -> Result<&str, ComposeError> {
    if quoted.len() < 2 || !quoted.starts_with('"') || !quoted.ends_with('"') {
        return Err(ComposeError::Invalid);
    }
    let inner = &quoted[1..quoted.len() - 1];
    // Portable identity/digest fragments must be unescaped plain text.
    if inner.as_bytes().contains(&b'\\') {
        return Err(ComposeError::Invalid);
    }
    Ok(inner)
}

pub fn validate_number_fragment(value: &str) -> Result<f64, ComposeError> {
    let at = skip_ws(value, 0);
    let (end, number) = parse_number(value, at)?;
    if skip_ws(value, end) != value.len() {
        return Err(ComposeError::Invalid);
    }
    Ok(number)
}

/// Typed compact extensions use bounded JSON scalars only. Existing string
/// extensions retain their original flag and encoding unchanged.
pub fn validate_extension_scalar(value: &str) -> Result<(), ComposeError> {
    match parse_exact_fragment(value)? {
        JsonKind::String | JsonKind::Number | JsonKind::Boolean | JsonKind::Null => Ok(()),
        _ => Err(ComposeError::Invalid),
    }
}

pub fn validate_literal_value_fragment(kind: &str, value: &str) -> Result<(), ComposeError> {
    let parsed = parse_exact_fragment(value)?;
    let ok = match kind {
        "string" => parsed == JsonKind::String,
        "number" => parsed == JsonKind::Number,
        "boolean" => parsed == JsonKind::Boolean,
        "null" => parsed == JsonKind::Null,
        _ => false,
    };
    if ok {
        Ok(())
    } else {
        Err(ComposeError::Invalid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malformed_fragments() {
        for sample in [
            "{garbage}",
            "\"unterminated",
            "true-junk",
            "null-extra",
            "1.2.3.4",
        ] {
            assert_eq!(
                validate_object_fragment(sample),
                Err(ComposeError::Invalid),
                "object {sample}"
            );
            assert_eq!(
                validate_number_fragment(sample),
                Err(ComposeError::Invalid),
                "number {sample}"
            );
        }
        assert!(validate_number_fragment("0.9").is_ok());
        assert!(validate_object_fragment("{\"a\":1}").is_ok());
        assert!(validate_object_fragment(r#"{"kind":"project","projectIds":["app"]}"#).is_ok());
    }

    #[test]
    fn top_level_array_is_not_an_object_fragment() {
        assert_eq!(
            validate_object_fragment("[1,2,3]"),
            Err(ComposeError::Invalid)
        );
    }

    #[test]
    fn rejects_invalid_string_escapes() {
        for sample in [r#""\q""#, r#""\x20""#, r#""\uD800""#] {
            assert_eq!(
                parse_exact_fragment(sample),
                Err(ComposeError::Invalid),
                "{sample:?}"
            );
        }
    }

    #[test]
    fn accepts_valid_string_escapes() {
        assert!(parse_exact_fragment(r#""\u0041""#).is_ok());
        assert!(parse_exact_fragment(r#""\uD800\uDC00""#).is_ok());
    }

    #[test]
    fn bounds_nested_json_before_native_stack_exhaustion() {
        let nested = |depth: usize| {
            let mut value = "0".to_owned();
            for _ in 0..depth {
                value = format!("{{\"nested\":{value}}}");
            }
            value
        };

        assert!(validate_object_fragment(&nested(MAX_JSON_NESTING_DEPTH)).is_ok());
        assert_eq!(
            validate_object_fragment(&nested(MAX_JSON_NESTING_DEPTH + 1)),
            Err(ComposeError::Limit)
        );
    }

    #[test]
    fn top_level_string_object_rejects_nested_values() {
        assert_eq!(
            top_level_string_object(r#"{"id":{"nested":"x"},"version":"1"}"#),
            Err(ComposeError::Invalid)
        );
        assert_eq!(
            top_level_string_object(r#"{"algorithm":"sha256","value":{"nested":"ab"}}"#),
            Err(ComposeError::Invalid)
        );
        let ok =
            top_level_string_object(r#"{"id":"workspai.graph.portable-entity","version":"1"}"#)
                .expect("flat");
        assert_eq!(ok.len(), 2);
    }

    #[test]
    fn top_level_string_object_rejects_duplicate_keys() {
        assert_eq!(
            top_level_string_object(r#"{"id":"a","id":"b"}"#),
            Err(ComposeError::Invalid)
        );
    }
}
