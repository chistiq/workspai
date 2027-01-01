export type StructuralSourceRustBatchTelemetry = Readonly<{
  readonly candidateConsumerCount: number;
  readonly providedSourceByteLengthCount: number;
  readonly computedSourceByteLengthCount: number;
  readonly sourceByteLengthAccountingCount: number;
  readonly uniqueSourceEncodeCount: number;
  readonly duplicateSyntaxConsumerCount: number;
  readonly requestEncodeCount: number;
  /** Bounded bisections after aggregate output rejection or engine trap. */
  readonly splitRetryCount?: number;
  readonly rejectedBatchAttemptCount?: number;
  /** Complete discarded-attempt wall, separate from successful encode/analyze. */
  readonly rejectedBatchAttemptWallMs?: number;
  /** Trap/input failures without an engine analysis counter; never treated as known-zero. */
  readonly unmeasuredFailedAnalysisAttemptCount?: number;
  readonly batchCount: number;
  readonly uniqueItemsPerBatch: readonly number[];
  readonly consumerFilesPerBatch: readonly number[];
  readonly maxUniqueItemsPerBatch: number;
  readonly maxConsumerFilesPerBatch: number;
  readonly singleItemBatchCount: number;
  readonly wasmCallCount: number;
  readonly analysisInvocationCount: number;
  readonly finalizedConsumerCount: number;
  readonly peakPendingItems: number;
  readonly peakPendingSourceBytes: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly outputRetryCount: number;
  readonly rejectedItemCount: number;
  /** Host-apportioned estimate only; not measured in-WASM and not for attribution gates. */
  readonly estimatedWasmScanMs: number;
  /** Host-apportioned estimate only; not measured in-WASM and not for attribution gates. */
  readonly estimatedWasmWireEncodeMs: number;
}>;
