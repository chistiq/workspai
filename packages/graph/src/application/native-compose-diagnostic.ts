/** Env-gated composition diagnostic (not product admission or receipt). */
export const RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA = 'workspai.graph.native-compose-diagnostic.v2';
import type {
  ProviderPullPhaseMs,
  ProviderPullSlowPhase,
} from './provider-stream-pull-telemetry.js';
import { PROVIDER_PULL_SLOW_PHASES } from './provider-stream-pull-telemetry.js';
import type { SharedMatrixSourceAnalysisStats } from '../contracts/shared-source-analysis.js';

export type ProviderSlowPullSample = Readonly<{
  providerId: string;
  pullOrdinal: number;
  pullMs: number;
  phase: ProviderPullSlowPhase;
  /** Exclusive phase wall times within this pull sample, when recorded. */
  phaseMs?: ProviderPullPhaseMs;
}>;

export const NATIVE_COMPOSE_DIAG_SLOW_PULL_SAMPLE_MAX = 8;
export const NATIVE_COMPOSE_DIAGNOSTIC_SCHEMA = 'workspai.graph.native-compose-diagnostic.v5';
export const NATIVE_COMPOSE_DIAG_STDERR_PREFIX = 'WORKSPAI_GRAPH_COMPOSE_DIAG=';
export const NATIVE_COMPOSE_DIAG_MAX_BYTES = 32_768;

export type NativeComposeDiagnosticNodeBuckets = Readonly<{
  providerExtractionPullMs: number;
  generationTransitionMs: number;
  partitionRoutingMs: number;
  stabilityDigestMs: number;
  metadataBookkeepingMs: number;
  residentStateMutationMs: number;
  admissionMarkGraphFactAdmittedMs: number;
  trustedObservationMs: number;
  fingerprintMs: number;
  compactEncodeMs: number;
  spillJournalMs: number;
  wireAckMs: number;
  membershipMs: number;
  cloneFreezeMs: number;
  receiptCoverageMs: number;
  streamDispatchMs: number;
  unattributedRemainderMs: number;
}>;

export type NativeComposeDiagnosticRustBuckets = Readonly<{
  wireDecodeIngestMs: number;
  membershipValidationMs: number;
  prepareMs: number;
  overlayApplyMs: number;
  affectedSetClosureMs: number;
  identityGroupCalculationMs: number;
  digestMs: number;
  edgeConstructionMs: number;
  snapshotEncodeMs: number;
  snapshotIoPublicationMs: number;
  receiptSerializationMs: number;
  protocolAckMs: number;
  inputViewBuildMs: number;
  residentCommitBookkeepingMs: number;
  factDigestMaintenanceMs: number;
  packedHashRssMs: number;
  stateFinalizeMs: number;
  responseCacheMs: number;
  unattributedRemainderMs: number;
  rustBuildWallMs: number;
}>;

export type NativeComposeDiagnosticOrchestrationBuckets = Readonly<{
  sessionAcquireMs: number;
  beginBuildMs: number;
  partitionTailMs: number;
  streamCompletionMs: number;
  nativeCommitWaitMs: number;
  postCommitBindingMs: number;
}>;

export type ProviderStreamPullProviderDiagnostic = Readonly<{
  providerId: string;
  pullWallMs: number;
  maxPullMs: number;
  p95PullMs: number;
  yieldCount: number;
  partitionCount: number;
  factCount: number;
  inputOccurrences: number;
  reportedInputBytes: number;
  maxConsumerResumeGapMs: number;
  p95ConsumerResumeGapMs: number;
}>;

export type DiagnosticDominantBucket = Readonly<{
  key: string;
  ms: number;
  shareOfKnownMs: number;
}>;

export type ProviderPullDominant = DiagnosticDominantBucket & Readonly<{ providerId: string }>;

export type NativeComposeDiagnosticCompositionScope = Readonly<{
  productCompositionWallMs: number;
  attributedCompositionMs: number;
  unattributedCompositionMs: number;
  attributedCompositionPct: number;
  nativeCommitHostResidualMs: number;
  rustShareOfCommitWait: number | null;
}>;

