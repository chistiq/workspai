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
import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

describe('source-declarations structural batch product telemetry', () => {
  let journal = '';
  let snapshot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousStructural: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousStructural = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    journal = mkdtempSync(join(tmpdir(), 'workspai-batch-product-telemetry-journal-'));
    snapshot = mkdtempSync(join(tmpdir(), 'workspai-batch-product-telemetry-snapshot-'));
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
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'README.md'), '# readme\n');
    writeFileSync(
      join(root, 'src', 'a.ts'),
      'export const a = 1;\nexport function useA() { return a; }\n'
    );
    writeFileSync(
      join(root, 'src', 'b.ts'),
      'import { useA } from "./a.js";\nexport const b = useA();\n'
    );
    writeFileSync(join(root, 'package.json'), '{"name":"batch-telemetry-fixture"}\n');
  }

  it.skipIf(!nativeComposeReady())(
    'attaches mandatory pipeline execution evidence even with structural opt-out',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'workspai-batch-product-telemetry-root-'));
      try {
        writeFixture(root);
        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
        const withoutBatch = await buildNodeRepoGraph({
          root,
          rustStructuralSource: false,
        });
        expect(withoutBatch.metrics.sourceDeclarationsStructuralBatch).toBeUndefined();

        process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
        const withBatch = await buildNodeRepoGraph({
          root,
          rustStructuralSource: true,
        });
        expect(withBatch.metrics.sourceDeclarationsStructuralBatch).toBeUndefined();
        assertNativeSourcePipelineExecution(withBatch.metrics.nativeSourcePipeline);
        assertNativeSourcePipelineExecution(withoutBatch.metrics.nativeSourcePipeline);
        expect(withBatch.nativeSnapshot?.factDigest).toEqual(
          withoutBatch.nativeSnapshot?.factDigest
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
