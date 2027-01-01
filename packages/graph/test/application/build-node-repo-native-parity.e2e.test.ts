import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import {
  closeNativeGraphSnapshot,
  materializeNativeGraphSnapshot,
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import type { GraphEdge } from '../../src/contracts/graph.js';
import { REPOSITORY_FILES_PROVIDER_ID } from '../../src/providers/repository-files.js';

const unicodeSegment = `Cafe\u0301`;

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

function relationHistogram(edges: readonly GraphEdge[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const edge of edges) {
    counts[edge.relation] = (counts[edge.relation] ?? 0) + 1;
  }
  return Object.freeze(counts);
}

function providerFactCounts(
  result: Awaited<ReturnType<typeof buildNodeRepoGraph>>
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const summary of result.providers ?? []) {
    counts[summary.provider.id] = summary.factCount;
  }
  return Object.freeze(counts);
}

describe('buildNodeRepoGraph typescript/native parity', () => {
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

  function writeFixture(root: string): void {
    mkdirSync(join(root, 'src', 'lib'), { recursive: true });
    writeFileSync(join(root, 'SKILL.md'), '# skill\n');
    writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
    writeFileSync(join(root, 'README.md'), '# readme\n');
    writeFileSync(join(root, 'src', `${unicodeSegment}.ts`), 'export const ok = 1;\n');
    writeFileSync(
      join(root, 'src', 'lib', 'util.ts'),
      'export function id<T>(value: T): T {\n  return value;\n}\n'
    );
    writeFileSync(join(root, 'package.json'), '{"name":"parity-fixture"}\n');
  }

  it.skipIf(!nativeComposeReady())(
    'matches fact/content digests, counts, contains edges, and repository-files facts',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'workspai-repo-parity-'));
      try {
        writeFixture(root);

        delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
        const typescript = await buildNodeRepoGraph({ root });
        expect(typescript.status === 'complete' || typescript.status === 'partial').toBe(true);
        expect(typescript.graph).toBeDefined();
        expect(typescript.compositionReceipt).toBeDefined();

        process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
        const native = await buildNodeRepoGraph({ root });
        expect(native.status === 'complete' || native.status === 'partial').toBe(true);
        expect(native.nativeSnapshot).toBeDefined();
        expect(native.compositionReceipt).toBeDefined();
        expect(native.metrics.compositionTimings?.ownedFallbackReason ?? '').toBe('');
        expect(native.metrics.compositionTimings?.ownedNativeRejection.phase).toBe('none');

        expect(native.compositionReceipt!.factSetDigest.value).toBe(
          typescript.compositionReceipt!.factSetDigest.value
        );
        expect(native.compositionReceipt!.contentDigest.value).toBe(
          typescript.compositionReceipt!.contentDigest.value
        );

        expect(native.metrics.providerFacts).toBe(typescript.metrics.providerFacts);
        expect(native.nativeSnapshot!.factCount).toBe(typescript.metrics.providerFacts);
        expect(native.nativeSnapshot!.nodeCount).toBe(typescript.graph!.nodes.length);
        expect(native.nativeSnapshot!.edgeCount).toBe(typescript.graph!.edges.length);

        const tsRelations = relationHistogram(typescript.graph!.edges);
        const materialized = await materializeNativeGraphSnapshot(native.nativeSnapshot!);
        try {
          expect(materialized.nodes).toEqual(typescript.graph!.nodes);
          const withoutEvaluationTime = (edges: typeof materialized.edges) =>
            edges.map((edge) => ({
              ...edge,
              proof: { ...edge.proof, evaluatedAt: '<build-clock>' },
            }));
          expect(withoutEvaluationTime(materialized.edges)).toEqual(
            withoutEvaluationTime(typescript.graph!.edges)
          );
          expect(materialized.unresolved).toEqual(typescript.graph!.unresolved);
          expect(materialized.decisions).toHaveLength(native.nativeSnapshot!.decisionCount);
          const nativeRelations = relationHistogram(materialized.edges);
          expect(nativeRelations).toEqual(tsRelations);
          expect(nativeRelations.contains ?? 0).toBeGreaterThanOrEqual(3);
        } finally {
          closeNativeGraphSnapshot(native.nativeSnapshot!.snapshotId);
        }

        const tsProviders = providerFactCounts(typescript);
        const nativeProviders = providerFactCounts(native);
        expect(nativeProviders).toEqual(tsProviders);
        expect(nativeProviders[REPOSITORY_FILES_PROVIDER_ID]).toBe(
          tsProviders[REPOSITORY_FILES_PROVIDER_ID]
        );
        expect(nativeProviders[REPOSITORY_FILES_PROVIDER_ID]).toBeGreaterThanOrEqual(3);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    180_000
  );
});
