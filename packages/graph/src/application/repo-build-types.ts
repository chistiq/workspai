import type {
  GraphCanonicalGraph,
  GraphContentStateManifest,
  GraphDiagnostic,
  GraphOntologyProfile,
  GraphProviderInput,
  GraphProviderRunSummary,
  GraphProviderRuntime,
  GraphQualityReport,
  GraphScope,
  GraphUnsupportedZone,
  GraphUnknownZone,
} from '../contracts/index.js';
import type { GraphOmittedSubtree } from '../contracts/inventory-surface.js';
import type { GraphGitWorktreeBaseline, GraphProductHostPorts } from '../ports/index.js';

import type {
  GraphCompositionPolicy,
  GraphCompositionReceipt,
  GraphCompositionSource,
  GraphCompositionTimings,
  NativeGraphSnapshot,
} from './composition-types.js';
import type { GraphInventoryMembershipSnapshot } from './inventory-membership.js';
import type { GraphRepoPhaseTiming } from './phase-metrics.js';

export interface GraphRepoBuildCompositionReuse {
  readonly reusedSources: readonly GraphCompositionSource[];
  readonly providersToRecompute: readonly string[];
}

export interface GraphRepoBuildPolicy {
  readonly network: 'deny' | 'allow';
  readonly redactionProfile: string;
  readonly limits: {
    readonly maxFiles: number;
    readonly maxTotalBytes: number;
    readonly maxFileBytes: number;
    readonly maxProviderReadBytes: number;
    readonly maxDepth: number;
    readonly maxDirectoryEntries: number;
  };
  readonly excludedDirectories: readonly string[];
  readonly sensitiveFiles: 'omit-known';
  readonly composition: GraphCompositionPolicy;
}

export interface GraphRepoBuildRequest {
  readonly root: string;
  readonly scope: GraphScope;
  readonly ontology: GraphOntologyProfile;
  readonly providers: readonly GraphProviderRuntime[];
  readonly policy: GraphRepoBuildPolicy;
  readonly ports: GraphProductHostPorts;
  readonly compositionReuse?: GraphRepoBuildCompositionReuse;
  /**
   * Prior canonical graph plus the proof-carrying composition receipt that
   * bound it. Reuse is allowed only when a freshly admitted semantic receipt
   * matches this receipt independently of live object identity.
   */
  readonly reuseCanonicalBuild?: {
    readonly graph: GraphCanonicalGraph;
    readonly quality?: GraphQualityReport;
    readonly receipt?: GraphCompositionReceipt;
  };
  /**
   * Internal proof from the incremental planner that all inventory leaves and
   * semantic stamps are unchanged. Allows reuse of the receipt-bound graph
   * when bounded stream payloads were deliberately not retained.
   */
  readonly verifiedIncrementalCanonicalReuse?: boolean;
  /** Prior provider statuses to preserve when the planner proves a true no-op. */
  readonly verifiedIncrementalProviderSummaries?: readonly GraphProviderRunSummary[];
  /** Pre-admitted inventory; when set the host file source is not reread. */
  readonly admittedInputs?: readonly GraphProviderInput[];
  /** Materialize the native snapshot when a caller needs a graph object for incremental reuse. */
  readonly materializeNativeSnapshot?: boolean;
  readonly nativeInput?: import('./native-input-configuration.js').GraphNativeInputConfiguration;
  /**
   * Request-scoped Rust structural source batch flag. When omitted, the product
   * boundary reads env once; mid-build env mutation must not affect this call.
   */
  readonly rustStructuralSource?: boolean;
  /**
   * Request-scoped `source.file` native projection flag. When omitted, the
   * product boundary reads env once; providers must not re-read live env.
   */
  /** @deprecated source.file always uses Rust; this flag cannot restore TS projection. */
  readonly rustSourceFileNative?: boolean;
  /** Experimental compact source-edge projection; resolved once per build. */
  readonly rustSourceEdgesNative?: boolean;
  readonly rustCallGraphNative?: boolean;
  /** @deprecated Product identity is Rust-owned for every build; this flag is ignored. */
  readonly rustIdentityNative?: boolean;
  /**
   * Experimental retained Rust source pipeline (analyze→index→identity→compact).
   * Default off. Requires compact source-edge ingest.
   */
  /** @deprecated Source-declarations always runs SP1; false no longer restores TS compute. */
  readonly rustSourcePipelineNative?: boolean;
  readonly sourcePipelineReadConcurrency?: number;
  /**
   * Opt-in Rust repository-routes observation (RRBR/RRBB). Default off.
   */
  readonly rustRepositoryRoutesNative?: boolean;
}

