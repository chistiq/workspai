//! Declared-import scanner and literal file binding for the language-imports
//! provider. This is deliberately distinct from SP1's executable import law.
//! Patterns preserve the existing provider's comment and dynamic-load profile.
use crate::compose::ComposeError;
use crate::matrix_ecmascript_clauses::JS_CALL_SPACE;
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

pub const MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024; // 4 MiB latin1 input may expand to 8 MiB UTF-8
pub const MAX_IMPORTS: usize = 500_000;
const MAX_IMPORT_BYTES: usize = crate::compose::MAX_COMPACT_STRING_BYTES;
const MAX_USE_DEPTH: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub struct DeclaredImports {
    /// First-seen order, before locale collation. Never silently truncated.
    pub specifiers: Vec<String>,
    pub dynamic: bool,
}

fn regex(pattern: &str) -> Regex {
    let mut pattern = pattern
        .replace(r"\s", JS_CALL_SPACE)
        .replace(r"\w", "[A-Za-z0-9_]")
        .replace(r"\b", r"(?-u:\b)");
    if pattern.contains("(?m)") {
        pattern = pattern
            .replace("(?m)", "")
            .replacen('^', r"(?:\A|[\n\r\u{2028}\u{2029}])", 1);
    }
    if pattern.contains(r"(?:\A|") && pattern.ends_with('$') {
        pattern.pop();
        pattern.push_str(r"(?:\z|[\n\r\u{2028}\u{2029}])");
    }
    Regex::new(&pattern).expect("declared-import pattern")
}

