//! Product identity law. Scope is host control context, not part of identity hash.
use crate::sha256::{hex32, Sha256};
use std::borrow::Cow;
use std::cell::RefCell;
use unicode_normalization::UnicodeNormalization;

struct IdentityCapture {
    values: std::collections::BTreeMap<String, String>,
    bytes: usize,
    overflow: bool,
}
thread_local! { static IDENTITY_CAPTURE: RefCell<Option<IdentityCapture>> = const { RefCell::new(None) }; }

/// Diagnostic compatibility boundary. The host brackets one synchronous native
/// call, so captures cannot overlap between asynchronous builds or survive drain.
pub fn identity_capture(mode: u32) -> Result<Vec<u8>, crate::compose::ComposeError> {
    use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
    IDENTITY_CAPTURE.with(|slot| {
        let mut slot = slot.borrow_mut();
        if mode == 0 {
            if slot.is_some() {
                return Err(ComposeError::Invalid);
            }
            *slot = Some(IdentityCapture {
                values: Default::default(),
                bytes: 8,
                overflow: false,
            });
            return Ok(b"PIR1\0\0\0\0".to_vec());
        }
        if mode != 1 {
            return Err(ComposeError::Invalid);
        }
        let capture = slot.take().ok_or(ComposeError::Invalid)?;
        if capture.overflow || capture.bytes > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        let mut output = Vec::with_capacity(capture.bytes);
        output.extend_from_slice(b"PIR1");
        output.extend_from_slice(&(capture.values.len() as u32).to_le_bytes());
        for (id, rendered) in capture.values {
            for text in [id, rendered] {
                output.extend_from_slice(&(text.len() as u32).to_le_bytes());
                output.extend_from_slice(text.as_bytes());
            }
        }
        Ok(output)
    })
}

fn observe_identity(id: &str, namespace: &str, kind: &str, locator: &str) {
    IDENTITY_CAPTURE.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(capture) = slot.as_mut() else {
            return;
        };
        if capture.overflow || capture.values.contains_key(id) {
            return;
        }
        let rendered = format!("entity:{namespace}:{kind}:{}", uri_encode(locator));
        let needed = 8usize
            .saturating_add(id.len())
            .saturating_add(rendered.len());
        if capture.values.len() >= 100_000
            || needed > crate::compose::MAX_COMPACT_INPUT_BYTES.saturating_sub(capture.bytes)
        {
            capture.overflow = true;
            return;
        }
        capture.bytes += needed;
        capture.values.insert(id.to_owned(), rendered);
    });
}

fn token(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 128
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(c))
}
fn opaque(s: &str) -> bool {
    ["encoded/", "targets/"].iter().any(|p| {
        s.strip_prefix(p)
            .is_some_and(|tail| !tail.is_empty() && !tail.contains('/'))
    })
}
fn shape(s: &str) -> String {
    let normalized = if s.is_ascii() {
        Cow::Borrowed(s)
    } else {
        Cow::Owned(s.nfc().collect::<String>())
    };
    let slash_normalized = if normalized.contains('\\') {
        Cow::Owned(normalized.replace('\\', "/"))
    } else {
        normalized
    };
    let s = slash_normalized
        .strip_prefix("./")
        .unwrap_or(&slash_normalized);
    let mut out = String::with_capacity(s.len());
    let mut slash = false;
    for c in s.chars() {
        if c != '/' || !slash {
            out.push(c);
        }
        slash = c == '/';
    }
    out
}
fn unsafe_shape(s: &str) -> bool {
    let b = s.as_bytes();
    s.is_empty()
        || s.encode_utf16().count() > 4096
        || s.contains('\0')
        || s.starts_with('/')
        || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
        || s.split('/').any(|p| p.is_empty() || p == "..")
}
fn decode_once(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut at = 0;
    while at < b.len() {
        if b[at] == b'%' {
            let hex = b.get(at + 1..at + 3)?;
            let nibble = |c: u8| (c as char).to_digit(16).map(|n| n as u8);
            out.push(nibble(hex[0])? * 16 + nibble(hex[1])?);
            at += 3;
        } else {
            out.push(b[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}
fn decode(s: &str, freeze_opaque: bool) -> Option<String> {
    let mut current = s.to_owned();
    for round in 0..8 {
        if freeze_opaque && opaque(&current) {
            return Some(current);
        }
        match decode_once(&current) {
            Some(next) if next != current => current = next,
            Some(_) => return Some(current),
            None => return Some(if round == 0 { s.to_owned() } else { current }),
        }
    }
    if freeze_opaque && opaque(&current) {
        return Some(current);
    }
    match decode_once(&current) {
        Some(next) if next != current => None,
        _ => Some(current),
    }
}
fn compatibility_unsafe(s: &str) -> bool {
    let compatible = s
        .nfkc()
        .map(|c| match c {
            '\\' | '\u{2215}' | '\u{2044}' | '\u{ff0f}' | '\u{29f8}' => '/',
            _ => c,
        })
        .collect::<String>();
    decode(&compatible, false).is_none_or(|decoded| unsafe_shape(&shape(&decoded)))
}
fn classify(raw: &str, kind: &str) -> Option<String> {
    let locator = shape(raw);
    let content = matches!(kind, "file" | "document");
    let valid_opaque = |s: &str| !s.contains('\0') && s.encode_utf16().count() <= 4096;
    if !content && opaque(&locator) {
        return valid_opaque(&locator).then_some(locator);
    }
    // ASCII without percent escapes is unchanged by URI decoding and NFKC.
    // Keep the complete safety check, but avoid allocating three copies of a
    // common product symbol locator to establish that same identity.
    if locator.is_ascii() && !locator.contains('%') {
        return (!unsafe_shape(&locator)).then_some(locator);
    }
    let decoded = decode(&locator, !content)?;
    if !content && opaque(&decoded) {
        return valid_opaque(&decoded).then_some(decoded);
    }
    if unsafe_shape(&decoded)
        || unsafe_shape(&locator)
        || compatibility_unsafe(&decoded)
        || compatibility_unsafe(&locator)
    {
        return None;
    }
    Some(locator)
}
/// Match declared-module locator admission before identity resolution.
pub(crate) fn declared_module_locator(raw: &str) -> String {
    classify(raw, "module")
        .unwrap_or_else(|| format!("encoded/{}", uri_encode(raw).replace('.', "%2E")))
}

pub(crate) fn uri_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    const HEX: &[u8] = b"0123456789ABCDEF";
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 15) as usize] as char);
        }
    }
    out
}

