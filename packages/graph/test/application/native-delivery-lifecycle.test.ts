import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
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
  assertNativeSourceEdgesCommitted,
  runWithNativeSourceEdgeAckObserverForTest,
} from '../../src/application/native-source-edge-telemetry.js';
import { createCiWorkflowProvider } from '../../src/providers/ci-workflow.js';
import { createInfrastructureAsCodeProvider } from '../../src/providers/infrastructure-as-code.js';
import { createKubernetesTopologyProvider } from '../../src/providers/kubernetes-topology.js';
import { createCiWorkflowOracleProvider } from '../support/ci-workflow-oracle.js';
import { createInfrastructureAsCodeOracleProvider } from '../support/infrastructure-as-code-oracle.js';
import { createKubernetesTopologyOracleProvider } from '../support/kubernetes-topology-oracle.js';

it('commits native CI/IaC/Kubernetes through edit/restore/abort/restart/compaction', async () => {
  const dirs = Array.from({ length: 5 }, () =>
    mkdtempSync(join(tmpdir(), 'native-delivery-life-'))
  );
  const [root, journal, snapshot, oracleJournal, oracleSnapshot] = dirs as [
    string,
    string,
    string,
    string,
    string,
  ];
  const oldJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
  const oldSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  mkdirSync(join(root, 'k8s'), { recursive: true });
  const original = 'FROM node:24 AS build\nFROM nginx:stable\n';
  writeFileSync(join(root, 'Dockerfile'), original);
  writeFileSync(join(root, 'infra.tf'), 'resource "aws_sqs_queue" "events" {}\n');
  writeFileSync(join(root, '.github/workflows/ci.yml'), 'jobs: { test: {}, build: {} }\n');
  writeFileSync(
    join(root, 'k8s/deploy.yaml'),
    'apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: api }\n'
  );
  const session = createGraphProductBuildSession();
  const providers = () => [
    createCiWorkflowProvider(),
    createInfrastructureAsCodeProvider(),
    createKubernetesTopologyProvider(),
  ];
  const build = async (oracle = false) => {
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = oracle ? oracleJournal : journal;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = oracle ? oracleSnapshot : snapshot;
    try {
      const result = await buildNodeRepoGraph({
        root,
        session: oracle ? undefined : session,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        providers: oracle
          ? [
              createCiWorkflowOracleProvider(),
              createInfrastructureAsCodeOracleProvider(),
              createKubernetesTopologyOracleProvider(),
            ]
          : providers(),
      });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe('complete');
      expect(result.nativeSnapshot?.factDigest.value).toMatch(/^[a-f0-9]{64}$/);
      return result;
    } finally {
      process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
      process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
    }
  };
  try {
    const cold = await build();
    expect(cold.nativeSnapshot?.factDigest).toEqual((await build(true)).nativeSnapshot?.factDigest);
    for (const provider of providers()) {
      const row = cold.metrics.nativeSourceEdgeProjection?.find(
        (r) => r.providerId === provider.manifest.id
      );
      expect(row).toBeDefined();
      assertNativeSourceEdgesCommitted([row!], true);
    }
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    writeFileSync(join(root, 'Dockerfile'), original + 'FROM alpine:latest\n');
    const edited = await build();
    expect(edited.nativeSnapshot?.factDigest).not.toEqual(cold.nativeSnapshot?.factDigest);
    expect(edited.nativeSnapshot?.factDigest).toEqual(
      (await build(true)).nativeSnapshot?.factDigest
    );
    writeFileSync(join(root, 'Dockerfile'), original);
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    const controller = new AbortController();
    let acked = 0;
    writeFileSync(join(root, '.github/workflows/ci.yml'), 'jobs: { aborted: {} }\n');
    const aborted = await runWithNativeSourceEdgeAckObserverForTest(
      (id, count) => {
        if (id === 'workspai.graph.provider.ci-workflow') {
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
          providers: providers(),
        })
    );
    expect(acked).toBeGreaterThan(0);
    expect(aborted.status).toBe('cancelled');
    expect(
      aborted.metrics.nativeSourceEdgeProjection?.find(
        (r) => r.providerId === 'workspai.graph.provider.ci-workflow'
      )?.committed
    ).toBe(0);
    writeFileSync(join(root, '.github/workflows/ci.yml'), 'jobs: { test: {}, build: {} }\n');
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    await disposeResidentSessions();
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    await compactPooledResidentJournal();
    await restartPooledResidentSession();
    expect((await build()).nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
    unlinkSync(join(root, 'k8s/deploy.yaml'));
    expect((await build()).nativeSnapshot?.factDigest).toEqual(
      (await build(true)).nativeSnapshot?.factDigest
    );
  } finally {
    await session.dispose();
    await disposeResidentSessions();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    if (oldJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = oldJournal;
    if (oldSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = oldSnapshot;
  }
}, 120_000);
