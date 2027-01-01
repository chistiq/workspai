import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import {
  GRAPH_NATIVE_INPUT_DISABLED,
  GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
} from '../../src/application/native-input-configuration.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import {
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';
import {
  resolveRustStructuralSourceDefault,
  runWithRustStructuralSourceFlag,
  rustStructuralSourceInvocationEnabled,
} from '../../src/providers/rust-structural-source-env.js';

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

describe('rust structural default follows resolved request kernel', () => {
  let journal = '';
  let snapshot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousStructural: string | undefined;
  let previousKernel: string | undefined;
  let previousCompact: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousStructural = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    previousKernel = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    previousCompact = process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    journal = mkdtempSync(join(tmpdir(), 'workspai-structural-scope-journal-'));
    snapshot = mkdtempSync(join(tmpdir(), 'workspai-structural-scope-snapshot-'));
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
    if (previousStructural === undefined) delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    else process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = previousStructural;
    if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
    if (previousCompact === undefined) delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    else process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = previousCompact;
  });

  it('resolveRustStructuralSourceDefault prefers explicit env over kernel', () => {
    const previous = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    try {
      process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '0';
      expect(resolveRustStructuralSourceDefault({ kernelRequested: true })).toBe(false);
      process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
      expect(resolveRustStructuralSourceDefault({ kernelRequested: false })).toBe(true);
      delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      expect(resolveRustStructuralSourceDefault({ kernelRequested: true })).toBe(true);
      expect(resolveRustStructuralSourceDefault({ kernelRequested: false })).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      else process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = previous;
    }
  });

  it('isolates concurrent invocation flags under conflicting env mutation', async () => {
    const [off, on] = await Promise.all([
      runWithRustStructuralSourceFlag(false, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
        return rustStructuralSourceInvocationEnabled();
      }),
      runWithRustStructuralSourceFlag(true, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '0';
        return rustStructuralSourceInvocationEnabled();
      }),
    ]);
    expect(off).toBe(false);
    expect(on).toBe(true);
  });

  const product = nativeComposeReady() ? it : it.skip;

  product(
    'enables structural batch from request.kernel=true even when process kernel env is 0',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'workspai-structural-scope-on-'));
      try {
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(join(root, 'SKILL.md'), '# skill\n');
        writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
        writeFileSync(join(root, 'README.md'), '# readme\n');
        writeFileSync(join(root, 'src', 'index.ts'), 'export const value = 1;\n');
        writeFileSync(join(root, 'package.json'), '{"name":"structural-scope-on"}\n');

        process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '0';
        process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '0';
        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;

        const result = await buildNodeRepoGraph({
          root,
          nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        });
        expect(result.status === 'complete' || result.status === 'partial').toBe(true);
        expect(result.metrics.sourceDeclarationsStructuralBatch).toBeUndefined();
        assertNativeSourcePipelineExecution(result.metrics.nativeSourcePipeline);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  product(
    'keeps structural batch off from request.kernel=false even when process kernel env is 1',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'workspai-structural-scope-off-'));
      try {
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(join(root, 'SKILL.md'), '# skill\n');
        writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
        writeFileSync(join(root, 'README.md'), '# readme\n');
        writeFileSync(join(root, 'src', 'index.ts'), 'export const value = 1;\n');
        writeFileSync(join(root, 'package.json'), '{"name":"structural-scope-off"}\n');

        process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
        process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;

        const result = await buildNodeRepoGraph({
          root,
          nativeInput: GRAPH_NATIVE_INPUT_DISABLED,
        });
        expect(result.status === 'complete' || result.status === 'partial').toBe(true);
        expect(result.metrics?.sourceDeclarationsStructuralBatch).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