export interface GraphRepoBuildMetrics {
  readonly nativeIdentity?: Readonly<{
    nativeUniqueInputs: number;
    nativeConsumers: number;
    rejectedConsumers: number;
    typescriptFallbackConsumers: number;
    batchCalls: number;
    cacheHits: number;
    /** Scalar compatibility consumers; may hit the legacy memoizer. Not hash count. */
    typescriptScalarResolverConsumers: number;
    readonly typescriptScalarResolverByKind?: Readonly<Record<string, number>>;
    /** Actual legacy identity digest invocations, excluding memoizer hits. */
    readonly typescriptIdentityDigestCalls?: number;
  }>;
  readonly nativeCallGraph?: import('./native-call-graph-telemetry.js').NativeCallGraphCounts;
  readonly nativeSourceEdgeProjection?: readonly Readonly<
    import('./native-source-edge-telemetry.js').NativeSourceEdgeCounts
  >[];
  /** Opt-in SP1 retained pipeline; absent when flag off. */
  readonly nativeSourcePipeline?: import('./native-source-pipeline-telemetry.js').NativeSourcePipelineCounts;
  /** Opt-in Rust repository-routes observation; absent when flag off. */
  readonly nativeRepositoryRoutes?: import('./native-repository-routes-telemetry.js').NativeRepositoryRoutesCounts;
  readonly inputFiles: number;
  readonly inputBytes: number;
  readonly providerFacts: number;
  readonly omittedFiles: number;
  readonly omittedBytes: number;
  readonly omittedFileAccounting?: 'enumerated' | 'unknown-subtrees';
  readonly omittedByteAccounting?: 'measured' | 'unknown-subtrees';
  readonly omittedSubtrees?: readonly GraphOmittedSubtree[];
  readonly durationMs?: number;
  readonly providerMs?: number;
  readonly compositionMs?: number;
  readonly inventoryMs?: number;
  readonly gitObservationMs?: number;
  readonly snapshotMs?: number;
  /** Adapter semantic-stamp collection before the incremental build. */
  readonly preambleMs?: number;
  /** Base content-state manifest built from the prior generation. */
  readonly baseManifestMs?: number;
  /** Semantic-stamp collection inside the incremental build. */
  readonly semanticStampsMs?: number;
  /** Target manifest, shard dependencies, and the final incremental plan. */
  readonly postManifestMs?: number;
  /** Filesystem walk that confirms incremental membership before provider reuse. */
  readonly inventoryWalkMs?: number;
  /** Projected manifest used to choose providers. Zero when the base manifest is reused. */
  readonly projectedManifestMs?: number;
  readonly hashedFiles?: number;
  readonly enumeratedFiles?: number;
  readonly filesRead?: number;
  readonly filesParsed?: number;
  readonly filesExtracted?: number;
  readonly cacheHits?: number;
  readonly cacheMisses?: number;
  readonly phaseTimings?: readonly GraphRepoPhaseTiming[];
  readonly compositionTimings?: GraphCompositionTimings;
  readonly nativeAttempt?: import('./composition-types.js').GraphCompositionNativeAttempt;
  readonly providerTimings?: readonly {
    readonly providerId: string;
    readonly detectionMs: number;
    readonly collectionMs: number;
    readonly factCount: number;
  }[];
  readonly dataMovement?: import('./data-movement.js').GraphDataMovementSnapshot;
  /** End-of-build process snapshot. Not a stage series by itself. */
  readonly memory?: import('./build-memory.js').GraphBuildMemorySnapshot;
  /** Observational RSS/heap snapshots at named stages. Excluded from graph identity. */
  readonly memoryStages?: readonly import('./build-memory.js').GraphBuildMemorySnapshot[];
  /** Maximum RSS observed across recorded stages for this build. Not OS lifetime peak. */
  readonly peakObservedRssBytes?: number;
  /**
   * Process-lifetime peak RSS from the OS. Includes prior work in this process
   * and is not estimated retained bytes.
   */
  readonly processLifetimePeakRssBytes?: number;
  /** Source-declarations Rust structural batch product telemetry when the batch path ran. */
  readonly sourceDeclarationsStructuralBatch?: import('./structural-source-batch-product-telemetry.js').SourceDeclarationsStructuralBatchProductSnapshot;
}

export interface GraphRepoBuildQuality {
  readonly graph?: GraphQualityReport;
  readonly unknownZones: readonly GraphUnknownZone[];
  readonly unsupportedZones: readonly GraphUnsupportedZone[];
  readonly omittedSubtrees?: readonly GraphOmittedSubtree[];
  readonly providerFailures: readonly { readonly providerId: string; readonly code: string }[];
}

export interface GraphRepoBuildResult {
  readonly status: 'complete' | 'partial' | 'failed' | 'cancelled';
  readonly graph?: GraphCanonicalGraph;
  readonly quality: GraphRepoBuildQuality;
  readonly providers: readonly GraphProviderRunSummary[];
  readonly diagnostics: readonly GraphDiagnostic[];
  readonly metrics: GraphRepoBuildMetrics;
  readonly compositionSources?: readonly GraphCompositionSource[];
  /**
   * Counts and digests for a native snapshot build. Fact arrays stay out of
   * this result so the caller can release the provider batches.
   */
  readonly sourceSummaries?: readonly {
    readonly providerId: string;
    readonly providerVersion: string;
    readonly batchId: string;
    readonly factCount: number;
    readonly inputDigest: string;
    readonly unknownZoneCount: number;
    readonly unsupportedZoneCount: number;
  }[];
  /**
   * Proof-carrying receipt that binds the published graph and quality report
   * to admitted provider batches. Reuse without this receipt is forbidden.
   */
  readonly compositionReceipt?: GraphCompositionReceipt;
  readonly nativeSnapshot?: NativeGraphSnapshot;
  /**
   * Admitted inventory leaves for in-process incremental rebuild. Omitted from
   * portable CLI output so host paths and file bytes are not published.
   */
  readonly admittedInputs?: readonly GraphProviderInput[];
  /**
   * Versioned Git worktree receipt for in-process incremental skip-reread.
   * Omitted from portable CLI output so host paths are not published.
   */
  readonly gitBaseline?: GraphGitWorktreeBaseline;
  /**
   * Filesystem membership observed for this generation. Git is never the sole
   * authority for added or removed inventory members.
   */
  readonly inventoryMembership?: GraphInventoryMembershipSnapshot;
  /**
   * In-process content-state manifest for a later incremental rebuild. It is
   * not part of the published graph digest. Portable CLI output must omit it.
   */
  readonly contentStateManifest?: GraphContentStateManifest;
}
