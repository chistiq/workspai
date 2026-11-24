//! `BUILD_MEMBERSHIP_TABLE` (session opcode 25) parsing and table invariants.

use std::collections::HashSet;

pub const MEMBERSHIP_PROTOCOL: &str = "workspai.graph.provider-generation.v1";
const MAX_TABLE_BYTES: usize = 32 * 1024 * 1024;
// Five length prefixes, three nonempty identities, the fixed protocol and
// the member count. No valid frame can contain more scopes than this.
const MIN_SCOPE_BYTES: usize = 5 * 4 + 3 + MEMBERSHIP_PROTOCOL.len() + 4;
pub const MAX_MEMBERSHIP_SCOPE_COUNT: u32 = (MAX_TABLE_BYTES / MIN_SCOPE_BYTES) as u32;
// A member has a length prefix, a nonempty identifier and a SHA-256 digest.
pub const MAX_MEMBERSHIP_MEMBER_COUNT: u32 = (MAX_TABLE_BYTES / 37) as u32;

/// Scope count exceeds [`MAX_MEMBERSHIP_SCOPE_COUNT`].
pub const REJECT_MEMBERSHIP_SCOPE_LIMIT: u32 = 27;
/// Member count for one scope exceeds [`MAX_MEMBERSHIP_MEMBER_COUNT`].
pub const REJECT_MEMBERSHIP_MEMBER_LIMIT: u32 = 28;
/// Duplicate `source_scope_key` in one table.
pub const REJECT_MEMBERSHIP_DUPLICATE_SCOPE: u32 = 29;
/// Duplicate `generation_id` in one table.
pub const REJECT_MEMBERSHIP_DUPLICATE_GENERATION: u32 = 30;
/// Duplicate partition id across the table (including within one scope).
pub const REJECT_MEMBERSHIP_DUPLICATE_PARTITION: u32 = 31;
/// Staged upsert provider does not match the scope provider in the table.
pub const REJECT_MEMBERSHIP_PROVIDER_MISMATCH: u32 = 32;

pub type ScopeMembershipEntry = (String, String, String, String, Vec<(String, [u8; 32])>);

fn read_body_u32(body: &mut &[u8]) -> Result<u32, u32> {
    if body.len() < 4 {
        return Err(13);
    }
    let value = u32::from_le_bytes(body[..4].try_into().map_err(|_| 13u32)?);
    *body = &body[4..];
    Ok(value)
}

fn read_body_string(body: &mut &[u8]) -> Result<String, u32> {
    let length = read_body_u32(body)? as usize;
    if length > 16 * 1024 * 1024 || body.len() < length {
        return Err(8);
    }
    let text = std::str::from_utf8(&body[..length])
        .map_err(|_| 10u32)?
        .to_owned();
    *body = &body[length..];
    Ok(text)
}

