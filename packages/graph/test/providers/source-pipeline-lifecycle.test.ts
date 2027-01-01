import { sourceDeclarationOracleProviders } from '../support/source-declaration-oracle-providers.js';
/**
 * Product lifecycle for the retained Rust source pipeline (SP1) on the
 * compact compose-kernel path (native digest authority).
 *
 * cold → warm → edit → create → delete → abort → restart → journal compact.
 * Incremental Node API is not used here: compact-kernel builds expose
 * nativeSnapshot without compositionSources required by incremental bases.
 * G8 BLOCKED; product source-declarations uses the mandatory pipeline.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
} from '../../src/adapters/node/index.js';
import {
  compactPooledResidentJournal,
  restartPooledResidentSession,
  disposeResidentSessions,
} from '../../src/application/native-partition-session.js';
import { GRAPH_NATIVE_INPUT_DISABLED } from '../../src/application/native-input-configuration.js';
import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';
import type { GraphRepoBuildResult } from '../../src/application/index.js';
import { runWithNativeSourceEdgeAckObserverForTest } from '../../src/application/native-source-edge-telemetry.js';

const temporary: string[] = [];

afterEach(async () => {
  await disposeResidentSessions();
  await Promise.all(
    temporary.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true }))
  );
  delete process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE;
  delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
  delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
  delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
  delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
});

async function writeRepo(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-sp1-lifecycle-'));
  temporary.push(root);
  for (const [locator, contents] of Object.entries(files)) {
    const target = path.join(root, locator);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

function seedFiles(): Record<string, string> {
  return {
    'package.json': '{"name":"sp1-lifecycle","private":true}\n',
    'src/lib.ts': 'export function helper(): number { return 1; }\n',
    'src/app.ts':
      "import { helper } from './lib.js';\nexport function run(): number { return helper(); }\n",
  };
}

function digestOf(result: GraphRepoBuildResult): string {
  return result.nativeSnapshot?.factDigest?.value ?? '';
}

function pipelineFlags(enabled: boolean) {
  return {
    rustStructuralSource: true,
    rustSourceEdgesNative: true,
    rustSourcePipelineNative: enabled,
    ...(!enabled ? { providers: sourceDeclarationOracleProviders() } : {}),
    rustCallGraphNative: false,
    rustIdentityNative: false,
  } as const;
}

async function withJournalRoots<T>(
  fn: (roots: { journalRoot: string; snapshotRoot: string }) => Promise<T>
): Promise<T> {
  const journalRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sp1-life-j-'));
  const snapshotRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sp1-life-s-'));
  temporary.push(journalRoot, snapshotRoot);
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE = '1';
  try {
    return await fn({ journalRoot, snapshotRoot });
  } finally {
    await disposeResidentSessions();
  }
}

describe('source pipeline product lifecycle', () => {
  it('preserves quoted C++ header call binding through edit and restore', async () => {
    await withJournalRoots(async () => {
      const authored = '#include "helper.h"\nint main() { return helper(); }\n';
      const root = await writeRepo({
        'helper.h': 'int helper() { return 1; }\n',
        'main.cpp': authored,
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const session = createGraphProductBuildSession();
      const build = () => buildNodeRepoGraph({ root, session, ...pipelineFlags(true) });
      const cold = await build();
      expect(cold.status).toBe('complete');
      expect(digestOf(cold)).toMatch(/^[0-9a-f]{64}$/);
      expect(digestOf(cold)).toBe(digestOf(off));
      assertNativeSourcePipelineExecution(cold.metrics.nativeSourcePipeline);
      await fs.writeFile(path.join(root, 'main.cpp'), 'int main() { return 0; }\n');
      const removed = await build();
      expect(digestOf(removed)).not.toBe(digestOf(cold));
      const oracle = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      expect(digestOf(removed)).toBe(digestOf(oracle));
      await fs.writeFile(path.join(root, 'main.cpp'), authored);
      expect(digestOf(await build())).toBe(digestOf(cold));
    });
  });

  it('matches generated target ownership across reference removal and restore', async () => {
    await withJournalRoots(async () => {
      const authored =
        "import { twin } from './generated/api.js';\nexport function run() { return twin(); }\n";
      const root = await writeRepo({
        'package.json': '{"name":"generated-parity","private":true}',
        'src/generated/api.ts':
          '// Code generated by fixture. DO NOT EDIT.\nexport function twin() {}\nexport function unused() {}\nunused();\n',
        'src/z.ts': authored,
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const session = createGraphProductBuildSession();
      const build = () => buildNodeRepoGraph({ root, session, ...pipelineFlags(true) });
      const cold = await build();
      expect(cold.status).toBe(off.status);
      expect(digestOf(cold)).toMatch(/^[0-9a-f]{64}$/);
      expect(digestOf(cold)).toBe(digestOf(off));
      assertNativeSourcePipelineExecution(cold.metrics.nativeSourcePipeline);
      await fs.writeFile(path.join(root, 'src/z.ts'), 'export function run() {}\n');
      const removed = await build();
      const removedOracle = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      expect(digestOf(removed)).toBe(digestOf(removedOracle));
      expect(digestOf(removed)).not.toBe(digestOf(cold));
      await fs.writeFile(path.join(root, 'src/z.ts'), authored);
      const restored = await build();
      expect(restored.status, JSON.stringify(restored.diagnostics)).toBe(cold.status);
      expect(digestOf(restored)).toBe(digestOf(cold));
      await compactPooledResidentJournal();
      await restartPooledResidentSession();
      expect(digestOf(await build())).toBe(digestOf(cold));
    });
  });

  it.each<{ name: string; files: Record<string, string>; partial: boolean }>([
    {
      name: 'ambiguous generated barrel targets',
      files: {
        'src/generated/a.ts': 'export function twin() {}\n',
        'src/generated/b.ts': 'export function twin() {}\n',
        'src/barrel.ts': "export * from './generated/a.js';\nexport * from './generated/b.js';\n",
        'src/z.ts':
          "import { twin } from './barrel.js';\nexport function run() { return twin(); }\n",
      },
      partial: true,
    },
    {
      name: 'authored targets preferred over generated collisions',
      files: {
        'src/generated/a.ts': 'export function twin() {}\n',
        'src/authored.ts': 'export function twin() {}\n',
        'src/barrel.ts': "export * from './generated/a.js';\nexport * from './authored.js';\n",
        'src/z.ts':
          "import { twin } from './barrel.js';\nexport function run() { return twin(); }\n",
      },
      partial: false,
    },
    {
      name: 'generated default export target',
      files: {
        'src/generated/a.ts': 'function twin() {}\nexport default twin;\n',
        'src/z.ts':
          "import twin from './generated/a.js';\nexport function run() { return twin(); }\n",
      },
      partial: false,
    },
    {
      name: 'Python generated target',
      files: {
        'src/api_pb2.py': 'def twin():\n    return 1\n\ndef unused():\n    return 2\n',
        'src/app.py': 'from api_pb2 import twin\ndef run():\n    return twin()\n',
      },
      partial: false,
    },
    {
      name: 'generated C++ protobuf include target',
      files: {
        'src/generated/proto/api.pb.h':
          '// Code generated by fixture. DO NOT EDIT.\nint ping() { return 1; }\nint unused() { return 0; }\n',
        'src/main.cc': '#include "generated/proto/api.pb.h"\nint run() { return ping(); }\n',
      },
      partial: false,
    },
    {
      name: 'generated header and authored string decoy',
      files: {
        'src/api.ts': '// @generated\nexport function twin() {}\n',
        'src/z.ts':
          "import { twin } from './api.js';\nconst label = '@generated';\nexport function run() { return twin(); }\n",
      },
      partial: false,
    },
  ])('matches $name without TS compute rerun', async ({ files, partial }) => {
    await withJournalRoots(async () => {
      const root = await writeRepo({
        'package.json': '{"name":"generated-cases","private":true}',
        ...files,
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const on = await buildNodeRepoGraph({ root, ...pipelineFlags(true) });
      expect(digestOf(on)).toMatch(/^[0-9a-f]{64}$/);
      expect(digestOf(on)).toBe(digestOf(off));
      expect(on.status).toBe(partial ? 'partial' : 'complete');
      if (partial)
        expect(on.quality.unknownZones.map((zone) => zone.code)).toContain(
          'graph.source-call-ambiguous'
        );
      assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
    });
  });

  it.each([
    {
      language: 'go',
      extension: 'go',
      source: 'package demo\nfunc Ping() {}\nfunc run() { Ping() }\n',
    },
    {
      language: 'java',
      extension: 'java',
      source: 'public class Demo {}\npublic void Ping() {}\npublic void run() { Ping(); }\n',
    },
    {
      language: 'dotnet',
      extension: 'cs',
      source: 'public class Demo {}\npublic void Ping() {}\npublic void Run() { Ping(); }\n',
    },
    { language: 'rust', extension: 'rs', source: 'pub fn ping() {}\nfn run() { ping(); }\n' },
    {
      language: 'c-cpp',
      extension: 'cpp',
      source: 'void ping() {}\nint run() { ping(); return 0; }\n',
    },
    {
      language: 'php',
      extension: 'php',
      source: '<?php\nfunction ping() {}\nfunction run() { ping(); }\n',
    },
    { language: 'ruby', extension: 'rb', source: 'def ping()\nend\ndef run()\n  ping()\nend\n' },
    { language: 'swift', extension: 'swift', source: 'func ping() {}\nfunc run() { ping() }\n' },
    {
      language: 'elixir',
      extension: 'ex',
      source: 'defmodule Demo do\n  def ping() do\n  end\n  def run() do\n    ping()\n  end\nend\n',
    },
    { language: 'kotlin', extension: 'kt', source: 'fun ping() {}\nfun run() { ping() }\n' },
    {
      language: 'objective-c',
      extension: 'm',
      source: '- (void)ping {}\n- (void)run { [self ping]; }\n',
    },
  ])(
    'projects $language exclusively in Rust with product parity',
    async ({ extension, source }) => {
      await withJournalRoots(async () => {
        const root = await writeRepo({
          'package.json': '{"name":"matrix-sp1","private":true}',
          [`src/main.${extension}`]: source,
        });
        const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
        const on = await buildNodeRepoGraph({ root, ...pipelineFlags(true) });
        expect(on.status, JSON.stringify(on.diagnostics)).toBe(off.status);
        expect(digestOf(on)).toMatch(/^[0-9a-f]{64}$/);
        expect(digestOf(on)).toBe(digestOf(off));
        assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
      });
    }
  );

  it('binds exported Go peers and preserves generated target proof across files', async () => {
    await withJournalRoots(async () => {
      const root = await writeRepo({
        'package.json': '{"name":"go-generated-peers","private":true}',
        'src/main.go': 'package demo\nfunc Run() { Ping() }\n',
        'src/helper_generated.go':
          '// Code generated by fixture. DO NOT EDIT.\npackage demo\nfunc Ping() {}\nfunc Unused() {}\n',
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const on = await buildNodeRepoGraph({ root, ...pipelineFlags(true) });
      expect(on.status).toBe(off.status);
      expect(digestOf(on)).toMatch(/^[0-9a-f]{64}$/);
      expect(digestOf(on)).toBe(digestOf(off));
      assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
    });
  });

  it('keeps implicit directory peers language-scoped', async () => {
    await withJournalRoots(async () => {
      const root = await writeRepo({
        'package.json': '{"name":"peer-languages","private":true}',
        'src/main.go': 'package demo\nfunc Run() { Ping() }\n',
        'src/lib.rs': 'pub fn Ping() {}\n',
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const on = await buildNodeRepoGraph({ root, ...pipelineFlags(true) });
      expect(digestOf(on)).toMatch(/^[0-9a-f]{64}$/);
      expect(digestOf(on)).toBe(digestOf(off));
      assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
    });
  });

  it('serves a materialized repo build with Rust compute and kernel disabled', async () => {
    const root = await writeRepo(seedFiles());
    const off = await buildNodeRepoGraph({
      root,
      ...pipelineFlags(false),
      nativeInput: GRAPH_NATIVE_INPUT_DISABLED,
    });
    const on = await buildNodeRepoGraph({
      root,
      ...pipelineFlags(true),
      nativeInput: GRAPH_NATIVE_INPUT_DISABLED,
    });
    expect(on.status, JSON.stringify(on.diagnostics)).toBe('complete');
    expect(on.graph).toBeDefined();
    expect(on.compositionReceipt?.factSetDigest.value).toMatch(/^[0-9a-f]{64}$/);
    expect(on.compositionReceipt?.factSetDigest.value).toBe(
      off.compositionReceipt?.factSetDigest.value
    );
    expect(on.compositionReceipt?.contentDigest.value).toMatch(/^[0-9a-f]{64}$/);
    expect(on.compositionReceipt?.contentDigest.value).toBe(
      off.compositionReceipt?.contentDigest.value
    );
    expect(on.graph?.nodes.length).toBe(off.graph?.nodes.length);
    expect(on.graph?.edges.length).toBe(off.graph?.edges.length);
    assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
  });

  it('preserves partial symbol/call limit evidence on the exclusive pipeline', async () => {
    await withJournalRoots(async () => {
      const source =
        Array.from({ length: 2_051 }, (_, i) => `export function f${i}() {}`).join('\n') +
        '\n' +
        'f0();\n'.repeat(515);
      const root = await writeRepo({
        'package.json': '{"name":"limits","private":true}',
        'src/limits.ts': source,
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const on = await buildNodeRepoGraph({ root, ...pipelineFlags(true) });
      expect(on.status).toBe('partial');
      expect(on.quality.graph).toBeDefined();
      expect(on.quality.graph!.providerFailures).not.toContainEqual({
        providerId: 'workspai.graph.provider.source-declarations',
        code: 'GRAPH_PROVIDER_BATCH_FAILED',
      });
      expect(digestOf(on)).not.toBe('');
      expect(digestOf(on)).toBe(digestOf(off));
      expect(on.quality.unknownZones.map((zone) => zone.code)).toEqual(
        expect.arrayContaining([
          'graph.source-declarations-truncated',
          'graph.source-calls-truncated',
        ])
      );
      assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
    });
  }, 30_000);

  it('keeps bounded Rust facts and reports scanner truncation as partial', async () => {
    await withJournalRoots(async () => {
      const source = Array.from(
        { length: 16_385 },
        (_, index) => `function bounded_${index}() {}`
      ).join('\n');
      const root = await writeRepo({
        'package.json': '{"name":"bounded-scan","private":true}',
        'src/large.ts': source,
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const on = await buildNodeRepoGraph({ root, ...pipelineFlags(true) });
      expect(on.status).toBe('partial');
      expect(on.quality.graph).toBeDefined();
      expect(on.quality.graph!.providerFailures).not.toContainEqual({
        providerId: 'workspai.graph.provider.source-declarations',
        code: 'GRAPH_PROVIDER_BATCH_FAILED',
      });
      expect(digestOf(on)).toBe(digestOf(off));
      expect(on.quality.unknownZones).toContainEqual(
        expect.objectContaining({
          code: 'graph.source-declarations-truncated',
          scope: 'src/large.ts',
        })
      );
      expect(on.metrics.nativeSourcePipeline?.explicitFallback).toBe(0);
      assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
    });
  }, 30_000);

  it('matches the oracle for identical bytes under Node and Python locators', async () => {
    await withJournalRoots(async () => {
      const source = 'def alpha():\n    return 1\n';
      const root = await writeRepo({
        'package.json': '{"name":"mixed-language","private":true}',
        'src/same.ts': source,
        'src/same.py': source,
      });
      const off = await buildNodeRepoGraph({ root, ...pipelineFlags(false) });
      const on = await buildNodeRepoGraph({ root, ...pipelineFlags(true) });
      expect(off.status).toBe('complete');
      expect(on.status).toBe('complete');
      expect(digestOf(on)).toBe(digestOf(off));
      expect(on.metrics.nativeSourcePipeline?.uniqueInputs).toBe(2);
      assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
    });
  });

  it('keeps digest through cold, warm, edit, create, delete, abort, restart, compact', async () => {
    await withJournalRoots(async () => {
      const root = await writeRepo(seedFiles());
      const session = createGraphProductBuildSession();
      const flags = pipelineFlags(true);
      const build = () => buildNodeRepoGraph({ root, session, ...flags });

      const cold = await build();
      expect(cold.status).toBe('complete');
      const coldDigest = digestOf(cold);
      expect(coldDigest).toMatch(/^[0-9a-f]{64}$/i);
      const sdEdges = cold.metrics.nativeSourceEdgeProjection?.find(
        (row) => row.providerId === 'workspai.graph.provider.source-declarations'
      );
      expect(sdEdges?.typescript ?? 0).toBe(0);
      expect(sdEdges?.projected ?? 0).toBeGreaterThan(0);
      assertNativeSourcePipelineExecution(cold.metrics.nativeSourcePipeline);

      const warm = await build();
      expect(warm.status).toBe('complete');
      expect(digestOf(warm)).toBe(coldDigest);

      await fs.writeFile(
        path.join(root, 'src/lib.ts'),
        'export function helper(): number { return 2; }\n',
        'utf8'
      );
      const edited = await build();
      expect(edited.status).toBe('complete');
      const editedDigest = digestOf(edited);
      expect(editedDigest).toMatch(/^[0-9a-f]{64}$/i);
      expect(editedDigest).not.toBe(coldDigest);

      const editedOracleSession = createGraphProductBuildSession();
      const editedOracle = await buildNodeRepoGraph({
        root,
        session: editedOracleSession,
        ...flags,
      });
      expect(digestOf(editedOracle)).toBe(editedDigest);
      await editedOracleSession.dispose();

      // In-place content restore (same locator, prior bytes) must complete on the
      // compact kernel — not STREAM_INCOMPLETE from content-keyed scope digests.
      await fs.writeFile(path.join(root, 'src/lib.ts'), seedFiles()['src/lib.ts']!, 'utf8');
      const restored = await build();
      expect(restored.status).toBe('complete');
      expect(digestOf(restored)).toBe(coldDigest);
      await fs.writeFile(
        path.join(root, 'src/lib.ts'),
        'export function helper(): number { return 2; }\n',
        'utf8'
      );
      const reedited = await build();
      expect(reedited.status).toBe('complete');
      expect(digestOf(reedited)).toBe(editedDigest);

      await fs.writeFile(path.join(root, 'src/extra.ts'), 'export const extra = 1;\n', 'utf8');
      const created = await build();
      expect(created.status).toBe('complete');
      const createdDigest = digestOf(created);
      expect(createdDigest).not.toBe(editedDigest);

      await fs.rm(path.join(root, 'src/extra.ts'));
      const deleted = await build();
      expect(deleted.status).toBe('complete');
      expect(digestOf(deleted)).toBe(editedDigest);

      const controller = new AbortController();
      let acked = 0;
      await fs.writeFile(
        path.join(root, 'src/lib.ts'),
        'export function helper(): number { return 3; }\n'
      );
      const aborted = await runWithNativeSourceEdgeAckObserverForTest(
        (providerId, count) => {
          if (providerId === 'workspai.graph.provider.source-declarations') {
            acked += count;
            controller.abort();
          }
        },
        () => buildNodeRepoGraph({ root, session, signal: controller.signal, ...flags })
      );
      expect(acked).toBeGreaterThan(0);
      expect(aborted.status, JSON.stringify(aborted.diagnostics)).toBe('cancelled');
      expect(aborted.nativeSnapshot?.factDigest?.value).toBeUndefined();
      const durableEntries = await fs.readdir(process.env.WORKSPAI_GRAPH_JOURNAL_ROOT!, {
        recursive: true,
      });
      expect(durableEntries.some((entry) => entry.endsWith('journal.rjnl'))).toBe(true);
      expect(aborted.metrics.nativeSourceEdgeProjection?.every((row) => row.committed === 0)).toBe(
        true
      );
      await fs.writeFile(
        path.join(root, 'src/lib.ts'),
        'export function helper(): number { return 2; }\n'
      );

      const afterAbort = await build();
      expect(afterAbort.status).toBe('complete');
      expect(digestOf(afterAbort)).toBe(editedDigest);

      await session.dispose();
      await disposeResidentSessions();

      const restarted = createGraphProductBuildSession();
      const restartedBuild = await buildNodeRepoGraph({
        root,
        session: restarted,
        ...flags,
      });
      expect(restartedBuild.status).toBe('complete');
      expect(digestOf(restartedBuild)).toBe(editedDigest);
      await restarted.dispose();
      await disposeResidentSessions();

      const compactSession = createGraphProductBuildSession();
      const beforeCompact = await buildNodeRepoGraph({ root, session: compactSession, ...flags });
      expect(beforeCompact.status).toBe('complete');
      expect(digestOf(beforeCompact)).toBe(editedDigest);
      await compactPooledResidentJournal();
      await restartPooledResidentSession();
      const afterCompact = await buildNodeRepoGraph({ root, session: compactSession, ...flags });
      expect(afterCompact.status).toBe('complete');
      expect(digestOf(afterCompact)).toBe(editedDigest);
      expect(afterCompact.nativeSnapshot?.nodeCount).toBeGreaterThan(0);
      await compactSession.dispose();
    });
  }, 120_000);

  it('matches legacy native-edge digest on the lifecycle fixture (pipeline vs off)', async () => {
    await withJournalRoots(async () => {
      const root = await writeRepo(seedFiles());
      const legacySession = createGraphProductBuildSession();
      const legacy = await buildNodeRepoGraph({
        root,
        session: legacySession,
        ...pipelineFlags(false),
      });
      await legacySession.dispose();
      await disposeResidentSessions();

      const pipelineSession = createGraphProductBuildSession();
      const pipeline = await buildNodeRepoGraph({
        root,
        session: pipelineSession,
        ...pipelineFlags(true),
      });
      await pipelineSession.dispose();

      expect(legacy.status).toBe('complete');
      expect(pipeline.status).toBe('complete');
      expect(digestOf(pipeline)).toBe(digestOf(legacy));
      expect(digestOf(pipeline)).toMatch(/^[0-9a-f]{64}$/i);
    });
  }, 120_000);
});
