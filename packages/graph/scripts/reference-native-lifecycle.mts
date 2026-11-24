/** Read-only pinned-reference qualification of the Rust product build/query path. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { buildNodeRepoGraph, createGraphProductBuildSession } from '../src/adapters/node/index.js';
import {
  compactPooledResidentJournal,
  restartPooledResidentSession,
  disposeResidentSessions,
} from '../src/application/native-partition-session.js';
import { NativeGraphQuerySession } from '../src/application/native-query-session.js';
import { resolveComposeBinary } from '../src/application/owned-composition.js';
import { assertNativeSourcePipelineExecution } from '../src/application/native-source-pipeline-telemetry.js';
import { assertNativeSourceEdgesCommitted } from '../src/application/native-source-edge-telemetry.js';
import { requireGitStdout } from './safe-path-git.mjs';
import { verifyComposeGraphBuildEvidence } from './native-binary-artifact.mjs';
import type { GraphRepoBuildResult } from '../src/application/repo-build-types.js';

const root = process.argv[2];
const out = process.argv[3];
if (!root || !out) throw new Error('usage: reference-native-lifecycle.mts <root> <artifact>');
const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));
const binary = resolveComposeBinary();
if (!binary) throw new Error('native-binary-missing');
const evidence = verifyComposeGraphBuildEvidence(binary.path, repositoryRoot);
const referenceBefore = {
  commit: requireGitStdout(['rev-parse', 'HEAD'], root),
  clean: requireGitStdout(['status', '--porcelain', '-uall'], root) === '',
};
if (!referenceBefore.clean) throw new Error('reference-not-clean');
const journalRoot = mkdtempSync(join(tmpdir(), 'reference-native-journal-'));
const snapshotRoot = mkdtempSync(join(tmpdir(), 'reference-native-snapshot-'));
process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
delete process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
delete process.env.WORKSPAI_GRAPH_COMPOSE_FAULT;
delete process.env.WORKSPAI_GRAPH_CHILD_FAULT;
const rows: unknown[] = [];
const failures: string[] = [];
const session = createGraphProductBuildSession();
const quality = (result: GraphRepoBuildResult) => {
  const { generation: _generation, ...graph } = result.quality.graph ?? {};
  return { ...result.quality, graph };
};
const digest = (result: GraphRepoBuildResult) => result.nativeSnapshot?.factDigest.value ?? '';
const build = async (label: string) => {
  const started = performance.now();
  const result = await buildNodeRepoGraph({ root, session });
  rows.push({
    label,
    status: result.status,
    wallMs: performance.now() - started,
    factDigest: digest(result),
    contentDigest: result.nativeSnapshot?.contentDigest.value,
    nodeCount: result.nativeSnapshot?.nodeCount,
    edgeCount: result.nativeSnapshot?.edgeCount,
    factCount: result.nativeSnapshot?.factCount,
    inputFiles: result.metrics.inputFiles,
    omittedFiles: result.metrics.omittedFiles,
    quality: quality(result),
    nativeSourcePipeline: result.metrics.nativeSourcePipeline,
    nativeSourceEdgeProjection: result.metrics.nativeSourceEdgeProjection,
    diagnostic: result.metrics.compositionTimings?.ownedComposeDiagnostic,
    diagnostics: result.diagnostics,
    nativeAttempt: result.metrics.nativeAttempt,
    compositionTimings: result.metrics.compositionTimings,
  });
  if (!digest(result) || ['failed', 'cancelled'].includes(result.status))
    failures.push(`${label}:build`);
  return result;
};
try {
  const cold = await build('cold');
  assertNativeSourcePipelineExecution(cold.metrics.nativeSourcePipeline);
  assertNativeSourceEdgesCommitted(cold.metrics.nativeSourceEdgeProjection ?? [], true);
  const assertSame = (label: string, result: GraphRepoBuildResult) => {
    if (digest(cold) !== digest(result)) failures.push(`${label}:digest`);
    if (
      !cold.nativeSnapshot?.contentDigest.value ||
      cold.nativeSnapshot.contentDigest.value !== result.nativeSnapshot?.contentDigest.value
    )
      failures.push(`${label}:content-digest`);
    if (cold.status !== result.status) failures.push(`${label}:status`);
    if (JSON.stringify(quality(cold)) !== JSON.stringify(quality(result)))
      failures.push(`${label}:quality`);
  };
  assertSame('warm', await build('warm'));
  assertSame('warm-repeat', await build('warm-repeat'));
  if (!cold.nativeSnapshot) throw new Error('native-snapshot-required');
  const query = await NativeGraphQuerySession.open(cold.nativeSnapshot);
  try {
    const queryStarted = performance.now();
    const [nodes, edges] = await Promise.all([
      query.query('nodes', { pageSize: 8 }),
      query.query('edges', { pageSize: 8 }),
    ]);
    const first = nodes.records[0] as { id?: string } | undefined;
    const traversal = first?.id
      ? await query.query('traverse', { pageSize: 8, extra: `${first.id}\n2\n*\nboth` })
      : undefined;
    rows.push({
      label: 'query',
      wallMs: performance.now() - queryStarted,
      nodeRecords: nodes.records.length,
      edgeRecords: edges.records.length,
      traversalRecords: traversal?.records.length,
      serializedConcurrentRequests: true,
    });
  } finally {
    await query.close();
  }
  await compactPooledResidentJournal();
  await restartPooledResidentSession();
  assertSame('compact-restart', await build('compact-restart'));
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  await session.dispose();
  await disposeResidentSessions();
  rmSync(journalRoot, { recursive: true, force: true });
  rmSync(snapshotRoot, { recursive: true, force: true });
}
const referenceAfter = {
  commit: requireGitStdout(['rev-parse', 'HEAD'], root),
  clean: requireGitStdout(['status', '--porcelain', '-uall'], root) === '',
};
if (JSON.stringify(referenceBefore) !== JSON.stringify(referenceAfter))
  failures.push('reference-drift');
const finalEvidence = verifyComposeGraphBuildEvidence(binary.path, repositoryRoot);
if (
  finalEvidence.sha256 !== evidence.sha256 ||
  finalEvidence.sourceTreeDigest !== evidence.sourceTreeDigest
)
  failures.push('binary-drift');
const report = {
  schema: 'workspai.graph.reference-native-lifecycle.v1',
  g8: 'BLOCKED',
  admitted: false,
  reference: referenceBefore,
  evidence,
  failures,
  pass: failures.length === 0,
  rows,
};
writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ pass: report.pass, failures, steps: rows.length }));
process.exitCode = report.pass ? 0 : 2;
