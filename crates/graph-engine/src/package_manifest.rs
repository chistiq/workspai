//! Bounded package.json declaration extraction.
//!
//! Rust owns JSON decoding and dependency/script extraction. The host retains
//! locale-sensitive ordering and provider lifecycle aggregation.

use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRING_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use serde_json::Value;
use std::collections::BTreeSet;

pub const MAX_PACKAGE_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_PACKAGE_DECLARATIONS: usize = 200_000;
const MAX_DEPENDENCIES_PER_MANIFEST: usize = 10_000;
const IDENTITY_SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

fn append_string(output: &mut Vec<u8>, value: &str) -> Result<(), ComposeError> {
    let length = value.len();
    if length > MAX_COMPACT_STRING_BYTES || length > u32::MAX as usize {
        return Err(ComposeError::Limit);
    }
    let next = output
        .len()
        .checked_add(4)
        .and_then(|n| n.checked_add(length))
        .ok_or(ComposeError::Limit)?;
    if next > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    output.extend_from_slice(&(length as u32).to_le_bytes());
    output.extend_from_slice(value.as_bytes());
    Ok(())
}

fn collect_names(value: Option<&Value>, names: &mut BTreeSet<String>) {
    let Some(Value::Object(object)) = value else {
        return;
    };
    names.extend(object.keys().filter(|name| !name.is_empty()).cloned());
}

/// Returns PMD1: magic, name-present flag + name, dependency names, script names.
/// Names are unique but intentionally left for the host to order with its
/// established ICU/localeCompare contract before fact ordinals are assigned.
pub fn parse(source: &[u8]) -> Result<Vec<u8>, ComposeError> {
    if source.len() > MAX_PACKAGE_MANIFEST_BYTES {
        return Err(ComposeError::Limit);
    }
    let value: Value = serde_json::from_slice(source).map_err(|_| ComposeError::Invalid)?;
    let Value::Object(record) = value else {
        return Err(ComposeError::Invalid);
    };

    let declared_name = record
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty());
    let mut dependencies = BTreeSet::new();
    for field in [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ] {
        collect_names(record.get(field), &mut dependencies);
    }
    let mut scripts = BTreeSet::new();
    collect_names(record.get("scripts"), &mut scripts);
    if dependencies.len() > MAX_PACKAGE_DECLARATIONS || scripts.len() > MAX_PACKAGE_DECLARATIONS {
        return Err(ComposeError::Limit);
    }

    let mut output = b"PMD1".to_vec();
    output.extend_from_slice(&u32::from(declared_name.is_some()).to_le_bytes());
    append_string(&mut output, declared_name.unwrap_or_default())?;
    output.extend_from_slice(&(dependencies.len() as u32).to_le_bytes());
    for name in dependencies {
        append_string(&mut output, &name)?;
    }
    output.extend_from_slice(&(scripts.len() as u32).to_le_bytes());
    for name in scripts {
        append_string(&mut output, &name)?;
    }
    if output.len() > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    Ok(output)
}

struct ParsedPlan {
    name: Option<String>,
    dependencies: BTreeSet<String>,
    scripts: BTreeSet<String>,
}

fn read_word(bytes: &[u8], at: &mut usize) -> Result<u32, ComposeError> {
    let end = at.checked_add(4).ok_or(ComposeError::Limit)?;
    let raw: [u8; 4] = bytes
        .get(*at..end)
        .ok_or(ComposeError::Truncated)?
        .try_into()
        .map_err(|_| ComposeError::Truncated)?;
    *at = end;
    Ok(u32::from_le_bytes(raw))
}

fn read_string(bytes: &[u8], at: &mut usize) -> Result<String, ComposeError> {
    let length = read_word(bytes, at)? as usize;
    if length > MAX_COMPACT_STRING_BYTES {
        return Err(ComposeError::Limit);
    }
    let end = at.checked_add(length).ok_or(ComposeError::Limit)?;
    let value = std::str::from_utf8(bytes.get(*at..end).ok_or(ComposeError::Truncated)?)
        .map_err(|_| ComposeError::Invalid)?;
    *at = end;
    Ok(value.to_owned())
}