export type NativeComposeDiagnosticRecord = Readonly<{
  schema: typeof NATIVE_COMPOSE_DIAGNOSTIC_SCHEMA;
  binaryDigest: string;
  buildSequence: number;
  snapshotDigest: string;
  timedRegionMs: number;
  node: NativeComposeDiagnosticNodeBuckets & {
    providerStreamHandleMs: number;
    providerStreamPullMs: number;
  };
  rust: NativeComposeDiagnosticRustBuckets;
  orchestration: NativeComposeDiagnosticOrchestrationBuckets;
  providerPullByProvider: readonly ProviderStreamPullProviderDiagnostic[];
  dominantProviderPull?: ProviderPullDominant;
  compositionScope?: NativeComposeDiagnosticCompositionScope;
  slowPullSamples?: readonly ProviderSlowPullSample[];
  /** Aggregated exclusive pull-phase ms across all providers (when phaseMs recorded). */
  providerPullPhaseMs?: ProviderPullPhaseMs;
  sharedSourceAnalysis?: SharedMatrixSourceAnalysisStats;
}>;

export type RustComposeDiagnosticEnvelope = Readonly<{
  schema: string;
  binaryDigest: string;
  buildSequence: number;
  snapshotDigest: string;
  timedRegionMs: number;
  rust: NativeComposeDiagnosticRustBuckets;
}>;

export type ComposeDiagnosticValidationProblem = 'malformed' | 'missing' | 'duplicate' | 'mismatch';

export function nativeComposeDiagnosticEnabledForSession(): boolean {
  return process.env.WORKSPAI_GRAPH_COMPOSE_DIAG === '1';
}

const HANDLE_BUCKET_KEYS: readonly (keyof NativeComposeDiagnosticNodeBuckets)[] = [
  'generationTransitionMs',
  'partitionRoutingMs',
  'stabilityDigestMs',
  'metadataBookkeepingMs',
  'residentStateMutationMs',
  'admissionMarkGraphFactAdmittedMs',
  'cloneFreezeMs',
  'trustedObservationMs',
  'fingerprintMs',
  'compactEncodeMs',
  'spillJournalMs',
  'wireAckMs',
  'membershipMs',
  'receiptCoverageMs',
  'streamDispatchMs',
];

const RUST_KNOWN_BUCKET_KEYS: readonly (keyof Omit<
  NativeComposeDiagnosticRustBuckets,
  'unattributedRemainderMs' | 'rustBuildWallMs'
>)[] = [
  'wireDecodeIngestMs',
  'membershipValidationMs',
  'prepareMs',
  'overlayApplyMs',
  'affectedSetClosureMs',
  'identityGroupCalculationMs',
  'digestMs',
  'edgeConstructionMs',
  'snapshotEncodeMs',
  'snapshotIoPublicationMs',
  'receiptSerializationMs',
  'protocolAckMs',
  'inputViewBuildMs',
  'residentCommitBookkeepingMs',
  'factDigestMaintenanceMs',
  'packedHashRssMs',
  'stateFinalizeMs',
  'responseCacheMs',
];

export function sumKnownNodeHandleMs(node: NativeComposeDiagnosticRecord['node']): number {
  return HANDLE_BUCKET_KEYS.reduce((total, key) => total + node[key], 0);
}

export function sumKnownRustBucketMs(rust: NativeComposeDiagnosticRustBuckets): number {
  return RUST_KNOWN_BUCKET_KEYS.reduce((total, key) => total + rust[key], 0);
}

export function sumKnownOrchestrationMs(
  orchestration: NativeComposeDiagnosticOrchestrationBuckets
): number {
  return (
    orchestration.sessionAcquireMs +
    orchestration.beginBuildMs +
    orchestration.partitionTailMs +
    orchestration.streamCompletionMs +
    orchestration.nativeCommitWaitMs +
    orchestration.postCommitBindingMs
  );
}

/** Product-level attribution: pull + handle + orchestration (Rust wall lives inside nativeCommitWaitMs). */
export function sumCompositionCoreAttributedMs(diag: NativeComposeDiagnosticRecord): number {
  return (
    diag.node.providerStreamPullMs +
    diag.node.providerStreamHandleMs +
    sumKnownOrchestrationMs(diag.orchestration)
  );
}

