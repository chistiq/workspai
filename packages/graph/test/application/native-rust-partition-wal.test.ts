import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  NativePartitionSession,
  projectExplicitPartitions,
} from '../../src/application/native-partition-session.js';
import {
  partitionIdFor,
  requestForFacts,
  verifiedComposeBinaryReady,
} from './fixtures/replay-stream-fixture.js';

const WAL_HEADER_BYTES = 8;

function walPath(directory: string): string {
  return join(directory, 'partition.rwal');
}

function walByteLength(directory: string): number {
  const path = walPath(directory);
  if (!existsSync(path)) return 0;
  return statSync(path).size;
}

function walLooksLikeHeaderOnly(directory: string): boolean {
  const path = walPath(directory);
  if (!existsSync(path)) return true;
  const bytes = readFileSync(path);
  return bytes.byteLength === WAL_HEADER_BYTES && bytes.subarray(0, 4).toString('ascii') === 'RWAL';
}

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

describe.skipIf(!verifiedComposeBinaryReady())('Rust partition WAL recovery', () => {
  let session: NativePartitionSession | undefined;
  let journalRoot = '';
  let snapshotRoot = '';
  let previousWal: string | undefined;
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-wal-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-wal-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  });

  afterEach(async () => {
    if (session) await session.close();
    session = undefined;
    delete process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT;
    delete process.env.WORKSPAI_GRAPH_WAL_FAULT;
    if (previousWal === undefined) delete process.env.WORKSPAI_GRAPH_RUST_WAL;
    else process.env.WORKSPAI_GRAPH_RUST_WAL = previousWal;
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  });

  it('does not create the experimental WAL unless explicitly enabled', async () => {
    delete process.env.WORKSPAI_GRAPH_RUST_WAL;
    const request = requestForFacts(1);
    session = await NativePartitionSession.open(request, '2026-09-22T00:00:00.000Z');
    expect(existsSync(walPath(session.directory))).toBe(false);
  });

  it('keeps WAL size stable across restarts when Node journal is recovery authority', async () => {
    process.env.WORKSPAI_GRAPH_RUST_WAL = '1';
    const request = requestForFacts(3);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    session = await NativePartitionSession.open(request, evaluatedAt);

    const cold = await completeStreamBuild(session, request, evaluatedAt);
    const membership = [...session.residentPartitionIds()].sort();
    expect(membership.length).toBeGreaterThan(0);
    const afterColdBytes = walByteLength(session.directory);
    expect(afterColdBytes).toBeGreaterThan(WAL_HEADER_BYTES);

    await session.restartFromDurableJournal();
    expect(session.isJournalReplayUsable()).toBe(true);
    expect([...session.residentPartitionIds()].sort()).toEqual(membership);
    expect(walLooksLikeHeaderOnly(session.directory)).toBe(true);
    const afterRestart1 = walByteLength(session.directory);

    await session.restartFromDurableJournal();
    expect([...session.residentPartitionIds()].sort()).toEqual(membership);
    expect(walByteLength(session.directory)).toBe(afterRestart1);
    expect(walLooksLikeHeaderOnly(session.directory)).toBe(true);

    await session.beginBuild();
    const warm = await session.commit(request, evaluatedAt);
    expect(warm.factDigest).toBe(cold);
    expect(warm.recomputed).toBe(false);
    expect(walByteLength(session.directory)).toBe(afterRestart1);

    const slices = projectExplicitPartitions(request.sources[0]!);
    const edited = slices[0]!;
    await session.beginBuild();
    await session.upsertIfChanged(
      partitionIdFor(edited),
      {
        ...edited,
        batch: {
          ...edited.batch,
          facts: edited.batch.facts.map((fact) => ({
            ...fact,
            confidence: 0.5,
          })),
        },
      },
      semanticFactCanonical,
      evaluatedAt
    );
    const editedDigest = (await session.commit(request, evaluatedAt)).factDigest;
    expect(editedDigest).not.toBe(cold);
    const afterEditBytes = walByteLength(session.directory);
    expect(afterEditBytes).toBeGreaterThan(afterRestart1);

    await session.compactDurableJournal();
    expect(walLooksLikeHeaderOnly(session.directory)).toBe(true);
    expect([...session.residentPartitionIds()].sort().length).toBe(membership.length);

    await session.restartFromDurableJournal();
    expect(walByteLength(session.directory)).toBe(WAL_HEADER_BYTES);
    await session.beginBuild();
    const afterCompactRestart = await session.commit(request, evaluatedAt);
    expect(afterCompactRestart.factDigest).toBe(editedDigest);
    expect(afterCompactRestart.recomputed).toBe(false);
  }, 180_000);

  it('recovers the last committed state when replay is interrupted', async () => {
    process.env.WORKSPAI_GRAPH_RUST_WAL = '1';
    const request = requestForFacts(4);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    session = await NativePartitionSession.open(request, evaluatedAt);
    const cold = await completeStreamBuild(session, request, evaluatedAt);
    const membership = [...session.residentPartitionIds()].sort();
    expect(walByteLength(session.directory)).toBeGreaterThan(WAL_HEADER_BYTES);

    process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT = 'child-exit';
    await expect(session.restartFromDurableJournal()).rejects.toThrow(
      /session-exit|journal-replay/
    );
    delete process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT;

    await session.restartFromDurableJournal();
    expect(session.isJournalReplayUsable()).toBe(true);
    expect([...session.residentPartitionIds()].sort()).toEqual(membership);
    expect(walLooksLikeHeaderOnly(session.directory)).toBe(true);

    await session.beginBuild();
    const recovered = await session.commit(request, evaluatedAt);
    expect(recovered.factDigest).toBe(cold);
    expect(recovered.recomputed).toBe(false);
  }, 180_000);

  it('recovers when the child crashes during WAL checkpoint reset', async () => {
    process.env.WORKSPAI_GRAPH_RUST_WAL = '1';
    const request = requestForFacts(3);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    session = await NativePartitionSession.open(request, evaluatedAt);
    const cold = await completeStreamBuild(session, request, evaluatedAt);
    const membership = [...session.residentPartitionIds()].sort();
    expect(walByteLength(session.directory)).toBeGreaterThan(WAL_HEADER_BYTES);

    process.env.WORKSPAI_GRAPH_WAL_FAULT = 'checkpoint-before-rename';
    await expect(session.restartFromDurableJournal()).rejects.toThrow(
      /session-exit|journal-replay|unexpected-eof/
    );
    delete process.env.WORKSPAI_GRAPH_WAL_FAULT;

    await session.restartFromDurableJournal();
    expect(session.isJournalReplayUsable()).toBe(true);
    expect([...session.residentPartitionIds()].sort()).toEqual(membership);
    expect(walLooksLikeHeaderOnly(session.directory)).toBe(true);
    expect(existsSync(join(session.directory, 'partition.rwal.next'))).toBe(false);

    await session.beginBuild();
    const recovered = await session.commit(request, evaluatedAt);
    expect(recovered.factDigest).toBe(cold);
    expect(recovered.recomputed).toBe(false);
  }, 180_000);

  it('recovers when the child crashes after WAL checkpoint rename', async () => {
    process.env.WORKSPAI_GRAPH_RUST_WAL = '1';
    const request = requestForFacts(2);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    session = await NativePartitionSession.open(request, evaluatedAt);
    const cold = await completeStreamBuild(session, request, evaluatedAt);
    const membership = [...session.residentPartitionIds()].sort();

    process.env.WORKSPAI_GRAPH_WAL_FAULT = 'checkpoint-after-rename';
    await expect(session.restartFromDurableJournal()).rejects.toThrow(
      /session-exit|journal-replay|unexpected-eof/
    );
    delete process.env.WORKSPAI_GRAPH_WAL_FAULT;
    expect(walLooksLikeHeaderOnly(session.directory)).toBe(true);

    await session.restartFromDurableJournal();
    expect(session.isJournalReplayUsable()).toBe(true);
    expect([...session.residentPartitionIds()].sort()).toEqual(membership);
    expect(walLooksLikeHeaderOnly(session.directory)).toBe(true);

    await session.beginBuild();
    const recovered = await session.commit(request, evaluatedAt);
    expect(recovered.factDigest).toBe(cold);
    expect(recovered.recomputed).toBe(false);
  }, 180_000);
});
