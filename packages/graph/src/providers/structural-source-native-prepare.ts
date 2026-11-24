import { Buffer } from 'node:buffer';

import type { GraphNativePort } from '../ports/index.js';
import type { GraphStructuralLanguage } from '../contracts/index.js';
import {
  contentAddressedGet,
  contentAddressedPutTrustedFrozenIfAbsent,
} from './content-addressed-facts.js';
import { isGeneratedSource } from './generated-source.js';
import { parseMatrixPythonAllNames } from './matrix-source-language.js';
import { decodeRustStructuralSourceWire } from './rust-structural-source-wire.js';
import { routeRustStructuralSourceProduction } from './rust-structural-source-route.js';
import { RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION } from './rust-structural-source-env.js';
import type { SourceDeclarationsPrepareProfile } from './source-declarations-prepare-profile.js';
import {
  decodeStructuralBatchResponse,
  MAX_STRUCTURAL_BATCH_ITEMS,
  MAX_STRUCTURAL_SOURCE_ITEM_BYTES,
  MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES,
  RUST_STRUCTURAL_BATCH_CONTRACT_VERSION,
} from './rust-structural-source-batch-wire.js';
import {
  nativeSyntaxFromDecoded,
  SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT,
  type SourceFileSyntax,
} from './source-file-syntax.js';

export type RustPreparedSyntaxSlice = Readonly<{
  readonly encodingFallback: boolean;
  readonly generated: boolean;
  readonly codeView: string;
  readonly findings: readonly {
    readonly name: string;
    readonly detail: 'function' | 'type' | 'value' | 'method';
    readonly line: number;
  }[];
  readonly discovered: number;
  readonly truncated: boolean;
  readonly exportPairs: readonly (readonly [string, string])[];
  readonly pythonAllNames: readonly string[] | undefined;
  readonly callSites: readonly {
    readonly name: string;
    readonly index: number;
    readonly line: number;
  }[];
}>;

export function syntaxFromRustDecoded(
  decoded: ReturnType<typeof decodeRustStructuralSourceWire>,
  encodingFallback: boolean,
  generated: boolean
): RustPreparedSyntaxSlice {
  return Object.freeze({
    encodingFallback,
    generated,
    codeView: decoded.codeView,
    findings: Object.freeze(
      decoded.declarations.map((decl) =>
        Object.freeze({ name: decl.name, detail: decl.detail, line: decl.line })
      )
    ),
    discovered: decoded.declarations.length,
    truncated: decoded.truncated,
    exportPairs: Object.freeze(decoded.exportPairs.map((pair) => [pair[0], pair[1]] as const)),
    pythonAllNames: undefined,
    callSites: Object.freeze(decoded.callSites.map((site) => ({ ...site }))),
  });
}

export type StructuralBatchChunkItem = Readonly<{
  readonly locator: string;
  readonly source: string;
  readonly language: GraphStructuralLanguage | null;
  readonly digest: string;
  readonly sourceUtf8ByteLength: number;
}>;

export type StructuralSourceRustBatchPendingItem = Readonly<{
  readonly locator: string;
  readonly source: string;
  readonly language: GraphStructuralLanguage | null;
  readonly syntaxKey: string;
  readonly encodingFallback: boolean;
  readonly sourceUtf8ByteLength?: number;
}>;

type PendingRustSyntax = StructuralSourceRustBatchPendingItem &
  Readonly<{ readonly sourceUtf8ByteLength: number }>;

export type StructuralSourceRustBatchChunkReady = Readonly<{
  readonly items: readonly StructuralSourceRustBatchPendingItem[];
  readonly uniqueItemCount: number;
  readonly consumerFileCount: number;
  /** Immutable syntax produced by this chunk; avoids cloning the just-stored cache entry. */
  readonly syntaxByLocator: ReadonlyMap<string, SourceFileSyntax>;
}>;

