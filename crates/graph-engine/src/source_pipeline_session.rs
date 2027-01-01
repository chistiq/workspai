//! Request-scoped Rust source pipeline session.
//!
//! Layer 1 (locator-independent): content-digest → structural analysis + clauses.
//! Layer 2 (contextual): locator → content digest + scope/provider/digest fragments.
//! Indexes, identity, call bind, and compact projection stay inside Rust for the
//! build. Host receives WGF2 compact bytes plus control metadata only.
//!
//! Not a durable store — journal.rjnl remains recovery authority.

use crate::extract::{Declaration, DeclarationKind, Language};
use crate::matrix_ecmascript_clauses::{
    ecmascript_import_clauses_with_channel, ecmascript_module_targets_with_channel,
    ecmascript_reexport_clauses_with_channel, EcmascriptImportClause, EcmascriptReexportClause,
    ModuleSpecifierList,
};
use crate::matrix_python_clauses::python_import_clauses_with_code_view;
use crate::module_resolution::CompilerAliases;
use crate::observed_edge_compact::{
    encode_observed_edge_compact, CompactEntityRef, ObservedEdgeCompactRequest,
    ObservedEdgeCompactRow,
};
use crate::portable_identity::{resolve, IdentityResult};
use crate::structural_call_bind::{resolve_indexed_call_target, CallBinding, CallSymbolRef};
use crate::structural_call_candidates::{
    imported_call_candidates, CallCandidateGraph, FileSymbolIndexRef, ImportBindingRef,
    PythonShadowRange, ReexportBindingRef,
};
use crate::structural_source::{
    analyze_pipeline_source_with_code_view, CallSiteRecord, StructuralAnalysis,
};
use crate::structural_source_projection::{
    parse_python_all_names, project_call_sites, project_declarations, CALL_FLAG_EXCLUDE_CTOR,
    CALL_FLAG_EXCLUDE_KEYWORD, CALL_FLAG_IS_MEMBER, DECL_FLAG_DEFAULT_EXPORT, DECL_FLAG_VISIBLE,
};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

// Keep count ceilings aligned with matrixSourceExtractionBudget's 20,000-file
// ceiling. Separate retained-byte/index budgets below remain the hard resource
// limits, so raising the count ceiling does not imply unbounded retention.
pub(crate) const MAX_PIPELINE_ANALYSES: usize = 20_000;
const MAX_LOCATORS: usize = 20_000;
// Raw source is analyzed synchronously and is never retained in OwnedAnalysis.
// Bound individual requests separately from cumulative work; retained analyses
// and indexes keep their independent memory budgets below.
const MAX_SOURCE_INPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_SOURCE_WORK_BYTES: usize = 256 * 1024 * 1024;
const MAX_RETAINED_ANALYSIS_PAYLOAD_BYTES: usize = 128 * 1024 * 1024;
const MAX_RETAINED_INDEX_PAYLOAD_BYTES: usize = 256 * 1024 * 1024;
// Owned binding payload budget; not a claim about all indexes/allocator overhead.
const MAX_RETAINED_BINDING_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;
// Prevent duplicate locator bindings from multiplying raw call-slot retention.
const MAX_RETAINED_CALL_INDEX_SLOTS: usize = 2_000_000;
const MAX_PROJECT_FACTS: usize = 8_192;
// Product contract: source-file-syntax.ts SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT.
const MAX_SYMBOLS_PER_FILE: usize = 2_048;
const MAX_CALLS_PER_SYMBOL: usize = 512;
const IDENTITY_SCHEME_JSON: &str = r#"{"id":"workspai.graph.portable-entity","version":"1"}"#;

static SESSION_GENERATION: AtomicU32 = AtomicU32::new(0);
const MAX_ACTIVE_PIPELINE_SESSIONS: usize = 8;
static PIPELINE: Mutex<std::collections::BTreeMap<u32, PipelineSession>> =
    Mutex::new(std::collections::BTreeMap::new());

#[cfg(test)]
pub(crate) static TEST_LOCK: Mutex<()> = Mutex::new(());

pub const INVALID_HANDLE: u32 = 0;

#[derive(Clone, Debug)]
struct OwnedCallProjection {
    flags: u32,
    receiver: Option<String>,
}

#[derive(Clone, Debug)]
struct OwnedAnalysis {
    language: Language,
    generated_header: bool,
    analysis: StructuralAnalysis,
    declaration_flags: Vec<u32>,
    call_projections: Vec<OwnedCallProjection>,
    import_clauses: Vec<EcmascriptImportClause>,
    reexport_clauses: Vec<EcmascriptReexportClause>,
    python_import_clauses: Vec<EcmascriptImportClause>,
    python_instance_types: HashMap<String, String>,
    python_shadowed_names: HashSet<String>,
    python_local_shadow_ranges: Vec<PythonShadowRange>,
    python_declaration_owners: Vec<Option<String>>,
    module_specifiers: ModuleSpecifierList,
    computed_module_call: bool,
}

fn vector_payload_bytes<T>(values: &Vec<T>) -> usize {
    values.capacity().saturating_mul(std::mem::size_of::<T>())
}

impl OwnedAnalysis {
    fn payload_bytes(&self) -> usize {
        let mut bytes = std::mem::size_of::<Self>();
        macro_rules! add {
            ($value:expr) => {
                bytes = bytes.saturating_add($value);
            };
        }
        add!(vector_payload_bytes(&self.analysis.declarations));
        for declaration in &self.analysis.declarations {
            add!(declaration.name.capacity());
        }
        add!(vector_payload_bytes(&self.analysis.export_pairs));
        for (exported, local) in &self.analysis.export_pairs {
            add!(exported.capacity());
            add!(local.capacity());
        }
        add!(vector_payload_bytes(&self.analysis.call_sites));
        for site in &self.analysis.call_sites {
            add!(site.name.capacity());
        }
        add!(vector_payload_bytes(&self.declaration_flags));
        add!(vector_payload_bytes(&self.call_projections));
        for call in &self.call_projections {
            if let Some(receiver) = &call.receiver {
                add!(receiver.capacity());
            }
        }
        for clauses in [&self.import_clauses, &self.python_import_clauses] {
            add!(vector_payload_bytes(clauses));
            for clause in clauses {
                add!(clause.specifier.capacity());
                add!(vector_payload_bytes(&clause.names));
                for name in &clause.names {
                    add!(name.local.capacity());
                    add!(name.exported.capacity());
                }
            }
        }
        add!(self.python_instance_types.capacity() * std::mem::size_of::<(String, String)>());
        for (instance, class) in &self.python_instance_types {
            add!(instance.capacity() + class.capacity());
        }
        add!(self.python_shadowed_names.capacity() * std::mem::size_of::<String>());
        for name in &self.python_shadowed_names {
            add!(name.capacity());
        }
        add!(vector_payload_bytes(&self.python_local_shadow_ranges));
        for shadow in &self.python_local_shadow_ranges {
            add!(shadow.name.capacity());
        }
        add!(vector_payload_bytes(&self.python_declaration_owners));
        for owner in self.python_declaration_owners.iter().flatten() {
            add!(owner.capacity());
        }
        add!(vector_payload_bytes(&self.reexport_clauses));
        for clause in &self.reexport_clauses {
            add!(clause.specifier.capacity());
            add!(vector_payload_bytes(&clause.names));
            for name in &clause.names {
                add!(name.exported.capacity());
                add!(name.source_exported.capacity());
            }
        }
        if let ModuleSpecifierList::Complete(specifiers) = &self.module_specifiers {
            add!(vector_payload_bytes(specifiers));
            for specifier in specifiers {
                add!(specifier.capacity());
            }
        }
        bytes
    }
}

#[derive(Clone, Debug)]
pub struct PipelineLocatorBinding {
    pub content_digest_hex: String,
    pub language: Language,
    pub scope_json: String,
    pub provider_id: String,
    pub provider_version: String,
    pub input_index: u32,
    pub digest_algorithm: String,
    pub digest_value: String,
    pub input_digest_json: String,
}

struct IndexedLocator {
    binding: PipelineLocatorBinding,
    file_entity_id: String,
    symbols: Vec<CallSymbolRef>,
    projected_flags: Vec<u32>,
    // Product-visible declaration coverage is capped independently from the
    // internal generated-target candidate set retained for binding.
    indexed_symbols: u32,
    discovered_symbols: u32,
    generated: bool,
    bound_calls: Vec<Option<Arc<CallBinding>>>,
    supplemental_python_calls: Vec<bool>,
    binding_resolutions: u32,
    external_calls: u32,
    excluded_calls: u32,
    import_bindings: Vec<ImportBindingRef>,
    reexports: Vec<ReexportBindingRef>,
}

fn symbol_payload(symbol: &CallSymbolRef) -> usize {
    symbol.locator.capacity() + symbol.name.capacity() + symbol.detail.capacity()
}
fn imports_payload(imports: &Vec<ImportBindingRef>) -> usize {
    vector_payload_bytes(imports)
        + imports
            .iter()
            .map(|b| b.locator.capacity() + b.local_name.capacity() + b.exported_name.capacity())
            .sum::<usize>()
}
fn reexports_payload(exports: &Vec<ReexportBindingRef>) -> usize {
    vector_payload_bytes(exports)
        + exports
            .iter()
            .map(|b| {
                b.locator.capacity()
                    + b.exported_name.capacity()
                    + b.source_exported_name.capacity()
            })
            .sum::<usize>()
}
fn locator_index_payload(
    locator: &str,
    index: &IndexedLocator,
    graph: &CallCandidateGraph,
) -> usize {
    let mut bytes = std::mem::size_of::<IndexedLocator>()
        + locator.len()
        + binding_payload_bytes("", &index.binding)
        + index.file_entity_id.capacity()
        + vector_payload_bytes(&index.symbols)
        + index.symbols.iter().map(symbol_payload).sum::<usize>()
        + vector_payload_bytes(&index.projected_flags)
        + vector_payload_bytes(&index.supplemental_python_calls)
        + imports_payload(&index.import_bindings)
        + reexports_payload(&index.reexports);
    if let Some(file) = graph.indexes.get(locator) {
        bytes += locator.len() + std::mem::size_of::<FileSymbolIndexRef>();
        for map in [&file.visible_by_name, &file.all_by_name] {
            for (name, symbols) in map {
                bytes += std::mem::size_of::<(String, Vec<CallSymbolRef>)>()
                    + name.capacity()
                    + vector_payload_bytes(symbols)
                    + symbols.iter().map(symbol_payload).sum::<usize>();
            }
        }
        bytes += vector_payload_bytes(&file.defaults)
            + file.defaults.iter().map(symbol_payload).sum::<usize>();
        bytes += file.python_instance_types.capacity() * std::mem::size_of::<(String, String)>();
        for (instance, class) in &file.python_instance_types {
            bytes += instance.capacity() + class.capacity();
        }
        bytes += file.python_shadowed_names.capacity() * std::mem::size_of::<String>();
        for name in &file.python_shadowed_names {
            bytes += name.capacity();
        }
        bytes += vector_payload_bytes(&file.python_local_shadow_ranges);
        for shadow in &file.python_local_shadow_ranges {
            bytes += shadow.name.capacity();
        }
        for (class, methods) in &file.python_methods_by_class {
            bytes += class.capacity()
                + methods.capacity() * std::mem::size_of::<(String, Vec<CallSymbolRef>)>();
            for (name, symbols) in methods {
                bytes += name.capacity()
                    + vector_payload_bytes(symbols)
                    + symbols.iter().map(symbol_payload).sum::<usize>();
            }
        }
    }
    if let Some(exports) = graph.export_maps.get(locator) {
        bytes += locator.len() + exports.capacity() * std::mem::size_of::<(String, String)>();
        bytes += exports
            .iter()
            .map(|(a, b)| a.capacity() + b.capacity())
            .sum::<usize>();
    }
    if let Some(exports) = graph.reexports_by_file.get(locator) {
        bytes += locator.len() + reexports_payload(exports);
    }
    bytes
}
fn bound_calls_payload(calls: &Vec<Option<Arc<CallBinding>>>) -> usize {
    let mut seen = HashSet::new();
    vector_payload_bytes(calls)
        + calls
            .iter()
            .flatten()
            .filter(|call| seen.insert(Arc::as_ptr(call)))
            .map(|call| {
                std::mem::size_of::<CallBinding>()
                    + 2 * std::mem::size_of::<usize>()
                    + match call.as_ref() {
                        CallBinding::Target(target) => symbol_payload(target),
                        CallBinding::Ambiguous => 0,
                    }
            })
            .sum::<usize>()
}

struct PipelineSession {
    handle: u32,
    analyses: HashMap<String, OwnedAnalysis>,
    bindings: HashMap<String, PipelineLocatorBinding>,
    indexed: HashMap<String, IndexedLocator>,
    candidate_graph: Option<CallCandidateGraph>,
    available_locators: HashSet<String>,
    import_inventory_ready: bool,
    referenced_generated: HashSet<(String, String, String)>,
    processed_source_bytes: usize,
    retained_analysis_payload_bytes: usize,
    retained_binding_payload_bytes: usize,
    retained_index_payload_bytes: usize,
    analysis_invocations: u64,
    project_invocations: u64,
}

impl PipelineSession {
    fn new(handle: u32) -> Self {
        Self {
            handle,
            analyses: HashMap::new(),
            bindings: HashMap::new(),
            indexed: HashMap::new(),
            candidate_graph: None,
            available_locators: HashSet::new(),
            import_inventory_ready: false,
            referenced_generated: HashSet::new(),
            processed_source_bytes: 0,
            retained_analysis_payload_bytes: 0,
            retained_binding_payload_bytes: 0,
            retained_index_payload_bytes: 0,
            analysis_invocations: 0,
            project_invocations: 0,
        }
    }
}

