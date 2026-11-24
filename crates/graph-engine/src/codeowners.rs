//! Bounded CODEOWNERS parsing and last-matching-rule evaluation.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_json_extensions, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, uri_encode, IdentityResult};
use regex::Regex;

const MAX_SOURCE: usize = 2 * 1024 * 1024;
const MAX_RULES: usize = 10_000;
const MAX_FILES: usize = 100_000;
const MAX_MATCHES: usize = 2_000_000;
const MAX_LOCATOR_BYTES: usize = 16 * 1024;
const MAX_TOTAL_LOCATOR_BYTES: usize = 16 * 1024 * 1024;
const MAX_MATCH_BYTES: usize = 256 * 1024 * 1024;
const MAX_PATTERN_BYTES: usize = 16 * 1024;
const MAX_FACTS: usize = 250_000;
const MAX_INVALID_LINES: usize = 100_000;

#[derive(Clone)]
struct Rule {
    line: u32,
    pattern: String,
    regex: Regex,
    owners: Vec<String>,
}

struct Match<'a> {
    pub file_index: u32,
    pub rule: &'a Rule,
}

fn tokens(line: &str) -> Vec<String> {
    let mut output = Vec::new();
    let mut current = String::new();
    let mut escaped = false;
    for ch in line.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                output.push(std::mem::take(&mut current));
            }
        } else if ch == '#' && current.is_empty() {
            break;
        } else {
            current.push(ch);
        }
    }
    if escaped {
        current.push('\\');
    }
    if !current.is_empty() {
        output.push(current);
    }
    output
}

fn valid_owner(value: &str) -> bool {
    if let Some(name) = value.strip_prefix('@') {
        let mut chars = name.chars();
        return chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '/')
            && !name.contains("//");
    }
    let mut parts = value.split('@');
    matches!((parts.next(), parts.next(), parts.next()), (Some(a), Some(b), None) if !a.is_empty() && !b.is_empty() && !value.chars().any(char::is_whitespace))
}

fn regex_escape(ch: char, output: &mut String) {
    if "\\^$.*+?()[]{}|".contains(ch) {
        output.push('\\');
    }
    output.push(ch);
}

fn compile(pattern: &str) -> Option<Regex> {
    if pattern.is_empty() || pattern.starts_with('!') || pattern.contains("..") {
        return None;
    }
    let anchored = pattern.starts_with('/');
    let directory = pattern.ends_with('/');
    let normalized = pattern.trim_matches('/');
    if normalized.is_empty() {
        return Regex::new(r"^.*\z").ok();
    }
    let has_slash = normalized.contains('/');
    let mut body = String::new();
    let mut chars = normalized.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '*' {
            if chars.peek() == Some(&'*') {
                chars.next();
                body.push_str(".*");
            } else {
                body.push_str("[^/]*");
            }
        } else if ch == '?' {
            body.push_str("[^/]");
        } else {
            regex_escape(ch, &mut body);
        }
    }
    if directory {
        body.push_str("(?:/.*)?");
    }
    let prefix = if anchored || has_slash {
        "^"
    } else {
        "(?:^|.*/)"
    };
    Regex::new(&format!("{prefix}{body}\\z")).ok()
}

fn parse(source: &[u8]) -> Result<(Vec<Rule>, Vec<u32>), &'static str> {
    if source.len() > MAX_SOURCE {
        return Err("source-limit");
    }
    let source = std::str::from_utf8(source).map_err(|_| "invalid-utf8")?;
    let mut rules = Vec::new();
    let mut invalid = Vec::new();
    for (index, line) in source.lines().enumerate() {
        let fields = tokens(line.trim_start());
        if fields.is_empty() {
            continue;
        }
        let line_number = u32::try_from(index + 1).map_err(|_| "source-limit")?;
        let pattern = &fields[0];
        let expression = if pattern.len() <= MAX_PATTERN_BYTES {
            compile(pattern)
        } else {
            None
        };
        let mut owners = fields.iter().skip(1).cloned().collect::<Vec<_>>();
        if expression.is_none()
            || owners.is_empty()
            || !owners.iter().all(|owner| valid_owner(owner))
        {
            invalid.push(line_number);
            if invalid.len() > MAX_INVALID_LINES {
                return Err("invalid-line-limit");
            }
            continue;
        }
        let mut seen_owners = std::collections::HashSet::new();
        owners.retain(|owner| seen_owners.insert(owner.clone()));
        rules.push(Rule {
            line: line_number,
            pattern: pattern.clone(),
            regex: expression.unwrap(),
            owners,
        });
        if rules.len() > MAX_RULES {
            return Err("rule-limit");
        }
    }
    Ok((rules, invalid))
}

