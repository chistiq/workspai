//! Source entrypoint detection, portable identity and compact projection.
//! Matches the declared candidate profile, not a full executable-language parser.
use crate::compose::{ComposeError, MAX_COMPACT_INPUT_BYTES};
use crate::ecmascript_import_projection::ImportProjectionContext;
use crate::matrix_ecmascript_clauses::JS_CALL_SPACE;
use crate::observed_edge_compact::{
    encode_observed_edge_compact_with_lifecycle, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, uri_encode, IdentityResult};
use regex::Regex;
use std::sync::OnceLock;

/// None = outside profile; Some(true) = binary application, skip source read.
pub(crate) fn candidate(locator: &str) -> Option<bool> {
    let name = locator.rsplit('/').next().unwrap_or(locator);
    let dot = name.rfind('.').filter(|index| *index > 0)?;
    match name[dot..].to_lowercase().as_str() {
        ".mlapp" => Some(true),
        ".c" | ".cc" | ".cpp" | ".cs" | ".dart" | ".ex" | ".exs" | ".fs" | ".fsx" | ".go"
        | ".java" | ".js" | ".jsx" | ".kt" | ".kts" | ".lua" | ".mjs" | ".mts" | ".php" | ".py"
        | ".rb" | ".rs" | ".scala" | ".swift" | ".ts" | ".tsx" | ".zig" => Some(false),
        _ => None,
    }
}
fn pattern(value: &str) -> Regex {
    Regex::new(
        &value
            .replace(r"\s", JS_CALL_SPACE)
            .replace(r"\w", "[A-Za-z0-9_]")
            .replace(r"\b", r"(?-u:\b)"),
    )
    .expect("entrypoint pattern")
}
pub(crate) fn detect(locator: &str, source: &str) -> Result<Option<&'static str>, ComposeError> {
    if source.len() > 4 * 1024 * 1024 {
        return Err(ComposeError::Limit);
    }
    let lower = locator.to_lowercase();
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    let extension = name
        .rfind('.')
        .filter(|i| *i > 0)
        .map(|i| &name[i..])
        .unwrap_or("");
    if extension == ".mlapp" {
        return Ok(Some("matlab-application-artifact"));
    }
    static PATTERNS: OnceLock<Vec<(&[&str], &'static str, Regex)>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        vec![
            (&[], "executable-shebang", pattern(r"^#![^\r\n]+")),
            (
                &[".go"],
                "go-main",
                pattern(r"\bpackage\s+main\b[\s\S]*\bfunc\s+main\s*\("),
            ),
            (&[".rs"], "rust-main", pattern(r"\bfn\s+main\s*\(")),
            (
                &[".c", ".cc", ".cpp"],
                "native-main",
                pattern(r"\b(?:int|auto)\s+main\s*\("),
            ),
            (
                &[".java"],
                "java-main",
                pattern(r"\bpublic\s+static\s+void\s+main\s*\("),
            ),
            (
                &[".cs"],
                "dotnet-main",
                pattern(r"\bstatic\s+(?:async\s+)?(?:void|Task(?:<int>)?|int)\s+Main\s*\("),
            ),
            (
                &[".kt", ".kts"],
                "kotlin-main",
                pattern(r"\bfun\s+main\s*\("),
            ),
            (
                &[".swift"],
                "swift-main",
                pattern(r"@main\b|\bstatic\s+func\s+main\s*\("),
            ),
            (&[".dart"], "dart-main", pattern(r"\bvoid\s+main\s*\(")),
            (&[".zig"], "zig-main", pattern(r"\bpub\s+fn\s+main\s*\(")),
            (
                &[".fs", ".fsx"],
                "fsharp-main",
                pattern(r"\[<EntryPoint>\]"),
            ),
            (
                &[".scala"],
                "scala-main",
                pattern(r"\b(?:object\s+\w+\s+extends\s+App|def\s+main\s*\()"),
            ),
            (
                &[".ex", ".exs"],
                "elixir-application-start",
                pattern(r"\bdef\s+start\s*\([^)]*\)\s+do\b"),
            ),
        ]
    });
    for (extensions, reason, regex) in patterns {
        if (extensions.is_empty() || extensions.contains(&extension)) && regex.is_match(source) {
            return Ok(Some(reason));
        }
        // Filename-based .NET detection occurs at its original precedence.
        if *reason == "dotnet-main" && extension == ".cs" && name == "program.cs" {
            return Ok(Some(reason));
        }
    }
    let reason = match extension {
        ".lua" if name == "main.lua" => Some("lua-main-file"),
        ".php"
            if name == "index.php" || lower.ends_with("/bin/console") || lower == "bin/console" =>
        {
            Some("php-front-controller")
        }
        ".rb"
            if lower
                .rsplit_once('/')
                .is_some_and(|(parent, _)| parent == "bin" || parent.ends_with("/bin")) =>
        {
            Some("ruby-bin")
        }
        ".py" if ["__main__.py", "main.py", "manage.py", "wsgi.py", "asgi.py"].contains(&name) => {
            Some("python-main-file")
        }
        _ => None,
    };
    Ok(reason)
}

