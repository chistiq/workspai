//! Python import clauses for matrix module resolution.

use crate::extract::{matrix_structural_code_view, Language};
use crate::matrix_clause_scan::{
    matrix_for_each_channel_capture, python_import_pattern, same_utf16_len,
};
use crate::matrix_ecmascript_clauses::{
    EcmascriptImportClause, EcmascriptImportName, MAX_ECMASCRIPT_CLAUSE_NAMES,
    MAX_ECMASCRIPT_IMPORT_CLAUSES,
};

pub fn python_import_clauses(source: &str) -> Vec<EcmascriptImportClause> {
    if source.is_empty() {
        return Vec::new();
    }
    let code_view = matrix_structural_code_view(source, Language::Python);
    python_import_clauses_with_code_view(source, &code_view)
}

pub fn python_import_clauses_with_code_view(
    source: &str,
    code_view: &str,
) -> Vec<EcmascriptImportClause> {
    if !same_utf16_len(source, code_view) {
        return Vec::new();
    }
    if !source.contains("from") || !source.contains("import") {
        return Vec::new();
    }
    let mut clauses = Vec::new();
    let pattern = python_import_pattern();
    matrix_for_each_channel_capture(source, code_view, pattern, |caps| {
        if clauses.len() >= MAX_ECMASCRIPT_IMPORT_CLAUSES {
            return;
        }
        let specifier = caps.get(1).map(|x| x.as_str()).unwrap_or("");
        let raw = caps.get(2).map(|x| x.as_str()).unwrap_or("").trim();
        let names = if raw == "*" {
            vec![EcmascriptImportName {
                local: "*".to_owned(),
                exported: "*".to_owned(),
            }]
        } else {
            let inner = raw.trim_start_matches('(').trim_end_matches(')');
            parse_python_name_list(inner)
        };
        if names.is_empty() {
            return;
        }
        clauses.push(EcmascriptImportClause {
            specifier: specifier.to_owned(),
            names,
        });
    });
    clauses
}

fn parse_python_name_list(inner: &str) -> Vec<EcmascriptImportName> {
    let mut names = Vec::new();
    for part in inner.split(',') {
        if names.len() >= MAX_ECMASCRIPT_CLAUSE_NAMES {
            break;
        }
        let item = part.trim();
        if item.is_empty() {
            continue;
        }
        let aliased = item.split(" as ").collect::<Vec<_>>();
        if aliased.len() == 2 {
            let exported = parse_py_ident(aliased[0]);
            let local = parse_py_ident(aliased[1]);
            if let (Some(exported), Some(local)) = (exported, local) {
                names.push(EcmascriptImportName { local, exported });
                continue;
            }
        }
        if let Some(name) = parse_py_ident(item) {
            names.push(EcmascriptImportName {
                local: name.clone(),
                exported: name,
            });
        }
    }
    names
}

fn parse_py_ident(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let mut chars = value.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() && first != '_' {
        return None;
    }
    if chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        Some(value.to_owned())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absolute_from_import() {
        let clauses = python_import_clauses("from pkg.mod import a, b as c\n");
        assert_eq!(clauses.len(), 1);
        assert_eq!(clauses[0].specifier, "pkg.mod");
        assert_eq!(clauses[0].names.len(), 2);
    }
}