fn select_matches<'a>(rules: &'a [Rule], files: &[String]) -> Result<Vec<Match<'a>>, &'static str> {
    if files.len() > MAX_FILES {
        return Err("file-limit");
    }
    let work = rules.len().checked_mul(files.len()).ok_or("match-limit")?;
    if work > MAX_MATCHES {
        return Err("match-limit");
    }
    let total_locator_bytes = files
        .iter()
        .try_fold(0usize, |total, file| {
            if file.len() > MAX_LOCATOR_BYTES {
                return None;
            }
            total.checked_add(file.len())
        })
        .ok_or("locator-limit")?;
    if total_locator_bytes > MAX_TOTAL_LOCATOR_BYTES
        || rules
            .len()
            .checked_mul(total_locator_bytes)
            .ok_or("match-limit")?
            > MAX_MATCH_BYTES
    {
        return Err("match-byte-limit");
    }
    let mut matches = Vec::new();
    let mut fact_count = 0usize;
    for (file_index, file) in files.iter().enumerate() {
        let mut selected: Option<&Rule> = None;
        for rule in rules {
            if rule.regex.is_match(file) {
                selected = Some(rule);
            }
        }
        if let Some(rule) = selected {
            fact_count = fact_count
                .checked_add(rule.owners.len())
                .ok_or("fact-limit")?;
            if fact_count > MAX_FACTS {
                return Err("fact-limit");
            }
            matches.push(Match {
                file_index: u32::try_from(file_index).map_err(|_| "file-limit")?,
                rule,
            });
        }
    }
    Ok(matches)
}

/// COW1 is invalid-line count/list followed by matched candidate count and
/// (file index, rule line, pattern, owners) records. Last matching rule wins.
pub fn match_files(source: &[u8], files: &[String]) -> Result<Vec<u8>, &'static str> {
    let (rules, invalid_lines) = parse(source)?;
    let matches = select_matches(&rules, files)?;
    let mut output_size = 12usize
        .checked_add(invalid_lines.len().checked_mul(4).ok_or("output-limit")?)
        .ok_or("output-limit")?;
    for item in &matches {
        output_size = output_size
            .checked_add(16)
            .and_then(|size| size.checked_add(item.rule.pattern.len()))
            .ok_or("output-limit")?;
        for owner in &item.rule.owners {
            output_size = output_size
                .checked_add(4)
                .and_then(|size| size.checked_add(owner.len()))
                .ok_or("output-limit")?;
        }
    }
    if output_size > crate::compose::MAX_COMPACT_INPUT_BYTES {
        return Err("output-limit");
    }
    let mut out = Vec::with_capacity(output_size);
    out.extend_from_slice(b"COW1");
    out.extend_from_slice(&(invalid_lines.len() as u32).to_le_bytes());
    for line in &invalid_lines {
        out.extend_from_slice(&line.to_le_bytes());
    }
    out.extend_from_slice(&(matches.len() as u32).to_le_bytes());
    for item in matches {
        out.extend_from_slice(&item.file_index.to_le_bytes());
        out.extend_from_slice(&item.rule.line.to_le_bytes());
        put_string(&mut out, &item.rule.pattern)?;
        out.extend_from_slice(&(item.rule.owners.len() as u32).to_le_bytes());
        let mut owners = item.rule.owners.iter().collect::<Vec<_>>();
        if owners.iter().all(|owner| owner.is_ascii()) {
            owners.sort();
        }
        for owner in owners {
            put_string(&mut out, owner)?;
        }
    }
    debug_assert_eq!(out.len(), output_size);
    Ok(out)
}

