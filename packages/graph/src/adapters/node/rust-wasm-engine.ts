import { sourcePipelineOutputCapacity } from './source-pipeline-allocation.js';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';

import type { GraphStructuralLanguage } from '../../contracts/index.js';
import type {
  GraphNativeCallBindBatchRequest,
  GraphNativeCallBindBatchResult,
  GraphNativeDeclaration,
  GraphNativeDeclarationRequest,
  GraphNativeDeclarationResult,
  GraphNativeFactCanonicalResult,
  GraphNativeModuleResolveBatchRequest,
  GraphNativeModuleResolveBatchResult,
  GraphNativePort,
  GraphNativeCompactAdmitResult,
  GraphNativeSourceFileCompactResult,
  GraphNativeStructuralSourceBatchRequest,
  GraphNativeStructuralSourceBatchResult,
  GraphNativeStructuralSourceRequest,
  GraphNativeStructuralSourceResult,
  GraphNativeTraversalRequest,
  GraphNativeTraversalResult,
} from '../../ports/index.js';
import { encodeStructuralBatchRequest } from '../../providers/rust-structural-source-batch-wire.js';
import {
  decodeModuleResolveBatchResponse,
  encodeModuleResolveBatchRequest,
} from '../../providers/rust-module-resolution-wire.js';
import {
  decodeCallBindBatchResponse,
  encodeCallBindBatchRequest,
} from '../../providers/rust-call-bind-wire.js';

const ABI_VERSION = 1;
const MAX_NODES = 1_000_000;
const MAX_EDGES = 5_000_000;
const MAX_MEMORY_BYTES = 768 * 1024 * 1024;
const MAX_WORKSPACE_SNAPSHOT_BYTES = 512 * 1024 * 1024;
const MAX_PROJECT_GRAPH_RESPONSE_BYTES = MAX_WORKSPACE_SNAPSHOT_BYTES;
import {
  MAX_STRUCTURAL_SOURCE_BYTES,
  estimateStructuralBatchResponseCapacity,
  estimateStructuralBatchWasmPhaseMs,
  planStructuralWireAllocation,
} from './structural-source-allocation.js';
import {
  decodeCallBindBatchWasmError,
  decodeComposeFactWasmError,
  decodeModuleResolveBatchWasmError,
  decodeStructuralBatchWasmError,
  decodeStructuralSourceWasmError,
} from './native-wasm-error-codes.js';

const MAX_DECLARATION_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_DECLARATIONS = 16_384;
const STRUCTURAL_OUTPUT_TOO_SMALL = -15;
const LANGUAGE_UNSPECIFIED = 255;
const UINT32_MAX = 0xffff_ffff;
const NATIVE_DECLARATION_LANGUAGES: readonly GraphStructuralLanguage[] = Object.freeze([
  'node',
  'python',
  'go',
  'java',
  'dotnet',
  'rust',
  'c-cpp',
  'objective-c-matlab',
  'php',
  'ruby',
  'swift',
  'elixir',
  'kotlin',
]);
const DECLARATION_DETAILS = Object.freeze(['function', 'type', 'value', 'method'] as const);

export type GraphNativeAdapterLoadErrorCode =
  | 'GRAPH_NATIVE_ARTIFACT_UNAVAILABLE'
  | 'GRAPH_NATIVE_ARTIFACT_INVALID'
  | 'GRAPH_NATIVE_ARTIFACT_DIGEST_MISSING'
  | 'GRAPH_NATIVE_ARTIFACT_DIGEST_MISMATCH'
  | 'GRAPH_NATIVE_DYNAMIC_IMPORT_PROHIBITED'
  | 'GRAPH_NATIVE_ABI_EXPORT_MISSING'
  | 'GRAPH_NATIVE_ABI_VERSION_MISMATCH'
  | 'GRAPH_NATIVE_RESOURCE_LIMIT_MISMATCH';

export class GraphNativeAdapterLoadError extends Error {
  readonly code: GraphNativeAdapterLoadErrorCode;

  constructor(code: GraphNativeAdapterLoadErrorCode, cause?: unknown) {
    super(code, { cause });
    this.name = 'GraphNativeAdapterLoadError';
    this.code = code;
  }
}

interface WasmMemory {
  readonly buffer: ArrayBuffer;
}

interface WasmApi {
  compile(bytes: Uint8Array): Promise<unknown>;
  instantiate(module: unknown, imports: Record<string, never>): Promise<{ exports: unknown }>;
  Instance: new (module: unknown, imports: Record<string, never>) => { exports: unknown };
  Module: {
    new (bytes: Uint8Array): unknown;
    imports(module: unknown): readonly unknown[];
  };
}

interface GraphEngineExports {
  readonly graph_engine_resolve_identity_batch?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly memory: WasmMemory;
  readonly graph_engine_abi_version: () => number;
  readonly graph_engine_memory_limit_bytes: () => number;
  readonly graph_engine_max_nodes: () => number;
  readonly graph_engine_max_edges: () => number;
  readonly graph_engine_alloc_u32: (length: number) => number;
  readonly graph_engine_dealloc_u32: (pointer: number, capacity: number) => void;
  readonly graph_engine_alloc_u8: (length: number) => number;
  readonly graph_engine_dealloc_u8: (pointer: number, capacity: number) => void;
  readonly graph_engine_reachable: (
    nodeCount: number,
    edgeWordsPointer: number,
    edgeCount: number,
    start: number,
    maxDepth: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_extract_declarations: (
    sourcePointer: number,
    sourceLen: number,
    language: number,
    recordsPointer: number,
    recordsCapacity: number,
    namesPointer: number,
    namesCapacity: number
  ) => number;
  readonly graph_engine_compose_facts: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_hash_workspace_snapshot?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_encode_source_file_compact?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_admit_compact_batch?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_source_file_session_handle?: () => number;
  readonly graph_engine_source_file_session_byte_length?: (handle: number) => number;
  readonly graph_engine_source_file_session_copy?: (
    handle: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_source_file_session_release?: (handle: number) => number;
  readonly graph_engine_source_pipeline_open?: () => number;
  readonly graph_engine_source_pipeline_release?: (handle: number) => number;
  readonly graph_engine_source_pipeline_release_all?: () => void;
  readonly graph_engine_source_pipeline_command?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_source_pipeline_session_handle?: () => number;
  readonly graph_engine_source_pipeline_session_byte_length?: (handle: number) => number;
  readonly graph_engine_source_pipeline_session_copy?: (
    handle: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_source_pipeline_session_release?: (handle: number) => number;
  readonly graph_engine_repository_routes_batch?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_repository_routes_batch_session_handle?: () => number;
  readonly graph_engine_repository_routes_batch_session_byte_length?: (handle: number) => number;
  readonly graph_engine_repository_routes_batch_session_copy?: (
    handle: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_repository_routes_batch_session_release?: (handle: number) => number;
  readonly graph_engine_analyze_structural_source: (
    sourcePointer: number,
    sourceLen: number,
    language: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_measure_structural_wire?: (
    sourcePointer: number,
    sourceLen: number,
    language: number
  ) => number;
  readonly graph_engine_analyze_structural_source_batch?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_resolve_module_locators_batch?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_resolve_call_targets_batch?: (
    inputPointer: number,
    inputLen: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_structural_last_bytes_visited: () => number;
  readonly graph_engine_structural_last_scanner_passes?: () => number;
  readonly graph_engine_structural_last_masked_output_bytes?: () => number;
  readonly graph_engine_structural_last_source_prepass_count?: () => number;
  readonly graph_engine_structural_last_retained_char_buffer_bytes?: () => number;
  readonly graph_engine_structural_last_retained_offset_buffer_bytes?: () => number;
  readonly graph_engine_structural_last_retained_masked_view_bytes?: () => number;
  readonly graph_engine_structural_last_lexical_bytes_decoded?: () => number;
  readonly graph_engine_structural_last_masked_bytes_revisited?: () => number;
  readonly graph_engine_structural_last_backward_scan_bytes?: () => number;
  readonly graph_engine_structural_last_consumer_bytes_decoded?: () => number;
  readonly graph_engine_structural_wire_session_handle?: () => number;
  readonly graph_engine_structural_wire_session_byte_length?: (handle: number) => number;
  readonly graph_engine_structural_wire_session_copy?: (
    handle: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_structural_wire_session_release?: (handle: number) => number;
  readonly graph_engine_structural_batch_session_handle?: () => number;
  readonly graph_engine_structural_batch_session_byte_length?: (handle: number) => number;
  readonly graph_engine_structural_batch_session_copy?: (
    handle: number,
    outputPointer: number,
    outputCapacity: number
  ) => number;
  readonly graph_engine_structural_batch_session_release?: (handle: number) => number;
  readonly graph_engine_structural_last_batch_analysis_invocation_count?: () => number;
  readonly graph_engine_structural_last_batch_scan_ns?: () => number;
  readonly graph_engine_structural_last_batch_wire_encode_ns?: () => number;
  readonly graph_engine_structural_analysis_invocation_count?: () => number;
  readonly graph_engine_structural_analysis_invocation_reset?: () => void;
}

const ERROR_CODES: Readonly<Record<number, string>> = Object.freeze({
  [-1]: 'GRAPH_NATIVE_NODE_COUNT_INVALID',
  [-2]: 'GRAPH_NATIVE_START_INVALID',
  [-3]: 'GRAPH_NATIVE_EDGE_LIMIT_EXCEEDED',
  [-4]: 'GRAPH_NATIVE_EDGE_INVALID',
  [-5]: 'GRAPH_NATIVE_OUTPUT_LIMIT_EXCEEDED',
  [-11]: 'GRAPH_NATIVE_LANGUAGE_INVALID',
  [-12]: 'GRAPH_NATIVE_SOURCE_LIMIT_EXCEEDED',
  [-13]: 'GRAPH_NATIVE_DECLARATION_LIMIT_EXCEEDED',
  [-14]: 'GRAPH_NATIVE_SOURCE_INVALID',
  [-15]: 'GRAPH_NATIVE_OUTPUT_LIMIT_EXCEEDED',
  [-16]: 'GRAPH_NATIVE_OUTPUT_LIMIT_EXCEEDED',
  [-17]: 'GRAPH_NATIVE_STRUCTURAL_CALL_LIMIT_EXCEEDED',
  [-18]: 'GRAPH_NATIVE_STRUCTURAL_EXPORT_LIMIT_EXCEEDED',
  [-19]: 'GRAPH_NATIVE_STRUCTURAL_NESTING_LIMIT',
  [-21]: 'GRAPH_NATIVE_FACT_INPUT_TRUNCATED',
  [-24]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_INPUT_TOO_SMALL',
  [-25]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_MAGIC_INVALID',
  [-37]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_VERSION_INVALID',
  [-27]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_ITEM_COUNT_INVALID',
  [-28]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_TOTAL_SOURCE_INVALID',
  [-29]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_TRAILING_BYTES',
  [-30]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_TABLE_TRUNCATED',
  [-31]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_OFFSET_OVERFLOW',
  [-32]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_LENGTH_OVERFLOW',
  [-33]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_RANGE_OUT_OF_BOUNDS',
  [-34]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_RANGE_OVERLAP',
  [-35]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_TOTAL_OUTPUT_TOO_LARGE',
  [-36]: 'GRAPH_NATIVE_STRUCTURAL_BATCH_OUTPUT_TOO_SMALL',
  [-22]: 'GRAPH_NATIVE_FACT_LIMIT_EXCEEDED',
  [-23]: 'GRAPH_NATIVE_FACT_INPUT_INVALID',
  [-45]: 'GRAPH_NATIVE_SOURCE_FILE_OUTPUT_TOO_SMALL',
  [-55]: 'GRAPH_NATIVE_SOURCE_PIPELINE_OUTPUT_TOO_SMALL',
  [-56]: 'GRAPH_NATIVE_SOURCE_PIPELINE_STALE_HANDLE',
  [-57]: 'GRAPH_NATIVE_SOURCE_PIPELINE_LIMIT',
  [-58]: 'GRAPH_NATIVE_SOURCE_PIPELINE_INVALID',
  [-59]: 'GRAPH_NATIVE_SOURCE_PIPELINE_MISSING_ANALYSIS',
  [-60]: 'GRAPH_NATIVE_SOURCE_PIPELINE_MISSING_BINDING',
  [-61]: 'GRAPH_NATIVE_SOURCE_PIPELINE_IDENTITY',
  [-62]: 'GRAPH_NATIVE_SOURCE_PIPELINE_NOT_FINALIZED',
  [-90]: 'GRAPH_NATIVE_COMPACT_ADMIT_FAMILY',
  [-91]: 'GRAPH_NATIVE_COMPACT_ADMIT_RELATION',
  [-92]: 'GRAPH_NATIVE_COMPACT_ADMIT_ENTITY',
  [-93]: 'GRAPH_NATIVE_COMPACT_ADMIT_FACT_ID',
  [-94]: 'GRAPH_NATIVE_COMPACT_ADMIT_PROVIDER',
  [-95]: 'GRAPH_NATIVE_COMPACT_ADMIT_CLAIM',
  [-96]: 'GRAPH_NATIVE_COMPACT_ADMIT_OWNERSHIP',
  [-97]: 'GRAPH_NATIVE_COMPACT_ADMIT_SCOPE',
  [-98]: 'GRAPH_NATIVE_COMPACT_ADMIT_DUPLICATE',
  [-99]: 'GRAPH_NATIVE_COMPACT_ADMIT_COUNT',
  [-100]: 'GRAPH_NATIVE_COMPACT_ADMIT_CONTEXT',
  [-101]: 'GRAPH_NATIVE_COMPACT_ADMIT_OUTPUT_TOO_SMALL',
  [-120]: 'GRAPH_NATIVE_WORKSPACE_BUNDLE_INPUT',
  [-121]: 'GRAPH_NATIVE_WORKSPACE_BUNDLE_MERGE',
  [-122]: 'GRAPH_NATIVE_WORKSPACE_BUNDLE_GENERATION',
  [-123]: 'GRAPH_NATIVE_WORKSPACE_BUNDLE_QUALITY',
  [-124]: 'GRAPH_NATIVE_WORKSPACE_BUNDLE_OUTPUT_LIMIT',
  [-102]: 'GRAPH_NATIVE_COMPACT_ADMIT_SEMANTIC',
});

function result(
  status: GraphNativeTraversalResult['status'],
  request: GraphNativeTraversalRequest,
  startedAt: number,
  nodes: readonly number[] = [],
  code?: string,
  message?: string
): GraphNativeTraversalResult {
  return {
    status,
    nodes: Object.freeze([...nodes]),
    diagnostics:
      code && message
        ? Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/traversal' as const,
              message,
            }),
          ])
        : Object.freeze([]),
    metrics: Object.freeze({
      durationMs: performance.now() - startedAt,
      inputEdges: request.edges.length,
      outputNodes: nodes.length,
    }),
  };
}

function languageCode(language: GraphStructuralLanguage | null): number | undefined {
  if (language === null) return LANGUAGE_UNSPECIFIED;
  const index = NATIVE_DECLARATION_LANGUAGES.indexOf(language);
  return index >= 0 ? index : undefined;
}

function declarationResult(
  status: GraphNativeDeclarationResult['status'],
  startedAt: number,
  inputBytes: number,
  declarations: readonly GraphNativeDeclaration[] = [],
  code?: string,
  message?: string
): GraphNativeDeclarationResult {
  return {
    status,
    declarations: Object.freeze([...declarations]),
    diagnostics:
      code && message
        ? Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/declarations' as const,
              message,
            }),
          ])
        : Object.freeze([]),
    metrics: Object.freeze({
      durationMs: performance.now() - startedAt,
      inputBytes,
      outputDeclarations: declarations.length,
    }),
  };
}

