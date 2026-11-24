//! Literal local-import clauses for matrix languages sharing whole-file symbols.
//! Reuses the validated structural channel; comments/string decoys never bind.
use crate::extract::Language;
use crate::matrix_clause_scan::ValidatedCodeChannel;
use crate::matrix_ecmascript_clauses::{
    EcmascriptImportClause, EcmascriptImportName, JS_CALL_SPACE,
};
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

fn literal_pattern(pattern: &str) -> Result<Regex, regex::Error> {
    Regex::new(&pattern.replace(r"\s", JS_CALL_SPACE))
}

pub(crate) fn local_import_clauses(
    source: &str,
    language: Language,
    view: &str,
) -> Vec<EcmascriptImportClause> {
    static INCLUDE: OnceLock<Regex> = OnceLock::new();
    static PHP: OnceLock<Regex> = OnceLock::new();
    static RUBY: OnceLock<Regex> = OnceLock::new();
    let pattern = match language {
        Language::CCpp | Language::ObjectiveCMatlab => INCLUDE.get_or_init(|| {
            literal_pattern(r#"(?m)^\s*#\s*(?:include|import)\s*"([^"\r\n]+)""#).unwrap()
        }),
        Language::Php => PHP.get_or_init(|| {
            literal_pattern(
                r#"(?-u:\b)(?:require|require_once|include|include_once)\s*(?:\(\s*)?['"]([^"']+)['"]"#,
            )
            .unwrap()
        }),
        Language::Ruby => RUBY.get_or_init(|| {
            literal_pattern(r#"(?m)^\s*require_relative\s*(?:\(\s*)?['"]([^"']+)['"]"#).unwrap()
        }),
        _ => return Vec::new(),
    };
    let Some(channel) = ValidatedCodeChannel::new(source, view) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    channel.captures(pattern, |caps| {
        let specifier = caps.get(1).unwrap().as_str();
        let specifier = if matches!(language, Language::CCpp | Language::ObjectiveCMatlab) {
            specifier
                .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
        } else {
            specifier
        };
        if seen.insert(specifier) {
            out.push(EcmascriptImportClause {
                specifier: specifier.to_owned(),
                names: vec![EcmascriptImportName {
                    local: "*".into(),
                    exported: "*".into(),
                }],
            });
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extract::matrix_structural_code_view;
    #[test]
    fn cpp_whitespace_matches_javascript_bom_and_nel_contract() {
        for (prefix, count) in [("\u{feff}", 1), ("\u{0085}", 0)] {
            let source = format!("{prefix}#include \"helper.h\"\n");
            let view = matrix_structural_code_view(&source, Language::CCpp);
            assert_eq!(
                local_import_clauses(&source, Language::CCpp, &view).len(),
                count
            );
        }
    }

    #[test]
    fn literal_imports_exclude_decoys_and_dedupe() {
        for (language, source, expected) in [
            (Language::CCpp, "// #include \"decoy.h\"\n/*\n#include \"hidden.h\"\n*/\n#include \"helper.h\"\n#include \"helper.h\"\n#include <system.h>\n", "helper.h"),
            (Language::ObjectiveCMatlab, "#import \"helper.h\"\n", "helper.h"),
            (Language::Php, "// require('hidden.php');\nrequire('helper.php');", "helper.php"),
            (Language::Ruby, "# require_relative 'hidden'\nrequire_relative 'helper'\n", "helper"),
        ] {
            let view = matrix_structural_code_view(source, language);
            let clauses = local_import_clauses(source, language, &view);
            assert_eq!(clauses.len(), 1, "{language:?}");
            assert_eq!(clauses[0].specifier, expected);
        }
    }
}