fn put_string(out: &mut Vec<u8>, value: &str) -> Result<(), &'static str> {
    let len = u32::try_from(value.len()).map_err(|_| "output-limit")?;
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(value.as_bytes());
    Ok(())
}

const PROJECTION_CHUNK_FACTS: usize = 512;
const IDENTITY_SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

struct ProjectedRow {
    fact_id: String,
    evidence_id: String,
    file_id: String,
    owner_id: String,
    owner_kind: &'static str,
    pattern_json: String,
    line_json: String,
}

fn resolve_entity(
    namespace: &str,
    kind: &str,
    locator: &str,
    insensitive: bool,
) -> Result<String, ComposeError> {
    match resolve(namespace, kind, locator, insensitive) {
        IdentityResult::Accepted { id, .. } => Ok(id),
        _ => Err(ComposeError::Invalid),
    }
}

fn append_bounded(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), ComposeError> {
    if out
        .len()
        .checked_add(bytes.len())
        .is_none_or(|len| len > MAX_COMPACT_INPUT_BYTES)
    {
        return Err(ComposeError::Limit);
    }
    out.extend_from_slice(bytes);
    Ok(())
}

fn encode_projection_chunk(
    rows: &[ProjectedRow],
    locator: &str,
    scope: &str,
    provider: &str,
    version: &str,
    algorithm: &str,
    digest_value: &str,
    digest_json: &str,
    out: &mut Vec<u8>,
) -> Result<(), ComposeError> {
    let subjects = rows
        .iter()
        .map(|row| CompactEntityRef {
            id: &row.file_id,
            kind: "file",
            identity_scheme_json: IDENTITY_SCHEME,
            scope_json: scope,
        })
        .collect::<Vec<_>>();
    let compact_rows = rows
        .iter()
        .map(|row| ObservedEdgeCompactRow {
            semantics: None,
            fact_id: &row.fact_id,
            evidence_id: &row.evidence_id,
            locator,
            digest_algorithm: algorithm,
            digest_value,
            input_digest_json: digest_json,
            object: CompactEntityRef {
                id: &row.owner_id,
                kind: row.owner_kind,
                identity_scheme_json: IDENTITY_SCHEME,
                scope_json: scope,
            },
            extension: Some(("workspai.graph.codeowners.line", &row.line_json)),
            second_extension: Some(("workspai.graph.codeowners.rule", &row.pattern_json)),
        })
        .collect::<Vec<_>>();
    let compact = encode_declared_mixed_compact_json_extensions(
        &ObservedEdgeCompactRequest {
            subject: subjects[0].clone(),
            scope_json: scope,
            provider_id: provider,
            provider_version: version,
            fact_type: "ownership.codeowners",
            predicate: "owned-by",
            derivation: "extracted",
            authority: "declared",
            confidence_json: "1",
            rows: &compact_rows,
        },
        &subjects,
        "ownership-declaration",
        &["input-change", "deletion", "provider-change"],
    )?;
    // A chunk remains bounded even for unusually long shared context.
    if compact.len() > 8 * 1024 * 1024 {
        return Err(ComposeError::Limit);
    }
    let metadata_bytes = rows
        .iter()
        .try_fold(8usize, |n, row| n.checked_add(4 + row.fact_id.len()))
        .ok_or(ComposeError::Limit)?;
    if out
        .len()
        .checked_add(metadata_bytes)
        .and_then(|n| n.checked_add(compact.len()))
        .is_none_or(|n| n > MAX_COMPACT_INPUT_BYTES)
    {
        return Err(ComposeError::Limit);
    }
    append_bounded(out, &(rows.len() as u32).to_le_bytes())?;
    for row in rows {
        append_bounded(out, &(row.fact_id.len() as u32).to_le_bytes())?;
        append_bounded(out, row.fact_id.as_bytes())?;
    }
    append_bounded(out, &(compact.len() as u32).to_le_bytes())?;
    append_bounded(out, &compact)
}