export function attachProductCompositionScope(
  record: NativeComposeDiagnosticRecord,
  productCompositionWallMs: number
): NativeComposeDiagnosticRecord {
  if (!Number.isFinite(productCompositionWallMs) || productCompositionWallMs <= 0) {
    return record;
  }
  const attributedCompositionMs = sumCompositionCoreAttributedMs(record);
  const unattributedCompositionMs = Math.max(0, productCompositionWallMs - attributedCompositionMs);
  const commitWaitMs = record.orchestration.nativeCommitWaitMs;
  const rustWallMs = record.rust.rustBuildWallMs;
  const nativeCommitHostResidualMs = Math.max(0, commitWaitMs - rustWallMs);
  const rustShareOfCommitWait = commitWaitMs > 0 ? rustWallMs / commitWaitMs : null;
  return Object.freeze({
    ...record,
    compositionScope: Object.freeze({
      productCompositionWallMs,
      attributedCompositionMs,
      unattributedCompositionMs,
      attributedCompositionPct: attributedCompositionMs / productCompositionWallMs,
      nativeCommitHostResidualMs,
      rustShareOfCommitWait,
    }),
  });
}

function percentile95(values: readonly number[]): number {
  const ordered = [...values].filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (ordered.length === 0) return 0;
  const index = Math.min(ordered.length - 1, Math.max(0, Math.ceil(0.95 * ordered.length) - 1));
  return ordered[index] ?? 0;
}

/** Buckets recorded in OpenBot diagnostic artifacts (subset of handle keys). */
export const NODE_DIAG_ARTIFACT_BUCKET_KEYS = [
  'generationTransitionMs',
  'partitionRoutingMs',
  'trustedObservationMs',
  'fingerprintMs',
  'stabilityDigestMs',
  'compactEncodeMs',
  'spillJournalMs',
  'wireAckMs',
  'membershipMs',
  'metadataBookkeepingMs',
  'residentStateMutationMs',
  'cloneFreezeMs',
  'receiptCoverageMs',
  'streamDispatchMs',
] as const satisfies readonly (keyof NativeComposeDiagnosticNodeBuckets)[];

export const RUST_DIAG_ARTIFACT_BUCKET_KEYS = [
  'wireDecodeIngestMs',
  'membershipValidationMs',
  'inputViewBuildMs',
  'residentCommitBookkeepingMs',
  'affectedSetClosureMs',
  'identityGroupCalculationMs',
  'factDigestMaintenanceMs',
  'edgeConstructionMs',
  'snapshotEncodeMs',
  'snapshotIoPublicationMs',
  'packedHashRssMs',
  'receiptSerializationMs',
  'overlayApplyMs',
  'stateFinalizeMs',
  'protocolAckMs',
] as const satisfies readonly (keyof NativeComposeDiagnosticRustBuckets)[];

export type NodeDiagArtifactBuckets = Readonly<
  Record<(typeof NODE_DIAG_ARTIFACT_BUCKET_KEYS)[number], number>
>;

export type RustDiagArtifactBuckets = Readonly<
  Record<(typeof RUST_DIAG_ARTIFACT_BUCKET_KEYS)[number], number>
>;

export function pickNodeDiagArtifactBuckets(
  node: NativeComposeDiagnosticRecord['node']
): NodeDiagArtifactBuckets {
  const picked = {} as Record<(typeof NODE_DIAG_ARTIFACT_BUCKET_KEYS)[number], number>;
  for (const key of NODE_DIAG_ARTIFACT_BUCKET_KEYS) {
    picked[key] = node[key];
  }
  return Object.freeze(picked);
}

export function pickRustDiagArtifactBuckets(
  rust: NativeComposeDiagnosticRustBuckets
): RustDiagArtifactBuckets {
  const picked = {} as Record<(typeof RUST_DIAG_ARTIFACT_BUCKET_KEYS)[number], number>;
  for (const key of RUST_DIAG_ARTIFACT_BUCKET_KEYS) {
    picked[key] = rust[key];
  }
  return Object.freeze(picked);
}

export function dominantDiagnosticBucket(
  buckets: Readonly<Record<string, number>>,
  knownTotalMs: number
): DiagnosticDominantBucket | undefined {
  let bestKey = '';
  let bestMs = 0;
  for (const [key, value] of Object.entries(buckets)) {
    if (!Number.isFinite(value) || value <= bestMs) continue;
    bestKey = key;
    bestMs = value;
  }
  if (!bestKey || bestMs <= 0 || !Number.isFinite(knownTotalMs) || knownTotalMs <= 0) {
    return undefined;
  }
  return Object.freeze({
    key: bestKey,
    ms: bestMs,
    shareOfKnownMs: bestMs / knownTotalMs,
  });
}

export function dominantNodeHandleBucket(
  node: NativeComposeDiagnosticRecord['node']
): DiagnosticDominantBucket | undefined {
  const buckets: Record<string, number> = {};
  for (const key of HANDLE_BUCKET_KEYS) {
    buckets[key] = node[key];
  }
  return dominantDiagnosticBucket(buckets, sumKnownNodeHandleMs(node));
}

