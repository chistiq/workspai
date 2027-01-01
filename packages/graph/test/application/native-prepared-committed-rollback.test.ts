import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  NativePartitionSession,
  projectExplicitPartitions,
} from '../../src/application/native-partition-session.js';
import { readReplayJournal } from '../../src/application/replay-journal.js';
import { truncateJournalAfterRecordCount } from '../../src/application/journal-compaction.js';
import {
  partitionIdFor,
  requestForFacts,
  verifiedComposeBinaryReady,
} from './fixtures/replay-stream-fixture.js';

const BUILD_PREPARE = 22;

describe.skipIf(!verifiedComposeBinaryReady())('prepared vs committed transactional safety', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousWal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-tx-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-tx-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
    delete process.env.WORKSPAI_GRAPH_RUST_WAL;
  });

  afterEach(async () => {
    delete process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT;
    if (previousWal === undefined) delete process.env.WORKSPAI_GRAPH_RUST_WAL;
    else process.env.WORKSPAI_GRAPH_RUST_WAL = previousWal;
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  });

  it('does not reuse abandoned prepared output after journal cut before FINALIZE', async () => {
    const request = requestForFacts(1);
    const evaluatedAt = '2026-10-02T00:00:00.000Z';
    let session = await NativePartitionSession.open(request, evaluatedAt);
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
      await session.upsertIfChanged(id, changed, semanticFactCanonical, evaluatedAt);
      const edit = await session.commit(request, evaluatedAt);
      expect(edit.factDigest).not.toBe(cold.factDigest);

      const journalPath = join(session.directory, 'journal.rjnl');
      const manifest = JSON.parse(
        readFileSync(join(session.directory, 'session.json'), 'utf8')
      ) as {
        sessionId: string;
      };
      const frames = readReplayJournal(readFileSync(journalPath), manifest.sessionId, {
        requireFinish: false,
      });
      const lastPrepare = frames
        .map((frame, index) => (frame.kind === BUILD_PREPARE ? index : -1))
        .filter((index) => index >= 0)
        .at(-1);
      expect(lastPrepare).toBeDefined();
      await session.shutdown();
      truncateJournalAfterRecordCount(session.directory, manifest.sessionId, lastPrepare! + 1);

      session = await NativePartitionSession.resume(session.directory);
      await session.beginBuild();
      const after = await session.commit(request, evaluatedAt);
      expect(after.factDigest).toBe(cold.factDigest);
      expect(after.factDigest).not.toBe(edit.factDigest);
      expect(after.recomputed).toBe(true);
    } finally {
      await session.close();
    }
  }, 180_000);

  it('rolls back live Node maps on abort so a changed retry is resent', async () => {
    const request = requestForFacts(1);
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
      const firstBytes = await session.upsertIfChanged(
        id,
        changed,
        semanticFactCanonical,
        evaluatedAt
      );
      expect(firstBytes).toBeGreaterThan(0);
      await session.drainTransportForTest();
      await session.abortBuild();

      await session.beginBuild();
      const retryBytes = await session.upsertIfChanged(
        id,
        changed,
        semanticFactCanonical,
        evaluatedAt
      );
      expect(retryBytes).toBeGreaterThan(0);
      const retry = await session.commit({ ...request, sources: [changed] }, evaluatedAt);
      expect(retry.factDigest).not.toBe(cold.factDigest);
      expect(session.encodedPartitionCount()).toBeGreaterThan(0);
    } finally {
      await session.close();
    }
  }, 180_000);
});
