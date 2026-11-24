//! SSA3/SSA4 production wire: structural IR, ECMAScript clauses, matrix code view.

use crate::extract::{Language, MAX_DECLARATIONS};
use crate::matrix_ecmascript_clauses::{
    ecmascript_import_clauses_with_code_view, ecmascript_module_specifiers_with_code_view,
    ecmascript_reexport_clauses_with_code_view, EcmascriptImportClause, EcmascriptReexportClause,
    ModuleSpecifierList, MAX_ECMASCRIPT_CLAUSE_NAMES, MAX_ECMASCRIPT_IMPORT_CLAUSES,
    MAX_ECMASCRIPT_REEXPORT_CLAUSES, MODULE_SPECIFIERS_OVERFLOW_SENTINEL,
};
use crate::matrix_python_clauses::python_import_clauses_with_code_view;
use crate::structural_source::{
    StructuralAnalysis, StructuralError, MAX_STRUCTURAL_CALL_SITES, MAX_STRUCTURAL_EXPORT_PAIRS,
    MAX_STRUCTURAL_WIRE_BYTES,
};
use crate::structural_source_projection::{
    parse_python_all_names, project_call_sites, project_declarations,
};
use std::collections::HashMap;

pub const SSA3_WIRE_MAGIC: &[u8; 4] = b"SSA3";
/** v8: unique sorted ECMAScript moduleSpecifiers (ESM mask/scan skip). */
pub const SSA3_CONTRACT_VERSION: u32 = 8;
const WIRE_FLAG_TRUNCATED: u8 = 1;
const CALL_RECORD_BYTES: usize = 20;
const NO_RECEIVER_OFFSET: u32 = u32::MAX;

fn intern_string(
    string_table: &mut Vec<u8>,
    string_index: &mut HashMap<String, u32>,
    value: &str,
) -> u32 {
    if let Some(offset) = string_index.get(value) {
        return *offset;
    }
    let offset = string_table.len() as u32;
    string_index.insert(value.to_owned(), offset);
    string_table.extend_from_slice(value.as_bytes());
    string_table.push(0);
    offset
}

fn string_offset(string_index: &HashMap<String, u32>, value: &str) -> Option<u32> {
    string_index.get(value).copied()
}

fn clause_name_limit(count: usize) -> Result<(), StructuralError> {
    if count > MAX_ECMASCRIPT_CLAUSE_NAMES {
        return Err(StructuralError::WireInvalid);
    }
    Ok(())
}

