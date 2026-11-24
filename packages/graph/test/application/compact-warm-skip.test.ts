import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  partitionCompactWarmKey,
  partitionFingerprintCompactV3,
  encodeNativeCompactPartitionFacts,
} from '../../src/application/compact-native-partition.js';
import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import {
  NativePartitionSession,
  projectExplicitPartitions,
} from '../../src/application/native-partition-session.js';
import {
  partitionIdFor,
  requestForFacts,
  verifiedComposeBinaryReady,
} from './fixtures/replay-stream-fixture.js';

describe('partitionCompactWarmKey', () => {
  it('matches for identical sources and diverges when fact confidence changes', () => {
    const request = requestForFacts(1);
    const source = projectExplicitPartitions(request.sources[0]!)[0]!;
    const first = partitionCompactWarmKey(source);
    expect(partitionCompactWarmKey(source)).toBe(first);
    const changed = {
      ...source,
      batch: {
        ...source.batch,
        facts: source.batch.facts.map((fact) => ({ ...fact, confidence: 0.25 })),
      },
    };
    expect(partitionCompactWarmKey(changed)).not.toBe(first);
    const encoded = encodeNativeCompactPartitionFacts(source.batch.facts);
    const fingerprint = partitionFingerprintCompactV3(source, encoded.compactBatch);
    expect(fingerprint).toHaveLength(64);
  });
});

describe.skipIf(!verifiedComposeBinaryReady())('compact warm skip without re-encode', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousWal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-warm-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-warm-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
    delete process.env.WORKSPAI_GRAPH_RUST_WAL;
  });

  afterEach(() => {
    if (previousWal === undefined) delete process.env.WORKSPAI_GRAPH_RUST_WAL;
    else process.env.WORKSPAI_GRAPH_RUST_WAL = previousWal;
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  });

  it('skips identical compact upserts after the warm key is recorded', async () => {
    const request = {
      ...requestForFacts(1),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-10-02T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const source = projectExplicitPartitions(request.sources[0]!)[0]!;
      const id = partitionIdFor(source);
      await session.beginBuild();
      const first = await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt);
      expect(first).toBeGreaterThan(0);
      await session.commit(request, evaluatedAt);

      await session.beginBuild();
      const second = await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt);
      expect(second).toBe(0);
      expect(session.partitionUnchanged(id, source, semanticFactCanonical, evaluatedAt)).toBe(true);

      const changed = {
        ...source,
        batch: {
          ...source.batch,
          facts: source.batch.facts.map((fact) => ({ ...fact, confidence: 0.4 })),
        },
      };
      const third = await session.upsertIfChanged(id, changed, semanticFactCanonical, evaluatedAt);
      expect(third).toBeGreaterThan(0);
      await session.commit(request, evaluatedAt);
    } finally {
      await session.close();
    }
  }, 180_000);

  it('restores warm keys on abort so committed identity still skips', async () => {
    const request = {
      ...requestForFacts(1),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-10-02T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const source = projectExplicitPartitions(request.sources[0]!)[0]!;
      const id = partitionIdFor(source);
      await session.beginBuild();
      await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt);
      await session.commit(request, evaluatedAt);

      const changed = {
        ...source,
        batch: {
          ...source.batch,
          facts: source.batch.facts.map((fact) => ({ ...fact, confidence: 0.7 })),
        },
      };
      await session.beginBuild();
      await session.upsertIfChanged(id, changed, semanticFactCanonical, evaluatedAt);
      await session.abortBuild();

      await session.beginBuild();
      const retry = await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt);
      expect(retry).toBe(0);
    } finally {
      await session.close();
    }
  }, 180_000);

  it('does not warm-skip a changed partition after provider-generation abort', async () => {
    const request = {
      ...requestForFacts(1),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-10-02T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const source = projectExplicitPartitions(request.sources[0]!)[0]!;
      const id = partitionIdFor(source);
      await session.beginBuild();
      await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt);
      const cold = await session.commit(request, evaluatedAt);

      const changed = {
        ...source,
        batch: {
          ...source.batch,
          facts: source.batch.facts.map((fact) => ({ ...fact, confidence: 0.5 })),
        },
      };
      await session.beginBuild();
      await session.beginProviderGeneration(changed);
      const first = await session.stageProviderGenerationPartition(
        id,
        changed,
        semanticFactCanonical,
        evaluatedAt
      );
      expect(first).toBeGreaterThan(0);
      await session.abortProviderGeneration();

      await session.beginProviderGeneration(changed);
      const retry = await session.stageProviderGenerationPartition(
        id,
        changed,
        semanticFactCanonical,
        evaluatedAt
      );
      expect(retry).toBeGreaterThan(0);
      await session.commitProviderGeneration();
      const after = await session.commit(
        { ...request, sources: [{ ...request.sources[0]!, batch: changed.batch }] },
        evaluatedAt
      );
      expect(after.factDigest).not.toBe(cold.factDigest);
    } finally {
      await session.close();
    }
  }, 180_000);
});