#[derive(Debug, PartialEq, Eq)]
pub enum IdentityResult {
    Accepted {
        locator: String,
        id: String,
    },
    Rejected,
    /// Reserved for a future unsupported identity contract. Product callers
    /// fail closed and never use a second TypeScript identity implementation.
    Unsupported,
}

fn normalized_token(raw: &str) -> Cow<'_, str> {
    if raw.is_ascii() && !raw.bytes().any(|c| c.is_ascii_uppercase()) {
        Cow::Borrowed(raw)
    } else {
        Cow::Owned(raw.nfc().collect::<String>().to_lowercase())
    }
}

pub fn resolve(namespace: &str, kind: &str, raw: &str, insensitive: bool) -> IdentityResult {
    let namespace = normalized_token(namespace);
    let kind = normalized_token(kind);
    if !token(&namespace) || !token(&kind) {
        return IdentityResult::Rejected;
    }
    let Some(mut locator) = classify(raw, &kind) else {
        return IdentityResult::Rejected;
    };
    if insensitive && (matches!(kind.as_ref(), "file" | "document") || !opaque(&locator)) {
        // ECMAScript en-US casing uses default Unicode lowercase, including
        // contextual final sigma and the dotted capital I expansion.
        locator = locator.to_lowercase();
    }
    if locator.is_empty() || locator.encode_utf16().count() > 4096 || locator.contains('\0') {
        return IdentityResult::Rejected;
    }
    if locator
        .bytes()
        .any(|c| !(0x20..=0x7e).contains(&c) || c == b'%')
    {
        let encoded = uri_encode(&locator);
        let Some(decoded) = decode(&encoded, !matches!(kind.as_ref(), "file" | "document")) else {
            return IdentityResult::Rejected;
        };
        if classify(&decoded, &kind).is_none() {
            return IdentityResult::Rejected;
        }
    }
    let mut hash = Sha256::new();
    hash.update(namespace.as_bytes());
    hash.update(b"\0");
    hash.update(kind.as_bytes());
    hash.update(b"\0");
    hash.update(locator.as_bytes());
    let id = format!("entity:{namespace}:{kind}:sha256:{}", hex32(&hash.finish()));
    observe_identity(&id, &namespace, &kind, &locator);
    IdentityResult::Accepted { id, locator }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observation_is_bounded_detached_and_request_local() {
        assert!(identity_capture(1).is_err());
        assert_eq!(identity_capture(0).unwrap(), b"PIR1\0\0\0\0");
        assert!(identity_capture(0).is_err());
        let IdentityResult::Accepted { id, .. } = resolve("workspai", "file", "café.ts", false)
        else {
            panic!("valid identity required");
        };
        resolve("workspai", "file", "café.ts", false);
        assert_eq!(
            std::thread::spawn(|| identity_capture(1))
                .join()
                .unwrap()
                .is_err(),
            true
        );
        let bytes = identity_capture(1).unwrap();
        assert_eq!(&bytes[..4], b"PIR1");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 1);
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains(&id));
        assert!(text.contains("entity:workspai:file:caf%C3%A9.ts"));
        assert!(identity_capture(1).is_err());
        identity_capture(0).unwrap();
        IDENTITY_CAPTURE.with(|slot| {
            slot.borrow_mut().as_mut().unwrap().bytes = crate::compose::MAX_COMPACT_INPUT_BYTES
        });
        resolve("workspai", "file", "overflow.ts", false);
        assert!(matches!(
            identity_capture(1),
            Err(crate::compose::ComposeError::Limit)
        ));
        identity_capture(0).unwrap();
        assert_eq!(identity_capture(1).unwrap(), b"PIR1\0\0\0\0");
    }
    #[test]
    fn traversal_opaque_and_unicode_boundaries() {
        for s in [
            "../secret",
            "%2e%2e/a",
            "．．/a",
            "a/../b",
            "C:/x",
            "/root",
            "a\0b",
        ] {
            assert_eq!(
                resolve("workspai", "symbol", s, false),
                IdentityResult::Rejected,
                "{s}"
            );
        }
        assert_eq!(
            resolve("workspai", "symbol", "café:fn:f", false),
            resolve("workspai", "symbol", "cafe\u{301}:fn:f", false)
        );
        assert!(matches!(
            resolve("workspai", "module", "encoded/%2E%2E%2Fa", false),
            IdentityResult::Accepted { .. }
        ));
        assert_eq!(
            resolve("workspai", "file", "encoded/%2E%2E%2Fa", false),
            IdentityResult::Rejected
        );
        assert!(
            matches!(resolve("workspai", "file", "İ.ts", true), IdentityResult::Accepted { locator, .. } if locator == "i\u{307}.ts")
        );
    }
}