pub fn project(source: &str, c: &ImportProjectionContext<'_>) -> Result<Vec<u8>, ComposeError> {
    crate::json_strict::validate_object_fragment(c.scope_json)?;
    crate::json_strict::validate_object_fragment(c.input_digest_json)?;
    let mut output = b"EIP1".to_vec();
    output.resize(24, 0);
    let Some(reason) = detect(c.locator, source)? else {
        return Ok(output);
    };
    let IdentityResult::Accepted { id: subject, .. } =
        resolve("workspai", "file", c.locator, false)
    else {
        return Err(ComposeError::Invalid);
    };
    let target = format!("entrypoints/{}", uri_encode(c.locator));
    let IdentityResult::Accepted { id: object, .. } =
        resolve("source-entrypoint", "command", &target, false)
    else {
        return Err(ComposeError::Invalid);
    };
    let fact = format!(
        "fact:source-entrypoint:{:08}:{}",
        c.input_index, c.digest_value
    );
    let evidence = format!("evidence:source-entrypoint:{:08}", c.input_index);
    const SCHEME: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;
    let row = ObservedEdgeCompactRow {
        semantics: None,
        fact_id: &fact,
        evidence_id: &evidence,
        locator: c.locator,
        digest_algorithm: c.digest_algorithm,
        digest_value: c.digest_value,
        input_digest_json: c.input_digest_json,
        object: CompactEntityRef {
            id: &object,
            kind: "command",
            identity_scheme_json: SCHEME,
            scope_json: c.scope_json,
        },
        extension: Some(("workspai.graph.entrypoint.reason", reason)),
        second_extension: None,
    };
    let bytes = encode_observed_edge_compact_with_lifecycle(
        &ObservedEdgeCompactRequest {
            subject: CompactEntityRef {
                id: &subject,
                kind: "file",
                identity_scheme_json: SCHEME,
                scope_json: c.scope_json,
            },
            scope_json: c.scope_json,
            provider_id: c.provider_id,
            provider_version: c.provider_version,
            fact_type: "source.entrypoint",
            predicate: "declares",
            derivation: "extracted",
            authority: "observed",
            confidence_json: "1",
            rows: &[row],
        },
        &["input-change", "deletion", "provider-change"],
    )?;
    let needed = 36usize
        .checked_add(fact.len())
        .and_then(|n| n.checked_add(bytes.len()))
        .ok_or(ComposeError::Limit)?;
    if needed > MAX_COMPACT_INPUT_BYTES {
        return Err(ComposeError::Limit);
    }
    output.reserve(needed - output.len());
    output[16..20].copy_from_slice(&1u32.to_le_bytes());
    output[20..24].copy_from_slice(&1u32.to_le_bytes());
    output.extend_from_slice(&1u32.to_le_bytes());
    output.extend_from_slice(&(fact.len() as u32).to_le_bytes());
    output.extend_from_slice(fact.as_bytes());
    output.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    output.extend_from_slice(&bytes);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reason_profile_and_precedence() {
        for (locator, source, expected) in [
            ("main.rs", "#!/bin/rust\nfn main() {}", "executable-shebang"),
            ("app.go", "package main\nfunc main() {}", "go-main"),
            ("app.cpp", "int main() {}", "native-main"),
            ("Main.java", "public static void main() {}", "java-main"),
            ("Program.cs", "", "dotnet-main"),
            ("x.cs", "static async Task<int> Main() {}", "dotnet-main"),
            ("x.kt", "fun main() {}", "kotlin-main"),
            ("x.swift", "@main struct App {}", "swift-main"),
            ("x.dart", "void main() {}", "dart-main"),
            ("x.zig", "pub fn main() {}", "zig-main"),
            ("x.fs", "[<EntryPoint>]", "fsharp-main"),
            ("x.scala", "object X extends App", "scala-main"),
            ("x.ex", "def start() do", "elixir-application-start"),
            ("src/main.lua", "", "lua-main-file"),
            ("index.php", "", "php-front-controller"),
            ("bin/run.rb", "", "ruby-bin"),
            ("src/main.py", "", "python-main-file"),
            ("app.mlapp", "", "matlab-application-artifact"),
        ] {
            assert_eq!(detect(locator, source).unwrap(), Some(expected));
        }
        assert_eq!(
            detect("x.rs", "fn \u{feff}main() {}").unwrap(),
            Some("rust-main")
        );
        assert_eq!(detect("x.rs", "fn \u{85}main() {}").unwrap(), None);
        assert_eq!(detect("x.rs", "fn mainish() {}").unwrap(), None);
        assert!(matches!(
            detect("x.rs", &"x".repeat(4 * 1024 * 1024 + 1)),
            Err(ComposeError::Limit)
        ));
    }
}