export type { StructuralSourceRustBatchTelemetry } from '../contracts/structural-batch-telemetry.js';
import type { StructuralSourceRustBatchTelemetry } from '../contracts/structural-batch-telemetry.js';

export function planStructuralBatchChunks(
  items: readonly StructuralBatchChunkItem[]
): readonly (readonly StructuralBatchChunkItem[])[] {
  const chunks: StructuralBatchChunkItem[][] = [];
  let current: StructuralBatchChunkItem[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const bytes = item.sourceUtf8ByteLength;
    const wouldExceed =
      current.length >= MAX_STRUCTURAL_BATCH_ITEMS ||
      currentBytes + bytes > MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES;
    if (wouldExceed && current.length > 0) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return Object.freeze(chunks.map((chunk) => Object.freeze(chunk)));
}

export type StructuralBatchChunkRunMetrics = Readonly<{
  readonly requestAttemptCount: number;
  readonly splitRetryCount: number;
  readonly rejectedBatchAttemptCount: number;
  readonly rejectedBatchAttemptWallMs: number;
  readonly unmeasuredFailedAnalysisAttemptCount: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly encodeMs: number;
  readonly wasmWallMs: number;
  readonly wasmScanMs: number;
  readonly wasmWireEncodeMs: number;
  readonly wasmFrameMs: number;
  readonly wasmAllocMs: number;
  readonly sessionCopyMs: number;
  readonly decodeMs: number;
  readonly wasmCallCount: number;
  readonly analysisInvocationCount: number;
  readonly outputRetryCount: number;
  readonly allocatedOutputBytes: number;
}>;

export function runStructuralBatchChunk(
  native: GraphNativePort,
  chunk: readonly StructuralBatchChunkItem[]
): Readonly<{ map: Map<string, SourceFileSyntax>; metrics: StructuralBatchChunkRunMetrics }> {
  const emptyMetrics: StructuralBatchChunkRunMetrics = Object.freeze({
    requestAttemptCount: 0,
    splitRetryCount: 0,
    rejectedBatchAttemptCount: 0,
    rejectedBatchAttemptWallMs: 0,
    unmeasuredFailedAnalysisAttemptCount: 0,
    requestBytes: 0,
    responseBytes: 0,
    encodeMs: 0,
    wasmWallMs: 0,
    wasmScanMs: 0,
    wasmWireEncodeMs: 0,
    wasmFrameMs: 0,
    wasmAllocMs: 0,
    sessionCopyMs: 0,
    decodeMs: 0,
    wasmCallCount: 0,
    analysisInvocationCount: 0,
    outputRetryCount: 0,
    allocatedOutputBytes: 0,
  });
  const analyze = native.analyzeStructuralSourceBatch;
  if (!analyze) return Object.freeze({ map: new Map(), metrics: emptyMetrics });
  const requestItems = chunk.map((item) =>
    Object.freeze({
      source: item.source,
      language: item.language,
      sourceUtf8ByteLength: item.sourceUtf8ByteLength,
    })
  );
  // The native adapter owns the production request encoding. Supplying both
  // `items` and a pre-encoded wire makes its fail-closed tamper check encode
  // the same multi-megabyte request a second time. Explicit requestWire
  // callers remain supported by the adapter contract and its negative tests.
  const attemptStarted = performance.now();
  const result = analyze({ items: requestItems });
  const attemptWallMs = performance.now() - attemptStarted;
  const encodeMs = result.metrics?.batchEncodeMs ?? 0;
  const requestByteLength = result.metrics?.requestBytes ?? 0;
  const wasmWallMs = result.metrics?.wasmWallMs ?? 0;
  const wasmScanMs = result.metrics?.wasmScanMs ?? 0;
  const wasmWireEncodeMs = result.metrics?.wasmWireEncodeMs ?? 0;
  const wasmFrameMs = result.metrics?.wasmFrameMs ?? 0;
  const wasmAllocMs = result.metrics?.wasmAllocMs ?? 0;
  const sessionCopyMs = result.metrics?.sessionCopyMs ?? 0;
  const wasmCallCount = result.metrics?.wasmCallCount ?? 0;
  const analysisInvocationCount = result.metrics?.analysisInvocationCount ?? 0;
  const outputRetryCount = result.metrics?.outputRetryCount ?? 0;
  const allocatedOutputBytes = result.metrics?.allocatedOutputBytes ?? 0;
  if (result.status !== 'complete' || !result.wire) {
    // Retry only failures attributable to the aggregate output/engine. Input
    // validation and unavailable ports stay fail-closed without a retry storm.
    const retryable = result.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === 'GRAPH_NATIVE_STRUCTURAL_BATCH_TOTAL_OUTPUT_TOO_LARGE' ||
        diagnostic.code === 'GRAPH_NATIVE_ENGINE_TRAPPED'
    );
    const failed: StructuralBatchChunkRunMetrics = Object.freeze({
      ...emptyMetrics,
      requestAttemptCount: 1,
      rejectedBatchAttemptCount: 1,
      rejectedBatchAttemptWallMs: attemptWallMs,
      unmeasuredFailedAnalysisAttemptCount: result.metrics ? 0 : 1,
      requestBytes: requestByteLength,
      wasmCallCount,
      analysisInvocationCount,
      outputRetryCount,
      allocatedOutputBytes,
    });
    if (!retryable || chunk.length <= 1) return Object.freeze({ map: new Map(), metrics: failed });
    // At most 2*n-1 attempts; each child shrinks. A bad file cannot discard
    // the valid siblings, and every discarded attempt remains in accounting.
    const midpoint = Math.floor(chunk.length / 2);
    const left = runStructuralBatchChunk(native, chunk.slice(0, midpoint));
    const right = runStructuralBatchChunk(native, chunk.slice(midpoint));
    const aggregate = { ...failed } as {
      -readonly [K in keyof StructuralBatchChunkRunMetrics]: number;
    };
    for (const key of Object.keys(aggregate) as (keyof StructuralBatchChunkRunMetrics)[]) {
      aggregate[key] += left.metrics[key] + right.metrics[key];
    }
    aggregate.splitRetryCount += 1;
    return Object.freeze({
      map: new Map([...left.map, ...right.map]),
      metrics: Object.freeze(aggregate),
    });
  }
  const decodeStarted = performance.now();
  const decoded = decodeStructuralBatchResponse(result.wire);
  const decodeMs = performance.now() - decodeStarted;
  const out = new Map<string, SourceFileSyntax>();
  for (let index = 0; index < chunk.length; index += 1) {
    const item = chunk[index]!;
    const entry = decoded.items[index];
    if (!entry || entry.status <= 0 || entry.wire.byteLength === 0) continue;
    try {
      const structural = decodeRustStructuralSourceWire(entry.wire);
      // Partial scanner output is not authoritative. The legacy provider also
      // has a 500-declaration product cap; preserve its bounded-quality surface.
      if (
        structural.truncated ||
        structural.declarations.length > SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT
      )
        continue;
      const pythonAllNames =
        item.language === 'python'
          ? structural.pythonAllNames.length > 0
            ? structural.pythonAllNames
            : structural.codeView
              ? parseMatrixPythonAllNames(item.source, structural.codeView)
              : undefined
          : undefined;
      out.set(
        item.locator,
        nativeSyntaxFromDecoded(
          structural,
          false,
          isGeneratedSource(item.locator, item.source),
          pythonAllNames
        )
      );
    } catch {
      // item-level decode failure: omit (caller falls back per file)
    }
  }
  return Object.freeze({
    map: out,
    metrics: Object.freeze({
      requestAttemptCount: 1,
      splitRetryCount: 0,
      rejectedBatchAttemptCount: 0,
      rejectedBatchAttemptWallMs: 0,
      unmeasuredFailedAnalysisAttemptCount: 0,
      requestBytes: requestByteLength,
      responseBytes: result.wire.byteLength,
      encodeMs,
      wasmWallMs,
      wasmScanMs,
      wasmWireEncodeMs,
      wasmFrameMs,
      wasmAllocMs,
      sessionCopyMs,
      decodeMs,
      wasmCallCount,
      analysisInvocationCount,
      outputRetryCount,
      allocatedOutputBytes,
    }),
  });
}

