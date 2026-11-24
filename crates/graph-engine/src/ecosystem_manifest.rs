//! Bounded parsing and native projection of declared ecosystem manifests.
//!
//! The host may provide the established locale ordering permutation, but Rust
//! owns format parsing, identity resolution, fact IDs, and compact WGF output.

use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES, MAX_COMPACT_STRING_BYTES};
use crate::observed_edge_compact::{
    encode_declared_mixed_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use regex::Regex;
use serde_json::Value;
use std::collections::BTreeSet;

pub const MAX_ECOSYSTEM_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_DECLARATIONS: usize = 10_000;
const MAX_PARSED_DECLARATIONS: usize = 100_000;
const IDENTITY_SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
enum Ecosystem {
    Cargo = 1,
    Go = 2,
    Cmake = 3,
    Composer = 4,
    Maven = 5,
    Nuget = 6,
    Python = 7,
    Gradle = 8,
    Ruby = 9,
    Elixir = 10,
    Dart = 11,
    Swift = 12,
    Clojure = 13,
    Scala = 14,
}

impl Ecosystem {
    fn as_str(self) -> &'static str {
        match self {
            Self::Cargo => "cargo",
            Self::Go => "go",
            Self::Cmake => "cmake",
            Self::Composer => "composer",
            Self::Maven => "maven",
            Self::Nuget => "nuget",
            Self::Python => "python",
            Self::Gradle => "gradle",
            Self::Ruby => "ruby",
            Self::Elixir => "elixir",
            Self::Dart => "dart",
            Self::Swift => "swift",
            Self::Clojure => "clojure",
            Self::Scala => "scala",
        }
    }

    fn from_u32(value: u32) -> Result<Self, ComposeError> {
        match value {
            1 => Ok(Self::Cargo),
            2 => Ok(Self::Go),
            3 => Ok(Self::Cmake),
            4 => Ok(Self::Composer),
            5 => Ok(Self::Maven),
            6 => Ok(Self::Nuget),
            7 => Ok(Self::Python),
            8 => Ok(Self::Gradle),
            9 => Ok(Self::Ruby),
            10 => Ok(Self::Elixir),
            11 => Ok(Self::Dart),
            12 => Ok(Self::Swift),
            13 => Ok(Self::Clojure),
            14 => Ok(Self::Scala),
            _ => Err(ComposeError::Invalid),
        }
    }
}

fn basename(locator: &str) -> &str {
    locator.rsplit('/').next().unwrap_or(locator)
}
fn ecosystem(locator: &str) -> Option<Ecosystem> {
    let name = basename(locator);
    Some(match name {
        "Cargo.toml" => Ecosystem::Cargo,
        "go.mod" => Ecosystem::Go,
        "CMakeLists.txt" => Ecosystem::Cmake,
        "composer.json" => Ecosystem::Composer,
        "pom.xml" => Ecosystem::Maven,
        "requirements.txt" | "pyproject.toml" => Ecosystem::Python,
        "build.gradle" | "build.gradle.kts" => Ecosystem::Gradle,
        "Gemfile" => Ecosystem::Ruby,
        "mix.exs" => Ecosystem::Elixir,
        "pubspec.yaml" => Ecosystem::Dart,
        "Package.swift" => Ecosystem::Swift,
        "project.clj" | "deps.edn" => Ecosystem::Clojure,
        "build.sbt" => Ecosystem::Scala,
        _ if [".csproj", ".fsproj", ".vbproj"]
            .iter()
            .any(|suffix| name.ends_with(suffix)) =>
        {
            Ecosystem::Nuget
        }
        _ => return None,
    })
}

fn append_string(out: &mut Vec<u8>, value: &str) -> Result<(), ComposeError> {
    if value.len() > MAX_COMPACT_STRING_BYTES {
        return Err(ComposeError::Limit);
    }
    let next = out
        .len()
        .checked_add(4)
        .and_then(|n| n.checked_add(value.len()))
        .ok_or(ComposeError::Limit)?;
    if next > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    out.extend_from_slice(&(value.len() as u32).to_le_bytes());
    out.extend_from_slice(value.as_bytes());
    Ok(())
}