fn next_handle() -> u32 {
    let next = SESSION_GENERATION
        .fetch_add(1, Ordering::Relaxed)
        .wrapping_add(1);
    if next == INVALID_HANDLE {
        next.wrapping_add(1)
    } else {
        next
    }
}

pub fn open() -> u32 {
    let Ok(mut slot) = PIPELINE.lock() else {
        return INVALID_HANDLE;
    };
    if slot.len() >= MAX_ACTIVE_PIPELINE_SESSIONS {
        return INVALID_HANDLE;
    }
    let handle = next_handle();
    if slot.contains_key(&handle) {
        return INVALID_HANDLE;
    }
    slot.insert(handle, PipelineSession::new(handle));
    handle
}
pub fn release(handle: u32) -> bool {
    PIPELINE
        .lock()
        .map(|mut slot| slot.remove(&handle).is_some())
        .unwrap_or(false)
}
pub fn release_all() {
    if let Ok(mut slot) = PIPELINE.lock() {
        slot.clear();
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PipelineError {
    StaleHandle,
    Limit,
    Invalid,
    MissingAnalysis,
    MissingBinding,
    Identity,
    NotFinalized,
}

fn decl_detail(kind: DeclarationKind) -> &'static str {
    match kind {
        DeclarationKind::Function => "function",
        DeclarationKind::Type => "type",
        DeclarationKind::Value => "value",
        DeclarationKind::Method => "method",
    }
}

fn analysis_key(digest: &str, language: Language) -> String {
    format!("{language:?}\0{digest}")
}

fn python_binding_metadata(
    code_view: &str,
    declarations: &[Declaration],
) -> (
    HashMap<String, String>,
    HashSet<String>,
    Vec<PythonShadowRange>,
    Vec<Option<String>>,
) {
    let mut instance_types = HashMap::new();
    let mut shadowed_names: HashSet<String> = HashSet::new();
    let mut local_shadow_ranges = Vec::new();
    let mut python_classes = HashSet::new();
    let mut class_stack: Vec<(usize, String)> = Vec::new();
    let mut function_stack: Vec<(usize, u32, HashSet<String>)> = Vec::new();
    let mut owners_by_line = HashMap::new();

    let lines: Vec<&str> = code_view.split('\n').collect();
    for (line_index, line) in lines.iter().enumerate() {
        let indent = python_indent(line);
        let trimmed = line.trim_start_matches([' ', '\t']);
        if trimmed.is_empty() {
            continue;
        }
        let line_number = (line_index + 1) as u32;
        while function_stack
            .last()
            .is_some_and(|(level, start_line, _)| *level >= indent && line_number >= *start_line)
        {
            let (_, start_line, names) = function_stack.pop().expect("scope exists");
            for name in names {
                local_shadow_ranges.push(PythonShadowRange {
                    name,
                    start_line,
                    end_line: line_number,
                });
            }
        }
        while class_stack
            .last()
            .is_some_and(|(level, _)| *level >= indent)
        {
            class_stack.pop();
        }

        if let Some(rest) = trimmed.strip_prefix("class ") {
            if let Some(name) = python_leading_identifier(rest) {
                class_stack.push((indent, name.to_owned()));
                python_classes.insert(name.to_owned());
                if let Some((_, _, names)) = function_stack.last_mut() {
                    names.insert(name.to_owned());
                } else if indent == 0 {
                    instance_types.remove(name);
                    shadowed_names.insert(name.to_owned());
                }
            }
            continue;
        }
        if let Some(rest) = python_def_rest(trimmed) {
            let (signature, signature_end_index) =
                python_function_signature(&lines, line_index, rest);
            let parameters = python_function_parameter_names(&signature)
                .into_iter()
                .collect::<HashSet<_>>();
            if let Some((class_indent, class_name)) = class_stack.last() {
                let nested_in_function = function_stack
                    .last()
                    .is_some_and(|(function_indent, _, _)| function_indent >= class_indent);
                if indent > *class_indent && !nested_in_function {
                    if python_leading_identifier(rest).is_some() {
                        owners_by_line.insert((line_index + 1) as u32, class_name.clone());
                    }
                }
            }
            if let Some(function_name) = python_leading_identifier(rest) {
                if let Some((_, _, names)) = function_stack.last_mut() {
                    names.insert(function_name.to_owned());
                } else if indent == 0 {
                    instance_types.remove(function_name);
                    shadowed_names.insert(function_name.to_owned());
                }
            }
            function_stack.push((
                indent,
                (signature_end_index as u32).saturating_add(2),
                parameters,
            ));
            continue;
        }

        let mut bound_names = python_loop_targets(trimmed);
        bound_names.extend(python_with_targets(trimmed));
        bound_names.extend(python_scope_declaration_targets(trimmed));
        if let Some(rest) = trimmed.strip_prefix("del ") {
            bound_names.extend(rest.split(',').filter_map(|part| {
                let name = part.trim();
                python_leading_identifier(name).filter(|identifier| *identifier == name)
            }));
            if indent == 0 {
                for name in &bound_names {
                    instance_types.remove(*name);
                }
            }
        }

        let assignment_targets = python_assignment_targets(trimmed);
        if !assignment_targets.is_empty() {
            if indent == 0 {
                let constructor = python_assignment_target(trimmed)
                    .and_then(|name| {
                        python_constructor_assignment(trimmed).map(|(_, rhs)| (name, rhs))
                    })
                    .filter(|(_, class_name)| python_classes.contains(*class_name));
                if let Some((name, rhs)) = constructor {
                    instance_types.insert(name.to_owned(), rhs.to_owned());
                } else {
                    for name in assignment_targets.iter().copied() {
                        instance_types.remove(name);
                        bound_names.push(name);
                    }
                }
            } else if let Some((_, _, names)) = function_stack.last_mut() {
                names.extend(assignment_targets.iter().map(|name| (*name).to_owned()));
            }
        }

        if let Some((_, _, names)) = function_stack.last_mut() {
            names.extend(bound_names.into_iter().map(str::to_owned));
        } else if indent == 0 {
            for name in bound_names {
                instance_types.remove(name);
                shadowed_names.insert(name.to_owned());
            }
        }
    }

    let end_line = (lines.len() as u32).saturating_add(1);
    while let Some((_, start_line, names)) = function_stack.pop() {
        for name in names {
            local_shadow_ranges.push(PythonShadowRange {
                name,
                start_line,
                end_line,
            });
        }
    }

    let declaration_owners = declarations
        .iter()
        .map(|declaration| owners_by_line.get(&declaration.line).cloned())
        .collect();
    (
        instance_types,
        shadowed_names,
        local_shadow_ranges,
        declaration_owners,
    )
}

fn add_flat_bindings(code: &str, analysis: &mut StructuralAnalysis) {
    if crate::extract::append_flat_bindings(code, &mut analysis.declarations).is_err() {
        analysis.declarations_truncated = true;
        analysis.truncated = true;
    }
}

fn python_indent(line: &str) -> usize {
    line.bytes()
        .take_while(|byte| matches!(byte, b' ' | b'\t'))
        .map(|byte| if byte == b'\t' { 8 } else { 1 })
        .sum()
}

fn python_leading_identifier(input: &str) -> Option<&str> {
    let bytes = input.as_bytes();
    let first = *bytes.first()?;
    if !first.is_ascii_alphabetic() && first != b'_' {
        return None;
    }
    let end = bytes
        .iter()
        .position(|byte| !byte.is_ascii_alphanumeric() && *byte != b'_')
        .unwrap_or(bytes.len());
    Some(&input[..end])
}

fn python_constructor_assignment(line: &str) -> Option<(&str, &str)> {
    let (name, rest) = line.split_once('=')?;
    let name = name.trim();
    let name = python_leading_identifier(name)?;
    if line[..line.find('=').unwrap_or(0)].trim() != name {
        return None;
    }
    let rest = rest.trim_start();
    let class_name = python_leading_identifier(rest)?;
    let tail = rest[class_name.len()..].trim_start();
    tail.starts_with('(').then_some((name, class_name))
}

fn python_assignment_target(line: &str) -> Option<&str> {
    let (left, right) = line.split_once('=')?;
    if right.starts_with('=') || left.ends_with(['!', '<', '>']) {
        return None;
    }
    let target = left.trim().split(':').next()?.trim();
    python_leading_identifier(target).filter(|identifier| *identifier == target)
}

fn python_assignment_targets(line: &str) -> Vec<&str> {
    let Some((left, right)) = line.split_once('=') else {
        return Vec::new();
    };
    if right.starts_with('=') || left.ends_with(['!', '<', '>']) {
        return Vec::new();
    }
    let pattern = left.trim_end_matches(['+', '-', '*', '/', '%', '&', '|', '^', ':']);
    python_target_names(pattern)
}

fn python_target_names(pattern: &str) -> Vec<&str> {
    pattern
        .trim()
        .trim_matches(['(', ')', '[', ']'])
        .split(',')
        .filter_map(|target| {
            let target = target.trim().split(':').next()?.trim();
            python_leading_identifier(target).filter(|name| *name == target)
        })
        .collect()
}

fn python_def_rest(definition: &str) -> Option<&str> {
    definition
        .strip_prefix("async def ")
        .or_else(|| definition.strip_prefix("def "))
}

fn python_function_signature(lines: &[&str], start: usize, rest: &str) -> (String, usize) {
    let mut signature = rest.to_owned();
    let mut open_parens = python_paren_delta(rest);
    if open_parens <= 0 {
        return (signature, start);
    }
    for (line_index, line) in lines.iter().enumerate().skip(start + 1) {
        let line = line.trim();
        signature.push(' ');
        signature.push_str(line);
        open_parens += python_paren_delta(line);
        if open_parens <= 0 {
            return (signature, line_index);
        }
    }
    (signature, lines.len().saturating_sub(1))
}

fn python_paren_delta(text: &str) -> isize {
    text.bytes().fold(0, |depth, byte| match byte {
        b'(' => depth + 1,
        b')' => depth - 1,
        _ => depth,
    })
}

fn python_function_parameter_names(definition: &str) -> Vec<String> {
    let Some(open) = definition.find('(') else {
        return Vec::new();
    };
    let mut parens = 1usize;
    let mut close = None;
    for (offset, byte) in definition.as_bytes()[open + 1..]
        .iter()
        .copied()
        .enumerate()
    {
        match byte {
            b'(' => parens += 1,
            b')' => {
                parens = parens.saturating_sub(1);
                if parens == 0 {
                    close = Some(open + 1 + offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(close) = close else {
        return Vec::new();
    };
    split_python_parameters(&definition[open + 1..close])
        .into_iter()
        .filter_map(|parameter| {
            let parameter = parameter
                .trim()
                .trim_start_matches('*')
                .split([':', '='])
                .next()?
                .trim();
            python_leading_identifier(parameter).filter(|name| *name == parameter)
        })
        .map(str::to_owned)
        .collect()
}

fn split_python_parameters(parameters: &str) -> Vec<&str> {
    let mut result = Vec::new();
    let mut start = 0;
    let mut parens = 0usize;
    let mut brackets = 0usize;
    let mut braces = 0usize;
    for (index, byte) in parameters.bytes().enumerate() {
        match byte {
            b'(' => parens += 1,
            b')' => parens = parens.saturating_sub(1),
            b'[' => brackets += 1,
            b']' => brackets = brackets.saturating_sub(1),
            b'{' => braces += 1,
            b'}' => braces = braces.saturating_sub(1),
            b',' if parens == 0 && brackets == 0 && braces == 0 => {
                result.push(&parameters[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    result.push(&parameters[start..]);
    result
}

fn python_loop_targets(line: &str) -> Vec<&str> {
    let Some(rest) = line.strip_prefix("for ") else {
        return Vec::new();
    };
    let Some((targets, _)) = rest.split_once(" in ") else {
        return Vec::new();
    };
    python_target_names(targets)
}

fn python_with_targets(line: &str) -> Vec<&str> {
    if !line.starts_with("with ") && !line.starts_with("except ") {
        return Vec::new();
    }
    line.split(" as ")
        .skip(1)
        .flat_map(|target| {
            python_target_names(
                target
                    .split(',')
                    .next()
                    .unwrap_or_default()
                    .trim_end_matches(':')
                    .trim(),
            )
        })
        .collect()
}

fn python_scope_declaration_targets(line: &str) -> Vec<&str> {
    let Some(rest) = line
        .strip_prefix("global ")
        .or_else(|| line.strip_prefix("nonlocal "))
    else {
        return Vec::new();
    };
    rest.split(',')
        .filter_map(|part| {
            let name = part.trim();
            python_leading_identifier(name).filter(|identifier| *identifier == name)
        })
        .collect()
}

/// Put locator-independent structural analysis under a language + content digest key.
/// Duplicate digests reuse the retained analysis (same content, any locator).
#[cfg(test)]
pub fn put_analysis(
    handle: u32,
    content_digest_hex: &str,
    language: Language,
    source: &str,
) -> Result<(), PipelineError> {
    put_analysis_with_aliases(handle, content_digest_hex, language, source, false)
}

pub fn put_analysis_with_aliases(
    handle: u32,
    content_digest_hex: &str,
    language: Language,
    source: &str,
    include_compiler_aliases: bool,
) -> Result<(), PipelineError> {
    put_analysis_with_budget(
        handle,
        content_digest_hex,
        language,
        source,
        MAX_RETAINED_ANALYSIS_PAYLOAD_BYTES,
        include_compiler_aliases,
    )
}

fn put_analysis_with_budget(
    handle: u32,
    content_digest_hex: &str,
    language: Language,
    source: &str,
    payload_budget: usize,
    include_compiler_aliases: bool,
) -> Result<(), PipelineError> {
    if content_digest_hex.is_empty() || content_digest_hex.len() > 128 {
        return Err(PipelineError::Invalid);
    }
    let Ok(mut slot) = PIPELINE.lock() else {
        return Err(PipelineError::StaleHandle);
    };
    let aggregate_processed_bytes: usize = slot
        .values()
        .map(|session| session.processed_source_bytes)
        .sum();
    let aggregate_payload: usize = slot
        .values()
        .map(|s| s.retained_analysis_payload_bytes)
        .sum();
    let Some(session) = slot.get_mut(&handle) else {
        return Err(PipelineError::StaleHandle);
    };
    if session.handle != handle {
        return Err(PipelineError::StaleHandle);
    }
    if session.import_inventory_ready {
        return Err(PipelineError::Invalid);
    }
    if session
        .analyses
        .contains_key(&analysis_key(content_digest_hex, language))
    {
        return Ok(());
    }
    if session.analyses.len() >= MAX_PIPELINE_ANALYSES {
        return Err(PipelineError::Limit);
    }
    let next_bytes = session
        .processed_source_bytes
        .checked_add(source.len())
        .ok_or(PipelineError::Limit)?;
    if source.len() > MAX_SOURCE_INPUT_BYTES
        || next_bytes > MAX_SOURCE_WORK_BYTES
        || aggregate_processed_bytes.saturating_add(source.len()) > MAX_SOURCE_WORK_BYTES
    {
        return Err(PipelineError::Limit);
    }
    let (mut analysis, code_view) = analyze_pipeline_source_with_code_view(source, language)
        .map_err(|_| PipelineError::Invalid)?;
    session.analysis_invocations = session.analysis_invocations.saturating_add(1);
    if analysis.non_declaration_truncated {
        return Err(PipelineError::Limit);
    }
    let (import_clauses, reexport_clauses, module_specifiers, computed_module_call) =
        if matches!(language, Language::Node | Language::Unspecified) {
            let channel = crate::matrix_clause_scan::ValidatedCodeChannel::new(source, &code_view)
                .ok_or(PipelineError::Invalid)?;
            let (module_specifiers, computed_module_call) = ecmascript_module_targets_with_channel(
                language,
                &channel,
                crate::matrix_ecmascript_clauses::MAX_ECMASCRIPT_MODULE_SPECIFIERS,
            );
            (
                ecmascript_import_clauses_with_channel(
                    language,
                    &channel,
                    include_compiler_aliases,
                ),
                ecmascript_reexport_clauses_with_channel(
                    language,
                    &channel,
                    include_compiler_aliases,
                ),
                module_specifiers,
                computed_module_call,
            )
        } else {
            (
                crate::matrix_local_imports::local_import_clauses(source, language, &code_view),
                Vec::new(),
                ModuleSpecifierList::Complete(Vec::new()),
                false,
            )
        };
    if language == Language::Python && analysis.declarations.len() > MAX_SYMBOLS_PER_FILE {
        // Preserve the module API when a dense class would consume the file budget.
        let top_level: HashSet<_> = code_view
            .lines()
            .enumerate()
            .filter(|(_, line)| !line.starts_with(char::is_whitespace))
            .map(|(index, _)| index as u32 + 1)
            .collect();
        analysis
            .declarations
            .sort_by_key(|declaration| !top_level.contains(&declaration.line));
    }
    let python_import_clauses = if language == Language::Python {
        python_import_clauses_with_code_view(source, &code_view)
    } else {
        Vec::new()
    };
    let python_all = if language == Language::Python {
        parse_python_all_names(&code_view)
    } else {
        Vec::new()
    };
    let (
        python_instance_types,
        python_shadowed_names,
        python_local_shadow_ranges,
        python_declaration_owners,
    ) = if language == Language::Python {
        python_binding_metadata(&code_view, &analysis.declarations)
    } else {
        (HashMap::new(), HashSet::new(), Vec::new(), Vec::new())
    };
    // Visibility/default-export and call classification depend on content + language,
    // not locator. Duplicate-content bindings reuse these derived results too.
    let mut declaration_flags: Vec<_> = project_declarations(
        source,
        language,
        &analysis.declarations,
        &analysis.export_pairs,
        if language == Language::Python && !python_all.is_empty() {
            Some(python_all.as_slice())
        } else {
            None
        },
    )
    .into_iter()
    .map(|entry| entry.flags)
    .collect();
    if language == Language::Node {
        add_flat_bindings(&code_view, &mut analysis);
        declaration_flags.resize(analysis.declarations.len(), 0);
    }
    let call_projections = project_call_sites(source, &analysis.call_sites)
        .into_iter()
        .map(|entry| OwnedCallProjection {
            flags: entry.flags,
            receiver: entry.receiver,
        })
        .collect();
    let key = analysis_key(content_digest_hex, language);
    let owned = OwnedAnalysis {
        language,
        generated_header: crate::generated_source::generated_header(source),
        analysis,
        declaration_flags,
        call_projections,
        import_clauses,
        reexport_clauses,
        python_import_clauses,
        python_instance_types,
        python_shadowed_names,
        python_local_shadow_ranges,
        python_declaration_owners,
        module_specifiers,
        computed_module_call,
    };
    let payload = owned.payload_bytes().saturating_add(key.capacity());
    let next_payload = session
        .retained_analysis_payload_bytes
        .checked_add(payload)
        .ok_or(PipelineError::Limit)?;
    if next_payload > payload_budget
        || aggregate_payload
            .checked_add(payload)
            .ok_or(PipelineError::Limit)?
            > payload_budget
    {
        return Err(PipelineError::Limit);
    }
    session.analyses.insert(key, owned);
    session.retained_analysis_payload_bytes = next_payload;
    session.processed_source_bytes = next_bytes;
    // Indexes depend on the full locator set; clear until finalize.
    session.indexed = HashMap::new();
    session.retained_index_payload_bytes = 0;
    session.candidate_graph = None;
    session.available_locators = HashSet::new();
    session.referenced_generated = HashSet::new();
    Ok(())
}

fn binding_payload_bytes(locator: &str, binding: &PipelineLocatorBinding) -> usize {
    std::mem::size_of::<PipelineLocatorBinding>()
        + locator.len()
        + binding.content_digest_hex.capacity()
        + binding.scope_json.capacity()
        + binding.provider_id.capacity()
        + binding.provider_version.capacity()
        + binding.digest_algorithm.capacity()
        + binding.digest_value.capacity()
        + binding.input_digest_json.capacity()
}

/// Bind a locator to a previously retained analysis plus identity/scope context.
/// File entity identity is resolved inside Rust from the locator.
pub fn bind_locator(
    handle: u32,
    locator: &str,
    binding: PipelineLocatorBinding,
) -> Result<(), PipelineError> {
    bind_locator_with_budget(handle, locator, binding, MAX_RETAINED_BINDING_PAYLOAD_BYTES)
}

fn bind_locator_with_budget(
    handle: u32,
    locator: &str,
    binding: PipelineLocatorBinding,
    budget: usize,
) -> Result<(), PipelineError> {
    if locator.is_empty() || locator.len() > 4096 {
        return Err(PipelineError::Invalid);
    }
    let Ok(mut slot) = PIPELINE.lock() else {
        return Err(PipelineError::StaleHandle);
    };
    let aggregate_bytes: usize = slot
        .values()
        .map(|s| s.retained_binding_payload_bytes)
        .sum();
    let Some(session) = slot.get_mut(&handle) else {
        return Err(PipelineError::StaleHandle);
    };
    if session.handle != handle {
        return Err(PipelineError::StaleHandle);
    }
    if session.import_inventory_ready {
        return Err(PipelineError::Invalid);
    }
    if !session
        .analyses
        .contains_key(&analysis_key(&binding.content_digest_hex, binding.language))
    {
        return Err(PipelineError::MissingAnalysis);
    }
    if session.bindings.len() >= MAX_LOCATORS && !session.bindings.contains_key(locator) {
        return Err(PipelineError::Limit);
    }
    let previous_bytes = session
        .bindings
        .get(locator)
        .map(|old| binding_payload_bytes(locator, old))
        .unwrap_or(0);
    let new_bytes = binding_payload_bytes(locator, &binding);
    let next_bytes = session
        .retained_binding_payload_bytes
        .checked_sub(previous_bytes)
        .and_then(|n| n.checked_add(new_bytes))
        .ok_or(PipelineError::Limit)?;
    let aggregate_next = aggregate_bytes
        .checked_sub(previous_bytes)
        .and_then(|n| n.checked_add(new_bytes))
        .ok_or(PipelineError::Limit)?;
    if next_bytes > budget || aggregate_next > budget {
        return Err(PipelineError::Limit);
    }
    session.bindings.insert(locator.to_owned(), binding);
    session.retained_binding_payload_bytes = next_bytes;
    session.indexed = HashMap::new();
    session.retained_index_payload_bytes = 0;
    session.candidate_graph = None;
    session.available_locators = HashSet::new();
    session.referenced_generated = HashSet::new();
    Ok(())
}

/// Build locator-scoped indexes and import/reexport bindings from retained IR.
#[cfg(test)]
pub fn finalize_indexes(handle: u32) -> Result<(), PipelineError> {
    finalize_indexes_with_call_budget(handle, MAX_RETAINED_CALL_INDEX_SLOTS)
}

#[cfg(test)]
fn finalize_indexes_with_call_budget(handle: u32, call_budget: usize) -> Result<(), PipelineError> {
    finalize_indexes_with_budgets(
        handle,
        call_budget,
        MAX_RETAINED_INDEX_PAYLOAD_BYTES,
        &CompilerAliases::default(),
    )
}
pub(crate) fn finalize_indexes_with_aliases(
    handle: u32,
    aliases: &CompilerAliases,
) -> Result<(), PipelineError> {
    finalize_indexes_with_budgets(
        handle,
        MAX_RETAINED_CALL_INDEX_SLOTS,
        MAX_RETAINED_INDEX_PAYLOAD_BYTES,
        aliases,
    )
}

fn finalize_indexes_with_budgets(
    handle: u32,
    call_budget: usize,
    payload_budget: usize,
    aliases: &CompilerAliases,
) -> Result<(), PipelineError> {
    let Ok(mut slot) = PIPELINE.lock() else {
        return Err(PipelineError::StaleHandle);
    };
    let other_call_slots: usize = slot
        .values()
        .filter(|s| s.handle != handle)
        .flat_map(|s| s.indexed.values())
        .map(|index| index.bound_calls.len())
        .sum();
    let other_payload: usize = slot
        .values()
        .filter(|s| s.handle != handle)
        .map(|s| s.retained_index_payload_bytes)
        .sum();
    let Some(session) = slot.get_mut(&handle) else {
        return Err(PipelineError::StaleHandle);
    };
    if session.handle != handle {
        return Err(PipelineError::StaleHandle);
    }
    if session.import_inventory_ready {
        return Err(PipelineError::Invalid);
    }
    let requested_call_slots =
        session
            .bindings
            .values()
            .try_fold(other_call_slots, |total, binding| {
                let owned = session
                    .analyses
                    .get(&analysis_key(&binding.content_digest_hex, binding.language))
                    .ok_or(PipelineError::MissingAnalysis)?;
                total
                    .checked_add(owned.analysis.call_sites.len())
                    .ok_or(PipelineError::Limit)
            })?;
    if requested_call_slots > call_budget {
        return Err(PipelineError::Limit);
    }
    let available: HashSet<String> = session.bindings.keys().cloned().collect();
    let languages: HashMap<String, Language> = session
        .bindings
        .iter()
        .map(|(locator, binding)| (locator.clone(), binding.language))
        .collect();
    let mut indexed = HashMap::new();
    let mut graph = CallCandidateGraph::default();
    let mut payload = available
        .iter()
        .map(|s| s.capacity() + std::mem::size_of::<String>())
        .sum::<usize>();
    if other_payload.saturating_add(payload) > payload_budget {
        return Err(PipelineError::Limit);
    }

    for (locator, binding) in &session.bindings {
        let owned = session
            .analyses
            .get(&analysis_key(&binding.content_digest_hex, binding.language))
            .ok_or(PipelineError::MissingAnalysis)?;
        let file_identity = resolve("workspai", "file", locator, false);
        let IdentityResult::Accepted {
            id: file_entity_id, ..
        } = file_identity
        else {
            return Err(PipelineError::Identity);
        };
        let generated = owned.generated_header || crate::generated_source::generated_path(locator);
        let discovered_symbols = owned.analysis.declarations.len() as u32;
        // The product projection limit is not an indexing limit for
        // generated inputs. A generated declaration beyond that boundary may
        // still be the proven target of an authored import/call. Keep the full
        // bounded analyzer result available to the resolver, then project only
        // referenced generated symbols below. Preflight its retained payload
        // before cloning declaration strings into the session index.
        if generated {
            let generated_symbol_payload =
                owned
                    .analysis
                    .declarations
                    .iter()
                    .try_fold(0usize, |total, declaration| {
                        let symbol_bytes = std::mem::size_of::<CallSymbolRef>()
                            .checked_add(locator.len())
                            .and_then(|value| value.checked_add(declaration.name.capacity()))
                            .and_then(|value| {
                                value.checked_add(decl_detail(declaration.kind).len())
                            })
                            // `symbols`, `all_by_name`, and (for visible symbols)
                            // `visible_by_name` retain independent owned rows.
                            // Include the maximum copies plus conservative B-tree
                            // node/key overhead before creating those clones.
                            .and_then(|value| value.checked_mul(3))
                            .and_then(|value| value.checked_add(96))
                            .ok_or(PipelineError::Limit)?;
                        total.checked_add(symbol_bytes).ok_or(PipelineError::Limit)
                    })?;
            if other_payload
                .saturating_add(payload)
                .saturating_add(generated_symbol_payload)
                > payload_budget
            {
                return Err(PipelineError::Limit);
            }
        }
        let mut symbols = Vec::new();
        let mut projected_flags = Vec::new();
        for (declaration, flags) in owned
            .analysis
            .declarations
            .iter()
            .zip(&owned.declaration_flags)
            .take(if generated {
                usize::MAX
            } else {
                MAX_SYMBOLS_PER_FILE
            })
        {
            symbols.push(CallSymbolRef {
                locator: locator.clone(),
                name: declaration.name.clone(),
                detail: decl_detail(declaration.kind).to_owned(),
                generated,
            });
            projected_flags.push(*flags);
        }
        let import_bindings = resolve_import_bindings(locator, owned, &available, aliases);
        let reexports = resolve_reexports(locator, owned, &available, aliases);

        let mut visible_by_name: std::collections::BTreeMap<String, Vec<CallSymbolRef>> =
            std::collections::BTreeMap::new();
        let mut all_by_name: std::collections::BTreeMap<String, Vec<CallSymbolRef>> =
            std::collections::BTreeMap::new();
        let mut defaults = Vec::new();
        for (symbol, flags) in symbols.iter().zip(projected_flags.iter()) {
            all_by_name
                .entry(symbol.name.clone())
                .or_default()
                .push(symbol.clone());
            if *flags & DECL_FLAG_VISIBLE != 0 {
                visible_by_name
                    .entry(symbol.name.clone())
                    .or_default()
                    .push(symbol.clone());
            }
            if *flags & DECL_FLAG_DEFAULT_EXPORT != 0 {
                defaults.push(symbol.clone());
            }
        }
        graph.indexes.insert(
            locator.clone(),
            FileSymbolIndexRef {
                visible_by_name,
                all_by_name,
                defaults,
                language_python: owned.language == Language::Python,
                python_instance_types: owned.python_instance_types.clone(),
                python_shadowed_names: owned.python_shadowed_names.clone(),
                python_local_shadow_ranges: owned.python_local_shadow_ranges.clone(),
                python_methods_by_class: python_methods_by_class(owned, &symbols),
            },
        );
        graph.export_maps.insert(
            locator.clone(),
            owned.analysis.export_pairs.iter().cloned().collect(),
        );
        graph
            .reexports_by_file
            .insert(locator.clone(), reexports.clone());

        indexed.insert(
            locator.clone(),
            IndexedLocator {
                binding: binding.clone(),
                file_entity_id,
                symbols,
                projected_flags,
                indexed_symbols: discovered_symbols.min(MAX_SYMBOLS_PER_FILE as u32),
                discovered_symbols,
                generated,
                bound_calls: Vec::new(),
                supplemental_python_calls: Vec::new(),
                binding_resolutions: 0,
                external_calls: 0,
                excluded_calls: 0,
                import_bindings,
                reexports,
            },
        );
        payload = payload
            .checked_add(locator_index_payload(locator, &indexed[locator], &graph))
            .ok_or(PipelineError::Limit)?;
        if other_payload.saturating_add(payload) > payload_budget {
            return Err(PipelineError::Limit);
        }
    }
    let mut referenced_generated = HashSet::new();
    for (locator, item) in &mut indexed {
        let owned = session
            .analyses
            .get(&analysis_key(
                &item.binding.content_digest_hex,
                item.binding.language,
            ))
            .ok_or(PipelineError::MissingAnalysis)?;
        if item.generated {
            continue;
        }
        let (calls, supplemental_python_calls, resolutions, external_calls, excluded_calls) =
            bind_calls(locator, item, owned, &graph, &languages);
        let mut emitted_by_name: HashMap<&str, usize> = HashMap::new();
        for (site, call) in owned.analysis.call_sites.iter().zip(&calls) {
            if let Some(CallBinding::Target(target)) = call.as_deref() {
                let count = emitted_by_name.entry(&site.name).or_default();
                if *count >= MAX_CALLS_PER_SYMBOL {
                    continue;
                }
                *count += 1;
                if target.generated {
                    referenced_generated.insert((
                        target.locator.clone(),
                        target.detail.clone(),
                        target.name.clone(),
                    ));
                }
            }
        }
        payload = payload
            .checked_add(bound_calls_payload(&calls))
            .ok_or(PipelineError::Limit)?;
        if other_payload.saturating_add(payload) > payload_budget {
            return Err(PipelineError::Limit);
        }
        item.bound_calls = calls;
        item.supplemental_python_calls = supplemental_python_calls;
        item.binding_resolutions = resolutions;
        item.external_calls = external_calls;
        item.excluded_calls = excluded_calls;
    }
    payload = payload
        .checked_add(
            referenced_generated
                .iter()
                .map(|(a, b, c)| {
                    std::mem::size_of::<(String, String, String)>()
                        + a.capacity()
                        + b.capacity()
                        + c.capacity()
                })
                .sum::<usize>(),
        )
        .ok_or(PipelineError::Limit)?;
    if other_payload.saturating_add(payload) > payload_budget {
        return Err(PipelineError::Limit);
    }
    session.retained_index_payload_bytes = payload;
    session.referenced_generated = referenced_generated;
    session.available_locators = available;
    session.indexed = indexed;
    session.candidate_graph = Some(graph);
    Ok(())
}

fn resolve_import_bindings(
    locator: &str,
    owned: &OwnedAnalysis,
    available: &HashSet<String>,
    aliases: &CompilerAliases,
) -> Vec<ImportBindingRef> {
    let clauses = if owned.language == Language::Python {
        &owned.python_import_clauses
    } else {
        &owned.import_clauses
    };
    let mut out = Vec::new();
    for clause in clauses {
        let Some(resolved) = aliases.resolve(locator, &clause.specifier, owned.language, available)
        else {
            continue;
        };
        for name in &clause.names {
            out.push(ImportBindingRef {
                locator: resolved.clone(),
                local_name: name.local.clone(),
                exported_name: name.exported.clone(),
            });
        }
    }
    out
}

fn python_methods_by_class(
    owned: &OwnedAnalysis,
    symbols: &[CallSymbolRef],
) -> HashMap<String, HashMap<String, Vec<CallSymbolRef>>> {
    if owned.language != Language::Python {
        return HashMap::new();
    }
    let mut methods: HashMap<String, HashMap<String, Vec<CallSymbolRef>>> = HashMap::new();
    for ((declaration, owner), symbol) in owned
        .analysis
        .declarations
        .iter()
        .zip(&owned.python_declaration_owners)
        .zip(symbols)
    {
        let Some(owner) = owner else { continue };
        if !matches!(
            declaration.kind,
            DeclarationKind::Function | DeclarationKind::Method
        ) {
            continue;
        }
        methods
            .entry(owner.clone())
            .or_default()
            .entry(declaration.name.clone())
            .or_default()
            .push(symbol.clone());
    }
    methods
}

fn python_instance_method_candidates(
    current_locator: &str,
    receiver: &str,
    method: &str,
    line: u32,
    indexed: &IndexedLocator,
    graph: &CallCandidateGraph,
) -> Option<Vec<CallSymbolRef>> {
    let current_file = graph.indexes.get(current_locator);
    if current_file.is_some_and(|file| {
        file.python_shadowed_names.contains(receiver)
            || file.python_local_shadow_ranges.iter().any(|shadow| {
                shadow.name == receiver && shadow.start_line <= line && line < shadow.end_line
            })
    }) {
        return None;
    }
    let mut candidates = Vec::new();
    let add_instance_methods =
        |instance_name: &str, index: &FileSymbolIndexRef, output: &mut Vec<CallSymbolRef>| {
            if let Some(class_name) = index.python_instance_types.get(instance_name) {
                if let Some(methods) = index
                    .python_methods_by_class
                    .get(class_name)
                    .and_then(|methods| methods.get(method))
                {
                    output.extend(methods.iter().cloned());
                }
                true
            } else {
                false
            }
        };

    let mut known_instance = false;
    if let Some(file) = graph.indexes.get(current_locator) {
        known_instance |= add_instance_methods(receiver, file, &mut candidates);
    }
    for binding in indexed
        .import_bindings
        .iter()
        .filter(|binding| binding.local_name == receiver && binding.exported_name != "*")
    {
        if let Some(file) = graph.indexes.get(&binding.locator) {
            known_instance |= add_instance_methods(&binding.exported_name, file, &mut candidates);
        }
    }
    known_instance.then_some(candidates)
}

fn resolve_reexports(
    locator: &str,
    owned: &OwnedAnalysis,
    available: &HashSet<String>,
    aliases: &CompilerAliases,
) -> Vec<ReexportBindingRef> {
    let mut out = Vec::new();
    for clause in &owned.reexport_clauses {
        let Some(resolved) = aliases.resolve(locator, &clause.specifier, owned.language, available)
        else {
            continue;
        };
        for name in &clause.names {
            out.push(ReexportBindingRef {
                locator: resolved.clone(),
                exported_name: name.exported.clone(),
                source_exported_name: name.source_exported.clone(),
            });
        }
    }
    out
}

fn same_directory_peers(
    locator: &str,
    language: Language,
    languages: &HashMap<String, Language>,
) -> Vec<String> {
    // Match TS `matrixSameDirectoryPeers`: implicit directory packages are
    // Go/Java/Kotlin only. Enabling peers for Node/TS falsely binds `@/` imports
    // and unresolved re-exports to same-folder symbols.
    if !matches!(language, Language::Go | Language::Java | Language::Kotlin) {
        return Vec::new();
    }
    let slash = locator.rfind('/');
    let dir = slash.map(|i| &locator[..i]).unwrap_or("");
    let mut peers = Vec::new();
    for (candidate, peer_language) in languages {
        if candidate == locator || *peer_language != language {
            continue;
        }
        let peer_dir = candidate.rfind('/').map(|i| &candidate[..i]).unwrap_or("");
        if peer_dir == dir {
            peers.push(candidate.clone());
        }
    }
    peers.sort();
    peers
}

fn external_free_call_name(name: &str) -> bool {
    matches!(
        name,
        "Array"
            | "BigInt"
            | "Boolean"
            | "Buffer"
            | "Date"
            | "Error"
            | "Intl"
            | "JSON"
            | "Map"
            | "Math"
            | "Number"
            | "Object"
            | "Promise"
            | "Proxy"
            | "Reflect"
            | "Set"
            | "String"
            | "Symbol"
            | "console"
            | "decodeURIComponent"
            | "encodeURIComponent"
            | "fetch"
            | "isFinite"
            | "isNaN"
            | "parseFloat"
            | "parseInt"
            | "process"
            | "require"
            | "structuredClone"
            | "dict"
            | "getattr"
            | "hasattr"
            | "int"
            | "isinstance"
            | "len"
            | "list"
            | "print"
            | "range"
            | "setattr"
            | "str"
            | "super"
            | "tuple"
            | "type"
    )
}

/// Resolve once after all locator indexes exist. Projection never repeats the walk.
fn bind_calls(
    locator: &str,
    indexed: &IndexedLocator,
    owned: &OwnedAnalysis,
    graph: &CallCandidateGraph,
    languages: &HashMap<String, Language>,
) -> (Vec<Option<Arc<CallBinding>>>, Vec<bool>, u32, u32, u32) {
    let peer_symbols: Vec<CallSymbolRef> = same_directory_peers(locator, owned.language, languages)
        .iter()
        .flat_map(|peer| {
            graph
                .indexes
                .get(peer)
                .into_iter()
                .flat_map(|index| index.visible_by_name.values().flatten().cloned())
        })
        .collect();
    let local = &indexed.symbols;
    let mut known: HashSet<String> = local.iter().map(|symbol| symbol.name.clone()).collect();
    for binding in &indexed.import_bindings {
        if binding.exported_name == "*" {
            if let Some(index) = graph.indexes.get(&binding.locator) {
                known.extend(index.visible_by_name.keys().cloned());
            }
        } else {
            known.insert(binding.local_name.clone());
        }
    }
    known.extend(peer_symbols.iter().map(|symbol| symbol.name.clone()));
    let mut memo: HashMap<(String, String), Option<Arc<CallBinding>>> = HashMap::new();
    let mut external_calls = 0u32;
    let mut excluded_calls = 0u32;
    let namespaces: HashSet<&str> = indexed
        .import_bindings
        .iter()
        .filter(|binding| binding.exported_name == "*")
        .map(|binding| binding.local_name.as_str())
        .collect();
    let resolved: Vec<(Option<Arc<CallBinding>>, bool)> = owned
        .analysis
        .call_sites
        .iter()
        .zip(&owned.call_projections)
        .map(|(site, projection)| {
            if projection.flags & (CALL_FLAG_EXCLUDE_KEYWORD | CALL_FLAG_EXCLUDE_CTOR) != 0 {
                excluded_calls += 1;
                return (None, false);
            }
            let receiver = if projection.flags & CALL_FLAG_IS_MEMBER != 0 {
                match projection.receiver.as_deref() {
                    Some(receiver) => Some(receiver),
                    None => {
                        external_calls += 1;
                        return (None, false);
                    }
                }
            } else {
                None
            };
            let python_instance_methods = receiver
                .and_then(|receiver| {
                    (owned.language == Language::Python).then(|| {
                        python_instance_method_candidates(
                            locator, receiver, &site.name, site.line, indexed, graph,
                        )
                    })
                })
                .flatten();
            if let Some(receiver) = receiver {
                if !matches!(receiver, "this" | "self" | "super")
                    && !namespaces.contains(receiver)
                    && python_instance_methods.is_none()
                {
                    external_calls += 1;
                    return (None, false);
                }
            }
            let key = (
                match receiver {
                    None => "free".to_owned(),
                    Some("this" | "self" | "super") => "local-member".to_owned(),
                    Some(receiver) => format!("namespace:{receiver}"),
                },
                site.name.clone(),
            );
            if receiver.is_none() && !known.contains(&site.name) {
                if external_free_call_name(&site.name) {
                    external_calls += 1;
                }
                return (None, false);
            }
            let binding = memo
                .entry(key)
                .or_insert_with(|| {
                    let named_local = || local.iter().filter(|symbol| symbol.name == site.name);
                    match receiver {
                        Some("this" | "self" | "super") => resolve_indexed_call_target(
                            named_local(),
                            std::iter::empty(),
                            std::iter::empty(),
                        ),
                        Some(receiver) => {
                            let bindings: Vec<ImportBindingRef> = indexed
                                .import_bindings
                                .iter()
                                .filter(|binding| {
                                    binding.local_name == receiver && binding.exported_name == "*"
                                })
                                .cloned()
                                .collect();
                            if !bindings.is_empty() {
                                let imported =
                                    imported_call_candidates(&site.name, &bindings, graph);
                                resolve_indexed_call_target(
                                    std::iter::empty(),
                                    imported.iter(),
                                    std::iter::empty(),
                                )
                            } else if let Some(candidates) = &python_instance_methods {
                                resolve_indexed_call_target(
                                    std::iter::empty(),
                                    candidates.iter(),
                                    std::iter::empty(),
                                )
                            } else {
                                None
                            }
                        }
                        None => {
                            let imported = imported_call_candidates(
                                &site.name,
                                &indexed.import_bindings,
                                graph,
                            );
                            resolve_indexed_call_target(
                                named_local(),
                                imported.iter(),
                                peer_symbols
                                    .iter()
                                    .filter(|symbol| symbol.name == site.name),
                            )
                        }
                    }
                    .map(Arc::new)
                })
                .clone();
            let supplemental = python_instance_methods.is_some()
                && matches!(binding.as_deref(), Some(CallBinding::Target(_)));
            (binding, supplemental)
        })
        .collect();
    let (calls, supplemental): (Vec<_>, Vec<_>) = resolved.into_iter().unzip();
    (
        calls,
        supplemental,
        memo.len() as u32,
        external_calls,
        excluded_calls,
    )
}

struct OwnedRow {
    semantics: Option<(&'static str, &'static str)>,
    fact_id: String,
    evidence_id: String,
    object_id: String,
    extension_key: &'static str,
    extension_value: String,
}

/// Dedicated control session: admit one inventory, without sharing mutable indexes.
pub fn put_import_inventory(handle: u32, locators: Vec<String>) -> Result<(), PipelineError> {
    let mut slot = PIPELINE.lock().map_err(|_| PipelineError::StaleHandle)?;
    let other: usize = slot
        .values()
        .filter(|s| s.handle != handle)
        .map(|s| s.retained_index_payload_bytes)
        .sum();
    let session = slot.get_mut(&handle).ok_or(PipelineError::StaleHandle)?;
    if session.import_inventory_ready
        || !session.bindings.is_empty()
        || !session.analyses.is_empty()
        || session.candidate_graph.is_some()
    {
        return Err(PipelineError::Invalid);
    }
    if locators.len() > 100_000 {
        return Err(PipelineError::Limit);
    }
    let inventory: HashSet<_> = locators.into_iter().collect();
    let payload: usize = inventory
        .iter()
        .map(|s| s.capacity() + std::mem::size_of::<String>())
        .sum();
    if payload > 16 * 1024 * 1024
        || other.saturating_add(payload) > MAX_RETAINED_INDEX_PAYLOAD_BYTES
    {
        return Err(PipelineError::Limit);
    }
    session.available_locators = inventory;
    session.import_inventory_ready = true;
    session.retained_index_payload_bytes = payload;
    Ok(())
}
pub fn assert_import_session(handle: u32) -> Result<(), PipelineError> {
    let slot = PIPELINE.lock().map_err(|_| PipelineError::StaleHandle)?;
    let session = slot.get(&handle).ok_or(PipelineError::StaleHandle)?;
    if !session.import_inventory_ready {
        return Err(PipelineError::NotFinalized);
    }
    Ok(())
}
pub fn project_import_compact(
    handle: u32,
    context: &crate::ecmascript_import_projection::ImportProjectionContext<'_>,
) -> Result<Vec<u8>, i32> {
    let slot = PIPELINE.lock().map_err(|_| -56)?;
    let session = slot.get(&handle).ok_or(-56)?;
    if !session.import_inventory_ready {
        return Err(-62);
    }
    crate::ecmascript_import_projection::project(context, &session.available_locators)
        .map_err(|e| e.abi_code())
}

pub fn project_language_import_compact(
    handle: u32,
    language: &str,
    context: &crate::ecmascript_import_projection::ImportProjectionContext<'_>,
) -> Result<Vec<u8>, i32> {
    let slot = PIPELINE.lock().map_err(|_| -56)?;
    let session = slot.get(&handle).ok_or(-56)?;
    if !session.import_inventory_ready {
        return Err(-62);
    }
    crate::language_imports::project(context, language, &session.available_locators)
        .map_err(|e| e.abi_code())
}

pub fn module_specifiers_for_locator(
    handle: u32,
    locator: &str,
) -> Result<Option<Vec<String>>, PipelineError> {
    let slot = PIPELINE.lock().map_err(|_| PipelineError::StaleHandle)?;
    let session = slot.get(&handle).ok_or(PipelineError::StaleHandle)?;
    let binding = session
        .bindings
        .get(locator)
        .ok_or(PipelineError::MissingBinding)?;
    let owned = session
        .analyses
        .get(&analysis_key(&binding.content_digest_hex, binding.language))
        .ok_or(PipelineError::MissingAnalysis)?;
    Ok(match &owned.module_specifiers {
        ModuleSpecifierList::Complete(list) => Some(list.clone()),
        ModuleSpecifierList::Overflow => None,
    })
}

pub fn computed_module_call_for_locator(handle: u32, locator: &str) -> Result<bool, PipelineError> {
    let slot = PIPELINE.lock().map_err(|_| PipelineError::StaleHandle)?;
    let session = slot.get(&handle).ok_or(PipelineError::StaleHandle)?;
    let binding = session
        .bindings
        .get(locator)
        .ok_or(PipelineError::MissingBinding)?;
    let owned = session
        .analyses
        .get(&analysis_key(&binding.content_digest_hex, binding.language))
        .ok_or(PipelineError::MissingAnalysis)?;
    Ok(owned.computed_module_call)
}

/// Projection-local memo: at most one entry per emitted fact, never retained
/// across locator projections or sessions. Invalid identities are not cached.
#[derive(Default)]
struct ProjectionSymbolIdentities {
    ids: HashMap<String, String>,
    #[cfg(test)]
    resolutions: usize,
}

impl ProjectionSymbolIdentities {
    fn resolve(&mut self, symbol: &CallSymbolRef) -> Result<String, PipelineError> {
        let raw = format!("{}:{}:{}", symbol.locator, symbol.detail, symbol.name);
        if let Some(id) = self.ids.get(&raw) {
            return Ok(id.clone());
        }
        let IdentityResult::Accepted { id, .. } = resolve("workspai", "symbol", &raw, false) else {
            return Err(PipelineError::Identity);
        };
        if self.ids.len() >= MAX_PROJECT_FACTS {
            return Err(PipelineError::Limit);
        }
        #[cfg(test)]
        {
            self.resolutions += 1;
        }
        self.ids.insert(raw, id.clone());
        Ok(id)
    }
}

pub fn project_locator_compact(
    handle: u32,
    locator: &str,
) -> Result<(Vec<u8>, Vec<String>, PipelineProjectTelemetry), PipelineError> {
    let Ok(mut slot) = PIPELINE.lock() else {
        return Err(PipelineError::StaleHandle);
    };
    let Some(session) = slot.get_mut(&handle) else {
        return Err(PipelineError::StaleHandle);
    };
    if session.handle != handle {
        return Err(PipelineError::StaleHandle);
    }
    if session.import_inventory_ready {
        return Err(PipelineError::Invalid);
    }
    if session.candidate_graph.is_none() {
        return Err(PipelineError::NotFinalized);
    }
    let indexed = session
        .indexed
        .get(locator)
        .ok_or(PipelineError::MissingBinding)?;
    let owned = session
        .analyses
        .get(&analysis_key(
            &indexed.binding.content_digest_hex,
            indexed.binding.language,
        ))
        .ok_or(PipelineError::MissingAnalysis)?;

    let mut rows_owned: Vec<OwnedRow> = Vec::new();
    let mut fact_ids: Vec<String> = Vec::new();
    let mut identities = ProjectionSymbolIdentities::default();
    let mut decl_facts = 0u32;
    let mut export_facts = 0u32;
    let mut call_facts = 0u32;
    let mut truncated_calls = 0u32;

    let evidence_decl = format!(
        "evidence:source-declaration:{}",
        format_index(indexed.binding.input_index)
    );
    let evidence_export = format!(
        "evidence:source-export:{}",
        format_index(indexed.binding.input_index)
    );
    let evidence_call = format!(
        "evidence:source-call:{}",
        format_index(indexed.binding.input_index)
    );

    for (symbol_index, (symbol, _flags)) in indexed
        .symbols
        .iter()
        .zip(indexed.projected_flags.iter())
        .enumerate()
    {
        if indexed.generated
            && !session.referenced_generated.contains(&(
                symbol.locator.clone(),
                symbol.detail.clone(),
                symbol.name.clone(),
            ))
        {
            continue;
        }
        // Fail closed: never return a truncated compact batch as success.
        if rows_owned.len() >= MAX_PROJECT_FACTS {
            return Err(PipelineError::Limit);
        }
        let id = identities.resolve(symbol)?;
        let fact_id = format!(
            "fact:source-declaration:{}:{}:{}",
            format_index(indexed.binding.input_index),
            format_index(symbol_index as u32),
            indexed.binding.digest_value
        );
        fact_ids.push(fact_id.clone());
        rows_owned.push(OwnedRow {
            semantics: Some(("source.declaration", "defines")),
            fact_id,
            evidence_id: evidence_decl.clone(),
            object_id: id,
            extension_key: "symbolName",
            // Compact stores raw strings; compose JSON-escapes on canonicalize.
            extension_value: symbol.name.clone(),
        });
        decl_facts = decl_facts.saturating_add(1);
    }

    let mut export_index = 0u32;
    for (symbol, flags) in indexed.symbols.iter().zip(indexed.projected_flags.iter()) {
        if indexed.generated || *flags & DECL_FLAG_VISIBLE == 0 {
            continue;
        }
        if rows_owned.len() >= MAX_PROJECT_FACTS {
            return Err(PipelineError::Limit);
        }
        let id = identities.resolve(symbol)?;
        let fact_id = format!(
            "fact:source-export:{}:{}:{}",
            format_index(indexed.binding.input_index),
            format_index(export_index),
            indexed.binding.digest_value
        );
        fact_ids.push(fact_id.clone());
        rows_owned.push(OwnedRow {
            semantics: Some(("source.export", "exports")),
            fact_id,
            evidence_id: evidence_export.clone(),
            object_id: id,
            extension_key: "symbolName",
            extension_value: symbol.name.clone(),
        });
        export_index = export_index.saturating_add(1);
        export_facts = export_facts.saturating_add(1);
    }

    let mut call_index = 0u32;
    let mut selected_for_name: HashMap<String, usize> = HashMap::new();
    let mut primary_call_indices = Vec::new();
    let mut supplemental_call_indices = Vec::new();
    for (index, (site, binding)) in owned
        .analysis
        .call_sites
        .iter()
        .zip(&indexed.bound_calls)
        .enumerate()
    {
        if !matches!(binding.as_deref(), Some(CallBinding::Target(_))) {
            continue;
        }
        let count = selected_for_name.entry(site.name.clone()).or_default();
        if *count >= MAX_CALLS_PER_SYMBOL {
            truncated_calls = truncated_calls.saturating_add(1);
            continue;
        }
        *count += 1;
        if indexed
            .supplemental_python_calls
            .get(index)
            .copied()
            .unwrap_or(false)
        {
            supplemental_call_indices.push(index);
        } else {
            primary_call_indices.push(index);
        }
    }

    let mut emitted_for_name: HashMap<String, usize> = HashMap::new();
    for indices in [&primary_call_indices, &supplemental_call_indices] {
        for index in indices {
            let site = &owned.analysis.call_sites[*index];
            let binding = &indexed.bound_calls[*index];
            let _ = push_call_row(
                binding.as_deref().cloned(),
                site,
                locator,
                &indexed.binding,
                call_index,
                &evidence_call,
                &mut emitted_for_name,
                &mut rows_owned,
                &mut fact_ids,
                &mut call_index,
                &mut call_facts,
                &mut identities,
                &mut truncated_calls,
            )?;
        }
    }

    if rows_owned.is_empty() {
        // Empty source / no projectable symbols: return an empty compact marker.
        session.project_invocations = session.project_invocations.saturating_add(1);
        let telemetry = PipelineProjectTelemetry {
            call_binding_resolutions: indexed.binding_resolutions,
            ambiguous_calls: indexed
                .bound_calls
                .iter()
                .filter(|call| matches!(call.as_deref(), Some(CallBinding::Ambiguous)))
                .count() as u32,
            external_calls: indexed.external_calls,
            excluded_calls: indexed.excluded_calls,
            generated: indexed.generated,
            analysis_truncated: owned.analysis.truncated,
            indexed_symbols: indexed.indexed_symbols,
            discovered_symbols: indexed.discovered_symbols,
            truncated_calls,
            declaration_facts: 0,
            export_facts: 0,
            call_facts: 0,
            analysis_invocations: session.analysis_invocations,
            project_invocations: session.project_invocations,
            retained_analyses: session.analyses.len() as u32,
            bound_locators: session.bindings.len() as u32,
        };
        return Ok((Vec::new(), Vec::new(), telemetry));
    }

    let subject = CompactEntityRef {
        id: indexed.file_entity_id.as_str(),
        kind: "file",
        identity_scheme_json: IDENTITY_SCHEME_JSON,
        scope_json: indexed.binding.scope_json.as_str(),
    };
    let rows: Vec<ObservedEdgeCompactRow<'_>> = rows_owned
        .iter()
        .map(|row| ObservedEdgeCompactRow {
            semantics: row.semantics,
            fact_id: row.fact_id.as_str(),
            evidence_id: row.evidence_id.as_str(),
            locator,
            digest_algorithm: indexed.binding.digest_algorithm.as_str(),
            digest_value: indexed.binding.digest_value.as_str(),
            input_digest_json: indexed.binding.input_digest_json.as_str(),
            object: CompactEntityRef {
                id: row.object_id.as_str(),
                kind: "symbol",
                identity_scheme_json: IDENTITY_SCHEME_JSON,
                scope_json: indexed.binding.scope_json.as_str(),
            },
            extension: Some((row.extension_key, row.extension_value.as_str())),
            second_extension: None,
        })
        .collect();

    let bytes = encode_observed_edge_compact(&ObservedEdgeCompactRequest {
        subject,
        scope_json: indexed.binding.scope_json.as_str(),
        provider_id: indexed.binding.provider_id.as_str(),
        provider_version: indexed.binding.provider_version.as_str(),
        // Homogeneous defaults unused when every row carries semantics.
        fact_type: "source.declaration",
        predicate: "defines",
        derivation: "extracted",
        authority: "observed",
        confidence_json: "0.7",
        rows: &rows,
    })
    .map_err(|_| PipelineError::Invalid)?;

    session.project_invocations = session.project_invocations.saturating_add(1);
    let telemetry = PipelineProjectTelemetry {
        ambiguous_calls: indexed
            .bound_calls
            .iter()
            .filter(|call| matches!(call.as_deref(), Some(CallBinding::Ambiguous)))
            .count() as u32,
        external_calls: indexed.external_calls,
        excluded_calls: indexed.excluded_calls,
        generated: indexed.generated,
        analysis_truncated: owned.analysis.truncated,
        indexed_symbols: indexed.indexed_symbols,
        call_binding_resolutions: indexed.binding_resolutions,
        discovered_symbols: indexed.discovered_symbols,
        truncated_calls,
        declaration_facts: decl_facts,
        export_facts: export_facts,
        call_facts: call_facts,
        analysis_invocations: session.analysis_invocations,
        project_invocations: session.project_invocations,
        retained_analyses: session.analyses.len() as u32,
        bound_locators: session.bindings.len() as u32,
    };
    Ok((bytes, fact_ids, telemetry))
}

fn push_call_row(
    binding: Option<CallBinding>,
    site: &CallSiteRecord,
    locator: &str,
    loc_binding: &PipelineLocatorBinding,
    call_index: u32,
    evidence_call: &str,
    emitted_for_name: &mut HashMap<String, usize>,
    rows_owned: &mut Vec<OwnedRow>,
    fact_ids: &mut Vec<String>,
    call_index_out: &mut u32,
    call_facts: &mut u32,
    identities: &mut ProjectionSymbolIdentities,
    truncated_calls: &mut u32,
) -> Result<bool, PipelineError> {
    let Some(CallBinding::Target(target)) = binding else {
        return Ok(false);
    };
    let emitted = emitted_for_name.entry(site.name.clone()).or_insert(0);
    if *emitted >= MAX_CALLS_PER_SYMBOL {
        *truncated_calls = truncated_calls.saturating_add(1);
        return Ok(false);
    }
    if rows_owned.len() >= MAX_PROJECT_FACTS {
        return Err(PipelineError::Limit);
    }
    let id = identities.resolve(&target)?;
    let fact_id = format!(
        "fact:source-call:{}:{}:{}",
        format_index(loc_binding.input_index),
        format_index(call_index),
        loc_binding.digest_value
    );
    fact_ids.push(fact_id.clone());
    rows_owned.push(OwnedRow {
        semantics: Some(("source.call", "calls")),
        fact_id,
        evidence_id: evidence_call.to_owned(),
        object_id: id,
        extension_key: "calleeName",
        // Compact stores raw strings; compose JSON-escapes on canonicalize.
        extension_value: site.name.clone(),
    });
    *emitted += 1;
    *call_index_out = call_index.saturating_add(1);
    *call_facts = call_facts.saturating_add(1);
    let _ = locator;
    Ok(true)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PipelineProjectTelemetry {
    pub ambiguous_calls: u32,
    pub external_calls: u32,
    pub excluded_calls: u32,
    pub generated: bool,
    pub analysis_truncated: bool,
    pub indexed_symbols: u32,
    pub call_binding_resolutions: u32,
    pub discovered_symbols: u32,
    pub truncated_calls: u32,
    pub declaration_facts: u32,
    pub export_facts: u32,
    pub call_facts: u32,
    pub analysis_invocations: u64,
    pub project_invocations: u64,
    pub retained_analyses: u32,
    pub bound_locators: u32,
}

fn format_index(index: u32) -> String {
    format!("{index:08}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compose::compact_batch_fact_count;
    use crate::sha256::{hex32, Sha256};

    #[test]
    fn only_real_flat_declarations_supply_local_value_names() {
        let source = concat!(
            "const s = \u{60}\nconst { phantom } = x;\n\u{60};\n",
            "/* const { absent } = x; */\n",
            "const { invalid = 'one, text, two' } = x;\n",
            "const { nested: { skip } } = x;\n",
            "const {\n lang: \u{0632}\u{0628}\u{0627}\u{0646}, flag, ...rest,\n} = x;\n"
        );
        let (mut analysis, view) =
            analyze_pipeline_source_with_code_view(source, Language::Node).unwrap();
        let existing = analysis.declarations.len();
        add_flat_bindings(&view, &mut analysis);
        let names: Vec<_> = analysis.declarations[existing..]
            .iter()
            .map(|d| (d.name.as_str(), d.line))
            .collect();
        assert_eq!(
            names,
            [
                ("\u{0632}\u{0628}\u{0627}\u{0646}", 7),
                ("flag", 7),
                ("rest", 7)
            ]
        );
    }

    #[test]
    fn projection_reports_symbol_and_call_limits_without_silent_success() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let handle = open();
        let mut source = (0..2_051)
            .map(|i| format!("export function f{i}() {{}}\n"))
            .collect::<String>();
        source.push_str(&"f0();\n".repeat(515));
        let digest = digest_of(&source);
        put_analysis(handle, &digest, Language::Node, &source).unwrap();
        bind(handle, "src/limits.ts", &digest, 0).unwrap();
        finalize_indexes(handle).unwrap();
        let (bytes, ids, telemetry) = project_locator_compact(handle, "src/limits.ts").unwrap();
        assert_eq!(telemetry.discovered_symbols, 2_051);
        assert_eq!(telemetry.declaration_facts, 2_048);
        assert_eq!(telemetry.call_facts, 512);
        assert_eq!(telemetry.truncated_calls, 3);
        assert_eq!(telemetry.call_binding_resolutions, 1);
        assert_eq!(ids.len() as u32, compact_batch_fact_count(&bytes).unwrap());
        let (_, repeated, again) = project_locator_compact(handle, "src/limits.ts").unwrap();
        assert_eq!(ids, repeated);
        assert_eq!(again.truncated_calls, 3);
        release(handle);
    }

    #[test]
    fn implicit_directory_peers_never_cross_languages() {
        let languages = HashMap::from([
            ("src/main.go".to_owned(), Language::Go),
            ("src/helper.go".to_owned(), Language::Go),
            ("src/helper.rs".to_owned(), Language::Rust),
            ("other/helper.go".to_owned(), Language::Go),
        ]);
        assert_eq!(
            same_directory_peers("src/main.go", Language::Go, &languages),
            vec!["src/helper.go"]
        );
        assert!(same_directory_peers("src/helper.rs", Language::Rust, &languages).is_empty());
    }

    #[test]
    fn generated_targets_use_target_proof_and_do_not_depend_on_projection_order() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let handle = open();
        let generated =
            "// @generated\nexport function twin() {}\nexport function unused() {}\ntwin();\n";
        let authored = "import { twin } from './a.js';\nexport function run() { twin(); }\n";
        for (i, (locator, source)) in [("src/a.ts", generated), ("src/z.ts", authored)]
            .iter()
            .enumerate()
        {
            let digest = digest_of(source);
            put_analysis(handle, &digest, Language::Node, source).unwrap();
            bind(handle, locator, &digest, i as u32).unwrap();
        }
        finalize_indexes(handle).unwrap();
        let (bytes, ids, tel) = project_locator_compact(handle, "src/a.ts").unwrap();
        assert!(tel.generated);
        assert_eq!(tel.indexed_symbols, 2);
        assert_eq!(tel.declaration_facts, 1);
        assert_eq!(tel.export_facts, 0);
        assert_eq!(tel.call_facts, 0);
        assert_eq!(ids.len(), 1);
        let canonical = crate::compose::compose_fact_canonical(&bytes).unwrap();
        assert!(canonical[0].contains("src/a.ts"));
        assert!(canonical[0].contains(&digest_of(generated)));
        assert!(!canonical[0].contains("src/z.ts"));
        assert_eq!(
            project_locator_compact(handle, "src/z.ts")
                .unwrap()
                .2
                .call_facts,
            1
        );
        assert_eq!(project_locator_compact(handle, "src/a.ts").unwrap().1, ids);
        // Removing the authored reference and re-finalizing revokes old target membership.
        let source = "export function run() {}\n";
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Node, source).unwrap();
        bind(handle, "src/z.ts", &digest, 1).unwrap();
        finalize_indexes(handle).unwrap();
        assert!(project_locator_compact(handle, "src/a.ts")
            .unwrap()
            .0
            .is_empty());
        release(handle);
    }

    #[test]
    fn generated_target_after_authored_projection_limit_remains_bindable() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let handle = open();
        let mut generated = String::from("// @generated\n");
        for index in 0..2_051 {
            generated.push_str(&format!("export function generated_{index}() {{}}\n"));
        }
        let authored = "import { generated_502 } from './generated/api.js';\nexport function run() { generated_502(); }\n";
        for (index, (locator, source)) in [
            ("src/generated/api.ts", generated.as_str()),
            ("src/app.ts", authored),
        ]
        .iter()
        .enumerate()
        {
            let digest = digest_of(source);
            put_analysis(handle, &digest, Language::Node, source).unwrap();
            bind(handle, locator, &digest, index as u32).unwrap();
        }
        finalize_indexes(handle).unwrap();

        let (bytes, ids, telemetry) =
            project_locator_compact(handle, "src/generated/api.ts").unwrap();
        assert_eq!(telemetry.discovered_symbols, 2_051);
        assert_eq!(telemetry.indexed_symbols, 2_048);
        assert_eq!(telemetry.declaration_facts, 1);
        assert_eq!(telemetry.export_facts, 0);
        assert_eq!(ids.len(), 1);
        let canonical = crate::compose::compose_fact_canonical(&bytes).unwrap();
        assert!(canonical[0].contains("generated_502"));

        let (_, _, caller_telemetry) = project_locator_compact(handle, "src/app.ts").unwrap();
        assert_eq!(caller_telemetry.call_facts, 1);
        release(handle);
    }

    fn digest_of(source: &str) -> String {
        let mut hash = Sha256::new();
        hash.update(source.as_bytes());
        hex32(&hash.finish()).to_string()
    }

    fn bind(handle: u32, locator: &str, digest: &str, index: u32) -> Result<(), PipelineError> {
        let input_digest_json = format!(r#"{{"algorithm":"sha256","value":"{digest}"}}"#);
        bind_locator(
            handle,
            locator,
            PipelineLocatorBinding {
                content_digest_hex: digest.to_owned(),
                language: if locator.ends_with(".py") {
                    Language::Python
                } else {
                    Language::Node
                },
                scope_json: r#"{"kind":"project","projectIds":["demo"]}"#.to_owned(),
                provider_id: "workspai.graph.provider.source-declarations".to_owned(),
                provider_version: "0.1.0-candidate".to_owned(),
                input_index: index,
                digest_algorithm: "sha256".to_owned(),
                digest_value: digest.to_owned(),
                input_digest_json,
            },
        )
    }

    #[test]
    fn index_payload_budget_rejects_without_replacing_existing_indexes() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let handle = open();
        let source = "export function alpha() {} alpha();";
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Node, source).unwrap();
        bind(handle, "src/a.ts", &digest, 0).unwrap();
        finalize_indexes(handle).unwrap();
        let before = project_locator_compact(handle, "src/a.ts").unwrap().1;
        let budget = PIPELINE
            .lock()
            .unwrap()
            .get(&handle)
            .unwrap()
            .retained_index_payload_bytes;
        assert!(budget > 0);
        assert_eq!(
            finalize_indexes_with_budgets(
                handle,
                MAX_RETAINED_CALL_INDEX_SLOTS,
                budget - 1,
                &CompilerAliases::default()
            ),
            Err(PipelineError::Limit)
        );
        assert_eq!(
            project_locator_compact(handle, "src/a.ts").unwrap().1,
            before
        );
        assert_eq!(
            finalize_indexes_with_budgets(
                handle,
                MAX_RETAINED_CALL_INDEX_SLOTS,
                budget,
                &CompilerAliases::default()
            ),
            Ok(())
        );
        bind(handle, "src/b.ts", &digest, 1).unwrap();
        assert_eq!(
            PIPELINE
                .lock()
                .unwrap()
                .get(&handle)
                .unwrap()
                .retained_index_payload_bytes,
            0
        );
        release(handle);
    }

    #[test]
    fn import_inventory_session_is_initialized_immutable_and_isolated() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let first = open();
        let second = open();
        let context = crate::ecmascript_import_projection::ImportProjectionContext {
            locator: "main.ts",
            scope_json: "{}",
            provider_id: "esm",
            provider_version: "1",
            digest_algorithm: "sha256",
            digest_value: "abcd",
            input_digest_json: "{}",
            input_index: 0,
            remaining: 1,
            specifiers: &["./dep"],
        };
        assert_eq!(project_import_compact(first, &context), Err(-62));
        put_import_inventory(first, vec!["dep.ts".to_owned()]).unwrap();
        put_import_inventory(second, vec![]).unwrap();
        let found = project_import_compact(first, &context).unwrap();
        let missing = project_import_compact(second, &context).unwrap();
        assert_eq!(u32::from_le_bytes(found[16..20].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(missing[4..8].try_into().unwrap()), 1);
        assert_eq!(
            put_import_inventory(first, vec![]),
            Err(PipelineError::Invalid)
        );
        assert_eq!(
            put_analysis(first, "digest", Language::Node, ""),
            Err(PipelineError::Invalid)
        );
        assert!(release(first));
        assert_eq!(project_import_compact(first, &context), Err(-56));
        release(second);
    }

    #[test]
    fn retained_analysis_payload_is_capacity_accounted_atomic_and_shared() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let first = open();
        let second = open();
        let source = "export function alpha() {} alpha();";
        let digest = digest_of(source);
        put_analysis(first, &digest, Language::Node, source).unwrap();
        let budget = PIPELINE
            .lock()
            .unwrap()
            .get(&first)
            .unwrap()
            .retained_analysis_payload_bytes;
        assert!(budget > source.len());
        assert_eq!(
            put_analysis_with_budget(second, &digest, Language::Node, source, budget, false),
            Err(PipelineError::Limit)
        );
        assert!(PIPELINE
            .lock()
            .unwrap()
            .get(&second)
            .unwrap()
            .analyses
            .is_empty());
        assert_eq!(
            put_analysis_with_budget(first, &digest, Language::Node, source, budget, false),
            Ok(())
        );
        release(first);
        assert_eq!(
            put_analysis_with_budget(second, &digest, Language::Node, source, budget, false),
            Ok(())
        );
        release(second);
    }

    #[test]
    fn duplicate_locator_call_slots_are_bounded_before_index_allocation() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let handle = open();
        let source = "alpha(); alpha();";
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Node, source).unwrap();
        bind(handle, "src/a.ts", &digest, 0).unwrap();
        bind(handle, "src/b.ts", &digest, 1).unwrap();
        assert_eq!(
            finalize_indexes_with_call_budget(handle, 3),
            Err(PipelineError::Limit)
        );
        assert!(PIPELINE
            .lock()
            .unwrap()
            .get(&handle)
            .unwrap()
            .indexed
            .is_empty());
        assert_eq!(finalize_indexes_with_call_budget(handle, 4), Ok(()));
        let second = open();
        put_analysis(second, &digest, Language::Node, source).unwrap();
        bind(second, "src/c.ts", &digest, 0).unwrap();
        assert_eq!(
            finalize_indexes_with_call_budget(second, 4),
            Err(PipelineError::Limit)
        );
        release(handle);
        assert_eq!(finalize_indexes_with_call_budget(second, 2), Ok(()));
        release(second);
    }

    #[test]
    fn binding_payload_budget_is_atomic_aggregate_and_releases_with_session() {
        let _lock = TEST_LOCK.lock().unwrap();
        release_all();
        let first = open();
        let second = open();
        let source = "export function alpha() {}";
        let digest = digest_of(source);
        for handle in [first, second] {
            put_analysis(handle, &digest, Language::Node, source).unwrap();
        }
        bind(first, "src/a.ts", &digest, 0).unwrap();
        finalize_indexes(first).unwrap();
        let before = project_locator_compact(first, "src/a.ts").unwrap().1;
        let binding = PIPELINE.lock().unwrap().get(&first).unwrap().bindings["src/a.ts"].clone();
        let budget = binding_payload_bytes("src/a.ts", &binding);
        assert_eq!(
            bind_locator_with_budget(first, "src/a.ts", binding.clone(), budget),
            Ok(())
        );
        finalize_indexes(first).unwrap();
        assert_eq!(
            bind_locator_with_budget(first, "src/b.ts", binding.clone(), budget),
            Err(PipelineError::Limit)
        );
        assert_eq!(
            project_locator_compact(first, "src/a.ts").unwrap().1,
            before
        );
        assert_eq!(
            bind_locator_with_budget(second, "src/a.ts", binding.clone(), budget),
            Err(PipelineError::Limit)
        );
        release(first);
        assert_eq!(
            bind_locator_with_budget(second, "src/a.ts", binding, budget),
            Ok(())
        );
        release(second);
    }

    #[test]
    fn projection_identity_memo_reuses_exact_keys_and_drops_with_projection() {
        let symbol = CallSymbolRef {
            locator: "src/a.ts".into(),
            detail: "function".into(),
            name: "alpha".into(),
            generated: false,
        };
        let mut memo = ProjectionSymbolIdentities::default();
        let id = memo.resolve(&symbol).unwrap();
        for _ in 0..100 {
            assert_eq!(memo.resolve(&symbol).unwrap(), id);
        }
        assert_eq!(memo.resolutions, 1);
        let other = CallSymbolRef {
            locator: "src/b.ts".into(),
            ..symbol.clone()
        };
        assert_ne!(memo.resolve(&other).unwrap(), id);
        assert_eq!(memo.resolutions, 2);
        let mut next = ProjectionSymbolIdentities::default();
        assert_eq!(next.resolve(&symbol).unwrap(), id);
        assert_eq!(next.resolutions, 1);
    }

    #[test]
    fn identical_content_is_analyzed_and_bound_per_language() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let source = "def alpha():\n    return 1\n";
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Node, source).unwrap();
        assert_eq!(
            bind(handle, "src/same.py", &digest, 0),
            Err(PipelineError::MissingAnalysis)
        );
        put_analysis(handle, &digest, Language::Python, source).unwrap();
        put_analysis(handle, &digest, Language::Python, source).unwrap();
        bind(handle, "src/same.ts", &digest, 0).unwrap();
        bind(handle, "src/same.py", &digest, 1).unwrap();
        finalize_indexes(handle).unwrap();
        let (_, node_ids, node_metrics) = project_locator_compact(handle, "src/same.ts").unwrap();
        let (_, python_ids, _) = project_locator_compact(handle, "src/same.py").unwrap();
        assert!(python_ids.len() > node_ids.len());
        assert_eq!(node_metrics.retained_analyses, 2);
        let guard = PIPELINE.lock().unwrap();
        assert_eq!(guard.get(&handle).unwrap().analysis_invocations, 2);
    }

    #[test]
    fn duplicate_content_analyzes_once_and_projects_both_locators() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let source = "export function alpha() {}\n";
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Node, source).expect("analysis");
        put_analysis(handle, &digest, Language::Node, source).expect("reuse");
        {
            let guard = PIPELINE.lock().unwrap();
            let session = guard.get(&handle).unwrap();
            assert_eq!(session.analyses.len(), 1);
            assert_eq!(session.analysis_invocations, 1);
        }
        bind(handle, "src/a.ts", &digest, 0).expect("bind a");
        bind(handle, "src/b.ts", &digest, 1).expect("bind b");
        finalize_indexes(handle).expect("finalize");
        let (bytes_a, ids_a, tel_a) =
            project_locator_compact(handle, "src/a.ts").expect("project a");
        let (bytes_b, ids_b, tel_b) =
            project_locator_compact(handle, "src/b.ts").expect("project b");
        assert_eq!(
            compact_batch_fact_count(&bytes_a).ok(),
            Some(ids_a.len() as u32)
        );
        assert_eq!(
            compact_batch_fact_count(&bytes_b).ok(),
            Some(ids_b.len() as u32)
        );
        assert_ne!(ids_a[0], ids_b[0]);
        assert!(tel_a.declaration_facts >= 1);
        assert!(tel_a.export_facts >= 1);
        assert_eq!(tel_b.retained_analyses, 1);
        assert!(release(handle));
        assert!(!release(handle));
    }

    #[test]
    fn cpp_quoted_header_call_binds_and_comment_decoy_does_not() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        for (include, expect_helper) in [
            ("#include \"helper.h\"", true),
            ("// #include \"helper.h\"", false),
        ] {
            release_all();
            let handle = open();
            let helper = "int helper() { return 1; }\n";
            let app = format!("{include}\nint main() {{ return helper(); }}\n");
            for (index, locator, source) in [(0, "helper.h", helper), (1, "main.cpp", app.as_str())]
            {
                let digest = digest_of(source);
                put_analysis(handle, &digest, Language::CCpp, source).unwrap();
                bind_locator(
                    handle,
                    locator,
                    PipelineLocatorBinding {
                        content_digest_hex: digest.clone(),
                        language: Language::CCpp,
                        scope_json: r#"{"kind":"project","projectIds":["demo"]}"#.into(),
                        provider_id: "workspai.graph.provider.source-declarations".into(),
                        provider_version: "0.1.0-candidate".into(),
                        input_index: index,
                        digest_algorithm: "sha256".into(),
                        digest_value: digest.clone(),
                        input_digest_json: format!(
                            r#"{{"algorithm":"sha256","value":"{digest}"}}"#
                        ),
                    },
                )
                .unwrap();
            }
            finalize_indexes(handle).unwrap();
            let (bytes, _, _) = project_locator_compact(handle, "main.cpp").unwrap();
            let facts = crate::compose::compose_fact_canonical(&bytes).unwrap();
            assert_eq!(
                facts
                    .iter()
                    .any(|fact| fact.contains("calleeName") && fact.contains("helper")),
                expect_helper
            );
            release(handle);
        }
    }

    #[test]
    fn cross_file_call_binds_imported_target() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let lib = "export function helper() { return 1; }\n";
        let app = "import { helper } from './lib.js';\nhelper();\n";
        let lib_digest = digest_of(lib);
        let app_digest = digest_of(app);
        put_analysis(handle, &lib_digest, Language::Node, lib).unwrap();
        put_analysis(handle, &app_digest, Language::Node, app).unwrap();
        bind(handle, "src/lib.ts", &lib_digest, 0).unwrap();
        bind(handle, "src/app.ts", &app_digest, 1).unwrap();
        finalize_indexes(handle).unwrap();
        let (bytes, ids, tel) = project_locator_compact(handle, "src/app.ts").unwrap();
        assert!(compact_batch_fact_count(&bytes).unwrap() >= 1);
        assert!(ids.iter().any(|id| id.contains("source-call")));
        assert!(tel.call_facts >= 1);
        release(handle);
    }

    #[test]
    fn python_imported_singleton_method_binds_to_declaring_class() {
        use crate::compose::compose_fact_canonical;
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let models = concat!(
            "class ModelInfoManager:\n",
            "    async def get_model_from_cached_json_db(self, name):\n",
            "        return name\n",
            "\n",
            "def legacy_target():\n",
            "    return 1\n",
            "\n",
            "model_info_manager = ModelInfoManager()\n",
        );
        let analytics = concat!(
            "from .models import model_info_manager, legacy_target\n",
            "\n",
            "def track(name):\n",
            "    return model_info_manager.get_model_from_cached_json_db(name)\n",
            "    legacy_target()\n",
            "\n",
            "def unrelated(name):\n",
            "    return another_manager.get_model_from_cached_json_db(name)\n",
        );
        let models_digest = digest_of(models);
        let analytics_digest = digest_of(analytics);
        put_analysis(handle, &models_digest, Language::Python, models).unwrap();
        put_analysis(handle, &analytics_digest, Language::Python, analytics).unwrap();
        bind(handle, "aider/models.py", &models_digest, 0).unwrap();
        bind(handle, "aider/analytics.py", &analytics_digest, 1).unwrap();
        finalize_indexes(handle).unwrap();

        {
            let sessions = PIPELINE.lock().unwrap();
            let session = sessions.get(&handle).unwrap();
            let model_analysis = session
                .analyses
                .get(&analysis_key(&models_digest, Language::Python))
                .unwrap();
            assert_eq!(
                model_analysis
                    .python_instance_types
                    .get("model_info_manager"),
                Some(&"ModelInfoManager".to_owned())
            );
            assert!(model_analysis
                .analysis
                .declarations
                .iter()
                .any(|declaration| declaration.name == "get_model_from_cached_json_db"));
            let analytics_index = session.indexed.get("aider/analytics.py").unwrap();
            assert!(
                analytics_index.import_bindings.iter().any(|binding| {
                    binding.locator == "aider/models.py"
                        && binding.local_name == "model_info_manager"
                        && binding.exported_name == "model_info_manager"
                }),
                "resolved imports: {:#?}",
                analytics_index.import_bindings
            );
            let model_index = session
                .candidate_graph
                .as_ref()
                .unwrap()
                .indexes
                .get("aider/models.py")
                .unwrap();
            assert!(model_index
                .python_methods_by_class
                .contains_key("ModelInfoManager"));
        }

        let (bytes, ids, telemetry) =
            project_locator_compact(handle, "aider/analytics.py").unwrap();
        let canonical = compose_fact_canonical(&bytes).unwrap();
        let target = CallSymbolRef {
            locator: "aider/models.py".to_owned(),
            name: "get_model_from_cached_json_db".to_owned(),
            detail: "function".to_owned(),
            generated: false,
        };
        let expected_target_id = ProjectionSymbolIdentities::default()
            .resolve(&target)
            .unwrap();
        let call = canonical
            .iter()
            .find(|fact| {
                fact.contains(r#""factType":"source.call""#)
                    && fact.contains(r#""calleeName":"get_model_from_cached_json_db""#)
            })
            .expect("native should emit the imported singleton call");
        let call: serde_json::Value = serde_json::from_str(call).unwrap();
        assert_eq!(
            call["object"]["id"], expected_target_id,
            "the source.call object must identify the imported class method"
        );
        assert!(ids.iter().any(|id| id.contains("source-call")));
        assert_eq!(telemetry.call_facts, 2);
        let legacy_call = canonical
            .iter()
            .find(|fact| {
                fact.contains(r#""factType":"source.call""#)
                    && fact.contains(r#""calleeName":"legacy_target""#)
            })
            .expect("existing import call must remain emitted");
        let legacy_call: serde_json::Value = serde_json::from_str(legacy_call).unwrap();
        assert!(legacy_call["factId"]
            .as_str()
            .unwrap()
            .contains(":00000000:"));
        assert!(call["factId"].as_str().unwrap().contains(":00000001:"));
        assert!(telemetry.external_calls > 0);
        release(handle);
    }

    #[test]
    fn python_imported_singleton_method_respects_parameter_scope() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let models = concat!(
            "class ModelInfoManager:\n",
            "    async def get_model_info(self, name):\n",
            "        return name\n",
            "\n",
            "model_info_manager = ModelInfoManager()\n",
        );
        let consumer = concat!(
            "from .models import model_info_manager\n",
            "\n",
            "def lookup(\n",
            "    model_info_manager,\n",
            "    name,\n",
            "):\n",
            "    return model_info_manager.get_model_info(name)\n",
            "\n",
            "def lookup_global(name):\n",
            "    return model_info_manager.get_model_info(name)\n",
        );
        let models_digest = digest_of(models);
        let consumer_digest = digest_of(consumer);
        put_analysis(handle, &models_digest, Language::Python, models).unwrap();
        put_analysis(handle, &consumer_digest, Language::Python, consumer).unwrap();
        bind(handle, "aider/models.py", &models_digest, 0).unwrap();
        bind(handle, "aider/consumer.py", &consumer_digest, 1).unwrap();
        finalize_indexes(handle).unwrap();

        let (_, _, telemetry) = project_locator_compact(handle, "aider/consumer.py").unwrap();
        assert_eq!(telemetry.call_facts, 1);
        assert_eq!(telemetry.external_calls, 1);
        release(handle);
    }

    #[test]
    fn python_instance_metadata_drops_reassigned_module_singletons() {
        let source = concat!(
            "class ModelInfoManager:\n",
            "    def get_model_info(self, name):\n",
            "        return name\n",
            "\n",
            "model_info_manager = ModelInfoManager()\n",
            "model_info_manager, unused = load_model_info_manager()\n",
        );
        let (instance_types, shadowed_names, local_shadows, _) =
            python_binding_metadata(source, &[]);

        assert!(!instance_types.contains_key("model_info_manager"));
        assert!(shadowed_names.contains("model_info_manager"));
        assert!(local_shadows
            .iter()
            .all(|shadow| shadow.name != "model_info_manager"));
    }

    #[test]
    fn analysis_count_and_byte_budgets_fail_closed() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        // Byte budget: one put that exceeds MAX_SOURCE_INPUT_BYTES.
        let oversized = "x".repeat(MAX_SOURCE_INPUT_BYTES + 1);
        let digest = digest_of(&oversized);
        assert_eq!(
            put_analysis(handle, &digest, Language::Node, &oversized),
            Err(PipelineError::Limit)
        );
        // Count budget: fill to the product's 20,000-source ceiling then one
        // more unique digest fails. This guards TS/Rust support-contract drift.
        for index in 0..MAX_PIPELINE_ANALYSES {
            let source = format!("export const n{index} = {index};\n");
            let dig = digest_of(&source);
            put_analysis(handle, &dig, Language::Node, &source).unwrap();
        }
        let extra = "export const overflow = 1;\n";
        assert_eq!(
            put_analysis(handle, &digest_of(extra), Language::Node, extra),
            Err(PipelineError::Limit)
        );
        // Session remains usable for already-retained analyses (no silent partial success).
        let first = format!("export const n0 = 0;\n");
        let first_digest = digest_of(&first);
        bind(handle, "src/n0.ts", &first_digest, 0).unwrap();
        finalize_indexes(handle).unwrap();
        let (_, ids, _) = project_locator_compact(handle, "src/n0.ts").unwrap();
        assert!(!ids.is_empty());
        release(handle);
    }

    #[test]
    fn locator_count_matches_the_product_source_selection_ceiling() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let source = "export const shared = 1;\n";
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Node, source).unwrap();
        for index in 0..MAX_LOCATORS {
            let locator = format!("src/generated-{index}.ts");
            bind(handle, &locator, &digest, index as u32).unwrap();
        }
        assert_eq!(
            bind(
                handle,
                "src/generated-overflow.ts",
                &digest,
                MAX_LOCATORS as u32
            ),
            Err(PipelineError::Limit)
        );
        release(handle);
    }

    #[test]
    fn comment_heavy_repositories_do_not_charge_processed_source_as_retained_memory() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        release_all();
        let handle = open();
        let padding = " ".repeat(1024 * 1024);
        for index in 0..33 {
            let source = format!("/*{padding}*/\nexport const value{index} = {index};\n");
            put_analysis(handle, &digest_of(&source), Language::Node, &source).unwrap();
        }
        {
            let mut sessions = PIPELINE.lock().unwrap();
            let session = sessions.get_mut(&handle).unwrap();
            assert!(session.processed_source_bytes > 32 * 1024 * 1024);
            assert!(session.retained_analysis_payload_bytes < 1024 * 1024);
            assert_eq!(session.analysis_invocations, 33);
            // Exhausting cumulative work still rejects atomically without
            // allocating a hundreds-of-megabytes fixture or dropping records.
            session.processed_source_bytes = MAX_SOURCE_WORK_BYTES;
        }
        let extra = "export const overflow = 1;\n";
        assert_eq!(
            put_analysis(handle, &digest_of(extra), Language::Node, extra),
            Err(PipelineError::Limit)
        );
        assert_eq!(PIPELINE.lock().unwrap()[&handle].analysis_invocations, 33);
        release(handle);
    }

    #[test]
    fn node_same_directory_peers_do_not_bind_calls() {
        use crate::compose::compose_fact_canonical;
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let lib = "export function helper() { return 1; }\n";
        // No import — peer binding would be the only way to resolve helper().
        let app = "helper();\n";
        let lib_d = digest_of(lib);
        let app_d = digest_of(app);
        put_analysis(handle, &lib_d, Language::Node, lib).unwrap();
        put_analysis(handle, &app_d, Language::Node, app).unwrap();
        bind(handle, "src/lib.ts", &lib_d, 0).unwrap();
        bind(handle, "src/app.ts", &app_d, 1).unwrap();
        finalize_indexes(handle).unwrap();
        let (bytes, ids, tel) = project_locator_compact(handle, "src/app.ts").unwrap();
        assert_eq!(
            tel.call_facts, 0,
            "Node must not use same-directory peer call binding"
        );
        assert!(!ids.iter().any(|id| id.contains("source-call")));
        if !bytes.is_empty() {
            let canon = compose_fact_canonical(&bytes).unwrap();
            assert!(!canon.iter().any(|c| c.contains("source.call")));
        }
        release(handle);
    }

    #[test]
    fn python_without_all_exports_public_names() {
        use crate::compose::compose_fact_canonical;
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let source = "async def ag_ui():\n    return 1\n\nasync def health():\n    return 2\n";
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Python, source).unwrap();
        bind(handle, "pkg/app.py", &digest, 0).unwrap();
        finalize_indexes(handle).unwrap();
        let (bytes, _, tel) = project_locator_compact(handle, "pkg/app.py").unwrap();
        assert_eq!(tel.export_facts, 2);
        let canon = compose_fact_canonical(&bytes).expect("canonical");
        assert!(canon.iter().any(|c| c.contains(r#""symbolName":"ag_ui""#)));
        assert!(canon.iter().any(|c| c.contains(r#""symbolName":"health""#)));
        release(handle);
    }

    #[test]
    fn local_this_member_call_binds_like_host() {
        use crate::compose::compose_fact_canonical;
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        // Host binds this.now() to a same-file Value named now (const now = this.now()).
        let source = concat!(
            "export class Watch {\n",
            "  private readonly now: () => number = () => 1;\n",
            "  tick() {\n",
            "    const now = this.now();\n",
            "    return now;\n",
            "  }\n",
            "}\n",
        );
        let digest = digest_of(source);
        put_analysis(handle, &digest, Language::Node, source).unwrap();
        bind(handle, "src/watch.ts", &digest, 0).unwrap();
        finalize_indexes(handle).unwrap();
        let (bytes, ids, tel) = project_locator_compact(handle, "src/watch.ts").unwrap();
        assert!(
            tel.call_facts >= 1,
            "expected this.now call facts, got {tel:?}"
        );
        assert!(ids.iter().any(|id| id.contains("source-call")));
        let canon = compose_fact_canonical(&bytes).expect("canonical");
        assert!(
            canon.iter().any(|c| c.contains(r#""calleeName":"now""#)),
            "missing calleeName=now in {canon:?}"
        );
        release(handle);
    }

    #[test]
    fn projected_extension_values_are_raw_not_json_quoted() {
        use crate::compose::compose_fact_canonical;
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let lib = "export function helper() { return 1; }\n";
        let app = "import { helper } from './lib.js';\nhelper();\n";
        let lib_digest = digest_of(lib);
        let app_digest = digest_of(app);
        put_analysis(handle, &lib_digest, Language::Node, lib).unwrap();
        put_analysis(handle, &app_digest, Language::Node, app).unwrap();
        bind(handle, "src/lib.ts", &lib_digest, 0).unwrap();
        bind(handle, "src/app.ts", &app_digest, 1).unwrap();
        finalize_indexes(handle).unwrap();
        let (lib_bytes, _, _) = project_locator_compact(handle, "src/lib.ts").unwrap();
        let (app_bytes, _, _) = project_locator_compact(handle, "src/app.ts").unwrap();
        let lib_canon = compose_fact_canonical(&lib_bytes).expect("lib canonical");
        let app_canon = compose_fact_canonical(&app_bytes).expect("app canonical");
        assert!(
            lib_canon
                .iter()
                .any(|c| c.contains(r#""symbolName":"helper""#)),
            "declaration/export must store raw symbolName; got {lib_canon:?}"
        );
        assert!(
            !lib_canon
                .iter()
                .any(|c| c.contains(r#""symbolName":"\"helper\"""#)),
            "symbolName must not be pre-quoted"
        );
        assert!(
            app_canon
                .iter()
                .any(|c| c.contains(r#""calleeName":"helper""#)),
            "call must store raw calleeName; got {app_canon:?}"
        );
        assert!(
            !app_canon
                .iter()
                .any(|c| c.contains(r#""calleeName":"\"helper\"""#)),
            "calleeName must not be pre-quoted"
        );
        release(handle);
    }

    #[test]
    fn concurrent_handles_remain_isolated_and_pool_is_bounded() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let first = open();
        let second = open();
        let a = "export function alpha() {}\n";
        let b = "export function beta() {}\n";
        let da = digest_of(a);
        let db = digest_of(b);
        put_analysis(first, &da, Language::Node, a).unwrap();
        put_analysis(second, &db, Language::Node, b).unwrap();
        bind(first, "src/shared.ts", &da, 0).unwrap();
        bind(second, "src/shared.ts", &db, 0).unwrap();
        finalize_indexes(second).unwrap();
        finalize_indexes(first).unwrap();
        let (ba, _, _) = project_locator_compact(first, "src/shared.ts").unwrap();
        let (bb, _, _) = project_locator_compact(second, "src/shared.ts").unwrap();
        let fa = crate::compose::compose_fact_canonical(&ba).unwrap();
        let fb = crate::compose::compose_fact_canonical(&bb).unwrap();
        assert!(fa[0].contains("alpha"));
        assert!(fb[0].contains("beta"));
        assert!(release(second));
        assert!(project_locator_compact(first, "src/shared.ts").is_ok());
        assert_eq!(
            project_locator_compact(second, "src/shared.ts"),
            Err(PipelineError::StaleHandle)
        );
        let mut handles = vec![first];
        for _ in 1..MAX_ACTIVE_PIPELINE_SESSIONS {
            handles.push(open());
        }
        assert!(handles.iter().all(|h| *h != INVALID_HANDLE));
        assert_eq!(open(), INVALID_HANDLE);
        assert!(project_locator_compact(first, "src/shared.ts").is_ok());
        for handle in handles {
            assert!(release(handle));
        }
        let replacement = open();
        assert_ne!(replacement, INVALID_HANDLE);
        assert!(release(replacement));
    }

    #[test]
    fn call_dense_analysis_retains_tail_and_rejects_overflow() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        let source = format!("{}\ntail();", "junk();".repeat(65_537));
        put_analysis(handle, &digest_of(&source), Language::Node, &source).unwrap();
        {
            let sessions = PIPELINE.lock().unwrap_or_else(|e| e.into_inner());
            let session = sessions.get(&handle).unwrap();
            let analysis = session.analyses.values().next().unwrap();
            assert_eq!(analysis.analysis.call_sites.last().unwrap().name, "tail");
        }
        let over = "junk();".repeat(crate::structural_source::MAX_PIPELINE_CALL_SITES + 1);
        assert_eq!(
            put_analysis(handle, &digest_of(&over), Language::Node, &over),
            Err(PipelineError::Limit)
        );
        assert!(release(handle));
    }

    #[test]
    fn stale_handle_and_missing_binding_fail_closed() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        release_all();
        let handle = open();
        assert_eq!(
            put_analysis(
                handle.wrapping_add(9),
                "ab",
                Language::Node,
                "export const x = 1;\n"
            ),
            Err(PipelineError::StaleHandle)
        );
        let digest = digest_of("export const x = 1;\n");
        put_analysis(handle, &digest, Language::Node, "export const x = 1;\n").unwrap();
        assert_eq!(
            project_locator_compact(handle, "missing.ts").err(),
            Some(PipelineError::NotFinalized)
        );
        finalize_indexes(handle).unwrap();
        assert_eq!(
            project_locator_compact(handle, "missing.ts").err(),
            Some(PipelineError::MissingBinding)
        );
        release(handle);
        assert_eq!(
            put_analysis(handle, &digest, Language::Node, "export const x = 1;\n"),
            Err(PipelineError::StaleHandle)
        );
    }
}
