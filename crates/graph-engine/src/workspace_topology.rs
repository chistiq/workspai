//! Final reduction for workspace dependency topology.
//!
//! The host still acquires package/import/contract candidates because it owns
//! filesystem access. Rust owns filtering, precedence, evidence reduction,
//! deterministic ordering, centrality, operational profiles, statistics and
//! diagnostics so these derived graph computations have one implementation.

use serde_json::{json, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};

const MAX_NODES: usize = 10_000;
const MAX_CANDIDATES: usize = 500_000;
const MAX_EVIDENCE_PER_EDGE: usize = 5;
const MAX_STATIC_PROJECTS: usize = 10_000;
const MAX_STATIC_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_STATIC_MANIFEST_BYTES: usize = 16 * 1024 * 1024;
const SCHEMA_VERSION: &str = "workspace-dependency-graph.v1";
const ORDERING_POLICY_VERSION: &str = "workspai.workspace-topology-order.v1";

struct StaticProject {
    id: String,
    directory: String,
    package_json: Option<String>,
    pyproject: Option<String>,
    go_mod: Option<String>,
}

struct StaticProjectIndex {
    by_id: HashMap<String, usize>,
    directory_to_id: HashMap<String, String>,
    windows_directory_to_id: HashMap<String, String>,
}

#[derive(Clone)]
struct Edge {
    from: String,
    to: String,
    kind: String,
    source: String,
    confidence: String,
    evidence: Vec<Value>,
}

fn string_field<'a>(value: &'a Value, field: &str) -> Result<&'a str, ()> {
    value.get(field).and_then(Value::as_str).ok_or(())
}

fn source_rank(source: &str) -> Result<u8, ()> {
    match source {
        "inferred" => Ok(1),
        "contract" => Ok(2),
        "manual" => Ok(3),
        _ => Err(()),
    }
}

fn valid_kind(kind: &str) -> bool {
    matches!(
        kind,
        "code-import" | "package-dep" | "event-pub-sub" | "service-dependsOn" | "shared-resource"
    )
}

fn valid_confidence(confidence: &str) -> bool {
    matches!(confidence, "high" | "medium" | "low")
}

fn compare(left: &str, right: &str) -> Ordering {
    crate::collate::compare_locale_ascii(left, right)
        .unwrap_or_else(|_| left.encode_utf16().cmp(right.encode_utf16()))
}

fn is_absolute_graph_path(value: &str) -> bool {
    value.starts_with('/')
        || (value.as_bytes().get(1) == Some(&b':')
            && value
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphabetic))
}

fn normalize_graph_path(value: &str) -> Result<String, ()> {
    if !is_absolute_graph_path(value) || value.contains('\0') {
        return Err(());
    }
    let value = value.replace('\\', "/");
    let (root, rest) = if value.as_bytes().get(1) == Some(&b':') {
        (&value[..2], value[2..].trim_start_matches('/'))
    } else {
        ("/", value.trim_start_matches('/'))
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    let joined = parts.join("/");
    if root == "/" {
        Ok(if joined.is_empty() {
            "/".to_owned()
        } else {
            format!("/{joined}")
        })
    } else {
        Ok(if joined.is_empty() {
            format!("{root}/")
        } else {
            format!("{root}/{joined}")
        })
    }
}

fn graph_path_equal(left: &str, right: &str) -> bool {
    if left.as_bytes().get(1) == Some(&b':') || right.as_bytes().get(1) == Some(&b':') {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn graph_path_contains(parent: &str, child: &str) -> bool {
    if graph_path_equal(parent, child) {
        return false;
    }
    let windows = parent.as_bytes().get(1) == Some(&b':');
    let (parent_drive, parent_rest) = if windows {
        (&parent[..2], parent[2..].trim_matches('/'))
    } else {
        ("", parent.trim_matches('/'))
    };
    let (child_drive, child_rest) = if child.as_bytes().get(1) == Some(&b':') {
        (&child[..2], child[2..].trim_matches('/'))
    } else {
        ("", child.trim_matches('/'))
    };
    if windows != (child.as_bytes().get(1) == Some(&b':'))
        || (windows && !parent_drive.eq_ignore_ascii_case(child_drive))
    {
        return false;
    }
    let parent_parts: Vec<&str> = parent_rest
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    let child_parts: Vec<&str> = child_rest
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    parent_parts.len() < child_parts.len()
        && parent_parts.iter().zip(&child_parts).all(|(left, right)| {
            if windows {
                left.eq_ignore_ascii_case(right)
            } else {
                left == right
            }
        })
}

fn graph_path_parts(value: &str) -> Vec<&str> {
    let rest = if value.as_bytes().get(1) == Some(&b':') {
        &value[2..]
    } else {
        value
    };
    rest.split('/').filter(|part| !part.is_empty()).collect()
}

fn resolve_graph_path(base: &str, value: &str) -> Result<String, ()> {
    if is_absolute_graph_path(value) {
        normalize_graph_path(value)
    } else {
        normalize_graph_path(&format!("{}/{value}", base.trim_end_matches('/')))
    }
}

fn relative_graph_path(from: &str, target: &str) -> Result<String, ()> {
    let from = normalize_graph_path(from)?;
    let target = normalize_graph_path(target)?;
    let windows = from.as_bytes().get(1) == Some(&b':');
    let from_drive = if windows { &from[..2] } else { "/" };
    let target_drive = if target.as_bytes().get(1) == Some(&b':') {
        &target[..2]
    } else {
        "/"
    };
    if windows != (target.as_bytes().get(1) == Some(&b':'))
        || (windows && !from_drive.eq_ignore_ascii_case(target_drive))
    {
        return Err(());
    }
    let from_parts = graph_path_parts(&from);
    let target_parts = graph_path_parts(&target);
    let common = from_parts
        .iter()
        .zip(&target_parts)
        .take_while(|(left, right)| {
            if windows {
                left.eq_ignore_ascii_case(right)
            } else {
                left == right
            }
        })
        .count();
    let mut parts = vec![".."; from_parts.len().saturating_sub(common)];
    parts.extend(target_parts[common..].iter().copied());
    Ok(if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    })
}

fn static_evidence(file: &str, detail: impl Into<String>) -> Value {
    json!({"file":file,"detail":detail.into()})
}

fn json_string_upper_bound(value: &str) -> usize {
    value.chars().fold(2usize, |size, character| {
        size.saturating_add(match character {
            '"' | '\\' => 2,
            '\0'..='\u{1f}' => 6,
            _ => character.len_utf8(),
        })
    })
}

fn json_upper_bound(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(value) => {
            if *value {
                4
            } else {
                5
            }
        }
        Value::Number(value) => value.to_string().len(),
        Value::String(value) => json_string_upper_bound(value),
        Value::Array(values) => values
            .iter()
            .fold(2usize, |size, value| {
                size.saturating_add(json_upper_bound(value))
            })
            .saturating_add(values.len().saturating_sub(1)),
        Value::Object(values) => values
            .iter()
            .fold(2usize, |size, (key, value)| {
                size.saturating_add(json_string_upper_bound(key))
                    .saturating_add(1)
                    .saturating_add(json_upper_bound(value))
            })
            .saturating_add(values.len().saturating_sub(1)),
    }
}

fn canonical_digest(value: &Value) -> Result<String, ()> {
    let bytes = serde_json::to_vec(value).map_err(|_| ())?;
    Ok(crate::sha256::hex32(&crate::sha256::sha256(&bytes)))
}

fn knowledge_entity_id(kind: &str, key: &str) -> String {
    let digest = crate::sha256::hex32(&crate::sha256::sha256(format!("{kind}\0{key}").as_bytes()));
    format!("wkg:{kind}:{}", &digest[..20])
}

fn push_projection_value(
    output: &mut Vec<Value>,
    output_bytes: &mut usize,
    output_budget: usize,
    value: Value,
) -> Result<(), ()> {
    let next = output_bytes
        .checked_add(json_upper_bound(&value))
        .and_then(|bytes| bytes.checked_add(1))
        .ok_or(())?;
    if output.len() >= MAX_CANDIDATES || next > output_budget {
        return Err(());
    }
    *output_bytes = next;
    output.push(value);
    Ok(())
}

fn push_static_candidate(
    output: &mut Vec<Value>,
    output_bytes: &mut usize,
    output_budget: usize,
    candidate: Value,
) -> Result<(), ()> {
    let next = output_bytes
        .checked_add(json_upper_bound(&candidate))
        .and_then(|bytes| bytes.checked_add(1))
        .ok_or(())?;
    if output.len() >= MAX_CANDIDATES || next > output_budget {
        return Err(());
    }
    *output_bytes = next;
    output.push(candidate);
    Ok(())
}

fn push_static_edge(
    output: &mut Vec<Value>,
    output_bytes: &mut usize,
    output_budget: usize,
    from: &str,
    to: &str,
    kind: &str,
    source: &str,
    confidence: &str,
    file: &str,
    detail: impl Into<String>,
) -> Result<(), ()> {
    push_static_candidate(
        output,
        output_bytes,
        output_budget,
        json!({
            "from":from,"to":to,"kind":kind,"source":source,"confidence":confidence,
            "evidence":[static_evidence(file, detail)]
        }),
    )
}

fn package_manifest_fields(text: Option<&str>) -> (Option<String>, Vec<String>) {
    let Some(package) = text
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object)
    else {
        return (None, Vec::new());
    };
    let name = package
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    let mut dependencies = Vec::new();
    for group in [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ] {
        if let Some(values) = package.get(group).and_then(Value::as_object) {
            dependencies.extend(values.keys().cloned());
        }
    }
    (name, dependencies)
}

