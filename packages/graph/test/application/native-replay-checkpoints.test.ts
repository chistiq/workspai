import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import { truncateJournalAfterRecordCount } from '../../src/application/journal-compaction.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import {
  NativePartitionSession,
  projectExplicitPartitions,
} from '../../src/application/native-partition-session.js';
import { readReplayJournal } from '../../src/application/replay-journal.js';
import {
  partitionIdFor,
  requestForFacts,
  verifiedComposeBinaryReady,
} from './fixtures/replay-stream-fixture.js';

const BUILD_BEGIN = 20;
const BUILD_MEMBERSHIP = 25;
const BUILD_PREPARE = 22;
const BUILD_FINALIZE = 23;

async function completeStreamBuild(
  session: NativePartitionSession,
  request: ReturnType<typeof requestForFacts>,
  evaluatedAt: string
): Promise<string> {
  session.enableBuildMembershipBatch();
  await session.beginBuild();
  const source = request.sources[0]!;
  await session.beginProviderGeneration(source);
  for (const partitionSource of projectExplicitPartitions(source)) {
    await session.stageProviderGenerationPartition(
      partitionIdFor(partitionSource),
      partitionSource,
      semanticFactCanonical,
      evaluatedAt
    );
  }
  await session.flushOpenProviderGenerationToWire();
  await session.finalizeStagedProviderMembershipOnWire();
  const committed = await session.commit(request, evaluatedAt);
  return committed.factDigest;
}

async function completeLegacyGenerationBuild(
  session: NativePartitionSession,
  request: ReturnType<typeof requestForFacts>,
  evaluatedAt: string
): Promise<string> {
  await session.beginBuild();
  const source = request.sources[0]!;
  await session.beginProviderGeneration(source);
  for (const partitionSource of projectExplicitPartitions(source)) {
    await session.stageProviderGenerationPartition(
      partitionIdFor(partitionSource),
      partitionSource,
      semanticFactCanonical,
      evaluatedAt
    );
  }
  await session.flushOpenProviderGenerationToWire();
  const committed = await session.commit(request, evaluatedAt);
  return committed.factDigest;
}

function journalSessionId(directory: string): string {
  const manifest = JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')) as {
    sessionId: string;
  };
  return manifest.sessionId;
}

function frameIndexWhere(
  directory: string,
  sessionId: string,
  predicate: (kind: number, index: number) => boolean,
  skip = 0
): number {
  const frames = readReplayJournal(readFileSync(join(directory, 'journal.rjnl')), sessionId, {
    requireFinish: false,
  });
  let seen = 0;
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index]!;
    if (predicate(frame.kind, index)) {
      if (seen >= skip) return index + 1;
      seen += 1;
    }
  }
  throw new Error('journal-checkpoint-not-found');
}

