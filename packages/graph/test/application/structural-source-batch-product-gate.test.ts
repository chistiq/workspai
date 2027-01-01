import { describe, expect, it } from 'vitest';

import { RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION } from '../../src/providers/rust-structural-source-env.js';
import {
  SOURCE_DECLARATIONS_STRUCTURAL_BATCH_PRODUCT_SCHEMA,
  SourceDeclarationsStructuralBatchProductGateError,
  validateSourceDeclarationsStructuralBatchProductSnapshot,
  type SourceDeclarationsStructuralBatchProductSnapshot,
} from '../../src/providers/structural-source-batch-product-telemetry.js';

function minimalSnapshot(
  patch: Partial<SourceDeclarationsStructuralBatchProductSnapshot> = {}
): SourceDeclarationsStructuralBatchProductSnapshot {
  const telemetry = {
    candidateConsumerCount: 2,
    providedSourceByteLengthCount: 2,
    computedSourceByteLengthCount: 0,
    sourceByteLengthAccountingCount: 2,
    uniqueSourceEncodeCount: 2,
    duplicateSyntaxConsumerCount: 0,
    requestEncodeCount: 1,
    batchCount: 1,
    uniqueItemsPerBatch: [2] as readonly number[],
    consumerFilesPerBatch: [2] as readonly number[],
    maxUniqueItemsPerBatch: 2,
    maxConsumerFilesPerBatch: 2,
    singleItemBatchCount: 0,
    wasmCallCount: 1,
    analysisInvocationCount: 2,
    finalizedConsumerCount: 2,
    peakPendingItems: 2,
    peakPendingSourceBytes: 100,
    requestBytes: 50,
    responseBytes: 200,
    outputRetryCount: 0,
    rejectedItemCount: 0,
    estimatedWasmScanMs: 0,
    estimatedWasmWireEncodeMs: 0,
    ...(patch.telemetry ?? {}),
  };
  return Object.freeze({
    schema: SOURCE_DECLARATIONS_STRUCTURAL_BATCH_PRODUCT_SCHEMA,
    structuralSourceContractVersion: RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION,
    totalInputCount: 2,
    restoredCount: 0,
    nativeEligibleCount: 2,
    nativeUniqueInputCount: 2,
    nativeConsumerCount: 2,
    typescriptFallbackCount: 0,
    nativeRustCodeViewUsed: 2,
    typescriptMatrixRemaskCount: 0,
    rustCodeViewLengthMismatchCount: 0,
    nativeImportClauseConsumers: 2,
    nativeReexportClauseConsumers: 1,
    nativePythonImportClauseConsumers: 0,
    nativeCallSiteConsumers: 2,
    nativeCallBindConsumers: 2,
    typescriptCallBindCount: 0,
    typescriptImportScanCount: 0,
    typescriptExportScanCount: 0,
    typescriptCallScanCount: 0,
    rejectedCount: 0,
    syntaxCacheHitCount: 0,
    syntaxCacheMissCount: 2,
    chunkFinalizeMs: 1,
    requestBytes: 50,
    responseBytes: 200,
    outputRetryCount: 0,
    rejectedItemCount: 0,
    telemetry,
    ...patch,
  });
}

describe('source-declarations structural batch product gate', () => {
  it('accepts a coherent minimal snapshot', () => {
    expect(() =>
      validateSourceDeclarationsStructuralBatchProductSnapshot(minimalSnapshot())
    ).not.toThrow();
  });

  it('rejects schema drift', () => {
    expect(() =>
      validateSourceDeclarationsStructuralBatchProductSnapshot(
        minimalSnapshot({
          schema: 'other' as typeof SOURCE_DECLARATIONS_STRUCTURAL_BATCH_PRODUCT_SCHEMA,
        })
      )
    ).toThrow(SourceDeclarationsStructuralBatchProductGateError);
  });

  it('rejects structural contract version mismatch', () => {
    expect(() =>
      validateSourceDeclarationsStructuralBatchProductSnapshot(
        minimalSnapshot({ structuralSourceContractVersion: 0 })
      )
    ).toThrow(/structural-source-contract-version-mismatch/u);
  });

  it('rejects typescript fallback when native unique inputs exist', () => {
    expect(() =>
      validateSourceDeclarationsStructuralBatchProductSnapshot(
        minimalSnapshot({ typescriptFallbackCount: 1 })
      )
    ).toThrow(/typescript-fallback-count/u);
  });

  it('rejects infinite wasm call counts', () => {
    expect(() =>
      validateSourceDeclarationsStructuralBatchProductSnapshot(
        minimalSnapshot({
          telemetry: {
            candidateConsumerCount: 2,
            providedSourceByteLengthCount: 2,
            computedSourceByteLengthCount: 0,
            sourceByteLengthAccountingCount: 2,
            uniqueSourceEncodeCount: 2,
            duplicateSyntaxConsumerCount: 0,
            requestEncodeCount: 1,
            batchCount: 1,
            uniqueItemsPerBatch: [2],
            consumerFilesPerBatch: [2],
            maxUniqueItemsPerBatch: 2,
            maxConsumerFilesPerBatch: 2,
            singleItemBatchCount: 0,
            wasmCallCount: Number.POSITIVE_INFINITY,
            analysisInvocationCount: 2,
            finalizedConsumerCount: 2,
            peakPendingItems: 2,
            peakPendingSourceBytes: 100,
            requestBytes: 50,
            responseBytes: 200,
            outputRetryCount: 0,
            rejectedItemCount: 0,
            estimatedWasmScanMs: 0,
            estimatedWasmWireEncodeMs: 0,
          },
        })
      )
    ).toThrow(/wasm-call-count/u);
  });

  it('rejects rejected-item counts when native unique inputs exist', () => {
    expect(() =>
      validateSourceDeclarationsStructuralBatchProductSnapshot(
        minimalSnapshot({ rejectedItemCount: 1, rejectedCount: 1 })
      )
    ).toThrow(/rejected/);
  });
});
