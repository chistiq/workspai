//! Declared Bazel/CMake profile. Host owns I/O/ICU permutation; Rust owns
//! lexical parsing, dependency normalization, identity and compact projection.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::ecmascript_import_projection::ImportProjectionContext;
use crate::observed_edge_compact::{
    encode_declared_mixed_compact, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, uri_encode, IdentityResult};
use regex::Regex;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;
const MAX_SOURCE: usize = 4 * 1024 * 1024;
const MAX_CALLS: usize = 100_000;
const MAX_FACTS: usize = 500_000;
const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
#[derive(Debug)]
pub enum Error {
    Invalid,
    Limit,
    Unbalanced,
}
impl Error {
    pub fn abi_code(&self) -> i32 {
        match self {
            Self::Unbalanced => -181,
            Self::Invalid => ComposeError::Invalid.abi_code(),
            Self::Limit => ComposeError::Limit.abi_code(),
        }
    }
}
impl From<ComposeError> for Error {
    fn from(e: ComposeError) -> Self {
        match e {
            ComposeError::Limit => Self::Limit,
            _ => Self::Invalid,
        }
    }
}
#[derive(Debug, PartialEq, Eq)]
struct Target {
    name: String,
    deps: Vec<String>,
}
#[derive(Debug, PartialEq, Eq)]
struct Document {
    kind: u32,
    dynamic: bool,
    targets: Vec<Target>,
}
pub fn kind(locator: &str) -> u32 {
    let name = locator.rsplit('/').next().unwrap_or(locator);
    if [
        "BUILD",
        "BUILD.bazel",
        "WORKSPACE",
        "WORKSPACE.bazel",
        "MODULE.bazel",
    ]
    .contains(&name)
        || locator.ends_with(".bzl")
    {
        1
    } else if name == "CMakeLists.txt" || locator.to_lowercase().ends_with(".cmake") {
        2
    } else {
        0
    }
}
fn re(pattern: &str) -> Regex {
    Regex::new(
        &pattern
            .replace(r"\s", crate::matrix_ecmascript_clauses::JS_CALL_SPACE)
            .replace(r"\b", r"(?-u:\b)"),
    )
    .expect("build profile")
}
fn body_end(source: &str, start: usize, remaining_work: &mut usize) -> Result<usize, Error> {
    let b = source.as_bytes();
    let mut at = start + 1;
    let mut depth = 1;
    let mut quote: Option<(u8, usize)> = None;
    let mut escaped = false;
    let mut comment = false;
    while at < b.len() {
        *remaining_work = remaining_work.checked_sub(1).ok_or(Error::Limit)?;
        let c = b[at];
        if comment {
            if c == b'\n' || c == b'\r' {
                comment = false;
            }
            at += 1;
            continue;
        }
        if let Some((q, n)) = quote {
            if n == 3 {
                if b[at..].starts_with(&[q, q, q]) {
                    quote = None;
                    at += 3;
                } else {
                    at += 1;
                }
                continue;
            }
            if escaped {
                escaped = false;
            } else if c == b'\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            at += 1;
            continue;
        }
        if c == b'\'' || c == b'"' {
            let n = if b[at..].starts_with(&[c, c, c]) {
                3
            } else {
                1
            };
            quote = Some((c, n));
            at += n;
            continue;
        }
        if c == b'#' {
            comment = true;
        } else if c == b'(' {
            depth += 1;
        } else if c == b')' {
            depth -= 1;
            if depth == 0 {
                return Ok(at);
            }
        }
        at += 1;
    }
    Err(Error::Unbalanced)
}
fn label(locator: &str, name: &str) -> String {
    if name.starts_with(':') {
        format!(
            "//{}{}",
            locator.rsplit_once('/').map(|(p, _)| p).unwrap_or(""),
            name
        )
    } else {
        name.to_owned()
    }
}
fn utf16_sort(values: &mut [String]) {
    values.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}
