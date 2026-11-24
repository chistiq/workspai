import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  contentAddressedFactKey,
  createContentAddressedFactSession,
  disposeContentAddressedFactSession,
  runWithContentAddressedFactSession,
} from '../../src/providers/content-addressed-facts.js';
import {
  SOURCE_DECLARATIONS_PROVIDER_ID,
  createSourceDeclarationsProvider,
} from '../../src/providers/source-declarations.js';
import { MAX_STRUCTURAL_BATCH_ITEMS } from '../../src/providers/rust-structural-source-batch-wire.js';
import {
  StructuralSourceRustBatchPrepare,
  rustStructuralSyntaxConfiguration,
} from '../../src/providers/structural-source-native-prepare.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);
const manifest = createSourceDeclarationsProvider().manifest;

function syntaxKeyFor(
  contentDigest: string,
  language: 'node' | 'python' | null,
  wasmArtifactDigest: string | undefined,
  configurationOverride?: string
): string {
  return contentAddressedFactKey({
    extractorId: SOURCE_DECLARATIONS_PROVIDER_ID,
    extractorVersion: `${manifest.version}:syntax:code-view`,
    contentDigest,
    configuration:
      configurationOverride ?? rustStructuralSyntaxConfiguration(language, wasmArtifactDigest),
  });
}