export function rustStructuralSyntaxConfiguration(
  language: GraphStructuralLanguage | null,
  wasmArtifactDigest: string | undefined
): string {
  if (!wasmArtifactDigest) {
    return `${language ?? 'unknown'}:typescript`;
  }
  return `${language ?? 'unknown'}:rust-structural:${RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION}:${RUST_STRUCTURAL_BATCH_CONTRACT_VERSION}:${wasmArtifactDigest}`;
}

export class StructuralSourceRustBatchPrepare {
  private readonly buffer: PendingRustSyntax[] = [];
  private readonly bufferSyntaxKeyIndex = new Map<string, number>();
  private readonly consumerCountBySyntaxKey = new Map<string, number>();
  private readonly encodedSyntaxKeys = new Set<string>();
  private pendingSourceBytes = 0;
  private candidateConsumerCount = 0;
  private providedSourceByteLengthCount = 0;
  private computedSourceByteLengthCount = 0;
  private uniqueSourceEncodeCount = 0;
  private duplicateSyntaxConsumerCount = 0;
  private requestEncodeCount = 0;
  private peakPendingItems = 0;
  private peakPendingSourceBytes = 0;
  private batchCount = 0;
  private readonly uniqueItemsPerBatch: number[] = [];
  private readonly consumerFilesPerBatch: number[] = [];
  private maxUniqueItemsPerBatch = 0;
  private maxConsumerFilesPerBatch = 0;
  private singleItemBatchCount = 0;
  private splitRetryCount = 0;
  private rejectedBatchAttemptCount = 0;
  private rejectedBatchAttemptWallMs = 0;
  private unmeasuredFailedAnalysisAttemptCount = 0;
  private wasmCallCount = 0;
  private analysisInvocationCount = 0;
  private finalizedConsumerCount = 0;
  private totalRequestBytes = 0;
  private totalResponseBytes = 0;
  private totalOutputRetryCount = 0;
  private rejectedItemCount = 0;
  private estimatedWasmScanMs = 0;
  private estimatedWasmWireEncodeMs = 0;