fn parse(locator: &str, source: &str) -> Result<Document, Error> {
    if source.len() > MAX_SOURCE {
        return Err(Error::Limit);
    }
    let k = kind(locator);
    if k == 0 {
        return Err(Error::Invalid);
    }
    static CALL: OnceLock<Regex> = OnceLock::new();
    static NAME: OnceLock<Regex> = OnceLock::new();
    static DEPS: OnceLock<Regex> = OnceLock::new();
    static HAS_DEPS: OnceLock<Regex> = OnceLock::new();
    static QUOTED: OnceLock<Regex> = OnceLock::new();
    static COMMENT: OnceLock<Regex> = OnceLock::new();
    static ARG: OnceLock<Regex> = OnceLock::new();
    let call =
        CALL.get_or_init(|| re(r"(?m)(?:^|[\r\u{2028}\u{2029}])\s*([A-Za-z_][A-Za-z0-9_]*)\s*\("));
    let mut result = Document {
        kind: k,
        dynamic: false,
        targets: vec![],
    };
    let mut cmake: BTreeMap<String, HashSet<String>> = BTreeMap::new();
    let mut remaining_work = 64 * 1024 * 1024;
    let mut dependency_count = 0usize;
    for (count, m) in call.captures_iter(source).enumerate() {
        if count >= MAX_CALLS {
            return Err(Error::Limit);
        }
        let full = m.get(0).unwrap();
        let start = full.end() - 1;
        let end = body_end(source, start, &mut remaining_work)?;
        let body = &source[start + 1..end];
        if k == 1 {
            let Some(name) = NAME
                .get_or_init(|| re(r#"\bname\s*=\s*["']([^"']+)["']"#))
                .captures(body)
                .and_then(|c| c.get(1))
            else {
                continue;
            };
            let deps = DEPS
                .get_or_init(|| re(r"\bdeps\s*=\s*\[([\s\S]*?)\]"))
                .captures(body)
                .and_then(|c| c.get(1));
            if deps.is_none() && HAS_DEPS.get_or_init(|| re(r"\bdeps\s*=")).is_match(body) {
                result.dynamic = true;
            }
            let mut names = vec![];
            let mut seen = HashSet::new();
            if let Some(deps) = deps {
                for item in QUOTED
                    .get_or_init(|| re(r#"["']([^"'\r\n]+)["']"#))
                    .captures_iter(deps.as_str())
                {
                    let value = label(locator, &item[1]);
                    if seen.insert(value.clone()) {
                        dependency_count += 1;
                        if dependency_count > MAX_FACTS {
                            return Err(Error::Limit);
                        }
                        names.push(value);
                    }
                }
            }
            utf16_sort(&mut names);
            result.targets.push(Target {
                name: label(locator, &format!(":{}", name.as_str())),
                deps: names,
            });
        } else {
            let clean = COMMENT
                .get_or_init(|| re(r"#[^\r\n]*"))
                .replace_all(body, "");
            let args: Vec<String> = ARG
                .get_or_init(|| re(r#""(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+"#))
                .find_iter(&clean)
                .map(|m| {
                    let s = m.as_str();
                    let s = if s.starts_with(['\'', '"']) {
                        &s[1..]
                    } else {
                        s
                    };
                    let s = if s.ends_with(['\'', '"']) {
                        &s[..s.len() - 1]
                    } else {
                        s
                    };
                    s.to_owned()
                })
                .collect();
            let cmd = m[1].to_lowercase();
            let Some(first) = args.first() else {
                continue;
            };
            if cmd == "add_library" || cmd == "add_executable" {
                if first.contains("${") {
                    result.dynamic = true;
                } else {
                    cmake.entry(format!("cmake:{first}")).or_default();
                }
            }
            if cmd == "target_link_libraries" {
                let deps = cmake.entry(format!("cmake:{first}")).or_default();
                for d in args.iter().skip(1) {
                    if [
                        "PRIVATE",
                        "PUBLIC",
                        "INTERFACE",
                        "debug",
                        "optimized",
                        "general",
                    ]
                    .contains(&d.as_str())
                    {
                        continue;
                    }
                    if d.contains("${") || d.contains("$<") {
                        result.dynamic = true;
                    } else {
                        if deps.insert(format!("cmake:{d}")) {
                            dependency_count += 1;
                            if dependency_count > MAX_FACTS {
                                return Err(Error::Limit);
                            }
                        }
                    }
                }
            }
        }
    }
    if k == 2 {
        result.targets = cmake
            .into_iter()
            .map(|(name, deps)| {
                let mut deps: Vec<_> = deps.into_iter().collect();
                utf16_sort(&mut deps);
                Target { name, deps }
            })
            .collect();
    }
    Ok(result)
}
fn word(out: &mut Vec<u8>, n: usize) -> Result<(), Error> {
    if out.len().checked_add(4).ok_or(Error::Limit)? > MAX_COMPACT_INPUT_BYTES {
        return Err(Error::Limit);
    }
    out.extend_from_slice(&u32::try_from(n).map_err(|_| Error::Limit)?.to_le_bytes());
    Ok(())
}
fn string(out: &mut Vec<u8>, s: &str) -> Result<(), Error> {
    if out.len().checked_add(4 + s.len()).ok_or(Error::Limit)? > MAX_COMPACT_INPUT_BYTES {
        return Err(Error::Limit);
    }
    word(out, s.len())?;
    out.extend_from_slice(s.as_bytes());
    Ok(())
}
pub fn scan(locator: &str, source: &str) -> Result<Vec<u8>, Error> {
    let doc = parse(locator, source)?;
    let mut out = b"BTD1".to_vec();
    word(&mut out, doc.kind as usize)?;
    word(&mut out, usize::from(doc.dynamic))?;
    word(&mut out, doc.targets.len())?;
    for t in doc.targets {
        string(&mut out, &t.name)?;
        word(&mut out, t.deps.len())?;
        for d in t.deps {
            string(&mut out, &d)?;
        }
    }
    Ok(out)
}
struct Read<'a> {
    bytes: &'a [u8],
    at: usize,
}
impl<'a> Read<'a> {
    fn u32(&mut self) -> Result<usize, Error> {
        let end = self.at.checked_add(4).ok_or(Error::Limit)?;
        let b = self.bytes.get(self.at..end).ok_or(Error::Invalid)?;
        self.at = end;
        Ok(u32::from_le_bytes(b.try_into().unwrap()) as usize)
    }
    fn string(&mut self) -> Result<&'a str, Error> {
        let n = self.u32()?;
        let end = self.at.checked_add(n).ok_or(Error::Limit)?;
        let b = self.bytes.get(self.at..end).ok_or(Error::Invalid)?;
        self.at = end;
        std::str::from_utf8(b).map_err(|_| Error::Invalid)
    }
}
fn decode(bytes: &[u8]) -> Result<Document, Error> {
    if bytes.len() > MAX_COMPACT_INPUT_BYTES || bytes.get(..4) != Some(b"BTD1") {
        return Err(Error::Invalid);
    }
    let mut r = Read { bytes, at: 4 };
    let kind = r.u32()?;
    let dynamic = r.u32()?;
    let count = r.u32()?;
    if !(1..=2).contains(&kind)
        || dynamic > 1
        || count > MAX_CALLS
        || count > r.bytes.len().saturating_sub(r.at) / 8
    {
        return Err(Error::Invalid);
    }
    let mut targets = vec![];
    let mut total = 0usize;
    for _ in 0..count {
        let name = r.string()?.to_owned();
        let n = r.u32()?;
        total = total.checked_add(n).ok_or(Error::Limit)?;
        if total > MAX_FACTS || n > r.bytes.len().saturating_sub(r.at) / 4 {
            return Err(Error::Limit);
        }
        let mut deps = vec![];
        for _ in 0..n {
            deps.push(r.string()?.to_owned());
        }
        targets.push(Target { name, deps });
    }
    if r.at != bytes.len() {
        return Err(Error::Invalid);
    }
    Ok(Document {
        kind: kind as u32,
        dynamic: dynamic == 1,
        targets,
    })
}
fn identity(namespace: &str, kind: &str, locator: &str) -> Result<String, Error> {
    match resolve(namespace, kind, locator, false) {
        IdentityResult::Accepted { id, .. } => Ok(id),
        _ => Err(Error::Invalid),
    }
}
struct Row {
    fact: String,
    subject: String,
    kind: &'static str,
    object: String,
    family: &'static str,
    predicate: &'static str,
}
pub fn project(
    doc_bytes: &[u8],
    order: &[u32],
    c: &ImportProjectionContext<'_>,
) -> Result<Vec<u8>, Error> {
    crate::json_strict::validate_object_fragment(c.scope_json)?;
    crate::json_strict::validate_object_fragment(c.input_digest_json)?;
    if c.remaining as usize > MAX_FACTS {
        return Err(Error::Limit);
    }
    let doc = decode(doc_bytes)?;
    if doc.kind != kind(c.locator) || order.len() != doc.targets.len() {
        return Err(Error::Invalid);
    }
    let mut seen = HashSet::new();
    for &i in order {
        if i as usize >= order.len() || !seen.insert(i) {
            return Err(Error::Invalid);
        }
    }
    // Bazel source order is semantic; only CMake uses the host ICU permutation.
    if doc.kind == 1 && order.iter().enumerate().any(|(i, n)| i != *n as usize) {
        return Err(Error::Invalid);
    }
    let repository = identity("workspai", "repository", ".")?;
    let file = identity("workspai", "file", c.locator)?;
    let prefix = if doc.kind == 1 { "bazel" } else { "cmake" };
    let namespace = format!("{prefix}-target");
    let mut refs = HashMap::<String, String>::new();
    let mut rows = Vec::new();
    let mut retained = 0usize;
    let mut truncated = false;
    let mut append = |subject: &str,
                      subject_kind: &'static str,
                      object: &str,
                      family: &'static str,
                      predicate: &'static str|
     -> Result<bool, Error> {
        if rows.len() >= c.remaining as usize {
            return Ok(false);
        }
        let fact = format!(
            "fact:build-topology:{:08}:{:08}:{}",
            c.input_index,
            rows.len(),
            c.digest_value
        );
        retained = retained
            .checked_add(fact.len() + subject.len() + object.len() + std::mem::size_of::<Row>())
            .ok_or(Error::Limit)?;
        if retained > MAX_COMPACT_INPUT_BYTES {
            return Err(Error::Limit);
        }
        rows.push(Row {
            fact,
            subject: subject.to_owned(),
            kind: subject_kind,
            object: object.to_owned(),
            family,
            predicate,
        });
        Ok(true)
    };
    'targets: for &i in order {
        let t = &doc.targets[i as usize];
        let target = if let Some(id) = refs.get(&t.name) {
            id.clone()
        } else {
            let id = identity(
                &namespace,
                "module",
                &format!("targets/{}", uri_encode(&t.name).replace('.', "%2E")),
            )?;
            refs.insert(t.name.clone(), id.clone());
            id
        };
        if !append(
            &repository,
            "repository",
            &target,
            "build.target",
            "contains",
        )? || !append(&file, "file", &target, "build.configuration", "contains")?
        {
            truncated = true;
            break;
        }
        for d in &t.deps {
            let dependency = if let Some(id) = refs.get(d) {
                id.clone()
            } else {
                let id = identity(
                    &namespace,
                    "module",
                    &format!("targets/{}", uri_encode(d).replace('.', "%2E")),
                )?;
                refs.insert(d.clone(), id.clone());
                id
            };
            if !append(
                &target,
                "module",
                &dependency,
                "build.dependency",
                "depends-on",
            )? {
                truncated = true;
                break 'targets;
            }
        }
    }
    let mut out = b"EIP1".to_vec();
    word(&mut out, 0)?;
    word(&mut out, usize::from(doc.dynamic))?;
    word(&mut out, usize::from(truncated))?;
    word(&mut out, rows.len())?;
    word(&mut out, rows.len().div_ceil(128))?;
    let evidence = format!("evidence:build-topology:{:08}", c.input_index);
    for chunk in rows.chunks(128) {
        let subjects: Vec<_> = chunk
            .iter()
            .map(|r| CompactEntityRef {
                id: &r.subject,
                kind: r.kind,
                identity_scheme_json: SCHEME,
                scope_json: c.scope_json,
            })
            .collect();
        let compact_rows: Vec<_> = chunk
            .iter()
            .map(|r| ObservedEdgeCompactRow {
                semantics: Some((r.family, r.predicate)),
                fact_id: &r.fact,
                evidence_id: &evidence,
                locator: c.locator,
                digest_algorithm: c.digest_algorithm,
                digest_value: c.digest_value,
                input_digest_json: c.input_digest_json,
                object: CompactEntityRef {
                    id: &r.object,
                    kind: "module",
                    identity_scheme_json: SCHEME,
                    scope_json: c.scope_json,
                },
                extension: None,
                second_extension: None,
            })
            .collect();
        let bytes = encode_declared_mixed_compact(
            &ObservedEdgeCompactRequest {
                subject: subjects[0].clone(),
                scope_json: c.scope_json,
                provider_id: c.provider_id,
                provider_version: c.provider_version,
                fact_type: "build.target",
                predicate: "contains",
                derivation: "extracted",
                authority: "declared",
                confidence_json: "1",
                rows: &compact_rows,
            },
            &subjects,
            &format!("{prefix}-declaration"),
        )?;
        word(&mut out, chunk.len())?;
        for r in chunk {
            string(&mut out, &r.fact)?;
        }
        word(&mut out, bytes.len())?;
        if out.len().checked_add(bytes.len()).ok_or(Error::Limit)? > MAX_COMPACT_INPUT_BYTES {
            return Err(Error::Limit);
        }
        out.extend_from_slice(&bytes);
    }
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn declared_profiles() {
        let d=parse("services/a/BUILD", "# (\ncc_library(\n name='x',\n deps=[':b', '//core:y', ':b'],\n doc=\"\"\"((\"\"\"\n)\n").unwrap();
        assert_eq!(d.targets[0].name, "//services/a:x");
        assert_eq!(d.targets[0].deps, vec!["//core:y", "//services/a:b"]);
        assert!(!d.dynamic);
        assert!(
            parse("BUILD", "cc_binary(name='x',deps=select(DEPS))")
                .unwrap()
                .dynamic
        );
        assert!(matches!(
            parse("BUILD", "rule(name='x'"),
            Err(Error::Unbalanced)
        ));
    }
    #[test]
    fn cmake_forward_and_computed() {
        let d=parse("CMakeLists.txt","target_link_libraries(worker PUBLIC \"core lib\" debug trace ${DYN})\nadd_executable(worker main.cc)\nadd_library(${TARGET} x)\n").unwrap();
        assert_eq!(
            d.targets,
            vec![Target {
                name: "cmake:worker".into(),
                deps: vec!["cmake:core lib".into(), "cmake:trace".into()]
            }]
        );
        assert!(d.dynamic);
    }
    #[test]
    fn wire_fails_closed() {
        let b = scan("BUILD", "rule(name='x')").unwrap();
        assert_eq!(decode(&b).unwrap().targets.len(), 1);
        for n in 0..b.len() {
            assert!(decode(&b[..n]).is_err());
        }
        let mut bad = b.clone();
        bad.extend_from_slice(&[0]);
        assert!(decode(&bad).is_err());
        let mut bad = b;
        bad[12..16].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(decode(&bad).is_err());
    }
    #[test]
    fn line_boundaries_and_nested_work_budget() {
        assert_eq!(
            parse(
                "BUILD",
                "rule(name='a')\rrule(name='b')\u{2028}rule(name='c')"
            )
            .unwrap()
            .targets
            .len(),
            3
        );
        let source = "rule(\n".repeat(10000) + &")\n".repeat(10000);
        assert!(matches!(parse("BUILD", &source), Err(Error::Limit)));
    }
    #[test]
    fn source_budget_and_locator_profile() {
        assert_eq!(kind("pkg/BUILD"), 1);
        assert_eq!(kind("x.CMAKE"), 2);
        assert_eq!(kind("foo.build"), 0);
        assert!(matches!(
            scan("BUILD", &" ".repeat(MAX_SOURCE + 1)),
            Err(Error::Limit)
        ));
    }
}