function validateDeclarationRequest(request: GraphNativeDeclarationRequest): string | undefined {
  if (typeof request.source !== 'string') return 'source must be a string.';
  if (languageCode(request.language) === undefined) {
    return 'language must be an official-offline matrix language or null.';
  }
  return undefined;
}

function isUint32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= UINT32_MAX;
}

function validateStructuralSourceRequest(
  request: GraphNativeStructuralSourceRequest
): string | undefined {
  if (typeof request.source !== 'string') return 'source must be a string.';
  if (languageCode(request.language) === undefined) {
    return 'language must be an official-offline matrix language or null.';
  }
  return undefined;
}

function structuralSourceResult(
  status: GraphNativeStructuralSourceResult['status'],
  code?: string,
  message?: string,
  wire?: Uint8Array,
  metrics?: GraphNativeStructuralSourceResult['metrics']
): GraphNativeStructuralSourceResult {
  return Object.freeze({
    status,
    wire,
    rejectionCode: code,
    metrics,
    diagnostics:
      code && message
        ? Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/structural-source' as const,
              message,
            }),
          ])
        : Object.freeze([]),
  });
}

function validateRequest(request: GraphNativeTraversalRequest): string | undefined {
  if (!isUint32(request.nodeCount) || request.nodeCount === 0 || request.nodeCount > MAX_NODES) {
    return 'nodeCount must be a positive uint32 within the engine limit.';
  }
  if (!isUint32(request.start) || request.start >= request.nodeCount) {
    return 'start must identify a node in the bounded graph.';
  }
  if (!isUint32(request.maxDepth)) return 'maxDepth must be a uint32.';
  if (request.edges.length > MAX_EDGES) return 'edges exceed the engine limit.';
  for (const edge of request.edges) {
    if (
      edge.length !== 2 ||
      !isUint32(edge[0]) ||
      !isUint32(edge[1]) ||
      edge[0] >= request.nodeCount ||
      edge[1] >= request.nodeCount
    ) {
      return 'Every edge must contain two in-range uint32 node identifiers.';
    }
  }
  return undefined;
}

function assertExports(exports: unknown): asserts exports is GraphEngineExports {
  const candidate = exports as Partial<GraphEngineExports>;
  if (
    !candidate.memory ||
    !(candidate.memory.buffer instanceof ArrayBuffer) ||
    typeof candidate.graph_engine_abi_version !== 'function' ||
    typeof candidate.graph_engine_memory_limit_bytes !== 'function' ||
    typeof candidate.graph_engine_max_nodes !== 'function' ||
    typeof candidate.graph_engine_max_edges !== 'function' ||
    typeof candidate.graph_engine_alloc_u32 !== 'function' ||
    typeof candidate.graph_engine_dealloc_u32 !== 'function' ||
    typeof candidate.graph_engine_alloc_u8 !== 'function' ||
    typeof candidate.graph_engine_dealloc_u8 !== 'function' ||
    typeof candidate.graph_engine_reachable !== 'function' ||
    typeof candidate.graph_engine_extract_declarations !== 'function' ||
    typeof candidate.graph_engine_compose_facts !== 'function' ||
    typeof candidate.graph_engine_analyze_structural_source !== 'function' ||
    typeof candidate.graph_engine_structural_last_bytes_visited !== 'function'
  ) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ABI_EXPORT_MISSING');
  }
  if (candidate.graph_engine_abi_version() !== ABI_VERSION) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ABI_VERSION_MISMATCH');
  }
  if (
    candidate.graph_engine_memory_limit_bytes() !== MAX_MEMORY_BYTES ||
    candidate.graph_engine_max_nodes() !== MAX_NODES ||
    candidate.graph_engine_max_edges() !== MAX_EDGES
  ) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_RESOURCE_LIMIT_MISMATCH');
  }
}

function packagedEngineUrl(): URL {
  // A public CLI embeds this module without installing @workspai/graph.
  // Prefer artifacts shipped beside the actual executing bundle.
  for (const relative of ['./native/graph-engine.wasm', '../native/graph-engine.wasm']) {
    const candidate = new URL(relative, import.meta.url);
    if (existsSync(candidate)) return candidate;
  }
  try {
    const adapterEntry = import.meta.resolve('@workspai/graph/adapters/node');
    return new URL('../../native/graph-engine.wasm', adapterEntry);
  } catch {
    return new URL('../../../dist/native/graph-engine.wasm', import.meta.url);
  }
}

function declaredDigestUrl(engineUrl: URL): URL {
  return new URL(`${engineUrl.href}.sha256`);
}

/**
 * Reclaims traversal buffers without deallocating pointers that belong to a
 * trapped instance. Reinitialize first on trap; never free stale pointers
 * against a replacement engine.
 */
export function reclaimBundledEngineBuffers(input: {
  readonly trapped: boolean;
  readonly dealloc: () => void;
  readonly reinitialize: () => void;
}): void {
  if (input.trapped) {
    input.reinitialize();
    return;
  }
  try {
    input.dealloc();
  } catch {
    input.reinitialize();
  }
}