export function dominantRustKnownBucket(
  rust: NativeComposeDiagnosticRustBuckets
): DiagnosticDominantBucket | undefined {
  const buckets: Record<string, number> = {};
  for (const key of RUST_KNOWN_BUCKET_KEYS) {
    buckets[key] = rust[key];
  }
  return dominantDiagnosticBucket(buckets, sumKnownRustBucketMs(rust));
}

export type ComposeDiagnosticAccountingSample = Readonly<{
  knownNodeMs: number;
  nodeRemainderMs: number;
  nodeRemainderPct: number | null;
  nodeKnownCoveragePct: number | null;
  nodeBuckets: NodeDiagArtifactBuckets;
  dominantNodeBucket: DiagnosticDominantBucket | undefined;
  dominantNodeHandleBucket: DiagnosticDominantBucket | undefined;
  rustBuildWallMs: number;
  knownRustMs: number;
  rustRemainderMs: number;
  rustRemainderPct: number | null;
  rustKnownCoveragePct: number | null;
  rustBuckets: RustDiagArtifactBuckets;
  dominantRustBucket: DiagnosticDominantBucket | undefined;
  dominantRustReportedBucket: DiagnosticDominantBucket | undefined;
  timedRegionMs: number;
  providerStreamHandleMs: number;
  providerStreamPullMs: number;
  orchestration: NativeComposeDiagnosticOrchestrationBuckets;
  providerPullByProvider: readonly ProviderStreamPullProviderDiagnostic[];
  dominantProviderPull?: ProviderPullDominant;
  compositionScope?: NativeComposeDiagnosticCompositionScope;
  slowPullSamples?: readonly ProviderSlowPullSample[];
  providerPullPhaseMs?: ProviderPullPhaseMs;
  sharedSourceAnalysis?: SharedMatrixSourceAnalysisStats;
}>;

export function buildComposeDiagnosticAccountingSample(
  diag: NativeComposeDiagnosticRecord
): ComposeDiagnosticAccountingSample {
  const node = diag.node;
  const rust = diag.rust;
  const handle = node.providerStreamHandleMs;
  const knownNodeMs = sumKnownNodeHandleMs(node);
  const nodeRemainderMs = node.unattributedRemainderMs;
  const rustWallMs = rust.rustBuildWallMs;
  const knownRustMs = sumKnownRustBucketMs(rust);
  const rustRemainderMs = rust.unattributedRemainderMs;
  const nodeBuckets = pickNodeDiagArtifactBuckets(node);
  const rustBuckets = pickRustDiagArtifactBuckets(rust);
  const nodeArtifactKnown = NODE_DIAG_ARTIFACT_BUCKET_KEYS.reduce(
    (total, key) => total + nodeBuckets[key],
    0
  );
  const rustArtifactKnown = RUST_DIAG_ARTIFACT_BUCKET_KEYS.reduce(
    (total, key) => total + rustBuckets[key],
    0
  );
  return Object.freeze({
    knownNodeMs,
    nodeRemainderMs,
    nodeRemainderPct: handle > 0 ? nodeRemainderMs / handle : null,
    nodeKnownCoveragePct: handle > 0 ? knownNodeMs / handle : null,
    nodeBuckets,
    dominantNodeBucket: dominantDiagnosticBucket(nodeBuckets, nodeArtifactKnown),
    dominantNodeHandleBucket: dominantNodeHandleBucket(node),
    rustBuildWallMs: rustWallMs,
    knownRustMs,
    rustRemainderMs,
    rustRemainderPct: rustWallMs > 0 ? rustRemainderMs / rustWallMs : null,
    rustKnownCoveragePct: rustWallMs > 0 ? knownRustMs / rustWallMs : null,
    rustBuckets,
    dominantRustBucket: dominantRustKnownBucket(rust),
    dominantRustReportedBucket: dominantDiagnosticBucket(rustBuckets, rustArtifactKnown),
    timedRegionMs: diag.timedRegionMs,
    providerStreamHandleMs: handle,
    providerStreamPullMs: node.providerStreamPullMs,
    orchestration: diag.orchestration,
    providerPullByProvider: diag.providerPullByProvider,
    dominantProviderPull: diag.dominantProviderPull,
    compositionScope: diag.compositionScope,
    slowPullSamples: diag.slowPullSamples,
    providerPullPhaseMs: diag.providerPullPhaseMs,
    sharedSourceAnalysis: diag.sharedSourceAnalysis,
  });
}