  constructor(
    private readonly profile: SourceDeclarationsPrepareProfile | null = null,
    private readonly onChunkReady:
      ((chunk: StructuralSourceRustBatchChunkReady) => void) | null = null
  ) {}

  readonly metrics = Object.freeze({
    telemetry: (): StructuralSourceRustBatchTelemetry =>
      Object.freeze({
        candidateConsumerCount: this.candidateConsumerCount,
        providedSourceByteLengthCount: this.providedSourceByteLengthCount,
        computedSourceByteLengthCount: this.computedSourceByteLengthCount,
        sourceByteLengthAccountingCount:
          this.providedSourceByteLengthCount + this.computedSourceByteLengthCount,
        uniqueSourceEncodeCount: this.uniqueSourceEncodeCount,
        duplicateSyntaxConsumerCount: this.duplicateSyntaxConsumerCount,
        requestEncodeCount: this.requestEncodeCount,
        splitRetryCount: this.splitRetryCount,
        rejectedBatchAttemptCount: this.rejectedBatchAttemptCount,
        rejectedBatchAttemptWallMs: this.rejectedBatchAttemptWallMs,
        unmeasuredFailedAnalysisAttemptCount: this.unmeasuredFailedAnalysisAttemptCount,
        batchCount: this.batchCount,
        uniqueItemsPerBatch: Object.freeze([...this.uniqueItemsPerBatch]),
        consumerFilesPerBatch: Object.freeze([...this.consumerFilesPerBatch]),
        maxUniqueItemsPerBatch: this.maxUniqueItemsPerBatch,
        maxConsumerFilesPerBatch: this.maxConsumerFilesPerBatch,
        singleItemBatchCount: this.singleItemBatchCount,
        wasmCallCount: this.wasmCallCount,
        analysisInvocationCount: this.analysisInvocationCount,
        finalizedConsumerCount: this.finalizedConsumerCount,
        peakPendingItems: this.peakPendingItems,
        peakPendingSourceBytes: this.peakPendingSourceBytes,
        requestBytes: this.totalRequestBytes,
        responseBytes: this.totalResponseBytes,
        outputRetryCount: this.totalOutputRetryCount,
        rejectedItemCount: this.rejectedItemCount,
        estimatedWasmScanMs: Math.round(this.estimatedWasmScanMs * 1000) / 1000,
        estimatedWasmWireEncodeMs: Math.round(this.estimatedWasmWireEncodeMs * 1000) / 1000,
      }),
  });

