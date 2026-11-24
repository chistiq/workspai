import { sourceDeclarationOracleProviders } from '../support/source-declaration-oracle-providers.js';
import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';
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

describe('rust structural batch product parity (flag off vs on)', () => {
  let journal = '';
  let snapshot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousStructural: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousStructural = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    journal = mkdtempSync(join(tmpdir(), 'workspai-structural-parity-journal-'));
    snapshot = mkdtempSync(join(tmpdir(), 'workspai-structural-parity-snapshot-'));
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

  function writeFixture(root: string): void {
    mkdirSync(join(root, 'src', 'lib'), { recursive: true });
    writeFileSync(join(root, 'SKILL.md'), '# skill\n');
    writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
    writeFileSync(join(root, 'README.md'), '# readme\n');
    writeFileSync(
      join(root, 'src', 'index.ts'),
      [
        'import { id } from "./lib/util.js";',
        'export default id;',
        'export { id } from "./lib/util.js";',
        'id(1);',
        '',
      ].join('\n')
    );
    writeFileSync(
      join(root, 'src', 'lib', 'util.ts'),
      'export function id<T>(value: T): T {\n  return value;\n}\n'
    );
    writeFileSync(
      join(root, 'src', 'decoy.ts'),
      [
        '// import { trap } from "./lib/util.js";',
        'const msg = "export * from \\"./lib/util.js\\"";',
        'import { id } from "./lib/util.js";',
        'id(1);',
        '',
      ].join('\n')
    );
    writeFileSync(join(root, 'package.json'), '{"name":"structural-parity-fixture"}\n');
  }

  it.skipIf(!nativeComposeReady())(
    'matches source-declarations fact count and requires native execution evidence',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'workspai-structural-parity-root-'));
      try {
        writeFixture(root);
        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
        const typescriptPath = await buildNodeRepoGraph({
          root,
          rustStructuralSource: false,
          providers: sourceDeclarationOracleProviders(),
        });
        expect(typescriptPath.status === 'complete' || typescriptPath.status === 'partial').toBe(
          true
        );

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

        // Digest equality alone is not qualification — require native receipt evidence.
        expect(rustPath.compositionReceipt).toBeDefined();
        expect(rustPath.nativeSnapshot).toBeDefined();
        expect(rustPath.nativeSnapshot?.fallback).toBe('');
        expect(rustPath.nativeSnapshot?.lifecycle).toBe('published');
        expect((rustPath.nativeSnapshot?.factCount ?? 0) > 0).toBe(true);

        const batch = rustPath.metrics.nativeSourcePipeline;
        expect(batch).toBeDefined();
        assertNativeSourcePipelineExecution(batch);
        expect(batch!.explicitFallback).toBe(0);
        expect(batch!.nativeExecution).toBeGreaterThan(0);
        expect(batch!.uniqueInputs).toBeGreaterThan(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
