import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
} from '../../src/adapters/node/index.js';
import { GRAPH_STANDARD_REPO_BUILD_POLICY } from '../../src/application/index.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import { resolveComposeBinary } from '../../src/application/owned-composition.js';

const temporary: string[] = [];

afterEach(async () => {
  await disposeResidentSessions();
  await Promise.all(
    temporary.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true }))
  );
});

async function writeRepo(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-inv-bound-'));
  temporary.push(root);
  for (const [locator, contents] of Object.entries(files)) {
    const target = path.join(root, locator);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

function nativeFactDigest(
  result: Awaited<ReturnType<typeof buildNodeRepoGraph>>
): string | undefined {
  return result.nativeSnapshot?.factDigest.value ?? result.graph?.generation.factSetDigest.value;
}

describe.skipIf(!resolveComposeBinary())('session inventory reuse product boundaries', () => {
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousKernel: string | undefined;
  let previousCompact: string | undefined;

  afterEach(() => {
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
    if (previousCompact === undefined) delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    else process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = previousCompact;
  });

  function enableNative(): { journalRoot: string; snapshotRoot: string } {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousKernel = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    previousCompact = process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
    const journalRoot = path.join(os.tmpdir(), `workspai-inv-j-${Date.now()}`);
    const snapshotRoot = path.join(os.tmpdir(), `workspai-inv-s-${Date.now()}`);
    temporary.push(journalRoot, snapshotRoot);
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
    process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
    return { journalRoot, snapshotRoot };
  }

  it('invalidates warm native digest after equal-size edit with restored mtime', async () => {
    enableNative();
    const root = await writeRepo({
      'package.json': '{"name":"edit-bound","private":true}\n',
      'src/app.ts': 'export const aa = 1;\n',
    });
    const session = createGraphProductBuildSession();
    const cold = await buildNodeRepoGraph({ root, session });
    const coldDigest = nativeFactDigest(cold);
    expect(cold.status).toMatch(/complete|partial/);
    expect(coldDigest).toBeTruthy();

    const target = path.join(root, 'src', 'app.ts');
    const prior = await fs.stat(target);
    await fs.writeFile(target, 'export const bb = 1;\n', 'utf8');
    await fs.utimes(target, prior.atime, prior.mtime);

    const warm = await buildNodeRepoGraph({ root, session });
    const warmDigest = nativeFactDigest(warm);
    expect(warmDigest).toBeTruthy();
    expect(warmDigest).not.toBe(coldDigest);

    const fresh = createGraphProductBuildSession();
    try {
      const oracle = await buildNodeRepoGraph({ root, session: fresh });
      expect(nativeFactDigest(oracle)).toBe(warmDigest);
    } finally {
      fresh.dispose();
    }
    await session.dispose();
  });

  it('does not carry inventory digests across repository roots in one session', async () => {
    enableNative();
    const rootA = await writeRepo({
      'package.json': '{"name":"root-a","private":true}\n',
      'src/app.ts': 'export const a = 1;\n',
    });
    const rootB = await writeRepo({
      'package.json': '{"name":"root-b","private":true}\n',
      'src/app.ts': 'export const b = 1;\n',
    });
    const session = createGraphProductBuildSession();
    const a = await buildNodeRepoGraph({ root: rootA, session });
    const b = await buildNodeRepoGraph({ root: rootB, session });
    const digestA = nativeFactDigest(a);
    const digestB = nativeFactDigest(b);
    expect(digestA).toBeTruthy();
    expect(digestB).toBeTruthy();
    expect(digestB).not.toBe(digestA);

    const fresh = createGraphProductBuildSession();
    try {
      const oracle = await buildNodeRepoGraph({ root: rootB, session: fresh });
      expect(nativeFactDigest(oracle)).toBe(digestB);
    } finally {
      fresh.dispose();
    }
    await session.dispose();
  });

  it('does not reuse inventory after budget shrink on the product path', async () => {
    enableNative();
    const root = await writeRepo({
      'package.json': '{"name":"budget","private":true}\n',
      'src/app.ts': 'export const value = 1234567890;\n',
    });
    const session = createGraphProductBuildSession();
    const wide = await buildNodeRepoGraph({
      root,
      session,
      policy: {
        ...GRAPH_STANDARD_REPO_BUILD_POLICY,
        limits: {
          ...GRAPH_STANDARD_REPO_BUILD_POLICY.limits,
          maxFileBytes: 10_000,
          maxTotalBytes: 100_000,
          maxFiles: 100,
        },
      },
    });
    expect(wide.admittedInputs?.some((input) => input.locator === 'src/app.ts')).toBe(true);

    const narrow = await buildNodeRepoGraph({
      root,
      session,
      policy: {
        ...GRAPH_STANDARD_REPO_BUILD_POLICY,
        limits: {
          ...GRAPH_STANDARD_REPO_BUILD_POLICY.limits,
          maxFileBytes: 5,
          maxTotalBytes: 5,
          maxFiles: 0,
        },
      },
    });
    expect(narrow.admittedInputs?.some((input) => input.locator === 'src/app.ts') ?? false).toBe(
      false
    );
    expect(['partial', 'failed', 'cancelled'].includes(narrow.status)).toBe(true);
    await session.dispose();
  });
});
