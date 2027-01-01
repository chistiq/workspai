//! Rust-owned ESM module binding, portable identity and compact projection.
//! Inventory is borrowed from the request session; input order is the host's
//! existing localeCompare contract, not a second scanner or shadow projection.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::module_resolution::{
    classify_module_specifier, resolve_ecmascript_module_locator, ModuleSpecifierClass,
};
use crate::observed_edge_compact::{
    encode_observed_edge_compact, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{declared_module_locator, resolve, IdentityResult};
use std::collections::HashSet;

pub const MAX_IMPORT_FACTS: usize = 500_000;
pub struct ImportProjectionContext<'a> {
    pub locator: &'a str,
    pub scope_json: &'a str,
    pub provider_id: &'a str,
    pub provider_version: &'a str,
    pub digest_algorithm: &'a str,
    pub digest_value: &'a str,
    pub input_digest_json: &'a str,
    pub input_index: u32,
    pub remaining: u32,
    pub specifiers: &'a [&'a str],
}
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
fn word(output: &mut Vec<u8>, value: u32) {
    output.extend_from_slice(&value.to_le_bytes());
}
fn append(output: &mut Vec<u8>, value: &[u8]) -> Result<(), ComposeError> {
    if output
        .len()
        .checked_add(value.len())
        .ok_or(ComposeError::Limit)?
        > MAX_COMPACT_INPUT_BYTES
    {
        return Err(ComposeError::Limit);
    }
    output.extend_from_slice(value);
    Ok(())
}
pub fn project(
    c: &ImportProjectionContext<'_>,
    available: &HashSet<String>,
) -> Result<Vec<u8>, ComposeError> {
    project_with_language(c, available, None)
}

