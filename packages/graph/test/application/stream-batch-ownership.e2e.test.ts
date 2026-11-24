import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import { createRepositoryFilesProvider } from '../../src/providers/repository-files.js';
import type { GraphFactBatch, GraphProviderRuntime } from '../../src/contracts/index.js';
import type { GraphProviderCollectionRequest } from '../../src/contracts/provider.js';

describe('bounded stream batch ownership', () => {
  const roots: string[] = [];
  const priorEnv = {
    journal: process.env.WORKSPAI_GRAPH_JOURNAL_ROOT,
    snapshot: process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT,
  };

  afterEach(async () => {
    await disposeResidentSessions();
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
    if (priorEnv.journal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = priorEnv.journal;
    if (priorEnv.snapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = priorEnv.snapshot;
  });

  it('isolates reused fact.evidence arrays across yields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspai-stream-evidence-'));
    roots.push(dir);
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'b.ts'), 'export const b = 2;\n');
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = mkdtempSync(
      join(tmpdir(), 'workspai-stream-journal-')
    );
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = mkdtempSync(
      join(tmpdir(), 'workspai-stream-snapshot-')
    );
    roots.push(process.env.WORKSPAI_GRAPH_JOURNAL_ROOT, process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT);

    const base = createRepositoryFilesProvider();
    const factBuffer: GraphFactBatch['facts'][number][] = [];
    const diagnosticsBuffer: GraphFactBatch['diagnostics'][number][] = [];
    const evidenceBuffer: GraphFactBatch['facts'][number]['evidence'][number][] = [];
    const inputsBuffer: GraphFactBatch['inputs'][number][] = [];
    const processingBuffer: GraphFactBatch['processing'][number][] = [];
    let yielded = 0;

    const provider: GraphProviderRuntime = {
      ...base,
      partitionStream: async function* (request: GraphProviderCollectionRequest) {
        if (!base.partitionStream) throw new Error('partition-stream-missing');
        // Exercise a third-party materialized provider's borrowed evidence.
        // The standard repository provider now emits compact-only batches.
        for await (const batch of base.partitionStream({
          ...request,
          consumeSourceFileNativeCompact: false,
        })) {
          if (batch.facts.length === 0) {
            yield batch;
            continue;
          }
          const firstEvidence = batch.facts[0]?.evidence ?? [];
          evidenceBuffer.splice(0, evidenceBuffer.length, ...firstEvidence);
          factBuffer.splice(
            0,
            factBuffer.length,
            ...batch.facts.map((fact) => ({ ...fact, evidence: evidenceBuffer }))
          );
          diagnosticsBuffer.splice(0, diagnosticsBuffer.length, ...batch.diagnostics);
          inputsBuffer.splice(
            0,
            inputsBuffer.length,
            ...batch.inputs.map((input) => ({ ...input, digest: { ...input.digest } }))
          );
          processingBuffer.splice(
            0,
            processingBuffer.length,
            ...batch.processing.map((entry) => ({
              ...entry,
              input: { ...entry.input, digest: { ...entry.input.digest } },
              diagnostics: [...entry.diagnostics],
            }))
          );
          yielded += 1;
          yield {
            ...batch,
            facts: factBuffer,
            diagnostics: diagnosticsBuffer,
            inputs: inputsBuffer,
            processing: processingBuffer,
          };
        }
      },
    };

    const result = await buildNodeRepoGraph({
      root: dir,
      providers: [provider],
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    });

    expect(result.status).toBe('complete');
    expect(yielded).toBeGreaterThanOrEqual(2);
    expect(result.nativeSnapshot?.factDigest.value).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(base.manifest.capabilities)).toBe(false);

    // Provider aliases remain mutable after the build; admission must not have
    // frozen the shared yield buffers in place.
    expect(() => {
      evidenceBuffer.push({
        id: 'evidence:post-yield',
        sourceKind: 'file',
        relativeLocator: 'c.ts',
        digest: { algorithm: 'sha256', value: 'b'.repeat(64) },
      } as (typeof evidenceBuffer)[number]);
      diagnosticsBuffer.push({
        code: 'GRAPH_TEST_POST_YIELD',
        severity: 'info',
        path: '/test',
        message: 'post-yield mutation',
      } as (typeof diagnosticsBuffer)[number]);
      inputsBuffer[0]!.digest.value = 'c'.repeat(64);
      processingBuffer[0]!.input.digest.value = 'd'.repeat(64);
      (processingBuffer[0]!.diagnostics as typeof diagnosticsBuffer).push({
        code: 'GRAPH_TEST_POST_PROCESSING',
        severity: 'info',
        path: '/test',
        message: 'mutable',
      });
    }).not.toThrow();
  });
});
