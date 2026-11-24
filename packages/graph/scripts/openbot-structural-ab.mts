import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNodeRepoGraph, createGraphProductBuildSession } from '../src/adapters/node/index.ts';
import { disposeResidentSessions } from '../src/application/native-partition-session.ts';
import { resolveComposeBinary } from '../src/application/owned-composition.ts';

const openBotRoot =
  process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ??
  '/home/opendesxi/Documents/InWork/Reference/OpenBot';
if (!resolveComposeBinary() || !existsSync(openBotRoot)) {
  console.error('skip');
  process.exit(0);
}

async function runOnce(label: string, rustStructural: boolean | undefined) {
  const journalRoot = mkdtempSync(join(tmpdir(), `prep-${label}-j-`));
  const snapshotRoot = mkdtempSync(join(tmpdir(), `prep-${label}-s-`));
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
  if (rustStructural === true) process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
  else if (rustStructural === false) delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
  else delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;

  const session = createGraphProductBuildSession();
  const cold = await buildNodeRepoGraph({
    root: openBotRoot,
    session,
    ...(rustStructural !== undefined ? { rustStructuralSource: rustStructural } : {}),
  });
  const diag = cold.metrics.compositionTimings?.ownedComposeDiagnostic;
  const batch = cold.sourceDeclarationsStructuralBatch;
  const out = {
    label,
    rustStructural,
    status: cold.status,
    wallMs: cold.metrics.durationMs,
    compositionMs: cold.metrics.compositionMs,
    pull: diag?.node?.providerExtractionPullMs,
    dominantPull: diag?.dominantProviderPull,
    slowPullSamples: diag?.slowPullSamples?.slice(0, 3),
    structuralBatch: batch && {
      restoredCount: batch.restoredCount,
      nativeEligibleCount: batch.nativeEligibleCount,
      typescriptFallbackCount: batch.typescriptFallbackCount,
      nativeUniqueInputCount: batch.nativeUniqueInputCount,
      nativeConsumerCount: batch.nativeConsumerCount,
    },
    shared: diag?.sharedSourceAnalysis,
  };
  await session.dispose();
  await disposeResidentSessions();
  rmSync(journalRoot, { recursive: true, force: true });
  rmSync(snapshotRoot, { recursive: true, force: true });
  return out;
}

const off = await runOnce('off', false);
const on = await runOnce('on', true);
const report = { off, on, deltaPullMs: (off.pull ?? 0) - (on.pull ?? 0) };
writeFileSync('/tmp/workspai-structural-ab.json', `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
