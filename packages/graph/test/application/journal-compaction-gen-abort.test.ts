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

describe.skipIf(!verifiedComposeBinaryReady())(
  'compaction discards aborted generation upserts',
  () => {
    let journalRoot = '';
    let snapshotRoot = '';
    let previousJournal: string | undefined;
    let previousSnapshot: string | undefined;
    let previousWal: string | undefined;

    beforeEach(() => {
      previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
      previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
      previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
      journalRoot = mkdtempSync(join(tmpdir(), 'workspai-gen-abort-compact-journal-'));
      snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-gen-abort-compact-snapshot-'));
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

    it('keeps digest A after changed generation abort, finalize, compact, and restart', async () => {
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
        await session.stageProviderGenerationPartition(
          id,
          changed,
          semanticFactCanonical,
          evaluatedAt
        );
        await session.abortProviderGeneration();
        const afterAbort = await session.commit(request, evaluatedAt);
        expect(afterAbort.factDigest).toBe(cold.factDigest);

        await session.restartFromDurableJournal();
        await session.beginBuild();
        const afterRestart = await session.commit(request, evaluatedAt);
        expect(afterRestart.factDigest).toBe(cold.factDigest);

        await session.compactDurableJournal();
        await session.restartFromDurableJournal();
        await session.beginBuild();
        const afterCompact = await session.commit(request, evaluatedAt);
        expect(afterCompact.factDigest).toBe(cold.factDigest);
      } finally {
        await session.close();
      }
    }, 180_000);

    it('does not resurrect a new partition aborted during generation after compact', async () => {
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

        const novel = {
          ...source,
          batch: {
            ...source.batch,
            facts: source.batch.facts.map((fact) => ({
              ...fact,
              factId: 'fact:novel-aborted',
              confidence: 0.25,
              subject: { ...fact.subject, id: 'file:src/novel-aborted.ts' },
              evidence: fact.evidence.map((item) => ({
                ...item,
                relativeLocator: 'src/novel-aborted.ts',
              })),
              partitionOwner: {
                locator: 'src/novel-aborted.ts',
                observationOrigin: 'build-clock' as const,
              },
            })),
            inputs: [
              {
                locator: 'src/novel-aborted.ts',
                digest: source.batch.inputs[0]!.digest,
              },
            ],
          },
        };
        const novelId = partitionIdFor(novel);
        expect(novelId).not.toBe(id);

        await session.beginBuild();
        await session.beginProviderGeneration(novel);
        await session.stageProviderGenerationPartition(
          novelId,
          novel,
          semanticFactCanonical,
          evaluatedAt
        );
        await session.abortProviderGeneration();
        const afterAbort = await session.commit(request, evaluatedAt);
        expect(afterAbort.factDigest).toBe(cold.factDigest);

        await session.compactDurableJournal();
        await session.restartFromDurableJournal();
        await session.beginBuild();
        const afterCompact = await session.commit(request, evaluatedAt);
        expect(afterCompact.factDigest).toBe(cold.factDigest);
        expect(session.residentPartitionIds()).not.toContain(novelId);
      } finally {
        await session.close();
      }
    }, 180_000);

    it('soft maintenance compaction also discards aborted generation changes', async () => {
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
        await session.stageProviderGenerationPartition(
          id,
          changed,
          semanticFactCanonical,
          evaluatedAt
        );
        await session.abortProviderGeneration();
        session.forceJournalSoftAgeForTest();
        const afterAbort = await session.commit(request, evaluatedAt);
        expect(afterAbort.factDigest).toBe(cold.factDigest);

        await session.restartFromDurableJournal();
        await session.beginBuild();
        const after = await session.commit(request, evaluatedAt);
        expect(after.factDigest).toBe(cold.factDigest);
      } finally {
        await session.close();
      }
    }, 180_000);
  }
);
