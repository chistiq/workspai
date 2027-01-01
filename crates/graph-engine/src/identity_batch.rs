use crate::portable_identity::{resolve, IdentityResult};
pub const MAX_BYTES: usize = 24 * 1024 * 1024;
pub const MAX_ITEMS: usize = 8192;
pub const INVALID: i32 = -120;
pub const OUTPUT_SMALL: i32 = -121;
pub const LIMIT: i32 = -122;

struct Reader<'a> {
    input: &'a [u8],
    at: usize,
}
impl<'a> Reader<'a> {
    fn word(&mut self) -> Result<u32, i32> {
        let bytes = self.input.get(self.at..self.at + 4).ok_or(INVALID)?;
        self.at += 4;
        Ok(u32::from_le_bytes(bytes.try_into().map_err(|_| INVALID)?))
    }
    fn string(&mut self) -> Result<&'a str, i32> {
        let len = self.word()? as usize;
        if len > 65536 {
            return Err(LIMIT);
        }
        let end = self.at.checked_add(len).ok_or(LIMIT)?;
        let bytes = self.input.get(self.at..end).ok_or(INVALID)?;
        self.at = end;
        std::str::from_utf8(bytes).map_err(|_| INVALID)
    }
}
fn string(out: &mut Vec<u8>, s: &str) -> Result<(), i32> {
    if out.len().checked_add(4 + s.len()).ok_or(LIMIT)? > MAX_BYTES {
        return Err(LIMIT);
    }
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
    Ok(())
}
pub fn execute(input: &[u8]) -> Result<Vec<u8>, i32> {
    if input.len() > MAX_BYTES {
        return Err(LIMIT);
    }
    if input.get(..4) != Some(b"BID1") {
        return Err(INVALID);
    }
    let mut r = Reader { input, at: 4 };
    if r.word()? != 1 {
        return Err(INVALID);
    }
    let count = r.word()? as usize;
    if count == 0 || count > MAX_ITEMS {
        return Err(LIMIT);
    }
    if r.word()? != 0 || input.len().saturating_sub(r.at) < count * 16 {
        return Err(INVALID);
    }
    let mut out = Vec::with_capacity(input.len().min(MAX_BYTES));
    out.extend_from_slice(b"BIR1");
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(count as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    let mut cache = std::collections::HashMap::new();
    for _ in 0..count {
        let flags = r.word()?;
        if flags > 1 {
            return Err(INVALID);
        }
        let namespace = r.string()?;
        let kind = r.string()?;
        let raw = r.string()?;
        let result = cache
            .entry((namespace, kind, raw, flags))
            .or_insert_with(|| resolve(namespace, kind, raw, flags == 1));
        if out.len() > MAX_BYTES - 4 {
            return Err(LIMIT);
        }
        match result {
            IdentityResult::Accepted { locator, id } => {
                out.extend_from_slice(&0u32.to_le_bytes());
                string(&mut out, locator)?;
                string(&mut out, id)?;
            }
            IdentityResult::Rejected | IdentityResult::Unsupported => {
                let code = if *result == IdentityResult::Rejected {
                    1u32
                } else {
                    2u32
                };
                out.extend_from_slice(&code.to_le_bytes());
                string(&mut out, "")?;
                string(&mut out, "")?;
            }
        }
    }
    if r.at != input.len() {
        return Err(INVALID);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_forged_counts_flags_utf8_and_trailing_before_success() {
        let mut wire = b"BID1".to_vec();
        for word in [1u32, 1, 0, 0] {
            wire.extend_from_slice(&word.to_le_bytes());
        }
        for s in ["workspai", "symbol", "src/a.ts:function:hello"] {
            string(&mut wire, s).unwrap();
        }
        assert!(execute(&wire).is_ok());
        let mut bad = wire.clone();
        bad[12] = 1;
        assert_eq!(execute(&bad), Err(INVALID));
        let mut bad = wire.clone();
        bad[16] = 2;
        assert_eq!(execute(&bad), Err(INVALID));
        let mut bad = wire.clone();
        bad[24] = 255;
        assert_eq!(execute(&bad), Err(INVALID));
        let mut bad = wire.clone();
        bad[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(execute(&bad), Err(LIMIT));
        wire.push(0);
        assert_eq!(execute(&wire), Err(INVALID));
    }
}