describe('structural batch duplicate-content lifecycle', () => {
  it('finalizes two locators sharing one syntax key from one native analysis', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const session = createContentAddressedFactSession();
    const source = 'export const shared = 1;\n';
    const digest = 'a'.repeat(64);
    const syntaxKey = syntaxKeyFor(digest, 'node', native.artifactDigest?.value);
    const finalizedLocators: string[] = [];
    const appliedConsumers: string[] = [];
    try {
      await runWithContentAddressedFactSession(session, async () => {
        const pendingByKey = new Map<string, string[]>();
        const batch = new StructuralSourceRustBatchPrepare(null, (chunk) => {
          for (const item of chunk.items) {
            finalizedLocators.push(item.locator);
            const consumers = pendingByKey.get(item.syntaxKey) ?? [];
            pendingByKey.delete(item.syntaxKey);
            for (const locator of consumers) appliedConsumers.push(locator);
          }
        });
        pendingByKey.set(syntaxKey, ['src/a.ts', 'src/b.ts']);
        batch.enqueue(
          {
            locator: 'src/a.ts',
            source,
            language: 'node',
            syntaxKey,
            encodingFallback: false,
          },
          native
        );
        batch.enqueue(
          {
            locator: 'src/b.ts',
            source,
            language: 'node',
            syntaxKey,
            encodingFallback: false,
          },
          native
        );
        batch.flushRemainder(native);
        const telemetry = batch.metrics.telemetry();
        expect(finalizedLocators).toEqual(['src/a.ts']);
        expect(appliedConsumers.sort()).toEqual(['src/a.ts', 'src/b.ts']);
        expect(telemetry.candidateConsumerCount).toBe(2);
        expect(telemetry.uniqueSourceEncodeCount).toBe(1);
        expect(telemetry.computedSourceByteLengthCount).toBe(1);
        expect(telemetry.providedSourceByteLengthCount).toBe(0);
        expect(telemetry.sourceByteLengthAccountingCount).toBe(1);
        expect(telemetry.requestEncodeCount).toBe(1);
        expect(telemetry.finalizedConsumerCount).toBe(2);
        expect(telemetry.duplicateSyntaxConsumerCount).toBe(1);
        expect(telemetry.analysisInvocationCount).toBe(1);
        expect(telemetry.wasmCallCount).toBeLessThanOrEqual(1);
      });
    } finally {
      disposeContentAddressedFactSession(session);
    }
  });

  it('dedupes identical bytes across chunk boundaries', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const session = createContentAddressedFactSession();
    const source = 'export const v = 0;\n';
    const digest = 'b'.repeat(64);
    const syntaxKey = syntaxKeyFor(digest, 'node', native.artifactDigest?.value);
    let finalizedItems = 0;
    try {
      await runWithContentAddressedFactSession(session, async () => {
        const batch = new StructuralSourceRustBatchPrepare(null, () => {
          finalizedItems += 1;
        });
        const uniqueKeys = MAX_STRUCTURAL_BATCH_ITEMS + 50;
        for (let index = 0; index < uniqueKeys; index += 1) {
          batch.enqueue(
            {
              locator: `src/file-${String(index).padStart(4, '0')}.ts`,
              source,
              language: 'node',
              syntaxKey,
              encodingFallback: false,
            },
            native
          );
          batch.flushCompleteChunks(native);
        }
        batch.flushRemainder(native);
        const telemetry = batch.metrics.telemetry();
        expect(finalizedItems).toBeGreaterThan(0);
        expect(telemetry.candidateConsumerCount).toBe(uniqueKeys);
        expect(telemetry.uniqueSourceEncodeCount).toBe(1);
        expect(telemetry.computedSourceByteLengthCount).toBe(1);
        expect(telemetry.providedSourceByteLengthCount).toBe(0);
        expect(telemetry.sourceByteLengthAccountingCount).toBe(1);
        expect(telemetry.finalizedConsumerCount).toBe(uniqueKeys);
        expect(telemetry.consumerFilesPerBatch.reduce((sum, count) => sum + count, 0)).toBe(
          uniqueKeys
        );
        expect(telemetry.duplicateSyntaxConsumerCount).toBe(uniqueKeys - 1);
        expect(telemetry.analysisInvocationCount).toBe(1);
        expect(telemetry.wasmCallCount).toBeLessThanOrEqual(2);
      });
    } finally {
      disposeContentAddressedFactSession(session);
    }
  });

  it('does not share syntax keys across languages for identical bytes', () => {
    const wasmDigest = 'c'.repeat(64);
    const digest = 'd'.repeat(64);
    const nodeKey = syntaxKeyFor(digest, 'node', wasmDigest);
    const pythonKey = syntaxKeyFor(digest, 'python', wasmDigest);
    expect(nodeKey).not.toBe(pythonKey);
  });

  it('does not share syntax keys across artifact configuration versions', () => {
    const digest = 'e'.repeat(64);
    const left = syntaxKeyFor(digest, 'node', 'f'.repeat(64));
    const right = syntaxKeyFor(digest, 'node', '0123456789abcdef'.repeat(4));
    expect(left).not.toBe(right);
  });

  it('analyzes 551 identical eligible files once in wasm', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const session = createContentAddressedFactSession();
    const source = 'export const identical = 42;\n';
    const digest = 'f'.repeat(64);
    const syntaxKey = syntaxKeyFor(digest, 'node', native.artifactDigest?.value);
    let chunkReadyCount = 0;
    try {
      await runWithContentAddressedFactSession(session, async () => {
        const batch = new StructuralSourceRustBatchPrepare(null, () => {
          chunkReadyCount += 1;
        });
        for (let index = 0; index < 551; index += 1) {
          batch.enqueue(
            {
              locator: `src/copy-${String(index).padStart(4, '0')}.ts`,
              source,
              language: 'node',
              syntaxKey,
              encodingFallback: false,
            },
            native
          );
          batch.flushCompleteChunks(native);
        }
        batch.flushRemainder(native);
        const telemetry = batch.metrics.telemetry();
        expect(chunkReadyCount).toBeLessThanOrEqual(1);
        expect(telemetry.candidateConsumerCount).toBe(551);
        expect(telemetry.uniqueSourceEncodeCount).toBe(1);
        expect(telemetry.computedSourceByteLengthCount).toBe(1);
        expect(telemetry.providedSourceByteLengthCount).toBe(0);
        expect(telemetry.sourceByteLengthAccountingCount).toBe(1);
        expect(telemetry.requestEncodeCount).toBeLessThanOrEqual(1);
        expect(telemetry.finalizedConsumerCount).toBe(551);
        expect(telemetry.duplicateSyntaxConsumerCount).toBe(550);
        expect(telemetry.analysisInvocationCount).toBe(1);
        expect(telemetry.wasmCallCount).toBeLessThanOrEqual(1);
        expect(telemetry.singleItemBatchCount).toBeLessThanOrEqual(1);
      });
    } finally {
      disposeContentAddressedFactSession(session);
    }
  });

  it('accounts consumer files per batch across multiple chunks', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const session = createContentAddressedFactSession();
    const source = 'export const sharedChunk = 1;\n';
    try {
      await runWithContentAddressedFactSession(session, async () => {
        const batch = new StructuralSourceRustBatchPrepare(null, () => undefined);
        const uniqueCount = MAX_STRUCTURAL_BATCH_ITEMS + 40;
        for (let unique = 0; unique < uniqueCount; unique += 1) {
          const syntaxKey = syntaxKeyFor(
            String(unique).padStart(64, '0'),
            'node',
            native.artifactDigest?.value
          );
          batch.enqueue(
            {
              locator: `src/u-${String(unique).padStart(4, '0')}.ts`,
              source,
              language: 'node',
              syntaxKey,
              encodingFallback: false,
            },
            native
          );
          batch.flushCompleteChunks(native);
        }
        batch.flushRemainder(native);
        const telemetry = batch.metrics.telemetry();
        expect(telemetry.candidateConsumerCount).toBe(uniqueCount);
        expect(telemetry.uniqueSourceEncodeCount).toBe(uniqueCount);
        expect(telemetry.finalizedConsumerCount).toBe(uniqueCount);
        expect(telemetry.consumerFilesPerBatch.length).toBeGreaterThan(1);
        expect(telemetry.consumerFilesPerBatch.reduce((sum, count) => sum + count, 0)).toBe(
          uniqueCount
        );
      });
    } finally {
      disposeContentAddressedFactSession(session);
    }
  });
});
