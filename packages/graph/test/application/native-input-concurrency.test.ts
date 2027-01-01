import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import {
  GRAPH_NATIVE_INPUT_DISABLED,
  GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
  GRAPH_NATIVE_INPUT_KERNEL_LEGACY,
} from '../../src/application/native-input-configuration.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import {
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

function writeFixture(root: string, name: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', `${name}.ts`), `export const ${name} = 1;\n`);
  writeFileSync(join(root, 'package.json'), `{"name":"${name}"}\n`);
}

describe.skipIf(!nativeComposeReady())('native input configuration isolation', () => {
  let journal = '';
  let snapshot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousKernel: string | undefined;
  let previousCompact: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousKernel = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    previousCompact = process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    journal = mkdtempSync(join(tmpdir(), 'journal-iso-'));
    snapshot = mkdtempSync(join(tmpdir(), 'snapshot-iso-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
  });

  afterEach(async () => {
    await disposeResidentSessions();
    rmSync(journal, { recursive: true, force: true });
    rmSync(snapshot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
    if (previousCompact === undefined) delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    else process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = previousCompact;
  });

  it('applies distinct nativeInput options in one process without env mutation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'isolation-root-'));
    delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    try {
      writeFixture(root, 'a');
      const legacy = await buildNodeRepoGraph({
        root,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_LEGACY,
      });
      const compact = await buildNodeRepoGraph({
        root,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
      });
      expect(legacy.compositionReceipt?.factSetDigest.value).toBe(
        compact.compositionReceipt?.factSetDigest.value
      );
      expect(legacy.nativeSnapshot?.fallback).toBe('');
      expect(compact.nativeSnapshot?.fallback).toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs two repositories concurrently without cross-contaminating digests or fallback', async () => {
    const rootA = mkdtempSync(join(tmpdir(), 'concurrency-a-'));
    const rootB = mkdtempSync(join(tmpdir(), 'concurrency-b-'));
    delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    try {
      writeFixture(rootA, 'alpha');
      writeFixture(rootB, 'beta');

      const soloLegacy = await buildNodeRepoGraph({
        root: rootA,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_LEGACY,
      });
      await disposeResidentSessions();
      const soloCompact = await buildNodeRepoGraph({
        root: rootB,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
      });
      await disposeResidentSessions();

      const [concurrentLegacy, concurrentCompact] = await Promise.all([
        buildNodeRepoGraph({
          root: rootA,
          nativeInput: GRAPH_NATIVE_INPUT_KERNEL_LEGACY,
        }),
        buildNodeRepoGraph({
          root: rootB,
          nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        }),
      ]);

      expect(concurrentLegacy.status).toBe(soloLegacy.status);
      expect(concurrentCompact.status).toBe(soloCompact.status);
      expect(concurrentLegacy.compositionReceipt?.factSetDigest.value).toBe(
        soloLegacy.compositionReceipt?.factSetDigest.value
      );
      expect(concurrentCompact.compositionReceipt?.factSetDigest.value).toBe(
        soloCompact.compositionReceipt?.factSetDigest.value
      );
      expect(concurrentLegacy.nativeSnapshot?.fallback).toBe('');
      expect(concurrentCompact.nativeSnapshot?.fallback).toBe('');
      expect(concurrentLegacy.nativeSnapshot?.factDigest.value).toBe(
        soloLegacy.nativeSnapshot?.factDigest.value
      );
      expect(concurrentCompact.nativeSnapshot?.factDigest.value).toBe(
        soloCompact.nativeSnapshot?.factDigest.value
      );
      expect(concurrentLegacy.compositionReceipt?.factSetDigest.value).not.toBe(
        concurrentCompact.compositionReceipt?.factSetDigest.value
      );

      const disabled = await buildNodeRepoGraph({
        root: rootA,
        nativeInput: GRAPH_NATIVE_INPUT_DISABLED,
      });
      expect(disabled.nativeSnapshot).toBeUndefined();
    } finally {
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  }, 180_000);
});
