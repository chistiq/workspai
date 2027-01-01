import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  NativePartitionSession,
  decodeBuildMembershipTableForTest,
  encodeBuildMembershipTableForTest,
  projectExplicitPartitions,
} from '../../src/application/native-partition-session.js';
import {
  partitionIdFor,
  requestForFacts,
  verifiedComposeBinaryReady,
} from './fixtures/replay-stream-fixture.js';

describe.skipIf(!verifiedComposeBinaryReady())('native journal replay restart', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-replay-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-replay-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  });

  afterEach(async () => {
    if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
    if (snapshotRoot) rmSync(snapshotRoot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
  });

  it('round-trips BUILD_MEMBERSHIP tables', () => {
    const table = encodeBuildMembershipTableForTest([
      {
        generationId: 'gen-1',
        scopeKey: 'scope-a',
        providerId: 'stream-provider',
        previousDigest: '',
        members: [
          { partitionId: 'part-a', digest: 'aa'.repeat(32) },
          { partitionId: 'part-b', digest: 'bb'.repeat(32) },
        ],
      },
    ]);
    const decoded = decodeBuildMembershipTableForTest(table);
    expect(decoded).toEqual([
      {
        generationId: 'gen-1',
        scopeKey: 'scope-a',
        providerId: 'stream-provider',
        previousDigest: '',
        members: [
          { partitionId: 'part-a', digest: 'aa'.repeat(32) },
          { partitionId: 'part-b', digest: 'bb'.repeat(32) },
        ],
      },
    ]);
  });

  it.each([1, 15, 16, 17])(
    'replays %i staged GEN_UPSERT frames without transport timeout',
    async (count) => {
      const request = requestForFacts(count);
      const source = request.sources[0]!;
      const session = await NativePartitionSession.open(request, '2026-09-22T00:00:00.000Z');
      try {
        session.enableBuildMembershipBatch();
        await session.beginBuild();
        await session.beginProviderGeneration(source);
        for (const partitionSource of projectExplicitPartitions(source)) {
          await session.stageProviderGenerationPartition(
            partitionIdFor(partitionSource),
            partitionSource,
            semanticFactCanonical,
            '2026-09-22T00:00:00.000Z'
          );
        }
        await session.flushOpenProviderGenerationToWire();
        await session.finalizeStagedProviderMembershipOnWire();
        const first = await session.commit(request);
        expect(first.recomputed).toBe(true);

        await session.restartFromDurableJournal();
        await session.beginBuild();
        const warm = await session.commit(request);
        expect(warm.recomputed).toBe(false);
        expect(warm.factDigest).toBe(first.factDigest);
      } finally {
        await session.close();
      }
    },
    120_000
  );

  it('rejects a cumulative replay ACK digest mismatch', async () => {
    const request = requestForFacts(1);
    const session = await NativePartitionSession.open(request, '2026-09-22T00:00:00.000Z');
    try {
      session.enableBuildMembershipBatch();
      await session.beginBuild();
      const source = request.sources[0]!;
      await session.beginProviderGeneration(source);
      for (const partitionSource of projectExplicitPartitions(source)) {
        await session.stageProviderGenerationPartition(
          partitionIdFor(partitionSource),
          partitionSource,
          semanticFactCanonical
        );
      }
      await session.flushOpenProviderGenerationToWire();
      await session.finalizeStagedProviderMembershipOnWire();
      await session.commit(request);
      process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT = 'reordered-ack';
      process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS = '5000';
      await expect(session.restartFromDurableJournal()).rejects.toThrow(
        /session-seq|journal-replay|session-timeout/
      );
      expect(session.isJournalReplayUsable()).toBe(false);
    } finally {
      delete process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT;
      delete process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS;
      await session.close();
    }
  }, 120_000);

  it('resumes in a fresh node process after abandon', async () => {
    const request = requestForFacts(3);
    const evaluatedAt = '2026-09-22T00:00:00.000Z';
    const session = await NativePartitionSession.open(request, evaluatedAt);
    try {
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
      const first = await session.commit(request, evaluatedAt);
      writeFileSync(
        join(session.directory, 'replay-request.json'),
        JSON.stringify({ request, evaluatedAt })
      );
      const directory = await session.abandon();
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
      expect(parsed.factDigest).toBe(first.factDigest);
    } finally {
      rmSync(session.directory, { recursive: true, force: true });
    }
  }, 120_000);
});
