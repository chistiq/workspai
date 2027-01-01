import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
} from '../../src/adapters/node/index.js';
import {
  disposeResidentSessions,
  residentBuildObservations,
  compactPooledResidentJournal,
  restartPooledResidentSession,
  type ResidentBuildObservation,
} from '../../src/application/native-partition-session.js';
import type { GraphCompositionTimings } from '../../src/application/composition-types.js';
import { resolveComposeBinary } from '../../src/application/owned-composition.js';

const openBotRoot = process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '';

function assertFullyWarmIncremental(
  label: string,
  timings: GraphCompositionTimings | undefined,
  observation: ResidentBuildObservation | undefined,
  baseline: ResidentBuildObservation | undefined,
  requireStableStorageInode = true
): void {
  if ((observation?.encodedPartitions ?? timings?.ownedEncodedPartitions ?? 0) !== 0) {
    process.stdout.write(
      `WARM_FAIL_${label}=${JSON.stringify({
        encodedPartitions:
          observation?.encodedPartitions ?? timings?.ownedEncodedPartitions ?? null,
        encodedPartitionIds: observation?.encodedPartitionIds ?? null,
        recomputed: observation?.recomputed ?? null,
        boundaryBytes: observation?.boundaryBytes ?? null,
      })}\n`
    );
  }
  expect(timings?.ownedEncodedPartitions ?? -1).toBe(0);
  expect(observation?.encodedPartitionIds ?? ['missing']).toEqual([]);
  expect(observation?.boundaryBytes ?? -1).toBe(0);
  expect(observation?.recomputed ?? true).toBe(false);
  expect(timings?.ownedAffectedFacts ?? -1).toBe(0);
  expect(timings?.ownedParsedFacts ?? -1).toBe(0);
  if (requireStableStorageInode && observation && baseline) {
    expect(observation.packedIno).toBe(baseline.packedIno);
    expect(observation.snapshotIno).toBe(baseline.snapshotIno);
  }
}

