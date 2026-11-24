import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import {
  disposeResidentSessions,
  residentBuildObservations,
} from '../../src/application/native-partition-session.js';
import {
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';
import { isPortableIdentifier } from '../../src/conformance/portable-identifier-codec.js';
import { CODEOWNERS_PROVIDER_ID } from '../../src/providers/codeowners.js';
import { REPOSITORY_FILES_PROVIDER_ID } from '../../src/providers/repository-files.js';

const unicodeSegment = `Cafe\u0301`;
const locators = ['SKILL.md', 'CODEOWNERS', `src/${unicodeSegment}.ts`] as const;

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

function isolateNativeRoots(): void {
  let journal = '';
  let snapshot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousKernel: string | undefined;
  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousKernel = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    journal = mkdtempSync(join(tmpdir(), 'workspai-journal-'));
    snapshot = mkdtempSync(join(tmpdir(), 'workspai-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
  });
  afterEach(async () => {
    await disposeResidentSessions();
    if (journal) rmSync(journal, { recursive: true, force: true });
    if (snapshot) rmSync(snapshot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
  });
}

function writeFixture(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'SKILL.md'), '# skill\n');
  writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
  writeFileSync(join(root, 'src', `${unicodeSegment}.ts`), 'export const ok = 1;\n');
}

function admittedBatchIds(result: Awaited<ReturnType<typeof buildNodeRepoGraph>>): {
  batchIds: string[];
  providerIds: string[];
} {
  const batchIds: string[] = [];
  const providerIds: string[] = [];
  if (result.compositionSources) {
    for (const source of result.compositionSources) {
      batchIds.push(source.batch.batchId);
      providerIds.push(source.manifest.id);
    }
  } else if (result.sourceSummaries) {
    for (const summary of result.sourceSummaries) {
      batchIds.push(summary.batchId);
      providerIds.push(summary.providerId);
    }
  }
  return { batchIds, providerIds };
}

describe('buildNodeRepoGraph product entry locator admission', () => {
  isolateNativeRoots();

  it('admits sensitive locators through the product entry without the native kernel', async () => {
    delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    const root = mkdtempSync(join(tmpdir(), 'workspai-repo-locator-ts-'));
    try {
      writeFixture(root);
      const result = await buildNodeRepoGraph({ root });
      expect(result.status === 'complete' || result.status === 'partial').toBe(true);
      expect(result.nativeSnapshot).toBeUndefined();
      const { batchIds, providerIds } = admittedBatchIds(result);
      expect(batchIds.length).toBeGreaterThan(0);
      for (const batchId of batchIds) {
        expect(isPortableIdentifier(batchId)).toBe(true);
        for (const locator of locators) expect(batchId).not.toContain(locator);
      }
      expect(providerIds).toContain(REPOSITORY_FILES_PROVIDER_ID);
      expect(providerIds).toContain(CODEOWNERS_PROVIDER_ID);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it.skipIf(!nativeComposeReady())(
    'composes the same locators through the verified native kernel',
    async () => {
      process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
      const root = mkdtempSync(join(tmpdir(), 'workspai-repo-locator-native-'));
      try {
        writeFixture(root);
        const result = await buildNodeRepoGraph({ root });
        expect(result.status === 'complete' || result.status === 'partial').toBe(true);
        expect(result.nativeSnapshot).toBeDefined();
        const timings = result.metrics.compositionTimings;
        expect(timings?.ownedFactDigest).toBe('complete');
        expect(timings?.ownedFallbackReason ?? '').toBe('');
        expect(timings?.ownedNativeRejection.phase).toBe('none');
        const observation = residentBuildObservations().at(-1);
        expect(observation?.encodedPartitions ?? 0).toBeGreaterThan(0);
        for (const partitionId of observation?.encodedPartitionIds ?? []) {
          expect(isPortableIdentifier(partitionId)).toBe(true);
          for (const locator of locators) expect(partitionId).not.toContain(locator);
        }
        const { batchIds, providerIds } = admittedBatchIds(result);
        expect(batchIds.length).toBeGreaterThan(0);
        expect(providerIds).toContain(REPOSITORY_FILES_PROVIDER_ID);
        expect(providerIds).toContain(CODEOWNERS_PROVIDER_ID);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    120_000
  );
});
