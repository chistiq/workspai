import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import {
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import { SOURCE_DECLARATIONS_PROVIDER_ID } from '../../src/providers/source-declarations.js';

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

function providerFactCount(
  result: Awaited<ReturnType<typeof buildNodeRepoGraph>>,
  providerId: string
): number {
  for (const summary of result.providers ?? []) {
    if (summary.provider.id === providerId) return summary.factCount;
  }
  return 0;
}

describe('duplicate-content product parity (rust structural batch)', () => {
  let journal = '';
  let snapshot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousStructural: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousStructural = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    journal = mkdtempSync(join(tmpdir(), 'workspai-dup-journal-'));
    snapshot = mkdtempSync(join(tmpdir(), 'workspai-dup-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
    process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (journal) rmSync(journal, { recursive: true, force: true });
    if (snapshot) rmSync(snapshot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    if (previousStructural === undefined) delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    else process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = previousStructural;
  });

  // Duplicate-content structural consumers must emit the same source-declarations
  // fact set as the TypeScript path (shared-byte locators + default-import call bind).
  const duplicateParity = nativeComposeReady() ? it : it.skip;
  duplicateParity(
    'keeps fact and composition digests when two locators share bytes',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'workspai-dup-root-'));
      try {
        mkdirSync(join(root, 'src', 'shared'), { recursive: true });
        writeFileSync(join(root, 'SKILL.md'), '# skill\n');
        writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
        writeFileSync(join(root, 'README.md'), '# readme\n');
        const body = 'export function twin() {\n  return 1;\n}\nexport default twin;\n';
        writeFileSync(join(root, 'src', 'shared', 'a.ts'), body);
        writeFileSync(join(root, 'src', 'shared', 'b.ts'), body);
        writeFileSync(
          join(root, 'src', 'index.ts'),
          'import twin from "./shared/a.ts";\nimport "./shared/b.ts";\ntwin();\n'
        );
        writeFileSync(join(root, 'package.json'), '{"name":"dup-content-fixture"}\n');

        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
        const typescriptPath = await buildNodeRepoGraph({
          root,
          rustStructuralSource: false,
        });
        expect(typescriptPath.status === 'complete' || typescriptPath.status === 'partial').toBe(
          true
        );

        await disposeResidentSessions();
        process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
        const rustPath = await buildNodeRepoGraph({
          root,
          rustStructuralSource: true,
        });
        expect(rustPath.status === 'complete' || rustPath.status === 'partial').toBe(true);

        expect(providerFactCount(rustPath, SOURCE_DECLARATIONS_PROVIDER_ID)).toBe(
          providerFactCount(typescriptPath, SOURCE_DECLARATIONS_PROVIDER_ID)
        );
        expect(rustPath.compositionReceipt?.factSetDigest.value).toBe(
          typescriptPath.compositionReceipt?.factSetDigest.value
        );
        expect(rustPath.compositionReceipt?.contentDigest.value).toBe(
          typescriptPath.compositionReceipt?.contentDigest.value
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000
  );
});
