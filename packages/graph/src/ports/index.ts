import type { WisDigestReference } from '@workspai/shared/contracts';

import type {
  GraphDiagnostic,
  GraphProviderInput,
  GraphQueryCacheEntry,
  GraphStructuralLanguage,
  GraphUnknownZone,
  GraphUnsupportedZone,
} from '../contracts/index.js';
import type { GraphOmittedSubtree } from '../contracts/inventory-surface.js';

export interface GraphClockPort {
  now(): Date;
}

export interface GraphDigestPort {
  readonly algorithm: 'sha256';
  digest(input: Uint8Array): Promise<string>;
  /**
   * Optional synchronous SHA-256. Product hosts implement this so composition
   * can hash compact canonical values without a microtask per edge.
   */
  digestSync?(input: Uint8Array): string;
  /**
   * Optional incremental hasher. Production hosts must implement this so
   * canonical identity of large admitted fact sets does not materialize a
   * single JSON buffer. Mock ports may omit it; the application then buffers
   * only a small fallback window.
   */
  createStreamingDigest?(): {
    update(chunk: Uint8Array): void;
    digest(): Promise<string>;
  };
}

export interface GraphCancellationPort {
  readonly aborted: boolean;
  throwIfAborted(): void;
}

/** Schedules bounded work without coupling the domain to a host event loop. */
export interface GraphSchedulerPort {
  yield(): Promise<void>;
}

/**
 * Runs CPU-heavy deterministic operations outside the caller's hot path.
 * Implementations may use a worker thread, native host, WASM worker or an
 * external process, but must preserve input/output semantics and cancellation.
 */