fn decode_plan(bytes: &[u8]) -> Result<ParsedPlan, ComposeError> {
    if bytes.len() > MAX_COMPACT_INPUT_BYTES || bytes.get(..4) != Some(b"PMD1") {
        return Err(ComposeError::Invalid);
    }
    let mut at = 4;
    let name_flag = read_word(bytes, &mut at)?;
    if name_flag > 1 {
        return Err(ComposeError::Invalid);
    }
    let name_string = read_string(bytes, &mut at)?;
    if (name_flag == 0) != name_string.is_empty() {
        return Err(ComposeError::Invalid);
    }
    let mut read_names = || -> Result<BTreeSet<String>, ComposeError> {
        let count = read_word(bytes, &mut at)? as usize;
        if count > MAX_PACKAGE_DECLARATIONS || count > bytes.len().saturating_sub(at) / 4 {
            return Err(ComposeError::Limit);
        }
        let mut names = BTreeSet::new();
        for _ in 0..count {
            let name = read_string(bytes, &mut at)?;
            if name.is_empty() || !names.insert(name) {
                return Err(ComposeError::Invalid);
            }
        }
        Ok(names)
    };
    let dependencies = read_names()?;
    let scripts = read_names()?;
    if at != bytes.len() {
        return Err(ComposeError::Invalid);
    }
    Ok(ParsedPlan {
        name: (name_flag == 1).then_some(name_string),
        dependencies,
        scripts,
    })
}

struct OwnedEntity {
    id: String,
    kind: String,
    scope_json: String,
}

impl OwnedEntity {
    fn as_ref(&self) -> CompactEntityRef<'_> {
        CompactEntityRef {
            id: &self.id,
            kind: &self.kind,
            identity_scheme_json: IDENTITY_SCHEME,
            scope_json: &self.scope_json,
        }
    }
}

fn entity(
    namespace: &str,
    kind: &str,
    locator: &str,
    scope: &str,
) -> Result<OwnedEntity, ComposeError> {
    let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
        return Err(ComposeError::Invalid);
    };
    Ok(OwnedEntity {
        id,
        kind: kind.to_owned(),
        scope_json: scope.to_owned(),
    })
}

struct OwnedRow<'a> {
    fact_id: String,
    fact_type: String,
    predicate: String,
    subject: OwnedEntity,
    object: OwnedEntity,
    locator: &'a str,
    digest_algorithm: &'a str,
    digest_value: &'a str,
    input_digest_json: &'a str,
    evidence_id: &'a str,
    extension: Option<(String, String)>,
}

