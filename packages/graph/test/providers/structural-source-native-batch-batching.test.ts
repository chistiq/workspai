import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  createContentAddressedFactSession,
  disposeContentAddressedFactSession,
  runWithContentAddressedFactSession,
} from '../../src/providers/content-addressed-facts.js';
import {
  StructuralSourceRustBatchPrepare,
  runStructuralBatchChunk,
} from '../../src/providers/structural-source-native-prepare.js';
import { SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT } from '../../src/providers/source-file-syntax.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);

describe('StructuralSourceRustBatchPrepare batching telemetry', () => {
  it('bisects aggregate failures and accounts for discarded attempts', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const chunk = Array.from({ length: 8 }, (_, index) => ({
      locator: `src/${index}.ts`,
      source: `export function f${index}() {}`,
      language: 'node' as const,
      digest: `retry-${index}`,
      sourceUtf8ByteLength: Buffer.byteLength(`export function f${index}() {}`),
    }));
    let attempts = 0;
    const limited = {
      ...native,
      analyzeStructuralSourceBatch(
        request: Parameters<NonNullable<typeof native.analyzeStructuralSourceBatch>>[0]
      ) {
        attempts += 1;
        if (request.items.length > 2)
          return {
            status: 'rejected' as const,
            diagnostics: [
              {
                code: 'GRAPH_NATIVE_STRUCTURAL_BATCH_TOTAL_OUTPUT_TOO_LARGE',
                severity: 'error' as const,
                path: '/native/structural-source-batch' as const,
                message: 'test bound',
              },
            ],
          };
        return native.analyzeStructuralSourceBatch!(request);
      },
    };
    const result = runStructuralBatchChunk(limited, chunk);
    expect(result.map.size).toBe(8);
    expect(attempts).toBe(7);
    expect(result.metrics.requestAttemptCount).toBe(7);
    expect(result.metrics.splitRetryCount).toBe(3);
    expect(result.metrics.rejectedBatchAttemptCount).toBe(3);
    expect(result.metrics.analysisInvocationCount).toBe(8);
    expect(result.metrics.rejectedBatchAttemptWallMs).toBeGreaterThanOrEqual(0);
  });
  it('does not retry invalid requests or an unavailable engine', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    let attempts = 0;
    const unavailable = {
      ...native,
      analyzeStructuralSourceBatch() {
        attempts += 1;
        return {
          status: 'failed' as const,
          diagnostics: [
            {
              code: 'GRAPH_NATIVE_BATCH_UNAVAILABLE',
              severity: 'error' as const,
              path: '/native/structural-source-batch' as const,
              message: 'unavailable',
            },
          ],
        };
      },
    };
    const result = runStructuralBatchChunk(
      unavailable,
      Array.from({ length: 8 }, (_, index) => ({
        locator: `${index}.ts`,
        source: 'f()',
        sourceUtf8ByteLength: 3,
        language: 'node' as const,
        digest: `${index}`,
      }))
    );
    expect(result.map.size).toBe(0);
    expect(attempts).toBe(1);
    expect(result.metrics.splitRetryCount).toBe(0);
  });
  it('does not publish partial scanner output or bypass the product symbol cap', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    for (const source of [
      Array.from(
        { length: SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT + 1 },
        (_, index) => `export function f${index}() {}`
      ).join('\n'),
      'call();'.repeat(65_537),
    ]) {
      const result = runStructuralBatchChunk(native, [
        {
          locator: 'large.ts',
          source,
          sourceUtf8ByteLength: Buffer.byteLength(source),
          language: 'node',
          digest: source.length.toString(),
        },
      ]);
      expect(result.map.size).toBe(0);
      expect(result.metrics.analysisInvocationCount).toBe(1);
    }
  });
  it('runs 551 native files in at most two wasm calls', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const session = createContentAddressedFactSession();
    try {
      await runWithContentAddressedFactSession(session, async () => {
        let finalizedItems = 0;
        const batch = new StructuralSourceRustBatchPrepare(null, (chunk) => {
          finalizedItems += chunk.consumerFileCount;
        });
        for (let index = 0; index < 551; index += 1) {
          batch.enqueue(
            {
              locator: `src/file-${String(index).padStart(4, '0')}.ts`,
              source: `export const value${String(index)} = ${String(index)};\n`,
              language: 'node',
              syntaxKey: `workspai.test.syntax:${String(index)}`,
              encodingFallback: false,
            },
            native
          );
          batch.flushCompleteChunks(native);
        }
        batch.flushRemainder(native);
        const telemetry = batch.metrics.telemetry();
        expect(finalizedItems).toBe(551);
        expect(telemetry.analysisInvocationCount).toBe(551);
        expect(telemetry.wasmCallCount).toBeLessThanOrEqual(2);
        expect(telemetry.singleItemBatchCount).toBeLessThanOrEqual(1);
        expect(telemetry.maxUniqueItemsPerBatch).toBeLessThanOrEqual(512);
        expect(telemetry.finalizedConsumerCount).toBe(551);
        expect(telemetry.batchCount).toBeLessThanOrEqual(2);
      });
    } finally {
      disposeContentAddressedFactSession(session);
    }
  });
  it('isolates one oversized input so valid files still execute in Rust', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const session = createContentAddressedFactSession();
    try {
      await runWithContentAddressedFactSession(session, async () => {
        const batch = new StructuralSourceRustBatchPrepare(null);
        batch.enqueue(
          {
            locator: 'large.ts',
            source: ' '.repeat(4 * 1024 * 1024 + 1),
            language: 'node',
            syntaxKey: 'large',
            encodingFallback: false,
          },
          native
        );
        expect(batch.includesPendingSyntaxKey('large')).toBe(false);
        for (let i = 0; i < 511; i++)
          batch.enqueue(
            {
              locator: `valid${i}.ts`,
              source: `export function valid${i}() {}`,
              language: 'node',
              syntaxKey: `valid${i}`,
              encodingFallback: false,
            },
            native
          );
        batch.flushRemainder(native);
        const telemetry = batch.metrics.telemetry();
        expect(telemetry.rejectedItemCount).toBe(1);
        expect(telemetry.analysisInvocationCount).toBe(511);
        expect(telemetry.wasmCallCount).toBe(1);
        expect(telemetry.uniqueSourceEncodeCount).toBe(511);
        expect(telemetry.finalizedConsumerCount).toBe(512);
      });
    } finally {
      disposeContentAddressedFactSession(session);
    }
  });
});