export interface GraphWorkerTaskRequest<TInput> {
  readonly task: { readonly id: string; readonly version: string };
  readonly input: TInput;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export interface GraphWorkerTaskResult<TOutput> {
  readonly status: 'complete' | 'failed' | 'cancelled' | 'unsupported' | 'resource-limit';
  readonly output?: TOutput;
  readonly diagnostics: readonly {
    readonly code: string;
    readonly severity: 'info' | 'warning' | 'error';
    readonly path: string;
    readonly message: string;
  }[];
  readonly metrics: {
    readonly durationMs: number;
    readonly inputBytes: number;
    readonly outputBytes: number;
  };
}

export interface GraphWorkerPoolPort {
  execute<TInput, TOutput>(
    request: GraphWorkerTaskRequest<TInput>
  ): Promise<GraphWorkerTaskResult<TOutput>>;
  /**
   * False when execute keeps the task input in-process. Composition then skips
   * canonical payload measurement used only to size serialized worker shards.
   */
  readonly serializesTasks?: boolean;
}

/**
 * Narrow acceleration boundary for deterministic, semantics-free graph work.
 *
 * The TypeScript domain remains the authority for identity, policy, evidence,
 * proof and publication. A native implementation may only accelerate the
 * operation described by this port and must be parity-qualified before a host
 * selects it.
 */
export interface GraphNativeEngineDescriptor {
  readonly engine: 'rust-wasm';
  readonly abiVersion: 1;
  readonly artifact: 'product-bundled';
  readonly semanticAuthority: 'typescript';
  readonly dynamicDownload: 'prohibited';
  readonly userToolchain: 'not-required';
  readonly maxNodes: number;
  readonly maxEdges: number;
  readonly maxMemoryBytes: number;
}

export interface GraphNativeTraversalRequest {
  readonly nodeCount: number;
  readonly edges: readonly (readonly [from: number, to: number])[];
  readonly start: number;
  readonly maxDepth: number;
}

export interface GraphNativeTraversalResult {
  readonly status: 'complete' | 'rejected' | 'failed';
  readonly nodes: readonly number[];
  readonly diagnostics: readonly {
    readonly code: string;
    readonly severity: 'error';
    readonly path: '/native/traversal';
    readonly message: string;
  }[];
  readonly metrics: {
    readonly durationMs: number;
    readonly inputEdges: number;
    readonly outputNodes: number;
  };
}

export interface GraphNativeDeclarationRequest {
  readonly source: string;
  readonly language: GraphStructuralLanguage | null;
}

export interface GraphNativeDeclaration {
  readonly name: string;
  readonly detail: 'function' | 'type' | 'value' | 'method';
  readonly line: number;
}

export interface GraphNativeDeclarationResult {
  readonly status: 'complete' | 'rejected' | 'failed';
  readonly declarations: readonly GraphNativeDeclaration[];
  readonly diagnostics: readonly {
    readonly code: string;
    readonly severity: 'error';
    readonly path: '/native/declarations';
    readonly message: string;
  }[];
  readonly metrics: {
    readonly durationMs: number;
    readonly inputBytes: number;
    readonly outputDeclarations: number;
  };
}

export type GraphNativeStructuralSourceRequest = Readonly<{
  readonly source: string;
  readonly language: GraphStructuralLanguage | null;
}>;

export type GraphNativeStructuralSourceResult = Readonly<{
  readonly status: 'complete' | 'rejected' | 'failed';
  /**
   * Opaque SSA2 bytes from the bundled engine. Every consumer MUST validate through
   * `decodeRustStructuralSourceWire`; raw bytes are not a semantic surface.
   */
  readonly wire?: Uint8Array;
  readonly rejectionCode?: string;
  readonly diagnostics: readonly {
    readonly code: string;
    readonly severity: 'error';
    readonly path: '/native/structural-source';
    readonly message: string;
  }[];
  readonly metrics?: Readonly<{
    readonly sourceBytes: number;
    readonly wireBytes: number;
    /** @deprecated Prefer scannerBytesConsumed / scanStats fields. */
    readonly bytesVisited?: number;
    readonly inputBytes?: number;
    readonly scannerBytesConsumed?: number;
    readonly scannerPasses?: number;
    readonly maskedOutputBytesAllocated?: number;
    readonly sourcePrepassCount?: number;
    readonly retainedCharBufferBytes?: number;
    readonly retainedOffsetBufferBytes?: number;
    readonly retainedMaskedViewBytes?: number;
    readonly lexicalBytesDecoded?: number;
    readonly maskedBytesRevisited?: number;
    readonly backwardScanBytes?: number;
    readonly consumerBytesDecoded?: number;
    readonly outputCapacityInitial: number;
    readonly outputCapacityAllocated: number;
    readonly outputRetry: boolean;
  }>;
}>;

export type GraphNativeStructuralSourceBatchRequest = Readonly<{
  readonly items: readonly Readonly<{
    readonly source: string;
    readonly language: GraphStructuralLanguage | null;
  }>[];
  /** When set, the host already encoded SSBR; the port must not encode again. */
  readonly requestWire?: Uint8Array;
}>;

export type GraphNativeStructuralSourceBatchResult = Readonly<{
  readonly status: 'complete' | 'rejected' | 'failed';
  readonly wire?: Uint8Array;
  readonly rejectionCode?: string;
  readonly diagnostics: readonly {
    readonly code: string;
    readonly severity: 'error';
    readonly path: '/native/structural-source-batch';
    readonly message: string;
  }[];
  readonly metrics?: Readonly<{
    readonly itemCount: number;
    readonly chunkCount: number;
    readonly requestBytes: number;
    readonly responseBytes: number;
    readonly inputAllocationBytes: number;
    readonly allocatedOutputBytes: number;
    readonly outputRetryCount: number;
    readonly wasmCallCount: number;
    readonly analysisInvocationCount: number;
    readonly rejectedItemCount: number;
    readonly fallbackItemCount: number;
    readonly wasmWallMs: number;
    readonly wasmScanMs: number;
    readonly wasmWireEncodeMs: number;
    readonly wasmFrameMs: number;
    readonly wasmAllocMs: number;
    readonly sessionCopyMs: number;
    readonly batchEncodeMs: number;
    readonly batchDecodeMs: number;
    readonly cacheHitCount: number;
    readonly cacheMissCount: number;
  }>;
}>;

export interface GraphNativePort {
  readonly descriptor: GraphNativeEngineDescriptor;
  readonly artifactDigest: { readonly algorithm: 'sha256'; readonly value: string };
  traverseReachable(request: GraphNativeTraversalRequest): GraphNativeTraversalResult;
  /**
   * Optional Rust-owned canonical body hash for workspace graph seals. Returns
   * `undefined` when the bounded WASM request budget is exceeded so callers can
   * preserve compatibility for larger artifacts.
   */
  hashWorkspaceSnapshot?(bytes: Uint8Array): string | undefined;
  /**
   * Optional bounded declaration scan. Hosts without this operation stay on the
   * TypeScript extractor; a missing method never changes Graph identity.
   */
  extractDeclarations?(request: GraphNativeDeclarationRequest): GraphNativeDeclarationResult;
  /**
   * Optional bounded SSA2 structural IR (declarations, export pairs, call sites).
   * Returns opaque wire bytes only; hosts decode with `decodeRustStructuralSourceWire`.
   * TypeScript matrix functions remain semantic authority until native qualification.
   */
  analyzeStructuralSource?(
    request: GraphNativeStructuralSourceRequest
  ): GraphNativeStructuralSourceResult;
  analyzeStructuralSourceBatch?(
    request: GraphNativeStructuralSourceBatchRequest
  ): GraphNativeStructuralSourceBatchResult;
  /**
   * Optional batch specifier→locator resolve (Node/Python). Missing method keeps
   * the TypeScript module-resolution oracle.
   */
  resolveModuleLocatorsBatch?(
    request: GraphNativeModuleResolveBatchRequest
  ): GraphNativeModuleResolveBatchResult;
  /**
   * Optional batch call-target resolution. Missing method or rejection keeps
   * the TypeScript resolveCallTarget path.
   */
  resolveCallTargetsBatch?(
    request: GraphNativeCallBindBatchRequest
  ): GraphNativeCallBindBatchResult;
  /**
   * Optional compact-fact canonicalizer. A missing method or a rejected batch
   * keeps the TypeScript semantic-fact string. It must not invent a second digest.
   */
  canonicalizeFactBatch?(bytes: Uint8Array): GraphNativeFactCanonicalResult;
  /**
   * Optional source.file SF5 inventory→identity→WGF2 projector; SF6 returns
   * bounded SFB1 framing of independent locator wires. SF1 retains
   * resolved-fragment compatibility. Requested compact execution fails closed
   * when unavailable; callers without a compact consumer use materialized facts.
   */
  encodeSourceFileCompact?(request: Uint8Array): GraphNativeSourceFileCompactResult;
  /** SF version 2 observed-edge projection, returning opaque WGF2. */
  encodeObservedEdgeCompact?(request: Uint8Array): GraphNativeSourceFileCompactResult;
  /**
   * Optional semantic admit for CA1-packed compact batches. Missing method
   * fails closed when a batch carries `nativeCompactBatch`.
   */
  admitCompactBatch?(request: Uint8Array): GraphNativeCompactAdmitResult;
  /** BID1 product identity batch; returns bounded BIR1 bytes, not JS fact trees. */
  resolveIdentityBatch?(request: Uint8Array): GraphNativeSourceFileCompactResult;
  /**
   * Optional retained source pipeline (SP1). Missing methods keep the
   * TypeScript structural→index→identity→edge path. Default product flag off.
   */
  openSourcePipelineSession?(): number;
  releaseSourcePipelineSession?(handle: number): number;
  releaseAllSourcePipelineSessions?(): void;
  sourcePipelineCommand?(
    request: Uint8Array,
    notePhase?: (phase: 'allocate' | 'execute' | 'copy') => void
  ): GraphNativeSourceFileCompactResult;
  /**
   * Optional repository-routes batch observation (RRBR→RRBB). Missing method
   * keeps the TypeScript observe path. Default product flag off.
   */
  observeRepositoryRoutesBatch?(request: Uint8Array): GraphNativeSourceFileCompactResult;
}

export interface GraphNativeSourceFileCompactResult {
  /** Actual host transport allocations for a successful retained-pipeline command. */
  readonly sourcePipelineMetrics?: Readonly<{
    requestBytes: number;
    outputAllocationBytes: number;
    responseCopyBytes: number;
    outputRetryCount: number;
  }>;
  readonly status: 'complete' | 'rejected' | 'failed';
  readonly bytes?: Uint8Array;
  readonly rejectionCode?: string;
  readonly diagnostics?: readonly GraphDiagnostic[];
}

export interface GraphNativeCompactAdmitResult {
  readonly status: 'complete' | 'rejected' | 'failed';
  readonly receiptBytes?: Uint8Array;
  readonly rejectionCode?: string;
  readonly diagnostics?: readonly GraphDiagnostic[];
}

export interface GraphNativeCallBindSymbol {
  readonly locator: string;
  readonly name: string;
  readonly detail: string;
  readonly generated: boolean;
}

export interface GraphNativeCallGraphFile {
  readonly locator: string;
  readonly namedImports: boolean;
  readonly python: boolean;
  readonly local: readonly number[];
  readonly visible: readonly number[];
  readonly defaults: readonly number[];
  readonly imported: readonly number[];
  readonly peers: readonly number[];
  readonly bindings: readonly {
    readonly locator: string;
    readonly localName: string;
    readonly exportedName: string;
  }[];
  readonly exports: readonly (readonly [string, string])[];
  readonly reexports: readonly {
    readonly locator: string;
    readonly exportedName: string;
    readonly sourceExportedName: string;
  }[];
}

export interface GraphNativeCallBindBatchRequest {
  /** Version 2 transfers shared indexes once; Rust owns candidate collection and bind. */
  readonly indexedFiles?: readonly GraphNativeCallGraphFile[];
  readonly symbols: readonly GraphNativeCallBindSymbol[];
  readonly queries: readonly {
    readonly name: string;
    readonly fileIndex?: number;
    readonly receiver?: string;
    readonly member?: boolean;
    readonly local: readonly number[];
    readonly imported: readonly number[];
    readonly peers: readonly number[];
  }[];
}

export type GraphNativeCallBindBatchHit =
  | Readonly<{ readonly kind: 'none' }>
  | Readonly<{ readonly kind: 'ambiguous' }>
  | Readonly<{
      readonly kind: 'target';
      readonly symbol: GraphNativeCallBindSymbol;
      readonly symbolIndex?: number;
    }>;

export interface GraphNativeCallBindBatchResult {
  readonly metrics?: Readonly<{
    requestBytes: number;
    responseBytes: number;
    requestEncodeMs: number;
    wasmWallMs: number;
    responseDecodeMs: number;
  }>;