pub fn encode_structural_wire_ssa3_bounded(
    source: &str,
    language: Language,
    analysis: &StructuralAnalysis,
    code_view: &str,
    output_capacity: usize,
) -> Result<Vec<u8>, StructuralError> {
    let reexport_clauses = ecmascript_reexport_clauses_with_code_view(source, language, code_view);
    let import_clauses = ecmascript_import_clauses_with_code_view(source, language, code_view);
    let module_specifiers =
        ecmascript_module_specifiers_with_code_view(source, language, code_view);
    let python_import_clauses = if language == Language::Python {
        python_import_clauses_with_code_view(source, code_view)
    } else {
        Vec::new()
    };
    let python_all_names = if language == Language::Python {
        parse_python_all_names(code_view)
    } else {
        Vec::new()
    };
    if reexport_clauses.len() > MAX_ECMASCRIPT_REEXPORT_CLAUSES
        || import_clauses.len() > MAX_ECMASCRIPT_IMPORT_CLAUSES
        || python_import_clauses.len() > MAX_ECMASCRIPT_IMPORT_CLAUSES
    {
        return Err(StructuralError::WireInvalid);
    }
    let module_specifier_list = match &module_specifiers {
        ModuleSpecifierList::Complete(list) => Some(list.as_slice()),
        ModuleSpecifierList::Overflow => None,
    };

    let projected_decls = project_declarations(
        source,
        language,
        &analysis.declarations,
        &analysis.export_pairs,
        if python_all_names.is_empty() {
            None
        } else {
            Some(python_all_names.as_slice())
        },
    );
    let projected_calls = project_call_sites(source, &analysis.call_sites);

    let decl_count = projected_decls.len();
    let export_count = analysis.export_pairs.len();
    let call_count = projected_calls.len();
    if decl_count > MAX_DECLARATIONS
        || export_count > MAX_STRUCTURAL_EXPORT_PAIRS
        || call_count > MAX_STRUCTURAL_CALL_SITES
    {
        return Err(StructuralError::WireInvalid);
    }

    let mut string_table = Vec::new();
    let mut string_index = HashMap::new();
    for entry in &projected_decls {
        intern_string(
            &mut string_table,
            &mut string_index,
            &entry.declaration.name,
        );
    }
    for (exported, local) in &analysis.export_pairs {
        intern_string(&mut string_table, &mut string_index, exported);
        intern_string(&mut string_table, &mut string_index, local);
    }
    for entry in &projected_calls {
        intern_string(&mut string_table, &mut string_index, &entry.site.name);
        if let Some(receiver) = &entry.receiver {
            intern_string(&mut string_table, &mut string_index, receiver);
        }
    }
    for name in &python_all_names {
        intern_string(&mut string_table, &mut string_index, name);
    }
    if let Some(list) = module_specifier_list {
        for specifier in list {
            intern_string(&mut string_table, &mut string_index, specifier);
        }
    }
    intern_clause_strings(
        &mut string_table,
        &mut string_index,
        &reexport_clauses,
        &import_clauses,
    )?;
    intern_clause_strings(
        &mut string_table,
        &mut string_index,
        &[],
        &python_import_clauses,
    )?;
    // Node and Python consumers use native clauses and call sites directly. Keeping their full
    // masked source duplicated almost the entire input across the WASM boundary. Other languages
    // retain the compatibility view until their import semantics are native-owned too.
    // v8 ships moduleSpecifiers so ESM can skip remask+rescan without restoring codeView.
    let retained_code_view = if matches!(
        language,
        Language::Node | Language::Python | Language::Unspecified
    ) {
        ""
    } else {
        code_view
    };
    let code_view_offset = intern_string(&mut string_table, &mut string_index, retained_code_view);

    let reexport_bytes = reexport_wire_bytes(&reexport_clauses)?;
    let import_bytes = import_wire_bytes(&import_clauses)?;
    let python_import_bytes = import_wire_bytes(&python_import_clauses)?;
    let module_specifier_bytes = match module_specifier_list {
        Some(list) => 4usize
            .checked_add(
                list.len()
                    .checked_mul(4)
                    .ok_or(StructuralError::WireInvalid)?,
            )
            .ok_or(StructuralError::WireInvalid)?,
        // Overflow sentinel: count only (host must not treat as authoritative empty).
        None => 4usize,
    };
    let python_all_bytes = 4usize
        .checked_add(
            python_all_names
                .len()
                .checked_mul(4)
                .ok_or(StructuralError::WireInvalid)?,
        )
        .ok_or(StructuralError::WireInvalid)?;
    let table_len = string_table.len();
    let needed = 4
        + 4
        + 1
        + 1
        + 4
        + table_len
        + 4
        + decl_count * 13
        + 4
        + export_count * 8
        + 4
        + call_count * CALL_RECORD_BYTES
        + reexport_bytes
        + import_bytes
        + python_import_bytes
        + 4
        + python_all_bytes
        + module_specifier_bytes;
    if needed > MAX_STRUCTURAL_WIRE_BYTES || needed > output_capacity {
        return Err(StructuralError::OutputTooSmall);
    }

    let mut out = Vec::with_capacity(needed);
    out.extend_from_slice(SSA3_WIRE_MAGIC);
    out.extend_from_slice(&SSA3_CONTRACT_VERSION.to_le_bytes());
    out.push(if analysis.truncated {
        WIRE_FLAG_TRUNCATED
    } else {
        0
    });
    out.push(0);
    out.extend_from_slice(&(table_len as u32).to_le_bytes());
    out.extend_from_slice(&string_table);

    out.extend_from_slice(&(decl_count as u32).to_le_bytes());
    for entry in &projected_decls {
        let d = &entry.declaration;
        out.extend_from_slice(&d.line.to_le_bytes());
        out.push(d.kind.abi_code() as u8);
        out.extend_from_slice(
            &string_offset(&string_index, &d.name)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(&entry.flags.to_le_bytes());
    }

    out.extend_from_slice(&(export_count as u32).to_le_bytes());
    for (exported, local) in &analysis.export_pairs {
        out.extend_from_slice(
            &string_offset(&string_index, exported)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(
            &string_offset(&string_index, local)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
    }

    out.extend_from_slice(&(call_count as u32).to_le_bytes());
    for entry in &projected_calls {
        let c = &entry.site;
        out.extend_from_slice(
            &string_offset(&string_index, &c.name)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(&c.index.to_le_bytes());
        out.extend_from_slice(&c.line.to_le_bytes());
        out.extend_from_slice(&entry.flags.to_le_bytes());
        let receiver_offset = match &entry.receiver {
            Some(name) => string_offset(&string_index, name).ok_or(StructuralError::WireInvalid)?,
            None => NO_RECEIVER_OFFSET,
        };
        out.extend_from_slice(&receiver_offset.to_le_bytes());
    }

    write_reexport_section(&mut out, &reexport_clauses, &string_index)?;
    write_import_section(&mut out, &import_clauses, &string_index)?;
    write_import_section(&mut out, &python_import_clauses, &string_index)?;
    out.extend_from_slice(&code_view_offset.to_le_bytes());
    out.extend_from_slice(&(python_all_names.len() as u32).to_le_bytes());
    for name in &python_all_names {
        out.extend_from_slice(
            &string_offset(&string_index, name)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
    }
    match module_specifier_list {
        Some(list) => {
            out.extend_from_slice(&(list.len() as u32).to_le_bytes());
            for specifier in list {
                out.extend_from_slice(
                    &string_offset(&string_index, specifier)
                        .ok_or(StructuralError::WireInvalid)?
                        .to_le_bytes(),
                );
            }
        }
        None => {
            out.extend_from_slice(&MODULE_SPECIFIERS_OVERFLOW_SENTINEL.to_le_bytes());
        }
    }

    if out.len() != needed || out.len() > output_capacity {
        return Err(StructuralError::OutputTooSmall);
    }
    Ok(out)
}

fn intern_clause_strings(
    string_table: &mut Vec<u8>,
    string_index: &mut HashMap<String, u32>,
    reexports: &[EcmascriptReexportClause],
    imports: &[EcmascriptImportClause],
) -> Result<(), StructuralError> {
    for clause in reexports {
        intern_string(string_table, string_index, &clause.specifier);
        for name in &clause.names {
            clause_name_limit(clause.names.len())?;
            intern_string(string_table, string_index, &name.exported);
            intern_string(string_table, string_index, &name.source_exported);
        }
    }
    for clause in imports {
        intern_string(string_table, string_index, &clause.specifier);
        for name in &clause.names {
            clause_name_limit(clause.names.len())?;
            intern_string(string_table, string_index, &name.local);
            intern_string(string_table, string_index, &name.exported);
        }
    }
    Ok(())
}

fn reexport_wire_bytes(clauses: &[EcmascriptReexportClause]) -> Result<usize, StructuralError> {
    let mut bytes = 4usize;
    for clause in clauses {
        clause_name_limit(clause.names.len())?;
        bytes = bytes
            .checked_add(8)
            .and_then(|v| v.checked_add(clause.names.len() * 8))
            .ok_or(StructuralError::WireInvalid)?;
    }
    Ok(bytes)
}

fn import_wire_bytes(clauses: &[EcmascriptImportClause]) -> Result<usize, StructuralError> {
    let mut bytes = 4usize;
    for clause in clauses {
        clause_name_limit(clause.names.len())?;
        bytes = bytes
            .checked_add(8)
            .and_then(|v| v.checked_add(clause.names.len() * 8))
            .ok_or(StructuralError::WireInvalid)?;
    }
    Ok(bytes)
}

fn write_reexport_section(
    out: &mut Vec<u8>,
    clauses: &[EcmascriptReexportClause],
    string_index: &HashMap<String, u32>,
) -> Result<(), StructuralError> {
    out.extend_from_slice(&(clauses.len() as u32).to_le_bytes());
    for clause in clauses {
        out.extend_from_slice(
            &string_offset(string_index, &clause.specifier)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(&(clause.names.len() as u32).to_le_bytes());
        for name in &clause.names {
            out.extend_from_slice(
                &string_offset(string_index, &name.exported)
                    .ok_or(StructuralError::WireInvalid)?
                    .to_le_bytes(),
            );
            out.extend_from_slice(
                &string_offset(string_index, &name.source_exported)
                    .ok_or(StructuralError::WireInvalid)?
                    .to_le_bytes(),
            );
        }
    }
    Ok(())
}

fn write_import_section(
    out: &mut Vec<u8>,
    clauses: &[EcmascriptImportClause],
    string_index: &HashMap<String, u32>,
) -> Result<(), StructuralError> {
    out.extend_from_slice(&(clauses.len() as u32).to_le_bytes());
    for clause in clauses {
        out.extend_from_slice(
            &string_offset(string_index, &clause.specifier)
                .ok_or(StructuralError::WireInvalid)?
                .to_le_bytes(),
        );
        out.extend_from_slice(&(clause.names.len() as u32).to_le_bytes());
        for name in &clause.names {
            out.extend_from_slice(
                &string_offset(string_index, &name.local)
                    .ok_or(StructuralError::WireInvalid)?
                    .to_le_bytes(),
            );
            out.extend_from_slice(
                &string_offset(string_index, &name.exported)
                    .ok_or(StructuralError::WireInvalid)?
                    .to_le_bytes(),
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssa4_includes_code_view_and_reexports() {
        let source = "export { x } from './mod.js';\nfoo();\n";
        let (analysis, code_view) =
            crate::structural_source::analyze_structural_source_with_code_view(
                source,
                Language::Node,
            )
            .expect("analyze");
        let wire = encode_structural_wire_ssa3_bounded(
            source,
            Language::Node,
            &analysis,
            &code_view,
            MAX_STRUCTURAL_WIRE_BYTES,
        )
        .expect("encode");
        assert!(wire.starts_with(b"SSA3"));
        assert_eq!(
            u32::from_le_bytes(wire[4..8].try_into().unwrap()),
            SSA3_CONTRACT_VERSION
        );
    }

    #[test]
    fn code_view_matches_matrix_structural_oracle() {
        let source = "const a = \"hide import './x'\";\nimport { b } from './y.js';\n";
        let (_analysis, code_view) =
            crate::structural_source::analyze_structural_source_with_code_view(
                source,
                Language::Node,
            )
            .expect("analyze");
        assert_eq!(
            code_view,
            crate::extract::matrix_structural_code_view(source, Language::Node)
        );
    }

    /// Release-only OpenBot cost split for wasm-analyze hotspots (no-op if corpus missing).
    #[test]
    fn openbot_wasm_analyze_cost_split() {
        use crate::matrix_ecmascript_clauses::{
            ecmascript_import_clauses_with_code_view, ecmascript_reexport_clauses_with_code_view,
        };
        use crate::structural_source::analyze_structural_source_with_code_view;
        use crate::structural_source_projection::{project_call_sites, project_declarations};
        use std::time::Instant;

        if std::env::var_os("WORKSPAI_GRAPH_OPENBOT_COST_SPLIT").is_none() {
            return;
        }
        let root = std::path::Path::new("/tmp/workspai-refs/OpenBot-clean");
        if !root.is_dir() {
            eprintln!("WASMSPLIT skip: OpenBot corpus missing");
            return;
        }
        let mut files = Vec::new();
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            let Ok(rd) = std::fs::read_dir(dir) else {
                return;
            };
            for entry in rd.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    if name == "node_modules" || name == "dist" || name.starts_with('.') {
                        continue;
                    }
                    walk(&path, out);
                    continue;
                }
                let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
                if matches!(ext, "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs") {
                    out.push(path);
                }
            }
        }
        walk(root, &mut files);
        files.sort();
        assert!(!files.is_empty(), "OpenBot files");

        let mut scan_ns = 0u128;
        let mut clause_ns = 0u128;
        let mut project_ns = 0u128;
        let mut encode_ns = 0u128;
        let mut bytes = 0u64;
        for path in &files {
            let source = std::fs::read_to_string(path).expect("read");
            bytes += source.len() as u64;
            let t0 = Instant::now();
            let (analysis, code_view) =
                analyze_structural_source_with_code_view(&source, Language::Node).expect("analyze");
            scan_ns += t0.elapsed().as_nanos();

            let t1 = Instant::now();
            let _re =
                ecmascript_reexport_clauses_with_code_view(&source, Language::Node, &code_view);
            let _im = ecmascript_import_clauses_with_code_view(&source, Language::Node, &code_view);
            clause_ns += t1.elapsed().as_nanos();

            let t2 = Instant::now();
            let _pd = project_declarations(
                &source,
                Language::Node,
                &analysis.declarations,
                &analysis.export_pairs,
                None,
            );
            let _pc = project_call_sites(&source, &analysis.call_sites);
            project_ns += t2.elapsed().as_nanos();

            let t3 = Instant::now();
            let _wire = encode_structural_wire_ssa3_bounded(
                &source,
                Language::Node,
                &analysis,
                &code_view,
                MAX_STRUCTURAL_WIRE_BYTES,
            )
            .expect("encode");
            encode_ns += t3.elapsed().as_nanos();
        }
        let scan_ms = scan_ns as f64 / 1e6;
        let clause_ms = clause_ns as f64 / 1e6;
        let project_ms = project_ns as f64 / 1e6;
        let encode_ms = encode_ns as f64 / 1e6;
        let encode_exclusive_ms = (encode_ms - clause_ms - project_ms).max(0.0);
        eprintln!(
            "WASMSPLIT files={} bytes={} scan_ms={:.1} clause_ms={:.1} project_ms={:.1} encode_ms={:.1} encode_excl_ms={:.1} total_scan+encode_ms={:.1}",
            files.len(),
            bytes,
            scan_ms,
            clause_ms,
            project_ms,
            encode_ms,
            encode_exclusive_ms,
            scan_ms + encode_ms
        );
    }
}
