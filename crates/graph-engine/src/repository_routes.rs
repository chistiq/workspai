//! Repository HTTP route observation with TypeScript oracle parity.
//!
//! Observations match `observeLiteralRoutesForOracle` on `syntax_view(source)`.
//! JS/TS uses UTF-16 call-chain indices matching JavaScript string indices.

use regex::Regex;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiteralRoute {
    pub method: String,
    pub path: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RouteObservation {
    pub routes: Vec<LiteralRoute>,
    pub proven_dynamic: u32,
    pub unproven_route_shaped: u32,
    pub extra_candidates: u32,
}

const EMPTY_OBSERVATION: RouteObservation = RouteObservation {
    routes: Vec::new(),
    proven_dynamic: 0,
    unproven_route_shaped: 0,
    extra_candidates: 0,
};

const NODE_ROUTE_HTTP_METHODS: &str = "get|post|put|patch|delete|options|head|all";

fn is_node_route_method(method: &str) -> bool {
    // All contractual methods are ASCII. Case-insensitive comparison preserves
    // the prior to_ascii_lowercase lookup without one String per member.
    NODE_ROUTE_HTTP_METHODS
        .split('|')
        .any(|candidate| candidate.eq_ignore_ascii_case(method))
}

fn js_http_specifiers() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| {
        HashSet::from([
            "express",
            "express-promise-router",
            "fastify",
            "hono",
            "koa",
            "koa-router",
            "@koa/router",
            "@hapi/hapi",
            "hapi",
            "@nestjs/common",
            "@nestjs/core",
            "itty-router",
            "polka",
            "restify",
        ])
    })
}

fn js_http_router_exports() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| HashSet::from(["Router", "default", "Hono", "Server"]))
}

fn python_http_constructors_for(specifier: &str) -> HashSet<&'static str> {
    match specifier {
        "flask" => HashSet::from(["Flask", "Blueprint"]),
        "fastapi" => HashSet::from(["FastAPI", "APIRouter"]),
        "starlette.applications" | "starlette.routing" => HashSet::from(["Starlette", "Router"]),
        _ => HashSet::new(),
    }
}

fn go_http_methods_for(specifier: &str) -> HashSet<&'static str> {
    const ALL: &[&str] = &[
        "GET",
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "OPTIONS",
        "HEAD",
        "Any",
        "HandleFunc",
        "Handle",
    ];
    match specifier {
        "net/http" => HashSet::from(["HandleFunc", "Handle"]),
        "github.com/gin-gonic/gin" => ALL.iter().copied().collect(),
        "github.com/labstack/echo" | "github.com/labstack/echo/v4" => ALL.iter().copied().collect(),
        "github.com/go-chi/chi" | "github.com/go-chi/chi/v5" => ALL.iter().copied().collect(),
        "github.com/gorilla/mux" => HashSet::from(["HandleFunc", "Handle", "Methods"]),
        _ => HashSet::new(),
    }
}

fn is_node_ext(ext: &str) -> bool {
    matches!(
        ext,
        ".cjs" | ".cts" | ".js" | ".jsx" | ".mjs" | ".mts" | ".ts" | ".tsx"
    )
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("repository_routes regex")
}

fn rr_re_1_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"^[A-Za-z_$][A-Za-z0-9_$]*$"))
}

fn rr_re_2_assign() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?x)\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*new\s+([A-Za-z_$][A-Za-z0-9_$]*)"))
}

fn rr_re_3_import_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // No backrefs (unsupported by regex crate): alternate quote styles.
    RE.get_or_init(|| re(r#"(?x)\bimport\s+(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*)?(?:([A-Za-z_$][A-Za-z0-9_$]*)|\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)|\{([^}]*)\})\s+from\s+(?:'(@?[A-Za-z0-9_][A-Za-z0-9_./-]*)'|"(@?[A-Za-z0-9_][A-Za-z0-9_./-]*)")"#))
}

fn rr_re_4_named_import() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?x)^\s*(?:([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?|default\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))\s*$"))
}

fn rr_re_5_require_base() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?x)\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\s*\(\s*(?:'(@?[A-Za-z0-9_][A-Za-z0-9_./-]*)'|"(@?[A-Za-z0-9_][A-Za-z0-9_./-]*)")\s*\)"#))
}

fn rr_re_6_require_receiver_tail() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?x)^\s*(?:\(\s*|\.\s*Router\s*\()"))
}

fn rr_re_7_require_destructure() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?x)\b(?:const|let|var)\s+\{\s*([^}]*)\}\s*=\s*require\s*\(\s*(?:'(@?[A-Za-z0-9_][A-Za-z0-9_./-]*)'|"(@?[A-Za-z0-9_][A-Za-z0-9_./-]*)")\s*\)"#))
}

fn rr_re_8_named_require() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        re(r"(?x)^\s*([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*))?\s*$")
    })
}

fn rr_re_9_assign_call() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?xs)\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\(\s*[\s\S]*?\)|\.Router\s*\(\s*[\s\S]*?\)|new\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\(\s*[\s\S]*?\))"))
}

fn rr_re_10_use_mount() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?x)\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*use\s*\(\s*(?:(?:'[^']*'|"[^"]*"|`[^`]*`)\s*,\s*)?([A-Za-z_$][A-Za-z0-9_$]*)\s*[,)]"#))
}

fn rr_re_11_alias_assign() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?x)\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*[;,\n]"))
}

fn rr_re_12_has_new() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"\bnew\s+"))
}

fn rr_re_13_lit() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"^(?:'([^'\r\n]*)'|"([^"\r\n]*)"|`([^`\r\n]*)`)$"#))
}

fn rr_re_14_fn_like() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"^(?:async\s+)?(?:\(|function\b)"))
}

fn rr_re_15_ident() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"^[A-Za-z_$][A-Za-z0-9_$]*$"))
}

fn rr_re_16_suffix() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        re(r"(?i)(?:handler|middleware|controller|callback|requireUser|requireAdmin)$")
    })
}

fn rr_re_17_from_import() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?m)^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+([^\n#]+)"))
}

fn rr_re_18_named_py() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?x)^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$"))
}

fn rr_re_19_import_mod() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?m)^\s*import\s+([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?"))
}

fn rr_re_20_construct() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        re(r"(?x)\b([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)(?:\s*\.\s*([A-Za-z_]\w*))?\s*\(")
    })
}

fn rr_re_21_alias() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?m)\b([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*(?:[#\n]|$)"))
}

fn rr_re_22_decorator() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?xi)@\s*([A-Za-z_]\w*)\s*\.\s*(get|post|put|patch|delete|options|head|route)\s*\(\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")([^)]*)\)"#))
}

fn rr_re_23_methods_in_rest() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?i)['"](GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)['"]"#))
}

fn rr_re_24_import_line() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?m)^\s*(?:import\s+)?(?:([A-Za-z_]\w*)\s+)?["']([^"']+)["']"#))
}

fn rr_re_25_new_recv() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?x)\b([A-Za-z_]\w*)\s*:?=\s*([A-Za-z_]\w*)\s*\.\s*(?:New|Default|NewRouter|DefaultServeMux)\s*\("))
}

fn rr_re_26_call() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?xm)\b([A-Za-z_]\w*)\s*\.\s*(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Any|HandleFunc|Handle)\s*\(\s*(?:'([^'\r\n]*)'|"([^"\r\n]*)")"#))
}

fn rr_re_27_java() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?xm)@(Get|Post|Put|Patch|Delete)Mapping\s*\(\s*(?:value\s*=\s*)?(?:'([^'\r\n]+)'|"([^"\r\n]+)")"#))
}

fn rr_re_28_http_attr() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?xm)\[Http(Get|Post|Put|Patch|Delete|Options|Head)\s*\(\s*(?:'([^'\r\n]*)'|"([^"\r\n]*)")"#))
}

fn rr_re_29_map_verb() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        re(r#"(?xm)\bMap(Get|Post|Put|Patch|Delete)\s*\(\s*(?:'([^'\r\n]*)'|"([^"\r\n]*)")"#)
    })
}

fn rr_re_30_health() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?xm)\bMapHealthChecks\s*\(\s*(?:'([^'\r\n]*)'|"([^"\r\n]*)")"#))
}

fn rr_re_31_elixir() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r#"(?xim)^\s*(get|post|put|patch|delete|options|head)\s+(?:'([^'\r\n]+)'|"([^"\r\n]+)")"#))
}

fn rr_re_32_elixir() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?im)^\s*(?:get|post|put|patch|delete|options|head)\s+"))
}

fn rr_re_33_java() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"@(?:Get|Post|Put|Patch|Delete|Request)Mapping\s*\("))
}

fn rr_re_34_cs() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?:\[Http(?:Get|Post|Put|Patch|Delete|Options|Head)\s*\(|\bMap(?:Get|Post|Put|Patch|Delete|Methods|HealthChecks)\s*\()"))
}

fn rr_re_35_py() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?i)@(?:\w+\.)*(?:get|post|put|patch|delete|options|head|route)\s*\(|(?:FastAPI|APIRouter|Flask|Blueprint|Sanic|Quart)\s*\("))
}

fn rr_re_36_go() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?i)\.\s*(?:Any|Handle(?:Func)?|Methods|PathPrefix|GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s*\(|\b(?:http\.Handle|mux\.|gin\.|echo\.|chi\.)"))
}

fn rr_re_37_java() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"@(?:Get|Post|Put|Patch|Delete|Request)Mapping\s*\("))
}

fn rr_re_38_cs() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"\[Http(?:Get|Post|Put|Patch|Delete|Options|Head)\s*\(|\bMap(?:Get|Post|Put|Patch|Delete|Methods|HealthChecks)\s*\("))
}

fn rr_re_39_elixir() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"(?im)^\s*(?:get|post|put|patch|delete|options|head)\s+"))
}

/// Comment-masking view matching TypeScript `syntaxView` (string literals kept).
pub fn syntax_view(source: &str, source_extension: &str) -> String {
    let hash_comment = matches!(source_extension, ".py" | ".ex" | ".exs");
    let mut units = source.chars().peekable();
    let mut result = String::with_capacity(source.len());
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut line_comment = false;
    let mut block_comment = false;
    while let Some(character) = units.next() {
        let next = units.peek().copied().unwrap_or('\0');
        if line_comment {
            if character == '\n' {
                line_comment = false;
                result.push(character);
            } else {
                result.push(' ');
            }
            continue;
        }
        if block_comment {
            if character == '*' && next == '/' {
                block_comment = false;
                result.push_str("  ");
                units.next();
            } else {
                result.push(if character == '\n' { '\n' } else { ' ' });
            }
            continue;
        }
        if let Some(q) = quote {
            result.push(character);
            if escaped {
                escaped = false;
            } else if character == '\\' {
                escaped = true;
            } else if character == q {
                quote = None;
            }
            continue;
        }
        if character == '"' || character == '\'' || character == '`' {
            quote = Some(character);
            result.push(character);
        } else if hash_comment && character == '#' {
            line_comment = true;
            result.push(' ');
        } else if !hash_comment && character == '/' && next == '/' {
            line_comment = true;
            result.push_str("  ");
            units.next();
        } else if !hash_comment && character == '/' && next == '*' {
            block_comment = true;
            result.push_str("  ");
            units.next();
        } else {
            result.push(character);
        }
    }
    result
}