/// CWP1: invalid-line list, chunk count, total fact count, then bounded chunks
/// containing fact IDs and WGF. Rust owns matching, identity and fact projection.
#[allow(clippy::too_many_arguments)]
pub fn project(
    source: &[u8],
    files: &[String],
    locator: &str,
    scope_json: &str,
    provider_id: &str,
    provider_version: &str,
    digest_algorithm: &str,
    digest_value: &str,
    digest_json: &str,
    input_index: u32,
    remaining: u32,
    owner_order: &[(String, u32)],
) -> Result<Vec<u8>, ComposeError> {
    crate::json_strict::validate_object_fragment(scope_json)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    if remaining as usize > MAX_FACTS || locator.len() > MAX_LOCATOR_BYTES {
        return Err(ComposeError::Limit);
    }
    let (rules, invalid) = parse(source).map_err(|_| ComposeError::Invalid)?;
    let matches = select_matches(&rules, files).map_err(|_| ComposeError::Limit)?;
    // Host ICU supplies only a locale ordering permutation when non-ASCII
    // owners occur. Every value is bound to the Rust matcher result; identities,
    // ownership facts and WGF are still constructed exclusively here.
    let expected_owners = matches
        .iter()
        .flat_map(|item| item.rule.owners.iter())
        .collect::<std::collections::BTreeSet<_>>();
    if owner_order.len() > MAX_FACTS {
        return Err(ComposeError::Limit);
    }
    let owner_ranks = owner_order
        .iter()
        .map(|(owner, rank)| (owner, *rank as usize))
        .collect::<std::collections::HashMap<_, _>>();
    if !owner_order.is_empty() {
        if owner_ranks.len() != owner_order.len()
            || owner_order
                .iter()
                .any(|(_, rank)| *rank as usize >= owner_order.len())
            || owner_ranks.len() != expected_owners.len()
            || expected_owners
                .iter()
                .any(|owner| !owner_ranks.contains_key(*owner))
        {
            return Err(ComposeError::Invalid);
        }
    } else if expected_owners
        .iter()
        .any(|owner| !crate::collate::printable_ascii(owner))
    {
        return Err(ComposeError::Invalid);
    }
    let owners_by_rule = rules
        .iter()
        .map(|rule| {
            let mut owners = rule.owners.iter().collect::<Vec<_>>();
            if owner_order.is_empty() {
                owners.sort_by(|a, b| crate::collate::compare_canonical_key(a, b));
            } else {
                // Only matched rules need entries; unmatched owners never project.
                owners.sort_by_key(|owner| owner_ranks.get(owner).copied().unwrap_or(usize::MAX));
            }
            (rule.line, owners)
        })
        .collect::<std::collections::HashMap<_, _>>();
    let fact_count = matches
        .iter()
        .try_fold(0usize, |n, item| n.checked_add(item.rule.owners.len()))
        .ok_or(ComposeError::Limit)?;
    if fact_count > remaining as usize {
        return Err(ComposeError::Limit);
    }
    let chunks = fact_count.div_ceil(PROJECTION_CHUNK_FACTS);
    let mut out = Vec::with_capacity(16 + invalid.len() * 4);
    out.extend_from_slice(b"CWP1");
    out.extend_from_slice(&(invalid.len() as u32).to_le_bytes());
    for line in invalid {
        out.extend_from_slice(&line.to_le_bytes());
    }
    out.extend_from_slice(&(chunks as u32).to_le_bytes());
    out.extend_from_slice(&(fact_count as u32).to_le_bytes());
    let mut rows = Vec::with_capacity(PROJECTION_CHUNK_FACTS.min(fact_count));
    let mut index = 0;
    let mut owner_ids = std::collections::HashMap::<&String, String>::new();
    for item in matches {
        let file = &files[item.file_index as usize];
        let file_id = resolve_entity("workspai", "file", file, false)?;
        let owners = owners_by_rule
            .get(&item.rule.line)
            .ok_or(ComposeError::Invalid)?;
        let pattern_json =
            serde_json::to_string(&item.rule.pattern).map_err(|_| ComposeError::Invalid)?;
        for &owner in owners {
            let kind = if owner.starts_with('@') && owner.contains('/') {
                "team"
            } else {
                "owner"
            };
            let owner_id = if let Some(id) = owner_ids.get(owner) {
                id.clone()
            } else {
                let id = resolve_entity(
                    "codeowners",
                    kind,
                    &format!("{kind}s/{}", uri_encode(owner)),
                    true,
                )?;
                owner_ids.insert(owner, id.clone());
                id
            };
            rows.push(ProjectedRow {
                fact_id: format!("fact:codeowners:{input_index:08}:{index:08}:{digest_value}"),
                evidence_id: format!(
                    "evidence:codeowners:{input_index:08}:line:{}",
                    item.rule.line
                ),
                file_id: file_id.clone(),
                owner_id,
                owner_kind: kind,
                pattern_json: pattern_json.clone(),
                line_json: item.rule.line.to_string(),
            });
            index += 1;
            if rows.len() == PROJECTION_CHUNK_FACTS {
                encode_projection_chunk(
                    &rows,
                    locator,
                    scope_json,
                    provider_id,
                    provider_version,
                    digest_algorithm,
                    digest_value,
                    digest_json,
                    &mut out,
                )?;
                rows.clear();
            }
        }
    }
    if !rows.is_empty() {
        encode_projection_chunk(
            &rows,
            locator,
            scope_json,
            provider_id,
            provider_version,
            digest_algorithm,
            digest_value,
            digest_json,
            &mut out,
        )?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projection(
        source: &[u8],
        files: &[String],
        remaining: u32,
    ) -> Result<Vec<u8>, ComposeError> {
        project(
            source,
            files,
            "CODEOWNERS",
            r#"{"kind":"project","projectIds":["demo"]}"#,
            "workspai.graph.provider.codeowners",
            "0.1.0-candidate",
            "sha256",
            &"ab".repeat(32),
            &format!(r#"{{"algorithm":"sha256","value":"{}"}}"#, "ab".repeat(32)),
            0,
            remaining,
            &[],
        )
    }

    fn decode_projection(bytes: &[u8]) -> (Vec<u32>, Vec<Vec<String>>) {
        fn word(bytes: &[u8], at: &mut usize) -> usize {
            let value = u32::from_le_bytes(bytes[*at..*at + 4].try_into().unwrap()) as usize;
            *at += 4;
            value
        }
        assert_eq!(&bytes[..4], b"CWP1");
        let mut at = 4;
        let invalid_count = word(bytes, &mut at);
        let invalid = (0..invalid_count)
            .map(|_| word(bytes, &mut at) as u32)
            .collect();
        let chunks = word(bytes, &mut at);
        let count = word(bytes, &mut at);
        let mut seen = 0;
        let mut canonical = Vec::new();
        for _ in 0..chunks {
            let rows = word(bytes, &mut at);
            seen += rows;
            assert!(rows <= PROJECTION_CHUNK_FACTS);
            let mut ids = Vec::new();
            for _ in 0..rows {
                let len = word(bytes, &mut at);
                ids.push(
                    std::str::from_utf8(&bytes[at..at + len])
                        .unwrap()
                        .to_owned(),
                );
                at += len;
            }
            let length = word(bytes, &mut at);
            let facts = crate::compose::compose_fact_canonical(&bytes[at..at + length]).unwrap();
            at += length;
            assert_eq!(facts.len(), rows);
            for (fact, id) in facts.iter().zip(ids) {
                let json: serde_json::Value = serde_json::from_str(fact).unwrap();
                assert_eq!(json["factId"], id);
            }
            canonical.push(facts);
        }
        assert_eq!(seen, count);
        assert_eq!(at, bytes.len());
        (invalid, canonical)
    }

    #[test]
    fn projection_preserves_owner_kind_numeric_line_and_last_rule() {
        let output = projection(
            b"* @Zed @alice @team/core owner@example.com\n/src/private/ @security\ninvalid-rule\n",
            &["README.md".into(), "src/private/key.ts".into()],
            250_000,
        )
        .unwrap();
        let (invalid, chunks) = decode_projection(&output);
        assert_eq!(invalid, vec![3]);
        let facts = &chunks[0];
        assert_eq!(facts.len(), 5);
        let expected = [
            "@alice",
            "@team/core",
            "@Zed",
            "owner@example.com",
            "@security",
        ];
        for (fact, owner) in facts.iter().zip(expected) {
            let fact: serde_json::Value = serde_json::from_str(fact).unwrap();
            let kind = if owner.contains('/') { "team" } else { "owner" };
            let id = resolve_entity(
                "codeowners",
                kind,
                &format!("{kind}s/{}", uri_encode(owner)),
                true,
            )
            .unwrap();
            assert_eq!(fact["object"]["id"], id);
            assert_eq!(fact["object"]["kind"], kind);
            assert_eq!(
                fact["extensions"]["workspai.graph.codeowners.line"],
                if owner == "@security" { 2 } else { 1 }
            );
            assert_eq!(fact["evidence"][0]["sourceKind"], "ownership-declaration");
            assert_eq!(fact["derivation"], "extracted");
        }
    }

    #[test]
    fn projection_chunks_before_compact_limit_and_keeps_global_fact_indices() {
        let files = (0..513).map(|n| format!("src/{n}.ts")).collect::<Vec<_>>();
        let output = projection(b"* @team/core\n", &files, 250_000).unwrap();
        let (_, chunks) = decode_projection(&output);
        assert_eq!(
            chunks.iter().map(Vec::len).collect::<Vec<_>>(),
            vec![512, 1]
        );
        assert!(chunks[1][0].contains("fact:codeowners:00000000:00000512:"));
        assert_eq!(
            projection(b"* @team/core\n", &files, 512),
            Err(ComposeError::Limit)
        );
    }

    #[test]
    fn projection_empty_and_unsafe_inputs_fail_without_partial_facts() {
        let (invalid, chunks) = decode_projection(&projection(b"bad-rule\n", &[], 0).unwrap());
        assert_eq!(invalid, vec![1]);
        assert!(chunks.is_empty());
        assert!(projection(&[0xff], &[], 250_000).is_err());
        assert_eq!(
            projection(b"* @x\n", &["../outside.ts".into()], 250_000),
            Err(ComposeError::Invalid)
        );
        assert_eq!(
            projection(b"* @x\n", &["a".repeat(MAX_LOCATOR_BYTES + 1)], 250_000),
            Err(ComposeError::Limit)
        );
    }

    #[test]
    fn last_rule_wins_and_tokens_match_portable_contract() {
        let source = b"* @default\n\n/src/** @team/core @alice\n/src/private/ @security\n";
        let (rules, invalid) = parse(source).unwrap();
        assert!(invalid.is_empty());
        assert_eq!(rules.len(), 3);
        assert!(rules[0].regex.is_match("README.md"));
        assert!(rules[1].regex.is_match("src/a.ts"));
        assert!(!rules[1].regex.is_match("other/src/a.ts"));
        assert!(rules[2].regex.is_match("src/private/key.ts"));
        assert!(!rules[2].regex.is_match("src/privateish/key.ts"));

        let files = vec![
            "src/a.ts".into(),
            "src/private/key.ts".into(),
            "README.md".into(),
        ];
        let result = match_files(source, &files).unwrap();
        assert_eq!(&result[..4], b"COW1");
        assert!(result.len() > 16);
    }

    #[test]
    fn rejects_invalid_utf8_and_work_overflow() {
        assert_eq!(match_files(&[0xff], &[]).unwrap_err(), "invalid-utf8");
        let source = (0..10_001).map(|_| "* @x\n").collect::<String>();
        assert_eq!(
            match_files(source.as_bytes(), &[]).unwrap_err(),
            "rule-limit"
        );
    }

    #[test]
    fn rejects_byte_weighted_regex_work_before_matching() {
        let files = vec!["a".repeat(MAX_LOCATOR_BYTES + 1)];
        assert_eq!(match_files(b"* @x\n", &files).unwrap_err(), "locator-limit");
        let files = vec!["x".repeat(MAX_LOCATOR_BYTES); 1_024];
        let source = (0..20).map(|_| "* @x\n").collect::<String>();
        assert_eq!(
            match_files(source.as_bytes(), &files).unwrap_err(),
            "match-byte-limit"
        );
    }
}