  private notePendingBufferPeak(): void {
    this.peakPendingItems = Math.max(this.peakPendingItems, this.buffer.length);
    this.peakPendingSourceBytes = Math.max(this.peakPendingSourceBytes, this.pendingSourceBytes);
  }

  private rebuildBufferSyntaxKeyIndex(): void {
    this.bufferSyntaxKeyIndex.clear();
    for (let index = 0; index < this.buffer.length; index += 1) {
      this.bufferSyntaxKeyIndex.set(this.buffer[index]!.syntaxKey, index);
    }
  }

  private consumerFilesForChunk(pending: readonly PendingRustSyntax[]): number {
    let total = 0;
    for (const entry of pending) {
      total += this.consumerCountBySyntaxKey.get(entry.syntaxKey) ?? 1;
    }
    return total;
  }

  enqueue(
    pending: StructuralSourceRustBatchPendingItem,
    native: GraphNativePort | undefined
  ): void {
    const enqueueStarted = this.profile ? performance.now() : 0;
    let nestedFlushMs = 0;
    try {
      this.candidateConsumerCount += 1;
      this.consumerCountBySyntaxKey.set(
        pending.syntaxKey,
        (this.consumerCountBySyntaxKey.get(pending.syntaxKey) ?? 0) + 1
      );
      if (this.bufferSyntaxKeyIndex.has(pending.syntaxKey)) {
        this.duplicateSyntaxConsumerCount += 1;
        this.notePendingBufferPeak();
        return;
      }
      if (this.encodedSyntaxKeys.has(pending.syntaxKey)) {
        this.duplicateSyntaxConsumerCount += 1;
        return;
      }
      const providedLength = pending.sourceUtf8ByteLength;
      const sourceUtf8ByteLength = providedLength ?? Buffer.byteLength(pending.source, 'utf8');
      if (providedLength !== undefined) {
        this.providedSourceByteLengthCount += 1;
      } else {
        this.computedSourceByteLengthCount += 1;
      }
      // One oversized item must not poison the other 511 batch consumers.
      // The caller's normal per-file TS fallback handles this isolated item.
      if (sourceUtf8ByteLength > MAX_STRUCTURAL_SOURCE_ITEM_BYTES) {
        this.encodedSyntaxKeys.add(pending.syntaxKey);
        this.rejectedItemCount += 1;
        this.finalizedConsumerCount += 1;
        return;
      }
      const normalized: PendingRustSyntax = Object.freeze({
        ...pending,
        sourceUtf8ByteLength,
      });
      if (
        this.buffer.length > 0 &&
        native &&
        (this.buffer.length >= MAX_STRUCTURAL_BATCH_ITEMS ||
          this.pendingSourceBytes + sourceUtf8ByteLength > MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES)
      ) {
        const flushStarted = this.profile ? performance.now() : 0;
        this.flushBoundedChunk(native);
        if (this.profile) nestedFlushMs += performance.now() - flushStarted;
      }
      this.bufferSyntaxKeyIndex.set(normalized.syntaxKey, this.buffer.length);
      this.buffer.push(normalized);
      this.pendingSourceBytes += sourceUtf8ByteLength;
      this.uniqueSourceEncodeCount += 1;
      this.notePendingBufferPeak();
      if (
        native &&
        (this.buffer.length >= MAX_STRUCTURAL_BATCH_ITEMS ||
          this.pendingSourceBytes > MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES)
      ) {
        const flushStarted = this.profile ? performance.now() : 0;
        this.flushCompleteChunks(native);
        if (this.profile) nestedFlushMs += performance.now() - flushStarted;
      }
    } finally {
      if (this.profile) {
        this.profile.add(
          'structuralBatchEnqueue',
          Math.max(0, performance.now() - enqueueStarted - nestedFlushMs),
          { files: 1 }
        );
      }
    }
  }

