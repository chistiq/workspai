import { writeFileSync, writeSync } from 'node:fs';

import type { StructuralSourceRustBatchTelemetry } from './structural-source-native-prepare.js';

export const SOURCE_DECLARATIONS_PREPARE_BUCKETS = [
  'inputReadCacheLookup',
  'matrixDecode',
  'syntaxCacheLookup',
  'syntaxCacheComputeOverhead',
  'structuralBatchEnqueue',
  'structuralBatchChunkPlan',
  'structuralBatchRequestEncode',
  'structuralBatchWasmAlloc',
  'structuralBatchWasmAnalyze',
  'structuralBatchRejectedAttempt',
  'structuralBatchResponseCopy',
  'structuralBatchResponseDecode',
  'structuralBatchCacheStore',
  'structuralBatchDeferredReplay',
  'structuralBatchChunkLocalFinalize',
  'structuralBatchDeferredEnqueue',
  'structuralNativeIrConversion',
  'structuralBatchFallback',
  'structuralMasking',
  'declarationExtraction',
  'exportParsing',
  'callSiteScanning',
  'generatedSourceDetection',
  'pythonMetadata',
  'lineIndexMaterialization',
  'retainedIrBookkeeping',
  'diagnosticBookkeeping',
  'preparedFileBookkeeping',
  'nativeIdentityBatch',
  'fileIdentityDispatch',
  'fileIdentityAwait',
  'symbolIdentityDispatch',
  'symbolIdentityAwait',
  'preparedFileOrdering',
  'symbolMapConstruction',
  'reexportIndex',
  'prepareOrchestration',
  'perFileResidual',
  'other',
] as const;

export type SourceDeclarationsPrepareBucket = (typeof SOURCE_DECLARATIONS_PREPARE_BUCKETS)[number];

/** Buckets that count toward the ≥95% prepare attribution gate. */
export const SOURCE_DECLARATIONS_PREPARE_NAMED_BUCKETS = SOURCE_DECLARATIONS_PREPARE_BUCKETS.filter(
  (bucket) => bucket !== 'perFileResidual' && bucket !== 'other'
) as readonly Exclude<SourceDeclarationsPrepareBucket, 'perFileResidual' | 'other'>[];

type BucketTotals = {
  wallMs: number;
  files: number;
  inputBytes: number;
  symbolsProduced: number;
  callsProduced: number;
  cacheHits: number;
  cacheMisses: number;
  retainedByteDelta: number;
};

const SCHEMA = 'workspai.graph.source-declarations-prepare-profile.v2';
const PREFIX = 'WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE=';

function emptyTotals(): BucketTotals {
  return {
    wallMs: 0,
    files: 0,
    inputBytes: 0,
    symbolsProduced: 0,
    callsProduced: 0,
    cacheHits: 0,
    cacheMisses: 0,
    retainedByteDelta: 0,
  };
}

export function sourceDeclarationsPrepareProfileEnabled(): boolean {
  return process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE === '1';
}

/** Per-input exclusive attribution; closes with `perFileResidual` for unattributed wall in that file. */
export class SourceDeclarationsPrepareFileScope {
  private readonly started = performance.now();
  private attributedMs = 0;

  constructor(private readonly profile: SourceDeclarationsPrepareProfile) {}

  add(
    bucket: SourceDeclarationsPrepareBucket,
    wallMs: number,
    note?: Partial<Omit<BucketTotals, 'wallMs'>>
  ): void {
    if (!Number.isFinite(wallMs) || wallMs <= 0) {
      if (note) this.profile.mergeNote(bucket, note);
      return;
    }
    this.profile.add(bucket, wallMs, note);
    this.attributedMs += wallMs;
  }

  /** Time inside a syntax compute callback that is not covered by named sub-buckets. */
  noteComputeOverhead(wallMs: number): void {
    this.add('syntaxCacheComputeOverhead', wallMs);
  }

  close(): void {
    const total = performance.now() - this.started;
    const residual = total - this.attributedMs;
    if (residual > 0.000_5) {
      this.profile.add('perFileResidual', residual, { files: 1 });
    }
  }

  /** Drops unattributed per-file wall (global structural batch buckets own that time). */
  closeWithoutPerFileResidual(): void {
    // Intentionally no-op: do not add overlapping wall to perFileResidual.
  }

