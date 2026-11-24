/**
 * OpenBot product lifecycle for SP1 (retained Rust source pipeline).
 * cold → warm → edit → delete → abort → restart → compact.
 * Mutates a temp copy of the pinned OpenBot; pin stays pristine.
 * G8 BLOCKED — no speedup claim; source-declarations is Rust-only.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { buildNodeRepoGraph, createGraphProductBuildSession } from '../src/adapters/node/index.ts';
import {
  compactPooledResidentJournal,
  restartPooledResidentSession,
  disposeResidentSessions,
} from '../src/application/native-partition-session.ts';
import { runWithNativeSourceEdgeAckObserverForTest } from '../src/application/native-source-edge-telemetry.ts';

function assertPipelineEdgeHealth(
  rows: readonly {
    providerId: string;
    projected: number;
    sent: number;
    acked: number;
    committed: number;
    typescript: number;
  }[],
  mode: 'full' | 'delta'
): void {
  for (const row of rows) {
    if (row.typescript !== 0) throw new Error(`typescript-rerun:${row.providerId}`);
    if (row.sent !== row.acked || row.sent !== row.committed) {
      throw new Error(`transport-coverage:${row.providerId}`);
    }
    if (row.sent > row.projected) throw new Error(`sent-exceeds-projected:${row.providerId}`);
    if (mode === 'full' && row.projected > 0 && row.sent !== row.projected) {
      throw new Error(`full-commit-coverage:${row.providerId}`);
    }
  }
}

const openBotPin =
  process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '/tmp/workspai-openbot-clean-ba3ab6e4';
const OUT =
  process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_LIFECYCLE_OUT ??
  '/tmp/workspai-source-pipeline-lifecycle.json';

if (!existsSync(openBotPin)) {
  console.error('missing openbot pin', openBotPin);
  process.exit(2);
}

const flags = {
  rustStructuralSource: true,
  rustSourceEdgesNative: true,
  rustSourcePipelineNative: true,
  rustCallGraphNative: false,
  rustIdentityNative: false,
} as const;

function digestOf(result: { nativeSnapshot?: { factDigest?: { value?: string } } }): string {
  return result.nativeSnapshot?.factDigest?.value ?? '';
}

function sdEdge(result: {
  metrics: {
    nativeSourceEdgeProjection?: readonly {
      providerId: string;
      projected: number;
      typescript: number;
    }[];
  };
}) {
  return result.metrics.nativeSourceEdgeProjection?.find(
    (row) => row.providerId === 'workspai.graph.provider.source-declarations'
  );
}

const workRoot = mkdtempSync(join(tmpdir(), 'sp1-openbot-life-'));
const journalRoot = mkdtempSync(join(tmpdir(), 'sp1-openbot-life-j-'));
const snapshotRoot = mkdtempSync(join(tmpdir(), 'sp1-openbot-life-s-'));
cpSync(openBotPin, workRoot, { recursive: true });

process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE = '1';
delete process.env.WORKSPAI_GRAPH_NATIVE_CALL_GRAPH;
delete process.env.WORKSPAI_GRAPH_NATIVE_IDENTITY;

const steps: Record<string, unknown>[] = [];
let failed = false;

try {
  const session = createGraphProductBuildSession();
  const build = async (label: string, mode: 'full' | 'delta' | 'reuse' = 'full') => {
    const started = performance.now();
    const result = await buildNodeRepoGraph({ root: workRoot, session, ...flags });
    const wallMs = Math.round(performance.now() - started);
    const edge = sdEdge(result);
    const edges = result.metrics.nativeSourceEdgeProjection ?? [];
    const row = {
      label,
      status: result.status,
      digest: digestOf(result),
      wallMs,
      sdProjected: edge?.projected ?? null,
      sdSent: edge?.sent ?? null,
      sdCommitted: edge?.committed ?? null,
      sdTypescript: edge?.typescript ?? null,
      edgeMode: mode,
    };
    steps.push(row);
    if (result.status === 'complete' && mode !== 'reuse' && edges.some((e) => e.projected > 0)) {
      assertPipelineEdgeHealth(edges, mode);
    }
    return result;
  };

  const cold = await build('cold', 'full');
  if (cold.status !== 'complete' || !digestOf(cold)) failed = true;
  const coldDigest = digestOf(cold);

  const warm = await build('warm', 'reuse');
  if (digestOf(warm) !== coldDigest) failed = true;

  // In-place content restore (same locator → prior bytes) under session inventory
  // reuse; previously failed with GRAPH_COMPOSITION_STREAM_INCOMPLETE (reject 15)
  // when generation scope keys included content digests.
  const editLocator = join(workRoot, 'agent-bot/src/history.ts');
  const editOriginal = readFileSync(editLocator, 'utf8');
  writeFileSync(editLocator, `${editOriginal}\nexport const sp1LifecycleEdit = 1;\n`, 'utf8');
  const edited = await build('edit', 'delta');
  const editedDigest = digestOf(edited);
  if (edited.status !== 'complete' || !editedDigest || editedDigest === coldDigest) failed = true;

  writeFileSync(editLocator, editOriginal, 'utf8');
  const restored = await build('restore', 'delta');
  if (restored.status !== 'complete' || digestOf(restored) !== coldDigest) failed = true;

  writeFileSync(editLocator, `${editOriginal}\nexport const sp1AbortEdit = 1;\n`, 'utf8');
  const controller = new AbortController();
  let abortAckCount = 0;
  const abortStarted = performance.now();
  const aborted = await runWithNativeSourceEdgeAckObserverForTest(
    (providerId, count) => {
      if (providerId === 'workspai.graph.provider.source-declarations') {
        abortAckCount += count;
        controller.abort();
      }
    },
    () => buildNodeRepoGraph({ root: workRoot, session, signal: controller.signal, ...flags })
  );
  const abortEdges = aborted.metrics.nativeSourceEdgeProjection ?? [];
  steps.push({
    label: 'abort-after-ack',
    status: aborted.status,
    acked: abortAckCount,
    committed: abortEdges.reduce((n, row) => n + row.committed, 0),
    digest: digestOf(aborted) || null,
    wallMs: Math.round(performance.now() - abortStarted),
  });
  if (
    aborted.status !== 'cancelled' ||
    abortAckCount <= 0 ||
    abortEdges.some((row) => row.committed !== 0)
  )
    failed = true;
  writeFileSync(editLocator, editOriginal, 'utf8');

  const afterAbort = await build('after-abort', 'delta');
  if (digestOf(afterAbort) !== coldDigest) failed = true;

  await session.dispose();
  await disposeResidentSessions();

  // Fresh product session; durable journal may warm-skip transport (sent=0)
  // while SP1 still projects. Require digest recovery + no TS re-exec.
  const restartSession = createGraphProductBuildSession();
  const restartStarted = performance.now();
  const restarted = await buildNodeRepoGraph({
    root: workRoot,
    session: restartSession,
    ...flags,
  });
  const restartEdge = sdEdge(restarted);
  const restartEdges = restarted.metrics.nativeSourceEdgeProjection ?? [];
  steps.push({
    label: 'restart',
    status: restarted.status,
    digest: digestOf(restarted),
    wallMs: Math.round(performance.now() - restartStarted),
    sdProjected: restartEdge?.projected ?? null,
    sdSent: restartEdge?.sent ?? null,
    sdCommitted: restartEdge?.committed ?? null,
    sdTypescript: restartEdge?.typescript ?? null,
    edgeMode: 'restart',
  });
  if (restarted.status !== 'complete' || digestOf(restarted) !== coldDigest) {
    failed = true;
  } else {
    for (const row of restartEdges) {
      if (row.typescript !== 0) failed = true;
      if (row.sent !== row.acked || row.sent !== row.committed) failed = true;
    }
  }
  await restartSession.dispose();
  await disposeResidentSessions();

  // Compact the populated product journal, not an unrelated empty session.
  const compactSession = createGraphProductBuildSession();
  const beforeCompact = await buildNodeRepoGraph({
    root: workRoot,
    session: compactSession,
    ...flags,
  });
  const beforeDigest = digestOf(beforeCompact);
  if (beforeCompact.status !== 'complete' || beforeDigest !== coldDigest) failed = true;
  await compactPooledResidentJournal();
  await restartPooledResidentSession();
  const afterCompact = await buildNodeRepoGraph({
    root: workRoot,
    session: compactSession,
    ...flags,
  });
  steps.push({
    label: 'compaction',
    status: afterCompact.status,
    digestBefore: beforeDigest,
    digestAfter: digestOf(afterCompact),
    digestMatch: beforeDigest === digestOf(afterCompact),
    nodeCount: afterCompact.nativeSnapshot?.nodeCount,
  });
  if (afterCompact.status !== 'complete' || digestOf(afterCompact) !== coldDigest) failed = true;
  await compactSession.dispose();
  await disposeResidentSessions();
} catch (error) {
  failed = true;
  steps.push({
    label: 'error',
    status: 'failed',
    message: error instanceof Error ? error.message : String(error),
  });
} finally {
  await disposeResidentSessions();
  rmSync(workRoot, { recursive: true, force: true });
  rmSync(journalRoot, { recursive: true, force: true });
  rmSync(snapshotRoot, { recursive: true, force: true });
}

const report = {
  schema: 'workspai.graph.source-pipeline-lifecycle.v2',
  g8: 'BLOCKED',
  admitted: false,
  openBotPin,
  workRootNote: 'temp copy; pin unmodified',
  passed: !failed,
  steps,
  note: 'Lifecycle evidence only. No speedup/RSS claim. SP1 is mandatory; legacy switches cannot restore TS compute.',
};

writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
console.error('wrote', OUT, failed ? 'FAILED' : 'PASSED');
process.exitCode = failed ? 2 : 0;
