import { AsyncLocalStorage } from 'node:async_hooks';

import type { StructuralSourceRustBatchTelemetry } from '../contracts/structural-batch-telemetry.js';
import { RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION } from './rust-structural-source-env.js';

export const SOURCE_DECLARATIONS_STRUCTURAL_BATCH_PRODUCT_SCHEMA =
  'workspai.graph.source-declarations-structural-batch-product.v1';

export type SourceDeclarationsStructuralBatchProductSnapshot = Readonly<{
  readonly schema: typeof SOURCE_DECLARATIONS_STRUCTURAL_BATCH_PRODUCT_SCHEMA;
  readonly structuralSourceContractVersion: number;
  readonly totalInputCount: number;
  readonly restoredCount: number;
  readonly nativeEligibleCount: number;
  readonly nativeUniqueInputCount: number;
  readonly nativeConsumerCount: number;
  readonly typescriptFallbackCount: number;
  readonly nativeRustCodeViewUsed: number;
  readonly typescriptMatrixRemaskCount: number;
  readonly rustCodeViewLengthMismatchCount: number;
  readonly nativeImportClauseConsumers: number;
  readonly nativeReexportClauseConsumers: number;
  readonly nativePythonImportClauseConsumers: number;
  readonly nativeCallSiteConsumers: number;
  readonly nativeCallBindConsumers: number;
  readonly typescriptCallBindCount: number;
  readonly typescriptImportScanCount: number;
  readonly typescriptExportScanCount: number;
  readonly typescriptCallScanCount: number;
  readonly rejectedCount: number;
  readonly syntaxCacheHitCount: number;
  readonly syntaxCacheMissCount: number;
  readonly chunkFinalizeMs: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly outputRetryCount: number;
  readonly rejectedItemCount: number;
  readonly telemetry: StructuralSourceRustBatchTelemetry;
}>;

interface StructuralBatchProductSlot {
  published: SourceDeclarationsStructuralBatchProductSnapshot | undefined;
}

const storage = new AsyncLocalStorage<StructuralBatchProductSlot>();

export function runWithSourceDeclarationsStructuralBatchProductSession<T>(fn: () => T): T {
  return storage.run({ published: undefined }, fn);
}

export function resetSourceDeclarationsStructuralBatchProductTelemetry(): void {
  const current = storage.getStore();
  if (current) current.published = undefined;
}

export function publishSourceDeclarationsStructuralBatchProductTelemetry(
  snapshot: Omit<SourceDeclarationsStructuralBatchProductSnapshot, 'schema'>
): void {
  const current = storage.getStore();
  if (!current) return;
  current.published = Object.freeze({
    schema: SOURCE_DECLARATIONS_STRUCTURAL_BATCH_PRODUCT_SCHEMA,
    ...snapshot,
  });
}

export function takeSourceDeclarationsStructuralBatchProductTelemetry():
  SourceDeclarationsStructuralBatchProductSnapshot | undefined {
  const current = storage.getStore();
  if (!current) return undefined;
  const value = current.published;
  current.published = undefined;
  return value;
}

export class SourceDeclarationsStructuralBatchProductGateError extends Error {
  readonly code = 'source-declarations-structural-batch-product-gate';
  constructor(message: string) {
    super(message);
    this.name = 'SourceDeclarationsStructuralBatchProductGateError';
  }
}

function gate(condition: boolean, message: string): void {
  if (!condition) throw new SourceDeclarationsStructuralBatchProductGateError(message);
}

function gateSafeNonNegInt(value: number, message: string): void {
  gate(Number.isSafeInteger(value) && value >= 0 && Number.isFinite(value), message);
}