fn add_unique_name(target: &mut HashSet<String>, name: &str) {
    if rr_re_1_ident_re().is_match(name) {
        target.insert(name.to_owned());
    }
}

fn is_space_js(c: char) -> bool {
    c.is_whitespace()
}

/// `const app = new Hono<{ Variables: AppVariables }>()` — TypeScript generics
/// between ctor and `(`.
fn js_new_constructor_bindings(source: &str) -> Vec<(String, String)> {
    let mut bindings = Vec::new();
    for caps in rr_re_2_assign().captures_iter(source) {
        let m = caps.get(0).expect("matched constructor assignment");
        let left = caps.get(1).map(|g| g.as_str()).unwrap_or("").to_owned();
        let ctor = caps.get(2).map(|g| g.as_str()).unwrap_or("").to_owned();
        // Regex offsets are UTF-8 boundaries; inspect only the suffix of this match.
        let mut suffix = source[m.end()..].chars().peekable();
        while suffix.peek().is_some_and(|c| is_space_js(*c)) {
            suffix.next();
        }
        if suffix.peek() == Some(&'<') {
            let mut depth = 0i32;
            for character in suffix.by_ref() {
                if character == '<' {
                    depth += 1;
                } else if character == '>' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
            }
            while suffix.peek().is_some_and(|c| is_space_js(*c)) {
                suffix.next();
            }
        }
        if suffix.peek() == Some(&'(') {
            bindings.push((left, ctor));
        }
    }
    bindings
}

fn collect_js_ts_route_receivers(
    source: &str,
) -> (HashSet<String>, HashSet<String>, HashSet<String>) {
    let mut factories = HashSet::new();
    let mut routers = HashSet::new();
    let mut receivers = HashSet::new();

    for caps in rr_re_3_import_re().captures_iter(source) {
        let module_name = caps
            .get(5)
            .or_else(|| caps.get(6))
            .map(|g| g.as_str())
            .unwrap_or("");
        if !js_http_specifiers().contains(module_name) {
            continue;
        }
        let defaultish = caps
            .get(1)
            .or_else(|| caps.get(2))
            .or_else(|| caps.get(3))
            .map(|g| g.as_str());
        if let Some(name) = defaultish {
            add_unique_name(&mut factories, name);
        }
        for clause in caps.get(4).map(|g| g.as_str()).unwrap_or("").split(',') {
            let Some(named) = rr_re_4_named_import().captures(clause) else {
                continue;
            };
            if let Some(default_as) = named.get(3) {
                add_unique_name(&mut factories, default_as.as_str());
                continue;
            }
            let exported = named.get(1).map(|g| g.as_str()).unwrap_or("");
            let local = named.get(2).map(|g| g.as_str()).unwrap_or(exported);
            if js_http_router_exports().contains(exported) || exported == "default" {
                add_unique_name(&mut routers, local);
            } else {
                add_unique_name(&mut factories, local);
            }
        }
    }

    for caps in rr_re_5_require_base().captures_iter(source) {
        let module_name = caps
            .get(2)
            .or_else(|| caps.get(3))
            .map(|g| g.as_str())
            .unwrap_or("");
        if !js_http_specifiers().contains(module_name) {
            continue;
        }
        let name = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let end = caps.get(0).map(|g| g.end()).unwrap_or(0);
        let rest = &source[end..];
        if rr_re_6_require_receiver_tail().is_match(rest) {
            add_unique_name(&mut receivers, name);
        } else {
            add_unique_name(&mut factories, name);
        }
    }

    for caps in rr_re_7_require_destructure().captures_iter(source) {
        let module_name = caps
            .get(2)
            .or_else(|| caps.get(3))
            .map(|g| g.as_str())
            .unwrap_or("");
        if !js_http_specifiers().contains(module_name) {
            continue;
        }
        for clause in caps.get(1).map(|g| g.as_str()).unwrap_or("").split(',') {
            let Some(named) = rr_re_8_named_require().captures(clause) else {
                continue;
            };
            let exported = named.get(1).map(|g| g.as_str()).unwrap_or("");
            let local = named.get(2).map(|g| g.as_str()).unwrap_or(exported);
            if exported == "Router" {
                add_unique_name(&mut routers, local);
            } else {
                add_unique_name(&mut factories, local);
            }
        }
    }

    // No receiver can be derived without a framework seed. Inline require()
    // chains are independently proven by js_http_receiver_proven_before.
    if factories.is_empty() && routers.is_empty() && receivers.is_empty() {
        return (receivers, factories, routers);
    }
    // Regex captures and constructor parsing depend only on the immutable view,
    // not the fixed-point state. Borrow captures once, then propagate membership.
    let assignments: Vec<_> = rr_re_9_assign_call()
        .captures_iter(source)
        .map(|caps| {
            let left = caps.get(1).map(|g| g.as_str()).unwrap_or("");
            let right = caps.get(2).map(|g| g.as_str()).unwrap_or("");
            let text = caps.get(0).map(|g| g.as_str()).unwrap_or("");
            (
                left,
                right,
                text.contains(".Router"),
                rr_re_12_has_new().is_match(text),
            )
        })
        .collect();
    let constructors = js_new_constructor_bindings(source);
    let mounts: Vec<_> = rr_re_10_use_mount()
        .captures_iter(source)
        .map(|caps| {
            (
                caps.get(1).map(|g| g.as_str()).unwrap_or(""),
                caps.get(2).map(|g| g.as_str()).unwrap_or(""),
            )
        })
        .collect();
    let aliases: Vec<_> = rr_re_11_alias_assign()
        .captures_iter(source)
        .map(|caps| {
            (
                caps.get(1).map(|g| g.as_str()).unwrap_or(""),
                caps.get(2).map(|g| g.as_str()).unwrap_or(""),
            )
        })
        .collect();
    for _round in 0..8 {
        let before = receivers.len();
        for &(left, right, router_member, has_new) in &assignments {
            if router_member && factories.contains(right) {
                add_unique_name(&mut receivers, left);
            } else if has_new && routers.contains(right) {
                add_unique_name(&mut receivers, left);
            } else if factories.contains(right)
                || routers.contains(right)
                || receivers.contains(right)
            {
                add_unique_name(&mut receivers, left);
            }
        }
        for (left, ctor) in &constructors {
            if routers.contains(ctor) || factories.contains(ctor) {
                add_unique_name(&mut receivers, left);
            }
        }
        for &(owner, mounted) in &mounts {
            if receivers.contains(owner) {
                add_unique_name(&mut receivers, mounted);
            }
        }
        for &(left, right) in &aliases {
            if receivers.contains(right) {
                add_unique_name(&mut receivers, left);
            }
        }
        if receivers.len() == before {
            break;
        }
    }
    (receivers, factories, routers)
}