/// Shared compact writer; declared imports have their own binding law and IDs.
pub(crate) fn project_with_language(
    c: &ImportProjectionContext<'_>,
    available: &HashSet<String>,
    declared_language: Option<&str>,
) -> Result<Vec<u8>, ComposeError> {
    let prefix = if declared_language.is_some() {
        "language-import"
    } else {
        "ecmascript-import"
    };
    if c.remaining as usize > MAX_IMPORT_FACTS || c.specifiers.len() > MAX_IMPORT_FACTS {
        return Err(ComposeError::Limit);
    }
    crate::json_strict::validate_object_fragment(c.scope_json)?;
    crate::json_strict::validate_object_fragment(c.input_digest_json)?;
    let IdentityResult::Accepted { id: subject, .. } =
        resolve("workspai", "file", c.locator, false)
    else {
        return Err(ComposeError::Invalid);
    };
    let mut seen = HashSet::new();
    for specifier in c.specifiers {
        if specifier.is_empty() || !seen.insert(*specifier) {
            return Err(ComposeError::Invalid);
        }
    }
    let evidence = format!("evidence:{prefix}:{:08}", c.input_index);
    let mut unresolved = 0u32;
    let mut unsupported = 0u32;
    let mut truncated = false;
    let mut identity_failed = false;
    let mut total = 0u32;
    let mut output = b"EIP1".to_vec();
    output.resize(24, 0);
    let mut chunk_count = 0u32;
    let mut accepted: Vec<(String, String, &'static str, &str)> = Vec::with_capacity(128);
    let flush = |accepted: &mut Vec<(String, String, &'static str, &str)>,
                 output: &mut Vec<u8>|
     -> Result<(), ComposeError> {
        if accepted.is_empty() {
            return Ok(());
        }
        let rows: Vec<_> = accepted
            .iter()
            .map(|(fact, object, kind, specifier)| ObservedEdgeCompactRow {
                semantics: None,
                fact_id: fact,
                evidence_id: &evidence,
                locator: c.locator,
                digest_algorithm: c.digest_algorithm,
                digest_value: c.digest_value,
                input_digest_json: c.input_digest_json,
                object: CompactEntityRef {
                    id: object,
                    kind,
                    identity_scheme_json: SCHEME,
                    scope_json: c.scope_json,
                },
                extension: Some(("moduleSpecifier", specifier)),
                second_extension: None,
            })
            .collect();
        let bytes = encode_observed_edge_compact(&ObservedEdgeCompactRequest {
            subject: CompactEntityRef {
                id: &subject,
                kind: "file",
                identity_scheme_json: SCHEME,
                scope_json: c.scope_json,
            },
            scope_json: c.scope_json,
            provider_id: c.provider_id,
            provider_version: c.provider_version,
            fact_type: if declared_language.is_some() {
                "source.declared-import"
            } else {
                "source.static-import"
            },
            predicate: "imports",
            derivation: "extracted",
            authority: "observed",
            confidence_json: "1",
            rows: &rows,
        })?;
        let extra = 8usize
            .checked_add(bytes.len())
            .and_then(|n| {
                accepted
                    .iter()
                    .try_fold(n, |n, (id, ..)| n.checked_add(4 + id.len()))
            })
            .ok_or(ComposeError::Limit)?;
        if output.len().saturating_add(extra) > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        word(output, accepted.len() as u32);
        for (id, ..) in accepted.iter() {
            word(output, id.len() as u32);
            append(output, id.as_bytes())?;
        }
        word(output, bytes.len() as u32);
        append(output, &bytes)?;
        accepted.clear();
        Ok(())
    };
    for (index, specifier) in c.specifiers.iter().enumerate() {
        if total >= c.remaining {
            truncated = true;
            break;
        }
        let declared_namespace = declared_language.map(|language| format!("{language}-module"));
        let (namespace, kind, locator) = if let Some(namespace) = declared_namespace.as_deref() {
            let local = if declared_language == Some("python") {
                crate::module_resolution::resolve_python_module_locator(
                    c.locator, specifier, available,
                )
            } else {
                crate::language_imports::resolve_declared(c.locator, specifier, available)
            };
            match local {
                Some(local) => ("workspai", "file", local.to_owned()),
                None => (namespace, "module", declared_module_locator(specifier)),
            }
        } else {
            match classify_module_specifier(specifier) {
                ModuleSpecifierClass::Unsupported => {
                    unsupported += 1;
                    continue;
                }
                ModuleSpecifierClass::Relative => {
                    let Some(local) =
                        resolve_ecmascript_module_locator(c.locator, specifier, available)
                    else {
                        unresolved += 1;
                        continue;
                    };
                    ("workspai", "file", local)
                }
                ModuleSpecifierClass::Package => (
                    "ecmascript-module",
                    "module",
                    declared_module_locator(specifier),
                ),
            }
        };
        let IdentityResult::Accepted { id: object, .. } = resolve(
            namespace,
            kind,
            &locator,
            declared_language == Some("dotnet") && kind == "module",
        ) else {
            identity_failed = true;
            break;
        };
        accepted.push((
            format!(
                "fact:{prefix}:{:08}:{:08}:{}",
                c.input_index, index, c.digest_value
            ),
            object,
            kind,
            specifier,
        ));
        total += 1;
        if accepted.len() == 128 {
            flush(&mut accepted, &mut output)?;
            chunk_count += 1;
        }
    }
    if !accepted.is_empty() {
        flush(&mut accepted, &mut output)?;
        chunk_count += 1;
    }
    for (at, value) in [
        (4, unresolved),
        (8, unsupported),
        (12, u32::from(truncated) | (u32::from(identity_failed) << 1)),
        (16, total),
        (20, chunk_count),
    ] {
        output[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }
    Ok(output)
}

/// Standalone scan only when retained IR is absent; never truncates silently.
pub fn scan(source: &str) -> Result<Vec<u8>, ComposeError> {
    if source.len() > 4 * 1024 * 1024 {
        return Err(ComposeError::Limit);
    }
    let view =
        crate::extract::matrix_structural_code_view_checked(source, crate::extract::Language::Node)
            .map_err(|_| ComposeError::Limit)?;
    let channel = crate::matrix_clause_scan::ValidatedCodeChannel::new(source, &view)
        .ok_or(ComposeError::Invalid)?;
    let (specifiers, computed) =
        crate::matrix_ecmascript_clauses::ecmascript_module_targets_with_channel(
            crate::extract::Language::Node,
            &channel,
            MAX_IMPORT_FACTS,
        );
    let crate::matrix_ecmascript_clauses::ModuleSpecifierList::Complete(specifiers) = specifiers
    else {
        return Err(ComposeError::Limit);
    };
    let mut output = b"EIS1".to_vec();
    word(&mut output, u32::from(computed));
    word(&mut output, specifiers.len() as u32);
    for specifier in specifiers {
        if output.len().saturating_add(4 + specifier.len()) > MAX_COMPACT_INPUT_BYTES {
            return Err(ComposeError::Limit);
        }
        word(&mut output, specifier.len() as u32);
        append(&mut output, specifier.as_bytes())?;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn context<'a>(specifiers: &'a [&'a str]) -> ImportProjectionContext<'a> {
        ImportProjectionContext {
            locator: "src/main.ts",
            scope_json: r#"{"repository":"test"}"#,
            provider_id: "workspai.graph.provider.ecmascript-imports",
            provider_version: "0.1.0-candidate",
            digest_algorithm: "sha256",
            digest_value: "abcd",
            input_digest_json: r#"{"algorithm":"sha256","value":"abcd"}"#,
            input_index: 2,
            remaining: 500_000,
            specifiers,
        }
    }
    fn u32_at(bytes: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    }
    #[test]
    fn standalone_scan_rejects_nesting_instead_of_panicking() {
        let source = format!("{}call(){}", "`x${".repeat(4100), "}`".repeat(4100));
        assert_eq!(scan(&source), Err(ComposeError::Limit));
        assert!(scan("import 'valid';").is_ok());
    }

    #[test]
    fn standalone_scan_preserves_4100_literals_and_computed_evidence() {
        let mut source = String::from("// require(hidden)\nconst decoy = \"import('fake')\";\n");
        for index in 0..4100 {
            source.push_str(&format!("import 'pkg{index}';\n"));
        }
        source.push_str("require(target);\n");
        let output = scan(&source).unwrap();
        assert_eq!(&output[..4], b"EIS1");
        assert_eq!(u32_at(&output, 4), 1);
        assert_eq!(u32_at(&output, 8), 4100);
        assert_eq!(
            u32_at(
                &scan("// import(fake)\nconst s = \"require(fake)\";").unwrap(),
                4
            ),
            0
        );
    }

    #[test]
    fn imports_bind_and_project_with_original_indices_and_quality_counts() {
        let inventory = HashSet::from(["src/dep.ts".to_string()]);
        let specs = [
            "./dep.js",
            "./missing",
            "/unsafe",
            "@scope/package",
            "node:fs",
        ];
        let output = project(&context(&specs), &inventory).unwrap();
        assert_eq!(
            (u32_at(&output, 4), u32_at(&output, 8), u32_at(&output, 16)),
            (1, 1, 3)
        );
        assert!(output
            .windows(b"fact:ecmascript-import:00000002:00000003:abcd".len())
            .any(|s| s == b"fact:ecmascript-import:00000002:00000003:abcd"));
        let mut limited = context(&specs);
        limited.remaining = 1;
        assert_eq!(u32_at(&project(&limited, &inventory).unwrap(), 12), 1);
        assert!(project(&context(&["pkg", "pkg"]), &inventory).is_err());
    }
    #[test]
    fn later_identity_rejection_preserves_earlier_facts() {
        let rejected = "z".repeat(4097);
        let output = project(&context(&["aaa", &rejected]), &HashSet::new()).unwrap();
        assert_eq!(u32_at(&output, 12), 2);
        assert_eq!(u32_at(&output, 16), 1);
        assert_eq!(u32_at(&output, 20), 1);
    }

    #[test]
    fn imports_chunk_without_losing_more_than_4096_specifiers() {
        let specs: Vec<_> = (0..4100).map(|i| format!("pkg{i}")).collect();
        let borrowed: Vec<_> = specs.iter().map(String::as_str).collect();
        let output = project(&context(&borrowed), &HashSet::new()).unwrap();
        assert_eq!(u32_at(&output, 16), 4100);
        assert_eq!(u32_at(&output, 20), 33);
    }
}