fn trim(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}
fn patterns(language: &str) -> Option<&'static [Regex]> {
    static PATTERNS: OnceLock<Vec<(&str, Vec<Regex>)>> = OnceLock::new();
    PATTERNS.get_or_init(|| vec![
        ("python", vec![regex(r"(?m)^\s*import\s+([A-Za-z_][\w.]*)"), regex(r"(?m)^\s*from\s+([.A-Za-z_][\w.]*)\s+import\s+")]),
        ("java", vec![regex(r"(?m)^\s*import\s+(?:static\s+)?([A-Za-z_$][\w$.*]*)\s*;")]),
        ("kotlin", vec![regex(r"(?m)^\s*import\s+([A-Za-z_$][\w$.*]*)(?:\s+as\s+[A-Za-z_]\w*)?\s*$")]),
        ("dotnet", vec![regex(r"(?m)^\s*(?:global\s+)?using\s+(?:[A-Za-z_]\w*\s*=\s*)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*;")]),
        ("c-cpp", vec![regex(r#"(?m)^\s*#\s*include\s*[<"]([^>"\r\n]+)[>"]"#)]),
        ("objective-c-matlab", vec![regex(r#"(?m)^\s*#\s*(?:include|import)\s*[<"]([^>"\r\n]+)[>"]"#), regex(r"(?m)^\s*import\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:\.\*)?)\s*;?\s*$")]),
        ("php", vec![regex(r"(?m)^\s*use\s+(?:function\s+|const\s+)?([^;{\r\n]+)\s*;"), regex(r#"\b(?:require|require_once|include|include_once)\s*(?:\(\s*)?["']([^"']+)["']"#)]),
        ("ruby", vec![regex(r#"(?m)^\s*(?:require|require_relative|load)\s*(?:\(\s*)?["']([^"']+)["']"#)]),
        ("swift", vec![regex(r"(?m)^\s*(?:@testable\s+|@_exported\s+)?import\s+(?:\w+\s+)?([A-Za-z_]\w*)")]),
        ("elixir", vec![regex(r"(?m)^\s*(?:alias|import|require|use)\s+([A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*)")]),
        ("go", vec![]), ("rust", vec![]),
    ]).iter().find(|(name, _)| *name == language).map(|(_, p)| p.as_slice())
}
fn dynamic(source: &str, language: &str) -> bool {
    static DYNAMIC: OnceLock<Vec<(&str, Regex)>> = OnceLock::new();
    DYNAMIC
        .get_or_init(|| {
            vec![
                (
                    "python",
                    regex(r"\b(?:__import__|importlib\.import_module)\s*\("),
                ),
                ("java", regex(r"\bClass\.forName\s*\(")),
                ("kotlin", regex(r"\bClass\.forName\s*\(")),
                (
                    "dotnet",
                    regex(r"\bAssembly\.(?:Load|LoadFrom|LoadFile)\s*\("),
                ),
                ("go", regex(r"\bplugin\.Open\s*\(")),
                ("rust", regex(r"\blibloading\b")),
                ("c-cpp", regex(r"\b(?:dlopen|LoadLibrary(?:A|W)?)\s*\(")),
                (
                    "objective-c-matlab",
                    regex(r"\b(?:NSClassFromString|dlopen)\s*\("),
                ),
                (
                    "php",
                    regex(r"\b(?:require_once|include_once|require|include)\b\s*\(?\s*\$"),
                ),
                (
                    "ruby",
                    regex(r#"\b(?:require_relative|require|load)\b\s*\(?\s*[^"'\s]"#),
                ),
                ("swift", regex(r"\bdlopen\s*\(")),
                (
                    "elixir",
                    regex(r"\b(?:Module\.concat|Code\.(?:require_file|eval_file))\s*\("),
                ),
            ]
        })
        .iter()
        .any(|(name, p)| *name == language && p.is_match(source))
}

pub fn scan(source: &str, language: &str) -> Result<DeclaredImports, ComposeError> {
    if source.len() > MAX_SOURCE_BYTES {
        return Err(ComposeError::Limit);
    }
    let patterns = patterns(language).ok_or(ComposeError::Invalid)?;
    static BLOCK: OnceLock<Regex> = OnceLock::new();
    let hash = matches!(language, "python" | "ruby" | "elixir");
    let without_blocks = if hash {
        std::borrow::Cow::Borrowed(source)
    } else {
        BLOCK
            .get_or_init(|| Regex::new(r"/\*[\s\S]*?\*/").unwrap())
            .replace_all(source, "")
    };
    // Preserve stripComments' line deletion and CRLF normalization, including
    // its intentional raw-literal behavior; lexical correctness is separate.
    let syntax = without_blocks
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter(|line| !trim(line).starts_with(if hash { "#" } else { "//" }))
        .collect::<Vec<_>>()
        .join("\n");
    let mut specifiers = Vec::new();
    let mut seen = HashSet::new();
    let mut retained_bytes = 0usize;
    let mut admit = |value: &str| -> Result<(), ComposeError> {
        if seen.contains(value) {
            return Ok(());
        }
        if specifiers.len() >= MAX_IMPORTS {
            return Err(ComposeError::Limit);
        }
        retained_bytes = retained_bytes
            .checked_add(value.len())
            .ok_or(ComposeError::Limit)?;
        if retained_bytes > MAX_IMPORT_BYTES {
            return Err(ComposeError::Limit);
        }
        let owned = value.to_owned();
        seen.insert(owned.clone());
        specifiers.push(owned);
        Ok(())
    };
    match language {
        "go" => {
            static GO: OnceLock<[Regex; 4]> = OnceLock::new();
            let [begin, end, block_item, single] = GO.get_or_init(|| {
                [
                    regex(r"^\s*import\s*\(\s*$"),
                    regex(r"^\s*\)\s*$"),
                    regex(r#"^\s*(?:[._A-Za-z][\w.]*\s+)?["`]([^"`]+)["`]"#),
                    regex(r#"^\s*import\s+(?:[._A-Za-z][\w.]*\s+)?["`]([^"`]+)["`]"#),
                ]
            });
            let mut block = false;
            for line in syntax.split('\n') {
                if begin.is_match(line) {
                    block = true;
                    continue;
                }
                if block && end.is_match(line) {
                    block = false;
                    continue;
                }
                if let Some(c) = (if block { block_item } else { single }).captures(line) {
                    admit(c.get(1).unwrap().as_str())?;
                }
            }
        }
        "rust" => {
            for path in rust_use(&syntax)? {
                admit(&path)?;
            }
        }
        _ => {
            for pattern in patterns {
                let mut at = 0;
                while let Some(c) = pattern.captures_at(&syntax, at) {
                    admit(trim(c.get(1).unwrap().as_str()))?;
                    let whole = c.get(0).unwrap();
                    let end = whole.end();
                    let tail = syntax[..end].chars().next_back();
                    let overlap = tail
                        .filter(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
                        .map_or(0, char::len_utf8);
                    at = if end - overlap > whole.start() {
                        end - overlap
                    } else {
                        end
                    };
                    if at <= whole.start() {
                        break;
                    }
                }
            }
        }
    }
    Ok(DeclaredImports {
        specifiers,
        dynamic: dynamic(source, language),
    })
}

fn rust_use(source: &str) -> Result<Vec<String>, ComposeError> {
    static USE: OnceLock<Regex> = OnceLock::new();
    let pattern =
        USE.get_or_init(|| regex(r"(?:^|\n)([ \t]*(?:pub(?:\([^)\n]*\))?[ \t]+)?use[ \t]+)"));
    let masked = source
        .split('\n')
        .map(|line| line.split_once("//").map_or(line, |(head, _)| head))
        .collect::<Vec<_>>()
        .join("\n");
    let mut out = Vec::new();
    let mut at = 0;
    let mut retained_bytes = 0usize;
    let mut expansion_budget = MAX_IMPORT_BYTES;
    while let Some(m) = pattern.find_at(&masked, at) {
        let Some(end) = masked[m.end()..].find(';').map(|i| m.end() + i) else {
            break;
        };
        let body = trim(&masked[m.end()..end]);
        match flatten_use(body, 0, &mut expansion_budget)? {
            Some(paths) if !paths.is_empty() => {
                retained_bytes = paths
                    .iter()
                    .try_fold(retained_bytes, |n, s| n.checked_add(s.len()))
                    .ok_or(ComposeError::Limit)?;
                if retained_bytes > MAX_IMPORT_BYTES {
                    return Err(ComposeError::Limit);
                }
                out.extend(paths);
            }
            _ => {
                static SPACE: OnceLock<Regex> = OnceLock::new();
                let collapsed = SPACE.get_or_init(|| regex(r"\s+")).replace_all(body, " ");
                if !collapsed.is_empty() {
                    retained_bytes = retained_bytes
                        .checked_add(collapsed.len())
                        .ok_or(ComposeError::Limit)?;
                    if retained_bytes > MAX_IMPORT_BYTES {
                        return Err(ComposeError::Limit);
                    }
                    out.push(collapsed.into_owned());
                }
            }
        }
        if out.len() > MAX_IMPORTS {
            return Err(ComposeError::Limit);
        }
        at = end + 1;
    }
    Ok(out)
}
fn flatten_use(
    body: &str,
    depth: usize,
    expansion_budget: &mut usize,
) -> Result<Option<Vec<String>>, ComposeError> {
    if depth > MAX_USE_DEPTH {
        return Err(ComposeError::Limit);
    }
    let mut nesting = 0usize;
    let mut start = 0;
    let mut parts = Vec::new();
    for (at, b) in body.bytes().enumerate() {
        match b {
            b'{' => nesting += 1,
            b'}' if nesting == 0 => return Ok(None),
            b'}' => nesting -= 1,
            b',' if nesting == 0 => {
                parts.push(&body[start..at]);
                start = at + 1;
            }
            _ => (),
        }
    }
    if nesting != 0 {
        return Ok(None);
    }
    parts.push(&body[start..]);
    let mut out = Vec::new();
    let mut bytes = 0usize;
    static PATH: OnceLock<Regex> = OnceLock::new();
    static ALIAS: OnceLock<Regex> = OnceLock::new();
    let path = PATH.get_or_init(|| regex(r"^(?:[A-Za-z_][A-Za-z0-9_]*|r#[A-Za-z_][A-Za-z0-9_]*)(?:::(?:[A-Za-z_][A-Za-z0-9_]*|r#[A-Za-z_][A-Za-z0-9_]*|\*))*$"));
    for piece in parts.into_iter().map(trim).filter(|p| !p.is_empty()) {
        if let Some(open) = piece.find('{') {
            let mut level = 0;
            let mut close = None;
            for (offset, b) in piece.bytes().enumerate().skip(open) {
                if b == b'{' {
                    level += 1;
                } else if b == b'}' {
                    level -= 1;
                    if level == 0 {
                        close = Some(offset);
                        break;
                    }
                }
            }
            let Some(close) = close else {
                return Ok(None);
            };
            if !trim(&piece[close + 1..]).is_empty() {
                return Ok(None);
            }
            let head = trim(
                trim(&piece[..open])
                    .strip_suffix("::")
                    .unwrap_or(trim(&piece[..open])),
            );
            if !head.is_empty() && !path.is_match(head) {
                return Ok(None);
            }
            let Some(children) = flatten_use(&piece[open + 1..close], depth + 1, expansion_budget)?
            else {
                return Ok(None);
            };
            for child in children {
                let needed = if child == "self" {
                    head.len()
                } else if head.is_empty() {
                    child.len()
                } else {
                    head.len()
                        .checked_add(2)
                        .and_then(|n| n.checked_add(child.len()))
                        .ok_or(ComposeError::Limit)?
                };
                *expansion_budget = expansion_budget
                    .checked_sub(needed)
                    .ok_or(ComposeError::Limit)?;
                bytes = bytes.checked_add(needed).ok_or(ComposeError::Limit)?;
                if bytes > MAX_IMPORT_BYTES {
                    return Err(ComposeError::Limit);
                }
                if child == "self" {
                    if !head.is_empty() {
                        out.push(head.to_owned());
                    }
                } else if child == "*" && head.is_empty() {
                } else {
                    out.push(if head.is_empty() {
                        child
                    } else {
                        format!("{head}::{child}")
                    });
                }
            }
        } else {
            let leaf = trim(
                ALIAS
                    .get_or_init(|| regex(r"\s+as\s+"))
                    .split(piece)
                    .next()
                    .unwrap_or(""),
            );
            if leaf != "self" && leaf != "*" && !path.is_match(leaf) {
                return Ok(None);
            }
            *expansion_budget = expansion_budget
                .checked_sub(leaf.len())
                .ok_or(ComposeError::Limit)?;
            bytes = bytes.checked_add(leaf.len()).ok_or(ComposeError::Limit)?;
            if bytes > MAX_IMPORT_BYTES {
                return Err(ComposeError::Limit);
            }
            out.push(leaf.to_owned());
        }
        if out.len() > MAX_IMPORTS {
            return Err(ComposeError::Limit);
        }
    }
    Ok(Some(out))
}

/// Literal lookup only: no extension/index expansion and no parent traversal.
pub fn resolve_declared<'a>(
    importer: &str,
    specifier: &'a str,
    available: &'a HashSet<String>,
) -> Option<&'a str> {
    if specifier.is_empty()
        || specifier.starts_with('/')
        || specifier.contains('\\')
        || specifier.contains("..")
        || !(specifier.starts_with('.') || specifier.contains('/') || specifier.contains('.'))
    {
        return None;
    }
    let normalized = specifier.strip_prefix("./").unwrap_or(specifier);
    let directory = importer.rsplit_once('/').map_or("", |(head, _)| head);
    let joined = format!("{directory}/{normalized}");
    let relative = joined
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/");
    available
        .get(&relative)
        .map(String::as_str)
        .or_else(|| available.get(normalized).map(String::as_str))
}

/// Input specifiers retain the caller's locale order until WASM has a qualified
/// Unicode collation contract. All binding, identity and compact projection
/// after that transport boundary executes in Rust.
pub fn project(
    context: &crate::ecmascript_import_projection::ImportProjectionContext<'_>,
    language: &str,
    available: &HashSet<String>,
) -> Result<Vec<u8>, ComposeError> {
    patterns(language).ok_or(ComposeError::Invalid)?;
    crate::ecmascript_import_projection::project_with_language(context, available, Some(language))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn twelve_language_profile() {
        for (lang, source, expected) in [
            (
                "python",
                "# import hidden\nimport os, sys\nfrom .local import thing",
                vec!["os", ".local"],
            ),
            (
                "go",
                "import (\n _ `fmt`\n alias \"net/http\"\n)\nimport \"fmt\"",
                vec!["fmt", "net/http"],
            ),
            (
                "java",
                "import static java.lang.Math.*;",
                vec!["java.lang.Math.*"],
            ),
            ("kotlin", "import thing.Name as Renamed", vec!["thing.Name"]),
            (
                "dotnet",
                "global using Alias = System.Text;",
                vec!["System.Text"],
            ),
            (
                "c-cpp",
                "/* #include \"hidden.h\" */\n#include <vector>\n#include \"helper.h\"",
                vec!["vector", "helper.h"],
            ),
            (
                "objective-c-matlab",
                "#import \"helper.h\"\nimport module.*",
                vec!["helper.h", "module.*"],
            ),
            (
                "php",
                "use Foo\\Bar;\nrequire('helper.php');",
                vec!["Foo\\Bar", "helper.php"],
            ),
            (
                "ruby",
                "# require 'hidden'\nrequire_relative 'helper'",
                vec!["helper"],
            ),
            ("swift", "@testable import Foundation", vec!["Foundation"]),
            ("elixir", "alias Foo.Bar\nuse Baz", vec!["Foo.Bar", "Baz"]),
            (
                "rust",
                "pub(crate) use foo::{self, A as B, nested::{C, *}};",
                vec!["foo", "foo::A", "foo::nested::C", "foo::nested::*"],
            ),
        ] {
            assert_eq!(scan(source, lang).unwrap().specifiers, expected, "{lang}");
        }
    }
    #[test]
    fn literal_resolution_preserves_provider_law() {
        let available = HashSet::from([
            "src/helper.h".to_owned(),
            "root.py".to_owned(),
            "src/lib.rs".to_owned(),
        ]);
        assert_eq!(
            resolve_declared("src/main.cpp", "./helper.h", &available),
            Some("src/helper.h")
        );
        assert_eq!(
            resolve_declared("src/main.py", "root.py", &available),
            Some("root.py")
        );
        for value in ["../helper.h", "a..b", "lib", "/root.py", "src\\helper.h"] {
            assert_eq!(resolve_declared("src/main.cpp", value, &available), None);
        }
    }

    #[test]
    fn bounds_and_javascript_whitespace() {
        let mut expansion_budget = 4;
        assert!(matches!(
            flatten_use("a::{b,c}", 0, &mut expansion_budget),
            Err(ComposeError::Limit)
        ));
        assert!(matches!(
            scan(&"a".repeat(MAX_SOURCE_BYTES + 1), "rust"),
            Err(ComposeError::Limit)
        ));
        assert!(matches!(scan("", "unknown"), Err(ComposeError::Invalid)));
        assert_eq!(
            scan("\u{feff}import os\n\u{0085}import hidden", "python")
                .unwrap()
                .specifiers,
            vec!["os"]
        );
        let nested = format!("use {}A{};", "a::{".repeat(66), "}".repeat(66));
        assert!(matches!(scan(&nested, "rust"), Err(ComposeError::Limit)));
    }
    #[test]
    fn malformed_rust_tree_and_dynamic_raw_profile() {
        assert_eq!(
            scan("use foo::{broken;", "rust").unwrap().specifiers,
            vec!["foo::{broken"]
        );
        assert!(scan("# __import__('x')", "python").unwrap().dynamic);
        assert!(!scan("import x", "python").unwrap().dynamic);
        assert!(!scan("require 'literal'", "ruby").unwrap().dynamic);
        assert!(scan("require name", "ruby").unwrap().dynamic);
    }
}
