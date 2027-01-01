import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { SourceDeclarationsPrepareProfile } from '../../src/providers/source-declarations-prepare-profile.js';
import {
  StructuralSourceRustBatchPrepare,
  planStructuralBatchChunks,
  tryRustSyntaxForFile,
  runStructuralBatchChunk,
  rustStructuralSyntaxConfiguration,
} from '../../src/providers/structural-source-native-prepare.js';
import {
  MAX_STRUCTURAL_BATCH_ITEMS as limit,
  MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES as budget,
} from '../../src/providers/rust-structural-source-batch-wire.js';
import type { GraphNativePort } from '../../src/ports/index.js';

// The profiler writes a full structured line to fd 2 as well as the artifact.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  writeSync: vi.fn(),
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe('structural source attribution', () => {
  const item = {
    source: 'def f(): pass',
    locator: 'f.py',
    digest: 'a'.repeat(64),
    language: 'python' as const,
    sourceUtf8ByteLength: 13,
  };
  it('splits only after exact count and byte limits and preserves order', () => {
    const dense = Array.from({ length: limit + 1 }, () => item);
    expect(planStructuralBatchChunks(dense).map((c) => c.length)).toEqual([limit, 1]);
    const large = { ...item, sourceUtf8ByteLength: budget - item.sourceUtf8ByteLength };
    expect(planStructuralBatchChunks([large, item, item])).toEqual([[large, item], [item]]);
    expect(planStructuralBatchChunks([])).toEqual([]);
  });
  it('distinguishes unavailable native syntax from an empty successful scan', () => {
    expect(tryRustSyntaxForFile(undefined, item.source, item.language)).toBeUndefined();
    expect(runStructuralBatchChunk({} as GraphNativePort, [item]).metrics.requestAttemptCount).toBe(
      0
    );
    expect(rustStructuralSyntaxConfiguration(null, undefined)).toBe('unknown:typescript');
    expect(rustStructuralSyntaxConfiguration('python', undefined)).toBe('python:typescript');
    expect(rustStructuralSyntaxConfiguration(null, 'digest')).toMatch(
      /^unknown:rust-structural:.*:digest$/
    );
  });
  it('counts duplicate consumers before and after the native flush', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('missing Rust port');
    const profile = new SourceDeclarationsPrepareProfile(true);
    const batch = new StructuralSourceRustBatchPrepare(profile);
    const pending = { ...item, syntaxKey: 'structural-profile-fixture', encodingFallback: false };
    batch.enqueue(pending, native);
    batch.enqueue(pending, native);
    batch.flushRemainder(undefined);
    expect(batch.includesPendingSyntaxKey(pending.syntaxKey)).toBe(true);
    batch.flushRemainder(native);
    batch.enqueue(pending, native);
    batch.flushCompleteChunks(native);
    batch.flushRemainder(native);
    expect(batch.metrics.telemetry()).toMatchObject({
      uniqueSourceEncodeCount: 1,
      batchCount: 1,
      duplicateSyntaxConsumerCount: 2,
      finalizedConsumerCount: 2,
      candidateConsumerCount: 3,
    });
  });
  it.each([true, false])(
    'accounts for exclusive wall and retains stats without fake durations (enabled=%s)',
    async (enabled) => {
      const dir = mkdtempSync(join(tmpdir(), 'graph-prepare-'));
      try {
        const file = join(dir, 'profile.json');
        vi.stubEnv('WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE_ARTIFACT', file);
        let now = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const profile = new SourceDeclarationsPrepareProfile(enabled);
        profile.notePreparePullMs(NaN);
        profile.notePreparePullMs(-1);
        profile.attributeExclusiveResidual();
        profile.add('other', NaN);
        profile.mergeNote('other');
        const scope = profile.beginFile();
        scope.add('matrixDecode', 0, { cacheHits: 1 });
        scope.add('matrixDecode', -1);
        scope.add('matrixDecode', 3, { inputBytes: 10, cacheMisses: 1 });
        scope.noteComputeOverhead(1);
        now = 5;
        scope.close();
        const next = profile.beginFile();
        now += 2;
        next.closeInto('exportParsing');
        next.closeWithoutPerFileResidual();
        expect(profile.time('pythonMetadata', () => ++now)).toBe(8);
        await expect(
          profile.timeAsync('generatedSourceDetection', async () => {
            ++now;
            throw new Error('decode');
          })
        ).rejects.toThrow('decode');
        profile.recordStats('matrixDecode', {
          callsProduced: 3,
          symbolsProduced: 1,
          retainedByteDelta: -2,
        });
        profile.noteStructuralBatchProductContext({
          totalInputCount: 0,
          restoredCount: 0,
          nativeEligibleCount: 0,
          nativeUniqueInputCount: 0,
          nativeConsumerCount: 0,
          typescriptFallbackCount: 0,
          rejectedCount: 0,
          telemetry: new StructuralSourceRustBatchPrepare().metrics.telemetry(),
        });
        profile.notePreparePullMs(12);
        profile.attributeExclusiveResidual();
        profile.attributeExclusiveResidual();
        expect(profile.namedPrepareMs()).toBe(enabled ? 11 : 0);
        expect(profile.perFileResidualTotalMs()).toBe(enabled ? 1 : 0);
        profile.finish();
        expect(writeSync).toHaveBeenCalledTimes(enabled ? 1 : 0);
        if (enabled)
          expect(writeSync).toHaveBeenCalledWith(
            2,
            expect.stringMatching(/^WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE=/)
          );
        if (enabled)
          expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
            knownPrepareMs: 11,
            unattributedPrepareMs: 1,
            structuralBatchProductTelemetry: { totalInputCount: 0 },
            buckets: {
              matrixDecode: {
                wallMs: 3,
                cacheHits: 1,
                cacheMisses: 1,
                inputBytes: 10,
                callsProduced: 3,
                symbolsProduced: 1,
                retainedByteDelta: -2,
              },
              prepareOrchestration: { wallMs: 3 },
            },
          });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});