/// Project an engine-produced PMD1 parse plan into Rust identities + WGF2.
/// Host-provided declaration order is checked as an exact permutation so the
/// established Node localeCompare ordinals remain unchanged.
#[allow(clippy::too_many_arguments)]
pub fn project(
    plan_bytes: &[u8],
    locator: &str,
    scope_json: &str,
    provider_id: &str,
    provider_version: &str,
    digest_algorithm: &str,
    digest_value: &str,
    input_digest_json: &str,
    input_index: u32,
    remaining: u32,
    dependency_order: &[&str],
    script_order: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    let plan = decode_plan(plan_bytes)?;
    crate::json_strict::validate_object_fragment(scope_json)?;
    crate::json_strict::validate_object_fragment(input_digest_json)?;
    if remaining as usize > 200_000 {
        return Err(ComposeError::Limit);
    }
    let ordered_set = |values: &[&str]| -> Result<BTreeSet<String>, ComposeError> {
        let mut set = BTreeSet::new();
        for value in values {
            if value.is_empty() || !set.insert((*value).to_owned()) {
                return Err(ComposeError::Invalid);
            }
        }
        Ok(set)
    };
    if ordered_set(dependency_order)? != plan.dependencies
        || ordered_set(script_order)? != plan.scripts
    {
        return Err(ComposeError::Invalid);
    }

    let separator = locator.rfind('/');
    let directory = separator.map_or(".", |i| &locator[..i]);
    let package_locator = format!("{directory}#{}", plan.name.as_deref().unwrap_or("unnamed"));
    let repository = entity("workspai", "repository", ".", scope_json)?;
    let package = entity("npm-project", "package", &package_locator, scope_json)?;
    let evidence_id = format!("evidence:package-json:{input_index:08}");
    let dependency_count = dependency_order
        .len()
        .min(MAX_DEPENDENCIES_PER_MANIFEST)
        .min(remaining as usize);
    let dependencies_truncated = dependency_count < dependency_order.len();
    let scripts_budget = (remaining as usize).saturating_sub(dependency_count);
    let script_count = script_order.len().min(scripts_budget);
    let scripts_truncated = script_count < script_order.len();

    let package_id_len = format!("fact:package-json:contains:{input_index:08}:")
        .len()
        .checked_add(digest_value.len())
        .ok_or(ComposeError::Limit)?;
    let dependency_id_len = format!("fact:package-json:dependency:{input_index:08}:00000000:")
        .len()
        .checked_add(digest_value.len())
        .ok_or(ComposeError::Limit)?;
    let script_id_len = format!("fact:package-json:script:{input_index:08}:00000000:")
        .len()
        .checked_add(digest_value.len())
        .ok_or(ComposeError::Limit)?;
    if [package_id_len, dependency_id_len, script_id_len]
        .into_iter()
        .any(|length| length > MAX_COMPACT_STRING_BYTES)
    {
        return Err(ComposeError::Limit);
    }
    let fact_id_bytes = 4usize
        .checked_add(package_id_len)
        .and_then(|n| {
            dependency_count
                .checked_mul(4 + dependency_id_len)
                .and_then(|part| n.checked_add(part))
        })
        .and_then(|n| {
            script_count
                .checked_mul(4 + script_id_len)
                .and_then(|part| n.checked_add(part))
        })
        .ok_or(ComposeError::Limit)?;
    if fact_id_bytes > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }

    let mut owned_rows = Vec::with_capacity(1 + dependency_count + script_count);
    owned_rows.push(OwnedRow {
        fact_id: format!("fact:package-json:contains:{input_index:08}:{digest_value}"),
        fact_type: "manifest.package".into(),
        predicate: "contains".into(),
        subject: OwnedEntity {
            id: repository.id.clone(),
            kind: repository.kind.clone(),
            scope_json: scope_json.into(),
        },
        object: OwnedEntity {
            id: package.id.clone(),
            kind: package.kind.clone(),
            scope_json: scope_json.into(),
        },
        locator,
        digest_algorithm,
        digest_value,
        input_digest_json,
        evidence_id: &evidence_id,
        extension: plan
            .name
            .as_ref()
            .map(|name| ("packageName".into(), name.clone())),
    });
    for (index, name) in dependency_order.iter().take(dependency_count).enumerate() {
        let object = entity(
            "npm-package",
            "package",
            &format!("dependency:{name}"),
            scope_json,
        )?;
        owned_rows.push(OwnedRow {
            fact_id: format!(
                "fact:package-json:dependency:{input_index:08}:{index:08}:{digest_value}"
            ),
            fact_type: "manifest.dependency".into(),
            predicate: "depends-on".into(),
            subject: OwnedEntity {
                id: package.id.clone(),
                kind: package.kind.clone(),
                scope_json: scope_json.into(),
            },
            object,
            locator,
            digest_algorithm,
            digest_value,
            input_digest_json,
            evidence_id: &evidence_id,
            extension: None,
        });
    }
    for (index, name) in script_order.iter().take(script_count).enumerate() {
        let object = entity(
            "npm-script",
            "command",
            &format!("{package_locator}:{name}"),
            scope_json,
        )?;
        owned_rows.push(OwnedRow {
            fact_id: format!("fact:package-json:script:{input_index:08}:{index:08}:{digest_value}"),
            fact_type: "manifest.script".into(),
            predicate: "declares".into(),
            subject: OwnedEntity {
                id: package.id.clone(),
                kind: package.kind.clone(),
                scope_json: scope_json.into(),
            },
            object,
            locator,
            digest_algorithm,
            digest_value,
            input_digest_json,
            evidence_id: &evidence_id,
            extension: None,
        });
    }

    let rows = owned_rows
        .iter()
        .map(|row| ObservedEdgeCompactRow {
            semantics: Some((&row.fact_type, &row.predicate)),
            fact_id: &row.fact_id,
            evidence_id: &row.evidence_id,
            locator: &row.locator,
            digest_algorithm: &row.digest_algorithm,
            digest_value: &row.digest_value,
            input_digest_json: &row.input_digest_json,
            object: row.object.as_ref(),
            extension: row
                .extension
                .as_ref()
                .map(|(k, v)| (k.as_str(), v.as_str())),
            second_extension: None,
        })
        .collect::<Vec<_>>();
    let subjects = owned_rows
        .iter()
        .map(|row| row.subject.as_ref())
        .collect::<Vec<_>>();
    let compact = encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: repository.as_ref(),
            scope_json,
            provider_id,
            provider_version,
            fact_type: "manifest.package",
            predicate: "contains",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &rows,
        },
        &subjects,
        "package-manifest",
        &["input-change", "deletion"],
    )?;

    let mut output = b"PMR1".to_vec();
    let flags = u32::from(plan.name.is_none())
        | (u32::from(dependencies_truncated) << 1)
        | (u32::from(scripts_truncated) << 2);
    output.extend_from_slice(&flags.to_le_bytes());
    output.extend_from_slice(&(owned_rows.len() as u32).to_le_bytes());
    for row in &owned_rows {
        append_string(&mut output, &row.fact_id)?;
    }
    output.extend_from_slice(&(compact.len() as u32).to_le_bytes());
    if output
        .len()
        .checked_add(compact.len())
        .ok_or(ComposeError::Limit)?
        > MAX_COMPACT_INPUT_BYTES
    {
        return Err(ComposeError::Limit);
    }
    output.extend_from_slice(&compact);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_u32(bytes: &[u8], at: &mut usize) -> u32 {
        let value = u32::from_le_bytes(bytes[*at..*at + 4].try_into().unwrap());
        *at += 4;
        value
    }

    fn read_string(bytes: &[u8], at: &mut usize) -> String {
        let length = read_u32(bytes, at) as usize;
        let value = std::str::from_utf8(&bytes[*at..*at + length])
            .unwrap()
            .to_owned();
        *at += length;
        value
    }

    #[test]
    fn extracts_name_union_and_scripts_from_object_root() {
        let bytes = parse(br#"{"name":" demo ","dependencies":{"z":"1","a":"1"},"devDependencies":{"a":"2","":"x"},"scripts":{"test":"vitest","build":"tsc"}}"#).unwrap();
        assert_eq!(&bytes[..4], b"PMD1");
        let mut at = 4;
        assert_eq!(read_u32(&bytes, &mut at), 1);
        assert_eq!(read_string(&bytes, &mut at), " demo ");
        let count = read_u32(&bytes, &mut at);
        let mut dependencies = (0..count)
            .map(|_| read_string(&bytes, &mut at))
            .collect::<Vec<_>>();
        dependencies.sort();
        assert_eq!(dependencies, ["a", "z"]);
        let count = read_u32(&bytes, &mut at);
        let mut scripts = (0..count)
            .map(|_| read_string(&bytes, &mut at))
            .collect::<Vec<_>>();
        scripts.sort();
        assert_eq!(scripts, ["build", "test"]);
        assert_eq!(at, bytes.len());
    }

    #[test]
    fn rejects_invalid_utf8_json_and_non_object_roots() {
        assert_eq!(parse(b"\xff"), Err(ComposeError::Invalid));
        assert_eq!(parse(b"[]"), Err(ComposeError::Invalid));
        assert_eq!(parse(b"{\"x\":"), Err(ComposeError::Invalid));
    }

    #[test]
    fn enforces_input_budget_before_json_decode() {
        let source = vec![b' '; MAX_PACKAGE_MANIFEST_BYTES + 1];
        assert_eq!(parse(&source), Err(ComposeError::Limit));
    }

    #[test]
    fn projection_builds_native_identities_and_mixed_compact_facts() {
        let plan =
            parse(br#"{"name":"demo","dependencies":{"z":"1","a":"1"},"scripts":{"build":"tsc"}}"#)
                .unwrap();
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest = "ab".repeat(32);
        let input_digest = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let result = project(
            &plan,
            "package.json",
            scope,
            "workspai.graph.provider.package-json",
            "0.1.0-candidate",
            "sha256",
            &digest,
            &input_digest,
            0,
            8,
            &["a", "z"],
            &["build"],
        )
        .unwrap();
        assert_eq!(&result[..4], b"PMR1");
        assert_eq!(u32::from_le_bytes(result[4..8].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(result[8..12].try_into().unwrap()), 4);
        let mut at = 12;
        for _ in 0..4 {
            let _ = read_string(&result, &mut at);
        }
        let compact_len = read_u32(&result, &mut at) as usize;
        let compact = result.get(at..at + compact_len).unwrap();
        assert_eq!(crate::compose::compact_batch_fact_count(compact), Ok(4));
        let canonical = crate::compose::compose_fact_canonical(compact).unwrap();
        let values = canonical
            .iter()
            .map(|row| serde_json::from_str::<Value>(row).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            values
                .iter()
                .map(|v| v["factType"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "manifest.package",
                "manifest.dependency",
                "manifest.dependency",
                "manifest.script"
            ]
        );
        assert_eq!(values[0]["extensions"]["packageName"], "demo");
        let IdentityResult::Accepted {
            id: dependency_id, ..
        } = resolve("npm-package", "package", "dependency:a", false)
        else {
            panic!("dependency identity rejected")
        };
        let IdentityResult::Accepted { id: script_id, .. } =
            resolve("npm-script", "command", ".#demo:build", false)
        else {
            panic!("script identity rejected")
        };
        assert_eq!(values[1]["object"]["id"], dependency_id);
        assert_eq!(values[3]["object"]["id"], script_id);
    }

    #[test]
    fn projection_reports_dependency_and_script_truncation_and_rejects_forged_order() {
        let plan =
            parse(br#"{"name":"demo","dependencies":{"a":"1"},"scripts":{"build":"x"}}"#).unwrap();
        let scope = r#"{"kind":"project","projectIds":["demo"]}"#;
        let digest = "cd".repeat(32);
        let input_digest = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let truncated = project(
            &plan,
            "package.json",
            scope,
            "provider",
            "1",
            "sha256",
            &digest,
            &input_digest,
            0,
            0,
            &["a"],
            &["build"],
        )
        .unwrap();
        assert_eq!(u32::from_le_bytes(truncated[4..8].try_into().unwrap()), 6);
        assert_eq!(u32::from_le_bytes(truncated[8..12].try_into().unwrap()), 1);
        assert_eq!(
            project(
                &plan,
                "package.json",
                scope,
                "provider",
                "1",
                "sha256",
                &digest,
                &input_digest,
                0,
                4,
                &[],
                &["build"],
            ),
            Err(ComposeError::Invalid),
        );
    }
}