#[cfg(test)]
fn collect_js_ts_route_receivers_reference(
    source: &str,
) -> (HashSet<String>, HashSet<String>, HashSet<String>) {
    let mut factories = HashSet::new();
    let mut routers = HashSet::new();
    let mut receivers = HashSet::new();

    for caps in rr_re_3_import_re().captures_iter(source) {
        let module_name = caps
            .get(5)
            .or_else(|| caps.get(6))
            .map(|g| g.as_str())
            .unwrap_or("");
        if !js_http_specifiers().contains(module_name) {
            continue;
        }
        let defaultish = caps
            .get(1)
            .or_else(|| caps.get(2))
            .or_else(|| caps.get(3))
            .map(|g| g.as_str());
        if let Some(name) = defaultish {
            add_unique_name(&mut factories, name);
        }
        for clause in caps.get(4).map(|g| g.as_str()).unwrap_or("").split(',') {
            let Some(named) = rr_re_4_named_import().captures(clause) else {
                continue;
            };
            if let Some(default_as) = named.get(3) {
                add_unique_name(&mut factories, default_as.as_str());
                continue;
            }
            let exported = named.get(1).map(|g| g.as_str()).unwrap_or("");
            let local = named.get(2).map(|g| g.as_str()).unwrap_or(exported);
            if js_http_router_exports().contains(exported) || exported == "default" {
                add_unique_name(&mut routers, local);
            } else {
                add_unique_name(&mut factories, local);
            }
        }
    }

    for caps in rr_re_5_require_base().captures_iter(source) {
        let module_name = caps
            .get(2)
            .or_else(|| caps.get(3))
            .map(|g| g.as_str())
            .unwrap_or("");
        if !js_http_specifiers().contains(module_name) {
            continue;
        }
        let name = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let end = caps.get(0).map(|g| g.end()).unwrap_or(0);
        let rest = &source[end..];
        if rr_re_6_require_receiver_tail().is_match(rest) {
            add_unique_name(&mut receivers, name);
        } else {
            add_unique_name(&mut factories, name);
        }
    }

    for caps in rr_re_7_require_destructure().captures_iter(source) {
        let module_name = caps
            .get(2)
            .or_else(|| caps.get(3))
            .map(|g| g.as_str())
            .unwrap_or("");
        if !js_http_specifiers().contains(module_name) {
            continue;
        }
        for clause in caps.get(1).map(|g| g.as_str()).unwrap_or("").split(',') {
            let Some(named) = rr_re_8_named_require().captures(clause) else {
                continue;
            };
            let exported = named.get(1).map(|g| g.as_str()).unwrap_or("");
            let local = named.get(2).map(|g| g.as_str()).unwrap_or(exported);
            if exported == "Router" {
                add_unique_name(&mut routers, local);
            } else {
                add_unique_name(&mut factories, local);
            }
        }
    }

    for _round in 0..8 {
        let before = receivers.len();
        for caps in rr_re_9_assign_call().captures_iter(source) {
            let left = caps.get(1).map(|g| g.as_str()).unwrap_or("");
            let right = caps.get(2).map(|g| g.as_str()).unwrap_or("");
            let text = caps.get(0).map(|g| g.as_str()).unwrap_or("");
            if text.contains(".Router") && factories.contains(right) {
                add_unique_name(&mut receivers, left);
            } else if rr_re_12_has_new().is_match(text) && routers.contains(right) {
                add_unique_name(&mut receivers, left);
            } else if factories.contains(right)
                || routers.contains(right)
                || receivers.contains(right)
            {
                add_unique_name(&mut receivers, left);
            }
        }
        for (left, ctor) in js_new_constructor_bindings(source) {
            if routers.contains(&ctor) || factories.contains(&ctor) {
                add_unique_name(&mut receivers, &left);
            }
        }
        for caps in rr_re_10_use_mount().captures_iter(source) {
            let owner = caps.get(1).map(|g| g.as_str()).unwrap_or("");
            let mounted = caps.get(2).map(|g| g.as_str()).unwrap_or("");
            if receivers.contains(owner) {
                add_unique_name(&mut receivers, mounted);
            }
        }
        for caps in rr_re_11_alias_assign().captures_iter(source) {
            let left = caps.get(1).map(|g| g.as_str()).unwrap_or("");
            let right = caps.get(2).map(|g| g.as_str()).unwrap_or("");
            if receivers.contains(right) {
                add_unique_name(&mut receivers, left);
            }
        }
        if receivers.len() == before {
            break;
        }
    }
    (receivers, factories, routers)
}

// --- ECMAScript call-chain scan (UTF-16 indices) ---

#[derive(Clone, Debug)]
enum EcmascriptTokenKind {
    Ident,
    String,
    Punct,
    Number,
}

#[derive(Clone, Debug)]
struct EcmascriptToken {
    kind: EcmascriptTokenKind,
    value: Cow<'static, str>,
    /// UTF-16 code unit index (JavaScript string index).
    index: usize,
}

#[derive(Clone, Debug)]
enum EcmascriptCallChainStep<'a> {
    Member { name: &'a str },
    Call { open_paren: usize },
}

#[derive(Clone, Debug)]
struct EcmascriptCallChain<'a> {
    root: &'a str,
    used_new: bool,
    require_specifier: Option<String>,
    steps: &'a [EcmascriptCallChainStep<'a>],
}

