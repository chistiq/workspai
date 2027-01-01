import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNodeRepoGraph, createGraphProductBuildSession } from '../src/adapters/node/index.ts';
import { disposeResidentSessions } from '../src/application/native-partition-session.ts';

const openBotRoot = '/tmp/workspai-openbot-clean-ba3ab6e4';
if (!existsSync(openBotRoot)) {
  console.error('missing openbot pin');
  process.exit(2);
}

async function run(label: string, pipeline: boolean) {
  const journalRoot = mkdtempSync(join(tmpdir(), `pipe-${label}-j-`));
  const snapshotRoot = mkdtempSync(join(tmpdir(), `pipe-${label}-s-`));
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
  process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_EDGES = '1';
  if (pipeline) process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE = '1';
  else delete process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE;
  delete process.env.WORKSPAI_GRAPH_NATIVE_CALL_GRAPH;
  delete process.env.WORKSPAI_GRAPH_NATIVE_IDENTITY;

  const session = createGraphProductBuildSession();
  const started = performance.now();
  const result = await buildNodeRepoGraph({
    root: openBotRoot,
    session,
    rustStructuralSource: true,
    rustSourceEdgesNative: true,
    rustSourcePipelineNative: pipeline,
    rustCallGraphNative: false,
    rustIdentityNative: false,
  });
  const wallMs = performance.now() - started;
  const digestObj = result.nativeSnapshot?.factDigest;
  const digest =
    typeof digestObj === 'string'
      ? digestObj
      : digestObj && typeof digestObj === 'object' && 'value' in digestObj
        ? String((digestObj as { value: string }).value)
        : '';
  const out = {
    label,
    pipeline,
    status: result.status,
    wallMs,
    compositionMs: result.metrics.compositionMs,
    factDigest: digest,
    nonemptyDigest: Boolean(digest && /^[0-9a-f]{64}$/i.test(digest)),
    edges: result.metrics.nativeSourceEdgeProjection,
    structuralBatch: result.sourceDeclarationsStructuralBatch
      ? {
          nativeEligibleCount: result.sourceDeclarationsStructuralBatch.nativeEligibleCount,
          typescriptFallbackCount:
            result.sourceDeclarationsStructuralBatch.typescriptFallbackCount,
          typescriptCallScanCount:
            result.sourceDeclarationsStructuralBatch.typescriptCallScanCount,
          typescriptCallBindCount:
            result.sourceDeclarationsStructuralBatch.typescriptCallBindCount,
        }
      : null,
  };
  await session.dispose();
  await disposeResidentSessions();
  rmSync(journalRoot, { recursive: true, force: true });
  rmSync(snapshotRoot, { recursive: true, force: true });
  return out;
}

const off = await run('off', false);
const on = await run('on', true);
const report = {
  schema: 'workspai.graph.source-pipeline-smoke.v1',
  openBot: openBotRoot,
  off,
  on,
  wallDeltaMs: off.wallMs - on.wallMs,
  digestMatch: off.factDigest === on.factDigest && off.nonemptyDigest && on.nonemptyDigest,
};
writeFileSync('/tmp/workspai-source-pipeline-smoke.json', `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
