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
import { ReplayJournal } from '../../src/application/replay-journal.js';
import {
  partitionIdFor,
  requestForFacts,
  verifiedComposeBinaryReady,
} from './fixtures/replay-stream-fixture.js';

describe.skipIf(!verifiedComposeBinaryReady())('journal maintenance handle recovery', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousWal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-maint-fail-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-maint-fail-snapshot-'));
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

  it('recovers the journal handle after compact reopen fails post-rename', async () => {
    const request = {
      ...requestForFacts(1),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-10-02T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    const originalReopen = ReplayJournal.reopen;
    try {
      const source = projectExplicitPartitions(request.sources[0]!)[0]!;
      const id = partitionIdFor(source);
      await session.beginBuild();
      await session.upsertIfChanged(id, source, semanticFactCanonical, evaluatedAt);
      const cold = await session.commit(request, evaluatedAt);

      session.forceJournalSoftAgeForTest();
      await session.beginBuild();
      ReplayJournal.reopen = (() => {
        throw new Error('probe-maintenance-reopen-fault');
      }) as typeof ReplayJournal.reopen;
      const committed = await session.commit(request, evaluatedAt);
      expect(committed.factDigest).toBe(cold.factDigest);
      expect(session.journalMaintenanceFailureReasonForTest()).toContain(
        'probe-maintenance-reopen-fault'
      );

      ReplayJournal.reopen = originalReopen;
      await session.beginBuild();
      expect(session.journalHandleNeedsRecoveryForTest()).toBe(false);
      const after = await session.commit(request, evaluatedAt);
      expect(after.factDigest).toBe(cold.factDigest);
    } finally {
      ReplayJournal.reopen = originalReopen;
      await session.close();
    }
  }, 180_000);
});