type NodeBucketKey = keyof NativeComposeDiagnosticNodeBuckets;

type MutableNodeBuckets = { -readonly [K in keyof NativeComposeDiagnosticNodeBuckets]: number };
type MutableOrchestrationBuckets = {
  -readonly [K in keyof NativeComposeDiagnosticOrchestrationBuckets]: number;
};

function emptyNodeBuckets(): MutableNodeBuckets {
  return {
    providerExtractionPullMs: 0,
    generationTransitionMs: 0,
    partitionRoutingMs: 0,
    stabilityDigestMs: 0,
    metadataBookkeepingMs: 0,
    residentStateMutationMs: 0,
    admissionMarkGraphFactAdmittedMs: 0,
    trustedObservationMs: 0,
    fingerprintMs: 0,
    compactEncodeMs: 0,
    spillJournalMs: 0,
    wireAckMs: 0,
    membershipMs: 0,
    cloneFreezeMs: 0,
    receiptCoverageMs: 0,
    streamDispatchMs: 0,
    unattributedRemainderMs: 0,
  };
}

type OrchestrationBucketKey = keyof NativeComposeDiagnosticOrchestrationBuckets;

export type NativeComposeDiagnosticHandleScope = Readonly<{
  startedAt: number;
  bucketSnapshot: NativeComposeDiagnosticNodeBuckets;
}>;

type MutableProviderPull = {
  pullWallMs: number;
  pullSamplesMs: number[];
  yieldCount: number;
  partitionCount: number;
  factCount: number;
  inputOccurrences: number;
  reportedInputBytes: number;
  consumerResumeGapMs: number[];
};

function emptyOrchestration(): MutableOrchestrationBuckets {
  return {
    sessionAcquireMs: 0,
    beginBuildMs: 0,
    partitionTailMs: 0,
    streamCompletionMs: 0,
    nativeCommitWaitMs: 0,
    postCommitBindingMs: 0,
  };
}

export class NativeComposeDiagnosticBuild {
  private buckets: MutableNodeBuckets = emptyNodeBuckets();
  private orchestration: MutableOrchestrationBuckets = emptyOrchestration();
  private readonly providerPull = new Map<string, MutableProviderPull>();
  private readonly slowPullSamples: ProviderSlowPullSample[] = [];
  private readonly pullPhaseTotals = new Map<ProviderPullSlowPhase, number>();
  private handleWallMs = 0;
  private timedRegionMs = 0;
  private handleDepth = 0;
  private lastYieldCompletedAtByProvider = new Map<string, number>();

  resetForBuild(): void {
    const fresh = emptyNodeBuckets();
    for (const key of Object.keys(fresh) as NodeBucketKey[]) {
      (this.buckets as Record<NodeBucketKey, number>)[key] = 0;
    }
    Object.assign(this.orchestration, emptyOrchestration());
    this.providerPull.clear();
    this.slowPullSamples.length = 0;
    this.pullPhaseTotals.clear();
    this.lastYieldCompletedAtByProvider.clear();
    this.handleWallMs = 0;
    this.timedRegionMs = 0;
    this.handleDepth = 0;
  }

  recordProviderConsumerResumeGap(providerId: string, gapMs: number): void {
    if (!providerId || !Number.isFinite(gapMs) || gapMs <= 0) return;
    const entry = this.providerPull.get(providerId);
    if (!entry) return;
    entry.consumerResumeGapMs.push(gapMs);
  }

  recordProviderPull(
    providerId: string,
    pullWallMs: number,
    phase: ProviderPullSlowPhase = 'other',
    phaseMs?: ProviderPullPhaseMs
  ): void {
    if (!providerId || !Number.isFinite(pullWallMs) || pullWallMs <= 0) return;
    this.addPullMs(pullWallMs);
    const entry = this.providerPull.get(providerId) ?? {
      pullWallMs: 0,
      pullSamplesMs: [],
      yieldCount: 0,
      partitionCount: 0,
      factCount: 0,
      inputOccurrences: 0,
      reportedInputBytes: 0,
      consumerResumeGapMs: [],
    };
    entry.pullWallMs += pullWallMs;
    entry.pullSamplesMs.push(pullWallMs);
    entry.yieldCount += 1;
    this.providerPull.set(providerId, entry);
    this.accumulatePullPhaseMs(phaseMs);
    this.noteSlowPullSample({
      providerId,
      pullOrdinal: entry.yieldCount,
      pullMs: pullWallMs,
      phase,
      ...(phaseMs && Object.keys(phaseMs).length > 0 ? { phaseMs } : {}),
    });
  }