  /** Attribute remaining wall to a named bucket (no perFileResidual). */
  closeInto(bucket: SourceDeclarationsPrepareBucket): void {
    const total = performance.now() - this.started;
    const residual = total - this.attributedMs;
    if (residual > 0.000_5) {
      this.profile.add(bucket, residual, { files: 1 });
    }
  }
}

export class SourceDeclarationsPrepareProfile {
  private readonly totals = new Map<SourceDeclarationsPrepareBucket, BucketTotals>();
  private preparePullMs = 0;
  private structuralBatchProductTelemetry: StructuralSourceRustBatchTelemetry | undefined;
  private structuralBatchProductLifecycle:
    | Readonly<{
        readonly totalInputCount: number;
        readonly restoredCount: number;
        readonly nativeEligibleCount: number;
        readonly nativeUniqueInputCount: number;
        readonly nativeConsumerCount: number;
        readonly typescriptFallbackCount: number;
        readonly rejectedCount: number;
      }>
    | undefined;

  constructor(private readonly enabled = sourceDeclarationsPrepareProfileEnabled()) {
    if (this.enabled) {
      for (const bucket of SOURCE_DECLARATIONS_PREPARE_BUCKETS) {
        this.totals.set(bucket, emptyTotals());
      }
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  beginFile(): SourceDeclarationsPrepareFileScope {
    return new SourceDeclarationsPrepareFileScope(this);
  }

  notePreparePullMs(ms: number): void {
    if (!this.enabled || !Number.isFinite(ms) || ms <= 0) return;
    this.preparePullMs += ms;
  }

  /**
   * Attribute exclusive wall that remains after named buckets and per-file residual.
   * Call only after all scoped timers finish and preparePullMs is finalized.
   * Safe when buckets are exclusive (no double-count); residual is scheduling /
   * control-plane gaps between measured scopes.
   */
  attributeExclusiveResidual(
    bucket: SourceDeclarationsPrepareBucket = 'prepareOrchestration'
  ): void {
    if (!this.enabled || this.preparePullMs <= 0) return;
    const explained = this.namedPrepareMs() + this.perFileResidualTotalMs();
    const residual = this.preparePullMs - explained;
    if (residual > 0.000_5) {
      this.add(bucket, residual);
    }
  }

  noteStructuralBatchProductContext(note: {
    readonly totalInputCount: number;
    readonly restoredCount: number;
    readonly nativeEligibleCount: number;
    readonly nativeUniqueInputCount: number;
    readonly nativeConsumerCount: number;
    readonly typescriptFallbackCount: number;
    readonly rejectedCount: number;
    readonly telemetry: StructuralSourceRustBatchTelemetry;
  }): void {
    if (!this.enabled) return;
    this.structuralBatchProductLifecycle = note;
    this.structuralBatchProductTelemetry = note.telemetry;
  }

  namedPrepareMs(): number {
    if (!this.enabled) return 0;
    return SOURCE_DECLARATIONS_PREPARE_NAMED_BUCKETS.reduce(
      (sum, key) => sum + (this.totals.get(key)?.wallMs ?? 0),
      0
    );
  }

  perFileResidualTotalMs(): number {
    return this.totals.get('perFileResidual')?.wallMs ?? 0;
  }

  time<T>(
    bucket: SourceDeclarationsPrepareBucket,
    run: () => T,
    note?: Partial<Omit<BucketTotals, 'wallMs'>>
  ): T {
    if (!this.enabled) return run();
    const started = performance.now();
    try {
      return run();
    } finally {
      this.add(bucket, performance.now() - started, note);
    }
  }

  async timeAsync<T>(
    bucket: SourceDeclarationsPrepareBucket,
    run: () => Promise<T>,
    note?: Partial<Omit<BucketTotals, 'wallMs'>>
  ): Promise<T> {
    if (!this.enabled) return run();
    const started = performance.now();
    try {
      return await run();
    } finally {
      this.add(bucket, performance.now() - started, note);
    }
  }

  recordStats(
    bucket: SourceDeclarationsPrepareBucket,
    note: Partial<Omit<BucketTotals, 'wallMs'>>
  ): void {
    this.mergeNote(bucket, note);
  }

  add(
    bucket: SourceDeclarationsPrepareBucket,
    wallMs: number,
    note?: Partial<Omit<BucketTotals, 'wallMs'>>
  ): void {
    if (!this.enabled) return;
    const row = this.totals.get(bucket) ?? emptyTotals();
    if (Number.isFinite(wallMs) && wallMs > 0) {
      row.wallMs += wallMs;
    } else if (!note) {
      return;
    }
    this.mergeNoteInto(row, note);
    this.totals.set(bucket, row);
  }

  mergeNote(
    bucket: SourceDeclarationsPrepareBucket,
    note?: Partial<Omit<BucketTotals, 'wallMs'>>
  ): void {
    if (!this.enabled || !note) return;
    const row = this.totals.get(bucket) ?? emptyTotals();
    this.mergeNoteInto(row, note);
    this.totals.set(bucket, row);
  }

  private mergeNoteInto(row: BucketTotals, note?: Partial<Omit<BucketTotals, 'wallMs'>>): void {
    if (!note) return;
    if (note.files) row.files += note.files;
    if (note.inputBytes) row.inputBytes += note.inputBytes;
    if (note.symbolsProduced) row.symbolsProduced += note.symbolsProduced;
    if (note.callsProduced) row.callsProduced += note.callsProduced;
    if (note.cacheHits) row.cacheHits += note.cacheHits;
    if (note.cacheMisses) row.cacheMisses += note.cacheMisses;
    if (note.retainedByteDelta) row.retainedByteDelta += note.retainedByteDelta;
  }

  finish(): void {
    if (!this.enabled) return;
    const buckets = Object.fromEntries(
      [...this.totals.entries()].map(([key, value]) => [
        key,
        {
          wallMs: Math.round(value.wallMs * 1000) / 1000,
          files: value.files,
          inputBytes: value.inputBytes,
          symbolsProduced: value.symbolsProduced,
          callsProduced: value.callsProduced,
          cacheHits: value.cacheHits,
          cacheMisses: value.cacheMisses,
          retainedByteDelta: value.retainedByteDelta,
        },
      ])
    ) as Record<SourceDeclarationsPrepareBucket, unknown>;
    const knownMs = SOURCE_DECLARATIONS_PREPARE_NAMED_BUCKETS.reduce(
      (sum, key) => sum + (this.totals.get(key)?.wallMs ?? 0),
      0
    );
    const perFileResidualMs = this.totals.get('perFileResidual')?.wallMs ?? 0;
    const preparePullMs = Math.round(this.preparePullMs * 1000) / 1000;
    const knownPrepareMs = Math.round(knownMs * 1000) / 1000;
    const unattributedPrepareMs = Math.max(0, preparePullMs - knownPrepareMs);
    const knownPreparePct = preparePullMs > 0 ? knownPrepareMs / preparePullMs : 0;
    let dominantBucket: SourceDeclarationsPrepareBucket = 'other';
    let dominantMs = 0;
    for (const key of SOURCE_DECLARATIONS_PREPARE_NAMED_BUCKETS) {
      const ms = this.totals.get(key)?.wallMs ?? 0;
      if (ms > dominantMs) {
        dominantMs = ms;
        dominantBucket = key;
      }
    }
    const payload = {
      schema: SCHEMA,
      preparePullMs,
      knownPrepareMs,
      perFileResidualMs: Math.round(perFileResidualMs * 1000) / 1000,
      unattributedPrepareMs: Math.round(unattributedPrepareMs * 1000) / 1000,
      knownPreparePct,
      attributionGateNamedOnly: true,
      perFileResidualAuditNote:
        'perFileResidualMs is exclusive file-scope remainder. prepareOrchestration captures exclusive wall between measured scopes after preparePullMs is finalized (no overlap with named timers). closeWithoutPerFileResidual remains for callers that must avoid double-counting against global structuralBatch* buckets.',
      dominantBucket,
      buckets,
      ...(this.structuralBatchProductTelemetry && this.structuralBatchProductLifecycle
        ? {
            structuralBatchProductTelemetry: {
              ...this.structuralBatchProductLifecycle,
              ...this.structuralBatchProductTelemetry,
            },
          }
        : {}),
    };
    writeSync(2, `${PREFIX}${JSON.stringify(payload)}\n`);
    const artifactPath = process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE_ARTIFACT;
    if (artifactPath) {
      writeFileSync(artifactPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }
  }
}
