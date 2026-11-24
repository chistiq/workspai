//! Portable module locator resolution with TypeScript parity.
//! Specifier→inventory binding only; identity admission stays on the host.

use crate::extract::Language;
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ModuleSpecifierClass {
    Relative,
    Package,
    Unsupported,
}

const ECMASCRIPT_SOURCE_EXTENSIONS: &[&str] =
    &[".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];

pub fn classify_module_specifier(specifier: &str) -> ModuleSpecifierClass {
    if specifier.is_empty() || specifier.contains('\0') || specifier.contains('\\') {
        return ModuleSpecifierClass::Unsupported;
    }
    if specifier.starts_with('/') {
        return ModuleSpecifierClass::Unsupported;
    }
    if specifier.starts_with('.') {
        return ModuleSpecifierClass::Relative;
    }
    if specifier.starts_with("node:") || specifier.starts_with("data:") {
        return ModuleSpecifierClass::Package;
    }
    ModuleSpecifierClass::Package
}

pub fn directory_of_locator(locator: &str) -> &str {
    match locator.rfind('/') {
        Some(index) => &locator[..index],
        None => "",
    }
}

pub fn join_portable_locator_path(base_directory: &str, relative_path: &str) -> Option<String> {
    let normalized_path = relative_path.replace('\\', "/");
    if normalized_path.is_empty() || normalized_path.contains('\0') {
        return None;
    }
    let mut normalized: Vec<&str> = Vec::new();
    let parts = if base_directory.is_empty() {
        normalized_path.split('/').collect::<Vec<_>>()
    } else {
        base_directory
            .split('/')
            .chain(normalized_path.split('/'))
            .collect::<Vec<_>>()
    };
    for segment in parts {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            if normalized.is_empty() {
                return None;
            }
            normalized.pop();
        } else {
            normalized.push(segment);
        }
    }
    if normalized.is_empty() {
        None
    } else {
        Some(normalized.join("/"))
    }
}

pub fn resolve_relative_portable_locator(base_directory: &str, specifier: &str) -> Option<String> {
    if classify_module_specifier(specifier) != ModuleSpecifierClass::Relative {
        return None;
    }
    join_portable_locator_path(base_directory, specifier)
}

fn extension_of_locator(locator: &str) -> &str {
    let name = locator.rsplit('/').next().unwrap_or(locator);
    match name.rfind('.') {
        Some(dot) if dot > 0 => {
            let ext = &name[dot..];
            // lowercase compare without allocation for ASCII extensions
            ext
        }
        _ => "",
    }
}

fn typescript_runtime_rewrites(extension: &str) -> &'static [&'static str] {
    match extension.to_ascii_lowercase().as_str() {
        ".js" => &[".ts", ".tsx"],
        ".jsx" => &[".tsx"],
        ".mjs" => &[".mts"],
        ".cjs" => &[".cts"],
        _ => &[],
    }
}

pub fn resolve_ecmascript_module_locator(
    from_locator: &str,
    specifier: &str,
    available: &HashSet<String>,
) -> Option<String> {
    if classify_module_specifier(specifier) != ModuleSpecifierClass::Relative {
        return None;
    }
    let candidate =
        resolve_relative_portable_locator(directory_of_locator(from_locator), specifier)?;
    if available.contains(&candidate) {
        return Some(candidate);
    }
    let runtime_extension = extension_of_locator(&candidate);
    let rewrites = typescript_runtime_rewrites(runtime_extension);
    if !rewrites.is_empty() && !runtime_extension.is_empty() {
        let stem = &candidate[..candidate.len() - runtime_extension.len()];
        for rewrite in rewrites {
            let typescript_source = format!("{stem}{rewrite}");
            if available.contains(&typescript_source) {
                return Some(typescript_source);
            }
        }
    }
    for extension in std::iter::once("").chain(ECMASCRIPT_SOURCE_EXTENSIONS.iter().copied()) {
        let direct = format!("{candidate}{extension}");
        if available.contains(&direct) {
            return Some(direct);
        }
    }
    for extension in ECMASCRIPT_SOURCE_EXTENSIONS {
        let indexed = format!("{candidate}/index{extension}");
        if available.contains(&indexed) {
            return Some(indexed);
        }
    }
    None
}

pub fn resolve_python_module_locator<'a>(
    from_locator: &str,
    specifier: &str,
    available: &'a HashSet<String>,
) -> Option<&'a str> {
    if specifier.is_empty() || specifier.chars().any(|ch| ch == '\\' || ch == '\0') {
        return None;
    }
    let level = specifier.bytes().take_while(|byte| *byte == b'.').count();
    let module = &specifier[level..];
    if module.is_empty() && level == 0 {
        return None;
    }
    if !module.is_empty()
        && module.split('.').any(|part| {
            part.is_empty()
                || !part
                    .as_bytes()
                    .first()
                    .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_')
                || !part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        })
    {
        return None;
    }

    let mut base = if level == 0 {
        ""
    } else {
        let mut directory = directory_of_locator(from_locator);
        if directory.is_empty() {
            return None;
        }
        for _ in 1..level {
            directory = directory.rsplit_once('/')?.0;
            if directory.is_empty() {
                return None;
            }
        }
        directory
    };
    let module_path = module.replace('.', "/");
    if !module_path.is_empty() {
        if base.is_empty() {
            base = module_path.as_str();
        } else {
            // Keep the base borrowed when the import is package-relative.
            let relative = format!("{base}/{module_path}");
            return python_inventory_candidate(&relative, available);
        }
    }
    python_inventory_candidate(base, available)
}