  private accumulatePullPhaseMs(phaseMs?: ProviderPullPhaseMs): void {
    if (!phaseMs) return;
    for (const phase of PROVIDER_PULL_SLOW_PHASES) {
      const ms = phaseMs[phase];
      if (typeof ms !== 'number' || !(ms > 0)) continue;
      this.pullPhaseTotals.set(phase, (this.pullPhaseTotals.get(phase) ?? 0) + ms);
    }
  }

  private noteSlowPullSample(sample: ProviderSlowPullSample): void {
    this.slowPullSamples.push(Object.freeze({ ...sample }));
    this.slowPullSamples.sort((left, right) => right.pullMs - left.pullMs);
    if (this.slowPullSamples.length > NATIVE_COMPOSE_DIAG_SLOW_PULL_SAMPLE_MAX) {
      this.slowPullSamples.length = NATIVE_COMPOSE_DIAG_SLOW_PULL_SAMPLE_MAX;
    }
  }

  noteProviderYieldBatch(input: {
    readonly providerId: string;
    readonly partitionCount: number;
    readonly factCount: number;
    readonly inputOccurrences: number;
    readonly reportedInputBytes: number;
  }): void {
    const entry = this.providerPull.get(input.providerId);
    if (!entry) return;
    entry.partitionCount += input.partitionCount;
    entry.factCount += input.factCount;
    entry.inputOccurrences += input.inputOccurrences;
    entry.reportedInputBytes += input.reportedInputBytes;
  }

  noteProviderYieldCompleted(providerId: string): void {
    if (!providerId) return;
    this.lastYieldCompletedAtByProvider.set(providerId, performance.now());
  }

  lastYieldCompletedAt(providerId: string): number | undefined {
    return this.lastYieldCompletedAtByProvider.get(providerId);
  }

  providerPullGapBeforeNext(providerId: string): number | undefined {
    const last = this.lastYieldCompletedAtByProvider.get(providerId);
    if (last === undefined) return undefined;
    return performance.now() - last;
  }

  addPullMs(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.buckets.providerExtractionPullMs += ms;
  }

  addOrchestrationMs(key: OrchestrationBucketKey, ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.orchestration[key] += ms;
    this.timedRegionMs += ms;
  }

