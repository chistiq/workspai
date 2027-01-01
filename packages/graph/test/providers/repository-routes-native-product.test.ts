import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import { assertNativeRepositoryRoutesExecution } from '../../src/application/native-repository-routes-telemetry.js';

it('requires native routes even with a legacy off flag, through more than 512 locators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'routes-product-'));
  const state = await mkdtemp(join(tmpdir(), 'routes-state-'));
  const previous = {
    kernel: process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL,
    compact: process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT,
    journal: process.env.WORKSPAI_GRAPH_JOURNAL_ROOT,
    snapshot: process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT,
  };
  try {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'package.json'), '{"name":"routes-product","private":true}');
    await Promise.all(
      Array.from({ length: 551 }, (_, i) =>
        writeFile(
          join(root, 'src', `file${i}.ts`),
          i === 0
            ? "import express from 'express'; const app=express(); app.\n get('/health', handler);\n"
            : 'export {};\n'
        )
      )
    );
    process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = join(state, 'journal');
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = join(state, 'snapshot');
    const off = await buildNodeRepoGraph({
      root,
      rustRepositoryRoutesNative: false,
      rustSourcePipelineNative: false,
    });
    await disposeResidentSessions();
    const on = await buildNodeRepoGraph({
      root,
      rustRepositoryRoutesNative: true,
      rustSourcePipelineNative: false,
    });
    expect(off.status).toBe('complete');
    expect(on.status).toBe('complete');
    expect(off.nativeSnapshot?.factDigest?.value).toBeTruthy();
    expect(on.nativeSnapshot?.factDigest?.value).toBe(off.nativeSnapshot?.factDigest?.value);
    expect(off.metrics.nativeRepositoryRoutes?.eligibleInputs).toBe(551);
    assertNativeRepositoryRoutesExecution(off.metrics.nativeRepositoryRoutes);
    expect(on.metrics.nativeRepositoryRoutes?.eligibleInputs).toBe(551);
    assertNativeRepositoryRoutesExecution(on.metrics.nativeRepositoryRoutes);
  } finally {
    await disposeResidentSessions();
    for (const [key, value] of Object.entries({
      WORKSPAI_GRAPH_COMPOSE_KERNEL: previous.kernel,
      WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT: previous.compact,
      WORKSPAI_GRAPH_JOURNAL_ROOT: previous.journal,
      WORKSPAI_GRAPH_SNAPSHOT_ROOT: previous.snapshot,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
}, 30000);
