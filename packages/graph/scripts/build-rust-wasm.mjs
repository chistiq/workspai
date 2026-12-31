import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveCargoTargetDirectory } from './cargo-target-root.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(packageRoot, '../..');
const cargoTarget = resolveCargoTargetDirectory(repositoryRoot);
const source = path.join(
  cargoTarget,
  'wasm32-unknown-unknown',
  'release',
  'workspai_graph_engine.wasm'
);
const destination = path.join(packageRoot, 'dist', 'native', 'graph-engine.wasm');
const environment = { ...process.env };
const memoryLimitFlag = '-C link-arg=--max-memory=805306368';
// Debian can provide target libraries without rustup. This explicit development
// override is never embedded in the artifact and is unnecessary in pinned CI.
if (process.env.WORKSPAI_RUST_WASM_SYSROOT) {
  const sysrootFlag = `--sysroot=${process.env.WORKSPAI_RUST_WASM_SYSROOT}`;
  environment.RUSTFLAGS = [process.env.RUSTFLAGS, memoryLimitFlag, sysrootFlag]
    .filter(Boolean)
    .join(' ');
} else {
  environment.RUSTFLAGS = [process.env.RUSTFLAGS, memoryLimitFlag].filter(Boolean).join(' ');
}

const build = spawnSync(
  'cargo',
  [
    'build',
    '--locked',
    '--release',
    '--target',
    'wasm32-unknown-unknown',
    '--package',
    'workspai-graph-engine',
    // The native compose/query bins are host-only. WASM ships the library ABI.
    '--lib',
  ],
  { cwd: repositoryRoot, encoding: 'utf8', env: environment, windowsHide: true }
);
// On some sandboxed Linux hosts Node can report a secondary EPERM in `error`
// after the child has completed and supplied a zero exit status. Trust the
// authoritative process result; a missing status, signal, or nonzero status is
// still a hard failure.
if (build.signal || build.status !== 0 || (build.error && build.error.code !== 'EPERM')) {
  throw new Error(
    `Rust Graph WASM build failed${build.error ? `: ${build.error.message}` : ''}\n${build.stdout ?? ''}\n${build.stderr ?? ''}`.trim()
  );
}

const bytes = readFileSync(source);
const module = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(module);
if (imports.length !== 0) {
  throw new Error(`Rust Graph WASM must be self-contained; found ${imports.length} import(s)`);
}
const exports = new Set(WebAssembly.Module.exports(module).map((entry) => entry.name));
for (const required of [
  'memory',
  'graph_engine_abi_version',
  'graph_engine_memory_limit_bytes',
  'graph_engine_max_nodes',
  'graph_engine_max_edges',
  'graph_engine_alloc_u32',
  'graph_engine_dealloc_u32',
  'graph_engine_alloc_u8',
  'graph_engine_dealloc_u8',
  'graph_engine_reachable',
  'graph_engine_extract_declarations',
  'graph_engine_compose_facts',
  'graph_engine_repository_routes_batch',
  'graph_engine_repository_routes_batch_session_handle',
  'graph_engine_repository_routes_batch_session_byte_length',
  'graph_engine_repository_routes_batch_session_copy',
  'graph_engine_repository_routes_batch_session_release',
  'graph_engine_analyze_structural_source',
  'graph_engine_resolve_identity_batch',
  'graph_engine_measure_structural_wire',
  'graph_engine_analyze_structural_source_batch',
  'graph_engine_resolve_module_locators_batch',
  'graph_engine_structural_wire_session_handle',
  'graph_engine_structural_wire_session_byte_length',
  'graph_engine_structural_wire_session_copy',
  'graph_engine_structural_wire_session_release',
  'graph_engine_structural_batch_session_handle',
  'graph_engine_structural_batch_session_byte_length',
  'graph_engine_structural_batch_session_copy',
  'graph_engine_structural_batch_session_release',
  'graph_engine_structural_last_batch_analysis_invocation_count',
  'graph_engine_structural_last_batch_scan_ns',
  'graph_engine_structural_last_batch_wire_encode_ns',
  'graph_engine_structural_analysis_invocation_count',
  'graph_engine_structural_analysis_invocation_reset',
  'graph_engine_structural_last_bytes_visited',
  'graph_engine_structural_last_scanner_passes',
  'graph_engine_structural_last_masked_output_bytes',
  'graph_engine_structural_last_source_prepass_count',
  'graph_engine_structural_last_retained_char_buffer_bytes',
  'graph_engine_structural_last_retained_offset_buffer_bytes',
  'graph_engine_structural_last_retained_masked_view_bytes',
  'graph_engine_structural_last_lexical_bytes_decoded',
  'graph_engine_structural_last_masked_bytes_revisited',
  'graph_engine_structural_last_backward_scan_bytes',
  'graph_engine_structural_last_consumer_bytes_decoded',
]) {
  if (!exports.has(required)) throw new Error(`Rust Graph WASM omits required export ${required}`);
}

const instance = new WebAssembly.Instance(module, {});
const api = instance.exports;
const limits = {
  abiVersion: api.graph_engine_abi_version(),
  maxNodes: api.graph_engine_max_nodes(),
  maxEdges: api.graph_engine_max_edges(),
  maxMemoryBytes: api.graph_engine_memory_limit_bytes(),
};
if (
  limits.abiVersion !== 1 ||
  limits.maxNodes !== 1_000_000 ||
  limits.maxEdges !== 5_000_000 ||
  limits.maxMemoryBytes !== 805_306_368
) {
  throw new Error(`Rust Graph WASM resource contract drifted: ${JSON.stringify(limits)}`);
}

mkdirSync(path.dirname(destination), { recursive: true });
copyFileSync(source, destination);
const digest = createHash('sha256').update(bytes).digest('hex');
writeFileSync(`${destination}.sha256`, `${digest}\n`);
process.stdout.write(`Graph Rust WASM built: ${statSync(destination).size} bytes\n`);