fn owner_for_static_path(index: &StaticProjectIndex, absolute_path: &str) -> Option<String> {
    if let Some(id) = index.directory_to_id.get(absolute_path) {
        return Some(id.clone());
    }
    let windows = absolute_path.as_bytes().get(1) == Some(&b':');
    let mut end = absolute_path.len();
    loop {
        let Some(separator) = absolute_path[..end].rfind('/') else {
            return None;
        };
        // Keep `/` and `C:/` as possible project roots while walking toward the
        // filesystem root. The normalized input is ASCII around separators,
        // so byte slicing at the slash is always on a UTF-8 boundary.
        end = if separator == 0 {
            1
        } else if windows && separator == 2 {
            3
        } else {
            separator
        };
        let ancestor = &absolute_path[..end];
        if let Some(id) = index.directory_to_id.get(ancestor) {
            return Some(id.clone());
        }
        if windows {
            if let Some(id) = index
                .windows_directory_to_id
                .get(&ancestor.to_ascii_lowercase())
            {
                return Some(id.clone());
            }
        }
        if end <= 1 || (windows && end <= 3) {
            break;
        }
    }
    None
}

fn project_boundaries_overlap_static(
    projects: &[StaticProject],
    index: &StaticProjectIndex,
    first: &str,
    second: &str,
) -> bool {
    let (Some(first), Some(second)) = (index.by_id.get(first), index.by_id.get(second)) else {
        return false;
    };
    let first = &projects[*first].directory;
    let second = &projects[*second].directory;
    graph_path_contains(first, second) || graph_path_contains(second, first)
}

fn parse_static_projects(request: &Value) -> Result<(Vec<StaticProject>, Vec<Value>), ()> {
    let rows = request
        .get("projects")
        .and_then(Value::as_array)
        .ok_or(())?;
    if rows.len() > MAX_STATIC_PROJECTS || rows.len() > MAX_NODES {
        return Err(());
    }
    let mut projects = Vec::with_capacity(rows.len());
    let mut nodes = Vec::with_capacity(rows.len());
    let mut ids = HashSet::with_capacity(rows.len());
    let mut manifest_bytes = 0usize;
    for row in rows {
        let id = string_field(row, "id")?;
        let path = string_field(row, "path")?;
        let directory = normalize_graph_path(string_field(row, "directory")?)?;
        if id.is_empty() || !ids.insert(id.to_owned()) {
            return Err(());
        }
        let mut node = serde_json::Map::new();
        node.insert("id".to_owned(), Value::String(id.to_owned()));
        node.insert("path".to_owned(), Value::String(path.to_owned()));
        for field in ["runtime", "framework", "kind"] {
            if let Some(value) = row
                .get(field)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                node.insert(field.to_owned(), Value::String(value.to_owned()));
            }
        }
        nodes.push(Value::Object(node));

        let package_json = row
            .get("packageJson")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let pyproject = row
            .get("pyproject")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let go_mod = row.get("goMod").and_then(Value::as_str).map(str::to_owned);
        manifest_bytes = manifest_bytes
            .checked_add(package_json.as_ref().map_or(0, String::len))
            .and_then(|bytes| bytes.checked_add(pyproject.as_ref().map_or(0, String::len)))
            .and_then(|bytes| bytes.checked_add(go_mod.as_ref().map_or(0, String::len)))
            .filter(|bytes| *bytes <= MAX_STATIC_MANIFEST_BYTES)
            .ok_or(())?;
        projects.push(StaticProject {
            id: id.to_owned(),
            directory,
            package_json,
            pyproject,
            go_mod,
        });
    }
    nodes.sort_by(|left, right| {
        compare(
            left.get("id").and_then(Value::as_str).unwrap_or_default(),
            right.get("id").and_then(Value::as_str).unwrap_or_default(),
        )
    });
    Ok((projects, nodes))
}

fn build_static_index(projects: &[StaticProject]) -> StaticProjectIndex {
    let mut by_id = HashMap::with_capacity(projects.len());
    let mut directory_to_id = HashMap::with_capacity(projects.len());
    for (index, project) in projects.iter().enumerate() {
        by_id.insert(project.id.clone(), index);
        directory_to_id
            .entry(project.directory.clone())
            .or_insert_with(|| project.id.clone());
    }
    let mut sorted_directories: Vec<(String, String)> = directory_to_id
        .iter()
        .map(|(directory, id)| (directory.clone(), id.clone()))
        .collect();
    sorted_directories.sort_by(|left, right| {
        right
            .0
            .len()
            .cmp(&left.0.len())
            .then_with(|| compare(&left.0, &right.0))
    });
    let mut windows_directory_to_id = HashMap::new();
    for (directory, id) in &sorted_directories {
        if directory.as_bytes().get(1) == Some(&b':') {
            windows_directory_to_id
                .entry(directory.to_ascii_lowercase())
                .or_insert_with(|| id.clone());
        }
    }
    StaticProjectIndex {
        by_id,
        directory_to_id,
        windows_directory_to_id,
    }
}

fn add_package_dependency_candidates(
    workspace_root: &str,
    projects: &[StaticProject],
    index: &StaticProjectIndex,
    output: &mut Vec<Value>,
    output_bytes: &mut usize,
    output_budget: usize,
) -> Result<(), ()> {
    let mut package_dependencies: Vec<Vec<String>> = Vec::with_capacity(projects.len());
    let mut npm_name_to_id: HashMap<String, String> = HashMap::new();
    for project in projects {
        let (name, dependencies) = package_manifest_fields(project.package_json.as_deref());
        if let Some(name) = name {
            npm_name_to_id
                .entry(name)
                .or_insert_with(|| project.id.clone());
        }
        package_dependencies.push(dependencies);
    }
    let pyproject_pattern = regex::Regex::new(r#"path\s*=\s*["']([^"']+)["']"#).map_err(|_| ())?;
    let go_replace_pattern =
        regex::Regex::new(r"replace\s+\S+\s+=>\s+(\.[^\s]+)").map_err(|_| ())?;

    for (project, dependencies) in projects.iter().zip(package_dependencies.iter()) {
        let manifest = normalize_graph_path(&format!(
            "{}/package.json",
            project.directory.trim_end_matches('/')
        ))?;
        let relative_manifest = relative_graph_path(workspace_root, &manifest)?;
        let mut seen = HashSet::new();
        for dependency_name in dependencies {
            let Some(target) = npm_name_to_id.get(dependency_name).map(String::as_str) else {
                continue;
            };
            if target == project.id || !seen.insert(target) {
                continue;
            }
            push_static_edge(
                output,
                output_bytes,
                output_budget,
                &project.id,
                target,
                "package-dep",
                "inferred",
                "high",
                &relative_manifest,
                format!("declares dependency {dependency_name}"),
            )?;
        }

        for (text, filename, pattern, go_mod) in [
            (
                project.pyproject.as_deref(),
                "pyproject.toml",
                &pyproject_pattern,
                false,
            ),
            (
                project.go_mod.as_deref(),
                "go.mod",
                &go_replace_pattern,
                true,
            ),
        ] {
            let Some(text) = text else { continue };
            let mut seen_targets = HashSet::new();
            let manifest_path = normalize_graph_path(&format!(
                "{}/{}",
                project.directory.trim_end_matches('/'),
                filename
            ))?;
            let evidence_path = relative_graph_path(workspace_root, &manifest_path)?;
            for captures in pattern.captures_iter(text) {
                let Some(raw_target) = captures.get(1).map(|capture| capture.as_str()) else {
                    continue;
                };
                let target_path = resolve_graph_path(&project.directory, raw_target)?;
                let Some(target_id) = owner_for_static_path(index, &target_path) else {
                    continue;
                };
                if target_id == project.id
                    || project_boundaries_overlap_static(projects, index, &project.id, &target_id)
                    || !seen_targets.insert(target_id.clone())
                {
                    continue;
                }
                let detail = if go_mod {
                    format!("go.mod replace {raw_target}")
                } else {
                    format!("path dependency {raw_target}")
                };
                push_static_edge(
                    output,
                    output_bytes,
                    output_budget,
                    &project.id,
                    &target_id,
                    "package-dep",
                    "inferred",
                    "high",
                    &evidence_path,
                    detail,
                )?;
            }
        }
    }
    Ok(())
}

fn contract_array<'a>(value: &'a Value, parent: &str, field: &str) -> &'a [Value] {
    value
        .get(parent)
        .and_then(Value::as_object)
        .and_then(|object| object.get(field))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn contract_slug_to_id(
    workspace_root: &str,
    index: &StaticProjectIndex,
    contract: &Value,
) -> Result<HashMap<String, String>, ()> {
    let mut slug_to_id = HashMap::new();
    let Some(projects) = contract.get("projects").and_then(Value::as_array) else {
        return Ok(slug_to_id);
    };
    for project in projects {
        let Some(slug) = project.get("slug").and_then(Value::as_str) else {
            continue;
        };
        for field in ["relativePath", "externalPath"] {
            let Some(path) = project
                .get(field)
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())
            else {
                continue;
            };
            let absolute = resolve_graph_path(workspace_root, path)?;
            if let Some(owner) = index
                .directory_to_id
                .get(&absolute)
                .cloned()
                .or_else(|| owner_for_static_path(index, &absolute))
            {
                slug_to_id.insert(slug.to_owned(), owner);
                break;
            }
        }
        if !slug_to_id.contains_key(slug) && index.by_id.contains_key(slug) {
            slug_to_id.insert(slug.to_owned(), slug.to_owned());
        }
    }
    Ok(slug_to_id)
}

