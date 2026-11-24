import { createRepositorySurfacesOracleProvider } from '../support/repository-surfaces-oracle.js';
import {
  assertNativeSourceEdgesCommitted,
  runWithNativeSourceEdgeAckObserverForTest,
} from '../../src/application/native-source-edge-telemetry.js';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
} from '../../src/adapters/node/index.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import {
  disposeResidentSessions,
  compactPooledResidentJournal,
  restartPooledResidentSession,
} from '../../src/application/native-partition-session.js';
import {
  createStandardRepositoryProviders,
  BUILD_TOPOLOGY_PROVIDER_ID,
} from '../../src/providers/index.js';
import { createBuildTopologyOracleProvider } from '../support/build-topology-oracle.js';
it('keeps multi-chunk topology through warm/edit/restore/delete/compact/restart against an independent oracle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'build-native-life-')),
    journal = mkdtempSync(join(tmpdir(), 'build-native-j-')),
    snapshot = mkdtempSync(join(tmpdir(), 'build-native-s-'));
  const oracleJournal = mkdtempSync(join(tmpdir(), 'build-oracle-j-')),
    oracleSnapshot = mkdtempSync(join(tmpdir(), 'build-oracle-s-'));
  const oldJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT,
    oldSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
  const original = Array.from(
    { length: 150 },
    (_, i) => `cc_library(name="lib.${i}",deps=[":dep"])`
  ).join('\n');
  writeFileSync(join(root, 'data.mat'), Buffer.from([0, 255, 1]));
  writeFileSync(join(root, 'README.md'), '# Governed document');
  writeFileSync(join(root, 'ADR-00.md'), '# Declared architecture decision');
  writeFileSync(join(root, 'api.test.proto'), 'syntax = "proto3";\nmessage Payload {}\n');
  writeFileSync(join(root, 'BUILD'), original);
  writeFileSync(
    join(root, 'CMakeLists.txt'),
    'add_library(é src.cc)\nadd_library(Z other.cc)\ntarget_link_libraries(é PUBLIC Z)\n'
  );
  const session = createGraphProductBuildSession();
  const build = async (oracle = false) => {
    // The test oracle intentionally shares the provider version for digest comparison,
    // but has the old collect partition layout. Never mutate the product resident
    // session with that synthetic layout: independent implementation, independent store.
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = oracle ? oracleJournal : journal;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = oracle ? oracleSnapshot : snapshot;
    let result;
    try {
      result = await buildNodeRepoGraph({
        root,
        session: oracle ? undefined : session,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        ...(oracle
          ? {
              providers: createStandardRepositoryProviders().map((p) =>
                p.manifest.id === BUILD_TOPOLOGY_PROVIDER_ID
                  ? createBuildTopologyOracleProvider()
                  : p.manifest.id === 'workspai.graph.provider.repository-surfaces'
                    ? createRepositorySurfacesOracleProvider()
                    : p
              ),
            }
          : {}),
      });
    } finally {
      process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
      process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
    }
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('complete');
    expect(result.nativeSnapshot?.factDigest.value).toMatch(/^[a-f0-9]{64}$/);
    return result;
  };
  try {
    const cold = await build(),
      oracle = await build(true);
    expect(cold.nativeSnapshot?.factDigest).toEqual(oracle.nativeSnapshot?.factDigest);
    expect(cold.metrics.providerFacts).toBe(oracle.metrics.providerFacts);
    const nativeBuild = cold.metrics.nativeSourceEdgeProjection?.find(
      (r) => r.providerId === BUILD_TOPOLOGY_PROVIDER_ID
    );
    expect(nativeBuild).toBeDefined();
    assertNativeSourceEdgesCommitted([nativeBuild!], true);
    for (const name of [
      'documentation-surfaces',
      'architecture-decisions',
      'repository-surfaces',
    ]) {
      const row = cold.metrics.nativeSourceEdgeProjection?.find(
        (r) => r.providerId === `workspai.graph.provider.${name}`
      );
      expect(row).toBeDefined();
      assertNativeSourceEdgesCommitted([row!], true);
    }
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    writeFileSync(join(root, 'BUILD'), original + '\ncc_binary(name="new")');
    const edit = await build();
    expect(edit.nativeSnapshot?.factDigest).not.toEqual(cold.nativeSnapshot?.factDigest);
    expect(edit.nativeSnapshot?.factDigest).toEqual((await build(true)).nativeSnapshot?.factDigest);
    writeFileSync(join(root, 'BUILD'), original);
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    const controller = new AbortController();
    let acked = 0;
    writeFileSync(join(root, 'BUILD'), original + '\ncc_binary(name="aborted")');
    const aborted = await runWithNativeSourceEdgeAckObserverForTest(
      (id, count) => {
        if (id === BUILD_TOPOLOGY_PROVIDER_ID) {
          acked += count;
          controller.abort();
        }
      },
      () =>
        buildNodeRepoGraph({
          root,
          session,
          nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
          signal: controller.signal,
        })
    );
    expect(acked).toBeGreaterThan(0);
    expect(aborted.status).toBe('cancelled');
    expect(
      aborted.metrics.nativeSourceEdgeProjection?.find(
        (r) => r.providerId === BUILD_TOPOLOGY_PROVIDER_ID
      )?.committed
    ).toBe(0);
    writeFileSync(join(root, 'BUILD'), original);
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    // The compaction probe requires exactly one resident child. Close the
    // independent oracle child too, then resume only the product journal.
    await disposeResidentSessions();
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    await compactPooledResidentJournal();
    await restartPooledResidentSession();
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    unlinkSync(join(root, 'CMakeLists.txt'));
    unlinkSync(join(root, 'README.md'));
    unlinkSync(join(root, 'ADR-00.md'));
    unlinkSync(join(root, 'api.test.proto'));
    unlinkSync(join(root, 'data.mat'));
    const deleted = await build();
    expect(deleted.nativeSnapshot?.factDigest).not.toEqual(cold.nativeSnapshot?.factDigest);
    expect(deleted.nativeSnapshot?.factDigest).toEqual(
      (await build(true)).nativeSnapshot?.factDigest
    );
  } finally {
    await session.dispose();
    await disposeResidentSessions();
    for (const p of [root, journal, snapshot, oracleJournal, oracleSnapshot])
      rmSync(p, { recursive: true, force: true });
    if (oldJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = oldJournal;
    if (oldSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = oldSnapshot;
  }
}, 120_000);