function releaseBundledStructuralSessions(engine: GraphEngineExports): void {
  const wireHandle = Number(engine.graph_engine_structural_wire_session_handle?.() ?? 0);
  if (wireHandle > 0) {
    engine.graph_engine_structural_wire_session_release?.(wireHandle);
  }
  const batchHandle = Number(engine.graph_engine_structural_batch_session_handle?.() ?? 0);
  if (batchHandle > 0) {
    engine.graph_engine_structural_batch_session_release?.(batchHandle);
  }
  engine.graph_engine_source_pipeline_release_all?.();
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function readDeclaredArtifactDigest(engineUrl: URL): Promise<string> {
  let declared: string;
  try {
    declared = (await readFile(declaredDigestUrl(engineUrl), 'utf8')).trim();
  } catch (error) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_DIGEST_MISSING', error);
  }
  if (!/^[a-f0-9]{64}$/u.test(declared)) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_DIGEST_MISSING');
  }
  return declared;
}

/** Loads the product-bundled engine. It performs no download and never invokes Cargo. */
export async function createNodeRustWasmGraphNativePort(
  engineUrl: URL = packagedEngineUrl()
): Promise<GraphNativePort> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(engineUrl);
  } catch (error) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_UNAVAILABLE', error);
  }
  const artifactDigest = {
    algorithm: 'sha256' as const,
    value: createHash('sha256').update(bytes).digest('hex'),
  };
  const declaredDigest = await readDeclaredArtifactDigest(engineUrl);
  if (declaredDigest !== artifactDigest.value) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_DIGEST_MISMATCH');
  }
  const wasm = (globalThis as unknown as { readonly WebAssembly: WasmApi }).WebAssembly;
  let module: unknown;
  try {
    module = await wasm.compile(bytes);
  } catch (error) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_INVALID', error);
  }
  return createBundledNativePort(module, artifactDigest);
}

/** Synchronous entry for existing synchronous CLI contracts; same ABI and integrity checks. */
export function createNodeRustWasmGraphNativePortSync(
  engineUrl: URL = packagedEngineUrl()
): GraphNativePort {
  let bytes: Uint8Array;
  let declared: string;
  try {
    bytes = readFileSync(engineUrl);
    declared = readFileSync(declaredDigestUrl(engineUrl), 'utf8').trim();
  } catch (error) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_UNAVAILABLE', error);
  }
  const artifactDigest = {
    algorithm: 'sha256' as const,
    value: createHash('sha256').update(bytes).digest('hex'),
  };
  if (!/^[a-f0-9]{64}$/u.test(declared) || declared !== artifactDigest.value)
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_DIGEST_MISMATCH');
  const wasm = (globalThis as unknown as { readonly WebAssembly: WasmApi }).WebAssembly;
  let module: unknown;
  try {
    module = new wasm.Module(bytes);
  } catch (error) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_ARTIFACT_INVALID', error);
  }
  return createBundledNativePort(module, artifactDigest);
}