fn normalize_token(value: &str) -> String {
    value
        .bytes()
        .filter(u8::is_ascii_alphanumeric)
        .map(|byte| byte.to_ascii_lowercase() as char)
        .collect()
}

fn add_contract_candidates(
    workspace_root: &str,
    contract_file: &str,
    contract: &Value,
    index: &StaticProjectIndex,
    output: &mut Vec<Value>,
    output_bytes: &mut usize,
    output_budget: usize,
) -> Result<(), ()> {
    let slug_to_id = contract_slug_to_id(workspace_root, index, contract)?;
    let mut publishes_by_event: HashMap<String, HashSet<String>> = HashMap::new();
    let mut consumes_by_event: HashMap<String, HashSet<String>> = HashMap::new();
    let contract_projects = contract
        .get("projects")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for project in contract_projects {
        let Some(slug) = project.get("slug").and_then(Value::as_str) else {
            continue;
        };
        let Some(from_id) = slug_to_id.get(slug) else {
            continue;
        };
        for dependency in contract_array(project, "contracts", "dependsOn") {
            let Some(dependency) = dependency.as_str() else {
                continue;
            };
            let Some(target_id) = slug_to_id.get(dependency) else {
                continue;
            };
            if target_id == from_id {
                continue;
            }
            push_static_edge(
                output,
                output_bytes,
                output_budget,
                from_id,
                target_id,
                "service-dependsOn",
                "contract",
                "high",
                contract_file,
                format!("dependsOn {dependency}"),
            )?;
        }
        for (field, map) in [
            ("publishes", &mut publishes_by_event),
            ("consumes", &mut consumes_by_event),
        ] {
            for event in contract_array(project, "contracts", field) {
                if let Some(event) = event.as_str() {
                    map.entry(event.to_owned())
                        .or_default()
                        .insert(from_id.clone());
                }
            }
        }
    }
    let mut events: Vec<String> = publishes_by_event.keys().cloned().collect();
    events.sort_by(|left, right| compare(left, right));
    for event in events {
        let Some(publishers) = publishes_by_event.get(&event) else {
            continue;
        };
        let Some(consumers) = consumes_by_event.get(&event) else {
            continue;
        };
        for consumer in consumers {
            for publisher in publishers {
                if consumer != publisher {
                    push_static_edge(
                        output,
                        output_bytes,
                        output_budget,
                        consumer,
                        publisher,
                        "event-pub-sub",
                        "contract",
                        "high",
                        contract_file,
                        format!("consumes event {event}"),
                    )?;
                }
            }
        }
    }

    let mut targets: Vec<(String, String)> = contract_projects
        .iter()
        .filter_map(|project| {
            let slug = project.get("slug")?.as_str()?;
            let id = slug_to_id.get(slug)?;
            let ports = project
                .get("ports")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            (normalize_token(slug).len() >= 3 && ports > 0).then(|| (slug.to_owned(), id.clone()))
        })
        .collect();
    targets.sort_by(|left, right| compare(&left.0, &right.0));
    for project in contract_projects {
        let Some(slug) = project.get("slug").and_then(Value::as_str) else {
            continue;
        };
        let Some(from_id) = slug_to_id.get(slug) else {
            continue;
        };
        let mut seen = HashSet::new();
        for env in contract_array(project, "contracts", "env") {
            let Some(env) = env.as_str() else { continue };
            let normalized_env = normalize_token(env);
            for (target_slug, target_id) in &targets {
                if target_id == from_id || seen.contains(target_id) {
                    continue;
                }
                if normalized_env.contains(&normalize_token(target_slug)) {
                    seen.insert(target_id.clone());
                    push_static_edge(
                        output,
                        output_bytes,
                        output_budget,
                        from_id,
                        target_id,
                        "shared-resource",
                        "inferred",
                        "low",
                        contract_file,
                        format!("env {env} references {target_slug}"),
                    )?;
                }
            }
        }
    }
    Ok(())
}

fn add_manual_override_candidates(
    override_file: &str,
    node_ids: &HashSet<String>,
    payload: &Value,
    output: &mut Vec<Value>,
    output_bytes: &mut usize,
    output_budget: usize,
) -> Result<(), ()> {
    let Some(rows) = payload.get("edges").and_then(Value::as_array) else {
        return Ok(());
    };
    for row in rows {
        let (Some(from), Some(to), Some(kind)) = (
            row.get("from").and_then(Value::as_str),
            row.get("to").and_then(Value::as_str),
            row.get("kind").and_then(Value::as_str),
        ) else {
            continue;
        };
        if from == to || !node_ids.contains(from) || !node_ids.contains(to) || !valid_kind(kind) {
            continue;
        }
        let mut evidence: Vec<Value> = row
            .get("evidence")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let file = item.get("file")?.as_str()?;
                let mut value = json!({"file":file});
                if let Some(detail) = item.get("detail").and_then(Value::as_str) {
                    value["detail"] = Value::String(detail.to_owned());
                }
                Some(value)
            })
            .collect();
        if evidence.is_empty() {
            evidence.push(static_evidence(override_file, "manual edge"));
        }
        push_static_candidate(
            output,
            output_bytes,
            output_budget,
            json!({"from":from,"to":to,"kind":kind,"source":"manual","confidence":"high","evidence":evidence}),
        )?;
    }
    Ok(())
}