  flushCompleteChunks(native: GraphNativePort | undefined): void {
    if (!native?.analyzeStructuralSourceBatch || this.buffer.length === 0) return;
    while (
      this.buffer.length >= MAX_STRUCTURAL_BATCH_ITEMS ||
      this.pendingSourceBytes > MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES
    ) {
      this.flushBoundedChunk(native);
    }
  }

  flushRemainder(native: GraphNativePort | undefined): void {
    if (!native?.analyzeStructuralSourceBatch || this.buffer.length === 0) return;
    while (this.buffer.length > 0) {
      this.flushBoundedChunk(native);
    }
  }

  includesPendingSyntaxKey(syntaxKey: string): boolean {
    return this.bufferSyntaxKeyIndex.has(syntaxKey);
  }

  private takeNextChunkSlice(): PendingRustSyntax[] {
    if (this.buffer.length === 0) return [];
    let count = 0;
    let chunkBytes = 0;
    while (count < this.buffer.length) {
      const nextBytes = this.buffer[count]!.sourceUtf8ByteLength;
      if (
        count > 0 &&
        (count >= MAX_STRUCTURAL_BATCH_ITEMS ||
          chunkBytes + nextBytes > MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES)
      ) {
        break;
      }
      chunkBytes += nextBytes;
      count += 1;
    }
    if (count === 0) return [];
    const chunk = this.buffer.splice(0, count);
    this.pendingSourceBytes = Math.max(0, this.pendingSourceBytes - chunkBytes);
    this.rebuildBufferSyntaxKeyIndex();
    this.notePendingBufferPeak();
    return chunk;
  }

  private flushBoundedChunk(native: GraphNativePort): void {
    const planStarted = this.profile ? performance.now() : 0;
    const pendingSlice = this.takeNextChunkSlice();
    if (pendingSlice.length === 0) {
      if (this.profile) {
        this.profile.add('structuralBatchChunkPlan', performance.now() - planStarted);
      }
      return;
    }
    const chunk: StructuralBatchChunkItem[] = pendingSlice.map((entry) =>
      Object.freeze({
        locator: entry.locator,
        source: entry.source,
        language: entry.language,
        digest: entry.syntaxKey,
        sourceUtf8ByteLength: entry.sourceUtf8ByteLength,
      })
    );
    if (this.profile) {
      this.profile.add('structuralBatchChunkPlan', performance.now() - planStarted, {
        files: pendingSlice.length,
      });
    }
    this.runChunk(native, chunk, pendingSlice);
  }

