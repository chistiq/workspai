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

function nonemptyNativeFactDigest(result: Awaited<ReturnType<typeof buildNodeRepoGraph>>): string {
  const digest = result.nativeSnapshot?.factDigest.value;
  expect(typeof digest).toBe('string');
  expect(digest!.length).toBeGreaterThan(0);
  return digest!;
}

describe('default-export identifier product parity (rust structural batch)', () => {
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
    journal = mkdtempSync(join(tmpdir(), 'workspai-default-export-journal-'));
    snapshot = mkdtempSync(join(tmpdir(), 'workspai-default-export-snapshot-'));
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
    if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
    if (previousCompact === undefined) delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    else process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = previousCompact;
  });

  const parity = nativeComposeReady() ? it : it.skip;

  for (const name of ['classic', 'functionTwin', 'classy', 'twin', 'async'] as const) {
    parity(`matches TypeScript oracle for export default ${name} call binding`, async () => {
      const root = mkdtempSync(join(tmpdir(), `workspai-default-${name}-`));
      try {
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(join(root, 'SKILL.md'), '# skill\n');
        writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
        writeFileSync(join(root, 'README.md'), '# readme\n');
        writeFileSync(
          join(root, 'src', 'lib.ts'),
          `export function ${name}() {\n  return 1;\n}\nexport default ${name};\n`
        );
        writeFileSync(
          join(root, 'src', 'index.ts'),
          `import imported from "./lib.ts";\nimported();\n`
        );
        writeFileSync(join(root, 'package.json'), `{"name":"default-${name}"}\n`);

        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
        const typescriptPath = await buildNodeRepoGraph({
          root,
          rustStructuralSource: false,
          providers: sourceDeclarationOracleProviders(),
        });
        expect(typescriptPath.status === 'complete' || typescriptPath.status === 'partial').toBe(
          true
        );
        const tsFacts = providerFactCount(typescriptPath, SOURCE_DECLARATIONS_PROVIDER_ID);
        expect(tsFacts).toBeGreaterThan(0);

        await disposeResidentSessions();
        process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
        const rustPath = await buildNodeRepoGraph({
          root,
          rustStructuralSource: true,
        });
        expect(rustPath.status === 'complete' || rustPath.status === 'partial').toBe(true);
        expect(rustPath.nativeSnapshot?.lifecycle).toBe('published');
        expect(rustPath.nativeSnapshot?.fallback).toBe('');
        const batch = rustPath.metrics.nativeSourcePipeline;
        expect(batch).toBeDefined();
        assertNativeSourcePipelineExecution(batch);
        expect(batch!.explicitFallback).toBe(0);
        expect(batch!.nativeExecution).toBeGreaterThan(0);

        expect(providerFactCount(rustPath, SOURCE_DECLARATIONS_PROVIDER_ID)).toBe(tsFacts);
        expect(nonemptyNativeFactDigest(rustPath)).toBe(nonemptyNativeFactDigest(typescriptPath));
        expect(rustPath.compositionReceipt?.factSetDigest.value).toBe(
          typescriptPath.compositionReceipt?.factSetDigest.value
        );
        expect(rustPath.compositionReceipt?.contentDigest.value).toBe(
          typescriptPath.compositionReceipt?.contentDigest.value
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  parity(
    'marks direct export default function / class forms without inventing keyword names',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'workspai-default-keyword-'));
      try {
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(join(root, 'SKILL.md'), '# skill\n');
        writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
        writeFileSync(join(root, 'README.md'), '# readme\n');
        writeFileSync(
          join(root, 'src', 'lib.ts'),
          'export default function alpha() {\n  return 1;\n}\n'
        );
        writeFileSync(join(root, 'src', 'index.ts'), 'import alpha from "./lib.ts";\nalpha();\n');
        writeFileSync(join(root, 'package.json'), '{"name":"default-keyword"}\n');

        const typescriptPath = await buildNodeRepoGraph({
          root,
          rustStructuralSource: false,
          providers: sourceDeclarationOracleProviders(),
        });
        await disposeResidentSessions();
        const rustPath = await buildNodeRepoGraph({
          root,
          rustStructuralSource: true,
        });
        expect(rustPath.metrics.nativeSourcePipeline?.explicitFallback).toBe(0);
        expect(providerFactCount(rustPath, SOURCE_DECLARATIONS_PROVIDER_ID)).toBe(
          providerFactCount(typescriptPath, SOURCE_DECLARATIONS_PROVIDER_ID)
        );
        expect(nonemptyNativeFactDigest(rustPath)).toBe(nonemptyNativeFactDigest(typescriptPath));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  parity('marks export default async function without binding the async keyword', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspai-default-async-fn-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'SKILL.md'), '# skill\n');
      writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
      writeFileSync(join(root, 'README.md'), '# readme\n');
      writeFileSync(
        join(root, 'src', 'lib.ts'),
        'export default async function alpha() {\n  return 1;\n}\n'
      );
      writeFileSync(join(root, 'src', 'index.ts'), 'import alpha from "./lib.ts";\nalpha();\n');
      writeFileSync(join(root, 'package.json'), '{"name":"default-async-fn"}\n');

      const typescriptPath = await buildNodeRepoGraph({
        root,
        rustStructuralSource: false,
        providers: sourceDeclarationOracleProviders(),
      });
      await disposeResidentSessions();
      const rustPath = await buildNodeRepoGraph({
        root,
        rustStructuralSource: true,
      });
      expect(rustPath.metrics.nativeSourcePipeline?.explicitFallback).toBe(0);
      expect(providerFactCount(rustPath, SOURCE_DECLARATIONS_PROVIDER_ID)).toBe(
        providerFactCount(typescriptPath, SOURCE_DECLARATIONS_PROVIDER_ID)
      );
      expect(nonemptyNativeFactDigest(rustPath)).toBe(nonemptyNativeFactDigest(typescriptPath));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
