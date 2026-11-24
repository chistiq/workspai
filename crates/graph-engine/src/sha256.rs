//! One streaming SHA-256 backend for identity, composition, journal and snapshots.
//! RustCrypto selects the supported native CPU backend; WASM uses its portable
//! implementation. The digest and incremental/fork contract stay unchanged.
use sha2::Digest;

#[derive(Clone)]
pub struct Sha256(sha2::Sha256);

impl Sha256 {
    pub fn new() -> Self {
        Self(sha2::Sha256::new())
    }
    pub fn update(&mut self, input: &[u8]) {
        self.0.update(input);
    }
    pub fn finish(self) -> [u8; 32] {
        self.0.finalize().into()
    }
}

#[allow(dead_code)]
pub fn sha256(input: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hasher.finish()
}

pub fn hex32(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_abc() {
        assert_eq!(
            hex32(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn sha256_empty_and_long() {
        assert_eq!(
            hex32(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let input = vec![b'a'; 100_000];
        let mut hasher = Sha256::new();
        hasher.update(&input[..50_000]);
        hasher.update(&input[50_000..]);
        assert_eq!(hasher.finish(), sha256(&input));
    }

    #[test]
    fn chunk_boundaries_and_fork_match_standard_vector() {
        let input = vec![b'a'; 1_000_000];
        let expected = "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0";
        for size in [1, 55, 56, 63, 64, 65, 127, 65536] {
            let mut hasher = Sha256::new();
            for chunk in input.chunks(size) {
                hasher.update(chunk);
                hasher.update(b"");
            }
            assert_eq!(hex32(&hasher.finish()), expected);
        }
        let mut prefix = Sha256::new();
        prefix.update(b"ab");
        let mut fork = prefix.clone();
        prefix.update(b"c");
        fork.update(b"d");
        assert_eq!(prefix.finish(), sha256(b"abc"));
        assert_eq!(fork.finish(), sha256(b"abd"));
    }
}