pub(crate) fn static_candidates(request: &Value) -> Result<Vec<u8>, ()> {
    let workspace_root = normalize_graph_path(string_field(request, "workspaceRoot")?)?;
    let contract_file = string_field(request, "contractFile")?;
    let override_file = string_field(request, "overrideFile")?;
    let (projects, nodes) = parse_static_projects(request)?;
    let node_bytes = json_upper_bound(&Value::Array(nodes.clone()));
    let output_budget = MAX_STATIC_OUTPUT_BYTES
        .checked_sub(node_bytes.saturating_add(64))
        .ok_or(())?;
    let index = build_static_index(&projects);
    let node_ids: HashSet<String> = projects.iter().map(|project| project.id.clone()).collect();
    let mut candidates = Vec::new();
    let mut candidate_bytes = 0usize;
    add_package_dependency_candidates(
        &workspace_root,
        &projects,
        &index,
        &mut candidates,
        &mut candidate_bytes,
        output_budget,
    )?;
    if let Some(contract) = request.get("contract").filter(|value| value.is_object()) {
        add_contract_candidates(
            &workspace_root,
            contract_file,
            contract,
            &index,
            &mut candidates,
            &mut candidate_bytes,
            output_budget,
        )?;
    }
    let overrides_text = request.get("manualOverridesJson").and_then(Value::as_str);
    if overrides_text.is_some_and(|text| text.len() > MAX_STATIC_MANIFEST_BYTES) {
        return Err(());
    }
    let overrides = overrides_text
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object);
    if let Some(overrides) = overrides {
        add_manual_override_candidates(
            override_file,
            &node_ids,
            &overrides,
            &mut candidates,
            &mut candidate_bytes,
            output_budget,
        )?;
    }
    let bytes =
        serde_json::to_vec(&json!({"nodes":nodes,"candidates":candidates})).map_err(|_| ())?;
    if bytes.len() > MAX_STATIC_OUTPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn import_candidates(request: &Value) -> Result<Vec<u8>, ()> {
    let project_rows = request
        .get("projects")
        .and_then(Value::as_array)
        .ok_or(())?;
    let import_rows = request.get("imports").and_then(Value::as_array).ok_or(())?;
    if project_rows.len() > MAX_STATIC_PROJECTS
        || project_rows.len() > MAX_NODES
        || import_rows.len() > MAX_CANDIDATES
    {
        return Err(());
    }
    let mut projects = Vec::with_capacity(project_rows.len());
    let mut ids = HashSet::with_capacity(project_rows.len());
    for row in project_rows {
        let id = string_field(row, "id")?.to_owned();
        if id.is_empty() || !ids.insert(id.clone()) {
            return Err(());
        }
        projects.push(StaticProject {
            id,
            directory: normalize_graph_path(string_field(row, "directory")?)?,
            package_json: None,
            pyproject: None,
            go_mod: None,
        });
    }
    let index = build_static_index(&projects);
    let mut positions: HashMap<(String, String), usize> = HashMap::new();
    let mut edges: Vec<Value> = Vec::new();
    let mut estimate = 0usize;
    let budget = MAX_STATIC_OUTPUT_BYTES.saturating_sub(64);

    for row in import_rows {
        let from = string_field(row, "from")?;
        let target_path = normalize_graph_path(string_field(row, "targetPath")?)?;
        let evidence_file = string_field(row, "evidenceFile")?;
        let specifier = string_field(row, "specifier")?;
        if !index.by_id.contains_key(from) {
            return Err(());
        }
        let Some(to) = owner_for_static_path(&index, &target_path) else {
            continue;
        };
        if from == to || project_boundaries_overlap_static(&projects, &index, from, &to) {
            continue;
        }
        let key = (from.to_owned(), to.clone());
        if let Some(position) = positions.get(&key).copied() {
            let edge = edges.get_mut(position).ok_or(())?;
            let evidence = edge
                .get_mut("evidence")
                .and_then(Value::as_array_mut)
                .ok_or(())?;
            if evidence.len() < MAX_EVIDENCE_PER_EDGE {
                let row = static_evidence(evidence_file, format!("imports {specifier}"));
                let growth = json_upper_bound(&row).saturating_add(2);
                let next = estimate.checked_add(growth).ok_or(())?;
                if next > budget {
                    return Err(());
                }
                estimate = next;
                evidence.push(row);
            }
        } else {
            let row = json!({
                "from":from,"to":to,"kind":"code-import","source":"inferred",
                "confidence":"medium","evidence":[static_evidence(evidence_file, format!("imports {specifier}"))]
            });
            let next = estimate
                .checked_add(json_upper_bound(&row).saturating_add(1))
                .ok_or(())?;
            if next > budget || edges.len() >= MAX_CANDIDATES {
                return Err(());
            }
            positions.insert(key, edges.len());
            edges.push(row);
            estimate = next;
        }
    }

    let bytes = serde_json::to_vec(&json!({"candidates":edges})).map_err(|_| ())?;
    if bytes.len() > MAX_STATIC_OUTPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

fn evidence_key(value: &Value) -> Result<(String, String), ()> {
    let file = string_field(value, "file")?.to_owned();
    let detail = value
        .get("detail")
        .map(|value| value.as_str().map(str::to_owned).ok_or(()))
        .transpose()?
        .unwrap_or_default();
    Ok((file, detail))
}

fn dedupe_evidence(values: Vec<Value>) -> Result<Vec<Value>, ()> {
    let mut seen = HashSet::new();
    let mut keyed = Vec::with_capacity(values.len());
    for value in values {
        let key = evidence_key(&value)?;
        if seen.insert(key.clone()) {
            keyed.push((key, value));
        }
    }
    keyed.sort_by(|left, right| {
        compare(&left.0 .0, &right.0 .0).then_with(|| compare(&left.0 .1, &right.0 .1))
    });
    Ok(keyed
        .into_iter()
        .take(MAX_EVIDENCE_PER_EDGE)
        .map(|(_, value)| value)
        .collect())
}

fn parse_nodes(request: &Value) -> Result<(Vec<Value>, HashSet<String>), ()> {
    let rows = request.get("nodes").and_then(Value::as_array).ok_or(())?;
    if rows.len() > MAX_NODES {
        return Err(());
    }
    let mut nodes = Vec::with_capacity(rows.len());
    let mut ids = HashSet::with_capacity(rows.len());
    for row in rows {
        if !row.is_object() {
            return Err(());
        }
        let id = string_field(row, "id")?;
        string_field(row, "path")?;
        if id.is_empty() || !ids.insert(id.to_owned()) {
            return Err(());
        }
        for field in ["runtime", "framework", "kind"] {
            if row.get(field).is_some_and(|value| !value.is_string()) {
                return Err(());
            }
        }
        nodes.push(row.clone());
    }
    nodes.sort_by(|left, right| {
        compare(
            left.get("id").and_then(Value::as_str).unwrap_or_default(),
            right.get("id").and_then(Value::as_str).unwrap_or_default(),
        )
    });
    Ok((nodes, ids))
}

fn parse_edge(value: &Value, node_ids: &HashSet<String>) -> Result<Option<Edge>, ()> {
    let from = string_field(value, "from")?.to_owned();
    let to = string_field(value, "to")?.to_owned();
    let kind = string_field(value, "kind")?.to_owned();
    let source = string_field(value, "source")?.to_owned();
    let confidence = string_field(value, "confidence")?.to_owned();
    if !valid_kind(&kind) || !valid_confidence(&confidence) {
        return Err(());
    }
    source_rank(&source)?;
    let evidence_values = value.get("evidence").and_then(Value::as_array).ok_or(())?;
    let mut evidence = Vec::with_capacity(evidence_values.len());
    for item in evidence_values {
        if !item.is_object() {
            return Err(());
        }
        evidence_key(item)?;
        evidence.push(item.clone());
    }
    if !node_ids.contains(&from) || !node_ids.contains(&to) {
        return Ok(None);
    }
    Ok(Some(Edge {
        from,
        to,
        kind,
        source,
        confidence,
        evidence,
    }))
}

fn merge_edges(request: &Value, node_ids: &HashSet<String>) -> Result<Vec<Edge>, ()> {
    let candidates = request
        .get("candidates")
        .and_then(Value::as_array)
        .ok_or(())?;
    if candidates.len() > MAX_CANDIDATES {
        return Err(());
    }
    let mut positions: HashMap<(String, String, String), usize> =
        HashMap::with_capacity(candidates.len());
    let mut edges: Vec<Edge> = Vec::with_capacity(candidates.len().min(100_000));
    for candidate in candidates {
        let Some(edge) = parse_edge(candidate, node_ids)? else {
            continue;
        };
        let key = (edge.from.clone(), edge.to.clone(), edge.kind.clone());
        if let Some(index) = positions.get(&key).copied() {
            let current = edges.get_mut(index).ok_or(())?;
            match source_rank(&edge.source)?.cmp(&source_rank(&current.source)?) {
                Ordering::Greater => {
                    let mut merged_evidence = edge.evidence;
                    merged_evidence.append(&mut current.evidence);
                    *current = Edge {
                        evidence: merged_evidence,
                        ..edge
                    };
                }
                Ordering::Equal => current.evidence.extend(edge.evidence),
                Ordering::Less => {}
            }
        } else {
            positions.insert(key, edges.len());
            edges.push(edge);
        }
    }
    for edge in &mut edges {
        edge.evidence = dedupe_evidence(std::mem::take(&mut edge.evidence))?;
    }
    edges.sort_by(|left, right| {
        compare(&left.from, &right.from)
            .then_with(|| compare(&left.to, &right.to))
            .then_with(|| compare(&left.kind, &right.kind))
            .then_with(|| compare(&left.source, &right.source))
    });
    Ok(edges)
}

fn centrality(
    nodes: &[Value],
    edges: &[Edge],
) -> Result<(HashMap<String, Value>, Vec<String>), ()> {
    let mut ids: Vec<String> = nodes
        .iter()
        .map(|node| string_field(node, "id").map(str::to_owned))
        .collect::<Result<_, _>>()?;
    ids.sort_by(|left, right| compare(left, right));
    let node_set: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let mut forward: HashMap<String, Vec<String>> = HashMap::with_capacity(ids.len());
    let mut reverse: HashMap<String, Vec<String>> = HashMap::with_capacity(ids.len());
    let mut seen_pairs: HashSet<(&str, &str)> = HashSet::with_capacity(edges.len());
    for edge in edges {
        if !node_set.contains(edge.from.as_str()) || !node_set.contains(edge.to.as_str()) {
            return Err(());
        }
        if seen_pairs.insert((&edge.from, &edge.to)) {
            forward
                .entry(edge.from.clone())
                .or_default()
                .push(edge.to.clone());
            reverse
                .entry(edge.to.clone())
                .or_default()
                .push(edge.from.clone());
        }
    }
    for adjacent in forward.values_mut().chain(reverse.values_mut()) {
        adjacent.sort_by(|left, right| compare(left, right));
    }
    let request = json!({"nodes":ids,"forward":forward,"reverse":reverse});
    let bytes = crate::workspace_algorithms::centrality(&request)?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
    let rows = value.get("rows").and_then(Value::as_array).ok_or(())?;
    let mut by_id = HashMap::with_capacity(rows.len());
    for row in rows {
        by_id.insert(string_field(row, "id")?.to_owned(), row.clone());
    }
    let hotspots = value
        .get("hotspots")
        .and_then(Value::as_array)
        .ok_or(())?
        .iter()
        .map(|id| id.as_str().map(str::to_owned).ok_or(()))
        .collect::<Result<Vec<_>, _>>()?;
    Ok((by_id, hotspots))
}

fn cycle_exists(nodes: &[Value], edges: &[Edge]) -> Result<bool, ()> {
    let ids: Vec<&str> = nodes
        .iter()
        .map(|node| string_field(node, "id"))
        .collect::<Result<_, _>>()?;
    let mut indegree: HashMap<&str, usize> = ids.iter().map(|id| (*id, 0)).collect();
    let mut adjacency: HashMap<&str, Vec<&str>> = HashMap::with_capacity(ids.len());
    for edge in edges {
        let from = edge.from.as_str();
        let to = edge.to.as_str();
        *indegree.get_mut(to).ok_or(())? += 1;
        adjacency.entry(from).or_default().push(to);
    }
    let mut queue = VecDeque::new();
    for id in &ids {
        if indegree.get(id).copied().unwrap_or(0) == 0 {
            queue.push_back(*id);
        }
    }
    let mut visited = 0usize;
    while let Some(id) = queue.pop_front() {
        visited += 1;
        for next in adjacency.get(id).into_iter().flatten() {
            let count = indegree.get_mut(next).ok_or(())?;
            *count = count.checked_sub(1).ok_or(())?;
            if *count == 0 {
                queue.push_back(next);
            }
        }
    }
    Ok(visited != ids.len())
}

fn rounded(value: f64) -> Result<f64, ()> {
    if !value.is_finite() {
        return Err(());
    }
    Ok((value * 1000.0).round() / 1000.0)
}

fn operational_profiles(
    nodes: &[Value],
    edges: &[Edge],
    centrality_by_id: &HashMap<String, Value>,
) -> Result<Vec<Value>, ()> {
    let mut incident: HashMap<&str, (usize, usize, usize)> = HashMap::new();
    for edge in edges {
        let mut endpoints = HashSet::from([edge.from.as_str(), edge.to.as_str()]);
        for id in endpoints.drain() {
            let counts = incident.entry(id).or_default();
            counts.0 += 1;
            if edge.source == "contract" || edge.source == "manual" {
                counts.1 += 1;
            }
            if edge.confidence == "low" {
                counts.2 += 1;
            }
        }
    }

    let mut output = Vec::with_capacity(nodes.len());
    for node in nodes {
        let id = string_field(node, "id")?;
        let metrics = centrality_by_id.get(id).ok_or(())?;
        let fan_in = metrics.get("fanIn").and_then(Value::as_u64).ok_or(())? as usize;
        let fan_out = metrics.get("fanOut").and_then(Value::as_u64).ok_or(())? as usize;
        let reach = metrics.get("reach").and_then(Value::as_u64).ok_or(())? as usize;
        let betweenness = metrics
            .get("betweenness")
            .and_then(Value::as_f64)
            .ok_or(())?;
        let hotspot = metrics
            .get("isHotspot")
            .and_then(Value::as_bool)
            .ok_or(())?;
        let (incident_count, authoritative, low_confidence) =
            incident.get(id).copied().unwrap_or_default();
        let mut score = reach as f64 * 20.0
            + fan_in as f64 * 14.0
            + fan_out as f64 * 8.0
            + (betweenness * 4.0).min(20.0)
            + authoritative as f64 * 8.0;
        let mut reasons = Vec::with_capacity(6);
        if hotspot {
            score += 24.0;
            reasons.push("Critical-path hotspot in dependency graph".to_owned());
        }
        if reach > 0 {
            reasons.push(format!("Change reaches {reach} dependent project(s)"));
        }
        if fan_in > 0 {
            reasons.push(format!("{fan_in} direct dependent project(s)"));
        }
        if fan_out > 0 {
            reasons.push(format!("{fan_out} direct dependency project(s)"));
        }
        if authoritative > 0 {
            reasons.push(format!("{authoritative} contract/manual edge(s)"));
        }
        if low_confidence > 0 {
            reasons.push(format!(
                "{low_confidence} low-confidence inferred edge(s) need review"
            ));
        }
        if incident_count == 0 {
            reasons.push(if nodes.len() == 1 {
                "Single-project workspace; inter-project dependency edges are not applicable"
                    .to_owned()
            } else {
                "No dependency evidence connected to this project yet".to_owned()
            });
        }
        let score = score.round().clamp(0.0, 100.0) as u64;
        let (weight, priority) = if score >= 75 {
            ("critical", "strict")
        } else if score >= 50 {
            ("high", "strict")
        } else if score >= 20 {
            ("medium", "elevated")
        } else {
            ("low", "normal")
        };
        let mut enriched = node.as_object().cloned().ok_or(())?;
        enriched.insert(
            "operationalProfile".to_owned(),
            json!({
                "weight": weight,
                "score": score,
                "verificationPriority": priority,
                "reasons": reasons.into_iter().take(5).collect::<Vec<_>>(),
                "centrality": {
                    "fanIn": fan_in,
                    "fanOut": fan_out,
                    "reach": reach,
                    "betweenness": rounded(betweenness)?,
                    "isHotspot": hotspot
                }
            }),
        );
        output.push(Value::Object(enriched));
    }
    Ok(output)
}

fn diagnostics(nodes: &[Value], edges: &[Edge], stats: &Value) -> Result<Vec<Value>, ()> {
    let node_count = stats.get("nodeCount").and_then(Value::as_u64).ok_or(())? as usize;
    let edge_count = stats.get("edgeCount").and_then(Value::as_u64).ok_or(())? as usize;
    let orphan_count = stats.get("orphanCount").and_then(Value::as_u64).ok_or(())? as usize;
    let low_confidence = stats
        .get("lowConfidenceEdges")
        .and_then(Value::as_u64)
        .ok_or(())? as usize;
    let evidence_coverage = stats
        .get("evidenceCoverageRatio")
        .and_then(Value::as_f64)
        .ok_or(())?;
    let has_cycle = stats.get("hasCycle").and_then(Value::as_bool).ok_or(())?;
    let incident: HashSet<&str> = edges
        .iter()
        .flat_map(|edge| [edge.from.as_str(), edge.to.as_str()])
        .collect();
    let mut orphan_ids: Vec<String> = nodes
        .iter()
        .filter_map(|node| {
            let id = node.get("id")?.as_str()?;
            (!incident.contains(id)).then(|| id.to_owned())
        })
        .collect();
    orphan_ids.sort_by(|left, right| compare(left, right));
    let mut result = Vec::new();
    if node_count == 0 {
        result.push(json!({
            "code":"graph.empty", "severity":"info",
            "message":"Workspace model has no projects, so dependency reasoning is unavailable.",
            "recommendation":"Import, scaffold, or register projects before relying on graph-aware impact."
        }));
    }
    if node_count > 1 && edge_count == 0 {
        result.push(json!({
            "code":"graph.edges.missing", "severity":"warning",
            "message":"Projects were detected, but no inter-project dependency edges were found.",
            "recommendation":"Run graph explain, add workspace contract relationships, or define manual graph overrides for operational dependencies that code imports cannot reveal.",
            "nodeIds":orphan_ids
        }));
    } else if node_count > 1 && orphan_count > 0 {
        result.push(json!({
            "code":"graph.orphans.detected", "severity":"warning",
            "message":format!("{orphan_count} project(s) have no dependency evidence connected to the graph."),
            "recommendation":"Review isolated projects and add package, contract, or manual edges when they participate in release-critical flows.",
            "nodeIds":orphan_ids.into_iter().take(12).collect::<Vec<_>>()
        }));
    }
    if low_confidence > 0 {
        result.push(json!({
            "code":"graph.low_confidence_edges", "severity":"info",
            "message":format!("{low_confidence} inferred edge(s) are low confidence."),
            "recommendation":"Promote important low-confidence relationships to workspace contract or manual overrides."
        }));
    }
    if edge_count > 0 && evidence_coverage < 1.0 {
        result.push(json!({
            "code":"graph.evidence.partial", "severity":"warning",
            "message":"Some dependency edges do not include file-level evidence.",
            "recommendation":"Attach evidence to manual overrides so agents can audit why a relationship exists."
        }));
    }
    if has_cycle {
        result.push(json!({
            "code":"graph.cycle.detected", "severity":"error",
            "message":"The dependency graph contains at least one directed cycle.",
            "recommendation":"Break the cycle or document the relationship explicitly before using graph-aware release gates."
        }));
    }
    result.sort_by(|left, right| {
        let severity_rank = |value: &Value| match value.get("severity").and_then(Value::as_str) {
            Some("error") => 0,
            Some("warning") => 1,
            Some("info") => 2,
            _ => 3,
        };
        severity_rank(left)
            .cmp(&severity_rank(right))
            .then_with(|| {
                compare(
                    left.get("code").and_then(Value::as_str).unwrap_or_default(),
                    right
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                )
            })
    });
    Ok(result)
}

pub(crate) fn finalize(request: &Value) -> Result<Vec<u8>, ()> {
    let generated_at = string_field(request, "generatedAt")?;
    let (nodes, node_ids) = parse_nodes(request)?;
    let edges = merge_edges(request, &node_ids)?;
    let (centrality_by_id, hotspots) = centrality(&nodes, &edges)?;
    let enriched_nodes = operational_profiles(&nodes, &edges, &centrality_by_id)?;
    let node_count = nodes.len();
    let edge_count = edges.len();
    let connected: HashSet<&str> = edges
        .iter()
        .flat_map(|edge| [edge.from.as_str(), edge.to.as_str()])
        .collect();
    let connected_count = nodes
        .iter()
        .filter(|node| {
            node.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| connected.contains(id))
        })
        .count();
    let inferred = edges
        .iter()
        .filter(|edge| edge.source == "inferred")
        .count();
    let contract = edges
        .iter()
        .filter(|edge| edge.source == "contract")
        .count();
    let manual = edges.iter().filter(|edge| edge.source == "manual").count();
    let authoritative = contract + manual;
    let low_confidence = edges.iter().filter(|edge| edge.confidence == "low").count();
    let evidence_count = edges
        .iter()
        .filter(|edge| !edge.evidence.is_empty())
        .count();
    let stats = json!({
        "nodeCount":node_count,
        "edgeCount":edge_count,
        "inferredEdges":inferred,
        "contractEdges":contract,
        "manualEdges":manual,
        "authoritativeEdges":authoritative,
        "lowConfidenceEdges":low_confidence,
        "orphanCount":node_count.saturating_sub(connected_count),
        "connectedNodeCount":connected_count,
        "density":rounded(if node_count > 1 { edge_count as f64 / (node_count * (node_count - 1)) as f64 } else { 0.0 })?,
        "edgeCoverageRatio":rounded(if node_count > 0 { connected_count as f64 / node_count as f64 } else { 1.0 })?,
        "evidenceCoverageRatio":rounded(if edge_count > 0 { evidence_count as f64 / edge_count as f64 } else { 1.0 })?,
        "hotspotCount":hotspots.len(),
        "hasCycle":cycle_exists(&nodes, &edges)?
    });
    let mut graph_diagnostics = diagnostics(&nodes, &edges, &stats)?;
    if let Some(extra) = request.get("scanDiagnostics") {
        let extra = extra.as_array().ok_or(())?;
        if extra.len() > 100_000 {
            return Err(());
        }
        graph_diagnostics.extend(extra.iter().cloned());
    }
    let edge_values: Vec<Value> = edges
        .iter()
        .map(|edge| {
            json!({
                "from":edge.from,
                "to":edge.to,
                "kind":edge.kind,
                "source":edge.source,
                "confidence":edge.confidence,
                "evidence":edge.evidence
            })
        })
        .collect();
    let mut result = json!({
        "schemaVersion":SCHEMA_VERSION,
        "orderingPolicy":ORDERING_POLICY_VERSION,
        "generatedAt":generated_at,
        "nodes":enriched_nodes,
        "edges":edge_values,
        "stats":stats
    });
    result
        .as_object_mut()
        .ok_or(())?
        .insert("diagnostics".to_owned(), Value::Array(graph_diagnostics));
    let bytes = serde_json::to_vec(&result).map_err(|_| ())?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn knowledge_projection(request: &Value) -> Result<Vec<u8>, ()> {
    let projection = knowledge_projection_value(request)?;
    let bytes = serde_json::to_vec(&projection).map_err(|_| ())?;
    if bytes.len() > MAX_STATIC_OUTPUT_BYTES {
        return Err(());
    }
    Ok(bytes)
}

pub(crate) fn knowledge_projection_value(request: &Value) -> Result<Value, ()> {
    let generated_at = string_field(request, "generatedAt")?;
    let workspace = request
        .get("workspace")
        .filter(|value| value.is_object())
        .ok_or(())?;
    let workspace_name = string_field(workspace, "name")?;
    let projects = request
        .get("projects")
        .and_then(Value::as_array)
        .ok_or(())?;
    let topology = request
        .get("projectTopology")
        .filter(|value| value.is_object())
        .ok_or(())?;
    let edges = topology.get("edges").and_then(Value::as_array).ok_or(())?;
    if projects.len() > MAX_STATIC_PROJECTS
        || projects.len() > MAX_NODES
        || edges.len() > MAX_CANDIDATES
    {
        return Err(());
    }

    let workspace_id = knowledge_entity_id("workspace", &format!("workspace:{workspace_name}"));
    let model_proof_id = "proof:workspace-model";
    let workspace_fingerprint = canonical_digest(workspace)?;
    let mut workspace_attributes = serde_json::Map::new();
    if let Some(profile) = workspace.get("profile").and_then(Value::as_str) {
        workspace_attributes.insert("profile".to_owned(), Value::String(profile.to_owned()));
    }
    let workspace_entity = json!({
        "id":workspace_id,
        "kind":"workspace",
        "label":workspace_name,
        "identity":{
            "key":format!("workspace:{workspace_name}"),
            "scope":"workspace",
            "aliases":[],
            "fingerprint":workspace_fingerprint
        },
        "attributes":Value::Object(workspace_attributes),
        "proofIds":[model_proof_id]
    });

    let mut project_ids = HashSet::with_capacity(projects.len());
    let mut entity_id_by_project = HashMap::with_capacity(projects.len());
    let mut projected_entities = Vec::with_capacity(projects.len().saturating_add(1));
    let mut projected_relations = Vec::with_capacity(projects.len().saturating_add(edges.len()));
    let mut projected_proofs = Vec::new();
    let mut output_bytes = 0usize;
    let output_budget = MAX_STATIC_OUTPUT_BYTES.saturating_sub(256);
    push_projection_value(
        &mut projected_entities,
        &mut output_bytes,
        output_budget,
        workspace_entity,
    )?;

    for project in projects {
        let id = string_field(project, "id")?;
        let path = string_field(project, "path")?;
        if id.is_empty() || !project_ids.insert(id.to_owned()) {
            return Err(());
        }
        let entity_id = knowledge_entity_id("project", &format!("project:{id}"));
        let fingerprint = canonical_digest(&json!({"id":id,"path":path}))?;
        let label = project
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or(id);
        let mut attributes = serde_json::Map::new();
        attributes.insert("path".to_owned(), Value::String(path.to_owned()));
        if let Some(runtime) = project.get("runtime").and_then(Value::as_str) {
            attributes.insert("runtime".to_owned(), Value::String(runtime.to_owned()));
        }
        let entity = json!({
            "id":entity_id,
            "kind":"project",
            "label":label,
            "projectId":id,
            "identity":{
                "key":format!("project:{id}"),
                "scope":"project",
                "aliases":[],
                "fingerprint":fingerprint
            },
            "attributes":Value::Object(attributes),
            "proofIds":[model_proof_id]
        });
        push_projection_value(
            &mut projected_entities,
            &mut output_bytes,
            output_budget,
            entity,
        )?;
        entity_id_by_project.insert(id.to_owned(), entity_id.clone());

        let relation_digest = canonical_digest(&Value::String(id.to_owned()))?;
        let relation = json!({
            "id":format!("relation:workspace-project:{relation_digest}"),
            "from":workspace_id,
            "to":entity_id,
            "kind":"contains",
            "derivation":"authored",
            "trust":"authoritative",
            "confidence":"high",
            "proofIds":[model_proof_id]
        });
        push_projection_value(
            &mut projected_relations,
            &mut output_bytes,
            output_budget,
            relation,
        )?;
    }

    for edge in edges {
        let from = string_field(edge, "from")?;
        let to = string_field(edge, "to")?;
        let kind = string_field(edge, "kind")?;
        let source = string_field(edge, "source")?;
        let confidence = string_field(edge, "confidence")?;
        if !project_ids.contains(from)
            || !project_ids.contains(to)
            || from == to
            || !valid_kind(kind)
            || source_rank(source).is_err()
            || !valid_confidence(confidence)
        {
            return Err(());
        }
        let evidence_rows = edge.get("evidence").and_then(Value::as_array).ok_or(())?;
        if evidence_rows.len() > MAX_EVIDENCE_PER_EDGE {
            return Err(());
        }
        let mut proof_ids = Vec::with_capacity(evidence_rows.len().max(1));
        for evidence in evidence_rows {
            let artifact = string_field(evidence, "file")?;
            let digest = canonical_digest(&json!({"edge":edge,"evidence":evidence}))?;
            let id = format!("proof:topology:{digest}");
            let proof = json!({
                "id":id,
                "provider":"project-topology",
                "artifact":artifact,
                "observedAt":generated_at,
                "derivation":if source == "inferred" {"inferred"} else {"authored"},
                "trust":if source == "inferred" {"observed"} else {"authoritative"},
                "confidence":confidence,
                "freshness":"fresh"
            });
            push_projection_value(
                &mut projected_proofs,
                &mut output_bytes,
                output_budget,
                proof,
            )?;
            proof_ids.push(id);
        }
        if proof_ids.is_empty() {
            proof_ids.push(model_proof_id.to_owned());
        }
        let relation = json!({
            "id":format!("relation:topology:{}", canonical_digest(edge)?),
            "from":entity_id_by_project.get(from).ok_or(())?,
            "to":entity_id_by_project.get(to).ok_or(())?,
            "kind":if kind == "event-pub-sub" {"consumes"} else {"depends-on"},
            "derivation":if source == "inferred" {"inferred"} else {"authored"},
            "trust":if source == "inferred" {"observed"} else {"authoritative"},
            "confidence":confidence,
            "proofIds":proof_ids
        });
        push_projection_value(
            &mut projected_relations,
            &mut output_bytes,
            output_budget,
            relation,
        )?;
    }

    Ok(json!({
        "entities":projected_entities,
        "relations":projected_relations,
        "proofs":projected_proofs
    }))
}

pub(crate) fn has_cycle(request: &Value) -> Result<Vec<u8>, ()> {
    let (nodes, node_ids) = parse_nodes(request)?;
    let rows = request.get("edges").and_then(Value::as_array).ok_or(())?;
    if rows.len() > MAX_CANDIDATES {
        return Err(());
    }
    let mut edges = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(edge) = parse_edge(row, &node_ids)? else {
            return Err(());
        };
        edges.push(edge);
    }
    serde_json::to_vec(&json!({"hasCycle":cycle_exists(&nodes, &edges)?})).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_index_resolves_most_specific_path_ancestor_including_windows_case_folding() {
        let projects = vec![
            StaticProject {
                id: "root".to_owned(),
                directory: "/repo".to_owned(),
                package_json: None,
                pyproject: None,
                go_mod: None,
            },
            StaticProject {
                id: "child".to_owned(),
                directory: "/repo/packages/child".to_owned(),
                package_json: None,
                pyproject: None,
                go_mod: None,
            },
            StaticProject {
                id: "windows-child".to_owned(),
                directory: "C:/Repo/Packages/Child".to_owned(),
                package_json: None,
                pyproject: None,
                go_mod: None,
            },
        ];
        let index = build_static_index(&projects);

        assert_eq!(
            owner_for_static_path(&index, "/repo/packages/child/src/index.ts").as_deref(),
            Some("child")
        );
        assert_eq!(
            owner_for_static_path(&index, "c:/REPO/packages/CHILD/src/index.ts").as_deref(),
            Some("windows-child")
        );
        assert_eq!(
            owner_for_static_path(&index, "/repo-other/src/index.ts"),
            None
        );
    }

    fn decode(value: Value) -> Value {
        let bytes = finalize(&value).expect("valid topology");
        serde_json::from_slice(&bytes).expect("valid response")
    }

    #[test]
    fn finalization_applies_precedence_merges_evidence_and_builds_profiles() {
        let result = decode(json!({
            "generatedAt":"2026-10-23T00:00:00.000Z",
            "nodes":[{"id":"web","path":"web"},{"id":"api","path":"api"}],
            "candidates":[
                {"from":"web","to":"api","kind":"package-dep","source":"inferred","confidence":"high","evidence":[{"file":"web/package.json"}]},
                {"from":"web","to":"api","kind":"package-dep","source":"manual","confidence":"high","evidence":[{"file":"ops.yml","detail":"owner"}]},
                {"from":"web","to":"api","kind":"package-dep","source":"contract","confidence":"high","evidence":[{"file":"contract.yml"}]},
                {"from":"web","to":"api","kind":"package-dep","source":"manual","confidence":"high","evidence":[{"file":"ops.yml","detail":"owner"}]}
            ],
            "scanDiagnostics":[]
        }));
        assert_eq!(result["edges"].as_array().unwrap().len(), 1);
        assert_eq!(result["edges"][0]["source"], "manual");
        assert_eq!(result["edges"][0]["evidence"].as_array().unwrap().len(), 2);
        assert_eq!(result["stats"]["edgeCount"], 1);
        assert_eq!(result["stats"]["hasCycle"], false);
        assert_eq!(result["diagnostics"], json!([]));
        assert_eq!(result["nodes"][0]["id"], "api");
        assert_eq!(
            result["nodes"][0]["operationalProfile"]["centrality"]["fanIn"],
            1
        );
    }

    #[test]
    fn topology_unicode_order_is_deterministic_and_policy_is_versioned() {
        let result = decode(json!({
            "generatedAt":"2026-10-23T00:00:00.000Z",
            "nodes":[
                {"id":"\u{e9}","path":"\u{e9}"},
                {"id":"z","path":"z"},
                {"id":"\u{e4}","path":"\u{e4}"}
            ],
            "candidates":[
                {
                    "from":"\u{e9}","to":"z","kind":"package-dep","source":"inferred",
                    "confidence":"high","evidence":[
                        {"file":"\u{e9}/package.json"},
                        {"file":"z/package.json"},
                        {"file":"\u{e4}/package.json"}
                    ]
                }
            ]
        }));

        let ids: Vec<&str> = result["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| node["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["z", "\u{e4}", "\u{e9}"]);
        assert_eq!(result["orderingPolicy"], ORDERING_POLICY_VERSION);

        let evidence: Vec<&str> = result["edges"][0]["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["file"].as_str().unwrap())
            .collect();
        assert_eq!(
            evidence,
            [
                "z/package.json",
                "\u{e4}/package.json",
                "\u{e9}/package.json"
            ]
        );
    }

    #[test]
    fn finalization_filters_missing_endpoints_and_reports_cycles() {
        let result = decode(json!({
            "generatedAt":"now",
            "nodes":[{"id":"a","path":"a"},{"id":"b","path":"b"}],
            "candidates":[
                {"from":"a","to":"b","kind":"code-import","source":"inferred","confidence":"medium","evidence":[]},
                {"from":"b","to":"a","kind":"code-import","source":"inferred","confidence":"medium","evidence":[]},
                {"from":"missing","to":"a","kind":"code-import","source":"inferred","confidence":"medium","evidence":[]}
            ],
            "scanDiagnostics":[{"code":"scan.x","severity":"info"}]
        }));
        assert_eq!(result["edges"].as_array().unwrap().len(), 2);
        assert_eq!(result["stats"]["hasCycle"], true);
        assert_eq!(result["diagnostics"][0]["code"], "graph.cycle.detected");
        assert_eq!(
            result["diagnostics"].as_array().unwrap().last().unwrap()["code"],
            "scan.x"
        );
    }

    #[test]
    fn finalization_rejects_invalid_candidates_and_duplicate_node_ids() {
        let mut request = json!({
            "generatedAt":"now", "nodes":[{"id":"a","path":"a"}], "candidates":[], "scanDiagnostics":[]
        });
        request["nodes"] = json!([{"id":"a","path":"a"},{"id":"a","path":"a"}]);
        assert!(finalize(&request).is_err());
        request["nodes"] = json!([{"id":"a","path":"a"}]);
        request["candidates"] = json!([{"from":"a","to":"a","kind":"unknown","source":"manual","confidence":"high","evidence":[]}]);
        assert!(finalize(&request).is_err());
    }

    #[test]
    fn cycle_operation_handles_self_edges_and_missing_endpoints_fail_closed() {
        let request = json!({
            "nodes":[{"id":"a","path":"a"}],
            "edges":[{"from":"a","to":"a","kind":"code-import","source":"inferred","confidence":"medium","evidence":[]}]
        });
        let result: Value = serde_json::from_slice(&has_cycle(&request).unwrap()).unwrap();
        assert_eq!(result["hasCycle"], true);
        let mut invalid = request;
        invalid["edges"][0]["to"] = json!("missing");
        assert!(has_cycle(&invalid).is_err());
    }

    #[test]
    fn static_candidates_builds_package_contract_shared_resource_and_manual_edges() {
        let request = json!({
            "operation":"workspace-dependency-static-candidates",
            "workspaceRoot":"/repo",
            "contractFile":".workspai/workspace-contract.json",
            "overrideFile":".workspai/workspace-graph.overrides.json",
            "projects":[
                {"id":"app","path":"apps/app","directory":"/repo/apps/app","runtime":"node","packageJson":"{\"name\":\"@demo/app\",\"dependencies\":{\"@demo/db\":\"workspace:*\"}}","pyproject":"path = '../db'"},
                {"id":"db","path":"apps/db","directory":"/repo/apps/db","packageJson":"{\"name\":\"@demo/db\"}"}
            ],
            "contract":{
                "projects":[
                    {"slug":"app","relativePath":"apps/app","ports":[],"contracts":{"dependsOn":["database"],"publishes":["ready"],"consumes":[],"env":["DATABASE_PORT"]}},
                    {"slug":"database","relativePath":"apps/db","ports":[{"port":5432}],"contracts":{"dependsOn":[],"publishes":[],"consumes":["ready"],"env":[]}}
                ]
            },
            "manualOverridesJson":"{\"edges\":[{\"from\":\"app\",\"to\":\"db\",\"kind\":\"code-import\",\"evidence\":[{\"file\":\"ops.yml\",\"detail\":\"reviewed\"}]}]}"
        });
        let result: Value = serde_json::from_slice(&static_candidates(&request).unwrap()).unwrap();
        let nodes = result["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0]["id"], "app");
        assert_eq!(nodes[0]["runtime"], "node");
        let candidates = result["candidates"].as_array().unwrap();
        assert!(candidates.iter().any(|edge| {
            edge["kind"] == "package-dep"
                && edge["from"] == "app"
                && edge["to"] == "db"
                && edge["evidence"][0]["detail"] == "declares dependency @demo/db"
        }));
        assert!(candidates
            .iter()
            .any(|edge| edge["kind"] == "service-dependsOn" && edge["source"] == "contract"));
        assert!(candidates.iter().any(|edge| {
            edge["kind"] == "event-pub-sub" && edge["from"] == "db" && edge["to"] == "app"
        }));
        assert!(candidates.iter().any(|edge| {
            edge["kind"] == "shared-resource" && edge["from"] == "app" && edge["to"] == "db"
        }));
        assert!(candidates.iter().any(|edge| {
            edge["source"] == "manual" && edge["evidence"][0]["file"] == "ops.yml"
        }));
    }

    #[test]
    fn static_candidates_resolves_nested_paths_and_ignores_invalid_overrides() {
        let request = json!({
            "workspaceRoot":"/repo",
            "contractFile":"contract.json",
            "overrideFile":"overrides.json",
            "projects":[
                {"id":"outer","path":"packages/outer","directory":"/repo/packages/outer","pyproject":"path = '../target'"},
                {"id":"inner","path":"packages/outer/inner","directory":"/repo/packages/outer/inner"},
                {"id":"target","path":"packages/target","directory":"/repo/packages/target"}
            ],
            "manualOverridesJson": r#"{"edges":[
                {"from":"missing","to":"target","kind":"package-dep"},
                {"from":"outer","to":"outer","kind":"package-dep"},
                {"from":"outer","to":"target","kind":"unknown"}
            ]}"#
        });
        let result: Value = serde_json::from_slice(&static_candidates(&request).unwrap()).unwrap();
        let candidates = result["candidates"].as_array().unwrap();
        assert!(candidates.iter().any(|edge| {
            edge["from"] == "outer" && edge["to"] == "target" && edge["source"] == "inferred"
        }));
        assert!(candidates.iter().all(|edge| edge["source"] != "manual"));
        assert!(static_candidates(&json!({
            "workspaceRoot":"relative",
            "contractFile":"contract.json",
            "overrideFile":"overrides.json",
            "projects":[]
        }))
        .is_err());
    }

    #[test]
    fn import_candidates_resolves_most_specific_owner_and_caps_aggregated_evidence() {
        let mut imports = Vec::new();
        for index in 0..7 {
            imports.push(json!({
                "from":"app",
                "targetPath":"/repo/packages/child/src/index.ts",
                "evidenceFile":format!("app/file-{index}.ts"),
                "specifier":format!("../child/{index}")
            }));
        }
        let request = json!({
            "operation":"workspace-dependency-import-candidates",
            "projects":[
                {"id":"app","directory":"/repo/apps/app"},
                {"id":"aggregate","directory":"/repo/packages"},
                {"id":"child","directory":"/repo/packages/child"}
            ],
            "imports":imports
        });
        let result: Value = serde_json::from_slice(&import_candidates(&request).unwrap()).unwrap();
        let candidates = result["candidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0]["from"], "app");
        assert_eq!(candidates[0]["to"], "child");
        assert_eq!(candidates[0]["kind"], "code-import");
        assert_eq!(candidates[0]["evidence"].as_array().unwrap().len(), 5);

        let overlapping = json!({
            "projects":[
                {"id":"aggregate","directory":"/repo/packages"},
                {"id":"child","directory":"/repo/packages/child"}
            ],
            "imports":[{"from":"aggregate","targetPath":"/repo/packages/child/src/x.ts","evidenceFile":"a.ts","specifier":"./x"}]
        });
        let result: Value =
            serde_json::from_slice(&import_candidates(&overlapping).unwrap()).unwrap();
        assert_eq!(result["candidates"], json!([]));
    }

    #[test]
    fn knowledge_projection_builds_native_project_topology_entities_relations_and_proofs() {
        let request = json!({
            "operation":"workspace-topology-knowledge-projection",
            "generatedAt":"2026-10-23T12:00:00.000Z",
            "workspace":{"name":"demo","profile":"service"},
            "projects":[
                {"id":"api","path":"apps/api","displayName":"API","runtime":"node"},
                {"id":"db","path":"apps/db"}
            ],
            "projectTopology":{
                "edges":[{
                    "from":"api","to":"db","kind":"package-dep","source":"inferred",
                    "confidence":"high","evidence":[{"file":"apps/api/package.json","detail":"declares dependency @demo/db"}]
                }]
            }
        });
        let result: Value =
            serde_json::from_slice(&knowledge_projection(&request).unwrap()).unwrap();
        let entities = result["entities"].as_array().unwrap();
        let relations = result["relations"].as_array().unwrap();
        let proofs = result["proofs"].as_array().unwrap();
        assert_eq!(entities.len(), 3);
        assert_eq!(relations.len(), 3);
        assert_eq!(proofs.len(), 1);
        assert!(entities.iter().any(|entity| {
            entity["kind"] == "workspace"
                && entity["label"] == "demo"
                && entity["attributes"]["profile"] == "service"
        }));
        assert!(entities.iter().any(|entity| {
            entity["kind"] == "project"
                && entity["projectId"] == "db"
                && entity["attributes"].get("runtime").is_none()
        }));
        assert!(relations.iter().any(|relation| {
            relation["kind"] == "depends-on"
                && relation["derivation"] == "inferred"
                && relation["trust"] == "observed"
        }));
        assert_eq!(proofs[0]["provider"], "project-topology");
        assert_eq!(proofs[0]["artifact"], "apps/api/package.json");

        let mut invalid = request;
        invalid["projectTopology"]["edges"][0]["to"] = json!("missing");
        assert!(knowledge_projection(&invalid).is_err());
    }
}