/** Product/OpenBot qualification gate for published batch telemetry (fail-closed). */
export function validateSourceDeclarationsStructuralBatchProductSnapshot(
  snapshot: SourceDeclarationsStructuralBatchProductSnapshot
): void {
  gate(snapshot.schema === SOURCE_DECLARATIONS_STRUCTURAL_BATCH_PRODUCT_SCHEMA, 'schema-mismatch');
  gate(
    snapshot.structuralSourceContractVersion === RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION,
    'structural-source-contract-version-mismatch'
  );
  gateSafeNonNegInt(snapshot.totalInputCount, 'total-input');
  gateSafeNonNegInt(snapshot.restoredCount, 'restored');
  gate(snapshot.restoredCount <= snapshot.totalInputCount, 'restored-exceeds-total');
  gateSafeNonNegInt(snapshot.nativeEligibleCount, 'native-eligible');
  gate(snapshot.nativeEligibleCount <= snapshot.totalInputCount, 'native-eligible-exceeds-total');
  gateSafeNonNegInt(snapshot.nativeUniqueInputCount, 'native-unique');
  gate(
    snapshot.nativeUniqueInputCount <= snapshot.nativeEligibleCount,
    'native-unique-exceeds-eligible'
  );
  gateSafeNonNegInt(snapshot.nativeConsumerCount, 'native-consumer');
  gate(
    snapshot.nativeConsumerCount >= snapshot.nativeUniqueInputCount,
    'native-consumer-below-unique'
  );
  gateSafeNonNegInt(snapshot.typescriptFallbackCount, 'typescript-fallback');
  gateSafeNonNegInt(snapshot.nativeRustCodeViewUsed, 'native-rust-code-view-used');
  gateSafeNonNegInt(snapshot.typescriptMatrixRemaskCount, 'typescript-matrix-remask');
  gateSafeNonNegInt(snapshot.rustCodeViewLengthMismatchCount, 'rust-code-view-length-mismatch');
  gateSafeNonNegInt(snapshot.nativeImportClauseConsumers, 'native-import-clause-consumers');
  gateSafeNonNegInt(snapshot.nativeReexportClauseConsumers, 'native-reexport-clause-consumers');
  gateSafeNonNegInt(
    snapshot.nativePythonImportClauseConsumers,
    'native-python-import-clause-consumers'
  );
  gateSafeNonNegInt(snapshot.nativeCallSiteConsumers, 'native-call-site-consumers');
  gateSafeNonNegInt(snapshot.nativeCallBindConsumers, 'native-call-bind-consumers');
  gateSafeNonNegInt(snapshot.typescriptCallBindCount, 'typescript-call-bind');
  gateSafeNonNegInt(snapshot.typescriptImportScanCount, 'typescript-import-scan');
  gateSafeNonNegInt(snapshot.typescriptExportScanCount, 'typescript-export-scan');
  gateSafeNonNegInt(snapshot.typescriptCallScanCount, 'typescript-call-scan');
  gateSafeNonNegInt(snapshot.rejectedCount, 'rejected');
  gateSafeNonNegInt(snapshot.syntaxCacheHitCount, 'syntax-cache-hit');
  gateSafeNonNegInt(snapshot.syntaxCacheMissCount, 'syntax-cache-miss');
  gate(
    snapshot.syntaxCacheHitCount + snapshot.syntaxCacheMissCount ===
      snapshot.totalInputCount - snapshot.restoredCount,
    'syntax-cache-accounting'
  );
  gate(
    Number.isFinite(snapshot.chunkFinalizeMs) && snapshot.chunkFinalizeMs >= 0,
    'chunk-finalize'
  );
  gateSafeNonNegInt(snapshot.requestBytes, 'request-bytes-top-level-type');
  gateSafeNonNegInt(snapshot.responseBytes, 'response-bytes-top-level-type');
  gateSafeNonNegInt(snapshot.outputRetryCount, 'output-retry-top-level-type');
  gateSafeNonNegInt(snapshot.rejectedItemCount, 'rejected-item-top-level-type');
  gate(snapshot.requestBytes === snapshot.telemetry.requestBytes, 'request-bytes-top-level');
  gate(snapshot.responseBytes === snapshot.telemetry.responseBytes, 'response-bytes-top-level');
  gate(snapshot.outputRetryCount === snapshot.telemetry.outputRetryCount, 'output-retry-top-level');
  gate(
    snapshot.rejectedItemCount === snapshot.telemetry.rejectedItemCount,
    'rejected-item-top-level'
  );

  const t = snapshot.telemetry;
  gateSafeNonNegInt(t.wasmCallCount, 'wasm-call-count');
  gateSafeNonNegInt(t.analysisInvocationCount, 'analysis-invocation-count');
  gate(
    t.analysisInvocationCount === snapshot.nativeUniqueInputCount,
    'analysis-invocation-vs-unique'
  );
  gateSafeNonNegInt(t.batchCount, 'batch-count');
  gateSafeNonNegInt(t.finalizedConsumerCount, 'finalized-consumer');
  gate(t.finalizedConsumerCount === snapshot.nativeConsumerCount, 'finalized-consumer-vs-product');
  gate(t.candidateConsumerCount === snapshot.nativeConsumerCount, 'candidate-consumer-vs-product');
  gate(
    t.sourceByteLengthAccountingCount ===
      t.providedSourceByteLengthCount + t.computedSourceByteLengthCount,
    'source-byte-length-accounting'
  );
  gate(
    t.uniqueSourceEncodeCount === t.providedSourceByteLengthCount + t.computedSourceByteLengthCount,
    'unique-encode-byte-length'
  );
  gate(t.uniqueSourceEncodeCount === snapshot.nativeUniqueInputCount, 'unique-encode');
  gate(t.requestBytes === snapshot.requestBytes, 'telemetry-request-bytes');
  gate(t.responseBytes === snapshot.responseBytes, 'telemetry-response-bytes');

  if (snapshot.nativeEligibleCount > 0) {
    gate(snapshot.nativeUniqueInputCount > 0, 'native-unique-required-when-eligible');
  }

  if (snapshot.nativeUniqueInputCount > 0) {
    gate(t.wasmCallCount > 0, 'wasm-calls-required');
    gate(snapshot.requestBytes > 0, 'request-bytes-required');
    gate(snapshot.responseBytes > 0, 'response-bytes-required');
    gate(snapshot.outputRetryCount === 0, 'output-retry-count');
    gate(snapshot.typescriptFallbackCount === 0, 'typescript-fallback-count');
    gate(snapshot.typescriptMatrixRemaskCount === 0, 'typescript-matrix-remask-count');
    gate(snapshot.rustCodeViewLengthMismatchCount === 0, 'rust-code-view-length-mismatch-count');
    gate(snapshot.rejectedCount === 0, 'rejected-count');
    gate(snapshot.rejectedItemCount === 0, 'rejected-item-count');
    gate(snapshot.typescriptImportScanCount === 0, 'typescript-import-scan-count');
    gate(snapshot.typescriptExportScanCount === 0, 'typescript-export-scan-count');
    gate(snapshot.typescriptCallScanCount === 0, 'typescript-call-scan-count');
    // Native call-bind is opt-in (WORKSPAI_GRAPH_NATIVE_CALL_BIND=1). When used,
    // TS resolveCallTarget must not also run for those files.
    if (snapshot.nativeCallBindConsumers > 0) {
      gate(snapshot.typescriptCallBindCount === 0, 'typescript-call-bind-count');
    }
    gate(
      snapshot.nativeImportClauseConsumers +
        snapshot.nativeReexportClauseConsumers +
        snapshot.nativePythonImportClauseConsumers +
        snapshot.nativeCallSiteConsumers >
        0,
      'native-clause-or-call-consumers'
    );
  }
}