fn python_inventory_candidate<'a>(base: &str, available: &'a HashSet<String>) -> Option<&'a str> {
    let package = if base.is_empty() {
        "__init__.py".to_owned()
    } else {
        format!("{base}/__init__.py")
    };
    if let Some(locator) = available.get(&package) {
        return Some(locator.as_str());
    }
    if base.is_empty() {
        return None;
    }
    let module = format!("{base}.py");
    available.get(&module).map(String::as_str)
}

pub fn resolve_local_specifier(
    from_locator: &str,
    specifier: &str,
    language: Language,
    available: &HashSet<String>,
) -> Option<String> {
    match language {
        Language::Python => {
            resolve_python_module_locator(from_locator, specifier, available).map(str::to_owned)
        }
        Language::Node | Language::Unspecified => {
            resolve_ecmascript_module_locator(from_locator, specifier, available)
        }
        Language::CCpp | Language::ObjectiveCMatlab | Language::Php | Language::Ruby => {
            let extensions: &[&str] = match language {
                Language::CCpp => &[".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx"],
                Language::ObjectiveCMatlab => &[".m", ".mm"],
                Language::Php => &[".php"],
                _ => &[".rb"],
            };
            let candidate =
                join_portable_locator_path(directory_of_locator(from_locator), specifier)?;
            for extension in std::iter::once("").chain(extensions.iter().copied()) {
                let direct = format!("{candidate}{extension}");
                if available.contains(&direct) {
                    return Some(direct);
                }
            }
            for extension in extensions {
                let indexed = format!("{candidate}/index{extension}");
                if available.contains(&indexed) {
                    return Some(indexed);
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_matrix_imports_bind_inventory_and_reject_missing_or_escape() {
        let available = HashSet::from([
            "src/helper.h".into(),
            "src/helper.php".into(),
            "src/helper.rb".into(),
            "src/pkg/index.rb".into(),
        ]);
        for (specifier, language, expected) in [
            ("helper.h", Language::CCpp, Some("src/helper.h")),
            ("helper.php", Language::Php, Some("src/helper.php")),
            ("helper", Language::Ruby, Some("src/helper.rb")),
            ("pkg", Language::Ruby, Some("src/pkg/index.rb")),
            ("../../helper.h", Language::CCpp, None),
            ("missing.h", Language::CCpp, None),
        ] {
            assert_eq!(
                resolve_local_specifier("src/main.cpp", specifier, language, &available).as_deref(),
                expected
            );
        }
    }

    #[test]
    fn resolves_typescript_runtime_rewrites_and_index() {
        let available = HashSet::from([
            "src/lib.ts".to_owned(),
            "src/pkg/index.ts".to_owned(),
            "src/express.ts".to_owned(),
        ]);
        assert_eq!(
            resolve_ecmascript_module_locator("src/app.ts", "./lib.js", &available).as_deref(),
            Some("src/lib.ts")
        );
        assert_eq!(
            resolve_ecmascript_module_locator("src/app.ts", "./pkg", &available).as_deref(),
            Some("src/pkg/index.ts")
        );
        assert_eq!(
            resolve_ecmascript_module_locator("src/app.ts", "express", &available),
            None
        );
    }

    #[test]
    fn prefers_exact_js_when_present() {
        let available = HashSet::from(["src/lib.js".to_owned(), "src/lib.ts".to_owned()]);
        assert_eq!(
            resolve_ecmascript_module_locator("src/app.ts", "./lib.js", &available).as_deref(),
            Some("src/lib.js")
        );
    }

    #[test]
    fn resolves_python_absolute_and_package_relative_modules_by_dot_level() {
        let available = HashSet::from([
            "aider/__init__.py".to_owned(),
            "aider/main.py".to_owned(),
            "aider/dump.py".to_owned(),
            "aider/coders/__init__.py".to_owned(),
            "aider/coders/editor.py".to_owned(),
        ]);
        assert_eq!(
            resolve_python_module_locator("aider/__main__.py", ".main", &available),
            Some("aider/main.py")
        );
        assert_eq!(
            resolve_python_module_locator("aider/coders/editor.py", "..dump", &available),
            Some("aider/dump.py")
        );
        assert_eq!(
            resolve_python_module_locator("aider/coders/editor.py", ".", &available),
            Some("aider/coders/__init__.py")
        );
        assert_eq!(
            resolve_python_module_locator("aider/__main__.py", "aider.main", &available),
            Some("aider/main.py")
        );
        assert_eq!(
            resolve_python_module_locator("__main__.py", ".main", &available),
            None
        );
        assert_eq!(
            resolve_python_module_locator("aider/__main__.py", "..main", &available),
            None
        );
        assert_eq!(
            resolve_python_module_locator("aider/__main__.py", ".missing", &available),
            None
        );
    }
}