describe.skipIf(!verifiedComposeBinaryReady())('transactional replay checkpoints', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-checkpoint-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-checkpoint-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  });

  afterEach(() => {
    if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
    if (snapshotRoot) rmSync(snapshotRoot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
  });

  it.each([
    [
      'after second BUILD_BEGIN',
      (dir: string, sid: string) => frameIndexWhere(dir, sid, (k) => k === BUILD_BEGIN, 1),
    ],
    [
      'before membership on second build',
      (dir: string, sid: string) =>
        Math.max(0, frameIndexWhere(dir, sid, (k) => k === BUILD_MEMBERSHIP, 1) - 1),
    ],
    [
      'after membership on second build',
      (dir: string, sid: string) => frameIndexWhere(dir, sid, (k) => k === BUILD_MEMBERSHIP, 1),
    ],
    [
      'after prepare on second build',
      (dir: string, sid: string) => frameIndexWhere(dir, sid, (k) => k === BUILD_PREPARE, 1),
    ],
  ])(
    'recovers prior commit when truncated %s',
    async (_label, resolveIndex) => {
      const request = requestForFacts(17);
      const evaluatedAt = '2026-09-22T00:00:00.000Z';
      let session = await NativePartitionSession.open(request, evaluatedAt);
      try {
        const digest = await completeStreamBuild(session, request, evaluatedAt);
        const sessionId = journalSessionId(session.directory);
        await completeStreamBuild(session, request, evaluatedAt);
        const keep = (resolveIndex as (dir: string, sid: string) => number)(
          session.directory,
          sessionId
        );
        await session.shutdown();
        truncateJournalAfterRecordCount(session.directory, sessionId, keep);
        session = await NativePartitionSession.resume(session.directory);
        await session.beginBuild();
        const warm = await session.commit(request, evaluatedAt);
        expect(warm.factDigest).toBe(digest);
        // Truncation after BUILD_PREPARE discards a prepared candidate and must
        // invalidate the packed response cache. Digest still matches committed
        // partitions; recomputed may be true. Earlier cut points keep the cache.
        if (_label !== 'after prepare on second build') {
          expect(warm.recomputed).toBe(false);
        }
      } finally {
        await session.close();
      }
    },
    120_000
  );

  it('survives compact and an explicit child restart', async () => {
    const request = requestForFacts(3);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const digest = await completeStreamBuild(session, request, evaluatedAt);
      await session.beginBuild();
      await session.abortBuild();
      await session.compactDurableJournal();
      await session.restartFromDurableJournal();
      expect(session.isJournalReplayUsable()).toBe(true);
      await session.beginBuild();
      const warm = await session.commit(request, evaluatedAt);
      expect(warm.factDigest).toBe(digest);
      expect(warm.recomputed).toBe(false);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('compacts journals to the last complete build and preserves digest', async () => {
    const request = requestForFacts(5);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const first = await completeStreamBuild(session, request, evaluatedAt);
      const framesBefore = readReplayJournal(
        readFileSync(join(session.directory, 'journal.rjnl')),
        journalSessionId(session.directory),
        { requireFinish: false }
      ).length;
      await session.beginBuild();
      await session.abortBuild();
      const framesMid = readReplayJournal(
        readFileSync(join(session.directory, 'journal.rjnl')),
        journalSessionId(session.directory),
        { requireFinish: false }
      ).length;
      expect(framesMid).toBeGreaterThan(framesBefore);
      await session.compactDurableJournal();
      const framesAfter = readReplayJournal(
        readFileSync(join(session.directory, 'journal.rjnl')),
        journalSessionId(session.directory),
        { requireFinish: false }
      ).length;
      expect(framesAfter).toBeLessThan(framesMid);
      await session.beginBuild();
      const warm = await session.commit(request, evaluatedAt);
      expect(warm.factDigest).toBe(first);
      expect(warm.recomputed).toBe(false);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('compacts a fully warm build into a self-contained state image', async () => {
    const request = requestForFacts(7);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const coldDigest = await completeStreamBuild(session, request, evaluatedAt);
      const coldPartitionIds = [...session.residentPartitionIds()].sort();
      const warmDigest = await completeStreamBuild(session, request, evaluatedAt);
      expect(warmDigest).toBe(coldDigest);
      expect(session.encodedPartitionCount()).toBe(0);

      await session.compactDurableJournal();
      await session.restartFromDurableJournal();
      expect([...session.residentPartitionIds()].sort()).toEqual(coldPartitionIds);
      await session.beginBuild();
      const afterRestart = await session.commit(request, evaluatedAt);
      expect(afterRestart.factDigest).toBe(coldDigest);
      expect(afterRestart.recomputed).toBe(false);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('preserves removals through compaction and re-encodes re-added partitions', async () => {
    const full = requestForFacts(5);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(full, evaluatedAt);
    try {
      const fullDigest = await completeStreamBuild(session, full, evaluatedAt);
      const slices = projectExplicitPartitions(full.sources[0]!);
      const removed = slices.slice(3, 5);
      await session.beginBuild();
      for (const source of removed) await session.remove(partitionIdFor(source));
      const reduced = await session.commit(full, evaluatedAt);
      const reducedDigest = reduced.factDigest;
      expect(reducedDigest).not.toBe(fullDigest);
      const reducedPartitionIds = [...session.residentPartitionIds()].sort();
      expect(reducedPartitionIds).toHaveLength(slices.length - removed.length);

      await session.compactDurableJournal();
      await session.restartFromDurableJournal();
      expect([...session.residentPartitionIds()].sort()).toEqual(reducedPartitionIds);
      await session.beginBuild();
      for (const source of removed) {
        await session.upsertIfChanged(
          partitionIdFor(source),
          source,
          semanticFactCanonical,
          evaluatedAt
        );
      }
      const restored = await session.commit(full, evaluatedAt);
      expect(restored.factDigest).toBe(fullDigest);
      expect(session.encodedPartitionCount()).toBe(2);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('retains unchanged members declared by a legacy generation commit', async () => {
    const request = requestForFacts(4);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const cold = await completeLegacyGenerationBuild(session, request, evaluatedAt);
      const warm = await completeLegacyGenerationBuild(session, request, evaluatedAt);
      expect(warm).toBe(cold);
      expect(session.encodedPartitionCount()).toBe(0);
      const partitionIds = [...session.residentPartitionIds()].sort();

      await session.compactDurableJournal();
      await session.restartFromDurableJournal();
      expect([...session.residentPartitionIds()].sort()).toEqual(partitionIds);
      await session.beginBuild();
      const afterRestart = await session.commit(request, evaluatedAt);
      expect(afterRestart.factDigest).toBe(cold);
      expect(afterRestart.recomputed).toBe(false);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('resumes a truncated finalized journal in a fresh process', async () => {
    const request = requestForFacts(3);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const digest = await completeStreamBuild(session, request, evaluatedAt);
      writeFileSync(
        join(session.directory, 'replay-request.json'),
        JSON.stringify({ request, evaluatedAt })
      );
      const sessionId = journalSessionId(session.directory);
      const directory = await session.abandon();
      truncateJournalAfterRecordCount(
        directory,
        sessionId,
        frameIndexWhere(directory, sessionId, (k) => k === BUILD_FINALIZE, 0)
      );
      const manifestPath = join(directory, 'session.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        pid: number;
        startTicks: string;
      };
      manifest.pid = 999999;
      manifest.startTicks = '1';
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const worker = fileURLToPath(new URL('./helpers/resume-session-commit.ts', import.meta.url));
      const output = execFileSync(process.execPath, ['--import', 'tsx', worker, directory], {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env: {
          ...process.env,
          WORKSPAI_GRAPH_JOURNAL_ROOT: journalRoot,
          WORKSPAI_GRAPH_SNAPSHOT_ROOT: snapshotRoot,
        },
        encoding: 'utf8',
      });
      const parsed = JSON.parse(output.trim()) as { factDigest: string };
      expect(parsed.factDigest).toBe(digest);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('compacts PM4 cold/warm builds and restarts with matching digest', async () => {
    const request = {
      ...requestForFacts(3),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
      const cold = await completeStreamBuild(session, request, evaluatedAt);
      const warm = await completeStreamBuild(session, request, evaluatedAt);
      expect(warm).toBe(cold);
      const journalBefore = readFileSync(join(session.directory, 'journal.rjnl'));
      expect(journalBefore.includes(Buffer.from('PM4\0'))).toBe(true);

      await session.compactDurableJournal();
      const journalAfter = readFileSync(join(session.directory, 'journal.rjnl'));
      expect(journalAfter.includes(Buffer.from('PM4\0'))).toBe(true);
      expect(journalAfter.byteLength).toBeLessThan(journalBefore.byteLength);

      await session.restartFromDurableJournal();
      expect(session.isJournalReplayUsable()).toBe(true);
      await session.beginBuild();
      const afterRestart = await session.commit(request, evaluatedAt);
      expect(afterRestart.factDigest).toBe(cold);
      expect(afterRestart.recomputed).toBe(false);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('preserves PM4 removals and re-adds through compact and restart', async () => {
    const full = {
      ...requestForFacts(5),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(full, evaluatedAt);
    try {
      const fullDigest = await completeStreamBuild(session, full, evaluatedAt);
      const slices = projectExplicitPartitions(full.sources[0]!);
      const removed = slices.slice(3, 5);
      await session.beginBuild();
      for (const source of removed) await session.remove(partitionIdFor(source));
      const reduced = await session.commit(full, evaluatedAt);
      expect(reduced.factDigest).not.toBe(fullDigest);
      const reducedPartitionIds = [...session.residentPartitionIds()].sort();

      await session.compactDurableJournal();
      await session.restartFromDurableJournal();
      expect([...session.residentPartitionIds()].sort()).toEqual(reducedPartitionIds);

      await session.beginBuild();
      for (const source of removed) {
        await session.upsertIfChanged(
          partitionIdFor(source),
          source,
          semanticFactCanonical,
          evaluatedAt
        );
      }
      const restored = await session.commit(full, evaluatedAt);
      expect(restored.factDigest).toBe(fullDigest);
      expect(session.encodedPartitionCount()).toBe(2);
    } finally {
      await session.close();
    }
  }, 120_000);
});