fn unit_at(units: &[u16], index: usize) -> Option<char> {
    let u = *units.get(index)?;
    if (0xD800..=0xDBFF).contains(&u) {
        let low = *units.get(index + 1)?;
        if (0xDC00..=0xDFFF).contains(&low) {
            let cp = 0x10000 + (((u as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
            return char::from_u32(cp);
        }
        return None;
    }
    if (0xDC00..=0xDFFF).contains(&u) {
        return None;
    }
    char::from_u32(u as u32)
}

fn unit_width(units: &[u16], index: usize) -> usize {
    let Some(u) = units.get(index) else {
        return 0;
    };
    if (0xD800..=0xDBFF).contains(u) {
        if let Some(low) = units.get(index + 1) {
            if (0xDC00..=0xDFFF).contains(low) {
                return 2;
            }
        }
    }
    1
}

fn slice_utf16(units: &[u16], start: usize, end: usize) -> String {
    String::from_utf16_lossy(&units[start.min(units.len())..end.min(units.len())])
}

fn is_ident_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c == '$'
}

fn is_ident_continue(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

fn is_digit(c: char) -> bool {
    c.is_ascii_digit()
}

fn skip_line_comment(units: &[u16], index: usize) -> usize {
    let mut cursor = index + 2;
    while cursor < units.len() {
        if unit_at(units, cursor) == Some('\n') {
            break;
        }
        cursor += unit_width(units, cursor);
    }
    cursor
}

fn skip_block_comment(units: &[u16], index: usize) -> usize {
    let mut cursor = index + 2;
    while cursor < units.len() {
        if unit_at(units, cursor) == Some('*') && unit_at(units, cursor + 1) == Some('/') {
            return cursor + 2;
        }
        cursor += unit_width(units, cursor);
    }
    units.len()
}

fn read_string(units: &[u16], index: usize, quote: char) -> (String, usize) {
    let mut cursor = index + 1;
    let mut escaped = false;
    if quote == '`' {
        let mut template_depth = 0i32;
        while cursor < units.len() {
            let Some(ch) = unit_at(units, cursor) else {
                break;
            };
            let width = unit_width(units, cursor);
            if escaped {
                escaped = false;
                cursor += width;
                continue;
            }
            if ch == '\\' {
                escaped = true;
                cursor += width;
                continue;
            }
            if ch == '`' && template_depth == 0 {
                return (slice_utf16(units, index, cursor + 1), cursor + 1);
            }
            if ch == '$' && unit_at(units, cursor + 1) == Some('{') {
                template_depth += 1;
                cursor += 2;
                continue;
            }
            if ch == '{' && template_depth > 0 {
                template_depth += 1;
                cursor += 1;
                continue;
            }
            if ch == '}' && template_depth > 0 {
                template_depth -= 1;
                cursor += 1;
                continue;
            }
            cursor += width;
        }
        return (slice_utf16(units, index, units.len()), units.len());
    }
    while cursor < units.len() {
        let Some(ch) = unit_at(units, cursor) else {
            break;
        };
        let width = unit_width(units, cursor);
        if escaped {
            escaped = false;
            cursor += width;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            cursor += width;
            continue;
        }
        if ch == quote {
            return (slice_utf16(units, index, cursor + 1), cursor + 1);
        }
        if ch == '\n' {
            break;
        }
        cursor += width;
    }
    (slice_utf16(units, index, cursor), cursor)
}

fn read_regex(units: &[u16], index: usize) -> usize {
    let mut cursor = index + 1;
    let mut escaped = false;
    let mut character_class = false;
    while cursor < units.len() {
        let Some(ch) = unit_at(units, cursor) else {
            break;
        };
        let width = unit_width(units, cursor);
        if escaped {
            escaped = false;
            cursor += width;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            cursor += width;
            continue;
        }
        if ch == '[' && !character_class {
            character_class = true;
            cursor += 1;
            continue;
        }
        if ch == ']' && character_class {
            character_class = false;
            cursor += 1;
            continue;
        }
        if ch == '/' && !character_class {
            cursor += 1;
            while cursor < units.len() {
                if let Some(f) = unit_at(units, cursor) {
                    if f.is_ascii_alphabetic() {
                        cursor += 1;
                        continue;
                    }
                }
                break;
            }
            return cursor;
        }
        if ch == '\n' {
            return cursor;
        }
        cursor += width;
    }
    cursor
}

fn can_start_regex(previous: Option<&EcmascriptToken>) -> bool {
    const PREFIX: &[&str] = &[
        "(", ",", "=", ":", ";", "!", "&", "|", "?", "{", "[", "}", "+", "-", "*", "%", "~", "^",
        "<", ">",
    ];
    match previous {
        None => true,
        Some(t) if matches!(t.kind, EcmascriptTokenKind::Punct) => {
            PREFIX.contains(&t.value.as_ref())
        }
        _ => false,
    }
}

// Punctuation has no source ownership: borrow static text instead of allocating
// a tiny String per token. Identifier/literal spelling remains owned verbatim.
fn punctuation_text(ch: char) -> Cow<'static, str> {
    match ch {
        '(' => Cow::Borrowed("("),
        ')' => Cow::Borrowed(")"),
        '[' => Cow::Borrowed("["),
        ']' => Cow::Borrowed("]"),
        '{' => Cow::Borrowed("{"),
        '}' => Cow::Borrowed("}"),
        ',' => Cow::Borrowed(","),
        '.' => Cow::Borrowed("."),
        ';' => Cow::Borrowed(";"),
        ':' => Cow::Borrowed(":"),
        '=' => Cow::Borrowed("="),
        '!' => Cow::Borrowed("!"),
        '?' => Cow::Borrowed("?"),
        '&' => Cow::Borrowed("&"),
        '|' => Cow::Borrowed("|"),
        '+' => Cow::Borrowed("+"),
        '-' => Cow::Borrowed("-"),
        '*' => Cow::Borrowed("*"),
        '%' => Cow::Borrowed("%"),
        '~' => Cow::Borrowed("~"),
        '^' => Cow::Borrowed("^"),
        '<' => Cow::Borrowed("<"),
        '>' => Cow::Borrowed(">"),
        '@' => Cow::Borrowed("@"),
        '/' => Cow::Borrowed("/"),
        '#' => Cow::Borrowed("#"),
        _ => Cow::Owned(ch.to_string()),
    }
}

fn tokenize_ecmascript(units: &[u16]) -> Vec<EcmascriptToken> {
    let mut tokens = Vec::new();
    let mut index = 0usize;
    while index < units.len() {
        let Some(ch) = unit_at(&units, index) else {
            index += 1;
            continue;
        };
        if matches!(ch, ' ' | '\t' | '\n' | '\r' | '\u{000b}' | '\u{000c}') {
            index += 1;
            continue;
        }
        if ch == '/' && unit_at(&units, index + 1) == Some('/') {
            index = skip_line_comment(&units, index);
            continue;
        }
        if ch == '/' && unit_at(&units, index + 1) == Some('*') {
            index = skip_block_comment(&units, index);
            continue;
        }
        if ch == '/' && can_start_regex(tokens.last()) {
            index = read_regex(&units, index);
            continue;
        }
        if ch == '"' || ch == '\'' || ch == '`' {
            let (value, end) = read_string(&units, index, ch);
            tokens.push(EcmascriptToken {
                kind: EcmascriptTokenKind::String,
                value: value.into(),
                index,
            });
            index = end;
            continue;
        }
        if is_ident_start(ch) {
            let start = index;
            let mut cursor = index + unit_width(&units, index);
            while cursor < units.len() {
                if let Some(c) = unit_at(&units, cursor) {
                    if is_ident_continue(c) {
                        cursor += unit_width(&units, cursor);
                        continue;
                    }
                }
                break;
            }
            tokens.push(EcmascriptToken {
                kind: EcmascriptTokenKind::Ident,
                value: slice_utf16(&units, start, cursor).into(),
                index: start,
            });
            index = cursor;
            continue;
        }
        if is_digit(ch) {
            let start = index;
            let mut cursor = index + 1;
            while cursor < units.len() {
                if unit_at(&units, cursor).is_some_and(is_digit) {
                    cursor += 1;
                } else {
                    break;
                }
            }
            tokens.push(EcmascriptToken {
                kind: EcmascriptTokenKind::Number,
                value: slice_utf16(&units, start, cursor).into(),
                index: start,
            });
            index = cursor;
            continue;
        }
        tokens.push(EcmascriptToken {
            kind: EcmascriptTokenKind::Punct,
            value: punctuation_text(ch),
            index,
        });
        index += unit_width(&units, index);
    }
    tokens
}

#[cfg(test)]
fn tokenize_ecmascript_owned_punctuation_reference(units: &[u16]) -> Vec<EcmascriptToken> {
    let mut tokens = Vec::new();
    let mut index = 0usize;
    while index < units.len() {
        let Some(ch) = unit_at(&units, index) else {
            index += 1;
            continue;
        };
        if matches!(ch, ' ' | '\t' | '\n' | '\r' | '\u{000b}' | '\u{000c}') {
            index += 1;
            continue;
        }
        if ch == '/' && unit_at(&units, index + 1) == Some('/') {
            index = skip_line_comment(&units, index);
            continue;
        }
        if ch == '/' && unit_at(&units, index + 1) == Some('*') {
            index = skip_block_comment(&units, index);
            continue;
        }
        if ch == '/' && can_start_regex(tokens.last()) {
            index = read_regex(&units, index);
            continue;
        }
        if ch == '"' || ch == '\'' || ch == '`' {
            let (value, end) = read_string(&units, index, ch);
            tokens.push(EcmascriptToken {
                kind: EcmascriptTokenKind::String,
                value: value.into(),
                index,
            });
            index = end;
            continue;
        }
        if is_ident_start(ch) {
            let start = index;
            let mut cursor = index + unit_width(&units, index);
            while cursor < units.len() {
                if let Some(c) = unit_at(&units, cursor) {
                    if is_ident_continue(c) {
                        cursor += unit_width(&units, cursor);
                        continue;
                    }
                }
                break;
            }
            tokens.push(EcmascriptToken {
                kind: EcmascriptTokenKind::Ident,
                value: slice_utf16(&units, start, cursor).into(),
                index: start,
            });
            index = cursor;
            continue;
        }
        if is_digit(ch) {
            let start = index;
            let mut cursor = index + 1;
            while cursor < units.len() {
                if unit_at(&units, cursor).is_some_and(is_digit) {
                    cursor += 1;
                } else {
                    break;
                }
            }
            tokens.push(EcmascriptToken {
                kind: EcmascriptTokenKind::Number,
                value: slice_utf16(&units, start, cursor).into(),
                index: start,
            });
            index = cursor;
            continue;
        }
        tokens.push(EcmascriptToken {
            kind: EcmascriptTokenKind::Punct,
            value: Cow::Owned(ch.to_string()),
            index,
        });
        index += unit_width(&units, index);
    }
    tokens
}

fn skip_balanced(
    tokens: &[EcmascriptToken],
    start: usize,
    open: &str,
    close: &str,
) -> Option<usize> {
    if !matches!(
        tokens.get(start).map(|t| &t.kind),
        Some(EcmascriptTokenKind::Punct)
    ) || tokens.get(start).map(|t| t.value.as_ref()) != Some(open)
    {
        return None;
    }
    let mut depth = 0i32;
    for (index, token) in tokens.iter().enumerate().skip(start) {
        if !matches!(token.kind, EcmascriptTokenKind::Punct) {
            continue;
        }
        if token.value == open {
            depth += 1;
        } else if token.value == close {
            depth -= 1;
            if depth == 0 {
                return Some(index + 1);
            }
        }
    }
    None
}

fn literal_specifier(token: Option<&EcmascriptToken>) -> Option<String> {
    let token = token?;
    if !matches!(token.kind, EcmascriptTokenKind::String) || token.value.len() < 2 {
        return None;
    }
    let quote = token.value.chars().next()?;
    if quote != '\'' && quote != '"' {
        return None;
    }
    if token.value.chars().last() != Some(quote) {
        return None;
    }
    let inner = &token.value[quote.len_utf8()..token.value.len() - quote.len_utf8()];
    if inner.contains('\\') || inner.contains('\0') || inner.contains("${") {
        return None;
    }
    Some(inner.to_owned())
}

fn visit_ecmascript_call_chains(units: &[u16], mut visit: impl FnMut(&EcmascriptCallChain<'_>)) {
    let tokens = tokenize_ecmascript(units);
    let mut steps = Vec::new();
    let mut index = 0usize;
    while index < tokens.len() {
        let token = &tokens[index];
        if !matches!(token.kind, EcmascriptTokenKind::Ident) {
            index += 1;
            continue;
        }
        let previous = if index > 0 {
            Some(&tokens[index - 1])
        } else {
            None
        };
        if matches!(previous.map(|t| &t.kind), Some(EcmascriptTokenKind::Punct))
            && previous.map(|t| t.value.as_ref()) == Some(".")
        {
            index += 1;
            continue;
        }
        let used_new = matches!(previous.map(|t| &t.kind), Some(EcmascriptTokenKind::Ident))
            && previous.map(|t| t.value.as_ref()) == Some("new");
        let root = token.value.as_ref();
        steps.clear();
        let mut require_specifier = None;
        let mut cursor = index + 1;
        if root == "require"
            && matches!(
                tokens.get(cursor).map(|t| &t.kind),
                Some(EcmascriptTokenKind::Punct)
            )
            && tokens.get(cursor).map(|t| t.value.as_ref()) == Some("(")
        {
            require_specifier = literal_specifier(tokens.get(cursor + 1));
        }
        while cursor < tokens.len() {
            let current = &tokens[cursor];
            if matches!(current.kind, EcmascriptTokenKind::Punct) && current.value == "(" {
                let Some(next) = skip_balanced(&tokens, cursor, "(", ")") else {
                    break;
                };
                steps.push(EcmascriptCallChainStep::Call {
                    open_paren: current.index,
                });
                cursor = next;
                continue;
            }
            if matches!(current.kind, EcmascriptTokenKind::Punct) && current.value == "." {
                let member = tokens.get(cursor + 1);
                if !matches!(member.map(|t| &t.kind), Some(EcmascriptTokenKind::Ident)) {
                    break;
                }
                steps.push(EcmascriptCallChainStep::Member {
                    name: member.expect("ident").value.as_ref(),
                });
                cursor += 2;
                continue;
            }
            break;
        }
        if !steps.is_empty() {
            visit(&EcmascriptCallChain {
                root,
                used_new,
                require_specifier,
                steps: &steps,
            });
        }
        index = (index + 1).max(cursor);
    }
}

#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq)]
enum OwnedCallChainStep {
    Member { name: String },
    Call { open_paren: usize },
}
#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct OwnedCallChain {
    root: String,
    used_new: bool,
    require_specifier: Option<String>,
    steps: Vec<OwnedCallChainStep>,
}

#[cfg(test)]
fn scan_ecmascript_call_chains_owned_reference(units: &[u16]) -> Vec<OwnedCallChain> {
    let tokens = tokenize_ecmascript(units);
    let mut chains = Vec::new();
    let mut index = 0usize;
    while index < tokens.len() {
        let token = &tokens[index];
        if !matches!(token.kind, EcmascriptTokenKind::Ident) {
            index += 1;
            continue;
        }
        let previous = if index > 0 {
            Some(&tokens[index - 1])
        } else {
            None
        };
        if matches!(previous.map(|t| &t.kind), Some(EcmascriptTokenKind::Punct))
            && previous.map(|t| t.value.as_ref()) == Some(".")
        {
            index += 1;
            continue;
        }
        let used_new = matches!(previous.map(|t| &t.kind), Some(EcmascriptTokenKind::Ident))
            && previous.map(|t| t.value.as_ref()) == Some("new");
        let root = token.value.clone().into_owned();
        let mut steps = Vec::new();
        let mut require_specifier = None;
        let mut cursor = index + 1;
        if root == "require"
            && matches!(
                tokens.get(cursor).map(|t| &t.kind),
                Some(EcmascriptTokenKind::Punct)
            )
            && tokens.get(cursor).map(|t| t.value.as_ref()) == Some("(")
        {
            require_specifier = literal_specifier(tokens.get(cursor + 1));
        }
        while cursor < tokens.len() {
            let current = &tokens[cursor];
            if matches!(current.kind, EcmascriptTokenKind::Punct) && current.value == "(" {
                let Some(next) = skip_balanced(&tokens, cursor, "(", ")") else {
                    break;
                };
                steps.push(OwnedCallChainStep::Call {
                    open_paren: current.index,
                });
                cursor = next;
                continue;
            }
            if matches!(current.kind, EcmascriptTokenKind::Punct) && current.value == "." {
                let member = tokens.get(cursor + 1);
                if !matches!(member.map(|t| &t.kind), Some(EcmascriptTokenKind::Ident)) {
                    break;
                }
                steps.push(OwnedCallChainStep::Member {
                    name: member.expect("ident").value.clone().into_owned(),
                });
                cursor += 2;
                continue;
            }
            break;
        }
        if !steps.is_empty() {
            chains.push(OwnedCallChain {
                root,
                used_new,
                require_specifier,
                steps,
            });
        }
        index = (index + 1).max(cursor);
    }
    chains
}

#[cfg(test)]
fn char_index_to_byte(source: &str, utf16_index: usize) -> Option<usize> {
    let mut u = 0usize;
    for (byte_i, ch) in source.char_indices() {
        if u == utf16_index {
            return Some(byte_i);
        }
        u += ch.len_utf16();
        if u > utf16_index {
            return None;
        }
    }
    if u == utf16_index {
        Some(source.len())
    } else {
        None
    }
}

fn split_top_level_call_args(units: &[u16], open_paren: usize) -> Option<Vec<String>> {
    if open_paren >= units.len() || unit_at(&units, open_paren) != Some('(') {
        return None;
    }
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut start = open_paren + 1;
    let mut args = Vec::new();
    let mut index = open_paren;
    while index < units.len() {
        let Some(character) = unit_at(&units, index) else {
            break;
        };
        let width = unit_width(&units, index);
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if character == '\\' {
                escaped = true;
            } else if character == q {
                quote = None;
            }
            index += width;
            continue;
        }
        if character == '"' || character == '\'' || character == '`' {
            quote = Some(character);
            index += width;
            continue;
        }
        if character == '(' || character == '{' || character == '[' {
            depth += 1;
            index += 1;
            continue;
        }
        if character == ')' || character == '}' || character == ']' {
            if character == ')' && depth == 1 {
                let chunk = slice_utf16(&units, start, index);
                args.push(chunk.trim().to_owned());
                return Some(args.into_iter().filter(|v| !v.is_empty()).collect());
            }
            depth -= 1;
            index += 1;
            continue;
        }
        if character == ',' && depth == 1 {
            let chunk = slice_utf16(&units, start, index);
            args.push(chunk.trim().to_owned());
            start = index + 1;
        }
        index += width;
    }
    None
}

fn literal_route_path(argument: &str) -> Option<String> {
    let caps = rr_re_13_lit().captures(argument.trim())?;
    let route_path = caps
        .get(1)
        .or_else(|| caps.get(2))
        .or_else(|| caps.get(3))?
        .as_str();
    if route_path.contains('\\')
        || route_path.contains('\0')
        || route_path.contains("${")
        || route_path.len() > 2_048
    {
        return None;
    }
    Some(route_path.to_owned())
}

fn looks_like_route_handler_arg(argument: &str) -> bool {
    let trimmed = argument.trim();
    if trimmed.is_empty() {
        return false;
    }

    if rr_re_14_fn_like().is_match(trimmed) {
        return true;
    }
    if trimmed.contains("=>") {
        return true;
    }

    if rr_re_15_ident().is_match(trimmed) {
        return rr_re_16_suffix().is_match(trimmed);
    }
    false
}

fn is_route_shaped_call(method: &str, args: &[String]) -> bool {
    if !is_node_route_method(method) {
        return false;
    }
    if args.is_empty() {
        return false;
    }
    if let Some(path) = literal_route_path(&args[0]) {
        return path.starts_with('/') || path.starts_with('*') || path.is_empty();
    }
    if args.len() < 2 {
        return false;
    }
    args[1..]
        .iter()
        .any(|arg| looks_like_route_handler_arg(arg))
}

struct Extraction {
    routes: Vec<LiteralRoute>,
    proven_dynamic: u32,
    unproven_route_shaped: u32,
}

fn record_js_ts_route_call(
    units: &[u16],
    receiver_proven: bool,
    method: &str,
    open_paren: usize,
    routes: &mut Vec<LiteralRoute>,
    counts: &mut (u32, u32),
) {
    let args = split_top_level_call_args(units, open_paren);
    let Some(args) = args else {
        if receiver_proven {
            counts.0 += 1;
        } else if is_node_route_method(method) {
            counts.1 += 1;
        }
        return;
    };
    let shaped = is_route_shaped_call(method, &args);
    if !receiver_proven {
        if shaped {
            counts.1 += 1;
        }
        return;
    }
    if let Some(route_path) = literal_route_path(args.first().map(String::as_str).unwrap_or("")) {
        routes.push(LiteralRoute {
            method: method.to_ascii_uppercase(),
            path: route_path,
        });
        return;
    }
    counts.0 += 1;
}

fn js_http_receiver_proven_before(
    chain: &EcmascriptCallChain<'_>,
    member_index: usize,
    receivers: &HashSet<String>,
    factories: &HashSet<String>,
    routers: &HashSet<String>,
) -> bool {
    let mut ident_factory = factories.contains(chain.root)
        || chain
            .require_specifier
            .as_deref()
            .is_some_and(|s| js_http_specifiers().contains(s));
    let mut ident_router = routers.contains(chain.root);
    let mut value_receiver = receivers.contains(chain.root);
    let mut pending_construct = chain.used_new && (ident_factory || ident_router);
    for index in 0..member_index {
        let Some(step) = chain.steps.get(index) else {
            continue;
        };
        match step {
            EcmascriptCallChainStep::Member { name } => {
                if js_http_router_exports().contains(*name) && ident_factory {
                    ident_router = true;
                    ident_factory = false;
                    value_receiver = false;
                }
            }
            EcmascriptCallChainStep::Call { .. } => {
                if pending_construct || ident_factory || ident_router || value_receiver {
                    value_receiver = true;
                    pending_construct = false;
                    ident_factory = false;
                    ident_router = false;
                }
            }
        }
    }
    value_receiver
}

fn extract_js_ts_routes(source: &str) -> Extraction {
    let (receivers, factories, routers) = collect_js_ts_route_receivers(source);
    let mut routes = Vec::new();
    let mut counts = (0u32, 0u32);
    // One immutable UTF-16 view feeds tokenization and every argument parser.
    let units: Vec<u16> = source.encode_utf16().collect();
    visit_ecmascript_call_chains(&units, |chain| {
        for step_index in 0..chain.steps.len() {
            let Some(EcmascriptCallChainStep::Member { name }) = chain.steps.get(step_index) else {
                continue;
            };
            let Some(EcmascriptCallChainStep::Call { open_paren }) =
                chain.steps.get(step_index + 1)
            else {
                continue;
            };
            if !is_node_route_method(name) {
                continue;
            }
            let proven =
                js_http_receiver_proven_before(chain, step_index, &receivers, &factories, &routers);
            record_js_ts_route_call(&units, proven, name, *open_paren, &mut routes, &mut counts);
        }
    });
    Extraction {
        routes,
        proven_dynamic: counts.0,
        unproven_route_shaped: counts.1,
    }
}

fn collect_python_route_receivers(source: &str) -> HashSet<String> {
    let mut constructors = HashSet::new();
    let mut modules: HashMap<String, HashSet<&'static str>> = HashMap::new();
    let mut receivers = HashSet::new();

    for caps in rr_re_17_from_import().captures_iter(source) {
        let imported = python_http_constructors_for(caps.get(1).map(|g| g.as_str()).unwrap_or(""));
        if imported.is_empty() {
            continue;
        }
        for clause in caps.get(2).map(|g| g.as_str()).unwrap_or("").split(',') {
            let Some(named) = rr_re_18_named_py().captures(clause) else {
                continue;
            };
            let exported = named.get(1).map(|g| g.as_str()).unwrap_or("");
            if !imported.contains(exported) {
                continue;
            }
            let local = named.get(2).map(|g| g.as_str()).unwrap_or(exported);
            add_unique_name(&mut constructors, local);
        }
    }

    for caps in rr_re_19_import_mod().captures_iter(source) {
        let specifier = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let imported = python_http_constructors_for(specifier);
        if imported.is_empty() {
            continue;
        }
        let alias = caps
            .get(2)
            .map(|g| g.as_str())
            .unwrap_or_else(|| specifier.rsplit('.').next().unwrap_or(specifier));
        modules.insert(alias.to_owned(), imported);
    }

    for caps in rr_re_20_construct().captures_iter(source) {
        let left = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let owner = caps.get(2).map(|g| g.as_str()).unwrap_or("");
        if let Some(member) = caps.get(3).map(|g| g.as_str()) {
            if modules.get(owner).is_some_and(|set| set.contains(member)) {
                add_unique_name(&mut receivers, left);
            }
        } else if constructors.contains(owner) {
            add_unique_name(&mut receivers, left);
        }
    }

    for _ in 0..4 {
        let before = receivers.len();
        for caps in rr_re_21_alias().captures_iter(source) {
            let left = caps.get(1).map(|g| g.as_str()).unwrap_or("");
            let right = caps.get(2).map(|g| g.as_str()).unwrap_or("");
            if receivers.contains(right) {
                add_unique_name(&mut receivers, left);
            }
        }
        if receivers.len() == before {
            break;
        }
    }
    receivers
}

fn extract_python_routes(source: &str) -> Extraction {
    let receivers = collect_python_route_receivers(source);
    let mut routes = Vec::new();
    let mut proven_dynamic = 0u32;
    let mut unproven_route_shaped = 0u32;

    for caps in rr_re_22_decorator().captures_iter(source) {
        let receiver = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let method_name = caps
            .get(2)
            .map(|g| g.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let route_path = caps
            .get(3)
            .or_else(|| caps.get(4))
            .map(|g| g.as_str())
            .unwrap_or("");
        let rest = caps.get(5).map(|g| g.as_str()).unwrap_or("");
        let proven = receivers.contains(receiver);
        if route_path.is_empty()
            || route_path.len() > 2_048
            || route_path.contains('\\')
            || route_path.contains('\0')
            || route_path.contains("${")
        {
            if proven {
                proven_dynamic += 1;
            } else {
                unproven_route_shaped += 1;
            }
            continue;
        }
        if !proven {
            unproven_route_shaped += 1;
            continue;
        }
        if method_name == "route" {
            let methods: Vec<String> = rr_re_23_methods_in_rest()
                .captures_iter(rest)
                .filter_map(|m| m.get(1).map(|g| g.as_str().to_ascii_uppercase()))
                .collect();
            if methods.is_empty() {
                routes.push(LiteralRoute {
                    method: "GET".into(),
                    path: route_path.to_owned(),
                });
            } else {
                for method in methods {
                    routes.push(LiteralRoute {
                        method,
                        path: route_path.to_owned(),
                    });
                }
            }
            continue;
        }
        routes.push(LiteralRoute {
            method: method_name.to_ascii_uppercase(),
            path: route_path.to_owned(),
        });
    }
    Extraction {
        routes,
        proven_dynamic,
        unproven_route_shaped,
    }
}

fn collect_go_imported_http_packages(
    source: &str,
) -> (HashMap<String, HashSet<&'static str>>, HashSet<String>) {
    let mut packages: HashMap<String, HashSet<&'static str>> = HashMap::new();
    let mut non_http = HashSet::new();

    for caps in rr_re_24_import_line().captures_iter(source) {
        let specifier = caps.get(2).map(|g| g.as_str()).unwrap_or("");
        let methods = go_http_methods_for(specifier);
        let alias = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let name = if alias.is_empty() {
            specifier.rsplit('/').next().unwrap_or(specifier).to_owned()
        } else {
            alias.to_owned()
        };
        if specifier == "log/slog" && alias != "_" && alias != "." {
            non_http.insert(name.clone());
        }
        if !methods.is_empty() {
            packages.entry(name).or_default().extend(methods);
        }
    }
    (packages, non_http)
}

fn extract_go_routes(source: &str) -> Extraction {
    let (packages, mut non_http) = collect_go_imported_http_packages(source);
    // Conservative shadow detection: a parameter/variable using an import alias
    // revokes the negative package proof. Proven router construction below wins.
    static SHADOW: OnceLock<Regex> = OnceLock::new();
    for caps in SHADOW
        .get_or_init(|| re(r"\b([A-Za-z_]\w*)(?:\s*:?=|\s+[*A-Za-z_])"))
        .captures_iter(source)
    {
        non_http.remove(caps.get(1).unwrap().as_str());
    }
    let mut receivers: HashMap<String, HashSet<&'static str>> = packages;

    for caps in rr_re_25_new_recv().captures_iter(source) {
        let right = caps.get(2).map(|g| g.as_str()).unwrap_or("");
        let left = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        if let Some(methods) = receivers.get(right).cloned() {
            receivers.insert(left.to_owned(), methods);
        }
    }
    let mut routes = Vec::new();
    let mut proven_dynamic = 0u32;
    let mut unproven_route_shaped = 0u32;

    for caps in rr_re_26_call().captures_iter(source) {
        let receiver = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let method_name = caps.get(2).map(|g| g.as_str()).unwrap_or("");
        let route_path = caps
            .get(3)
            .or_else(|| caps.get(4))
            .map(|g| g.as_str())
            .unwrap_or("");
        let proven = receivers
            .get(receiver)
            .is_some_and(|set| set.contains(method_name));
        if !proven && non_http.contains(receiver) {
            continue;
        }
        if route_path.is_empty()
            || route_path.len() > 2_048
            || route_path.contains('\\')
            || route_path.contains('\0')
        {
            if proven {
                proven_dynamic += 1;
            } else {
                unproven_route_shaped += 1;
            }
            continue;
        }
        if !proven {
            unproven_route_shaped += 1;
            continue;
        }
        let method = if method_name == "HandleFunc" || method_name == "Handle" {
            "GET".to_owned()
        } else {
            method_name.to_ascii_uppercase()
        };
        let method = if method == "ANY" {
            "GET".to_owned()
        } else {
            method
        };
        routes.push(LiteralRoute {
            method,
            path: route_path.to_owned(),
        });
    }
    Extraction {
        routes,
        proven_dynamic,
        unproven_route_shaped,
    }
}

fn append_matches(
    source: &str,
    expression: &Regex,
    method_index: usize,
    path_indexes: &[usize],
    routes: &mut Vec<LiteralRoute>,
) {
    for caps in expression.captures_iter(source) {
        let method = caps
            .get(method_index)
            .map(|g| g.as_str().to_ascii_uppercase());
        let route_path = path_indexes
            .iter()
            .find_map(|&index| caps.get(index).map(|g| g.as_str()));
        let (Some(method), Some(route_path)) = (method, route_path) else {
            continue;
        };
        if route_path.len() <= 2_048
            && !route_path.contains('\\')
            && !route_path.contains('\0')
            && !route_path.contains("${")
        {
            routes.push(LiteralRoute {
                method,
                path: route_path.to_owned(),
            });
        }
    }
}

pub fn unique_sorted_routes(routes: Vec<LiteralRoute>) -> Vec<LiteralRoute> {
    let mut map: BTreeMap<String, LiteralRoute> = BTreeMap::new();
    for route in routes {
        let path = if route.path.is_empty() {
            "/".to_owned()
        } else {
            route.path
        };
        let normalized = LiteralRoute {
            method: route.method,
            path,
        };
        let key = format!("{}\0{}", normalized.method, normalized.path);
        map.entry(key).or_insert(normalized);
    }
    let mut out: Vec<LiteralRoute> = map.into_values().collect();
    out.sort_by(|left, right| {
        left.method
            .cmp(&right.method)
            .then_with(|| left.path.cmp(&right.path))
    });
    out
}

fn extract_literal_routes_from_view(source: &str, source_extension: &str) -> Vec<LiteralRoute> {
    let mut routes = Vec::new();
    if is_node_ext(source_extension) {
        routes.extend(extract_js_ts_routes(source).routes);
    } else if source_extension == ".py" {
        routes.extend(extract_python_routes(source).routes);
    } else if source_extension == ".go" {
        routes.extend(extract_go_routes(source).routes);
    } else if matches!(source_extension, ".java" | ".kt" | ".kts") {
        append_matches(source, rr_re_27_java(), 1, &[2, 3], &mut routes);
    } else if source_extension == ".cs" {
        append_matches(source, rr_re_28_http_attr(), 1, &[2, 3], &mut routes);
        append_matches(source, rr_re_29_map_verb(), 1, &[2, 3], &mut routes);
        for caps in rr_re_30_health().captures_iter(source) {
            let route_path = caps.get(1).or_else(|| caps.get(2)).map(|g| g.as_str());
            if let Some(route_path) = route_path {
                if route_path.len() <= 2_048
                    && !route_path.contains('\\')
                    && !route_path.contains('\0')
                    && !route_path.contains("${")
                {
                    routes.push(LiteralRoute {
                        method: "GET".into(),
                        path: route_path.to_owned(),
                    });
                }
            }
        }
    } else if matches!(source_extension, ".ex" | ".exs") {
        append_matches(source, rr_re_31_elixir(), 1, &[2, 3], &mut routes);
    }
    unique_sorted_routes(routes)
}

fn route_candidate_count(source: &str, source_extension: &str) -> u32 {
    if is_node_ext(source_extension) {
        let extracted = extract_js_ts_routes(source);
        return (extracted.routes.len() as u32)
            + extracted.proven_dynamic
            + extracted.unproven_route_shaped;
    }
    if source_extension == ".py" {
        let extracted = extract_python_routes(source);
        return (extracted.routes.len() as u32)
            + extracted.proven_dynamic
            + extracted.unproven_route_shaped;
    }
    if source_extension == ".go" {
        let extracted = extract_go_routes(source);
        return (extracted.routes.len() as u32)
            + extracted.proven_dynamic
            + extracted.unproven_route_shaped;
    }
    if matches!(source_extension, ".ex" | ".exs") {
        return rr_re_32_elixir().find_iter(source).count() as u32;
    }
    if matches!(source_extension, ".java" | ".kt" | ".kts") {
        return rr_re_33_java().find_iter(source).count() as u32;
    }
    if source_extension == ".cs" {
        return rr_re_34_cs().find_iter(source).count() as u32;
    }
    0
}

/// Sound negative filter matching TypeScript `mayContainLiteralRouteShape`.
/// Conservative raw-source prefilter. Comment masking replaces text with spaces,
/// so it cannot create these identifier tokens; extra matches only cost work.
/// Do not require adjacency to punctuation: comments/newlines may separate it.
pub(crate) fn may_contain_route_token(source: &str) -> bool {
    static TOKENS: OnceLock<Regex> = OnceLock::new();
    TOKENS.get_or_init(|| re(r"(?i)\b(?:get|post|put|patch|delete|options|head|all|any|use|route|method|handle|handlefunc|methods|pathprefix|(?:get|post|put|patch|delete|request)mapping|(?:http|map)(?:get|post|put|patch|delete|options|head|methods|healthchecks))\b")).is_match(source)
}

pub fn may_contain_literal_route_shape(source: &str, source_extension: &str) -> bool {
    if is_node_ext(source_extension) {
        static NODE_SHAPE: OnceLock<Regex> = OnceLock::new();
        return NODE_SHAPE.get_or_init(|| re(&format!(r"(?i)(?:\.\s*(?:{NODE_ROUTE_HTTP_METHODS}|use|route|method)\s*\(|\b(?:Router|Hono|Application|NestFactory)\b|\b(?:express|fastify|koa|hono)\b|@hono/|@nestjs/)"))).is_match(source);
    }
    if source_extension == ".py" {
        return rr_re_35_py().is_match(source);
    }
    if source_extension == ".go" {
        return rr_re_36_go().is_match(source);
    }
    if matches!(source_extension, ".java" | ".kt" | ".kts") {
        return rr_re_37_java().is_match(source);
    }
    if source_extension == ".cs" {
        return rr_re_38_cs().is_match(source);
    }
    if matches!(source_extension, ".ex" | ".exs") {
        return rr_re_39_elixir().is_match(source);
    }
    true
}

/// Full observation without the negative filter (oracle parity).
pub fn observe_literal_routes(source: &str, source_extension: &str) -> RouteObservation {
    if is_node_ext(source_extension) {
        let extracted = extract_js_ts_routes(source);
        return RouteObservation {
            routes: unique_sorted_routes(extracted.routes),
            proven_dynamic: extracted.proven_dynamic,
            unproven_route_shaped: extracted.unproven_route_shaped,
            extra_candidates: 0,
        };
    }
    if source_extension == ".py" {
        let extracted = extract_python_routes(source);
        return RouteObservation {
            routes: unique_sorted_routes(extracted.routes),
            proven_dynamic: extracted.proven_dynamic,
            unproven_route_shaped: extracted.unproven_route_shaped,
            extra_candidates: 0,
        };
    }
    if source_extension == ".go" {
        let extracted = extract_go_routes(source);
        return RouteObservation {
            routes: unique_sorted_routes(extracted.routes),
            proven_dynamic: extracted.proven_dynamic,
            unproven_route_shaped: extracted.unproven_route_shaped,
            extra_candidates: 0,
        };
    }
    let routes = extract_literal_routes_from_view(source, source_extension);
    let candidates = route_candidate_count(source, source_extension);
    let extra = candidates.saturating_sub(routes.len() as u32);
    RouteObservation {
        routes,
        proven_dynamic: 0,
        unproven_route_shaped: 0,
        extra_candidates: extra,
    }
}

pub(crate) fn observe_routes(source: &str, source_extension: &str) -> RouteObservation {
    if !may_contain_literal_route_shape(source, source_extension) {
        return EMPTY_OBSERVATION.clone();
    }
    observe_literal_routes(source, source_extension)
}

#[cfg(test)]
mod tests {
    #[test]
    fn slog_any_is_not_a_route_but_shadowed_routers_remain_visible() {
        for source in [
            "import \"log/slog\"\nfunc main() { slog.Any(\"error\", nil) }",
            "import log \"log/slog\"\nfunc main() { log.Any(\"/key\", nil) }",
        ] {
            let result = observe_literal_routes(source, ".go");
            assert!(result.routes.is_empty());
            assert_eq!(result.unproven_route_shaped, 0);
        }
        let source = "import \"log/slog\"\nimport \"github.com/gin-gonic/gin\"\nfunc main() { slog := gin.Default(); slog.Any(\"/real\", handler) }";
        let result = observe_literal_routes(source, ".go");
        assert_eq!(result.routes.len(), 1);
        let result = observe_literal_routes(
            "import \"log/slog\"\nfunc run(slog Router) { slog.Any(\"/unknown\", handler) }",
            ".go",
        );
        assert_eq!(result.unproven_route_shaped, 1);
    }

    #[test]
    fn streaming_borrowed_chains_match_owned_reference() {
        let cases = [
            "const noCall = one + two; app.get('/a', handler);",
            "new express.Router().get('/a', handler).POST('/b', handler);",
            "require('express')().route('/a').get(handler);",
            "// comment\r\n const emoji = '🎉'; app.get('/🎉', fn({x: wrap(1)})); tail();",
            "obj.notHttp().nested().get('/a', handler); api['get']('/b', handler);",
            "const t = `value ${inner().get('/nested', handler)}`; app.get('/end', handler);",
            "const re = /foo\\/bar/; app.options('/a', async () => nested(1));",
        ];
        for source in cases {
            let units: Vec<u16> = source.encode_utf16().collect();
            let expected = scan_ecmascript_call_chains_owned_reference(&units);
            let mut actual = Vec::new();
            visit_ecmascript_call_chains(&units, |chain| {
                actual.push(OwnedCallChain {
                    root: chain.root.to_owned(),
                    used_new: chain.used_new,
                    require_specifier: chain.require_specifier.clone(),
                    steps: chain
                        .steps
                        .iter()
                        .map(|step| match step {
                            EcmascriptCallChainStep::Member { name } => {
                                OwnedCallChainStep::Member {
                                    name: (*name).to_owned(),
                                }
                            }
                            EcmascriptCallChainStep::Call { open_paren } => {
                                OwnedCallChainStep::Call {
                                    open_paren: *open_paren,
                                }
                            }
                        })
                        .collect(),
                });
            });
            assert_eq!(actual, expected, "{source}");
        }
        for method in [
            "GET", "Get", "get", "POST", "options", "HEAD", "all", "use", "gets", "géT", "",
        ] {
            let expected = NODE_ROUTE_HTTP_METHODS
                .split('|')
                .any(|candidate| candidate == method.to_ascii_lowercase());
            assert_eq!(is_node_route_method(method), expected, "{method}");
        }
    }

    #[test]
    #[ignore = "explicit alternating release-mode call-chain allocation benchmark"]
    fn benchmark_streaming_route_chains() {
        use std::{hint::black_box, time::Instant};
        let source =
            "const nonCall = a + b; obj.notHttp().nested(); app.get('/a', handler);\n".repeat(2000);
        let units: Vec<u16> = source.encode_utf16().collect();
        let expected = scan_ecmascript_call_chains_owned_reference(&units).len();
        let mut owned = Vec::new();
        let mut streaming = Vec::new();
        for round in 0..20 {
            for new in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let start = Instant::now();
                if new {
                    let mut count = 0;
                    visit_ecmascript_call_chains(&units, |chain| {
                        black_box(chain);
                        count += 1;
                    });
                    assert_eq!(count, expected);
                } else {
                    black_box(scan_ecmascript_call_chains_owned_reference(&units));
                }
                let elapsed = start.elapsed().as_nanos();
                if new {
                    streaming.push(elapsed);
                } else {
                    owned.push(elapsed);
                }
            }
        }
        owned.sort_unstable();
        streaming.sort_unstable();
        eprintln!(
            "route_chains_owned_ns={} streaming_ns={}",
            owned[10], streaming[10]
        );
    }

    #[test]
    #[ignore = "controlled route tokenizer CPU measurement, not product wall evidence"]
    fn borrowed_punctuation_cpu_measurement() {
        let source = "const item = call(value).get('/x', handler);\n".repeat(1000);
        let units: Vec<u16> = source.encode_utf16().collect();
        let old = tokenize_ecmascript_owned_punctuation_reference(&units);
        let new = tokenize_ecmascript(&units);
        assert_eq!(old.len(), new.len());
        for (a, b) in old.iter().zip(&new) {
            assert_eq!(a.value, b.value);
            assert_eq!(a.index, b.index);
            assert_eq!(
                std::mem::discriminant(&a.kind),
                std::mem::discriminant(&b.kind)
            );
        }
        let mut old = Vec::new();
        let mut new = Vec::new();
        for round in 0..20 {
            for borrowed in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let start = std::time::Instant::now();
                if borrowed {
                    std::hint::black_box(tokenize_ecmascript(&units));
                } else {
                    std::hint::black_box(tokenize_ecmascript_owned_punctuation_reference(&units));
                }
                if borrowed {
                    new.push(start.elapsed().as_nanos());
                } else {
                    old.push(start.elapsed().as_nanos());
                }
            }
        }
        old.sort_unstable();
        new.sort_unstable();
        println!(
            "route_tokenizer_cpu_ns owned={} borrowed={}",
            old[10], new[10]
        );
    }

    #[test]
    fn punctuation_tokens_borrow_static_text_preserving_utf16_indices() {
        let source = "fn('🎉').get('/x', handler);";
        let units: Vec<u16> = source.encode_utf16().collect();
        let tokens = tokenize_ecmascript(&units);
        for token in &tokens {
            if matches!(token.kind, EcmascriptTokenKind::Punct) {
                assert!(matches!(token.value, Cow::Borrowed(_)), "{}", token.value);
                assert_eq!(
                    slice_utf16(&units, token.index, token.index + 1),
                    token.value.as_ref()
                );
            }
        }
        let dense: Vec<u16> = "{};,".repeat(10000).encode_utf16().collect();
        let tokens = tokenize_ecmascript(&dense);
        assert_eq!(tokens.len(), 40000);
        assert!(tokens.iter().all(|t| matches!(t.value, Cow::Borrowed(_))));
    }

    use super::*;
    use serde::Deserialize;
    #[test]
    fn receiver_fixed_point_reuses_captures_without_semantic_drift() {
        for seed in [
            "import express from 'express'; const root = express();",
            "import {Hono} from 'hono'; const root = new Hono<T>();",
            "const root = require('express')();",
            "const root = unknown();",
        ] {
            for depth in [0, 1, 7, 8, 10, 32] {
                let mut source = seed.to_string();
                // Reverse aliases require successive fixed-point rounds.
                for i in (1..=depth).rev() {
                    source.push_str(&format!("\nconst alias{i} = alias{};", i - 1));
                }
                source.push_str(
                    "\nconst alias0 = root;\nroot.use('/x', nested);\nnested.get('/ok', handler);",
                );
                assert_eq!(
                    collect_js_ts_route_receivers(&source),
                    collect_js_ts_route_receivers_reference(&source),
                    "{seed} depth={depth}"
                );
            }
        }
    }

    #[test]
    #[ignore = "controlled receiver CPU microbenchmark; not product wall evidence"]
    fn receiver_capture_reuse_measurement() {
        let mut source = String::from("import express from 'express'; const root = express();\n");
        for i in (1..=8).rev() {
            source.push_str(&format!("const alias{i} = alias{};\n", i - 1));
        }
        source.push_str("const alias0 = root;\n");
        for i in 0..1000 {
            source.push_str(&format!("const item{i} = other(value);\n"));
        }
        assert_eq!(
            collect_js_ts_route_receivers(&source),
            collect_js_ts_route_receivers_reference(&source)
        );
        let mut old = Vec::new();
        let mut new = Vec::new();
        for round in 0..20 {
            for optimized in if round % 2 == 0 {
                [false, true]
            } else {
                [true, false]
            } {
                let start = std::time::Instant::now();
                if optimized {
                    std::hint::black_box(collect_js_ts_route_receivers(&source));
                } else {
                    std::hint::black_box(collect_js_ts_route_receivers_reference(&source));
                }
                let elapsed = start.elapsed().as_nanos();
                if optimized {
                    new.push(elapsed);
                } else {
                    old.push(elapsed);
                }
            }
        }
        old.sort_unstable();
        new.sort_unstable();
        println!(
            "receiver_cpu_ns reference={} optimized={}",
            old[10], new[10]
        );
    }

    use std::fs;
    use std::path::PathBuf;

    #[derive(Debug, Deserialize)]
    struct FixtureRoute {
        method: String,
        path: String,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureObservation {
        routes: Vec<FixtureRoute>,
        proven_dynamic: u32,
        unproven_route_shaped: u32,
        extra_candidates: u32,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureCase {
        id: String,
        extension: String,
        source: String,
        filter_maybe: bool,
        observation: FixtureObservation,
    }

    fn cases_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/graph/fixtures/repository-routes-oracle/cases.json")
    }

    #[test]
    fn oracle_fixture_cases_match_observation() {
        let raw = fs::read_to_string(cases_path()).expect("read cases.json");
        let cases: Vec<FixtureCase> = serde_json::from_str(&raw).expect("parse cases.json");
        assert_eq!(cases.len(), 32, "expected 32 frozen oracle cases");
        let mut failures = Vec::new();
        for case in &cases {
            let view = syntax_view(&case.source, &case.extension);
            let filter = may_contain_literal_route_shape(&view, &case.extension);
            if filter != case.filter_maybe {
                failures.push(format!(
                    "{}: filterMaybe expected {} got {}",
                    case.id, case.filter_maybe, filter
                ));
            }
            let obs = observe_literal_routes(&view, &case.extension);
            let expected_routes: Vec<(String, String)> = case
                .observation
                .routes
                .iter()
                .map(|r| (r.method.clone(), r.path.clone()))
                .collect();
            let got_routes: Vec<(String, String)> = obs
                .routes
                .iter()
                .map(|r| (r.method.clone(), r.path.clone()))
                .collect();
            if got_routes != expected_routes
                || obs.proven_dynamic != case.observation.proven_dynamic
                || obs.unproven_route_shaped != case.observation.unproven_route_shaped
                || obs.extra_candidates != case.observation.extra_candidates
            {
                failures.push(format!(
                    "{}: expected routes={:?} dyn={} unp={} extra={} got routes={:?} dyn={} unp={} extra={}",
                    case.id,
                    expected_routes,
                    case.observation.proven_dynamic,
                    case.observation.unproven_route_shaped,
                    case.observation.extra_candidates,
                    got_routes,
                    obs.proven_dynamic,
                    obs.unproven_route_shaped,
                    obs.extra_candidates
                ));
            }
        }
        assert!(
            failures.is_empty(),
            "oracle parity failures ({}):\n{}",
            failures.len(),
            failures.join("\n")
        );
    }

    #[test]
    fn constructor_suffix_handles_unicode_nested_generics_and_dense_bindings() {
        let mut source = String::from("// 🎉 combining e\u{301}\r\n");
        for index in 0..2000 {
            source.push_str(&format!(
                "const app{index} = new Hono<{{ Value: Map<string, number> }}> ();\r\n"
            ));
        }
        source.push_str("const invalid = new Hono<Unclosed;\n");
        let bindings = js_new_constructor_bindings(&source);
        assert_eq!(bindings.len(), 2000);
        assert_eq!(bindings[0], ("app0".to_owned(), "Hono".to_owned()));
        assert_eq!(bindings[1999], ("app1999".to_owned(), "Hono".to_owned()));
        assert_eq!(
            syntax_view("'🎉//kept'/* hidden */\r\n# hidden", ".ts"),
            "'🎉//kept'            \r\n# hidden"
        );
        assert_eq!(
            syntax_view("'🎉#kept' # hidden\nnext", ".py"),
            "'🎉#kept'         \nnext"
        );
    }

    #[test]
    fn syntax_view_blanks_comments_keeps_strings() {
        let source = "app.get('/x') // comment\n/* block */ app.post(\"/y\")\n";
        let view = syntax_view(source, ".ts");
        assert!(view.contains("app.get('/x')"));
        assert!(view.contains("app.post(\"/y\")"));
        assert!(!view.contains("comment"));
        assert!(!view.contains("block"));
    }

    #[test]
    fn shared_utf16_route_view_preserves_dense_calls_and_nested_unicode_arguments() {
        let mut source = String::from(
            "import express from 'express'; const app = express();\nconst emoji = '🎉';\r\n",
        );
        for index in 0..4000 {
            source.push_str(&format!(
                "app.get('/r-{index}', makeHandler({{emoji: '🎉', nested: [1, 2]}}));\r\n"
            ));
        }
        let result = observe_literal_routes(&source, ".ts");
        assert_eq!(result.routes.len(), 4000);
        assert_eq!(result.proven_dynamic, 0);
        assert_eq!(result.unproven_route_shaped, 0);
        assert!(result.routes.iter().any(|route| route.path == "/r-3999"));
        let units: Vec<u16> = "🎉 fn('/x', {value: [1, 'a,b']}, handler)"
            .encode_utf16()
            .collect();
        assert_eq!(
            split_top_level_call_args(&units, 5),
            Some(vec![
                "'/x'".into(),
                "{value: [1, 'a,b']}".into(),
                "handler".into()
            ])
        );
        assert_eq!(split_top_level_call_args(&units, 0), None);
    }

    #[test]
    fn char_index_helper_roundtrips_ascii() {
        let s = "abc(def)";
        assert_eq!(char_index_to_byte(s, 3), Some(3));
        assert_eq!(
            split_top_level_call_args(&s.encode_utf16().collect::<Vec<_>>(), 3),
            Some(vec!["def".to_owned()])
        );
    }
}