  async timeOrchestrationAsync<T>(key: OrchestrationBucketKey, run: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await run();
    } finally {
      this.addOrchestrationMs(key, performance.now() - started);
    }
  }

  timeOrchestration<T>(key: OrchestrationBucketKey, run: () => T): T {
    const started = performance.now();
    try {
      return run();
    } finally {
      this.addOrchestrationMs(key, performance.now() - started);
    }
  }

  beginHandle(): NativeComposeDiagnosticHandleScope {
    this.handleDepth += 1;
    return Object.freeze({
      startedAt: performance.now(),
      bucketSnapshot: Object.freeze({ ...this.buckets }),
    });
  }

  endHandle(scope: NativeComposeDiagnosticHandleScope): void {
    this.handleDepth = Math.max(0, this.handleDepth - 1);
    const wall = performance.now() - scope.startedAt;
    this.handleWallMs += wall;
    let attributed = 0;
    for (const key of HANDLE_BUCKET_KEYS) {
      attributed += this.buckets[key] - scope.bucketSnapshot[key];
    }
    this.buckets.unattributedRemainderMs += Math.max(0, wall - attributed);
  }

  addBucketMs(key: NodeBucketKey, ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0 || this.handleDepth <= 0) return;
    (this.buckets as Record<NodeBucketKey, number>)[key] += ms;
  }

  timeExclusive<T>(key: NodeBucketKey, run: () => T): T {
    const started = performance.now();
    try {
      return run();
    } finally {
      const elapsed = performance.now() - started;
      this.timedRegionMs += elapsed;
      if (this.handleDepth > 0) {
        this.addBucketMs(key, elapsed);
      }
    }
  }

  async timeExclusiveAsync<T>(key: NodeBucketKey, run: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await run();
    } finally {
      const elapsed = performance.now() - started;
      this.timedRegionMs += elapsed;
      if (this.handleDepth > 0) {
        this.addBucketMs(key, elapsed);
      }
    }
  }

  finishRecord(input: {
    binaryDigest: string;
    buildSequence: number;
    snapshotDigest: string;
    rustTimedRegionMs: number;
    rust: NativeComposeDiagnosticRustBuckets;
    sharedSourceAnalysis?: SharedMatrixSourceAnalysisStats;
  }): NativeComposeDiagnosticRecord {
    const providerPullByProvider = [...this.providerPull.entries()]
      .map(([providerId, stats]) => {
        const maxConsumerResumeGapMs =
          stats.consumerResumeGapMs.length > 0 ? Math.max(...stats.consumerResumeGapMs) : 0;
        const maxPullMs = stats.pullSamplesMs.length > 0 ? Math.max(...stats.pullSamplesMs) : 0;
        return Object.freeze({
          providerId,
          pullWallMs: Math.round(stats.pullWallMs * 1000) / 1000,
          maxPullMs: Math.round(maxPullMs * 1000) / 1000,
          p95PullMs: Math.round(percentile95(stats.pullSamplesMs) * 1000) / 1000,
          yieldCount: stats.yieldCount,
          partitionCount: stats.partitionCount,
          factCount: stats.factCount,
          inputOccurrences: stats.inputOccurrences,
          reportedInputBytes: stats.reportedInputBytes,
          maxConsumerResumeGapMs: Math.round(maxConsumerResumeGapMs * 1000) / 1000,
          p95ConsumerResumeGapMs: Math.round(percentile95(stats.consumerResumeGapMs) * 1000) / 1000,
        });
      })
      .sort((left, right) => right.pullWallMs - left.pullWallMs);
    const totalPull = providerPullByProvider.reduce((sum, row) => sum + row.pullWallMs, 0);
    const top = providerPullByProvider[0];
    const dominantProviderPull =
      top && totalPull > 0
        ? Object.freeze({
            providerId: top.providerId,
            key: top.providerId,
            ms: top.pullWallMs,
            shareOfKnownMs: top.pullWallMs / totalPull,
          })
        : undefined;
    const slowPullSamples =
      this.slowPullSamples.length > 0 ? Object.freeze([...this.slowPullSamples]) : undefined;
    const providerPullPhaseMs = freezePullPhaseTotals(this.pullPhaseTotals);
    return Object.freeze({
      schema: NATIVE_COMPOSE_DIAGNOSTIC_SCHEMA,
      binaryDigest: input.binaryDigest,
      buildSequence: input.buildSequence,
      snapshotDigest: input.snapshotDigest,
      timedRegionMs: Math.round((this.timedRegionMs + input.rustTimedRegionMs) * 1000) / 1000,
      node: Object.freeze({
        ...this.buckets,
        providerStreamPullMs: this.buckets.providerExtractionPullMs,
        providerStreamHandleMs: this.handleWallMs,
      }),
      rust: Object.freeze(input.rust),
      orchestration: Object.freeze({ ...this.orchestration }),
      providerPullByProvider: Object.freeze(providerPullByProvider),
      ...(dominantProviderPull ? { dominantProviderPull } : {}),
      ...(slowPullSamples ? { slowPullSamples } : {}),
      ...(providerPullPhaseMs ? { providerPullPhaseMs } : {}),
      ...(input.sharedSourceAnalysis ? { sharedSourceAnalysis: input.sharedSourceAnalysis } : {}),
    });
  }
}

function freezePullPhaseTotals(
  source: ReadonlyMap<ProviderPullSlowPhase, number>
): ProviderPullPhaseMs | undefined {
  const totals: Partial<Record<ProviderPullSlowPhase, number>> = {};
  let any = false;
  for (const phase of PROVIDER_PULL_SLOW_PHASES) {
    const ms = source.get(phase) ?? 0;
    if (!(ms > 0)) continue;
    totals[phase] = Math.round(ms * 1000) / 1000;
    any = true;
  }
  return any ? Object.freeze(totals) : undefined;
}