describe.skipIf(!resolveComposeBinary() || openBotRoot.length === 0)(
  'OpenBot warm resident rebuild',
  () => {
    let journalRoot = '';
    let snapshotRoot = '';
    let previousJournal: string | undefined;
    let previousSnapshot: string | undefined;
    let previousKernel: string | undefined;

    beforeEach(() => {
      previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
      previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
      previousKernel = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      journalRoot = mkdtempSync(join(tmpdir(), 'workspai-openbot-warm-journal-'));
      snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-openbot-warm-snapshot-'));
      process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
      process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
      process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    });

    afterEach(async () => {
      await disposeResidentSessions();
      if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
      if (snapshotRoot) rmSync(snapshotRoot, { recursive: true, force: true });
      if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
      else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
      if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
      else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
      if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
    });

    it('skips unchanged partition wire upserts on the second build', async () => {
      const session = createGraphProductBuildSession();
      const cold = await buildNodeRepoGraph({ root: openBotRoot, session });
      expect(cold.status === 'complete' || cold.status === 'partial').toBe(true);
      const coldTimings = cold.metrics.compositionTimings;
      expect(coldTimings?.ownedEncodedPartitions ?? 0).toBeGreaterThan(0);
      const coldResident = residentBuildObservations().at(-1);
      expect(coldResident).toBeDefined();

      const warm = await buildNodeRepoGraph({ root: openBotRoot, session });
      expect(warm.status === 'complete' || warm.status === 'partial').toBe(true);
      expect(warm.graph?.generation.factSetDigest.value).toBe(
        cold.graph?.generation.factSetDigest.value
      );
      const warmTimings = warm.metrics.compositionTimings;
      const warmObservation = residentBuildObservations().at(-1);
      assertFullyWarmIncremental('warm2', warmTimings, warmObservation, coldResident);

      const coldTransport = coldTimings?.ownedTransport;
      const warmTransport = warmTimings?.ownedTransport;
      process.stdout.write(
        `MEASURE_WARM=${JSON.stringify({
          coldCompositionMs: cold.metrics.compositionMs,
          warmCompositionMs: warm.metrics.compositionMs,
          coldEncodedPartitions: coldTimings?.ownedEncodedPartitions ?? null,
          warmEncodedPartitions: warmTimings?.ownedEncodedPartitions ?? null,
          warmEncodedPartitionIds: warmObservation?.encodedPartitionIds ?? null,
          coldAckCount: coldTransport?.ackCount ?? null,
          warmAckCount: warmTransport?.ackCount ?? null,
          coldDataFrames: coldTransport?.dataFrameCount ?? null,
          warmDataFrames: warmTransport?.dataFrameCount ?? null,
          coldEncodeMs: coldTimings?.ownedHostIo?.partitionEncodeMs ?? null,
          warmEncodeMs: warmTimings?.ownedHostIo?.partitionEncodeMs ?? null,
        })}\n`
      );

      if (warmTransport && coldTransport) {
        expect(warmTransport.ackCount).toBeLessThan(coldTransport.ackCount);
        expect(warmTransport.dataFrameCount).toBeLessThan(coldTransport.dataFrameCount);
      }
      await session.dispose();
    }, 900_000);

    it('stays incremental across three consecutive warm rebuilds', async () => {
      const session = createGraphProductBuildSession();
      const cold = await buildNodeRepoGraph({ root: openBotRoot, session });
      expect(cold.status === 'complete' || cold.status === 'partial').toBe(true);
      expect(cold.metrics.compositionTimings?.ownedEncodedPartitions ?? 0).toBeGreaterThan(0);
      const baseline = residentBuildObservations().at(-1);
      expect(baseline).toBeDefined();
      const factDigest = cold.graph?.generation.factSetDigest.value;

      for (let index = 1; index <= 3; index += 1) {
        const warm = await buildNodeRepoGraph({ root: openBotRoot, session });
        expect(warm.status === 'complete' || warm.status === 'partial').toBe(true);
        expect(warm.graph?.generation.factSetDigest.value).toBe(factDigest);
        assertFullyWarmIncremental(
          `warm${index + 1}`,
          warm.metrics.compositionTimings,
          residentBuildObservations().at(-1),
          baseline
        );
      }

      process.stdout.write(
        `MEASURE_WARM_TRIPLE=${JSON.stringify({ coldCompositionMs: cold.metrics.compositionMs, warmRuns: 3 })}\n`
      );
      await session.dispose();
    }, 900_000);

    it.skipIf(process.env.WORKSPAI_GRAPH_OPENBOT_RESTART !== '1')(
      'compacts the journal, restarts the native child, and stays warm',
      async () => {
        const session = createGraphProductBuildSession();
        const cold = await buildNodeRepoGraph({ root: openBotRoot, session });
        expect(cold.status === 'complete' || cold.status === 'partial').toBe(true);
        const factDigest = cold.graph?.generation.factSetDigest.value;
        const baseline = residentBuildObservations().at(-1);
        expect(baseline).toBeDefined();

        const warmOnce = await buildNodeRepoGraph({ root: openBotRoot, session });
        expect(warmOnce.graph?.generation.factSetDigest.value).toBe(factDigest);

        const previousAckTimeout = process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS;
        process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS = '900000';
        try {
          await compactPooledResidentJournal();
          await restartPooledResidentSession();

          const afterRestart = await buildNodeRepoGraph({ root: openBotRoot, session });
          expect(afterRestart.status === 'complete' || afterRestart.status === 'partial').toBe(
            true
          );
          expect(afterRestart.graph?.generation.factSetDigest.value).toBe(factDigest);
          assertFullyWarmIncremental(
            'afterCompactRestart',
            afterRestart.metrics.compositionTimings,
            residentBuildObservations().at(-1),
            baseline,
            false
          );

          process.stdout.write(
            `MEASURE_WARM_COMPACT_RESTART=${JSON.stringify({
              coldCompositionMs: cold.metrics.compositionMs,
              restartCompositionMs: afterRestart.metrics.compositionMs,
            })}\n`
          );
        } finally {
          if (previousAckTimeout === undefined) delete process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS;
          else process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS = previousAckTimeout;
        }
        await session.dispose();
      },
      1_800_000
    );

    it.skipIf(process.env.WORKSPAI_GRAPH_OPENBOT_RESTART !== '1')(
      'restarts the native child from the durable journal and stays warm',
      async () => {
        const session = createGraphProductBuildSession();
        const cold = await buildNodeRepoGraph({ root: openBotRoot, session });
        expect(cold.status === 'complete' || cold.status === 'partial').toBe(true);
        const factDigest = cold.graph?.generation.factSetDigest.value;
        const baseline = residentBuildObservations().at(-1);
        expect(baseline).toBeDefined();

        const previousAckTimeout = process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS;
        process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS = '900000';
        try {
          await restartPooledResidentSession();

          const afterRestart = await buildNodeRepoGraph({ root: openBotRoot, session });
          expect(afterRestart.status === 'complete' || afterRestart.status === 'partial').toBe(
            true
          );
          expect(afterRestart.graph?.generation.factSetDigest.value).toBe(factDigest);
          assertFullyWarmIncremental(
            'afterRestart',
            afterRestart.metrics.compositionTimings,
            residentBuildObservations().at(-1),
            baseline,
            false
          );

          process.stdout.write(
            `MEASURE_WARM_RESTART=${JSON.stringify({
              coldCompositionMs: cold.metrics.compositionMs,
              restartCompositionMs: afterRestart.metrics.compositionMs,
            })}\n`
          );
        } finally {
          if (previousAckTimeout === undefined) delete process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS;
          else process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS = previousAckTimeout;
        }
        await session.dispose();
      },
      1_800_000
    );
  }
);
