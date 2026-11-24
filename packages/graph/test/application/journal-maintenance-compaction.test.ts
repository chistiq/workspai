import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

describe.skipIf(!verifiedComposeBinaryReady())('journal soft maintenance after FINALIZE', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousWal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-maint-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-maint-snapshot-'));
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

  it('compacts the authoritative journal after durable FINALIZE when soft age fires', async () => {
    const request = {
      ...requestForFacts(2),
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
      const afterFirst = session.journalRecordCountForTest();

      await session.beginBuild();
      expect(await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt)).toBe(0);
      const warm = await session.commit(request, evaluatedAt);
      expect(warm.factDigest).toBe(cold.factDigest);
      const grown = session.journalRecordCountForTest();
      expect(grown).toBeGreaterThan(afterFirst);

      session.forceJournalSoftAgeForTest();
      await session.beginBuild();
      expect(await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt)).toBe(0);
      await session.commit(request, evaluatedAt);
      const compacted = session.journalRecordCountForTest();
      expect(compacted).toBeLessThan(grown);
      expect(compacted).toBeLessThanOrEqual(afterFirst);
    } finally {
      await session.close();
    }
  }, 180_000);

  it('compacts an empty committed image after the last partition is removed', async () => {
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

      session.forceJournalSoftAgeForTest();
      await session.beginBuild();
      await session.remove(id);
      const empty = await session.commit({ ...request, sources: [] }, evaluatedAt);
      expect(empty.native.facts).toBe(0);
      expect(session.residentPartitionIds()).toHaveLength(0);
      expect(session.journalRecordCountForTest()).toBeGreaterThan(0);
    } finally {
      await session.close();
    }
  }, 180_000);
});