  private runChunk(
    native: GraphNativePort,
    chunk: readonly StructuralBatchChunkItem[],
    pending: readonly PendingRustSyntax[]
  ): void {
    const consumerFileCount = this.consumerFilesForChunk(pending);
    const { map: byLocator, metrics } = runStructuralBatchChunk(native, chunk);
    this.requestEncodeCount += metrics.requestAttemptCount;
    this.splitRetryCount += metrics.splitRetryCount;
    this.rejectedBatchAttemptCount += metrics.rejectedBatchAttemptCount;
    this.rejectedBatchAttemptWallMs += metrics.rejectedBatchAttemptWallMs;
    this.unmeasuredFailedAnalysisAttemptCount += metrics.unmeasuredFailedAnalysisAttemptCount;
    this.batchCount += 1;
    this.uniqueItemsPerBatch.push(pending.length);
    this.consumerFilesPerBatch.push(consumerFileCount);
    this.maxUniqueItemsPerBatch = Math.max(this.maxUniqueItemsPerBatch, pending.length);
    this.maxConsumerFilesPerBatch = Math.max(this.maxConsumerFilesPerBatch, consumerFileCount);
    if (pending.length === 1) this.singleItemBatchCount += 1;
    this.wasmCallCount += metrics.wasmCallCount;
    this.analysisInvocationCount += metrics.analysisInvocationCount;
    this.totalRequestBytes += metrics.requestBytes;
    this.totalResponseBytes += metrics.responseBytes;
    this.totalOutputRetryCount += metrics.outputRetryCount;
    this.estimatedWasmScanMs += metrics.wasmScanMs;
    this.estimatedWasmWireEncodeMs += metrics.wasmWireEncodeMs;
    for (const entry of pending) {
      if (!byLocator.get(entry.locator)) {
        this.rejectedItemCount += 1;
      }
    }
    if (this.profile) {
      this.profile.add('structuralBatchRejectedAttempt', metrics.rejectedBatchAttemptWallMs);
      this.profile.add('structuralBatchRequestEncode', metrics.encodeMs, { files: chunk.length });
      this.profile.add('structuralBatchWasmAlloc', metrics.wasmAllocMs, { files: chunk.length });
      // Full measured WASM wall only. Host-apportioned scan/encode splits are estimates and must
      // not enter knownPreparePct / measured attribution buckets.
      this.profile.add('structuralBatchWasmAnalyze', metrics.wasmWallMs, { files: chunk.length });
      this.profile.add('structuralBatchResponseCopy', metrics.sessionCopyMs, {
        files: chunk.length,
      });
      this.profile.add('structuralBatchResponseDecode', metrics.decodeMs, { files: chunk.length });
    }
    const cacheStarted = this.profile ? performance.now() : 0;
    for (const entry of pending) {
      this.encodedSyntaxKeys.add(entry.syntaxKey);
      const nativeSyntax = byLocator.get(entry.locator);
      if (!nativeSyntax) continue;
      if (contentAddressedGet(entry.syntaxKey) !== undefined) continue;
      const generatedFile =
        nativeSyntax.generated || isGeneratedSource(entry.locator, entry.source);
      const stored: SourceFileSyntax = Object.freeze({
        ...nativeSyntax,
        encodingFallback: entry.encodingFallback,
        generated: generatedFile,
      });
      contentAddressedPutTrustedFrozenIfAbsent(entry.syntaxKey, stored);
    }
    if (this.profile) {
      this.profile.add('structuralBatchCacheStore', performance.now() - cacheStarted, {
        files: chunk.length,
      });
    }
    this.finalizedConsumerCount += consumerFileCount;
    this.onChunkReady?.(
      Object.freeze({
        items: Object.freeze(pending.map((item) => Object.freeze({ ...item }))),
        uniqueItemCount: pending.length,
        consumerFileCount,
        syntaxByLocator: byLocator,
      })
    );
  }
}

export function tryRustSyntaxForFile(
  native: GraphNativePort | undefined,
  source: string,
  language: GraphStructuralLanguage | null
): RustPreparedSyntaxSlice | undefined {
  if (!native) return undefined;
  const route = routeRustStructuralSourceProduction(source, language, native);
  if (route.engine !== 'rust-wasm') return undefined;
  return syntaxFromRustDecoded(route.decoded, false, false);
}