  readonly status: 'complete' | 'rejected' | 'failed';
  readonly results?: readonly GraphNativeCallBindBatchHit[];
  readonly rejectionCode?: string;
  readonly diagnostics?: readonly GraphDiagnostic[];
}

export interface GraphNativeModuleResolveBatchRequest {
  readonly available: readonly string[];
  readonly queries: readonly {
    readonly language: GraphStructuralLanguage | null;
    readonly fromLocator: string;
    readonly specifier: string;
  }[];
}

export interface GraphNativeModuleResolveBatchResult {
  readonly status: 'complete' | 'rejected' | 'failed';
  readonly resolved?: readonly (string | null)[];
  readonly rejectionCode?: string;
  readonly diagnostics?: readonly GraphDiagnostic[];
}

export interface GraphNativeFactCanonicalResult {
  readonly status: 'complete' | 'rejected' | 'failed';
  readonly canonical: readonly string[];
}

export interface GraphExecutionPorts {
  readonly clock: GraphClockPort;
  readonly digest: GraphDigestPort;
  readonly cancellation: GraphCancellationPort;
  readonly scheduler: GraphSchedulerPort;
  readonly workers: GraphWorkerPoolPort;
  readonly signal?: AbortSignal;
  /** Optional host engine. Product operations that require Rust fail closed when absent. */
  readonly native?: GraphNativePort;
}

export interface GraphFileInventoryRequest {
  readonly root: string;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  readonly maxDepth: number;
  readonly maxDirectoryEntries: number;
  readonly excludedDirectories: readonly string[];
  readonly sensitiveFiles: 'omit-known';
  readonly signal?: AbortSignal;
  /**
   * When set, only these locators are content-hashed. `undefined` inventories
   * the whole tree; `[]` hashes no known files. Used for trusted skip-reread.
   * New files still hash when `knownLocators` is also set.
   */
  readonly onlyLocators?: readonly string[];
  /**
   * File locators already admitted in the base inventory. When `onlyLocators`
   * is set, files outside this set are treated as new membership and hashed
   * without trusting Git porcelain.
   */
  readonly knownLocators?: readonly string[];
  /**
   * Membership confirmation walk used by incremental snapshot comparison.
   * Hashing still follows `onlyLocators` / `knownLocators`; the flag exists so
   * hosts can distinguish confirmation from skip-reread hashing.
   */
  readonly membershipProbe?: boolean;
  /**
   * Node product path: reuse a prior complete inventory via membership probe and
   * locator stat fingerprints. Ignored when `onlyLocators` or `membershipProbe`
   * is already set on this call.
   */
  readonly sessionInventoryReuse?: import('../application/session-inventory-reuse.js').GraphSessionInventorySnapshot;
}

export interface GraphFileInventoryResult {
  readonly status: 'complete' | 'partial' | 'cancelled' | 'failed';
  readonly inputs: readonly GraphProviderInput[];
  readonly diagnostics: readonly GraphDiagnostic[];
  readonly omittedFiles: number;
  readonly omittedBytes: number;
  readonly omittedFileAccounting?: 'enumerated' | 'unknown-subtrees';
  readonly omittedByteAccounting?: 'measured' | 'unknown-subtrees';
  readonly omittedSubtrees?: readonly GraphOmittedSubtree[];
  readonly unknownZones: readonly GraphUnknownZone[];
  readonly unsupportedZones: readonly GraphUnsupportedZone[];
  /**
   * Portable file locators observed during the walk, including files whose
   * contents were not hashed. Required for incremental membership comparison.
   */
  readonly membershipLocators?: readonly string[];
  /**
   * True when membership recording stopped at the locator-count or encoded-byte
   * bound. Incomplete membership cannot authorize skip-reread reuse.
   */
  readonly membershipTruncated?: boolean;
  /** Wall time of the host inventory walk, including hashing. */
  readonly inventoryMs?: number;
  /** Files whose names were recorded during the walk, hashed or not. */
  readonly enumeratedFiles?: number;
  /** Files whose contents were hashed. */
  readonly hashedFiles?: number;
  /** Host-recorded stat fingerprints for hashed inputs (mtime + size). */
  readonly locatorFingerprints?: Readonly<
    Record<
      string,
      import('../application/session-inventory-reuse.js').GraphInventoryLocatorFingerprint
    >
  >;
}

/** Host adapter for bounded repository reads. The engine never imports a filesystem API. */
export interface GraphFileSourcePort {
  inventory(request: GraphFileInventoryRequest): Promise<GraphFileInventoryResult>;
  read(
    root: string,
    input: GraphProviderInput,
    options: { readonly maxBytes: number; readonly signal?: AbortSignal }
  ): Promise<Uint8Array>;
}

export type GraphChangeJournalTrust = 'trusted' | 'untrusted' | 'absent';
export type GraphChangeJournalSource = 'git' | 'watcher' | 'change-journal' | 'none';
export type GraphChangeJournalRecordKind =
  'unchanged' | 'changed' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'unknown';

export const GRAPH_GIT_WORKTREE_BASELINE_SCHEMA =
  'workspai.graph.git-worktree-baseline.v1' as const;

/**
 * Versioned receipt of the worktree identity a Graph generation was built from.
 * Keys are digests; host paths are never persisted.
 */
export interface GraphGitWorktreeBaseline {
  readonly schema: typeof GRAPH_GIT_WORKTREE_BASELINE_SCHEMA;
  readonly worktreeKey: string;
  readonly head: string;
  readonly indexKey: string;
  readonly prefix: string;
  readonly clean: boolean;
  readonly detached: boolean;
  readonly branch: string;
  readonly scanProfileDigest?: string;
  readonly inventoryDigest?: string;
  /**
   * Portable locators that were dirty versus HEAD when this generation was
   * built. Required when `clean` is false so a later incremental can reread
   * restored files that Git no longer lists.
   */
  readonly dirtyLocators?: readonly string[];
}

/** Host-observed locator change. Git/mtime/path semantics never become reuse authority. */
export interface GraphChangeJournalRecord {
  readonly locator: string;
  readonly kind: GraphChangeJournalRecordKind;
  readonly gitStatus?: string;
  readonly priorLocator?: string;
}

export interface GraphChangeJournalInspection {
  readonly trust: GraphChangeJournalTrust;
  readonly source: GraphChangeJournalSource;
  readonly records: readonly GraphChangeJournalRecord[];
  readonly diagnostics: readonly GraphDiagnostic[];
  readonly baseline?: GraphGitWorktreeBaseline;
}

/**
 * Optional Git/watcher/change-journal adapter. Trusted skip-reread requires an
 * admitted base-generation receipt for this worktree and proof that Git can
 * observe every inventoried locator. Dirty bases may skip Git-unchanged files
 * only when they record dirty locators so restores reread. Untrusted or absent
 * inspections force a conservative full reread.
 */
export interface GraphChangeJournalPort {
  inspect(request: {
    readonly root: string;
    readonly signal?: AbortSignal;
    readonly base?: GraphGitWorktreeBaseline;
    /**
     * File locators from the base inventory. Required before trusted
     * skip-reread: porcelain omits gitignored files, assume-unchanged /
     * skip-worktree bits, and nested gitlink/submodule contents. Every locator
     * must be an exact tracked file, an exact untracked porcelain file, or
     * independently observed metadata such as `.git/HEAD`.
     */
    readonly inventoryLocators?: readonly string[];
  }): Promise<GraphChangeJournalInspection>;
}

export interface GraphProductHostPorts extends GraphExecutionPorts {
  /** Host-owned lazy engine loading; application never imports a Node adapter. */
  readonly loadNative?: () => Promise<GraphNativePort | undefined>;
  /** Per-build bounded source-analysis cache supplied by the host. */
  readonly createSharedSourceAnalysis?: () => import('../contracts/shared-source-analysis.js').SharedMatrixSourceAnalysisSession;
  readonly fileSource: GraphFileSourcePort;
  readonly changeJournal?: GraphChangeJournalPort;
  /**
   * Test-only deterministic mutation points for snapshot consistency. Production
   * hosts omit this port.
   */
  readonly snapshotProbe?: GraphIncrementalSnapshotProbePort;
}

export interface GraphIncrementalSnapshotProbePort {
  afterPreObserve?(): void | Promise<void>;
  afterInventory?(): void | Promise<void>;
  afterBuild?(): void | Promise<void>;
}

export type GraphProjectArtifactName =
  'canonical-graph' | 'quality' | 'provider-runs' | 'publication';

export interface GraphProjectArtifact {
  readonly name: GraphProjectArtifactName;
  readonly mediaType: 'application/json';
  readonly bytes: Uint8Array;
  readonly digest: { readonly algorithm: 'sha256'; readonly value: string };
}

export interface GraphProjectPublicationRequest {
  readonly generationKey: string;
  readonly artifacts: readonly GraphProjectArtifact[];
  readonly signal?: AbortSignal;
}

export interface GraphProjectPublicationResult {
  readonly status: 'committed' | 'already-current';
  readonly pointer: string;
  readonly artifacts: Readonly<Record<GraphProjectArtifactName, string>>;
}

/** Atomically publishes immutable project artifacts and advances one validated pointer last. */
export interface GraphProjectArtifactStorePort {
  publish(request: GraphProjectPublicationRequest): Promise<GraphProjectPublicationResult>;
}

/**
 * Optional query-result cache. Miss, corruption and unavailability must fall
 * back to live execution without changing query semantics.
 */
export interface GraphQueryCacheStorePort {
  get(keyDigest: WisDigestReference): Promise<GraphQueryCacheEntry | undefined>;
  publish(entry: GraphQueryCacheEntry): Promise<void>;
  invalidate(keyDigests: readonly WisDigestReference[]): Promise<void>;
}