pub fn read_build_membership_table(body: &[u8]) -> Result<Vec<ScopeMembershipEntry>, u32> {
    if body.len() > MAX_TABLE_BYTES {
        return Err(8);
    }
    let mut cursor = body;
    if cursor.len() < 9 || &cursor[..5] != b"PBMT\0" {
        return Err(13);
    }
    cursor = &cursor[5..];
    let scope_count = read_body_u32(&mut cursor)? as usize;
    if scope_count > MAX_MEMBERSHIP_SCOPE_COUNT as usize {
        return Err(REJECT_MEMBERSHIP_SCOPE_LIMIT);
    }
    if scope_count > cursor.len() / MIN_SCOPE_BYTES {
        return Err(13);
    }
    let mut scopes = Vec::with_capacity(scope_count);
    let mut seen_scope_keys = HashSet::new();
    let mut seen_generation_ids = HashSet::new();
    let mut seen_partition_ids = HashSet::new();
    for _ in 0..scope_count {
        let generation_id = read_body_string(&mut cursor)?;
        let source_scope_key = read_body_string(&mut cursor)?;
        let provider_id = read_body_string(&mut cursor)?;
        let previous_digest = read_body_string(&mut cursor)?;
        let protocol = read_body_string(&mut cursor)?;
        if generation_id.is_empty() || source_scope_key.is_empty() || provider_id.is_empty() {
            return Err(10);
        }
        if protocol != MEMBERSHIP_PROTOCOL {
            return Err(6);
        }
        if !seen_scope_keys.insert(source_scope_key.clone()) {
            return Err(REJECT_MEMBERSHIP_DUPLICATE_SCOPE);
        }
        if !seen_generation_ids.insert(generation_id.clone()) {
            return Err(REJECT_MEMBERSHIP_DUPLICATE_GENERATION);
        }
        if cursor.len() < 4 {
            return Err(6);
        }
        let member_count = read_body_u32(&mut cursor)? as usize;
        if member_count > MAX_MEMBERSHIP_MEMBER_COUNT as usize {
            return Err(REJECT_MEMBERSHIP_MEMBER_LIMIT);
        }
        if member_count > cursor.len() / 37 {
            return Err(6);
        }
        let mut declared_members = Vec::with_capacity(member_count);
        for _ in 0..member_count {
            let id = read_body_string(&mut cursor)?;
            if id.is_empty() {
                return Err(10);
            }
            if !seen_partition_ids.insert(id.clone()) {
                return Err(REJECT_MEMBERSHIP_DUPLICATE_PARTITION);
            }
            if cursor.len() < 32 {
                return Err(6);
            }
            let digest: [u8; 32] = cursor[..32].try_into().map_err(|_| 6u32)?;
            cursor = &cursor[32..];
            declared_members.push((id, digest));
        }
        scopes.push((
            generation_id,
            source_scope_key,
            provider_id,
            previous_digest,
            declared_members,
        ));
    }
    if !cursor.is_empty() {
        return Err(6);
    }
    Ok(scopes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: &str) -> Vec<u8> {
        let bytes = value.as_bytes();
        let mut out = Vec::with_capacity(4 + bytes.len());
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(bytes);
        out
    }

    fn encode_scope(
        generation_id: &str,
        scope_key: &str,
        provider_id: &str,
        previous_digest: &str,
        members: &[(&str, [u8; 32])],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&text(generation_id));
        out.extend_from_slice(&text(scope_key));
        out.extend_from_slice(&text(provider_id));
        out.extend_from_slice(&text(previous_digest));
        out.extend_from_slice(&text(MEMBERSHIP_PROTOCOL));
        out.extend_from_slice(&(members.len() as u32).to_le_bytes());
        for (id, digest) in members {
            out.extend_from_slice(&text(id));
            out.extend_from_slice(digest);
        }
        out
    }

    fn encode_table(scopes: &[Vec<u8>]) -> Vec<u8> {
        let mut out = b"PBMT\0".to_vec();
        out.extend_from_slice(&(scopes.len() as u32).to_le_bytes());
        for scope in scopes {
            out.extend_from_slice(scope);
        }
        out
    }

    #[test]
    fn rejects_truncated_header() {
        assert_eq!(read_build_membership_table(b"PBMT").unwrap_err(), 13);
    }

    #[test]
    fn rejects_scope_count_limit_before_allocation() {
        let mut body = b"PBMT\0".to_vec();
        body.extend_from_slice(&(MAX_MEMBERSHIP_SCOPE_COUNT + 1).to_le_bytes());
        assert_eq!(
            read_build_membership_table(&body).unwrap_err(),
            REJECT_MEMBERSHIP_SCOPE_LIMIT
        );
    }

    #[test]
    fn rejects_member_count_limit() {
        let mut scope = Vec::new();
        scope.extend_from_slice(&text("gen"));
        scope.extend_from_slice(&text("scope/a"));
        scope.extend_from_slice(&text("provider"));
        scope.extend_from_slice(&text(""));
        scope.extend_from_slice(&text(MEMBERSHIP_PROTOCOL));
        scope.extend_from_slice(&(MAX_MEMBERSHIP_MEMBER_COUNT + 1).to_le_bytes());
        let body = encode_table(&[scope]);
        assert_eq!(
            read_build_membership_table(&body).unwrap_err(),
            REJECT_MEMBERSHIP_MEMBER_LIMIT
        );
    }

    #[test]
    fn rejects_duplicate_scope_and_generation_and_partition() {
        let digest = [7u8; 32];
        let a = encode_scope("gen-a", "scope/shared", "p", "", &[("part/1", digest)]);
        let b_scope = encode_scope("gen-b", "scope/shared", "p", "", &[]);
        assert_eq!(
            read_build_membership_table(&encode_table(&[a.clone(), b_scope])).unwrap_err(),
            REJECT_MEMBERSHIP_DUPLICATE_SCOPE
        );
        let b_gen = encode_scope("gen-a", "scope/b", "p", "", &[]);
        assert_eq!(
            read_build_membership_table(&encode_table(&[a.clone(), b_gen])).unwrap_err(),
            REJECT_MEMBERSHIP_DUPLICATE_GENERATION
        );
        let dup_member = encode_scope(
            "gen-c",
            "scope/c",
            "p",
            "",
            &[("part/1", digest), ("part/1", digest)],
        );
        assert_eq!(
            read_build_membership_table(&encode_table(&[dup_member])).unwrap_err(),
            REJECT_MEMBERSHIP_DUPLICATE_PARTITION
        );
        let cross = encode_scope("gen-d", "scope/d1", "p", "", &[("part/x", digest)]);
        let cross_b = encode_scope("gen-e", "scope/d2", "p", "", &[("part/x", digest)]);
        assert_eq!(
            read_build_membership_table(&encode_table(&[cross, cross_b])).unwrap_err(),
            REJECT_MEMBERSHIP_DUPLICATE_PARTITION
        );
    }

    #[test]
    fn admits_real_repository_scope_counts_within_the_frame_byte_budget() {
        let scopes: Vec<Vec<u8>> = (0..20_000)
            .map(|i| {
                encode_scope(
                    &format!("generation-{i}"),
                    &format!("scope-{i}"),
                    "provider",
                    "",
                    &[],
                )
            })
            .collect();
        let encoded = encode_table(&scopes);
        assert!(encoded.len() < MAX_TABLE_BYTES);
        let decoded = read_build_membership_table(&encoded).unwrap();
        assert_eq!(decoded.len(), 20_000);
        let mut truncated = encoded;
        truncated.truncate(9);
        assert_eq!(read_build_membership_table(&truncated).unwrap_err(), 13);
    }
}