fn regex(pattern: &str) -> Result<Regex, ComposeError> {
    Regex::new(pattern).map_err(|_| ComposeError::Invalid)
}
fn cap<'a>(captures: &'a regex::Captures<'a>, index: usize) -> &'a str {
    captures.get(index).map(|m| m.as_str()).unwrap_or("")
}
fn push_unique(set: &mut BTreeSet<String>, value: &str) {
    if !value.is_empty() {
        set.insert(value.to_owned());
    }
}
fn normalize_cargo_dep(name: &str) -> &str {
    [
        ".workspace",
        ".version",
        ".path",
        ".git",
        ".optional",
        ".features",
        ".default-features",
        ".package",
    ]
    .iter()
    .find_map(|suffix| name.strip_suffix(suffix))
    .unwrap_or(name)
}
fn parse_toml_sections(source: &str) -> Vec<(String, String)> {
    let header = Regex::new(r"^\s*\[\[?([^\]]+)\]\]?\s*(?:#.*)?$").expect("constant regex");
    let mut sections = Vec::<(String, String)>::new();
    let mut current: Option<(String, String)> = None;
    for line in source.lines() {
        if let Some(c) = header.captures(line) {
            if let Some(entry) = current.take() {
                sections.push(entry);
            }
            current = Some((cap(&c, 1).trim().to_owned(), String::new()));
        } else if let Some((_, body)) = current.as_mut() {
            body.push_str(line);
            body.push('\n');
        }
    }
    if let Some(entry) = current {
        sections.push(entry);
    }
    sections
}