function readMsField(rust: Record<string, unknown>, key: string): number {
  const value = Number(rust[key]);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseRustEnvelopeBody(body: unknown): RustComposeDiagnosticEnvelope | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  if (record.schema !== RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA) return undefined;
  if (typeof record.binaryDigest !== 'string' || record.binaryDigest.length === 0) return undefined;
  if (typeof record.buildSequence !== 'number' || !Number.isFinite(record.buildSequence)) {
    return undefined;
  }
  if (typeof record.snapshotDigest !== 'string') return undefined;
  if (typeof record.timedRegionMs !== 'number' || !Number.isFinite(record.timedRegionMs)) {
    return undefined;
  }
  const rustRaw = record.rust;
  if (!rustRaw || typeof rustRaw !== 'object') return undefined;
  const rust = rustRaw as Record<string, unknown>;
  const rustBuildWallMs = Number(rust.rustBuildWallMs);
  if (!Number.isFinite(rustBuildWallMs) || rustBuildWallMs < 0) return undefined;
  const buckets: NativeComposeDiagnosticRustBuckets = {
    wireDecodeIngestMs: readMsField(rust, 'wireDecodeIngestMs'),
    membershipValidationMs: readMsField(rust, 'membershipValidationMs'),
    prepareMs: readMsField(rust, 'prepareMs'),
    overlayApplyMs: readMsField(rust, 'overlayApplyMs'),
    affectedSetClosureMs: readMsField(rust, 'affectedSetClosureMs'),
    identityGroupCalculationMs: readMsField(rust, 'identityGroupCalculationMs'),
    digestMs: readMsField(rust, 'digestMs'),
    edgeConstructionMs: readMsField(rust, 'edgeConstructionMs'),
    snapshotEncodeMs: readMsField(rust, 'snapshotEncodeMs'),
    snapshotIoPublicationMs: readMsField(rust, 'snapshotIoPublicationMs'),
    receiptSerializationMs: readMsField(rust, 'receiptSerializationMs'),
    protocolAckMs: readMsField(rust, 'protocolAckMs'),
    inputViewBuildMs: readMsField(rust, 'inputViewBuildMs'),
    residentCommitBookkeepingMs: readMsField(rust, 'residentCommitBookkeepingMs'),
    factDigestMaintenanceMs: readMsField(rust, 'factDigestMaintenanceMs'),
    packedHashRssMs: readMsField(rust, 'packedHashRssMs'),
    stateFinalizeMs: readMsField(rust, 'stateFinalizeMs'),
    responseCacheMs: readMsField(rust, 'responseCacheMs'),
    unattributedRemainderMs: readMsField(rust, 'unattributedRemainderMs'),
    rustBuildWallMs,
  };
  return Object.freeze({
    schema: RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA,
    binaryDigest: record.binaryDigest,
    buildSequence: record.buildSequence,
    snapshotDigest: record.snapshotDigest,
    timedRegionMs: record.timedRegionMs,
    rust: Object.freeze(buckets),
  });
}

export function parseRustComposeDiagnosticLine(
  line: string
): RustComposeDiagnosticEnvelope | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith(NATIVE_COMPOSE_DIAG_STDERR_PREFIX)) return undefined;
  const json = trimmed.slice(NATIVE_COMPOSE_DIAG_STDERR_PREFIX.length);
  if (json.length > NATIVE_COMPOSE_DIAG_MAX_BYTES) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(json);
  } catch {
    return undefined;
  }
  return parseRustEnvelopeBody(body);
}

export function validateRustComposeDiagnosticStderr(
  stderr: string,
  expected: {
    readonly binaryDigest: string;
    readonly buildSequence: number;
    readonly snapshotDigest: string;
  }
):
  | { readonly ok: true; readonly envelope: RustComposeDiagnosticEnvelope }
  | {
      readonly ok: false;
      readonly problem: ComposeDiagnosticValidationProblem;
    } {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(NATIVE_COMPOSE_DIAG_STDERR_PREFIX));
  const parsedForSequence = lines
    .map((line) => parseRustComposeDiagnosticLine(line))
    .filter((entry): entry is RustComposeDiagnosticEnvelope => entry !== undefined)
    .filter((entry) => entry.buildSequence === expected.buildSequence);
  if (parsedForSequence.length === 0) return { ok: false, problem: 'missing' };
  if (parsedForSequence.length > 1) return { ok: false, problem: 'duplicate' };
  const envelope = parsedForSequence[0]!;
  if (envelope.schema !== RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA)
    return { ok: false, problem: 'mismatch' };
  if (envelope.binaryDigest !== expected.binaryDigest) return { ok: false, problem: 'mismatch' };
  if (envelope.snapshotDigest !== expected.snapshotDigest)
    return { ok: false, problem: 'mismatch' };
  return { ok: true, envelope };
}

export function serializeComposeDiagnosticRecord(record: NativeComposeDiagnosticRecord): string {
  const json = JSON.stringify(record);
  if (json.length > NATIVE_COMPOSE_DIAG_MAX_BYTES) {
    throw new Error('compose-diagnostic-limit');
  }
  return json;
}