function createBundledNativePort(
  module: unknown,
  artifactDigest: { readonly algorithm: 'sha256'; readonly value: string }
): GraphNativePort {
  const wasm = (globalThis as unknown as { readonly WebAssembly: WasmApi }).WebAssembly;
  if (wasm.Module.imports(module).length !== 0) {
    throw new GraphNativeAdapterLoadError('GRAPH_NATIVE_DYNAMIC_IMPORT_PROHIBITED');
  }
  const instantiate = (): GraphEngineExports => {
    const instance = new wasm.Instance(module, {});
    assertExports(instance.exports);
    return instance.exports;
  };
  let engine = instantiate();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  const reinitialize = (): void => {
    engine = instantiate();
  };

  return Object.freeze({
    descriptor: Object.freeze({
      engine: 'rust-wasm' as const,
      abiVersion: ABI_VERSION,
      artifact: 'product-bundled' as const,
      semanticAuthority: 'typescript' as const,
      dynamicDownload: 'prohibited' as const,
      userToolchain: 'not-required' as const,
      maxNodes: MAX_NODES,
      maxEdges: MAX_EDGES,
      maxMemoryBytes: MAX_MEMORY_BYTES,
    }),
    artifactDigest: Object.freeze(artifactDigest),
    hashWorkspaceSnapshot(bytes: Uint8Array): string | undefined {
      const fn = engine.graph_engine_hash_workspace_snapshot;
      if (!fn || !(bytes instanceof Uint8Array) || bytes.byteLength === 0) return undefined;
      if (bytes.byteLength > MAX_WORKSPACE_SNAPSHOT_BYTES) return undefined;
      let inputPointer = 0;
      let outputPointer = 0;
      let trapped = false;
      let inWasmCall = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(bytes.byteLength);
        outputPointer = engine.graph_engine_alloc_u8(64);
        if (inputPointer === 0 || outputPointer === 0)
          throw new Error('GRAPH_NATIVE_ALLOCATION_FAILED');
        new Uint8Array(engine.memory.buffer, inputPointer, bytes.byteLength).set(bytes);
        inWasmCall = true;
        const written = fn(inputPointer, bytes.byteLength, outputPointer, 64);
        inWasmCall = false;
        if (written < 0) throw new Error(`GRAPH_NATIVE_SNAPSHOT_HASH_REJECTED:${written}`);
        if (written !== 64) throw new Error('GRAPH_NATIVE_SNAPSHOT_HASH_INVALID');
        const digest = decoder.decode(new Uint8Array(engine.memory.buffer, outputPointer, written));
        if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error('GRAPH_NATIVE_SNAPSHOT_HASH_INVALID');
        return digest;
      } catch (error) {
        trapped = inWasmCall;
        throw error;
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0) engine.graph_engine_dealloc_u8(inputPointer, bytes.byteLength);
            if (outputPointer !== 0) engine.graph_engine_dealloc_u8(outputPointer, 64);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            reinitialize();
          },
        });
      }
    },
    traverseReachable(request: GraphNativeTraversalRequest): GraphNativeTraversalResult {
      const startedAt = performance.now();
      const invalid = validateRequest(request);
      if (invalid) {
        return result('rejected', request, startedAt, [], 'GRAPH_NATIVE_INPUT_REJECTED', invalid);
      }

      const edgeWordCount = request.edges.length * 2;
      const outputCapacity = request.nodeCount;
      let edgePointer = 0;
      let outputPointer = 0;
      let trapped = false;
      try {
        edgePointer = engine.graph_engine_alloc_u32(edgeWordCount);
        outputPointer = engine.graph_engine_alloc_u32(outputCapacity);
        if ((edgeWordCount > 0 && edgePointer === 0) || outputPointer === 0) {
          return result(
            'failed',
            request,
            startedAt,
            [],
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'The bundled engine could not allocate bounded traversal memory.'
          );
        }
        if (edgeWordCount > 0) {
          const edgeMemory = new Uint32Array(engine.memory.buffer, edgePointer, edgeWordCount);
          let offset = 0;
          for (const [from, to] of request.edges) {
            edgeMemory[offset++] = from;
            edgeMemory[offset++] = to;
          }
        }
        const length = engine.graph_engine_reachable(
          request.nodeCount,
          edgePointer,
          request.edges.length,
          request.start,
          request.maxDepth,
          outputPointer,
          outputCapacity
        );
        if (length < 0) {
          const code = decodeComposeFactWasmError(length) ?? 'GRAPH_NATIVE_ENGINE_REJECTED';
          return result(
            'rejected',
            request,
            startedAt,
            [],
            code,
            `Bundled engine rejected input (${length}).`
          );
        }
        if (length > outputCapacity) {
          return result(
            'failed',
            request,
            startedAt,
            [],
            'GRAPH_NATIVE_OUTPUT_INVALID',
            'Bundled engine returned an output beyond its declared capacity.'
          );
        }
        const nodes = Array.from(new Uint32Array(engine.memory.buffer, outputPointer, length));
        return result('complete', request, startedAt, nodes);
      } catch (error) {
        trapped = true;
        return result(
          'failed',
          request,
          startedAt,
          [],
          'GRAPH_NATIVE_ENGINE_TRAPPED',
          error instanceof Error ? error.message : 'Bundled engine execution failed.'
        );
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (edgePointer !== 0) engine.graph_engine_dealloc_u32(edgePointer, edgeWordCount);
            if (outputPointer !== 0) engine.graph_engine_dealloc_u32(outputPointer, outputCapacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // Isolation already failed closed; the next call re-throws on use.
            }
          },
        });
      }
    },
    extractDeclarations(request: GraphNativeDeclarationRequest): GraphNativeDeclarationResult {
      const startedAt = performance.now();
      const invalid = validateDeclarationRequest(request);
      const sourceByteLength =
        typeof request.source === 'string' ? Buffer.byteLength(request.source, 'utf8') : 0;
      if (invalid) {
        return declarationResult(
          'rejected',
          startedAt,
          sourceByteLength,
          [],
          'GRAPH_NATIVE_INPUT_REJECTED',
          invalid
        );
      }
      if (sourceByteLength > MAX_DECLARATION_SOURCE_BYTES) {
        return declarationResult(
          'rejected',
          startedAt,
          sourceByteLength,
          [],
          'GRAPH_NATIVE_SOURCE_LIMIT_EXCEEDED',
          'Source exceeds the bundled declaration scan limit.'
        );
      }

      const language = languageCode(request.language);
      if (language === undefined) {
        return declarationResult(
          'rejected',
          startedAt,
          sourceByteLength,
          [],
          'GRAPH_NATIVE_LANGUAGE_INVALID',
          'language must be an official-offline matrix language or null.'
        );
      }

      // Each declaration consumes at least one source byte. Small files should
      // not reserve the full 256 KiB record ceiling on every call.
      const recordCapacity = Math.min(MAX_DECLARATIONS, Math.max(sourceByteLength, 1));
      const recordWords = recordCapacity * 4;
      const namesCapacity = Math.max(sourceByteLength, 1);
      let sourcePointer = 0;
      let recordsPointer = 0;
      let namesPointer = 0;
      let trapped = false;
      try {
        if (sourceByteLength > 0) {
          sourcePointer = engine.graph_engine_alloc_u8(sourceByteLength);
          if (sourcePointer === 0) {
            return declarationResult(
              'failed',
              startedAt,
              sourceByteLength,
              [],
              'GRAPH_NATIVE_ALLOCATION_FAILED',
              'The bundled engine could not allocate bounded declaration source memory.'
            );
          }
          // Encode directly into linear memory, avoiding a temporary UTF-8 copy.
          encoder.encodeInto(
            request.source,
            new Uint8Array(engine.memory.buffer, sourcePointer, sourceByteLength)
          );
        }
        recordsPointer = engine.graph_engine_alloc_u32(recordWords);
        namesPointer = engine.graph_engine_alloc_u8(namesCapacity);
        if (recordsPointer === 0 || namesPointer === 0) {
          return declarationResult(
            'failed',
            startedAt,
            sourceByteLength,
            [],
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'The bundled engine could not allocate bounded declaration output memory.'
          );
        }
        const count = engine.graph_engine_extract_declarations(
          sourcePointer,
          sourceByteLength,
          language,
          recordsPointer,
          recordCapacity,
          namesPointer,
          namesCapacity
        );
        if (count < 0) {
          const code = ERROR_CODES[count] ?? 'GRAPH_NATIVE_ENGINE_REJECTED';
          return declarationResult(
            'rejected',
            startedAt,
            sourceByteLength,
            [],
            code,
            `Bundled engine rejected declaration input (${String(count)}).`
          );
        }
        if (count > recordCapacity) {
          return declarationResult(
            'failed',
            startedAt,
            sourceByteLength,
            [],
            'GRAPH_NATIVE_OUTPUT_INVALID',
            'Bundled engine returned more declarations than its declared capacity.'
          );
        }
        const records = new Uint32Array(engine.memory.buffer, recordsPointer, count * 4);
        const names = new Uint8Array(engine.memory.buffer, namesPointer, namesCapacity);
        const declarations: GraphNativeDeclaration[] = [];
        for (let index = 0; index < count; index += 1) {
          const base = index * 4;
          const detail = DECLARATION_DETAILS[records[base + 1] ?? -1];
          const offset = records[base + 2] ?? 0;
          const length = records[base + 3] ?? 0;
          if (
            detail === undefined ||
            !isUint32(records[base] ?? -1) ||
            offset + length > namesCapacity
          ) {
            return declarationResult(
              'failed',
              startedAt,
              sourceByteLength,
              [],
              'GRAPH_NATIVE_OUTPUT_INVALID',
              'Bundled engine returned a malformed declaration record.'
            );
          }
          declarations.push({
            name: decoder.decode(names.subarray(offset, offset + length)),
            detail,
            line: records[base] ?? 0,
          });
        }
        return declarationResult('complete', startedAt, sourceByteLength, declarations);
      } catch (error) {
        trapped = true;
        return declarationResult(
          'failed',
          startedAt,
          sourceByteLength,
          [],
          'GRAPH_NATIVE_ENGINE_TRAPPED',
          error instanceof Error ? error.message : 'Bundled engine execution failed.'
        );
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (sourcePointer !== 0) {
              engine.graph_engine_dealloc_u8(sourcePointer, sourceByteLength);
            }
            if (recordsPointer !== 0) engine.graph_engine_dealloc_u32(recordsPointer, recordWords);
            if (namesPointer !== 0) engine.graph_engine_dealloc_u8(namesPointer, namesCapacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // Isolation already failed closed; the next call re-throws on use.
            }
          },
        });
      }
    },
    analyzeStructuralSource(
      request: GraphNativeStructuralSourceRequest
    ): GraphNativeStructuralSourceResult {
      const invalid = validateStructuralSourceRequest(request);
      const sourceByteLength =
        typeof request.source === 'string' ? Buffer.byteLength(request.source, 'utf8') : 0;
      if (invalid) {
        return structuralSourceResult('rejected', 'GRAPH_NATIVE_INPUT_REJECTED', invalid);
      }
      if (sourceByteLength > MAX_STRUCTURAL_SOURCE_BYTES) {
        return structuralSourceResult(
          'rejected',
          'GRAPH_NATIVE_SOURCE_LIMIT_EXCEEDED',
          'Source exceeds the bundled structural scan limit.'
        );
      }
      const language = languageCode(request.language);
      if (language === undefined) {
        return structuralSourceResult(
          'rejected',
          'GRAPH_NATIVE_LANGUAGE_INVALID',
          'language must be an official-offline matrix language or null.'
        );
      }

      let sourcePointer = 0;
      let outputPointer = 0;
      let outputCapacityAllocated = 0;
      let outputRetry = false;
      const plan = planStructuralWireAllocation(sourceByteLength);
      let trapped = false;
      try {
        if (sourceByteLength > 0) {
          sourcePointer = engine.graph_engine_alloc_u8(sourceByteLength);
          if (sourcePointer === 0) {
            return structuralSourceResult(
              'failed',
              'GRAPH_NATIVE_ALLOCATION_FAILED',
              'The bundled engine could not allocate bounded structural source memory.'
            );
          }
          encoder.encodeInto(
            request.source,
            new Uint8Array(engine.memory.buffer, sourcePointer, sourceByteLength)
          );
        }

        const runStructural = (capacity: number): number =>
          engine.graph_engine_analyze_structural_source(
            sourcePointer,
            sourceByteLength,
            language,
            outputPointer,
            capacity
          );

        outputCapacityAllocated = plan.initialCapacity;
        outputPointer = engine.graph_engine_alloc_u8(outputCapacityAllocated);
        if (outputPointer === 0) {
          return structuralSourceResult(
            'failed',
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'The bundled engine could not allocate bounded structural wire memory.'
          );
        }
        let written = runStructural(outputCapacityAllocated);
        if (written === STRUCTURAL_OUTPUT_TOO_SMALL) {
          const handle = Number(engine.graph_engine_structural_wire_session_handle?.() ?? 0);
          const sessionLen =
            handle > 0
              ? Number(engine.graph_engine_structural_wire_session_byte_length?.(handle) ?? 0)
              : 0;
          if (handle > 0 && sessionLen > 0) {
            try {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacityAllocated);
              outputPointer = 0;
              outputRetry = true;
              outputCapacityAllocated = sessionLen;
              outputPointer = engine.graph_engine_alloc_u8(outputCapacityAllocated);
              if (outputPointer === 0) {
                return structuralSourceResult(
                  'failed',
                  'GRAPH_NATIVE_ALLOCATION_FAILED',
                  'The bundled engine could not allocate bounded structural wire memory on retry.'
                );
              }
              written = Number(
                engine.graph_engine_structural_wire_session_copy?.(
                  handle,
                  outputPointer,
                  outputCapacityAllocated
                ) ?? -15
              );
            } finally {
              engine.graph_engine_structural_wire_session_release?.(handle);
            }
          }
        }
        if (written < 0) {
          const code = decodeStructuralSourceWasmError(written) ?? 'GRAPH_NATIVE_ENGINE_REJECTED';
          return structuralSourceResult(
            'rejected',
            code,
            `Bundled engine rejected structural input (${written}).`,
            undefined,
            Object.freeze({
              sourceBytes: sourceByteLength,
              wireBytes: 0,
              outputCapacityInitial: plan.initialCapacity,
              outputCapacityAllocated,
              outputRetry,
            })
          );
        }
        if (written === 0) {
          return structuralSourceResult(
            'failed',
            'GRAPH_NATIVE_OUTPUT_INVALID',
            'Bundled engine returned an empty structural wire payload.',
            undefined,
            Object.freeze({
              sourceBytes: sourceByteLength,
              wireBytes: 0,
              outputCapacityInitial: plan.initialCapacity,
              outputCapacityAllocated,
              outputRetry,
            })
          );
        }
        if (written > outputCapacityAllocated) {
          return structuralSourceResult(
            'failed',
            'GRAPH_NATIVE_OUTPUT_INVALID',
            'Bundled engine returned structural wire beyond its declared capacity.',
            undefined,
            Object.freeze({
              sourceBytes: sourceByteLength,
              wireBytes: written,
              outputCapacityInitial: plan.initialCapacity,
              outputCapacityAllocated,
              outputRetry,
            })
          );
        }
        const wire = new Uint8Array(engine.memory.buffer, outputPointer, written).slice();
        const scannerBytesConsumed = Number(engine.graph_engine_structural_last_bytes_visited());
        const scannerPasses = Number(engine.graph_engine_structural_last_scanner_passes?.() ?? 1);
        const maskedOutputBytesAllocated = Number(
          engine.graph_engine_structural_last_masked_output_bytes?.() ?? 0
        );
        const sourcePrepassCount = Number(
          engine.graph_engine_structural_last_source_prepass_count?.() ?? 0
        );
        const retainedCharBufferBytes = Number(
          engine.graph_engine_structural_last_retained_char_buffer_bytes?.() ?? 0
        );
        const retainedOffsetBufferBytes = Number(
          engine.graph_engine_structural_last_retained_offset_buffer_bytes?.() ?? 0
        );
        const retainedMaskedViewBytes = Number(
          engine.graph_engine_structural_last_retained_masked_view_bytes?.() ?? 0
        );
        const lexicalBytesDecoded = Number(
          engine.graph_engine_structural_last_lexical_bytes_decoded?.() ?? scannerBytesConsumed
        );
        const maskedBytesRevisited = Number(
          engine.graph_engine_structural_last_masked_bytes_revisited?.() ?? 0
        );
        const backwardScanBytes = Number(
          engine.graph_engine_structural_last_backward_scan_bytes?.() ?? 0
        );
        const consumerBytesDecoded = Number(
          engine.graph_engine_structural_last_consumer_bytes_decoded?.() ?? 0
        );
        return structuralSourceResult(
          'complete',
          undefined,
          undefined,
          wire,
          Object.freeze({
            sourceBytes: sourceByteLength,
            wireBytes: wire.byteLength,
            bytesVisited: scannerBytesConsumed,
            inputBytes: sourceByteLength,
            scannerBytesConsumed,
            scannerPasses,
            lexicalBytesDecoded,
            maskedBytesRevisited,
            backwardScanBytes,
            consumerBytesDecoded,
            maskedOutputBytesAllocated,
            sourcePrepassCount,
            retainedCharBufferBytes,
            retainedOffsetBufferBytes,
            retainedMaskedViewBytes,
            outputCapacityInitial: plan.initialCapacity,
            outputCapacityAllocated,
            outputRetry,
          })
        );
      } catch (error) {
        trapped = true;
        return structuralSourceResult(
          'failed',
          'GRAPH_NATIVE_ENGINE_TRAPPED',
          error instanceof Error ? error.message : 'Bundled engine execution failed.'
        );
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (sourcePointer !== 0) {
              engine.graph_engine_dealloc_u8(sourcePointer, sourceByteLength);
            }
            if (outputPointer !== 0) {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacityAllocated);
            }
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // Isolation already failed closed; the next call re-throws on use.
            }
          },
        });
      }
    },
    analyzeStructuralSourceBatch(
      request: GraphNativeStructuralSourceBatchRequest
    ): GraphNativeStructuralSourceBatchResult {
      const batchFn = engine.graph_engine_analyze_structural_source_batch;
      if (!batchFn) {
        return Object.freeze({
          status: 'failed',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_BATCH_UNAVAILABLE',
              severity: 'error' as const,
              path: '/native/structural-source-batch' as const,
              message: 'Bundled engine lacks structural batch ABI.',
            }),
          ]),
        });
      }
      if (!Array.isArray(request.items) || request.items.length === 0) {
        return Object.freeze({
          status: 'rejected',
          rejectionCode: 'GRAPH_NATIVE_INPUT_REJECTED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_INPUT_REJECTED',
              severity: 'error' as const,
              path: '/native/structural-source-batch' as const,
              message: 'Batch requires at least one item.',
            }),
          ]),
        });
      }
      let requestBytes: Uint8Array;
      const batchEncodeStarted = performance.now();
      let batchEncodeMs = 0;
      try {
        requestBytes = encodeStructuralBatchRequest(request.items);
        if (request.requestWire !== undefined) {
          if (
            !(request.requestWire instanceof Uint8Array) ||
            !bytesEqual(request.requestWire, requestBytes)
          ) {
            return Object.freeze({
              status: 'rejected',
              rejectionCode: 'GRAPH_NATIVE_INPUT_REJECTED',
              diagnostics: Object.freeze([
                Object.freeze({
                  code: 'GRAPH_NATIVE_INPUT_REJECTED',
                  severity: 'error' as const,
                  path: '/native/structural-source-batch' as const,
                  message: 'requestWire does not match encoded batch items.',
                }),
              ]),
            });
          }
        }
        batchEncodeMs = performance.now() - batchEncodeStarted;
      } catch (error) {
        return Object.freeze({
          status: 'rejected',
          rejectionCode: 'GRAPH_NATIVE_INPUT_REJECTED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_INPUT_REJECTED',
              severity: 'error' as const,
              path: '/native/structural-source-batch' as const,
              message: error instanceof Error ? error.message : 'Invalid batch request.',
            }),
          ]),
        });
      }
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = estimateStructuralBatchResponseCapacity(requestBytes);
      let trapped = false;
      try {
        const allocStarted = performance.now();
        inputPointer = engine.graph_engine_alloc_u8(requestBytes.byteLength);
        if (inputPointer === 0) {
          return Object.freeze({
            status: 'failed',
            rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
            diagnostics: Object.freeze([
              Object.freeze({
                code: 'GRAPH_NATIVE_ALLOCATION_FAILED',
                severity: 'error' as const,
                path: '/native/structural-source-batch' as const,
                message: 'Could not allocate batch input buffer.',
              }),
            ]),
          });
        }
        new Uint8Array(engine.memory.buffer, inputPointer, requestBytes.byteLength).set(
          requestBytes
        );
        outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
        const wasmAllocMs = performance.now() - allocStarted;
        if (outputPointer === 0) {
          return Object.freeze({
            status: 'failed',
            rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
            diagnostics: Object.freeze([]),
          });
        }
        let wasmCallCount = 0;
        let outputRetryCount = 0;
        let sessionCopyMs = 0;
        const wasmWallStarted = performance.now();
        let written = batchFn(inputPointer, requestBytes.byteLength, outputPointer, outputCapacity);
        wasmCallCount += 1;
        const wasmWallMs = performance.now() - wasmWallStarted;
        if (written === -36) {
          const sessionCopyStarted = performance.now();
          const handle = Number(engine.graph_engine_structural_batch_session_handle?.() ?? 0);
          const sessionLen =
            handle > 0
              ? Number(engine.graph_engine_structural_batch_session_byte_length?.(handle) ?? 0)
              : 0;
          if (handle > 0 && sessionLen > 0) {
            try {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
              outputPointer = 0;
              outputRetryCount = 1;
              outputCapacity = sessionLen;
              outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
              if (outputPointer === 0) {
                return Object.freeze({
                  status: 'failed',
                  rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
                  diagnostics: Object.freeze([]),
                });
              }
              written = Number(
                engine.graph_engine_structural_batch_session_copy?.(
                  handle,
                  outputPointer,
                  outputCapacity
                ) ?? -36
              );
            } finally {
              engine.graph_engine_structural_batch_session_release?.(handle);
            }
          }
          sessionCopyMs = performance.now() - sessionCopyStarted;
        }
        const analysisInvocationCount = Number(
          engine.graph_engine_structural_last_batch_analysis_invocation_count?.() ?? 0
        );
        if (written < 0) {
          const code = decodeStructuralBatchWasmError(written) ?? 'GRAPH_NATIVE_ENGINE_REJECTED';
          return Object.freeze({
            status: 'rejected',
            rejectionCode: code,
            ...(written === -35
              ? {
                  metrics: Object.freeze({
                    itemCount: request.items.length,
                    chunkCount: 1,
                    requestBytes: requestBytes.byteLength,
                    responseBytes: 0,
                    inputAllocationBytes: requestBytes.byteLength,
                    allocatedOutputBytes: outputCapacity,
                    outputRetryCount,
                    wasmCallCount,
                    analysisInvocationCount,
                    rejectedItemCount: request.items.length,
                    fallbackItemCount: 0,
                    wasmWallMs,
                    wasmScanMs: 0,
                    wasmWireEncodeMs: 0,
                    wasmFrameMs: wasmWallMs,
                    wasmAllocMs,
                    sessionCopyMs,
                    batchEncodeMs,
                    batchDecodeMs: 0,
                    cacheHitCount: 0,
                    cacheMissCount: 0,
                  }),
                }
              : {}),
            diagnostics: Object.freeze([
              Object.freeze({
                code,
                severity: 'error' as const,
                path: '/native/structural-source-batch' as const,
                message: `Batch rejected (${written}).`,
              }),
            ]),
          });
        }
        const wire = new Uint8Array(engine.memory.buffer, outputPointer, written).slice();
        let wasmScanMs =
          Number(engine.graph_engine_structural_last_batch_scan_ns?.() ?? 0) / 1_000_000;
        let wasmWireEncodeMs =
          Number(engine.graph_engine_structural_last_batch_wire_encode_ns?.() ?? 0) / 1_000_000;
        let wasmFrameMs = Math.max(0, wasmWallMs - wasmScanMs - wasmWireEncodeMs);
        if (wasmScanMs + wasmWireEncodeMs <= 0 && wasmWallMs > 0) {
          const split = estimateStructuralBatchWasmPhaseMs(
            wasmWallMs,
            requestBytes.byteLength,
            wire.byteLength
          );
          wasmScanMs = split.wasmScanMs;
          wasmWireEncodeMs = split.wasmWireEncodeMs;
          wasmFrameMs = split.wasmFrameMs;
        }
        return Object.freeze({
          status: 'complete',
          wire,
          diagnostics: Object.freeze([]),
          metrics: Object.freeze({
            itemCount: request.items.length,
            chunkCount: 1,
            requestBytes: requestBytes.byteLength,
            responseBytes: wire.byteLength,
            inputAllocationBytes: requestBytes.byteLength,
            allocatedOutputBytes: outputCapacity,
            outputRetryCount,
            wasmCallCount,
            analysisInvocationCount,
            rejectedItemCount: 0,
            fallbackItemCount: 0,
            wasmWallMs,
            wasmScanMs,
            wasmWireEncodeMs,
            wasmFrameMs,
            wasmAllocMs,
            sessionCopyMs,
            batchEncodeMs,
            batchDecodeMs: 0,
            cacheHitCount: 0,
            cacheMissCount: 0,
          }),
        });
      } catch (error) {
        trapped = true;
        return Object.freeze({
          status: 'failed',
          rejectionCode: 'GRAPH_NATIVE_ENGINE_TRAPPED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_ENGINE_TRAPPED',
              severity: 'error' as const,
              path: '/native/structural-source-batch' as const,
              message: error instanceof Error ? error.message : 'Batch execution trapped.',
            }),
          ]),
        });
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0) {
              engine.graph_engine_dealloc_u8(inputPointer, requestBytes.byteLength);
            }
            if (outputPointer !== 0) {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
            }
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // fail closed
            }
          },
        });
      }
    },
    resolveModuleLocatorsBatch(
      request: GraphNativeModuleResolveBatchRequest
    ): GraphNativeModuleResolveBatchResult {
      const resolveFn = engine.graph_engine_resolve_module_locators_batch;
      if (!resolveFn) {
        return Object.freeze({
          status: 'failed',
          rejectionCode: 'GRAPH_NATIVE_MODULE_RESOLVE_UNAVAILABLE',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_MODULE_RESOLVE_UNAVAILABLE',
              severity: 'error' as const,
              path: '/native/module-resolve-batch' as const,
              message: 'Bundled engine lacks module resolve batch ABI.',
            }),
          ]),
        });
      }
      if (!Array.isArray(request.available) || !Array.isArray(request.queries)) {
        return Object.freeze({
          status: 'rejected',
          rejectionCode: 'GRAPH_NATIVE_INPUT_REJECTED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_INPUT_REJECTED',
              severity: 'error' as const,
              path: '/native/module-resolve-batch' as const,
              message: 'Module resolve batch requires available and queries arrays.',
            }),
          ]),
        });
      }
      if (request.queries.length === 0) {
        return Object.freeze({
          status: 'complete',
          resolved: Object.freeze([]),
          diagnostics: Object.freeze([]),
        });
      }
      let requestBytes: Uint8Array;
      try {
        requestBytes = encodeModuleResolveBatchRequest(request);
      } catch (error) {
        return Object.freeze({
          status: 'rejected',
          rejectionCode: 'GRAPH_NATIVE_INPUT_REJECTED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_INPUT_REJECTED',
              severity: 'error' as const,
              path: '/native/module-resolve-batch' as const,
              message: error instanceof Error ? error.message : 'Invalid module resolve request.',
            }),
          ]),
        });
      }
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = Math.max(64, request.queries.length * 48 + 32);
      let trapped = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(requestBytes.byteLength);
        if (inputPointer === 0) {
          return Object.freeze({
            status: 'failed',
            rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
            diagnostics: Object.freeze([]),
          });
        }
        new Uint8Array(engine.memory.buffer, inputPointer, requestBytes.byteLength).set(
          requestBytes
        );
        outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
        if (outputPointer === 0) {
          return Object.freeze({
            status: 'failed',
            rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
            diagnostics: Object.freeze([]),
          });
        }
        let written = resolveFn(
          inputPointer,
          requestBytes.byteLength,
          outputPointer,
          outputCapacity
        );
        if (written === -61) {
          const handle = Number(engine.graph_engine_structural_batch_session_handle?.() ?? 0);
          const sessionLen =
            handle > 0
              ? Number(engine.graph_engine_structural_batch_session_byte_length?.(handle) ?? 0)
              : 0;
          if (handle > 0 && sessionLen > 0) {
            try {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
              outputPointer = 0;
              outputCapacity = sessionLen;
              outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
              if (outputPointer === 0) {
                return Object.freeze({
                  status: 'failed',
                  rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
                  diagnostics: Object.freeze([]),
                });
              }
              written = Number(
                engine.graph_engine_structural_batch_session_copy?.(
                  handle,
                  outputPointer,
                  outputCapacity
                ) ?? -61
              );
            } finally {
              engine.graph_engine_structural_batch_session_release?.(handle);
            }
          }
        }
        if (written < 0) {
          const code = decodeModuleResolveBatchWasmError(written) ?? 'GRAPH_NATIVE_ENGINE_REJECTED';
          return Object.freeze({
            status: 'rejected',
            rejectionCode: code,
            diagnostics: Object.freeze([
              Object.freeze({
                code,
                severity: 'error' as const,
                path: '/native/module-resolve-batch' as const,
                message: `Module resolve rejected (${written}).`,
              }),
            ]),
          });
        }
        const wire = new Uint8Array(engine.memory.buffer, outputPointer, written).slice();
        const resolved = decodeModuleResolveBatchResponse(wire, request.queries.length);
        return Object.freeze({
          status: 'complete',
          resolved,
          diagnostics: Object.freeze([]),
        });
      } catch (error) {
        trapped = true;
        return Object.freeze({
          status: 'failed',
          rejectionCode: 'GRAPH_NATIVE_ENGINE_TRAPPED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_ENGINE_TRAPPED',
              severity: 'error' as const,
              path: '/native/module-resolve-batch' as const,
              message: error instanceof Error ? error.message : 'Module resolve trapped.',
            }),
          ]),
        });
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0) {
              engine.graph_engine_dealloc_u8(inputPointer, requestBytes.byteLength);
            }
            if (outputPointer !== 0) {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
            }
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // fail closed
            }
          },
        });
      }
    },
    resolveCallTargetsBatch(
      request: GraphNativeCallBindBatchRequest
    ): GraphNativeCallBindBatchResult {
      const resolveFn = engine.graph_engine_resolve_call_targets_batch;
      if (!resolveFn) {
        return Object.freeze({
          status: 'failed',
          rejectionCode: 'GRAPH_NATIVE_CALL_BIND_UNAVAILABLE',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_CALL_BIND_UNAVAILABLE',
              severity: 'error' as const,
              path: '/native/call-bind-batch' as const,
              message: 'Bundled engine lacks call-bind batch ABI.',
            }),
          ]),
        });
      }
      if (!Array.isArray(request.symbols) || !Array.isArray(request.queries)) {
        return Object.freeze({
          status: 'rejected',
          rejectionCode: 'GRAPH_NATIVE_INPUT_REJECTED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_INPUT_REJECTED',
              severity: 'error' as const,
              path: '/native/call-bind-batch' as const,
              message: 'Call-bind batch requires symbols and queries arrays.',
            }),
          ]),
        });
      }
      if (request.queries.length === 0) {
        return Object.freeze({
          status: 'complete',
          results: Object.freeze([]),
          diagnostics: Object.freeze([]),
        });
      }
      let requestBytes: Uint8Array;
      const requestEncodeStarted = performance.now();
      try {
        requestBytes = encodeCallBindBatchRequest(request);
      } catch (error) {
        return Object.freeze({
          status: 'rejected',
          rejectionCode: 'GRAPH_NATIVE_INPUT_REJECTED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_INPUT_REJECTED',
              severity: 'error' as const,
              path: '/native/call-bind-batch' as const,
              message: error instanceof Error ? error.message : 'Invalid call-bind request.',
            }),
          ]),
        });
      }
      const requestEncodeMs = performance.now() - requestEncodeStarted;
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = request.indexedFiles
        ? 16 + request.queries.length * 4
        : Math.max(64, request.queries.length * 64 + 32);
      let trapped = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(requestBytes.byteLength);
        if (inputPointer === 0) {
          return Object.freeze({
            status: 'failed',
            rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
            diagnostics: Object.freeze([]),
          });
        }
        new Uint8Array(engine.memory.buffer, inputPointer, requestBytes.byteLength).set(
          requestBytes
        );
        outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
        if (outputPointer === 0) {
          return Object.freeze({
            status: 'failed',
            rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
            diagnostics: Object.freeze([]),
          });
        }
        const wasmStarted = performance.now();
        let written = resolveFn(
          inputPointer,
          requestBytes.byteLength,
          outputPointer,
          outputCapacity
        );
        const wasmWallMs = performance.now() - wasmStarted;
        if (written === -82) {
          const handle = Number(engine.graph_engine_structural_batch_session_handle?.() ?? 0);
          const sessionLen =
            handle > 0
              ? Number(engine.graph_engine_structural_batch_session_byte_length?.(handle) ?? 0)
              : 0;
          if (handle > 0 && sessionLen > 0) {
            try {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
              outputPointer = 0;
              outputCapacity = sessionLen;
              outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
              if (outputPointer === 0) {
                return Object.freeze({
                  status: 'failed',
                  rejectionCode: 'GRAPH_NATIVE_ALLOCATION_FAILED',
                  diagnostics: Object.freeze([]),
                });
              }
              written = Number(
                engine.graph_engine_structural_batch_session_copy?.(
                  handle,
                  outputPointer,
                  outputCapacity
                ) ?? -82
              );
            } finally {
              engine.graph_engine_structural_batch_session_release?.(handle);
            }
          }
        }
        if (written < 0) {
          const code = decodeCallBindBatchWasmError(written) ?? 'GRAPH_NATIVE_ENGINE_REJECTED';
          return Object.freeze({
            status: 'rejected',
            rejectionCode: code,
            diagnostics: Object.freeze([
              Object.freeze({
                code,
                severity: 'error' as const,
                path: '/native/call-bind-batch' as const,
                message: `Call-bind rejected (${written}).`,
              }),
            ]),
          });
        }
        const decodeStarted = performance.now();
        const wire = new Uint8Array(engine.memory.buffer, outputPointer, written).slice();
        const results = decodeCallBindBatchResponse(
          wire,
          request.queries.length,
          request.indexedFiles ? request.symbols : undefined
        );
        return Object.freeze({
          status: 'complete',
          metrics: Object.freeze({
            requestBytes: requestBytes.byteLength,
            responseBytes: wire.byteLength,
            requestEncodeMs,
            wasmWallMs,
            responseDecodeMs: performance.now() - decodeStarted,
          }),
          results,
          diagnostics: Object.freeze([]),
        });
      } catch (error) {
        trapped = true;
        return Object.freeze({
          status: 'failed',
          rejectionCode: 'GRAPH_NATIVE_ENGINE_TRAPPED',
          diagnostics: Object.freeze([
            Object.freeze({
              code: 'GRAPH_NATIVE_ENGINE_TRAPPED',
              severity: 'error' as const,
              path: '/native/call-bind-batch' as const,
              message: error instanceof Error ? error.message : 'Call-bind trapped.',
            }),
          ]),
        });
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0) {
              engine.graph_engine_dealloc_u8(inputPointer, requestBytes.byteLength);
            }
            if (outputPointer !== 0) {
              engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
            }
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // fail closed
            }
          },
        });
      }
    },
    canonicalizeFactBatch(bytes: Uint8Array): GraphNativeFactCanonicalResult {
      const rejected = (): GraphNativeFactCanonicalResult =>
        Object.freeze({ status: 'rejected', canonical: Object.freeze([]) });
      const failed = (): GraphNativeFactCanonicalResult =>
        Object.freeze({ status: 'failed', canonical: Object.freeze([]) });
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength === 0 ||
        bytes.byteLength > 24 * 1024 * 1024
      ) {
        return rejected();
      }
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = 0;
      let trapped = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(bytes.byteLength);
        if (inputPointer === 0) return failed();
        new Uint8Array(engine.memory.buffer, inputPointer, bytes.byteLength).set(bytes);
        outputCapacity = Math.min(32 * 1024 * 1024, Math.max(bytes.byteLength * 4, 65_536));
        outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
        if (outputPointer === 0) return failed();
        let written = engine.graph_engine_compose_facts(
          inputPointer,
          bytes.byteLength,
          outputPointer,
          outputCapacity
        );
        if (written === -26 && outputCapacity < 32 * 1024 * 1024) {
          engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          outputPointer = 0;
          outputCapacity = 32 * 1024 * 1024;
          outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
          if (outputPointer === 0) return failed();
          written = engine.graph_engine_compose_facts(
            inputPointer,
            bytes.byteLength,
            outputPointer,
            outputCapacity
          );
        }
        if (written < 0) return rejected();
        if (written < 4 || written > outputCapacity) return failed();
        const view = new DataView(engine.memory.buffer, outputPointer, written);
        const count = view.getUint32(0, true);
        if (count > 8_192) return failed();
        const canonical: string[] = [];
        let offset = 4;
        for (let index = 0; index < count; index += 1) {
          if (offset + 4 > written) return failed();
          const length = view.getUint32(offset, true);
          offset += 4;
          if (offset + length > written) return failed();
          canonical.push(
            decoder.decode(new Uint8Array(engine.memory.buffer, outputPointer + offset, length))
          );
          offset += length;
        }
        if (offset !== written) return failed();
        return Object.freeze({ status: 'complete', canonical: Object.freeze(canonical) });
      } catch {
        trapped = true;
        return failed();
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0) engine.graph_engine_dealloc_u8(inputPointer, bytes.byteLength);
            if (outputPointer !== 0) engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // The next canonical batch falls back to the TypeScript reference.
            }
          },
        });
      }
    },
    encodeSourceFileCompact(request: Uint8Array): GraphNativeSourceFileCompactResult {
      const rejected = (code: string, message: string): GraphNativeSourceFileCompactResult =>
        Object.freeze({
          status: 'rejected',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/source-file',
              message,
            }),
          ]),
        });
      const failed = (code: string, message: string): GraphNativeSourceFileCompactResult =>
        Object.freeze({
          status: 'failed',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/source-file',
              message,
            }),
          ]),
        });
      if (
        typeof engine.graph_engine_encode_source_file_compact !== 'function' ||
        !(request instanceof Uint8Array) ||
        request.byteLength === 0 ||
        request.byteLength > 24 * 1024 * 1024
      ) {
        return rejected(
          'GRAPH_NATIVE_SOURCE_FILE_UNAVAILABLE',
          'Bundled engine does not expose source.file compact projection.'
        );
      }
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = 0;
      let sessionHandle = 0;
      let trapped = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(request.byteLength);
        if (inputPointer === 0) {
          return failed(
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'Could not allocate source.file request memory.'
          );
        }
        new Uint8Array(engine.memory.buffer, inputPointer, request.byteLength).set(request);
        outputCapacity = Math.min(24 * 1024 * 1024, Math.max(request.byteLength * 2, 65_536));
        outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
        if (outputPointer === 0) {
          return failed(
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'Could not allocate source.file output memory.'
          );
        }
        let written = engine.graph_engine_encode_source_file_compact(
          inputPointer,
          request.byteLength,
          outputPointer,
          outputCapacity
        );
        if (written === -45) {
          sessionHandle = Number(engine.graph_engine_source_file_session_handle?.() ?? 0);
          const sessionLen =
            sessionHandle > 0
              ? Number(engine.graph_engine_source_file_session_byte_length?.(sessionHandle) ?? 0)
              : 0;
          if (sessionLen <= 0 || sessionLen > 24 * 1024 * 1024) {
            return rejected(
              'GRAPH_NATIVE_SOURCE_FILE_OUTPUT_TOO_SMALL',
              'source.file compact output exceeded the retry budget.'
            );
          }
          engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          outputPointer = 0;
          outputCapacity = sessionLen;
          outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
          if (outputPointer === 0) {
            return failed(
              'GRAPH_NATIVE_ALLOCATION_FAILED',
              'Could not allocate source.file session copy memory.'
            );
          }
          written = Number(
            engine.graph_engine_source_file_session_copy?.(
              sessionHandle,
              outputPointer,
              outputCapacity
            ) ?? -45
          );
        }
        if (written < 0) {
          const code = ERROR_CODES[written] ?? 'GRAPH_NATIVE_SOURCE_FILE_REJECTED';
          return rejected(code, 'Rust source.file compact projection rejected the request.');
        }
        if (written < 8 || written > outputCapacity) {
          return failed(
            'GRAPH_NATIVE_SOURCE_FILE_INVALID',
            'Rust source.file compact projection returned an invalid length.'
          );
        }
        const bytes = new Uint8Array(written);
        bytes.set(new Uint8Array(engine.memory.buffer, outputPointer, written));
        return Object.freeze({ status: 'complete', bytes });
      } catch {
        trapped = true;
        return failed(
          'GRAPH_NATIVE_SOURCE_FILE_TRAP',
          'Rust source.file compact projection trapped.'
        );
      } finally {
        if (sessionHandle > 0) {
          engine.graph_engine_source_file_session_release?.(sessionHandle);
        }
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0)
              engine.graph_engine_dealloc_u8(inputPointer, request.byteLength);
            if (outputPointer !== 0) engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // Next call fails closed or falls back to TypeScript.
            }
          },
        });
      }
    },
    resolveIdentityBatch(request: Uint8Array): GraphNativeSourceFileCompactResult {
      const fail = (code: string): GraphNativeSourceFileCompactResult => ({
        status: 'failed',
        rejectionCode: code,
      });
      const fn = engine.graph_engine_resolve_identity_batch;
      const limit = 24 * 1024 * 1024;
      if (!fn) return fail('GRAPH_NATIVE_IDENTITY_UNAVAILABLE');
      if (!(request instanceof Uint8Array) || request.length < 16 || request.length > limit)
        return fail('GRAPH_NATIVE_IDENTITY_INPUT');
      const count = new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(
        8,
        true
      );
      if (count === 0 || count > 8192) return fail('GRAPH_NATIVE_IDENTITY_INPUT');
      let inputPointer = 0;
      let outputPointer = 0;
      let capacity = Math.min(limit, Math.max(256, request.length + count * 384));
      let trapped = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(request.length);
        if (!inputPointer) return fail('GRAPH_NATIVE_ALLOCATION_FAILED');
        new Uint8Array(engine.memory.buffer, inputPointer, request.length).set(request);
        outputPointer = engine.graph_engine_alloc_u8(capacity);
        if (!outputPointer) return fail('GRAPH_NATIVE_ALLOCATION_FAILED');
        let written = fn(inputPointer, request.length, outputPointer, capacity);
        if (written === -121 && capacity < limit) {
          engine.graph_engine_dealloc_u8(outputPointer, capacity);
          outputPointer = 0;
          capacity = limit;
          outputPointer = engine.graph_engine_alloc_u8(capacity);
          if (!outputPointer) return fail('GRAPH_NATIVE_ALLOCATION_FAILED');
          written = fn(inputPointer, request.length, outputPointer, capacity);
        }
        if (written <= 0 || written > capacity)
          return fail(`GRAPH_NATIVE_IDENTITY_WIRE_${written}`);
        return {
          status: 'complete',
          bytes: new Uint8Array(engine.memory.buffer, outputPointer, written).slice(),
        };
      } catch {
        trapped = true;
        return fail('GRAPH_NATIVE_ENGINE_TRAPPED');
      } finally {
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer) engine.graph_engine_dealloc_u8(inputPointer, request.length);
            if (outputPointer) engine.graph_engine_dealloc_u8(outputPointer, capacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            reinitialize();
          },
        });
      }
    },
    encodeObservedEdgeCompact(request: Uint8Array): GraphNativeSourceFileCompactResult {
      return this.encodeSourceFileCompact!(request);
    },
    openSourcePipelineSession(): number {
      if (typeof engine.graph_engine_source_pipeline_open !== 'function') return 0;
      return Number(engine.graph_engine_source_pipeline_open()) >>> 0;
    },
    releaseSourcePipelineSession(handle: number): number {
      if (typeof engine.graph_engine_source_pipeline_release !== 'function') return -1;
      return Number(engine.graph_engine_source_pipeline_release(handle >>> 0));
    },
    releaseAllSourcePipelineSessions(): void {
      engine.graph_engine_source_pipeline_release_all?.();
    },
    sourcePipelineCommand(
      request: Uint8Array,
      notePhase?: (phase: 'allocate' | 'execute' | 'copy') => void
    ): GraphNativeSourceFileCompactResult {
      const rejected = (code: string, message: string): GraphNativeSourceFileCompactResult =>
        Object.freeze({
          status: 'rejected',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/source-pipeline',
              message,
            }),
          ]),
        });
      const failed = (code: string, message: string): GraphNativeSourceFileCompactResult =>
        Object.freeze({
          status: 'failed',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/source-pipeline',
              message,
            }),
          ]),
        });
      if (
        typeof engine.graph_engine_source_pipeline_command !== 'function' ||
        !(request instanceof Uint8Array) ||
        request.byteLength === 0 ||
        request.byteLength > 24 * 1024 * 1024
      ) {
        return rejected(
          'GRAPH_NATIVE_SOURCE_PIPELINE_UNAVAILABLE',
          'Bundled engine does not expose the retained source pipeline.'
        );
      }
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = 0;
      let sessionHandle = 0;
      let trapped = false;
      let outputAllocationBytes = 0;
      let outputRetryCount = 0;
      const operation =
        request.byteLength >= 24 &&
        request[0] === 0x53 &&
        request[1] === 0x50 &&
        request[2] === 0x32 &&
        request[3] === 0 &&
        new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(8, true) ===
          50
          ? new TextDecoder().decode(request.subarray(20, Math.min(request.byteLength, 20 + 96)))
          : '';
      const maxResponseBytes = operation.startsWith(
        '{"operation":"workspace-project-graph-project"'
      )
        ? MAX_PROJECT_GRAPH_RESPONSE_BYTES
        : 24 * 1024 * 1024;
      try {
        notePhase?.('allocate');
        inputPointer = engine.graph_engine_alloc_u8(request.byteLength);
        if (inputPointer === 0) {
          return failed(
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'Could not allocate source pipeline request memory.'
          );
        }
        new Uint8Array(engine.memory.buffer, inputPointer, request.byteLength).set(request);
        // PUT/BIND/FINALIZE return no bytes. Pass the ABI's empty output range.
        outputCapacity = sourcePipelineOutputCapacity(request);
        if (outputCapacity > 0) {
          outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
          if (outputPointer === 0) {
            return failed(
              'GRAPH_NATIVE_ALLOCATION_FAILED',
              'Could not allocate source pipeline output memory.'
            );
          }
          outputAllocationBytes += outputCapacity;
        }
        notePhase?.('execute');
        let written = engine.graph_engine_source_pipeline_command(
          inputPointer,
          request.byteLength,
          outputPointer,
          outputCapacity
        );
        notePhase?.('copy');
        if (written === -55) {
          outputRetryCount += 1;
          sessionHandle = Number(engine.graph_engine_source_pipeline_session_handle?.() ?? 0);
          const sessionLen =
            sessionHandle > 0
              ? Number(
                  engine.graph_engine_source_pipeline_session_byte_length?.(sessionHandle) ?? 0
                )
              : 0;
          if (sessionLen <= 0 || sessionLen > maxResponseBytes) {
            return rejected(
              'GRAPH_NATIVE_SOURCE_PIPELINE_OUTPUT_TOO_SMALL',
              'Source pipeline compact output exceeded the retry budget.'
            );
          }
          engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          outputPointer = 0;
          outputCapacity = sessionLen;
          outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
          if (outputPointer === 0) {
            return failed(
              'GRAPH_NATIVE_ALLOCATION_FAILED',
              'Could not allocate source pipeline session copy memory.'
            );
          }
          outputAllocationBytes += outputCapacity;
          written = Number(
            engine.graph_engine_source_pipeline_session_copy?.(
              sessionHandle,
              outputPointer,
              outputCapacity
            ) ?? -55
          );
        }
        if (written < 0) {
          const code =
            written === -181
              ? 'GRAPH_NATIVE_BUILD_UNBALANCED'
              : (ERROR_CODES[written] ?? 'GRAPH_NATIVE_SOURCE_PIPELINE_REJECTED');
          return rejected(code, 'Rust source pipeline rejected the request.');
        }
        if (written === 0) {
          return Object.freeze({
            status: 'complete',
            bytes: new Uint8Array(0),
            sourcePipelineMetrics: Object.freeze({
              requestBytes: request.byteLength,
              outputAllocationBytes,
              responseCopyBytes: 0,
              outputRetryCount,
            }),
          });
        }
        if (written > outputCapacity) {
          return failed(
            'GRAPH_NATIVE_SOURCE_PIPELINE_INVALID',
            'Rust source pipeline returned an invalid length.'
          );
        }
        const bytes = new Uint8Array(written);
        bytes.set(new Uint8Array(engine.memory.buffer, outputPointer, written));
        return Object.freeze({
          status: 'complete',
          bytes,
          sourcePipelineMetrics: Object.freeze({
            requestBytes: request.byteLength,
            outputAllocationBytes,
            responseCopyBytes: written,
            outputRetryCount,
          }),
        });
      } catch {
        trapped = true;
        return failed('GRAPH_NATIVE_SOURCE_PIPELINE_TRAP', 'Rust source pipeline trapped.');
      } finally {
        if (sessionHandle > 0) {
          engine.graph_engine_source_pipeline_session_release?.(sessionHandle);
        }
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0)
              engine.graph_engine_dealloc_u8(inputPointer, request.byteLength);
            if (outputPointer !== 0) engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // Next call fails closed.
            }
          },
        });
      }
    },
    observeRepositoryRoutesBatch(request: Uint8Array): GraphNativeSourceFileCompactResult {
      const rejected = (code: string, message: string): GraphNativeSourceFileCompactResult =>
        Object.freeze({
          status: 'rejected',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/repository-routes',
              message,
            }),
          ]),
        });
      const failed = (code: string, message: string): GraphNativeSourceFileCompactResult =>
        Object.freeze({
          status: 'failed',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/repository-routes',
              message,
            }),
          ]),
        });
      if (
        typeof engine.graph_engine_repository_routes_batch !== 'function' ||
        !(request instanceof Uint8Array) ||
        request.byteLength === 0 ||
        request.byteLength > 16 * 1024 * 1024 + 16 + 512 * 12
      ) {
        return rejected(
          'GRAPH_NATIVE_REPOSITORY_ROUTES_UNAVAILABLE',
          'Bundled engine does not expose the retained source pipeline.'
        );
      }
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = 0;
      let sessionHandle = 0;
      let trapped = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(request.byteLength);
        if (inputPointer === 0) {
          return failed(
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'Could not allocate source pipeline request memory.'
          );
        }
        new Uint8Array(engine.memory.buffer, inputPointer, request.byteLength).set(request);
        // Control ops need no output; project may need a large buffer.
        outputCapacity = Math.min(8 * 1024 * 1024, Math.max(request.byteLength * 2, 65_536));
        outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
        if (outputPointer === 0) {
          return failed(
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'Could not allocate source pipeline output memory.'
          );
        }
        let written = engine.graph_engine_repository_routes_batch(
          inputPointer,
          request.byteLength,
          outputPointer,
          outputCapacity
        );
        if (written === -82) {
          sessionHandle = Number(
            engine.graph_engine_repository_routes_batch_session_handle?.() ?? 0
          );
          const sessionLen =
            sessionHandle > 0
              ? Number(
                  engine.graph_engine_repository_routes_batch_session_byte_length?.(
                    sessionHandle
                  ) ?? 0
                )
              : 0;
          if (sessionLen <= 0 || sessionLen > 8 * 1024 * 1024) {
            return rejected(
              'GRAPH_NATIVE_REPOSITORY_ROUTES_OUTPUT_TOO_SMALL',
              'Source pipeline compact output exceeded the retry budget.'
            );
          }
          engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          outputPointer = 0;
          outputCapacity = sessionLen;
          outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
          if (outputPointer === 0) {
            return failed(
              'GRAPH_NATIVE_ALLOCATION_FAILED',
              'Could not allocate source pipeline session copy memory.'
            );
          }
          written = Number(
            engine.graph_engine_repository_routes_batch_session_copy?.(
              sessionHandle,
              outputPointer,
              outputCapacity
            ) ?? -82
          );
        }
        if (written < 0) {
          const code = `GRAPH_NATIVE_REPOSITORY_ROUTES_REJECTED_${Math.abs(written)}`;
          return rejected(code, 'Rust source pipeline rejected the request.');
        }
        if (written === 0) {
          return Object.freeze({ status: 'complete', bytes: new Uint8Array(0) });
        }
        if (written > outputCapacity) {
          return failed(
            'GRAPH_NATIVE_REPOSITORY_ROUTES_INVALID',
            'Rust source pipeline returned an invalid length.'
          );
        }
        const bytes = new Uint8Array(written);
        bytes.set(new Uint8Array(engine.memory.buffer, outputPointer, written));
        return Object.freeze({ status: 'complete', bytes });
      } catch {
        trapped = true;
        return failed('GRAPH_NATIVE_REPOSITORY_ROUTES_TRAP', 'Rust source pipeline trapped.');
      } finally {
        if (sessionHandle > 0) {
          try {
            engine.graph_engine_repository_routes_batch_session_release?.(sessionHandle);
          } catch {
            trapped = true;
          }
        }
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0)
              engine.graph_engine_dealloc_u8(inputPointer, request.byteLength);
            if (outputPointer !== 0) engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // Next call fails closed.
            }
          },
        });
      }
    },
    admitCompactBatch(request: Uint8Array): GraphNativeCompactAdmitResult {
      const rejected = (code: string, message: string): GraphNativeCompactAdmitResult =>
        Object.freeze({
          status: 'rejected',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/compact-admit',
              message,
            }),
          ]),
        });
      const failed = (code: string, message: string): GraphNativeCompactAdmitResult =>
        Object.freeze({
          status: 'failed',
          rejectionCode: code,
          diagnostics: Object.freeze([
            Object.freeze({
              code,
              severity: 'error' as const,
              path: '/native/compact-admit',
              message,
            }),
          ]),
        });
      if (
        typeof engine.graph_engine_admit_compact_batch !== 'function' ||
        !(request instanceof Uint8Array) ||
        request.byteLength === 0 ||
        request.byteLength > 24 * 1024 * 1024 + 256 * 1024
      ) {
        return rejected(
          'GRAPH_NATIVE_COMPACT_ADMIT_UNAVAILABLE',
          'Bundled engine does not expose compact semantic admission.'
        );
      }
      let inputPointer = 0;
      let outputPointer = 0;
      let outputCapacity = 0;
      let sessionHandle = 0;
      let trapped = false;
      try {
        inputPointer = engine.graph_engine_alloc_u8(request.byteLength);
        if (inputPointer === 0) {
          return failed(
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'Could not allocate compact admit request memory.'
          );
        }
        new Uint8Array(engine.memory.buffer, inputPointer, request.byteLength).set(request);
        outputCapacity = Math.min(1024 * 1024, Math.max(request.byteLength, 4_096));
        outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
        if (outputPointer === 0) {
          return failed(
            'GRAPH_NATIVE_ALLOCATION_FAILED',
            'Could not allocate compact admit receipt memory.'
          );
        }
        let written = engine.graph_engine_admit_compact_batch(
          inputPointer,
          request.byteLength,
          outputPointer,
          outputCapacity
        );
        if (written === -101) {
          sessionHandle = Number(engine.graph_engine_source_file_session_handle?.() ?? 0);
          const sessionLen =
            sessionHandle > 0
              ? Number(engine.graph_engine_source_file_session_byte_length?.(sessionHandle) ?? 0)
              : 0;
          if (sessionLen <= 0 || sessionLen > 1024 * 1024) {
            return rejected(
              'GRAPH_NATIVE_COMPACT_ADMIT_OUTPUT_TOO_SMALL',
              'Compact admit receipt exceeded the retry budget.'
            );
          }
          engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          outputPointer = 0;
          outputCapacity = sessionLen;
          outputPointer = engine.graph_engine_alloc_u8(outputCapacity);
          if (outputPointer === 0) {
            return failed(
              'GRAPH_NATIVE_ALLOCATION_FAILED',
              'Could not allocate compact admit session copy memory.'
            );
          }
          written = Number(
            engine.graph_engine_source_file_session_copy?.(
              sessionHandle,
              outputPointer,
              outputCapacity
            ) ?? -101
          );
        }
        if (written < 0) {
          const code = ERROR_CODES[written] ?? 'GRAPH_NATIVE_COMPACT_ADMIT_REJECTED';
          return rejected(code, 'Rust compact semantic admission rejected the batch.');
        }
        if (written < 16 || written > outputCapacity) {
          return failed(
            'GRAPH_NATIVE_COMPACT_ADMIT_INVALID',
            'Rust compact admit returned an invalid receipt length.'
          );
        }
        const receiptBytes = new Uint8Array(written);
        receiptBytes.set(new Uint8Array(engine.memory.buffer, outputPointer, written));
        return Object.freeze({ status: 'complete', receiptBytes });
      } catch {
        trapped = true;
        return failed(
          'GRAPH_NATIVE_COMPACT_ADMIT_TRAP',
          'Rust compact semantic admission trapped.'
        );
      } finally {
        if (sessionHandle > 0) {
          engine.graph_engine_source_file_session_release?.(sessionHandle);
        }
        reclaimBundledEngineBuffers({
          trapped,
          dealloc: () => {
            if (inputPointer !== 0)
              engine.graph_engine_dealloc_u8(inputPointer, request.byteLength);
            if (outputPointer !== 0) engine.graph_engine_dealloc_u8(outputPointer, outputCapacity);
          },
          reinitialize: () => {
            releaseBundledStructuralSessions(engine);
            try {
              reinitialize();
            } catch {
              // Next call fails closed.
            }
          },
        });
      }
    },
  });
}