fn toml_array_values(body: &str, key: &str) -> Vec<String> {
    let escaped = regex::escape(key);
    let assignment =
        Regex::new(&format!(r"(?m)^\s*{escaped}\s*=\s*\[([^\]]*)\]")).expect("escaped regex");
    assignment
        .captures(body)
        .map(|c| {
            let values = Regex::new(r#"["']([^"']+)["']"#).expect("constant regex");
            values
                .captures_iter(cap(&c, 1))
                .map(|m| cap(&m, 1).to_owned())
                .collect()
        })
        .unwrap_or_default()
}
fn python_requirement_name(value: &str) -> String {
    regex(r"^[A-Za-z0-9][A-Za-z0-9_.-]*")
        .ok()
        .and_then(|r| r.find(value.trim()).map(|m| m.as_str().to_owned()))
        .unwrap_or_default()
}
fn add_line_matches(
    source: &str,
    pattern: &str,
    group: usize,
    set: &mut BTreeSet<String>,
) -> Result<(), ComposeError> {
    let re = regex(pattern)?;
    for captures in re.captures_iter(source) {
        push_unique(set, cap(&captures, group));
    }
    Ok(())
}

fn parse_source(locator: &str, source: &str) -> Result<(String, BTreeSet<String>), ComposeError> {
    let ecosystem = ecosystem(locator).ok_or(ComposeError::Invalid)?;
    let mut name = "anonymous".to_owned();
    let mut deps = BTreeSet::new();
    match ecosystem {
        Ecosystem::Cargo => {
            let sections = parse_toml_sections(source);
            if let Some((_, body)) = sections.iter().find(|(n, _)| n == "package") {
                let r = regex(r#"(?m)^\s*name\s*=\s*["']([^"']+)["']"#)?;
                if let Some(c) = r.captures(body) {
                    name = cap(&c, 1).trim().to_owned();
                }
            }
            let key = regex(r#"(?m)^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*="#)?;
            for (section, body) in sections {
                if regex(r"(?:^|\.)(?:dev-|build-)?dependencies$")?.is_match(&section) {
                    for c in key.captures_iter(&body) {
                        push_unique(
                            &mut deps,
                            normalize_cargo_dep(if !cap(&c, 1).is_empty() {
                                cap(&c, 1)
                            } else if !cap(&c, 2).is_empty() {
                                cap(&c, 2)
                            } else {
                                cap(&c, 3)
                            }),
                        );
                    }
                }
                if let Some(c) =
                    regex(r"(?:^|\.)(?:dev-|build-)?dependencies\.(.+)$")?.captures(&section)
                {
                    push_unique(&mut deps, normalize_cargo_dep(cap(&c, 1).trim()));
                }
            }
        }
        Ecosystem::Go => {
            if let Some(c) = regex(r"(?m)^\s*module\s+(\S+)")?.captures(source) {
                name = cap(&c, 1).to_owned();
            }
            add_line_matches(
                source,
                r"(?m)^[ \t]*require[ \t]+([A-Za-z0-9_./~-]+)[ \t]+v[0-9]+",
                1,
                &mut deps,
            )?;
            add_line_matches(
                source,
                r"(?m)^[ \t]*([A-Za-z0-9_./~-]+)[ \t]+v[0-9]+",
                1,
                &mut deps,
            )?;
        }
        Ecosystem::Cmake => add_line_matches(
            source,
            r"(?i)find_package\s*\(\s*([A-Za-z0-9_.+-]+)",
            1,
            &mut deps,
        )?,
        Ecosystem::Composer => {
            let value: Value = serde_json::from_str(source).map_err(|_| ComposeError::Invalid)?;
            let object = value.as_object().ok_or(ComposeError::Invalid)?;
            if let Some(n) = object
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                name = n.to_owned();
            }
            for key in ["require", "require-dev"] {
                if let Some(map) = object.get(key).and_then(Value::as_object) {
                    for k in map.keys() {
                        push_unique(&mut deps, k);
                    }
                }
            }
        }
        Ecosystem::Maven => {
            if let Some(c) = regex(r"<artifactId>([^<]+)</artifactId>")?.captures(source) {
                name = cap(&c, 1).trim().to_owned();
            }
            let block = regex(r"(?s)<dependency>(.*?)</dependency>")?;
            let group = regex(r"<groupId>([^<]+)</groupId>")?;
            let artifact = regex(r"<artifactId>([^<]+)</artifactId>")?;
            for c in block.captures_iter(source) {
                let b = cap(&c, 1);
                let g = group.captures(b).map(|x| cap(&x, 1).trim().to_owned());
                let a = artifact.captures(b).map(|x| cap(&x, 1).trim().to_owned());
                if let Some(a) = a {
                    push_unique(&mut deps, &g.map(|g| format!("{g}:{a}")).unwrap_or(a));
                }
            }
        }
        Ecosystem::Nuget => {
            name = [".csproj", ".fsproj", ".vbproj"]
                .iter()
                .find_map(|suffix| basename(locator).strip_suffix(suffix))
                .unwrap_or("anonymous")
                .to_owned();
            if let Some(c) = regex(r"<AssemblyName>([^<]+)</AssemblyName>")?.captures(source) {
                name = cap(&c, 1).trim().to_owned();
            }
            add_line_matches(
                source,
                r#"<PackageReference\s+Include=["']([^"']+)["']"#,
                1,
                &mut deps,
            )?;
        }
        Ecosystem::Python => {
            if basename(locator) == "requirements.txt" {
                for line in source.lines() {
                    let value = line
                        .trim()
                        .split(|c: char| {
                            c == '='
                                || c == '<'
                                || c == '>'
                                || c == '!'
                                || c == '['
                                || c == ';'
                                || c == ' '
                        })
                        .next()
                        .unwrap_or("");
                    push_unique(&mut deps, &python_requirement_name(value));
                }
            } else {
                let sections = parse_toml_sections(source);
                let project = sections
                    .iter()
                    .find(|(s, _)| s == "project")
                    .map(|(_, b)| b.as_str())
                    .unwrap_or("");
                if let Some(c) = regex(r#"(?m)^\s*name\s*=\s*["']([^"']+)["']"#)?.captures(project)
                {
                    name = cap(&c, 1).trim().to_owned();
                }
                for (section, body) in sections {
                    if section == "project" {
                        for d in toml_array_values(&body, "dependencies") {
                            push_unique(&mut deps, &python_requirement_name(&d));
                        }
                    } else if section == "project.optional-dependencies"
                        || section == "dependency-groups"
                    {
                        let key =
                            regex(r#"(?m)^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*\["#)?;
                        for c in key.captures_iter(&body) {
                            let k = if !cap(&c, 1).is_empty() {
                                cap(&c, 1)
                            } else if !cap(&c, 2).is_empty() {
                                cap(&c, 2)
                            } else {
                                cap(&c, 3)
                            };
                            for d in toml_array_values(&body, k) {
                                push_unique(&mut deps, &python_requirement_name(&d));
                            }
                        }
                    } else if section == "tool.poetry.dependencies"
                        || section.starts_with("tool.poetry.group.")
                            && section.ends_with(".dependencies")
                    {
                        let key =
                            regex(r#"(?m)^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*="#)?;
                        for c in key.captures_iter(&body) {
                            let k = if !cap(&c, 1).is_empty() {
                                cap(&c, 1)
                            } else if !cap(&c, 2).is_empty() {
                                cap(&c, 2)
                            } else {
                                cap(&c, 3)
                            };
                            if k != "python" {
                                push_unique(&mut deps, k);
                            }
                        }
                    }
                }
            }
        }
        Ecosystem::Gradle => {
            let r = regex(
                r#"(?:implementation|api|compileOnly|runtimeOnly|testImplementation)\s*\(?["']([^:"']+):([^:"']+)"#,
            )?;
            for c in r.captures_iter(source) {
                push_unique(&mut deps, &format!("{}:{}", cap(&c, 1), cap(&c, 2)));
            }
        }
        Ecosystem::Ruby => {
            add_line_matches(source, r#"(?m)^\s*gem\s+["']([^"']+)["']"#, 1, &mut deps)?
        }
        Ecosystem::Elixir => add_line_matches(source, r"\{:\s*([A-Za-z0-9_]+)\s*,", 1, &mut deps)?,
        Ecosystem::Dart => {
            add_line_matches(source, r"(?m)^\s{2}([A-Za-z0-9_]+):\s+", 1, &mut deps)?
        }
        Ecosystem::Swift => add_line_matches(
            source,
            r#"\.package\s*\(\s*url:\s*["']([^"']+)["']"#,
            1,
            &mut deps,
        )?,
        Ecosystem::Clojure => add_line_matches(
            source,
            r"\[?([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)\s+",
            1,
            &mut deps,
        )?,
        Ecosystem::Scala => {
            let r = regex(r#"["']([^"']+)["']\s*%%?\s*["']([^"']+)["']"#)?;
            for c in r.captures_iter(source) {
                push_unique(&mut deps, &format!("{}:{}", cap(&c, 1), cap(&c, 2)));
            }
        }
    }
    if deps.len() > MAX_PARSED_DECLARATIONS {
        return Err(ComposeError::Limit);
    }
    Ok((name, deps))
}

/// EMD1 parse plan: ecosystem id, package name, unique dependency names.
pub fn parse(locator: &str, source: &[u8]) -> Result<Vec<u8>, ComposeError> {
    if source.len() > MAX_ECOSYSTEM_MANIFEST_BYTES {
        return Err(ComposeError::Limit);
    }
    let ecosystem = ecosystem(locator).ok_or(ComposeError::Invalid)?;
    let source = std::str::from_utf8(source).map_err(|_| ComposeError::Invalid)?;
    let (name, mut deps) = parse_source(locator, source)?;
    let truncated = deps.len() > MAX_DECLARATIONS;
    while deps.len() > MAX_DECLARATIONS {
        deps.pop_last();
    }
    let mut out = b"EMD1".to_vec();
    out.extend_from_slice(&(ecosystem as u32).to_le_bytes());
    out.extend_from_slice(&u32::from(truncated).to_le_bytes());
    append_string(&mut out, &name)?;
    out.extend_from_slice(&(deps.len() as u32).to_le_bytes());
    for dep in deps {
        append_string(&mut out, &dep)?;
    }
    Ok(out)
}

fn word(bytes: &[u8], at: &mut usize) -> Result<u32, ComposeError> {
    let end = at.checked_add(4).ok_or(ComposeError::Limit)?;
    let raw: [u8; 4] = bytes
        .get(*at..end)
        .ok_or(ComposeError::Truncated)?
        .try_into()
        .map_err(|_| ComposeError::Truncated)?;
    *at = end;
    Ok(u32::from_le_bytes(raw))
}
fn string(bytes: &[u8], at: &mut usize) -> Result<String, ComposeError> {
    let len = word(bytes, at)? as usize;
    if len > MAX_COMPACT_STRING_BYTES {
        return Err(ComposeError::Limit);
    }
    let end = at.checked_add(len).ok_or(ComposeError::Limit)?;
    let value = std::str::from_utf8(bytes.get(*at..end).ok_or(ComposeError::Truncated)?)
        .map_err(|_| ComposeError::Invalid)?
        .to_owned();
    *at = end;
    Ok(value)
}
fn decode_plan(bytes: &[u8]) -> Result<(Ecosystem, String, BTreeSet<String>, bool), ComposeError> {
    if bytes.len() > MAX_COMPACT_INPUT_BYTES || bytes.get(..4) != Some(b"EMD1") {
        return Err(ComposeError::Invalid);
    }
    let mut at = 4;
    let eco = Ecosystem::from_u32(word(bytes, &mut at)?)?;
    let flags = word(bytes, &mut at)?;
    if flags > 1 {
        return Err(ComposeError::Invalid);
    }
    let name = string(bytes, &mut at)?;
    if name.is_empty() {
        return Err(ComposeError::Invalid);
    }
    let count = word(bytes, &mut at)? as usize;
    if count > MAX_DECLARATIONS || count > bytes.len().saturating_sub(at) / 4 {
        return Err(ComposeError::Limit);
    }
    let mut deps = BTreeSet::new();
    for _ in 0..count {
        let value = string(bytes, &mut at)?;
        if value.is_empty() || !deps.insert(value) {
            return Err(ComposeError::Invalid);
        }
    }
    if at != bytes.len() {
        return Err(ComposeError::Invalid);
    }
    Ok((eco, name, deps, flags != 0))
}

struct Entity {
    id: String,
    kind: String,
    scope: String,
}
impl Entity {
    fn r(&self) -> CompactEntityRef<'_> {
        CompactEntityRef {
            id: &self.id,
            kind: &self.kind,
            identity_scheme_json: IDENTITY_SCHEME,
            scope_json: &self.scope,
        }
    }
}
fn entity(namespace: &str, kind: &str, locator: &str, scope: &str) -> Result<Entity, ComposeError> {
    let IdentityResult::Accepted { id, .. } = resolve(namespace, kind, locator, false) else {
        return Err(ComposeError::Invalid);
    };
    Ok(Entity {
        id,
        kind: kind.to_owned(),
        scope: scope.to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn project(
    plan_bytes: &[u8],
    locator: &str,
    scope: &str,
    provider: &str,
    version: &str,
    algorithm: &str,
    digest: &str,
    digest_json: &str,
    input_index: u32,
    remaining: u32,
    dependency_order: &[&str],
) -> Result<Vec<u8>, ComposeError> {
    let (eco, name, expected, parse_truncated) = decode_plan(plan_bytes)?;
    crate::json_strict::validate_object_fragment(scope)?;
    crate::json_strict::validate_object_fragment(digest_json)?;
    if remaining == 0 || remaining > 200_000 {
        return Err(ComposeError::Limit);
    }
    let order = dependency_order
        .iter()
        .map(|s| s.to_string())
        .collect::<BTreeSet<_>>();
    if order != expected || order.len() != dependency_order.len() {
        return Err(ComposeError::Invalid);
    }
    let directory = locator.rfind('/').map(|i| &locator[..i]).unwrap_or(".");
    let package_locator = format!("{directory}#{name}");
    let eco_name = eco.as_str();
    let repository = entity("workspai", "repository", ".", scope)?;
    let package = entity(
        &format!("{eco_name}-project"),
        "package",
        &package_locator,
        scope,
    )?;
    let admitted = dependency_order
        .len()
        .min(MAX_DECLARATIONS)
        .min((remaining as usize).saturating_sub(1));
    let truncated = parse_truncated || admitted < dependency_order.len();
    let evidence = format!("evidence:ecosystem-manifest:{input_index:08}");
    struct Row {
        fact_id: String,
        fact_type: String,
        predicate: String,
        subject: Entity,
        object: Entity,
        extension: Option<String>,
    }
    let mut rows = Vec::with_capacity(admitted + 1);
    rows.push(Row {
        fact_id: format!("fact:ecosystem-manifest:contains:{input_index:08}:{digest}"),
        fact_type: "manifest.package".into(),
        predicate: "contains".into(),
        subject: Entity {
            id: repository.id.clone(),
            kind: repository.kind.clone(),
            scope: scope.into(),
        },
        object: Entity {
            id: package.id.clone(),
            kind: package.kind.clone(),
            scope: scope.into(),
        },
        extension: Some(name.clone()),
    });
    for (i, dep) in dependency_order.iter().take(admitted).enumerate() {
        rows.push(Row {
            fact_id: format!("fact:ecosystem-manifest:dependency:{input_index:08}:{i:08}:{digest}"),
            fact_type: "manifest.dependency".into(),
            predicate: "depends-on".into(),
            subject: Entity {
                id: package.id.clone(),
                kind: package.kind.clone(),
                scope: scope.into(),
            },
            object: entity(
                &format!("{eco_name}-package"),
                "package",
                &format!("dependency:{dep}"),
                scope,
            )?,
            extension: None,
        });
    }
    let compact_rows = rows
        .iter()
        .map(|r| ObservedEdgeCompactRow {
            semantics: Some((&r.fact_type, &r.predicate)),
            fact_id: &r.fact_id,
            evidence_id: &evidence,
            locator,
            digest_algorithm: algorithm,
            digest_value: digest,
            input_digest_json: digest_json,
            object: r.object.r(),
            extension: r.extension.as_deref().map(|v| ("packageName", v)),
            second_extension: r.extension.as_deref().map(|_| ("ecosystem", eco_name)),
        })
        .collect::<Vec<_>>();
    let subjects = rows.iter().map(|r| r.subject.r()).collect::<Vec<_>>();
    let compact = encode_declared_mixed_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: repository.r(),
            scope_json: scope,
            provider_id: provider,
            provider_version: version,
            fact_type: "manifest.package",
            predicate: "contains",
            derivation: "declared",
            authority: "declared",
            confidence_json: "1",
            rows: &compact_rows,
        },
        &subjects,
        "package-manifest",
        &["input-change", "deletion"],
    )?;
    let mut out = b"EMR1".to_vec();
    out.extend_from_slice(&u32::from(truncated).to_le_bytes());
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    for row in &rows {
        append_string(&mut out, &row.fact_id)?;
    }
    out.extend_from_slice(&(compact.len() as u32).to_le_bytes());
    if out
        .len()
        .checked_add(compact.len())
        .ok_or(ComposeError::Limit)?
        > MAX_COMPACT_INPUT_BYTES
    {
        return Err(ComposeError::Limit);
    }
    out.extend_from_slice(&compact);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_representative_manifest_families() {
        for (locator, source, expected) in [
            (
                "x/Cargo.toml",
                b"[package]\nname = \"demo\"\n[dependencies]\nserde = \"1\"".as_slice(),
                "serde",
            ),
            (
                "go.mod",
                b"module example/x\nrequire (\n github.com/a/b v1.2.3\n)\n".as_slice(),
                "github.com/a/b",
            ),
            (
                "composer.json",
                br#"{"name":"a/b","require":{"vendor/pkg":"^1"}}"#.as_slice(),
                "vendor/pkg",
            ),
            (
                "requirements.txt",
                b"requests>=2\nflask[async]\n".as_slice(),
                "flask",
            ),
            ("Gemfile", b"gem 'rails', '~> 7'\n".as_slice(), "rails"),
        ] {
            let plan = parse(locator, source).unwrap();
            let (_, _, deps, _) = decode_plan(&plan).unwrap();
            assert!(deps.contains(expected), "{locator}: {deps:?}");
        }
    }
    #[test]
    fn preserves_legacy_declared_names_for_every_supported_ecosystem() {
        let cases: [(&str, &[u8], &str); 14] = [
            ("Cargo.toml", b"[dependencies]\nserde = \"1\"", "serde"),
            ("go.mod", b"require github.com/a/b v1.2.3", "github.com/a/b"),
            ("CMakeLists.txt", b"find_package(gRPC REQUIRED)", "gRPC"),
            (
                "composer.json",
                br#"{"require":{"vendor/pkg":"^1"}}"#,
                "vendor/pkg",
            ),
            (
                "pom.xml",
                b"<dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>",
                "g:a",
            ),
            (
                "cart.v2.csproj",
                b"<PackageReference Include=\"Grpc.AspNetCore\" />",
                "Grpc.AspNetCore",
            ),
            ("requirements.txt", b"requests>=2", "requests"),
            (
                "build.gradle",
                b"implementation(\"org.slf4j:slf4j-api:2\")",
                "org.slf4j:slf4j-api",
            ),
            ("Gemfile", b"gem 'rails'", "rails"),
            ("mix.exs", b"{:plug, \"~> 1\"}", "plug"),
            ("pubspec.yaml", b"  http: ^1.0", "http"),
            (
                "Package.swift",
                b".package(url: \"https://example/a.git\", from: \"1\")",
                "https://example/a.git",
            ),
            (
                "deps.edn",
                b"{deps {org.clojure/clojure \"1.11\"}}",
                "org.clojure/clojure",
            ),
            (
                "build.sbt",
                b"\"org.typelevel\" %% \"cats-core\" % \"2\"",
                "org.typelevel:cats-core",
            ),
        ];
        for (locator, source, expected) in cases {
            let plan = parse(locator, source).unwrap_or_else(|e| panic!("{locator}: {e:?}"));
            let (_, _, dependencies, _) = decode_plan(&plan).unwrap();
            assert!(
                dependencies.contains(expected),
                "{locator}: {dependencies:?}"
            );
        }
    }
    #[test]
    fn bounded_manifest_overflow_is_reported_as_truncation_not_parse_failure() {
        let mut source = String::from("[dependencies]\n");
        for index in 0..=MAX_DECLARATIONS {
            source.push_str(&format!("dep{index:05} = \"1\"\n"));
        }
        let plan = parse("Cargo.toml", source.as_bytes()).unwrap();
        let (_, _, dependencies, truncated) = decode_plan(&plan).unwrap();
        assert!(truncated);
        assert_eq!(dependencies.len(), MAX_DECLARATIONS);
        let small_plan = parse("Cargo.toml", b"[dependencies]\na = \"1\"\nb = \"1\"").unwrap();
        let mut truncated_plan = small_plan;
        // The parse plan stores flags as the third little-endian word.
        truncated_plan[8..12].copy_from_slice(&1u32.to_le_bytes());
        let (_, _, small_dependencies, truncated) = decode_plan(&truncated_plan).unwrap();
        assert!(truncated);
        let digest = "00".repeat(32);
        let digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        let response = project(
            &truncated_plan,
            "Cargo.toml",
            r#"{"kind":"project"}"#,
            "p",
            "1",
            "sha256",
            &digest,
            &digest_json,
            0,
            10,
            &small_dependencies
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(u32::from_le_bytes(response[4..8].try_into().unwrap()), 1);
    }
    #[test]
    fn projection_emits_package_and_dependency_with_native_identity() {
        let p = parse(
            "go.mod",
            b"module example/x\nrequire (\n github.com/a/b v1.2.3\n)\n",
        )
        .unwrap();
        let d = "ab".repeat(32);
        let dj = format!(r#"{{"algorithm":"sha256","value":"{d}"}}"#);
        let result = project(
            &p,
            "go.mod",
            r#"{"kind":"project"}"#,
            "workspai.graph.provider.ecosystem-manifests",
            "0.1.0-candidate",
            "sha256",
            &d,
            &dj,
            0,
            10,
            &["github.com/a/b"],
        )
        .unwrap();
        assert_eq!(&result[..4], b"EMR1");
        let mut at = 4;
        assert_eq!(word(&result, &mut at).unwrap(), 0);
        let fact_count = word(&result, &mut at).unwrap();
        assert_eq!(fact_count, 2);
        for _ in 0..fact_count {
            assert!(!string(&result, &mut at).unwrap().is_empty());
        }
        let compact_len = word(&result, &mut at).unwrap() as usize;
        let compact = &result[at..at + compact_len];
        assert_eq!(crate::compose::compact_batch_fact_count(compact), Ok(2));
    }
    #[test]
    fn rejects_forged_dependency_order_and_malformed_source() {
        let plan = parse("go.mod", b"module x\nrequire (\n a/b v1.0.0\n)\n").unwrap();
        let d = "00".repeat(32);
        let dj = format!(r#"{{"algorithm":"sha256","value":"{d}"}}"#);
        assert_eq!(
            project(
                &plan,
                "go.mod",
                r#"{"x":1}"#,
                "p",
                "1",
                "sha256",
                &d,
                &dj,
                0,
                10,
                &["wrong"]
            ),
            Err(ComposeError::Invalid)
        );
        assert_eq!(parse("composer.json", b"[]"), Err(ComposeError::Invalid));
    }
}
