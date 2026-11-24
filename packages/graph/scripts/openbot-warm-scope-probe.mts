import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNodeRepoGraph, createGraphProductBuildSession } from '../src/adapters/node/index.ts';
import { disposeResidentSessions } from '../src/application/native-partition-session.ts';
import {
  attachProductCompositionScope,
  sumCompositionCoreAttributedMs,
  sumKnownOrchestrationMs,
} from '../src/application/native-compose-diagnostic.ts';
import { resolveComposeBinary } from '../src/application/owned-composition.ts';

const openBotRoot =
  process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ??
  '/home/opendesxi/Documents/InWork/Reference/OpenBot';
if (!resolveComposeBinary() || !existsSync(openBotRoot)) {
  console.error('skip');
  process.exit(0);
}
const journalRoot = mkdtempSync(join(tmpdir(), 'openbot-scope-j-'));
const snapshotRoot = mkdtempSync(join(tmpdir(), 'openbot-scope-s-'));
process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';

function scope(result: Awaited<ReturnType<typeof buildNodeRepoGraph>>) {
  const compMs = result.metrics.compositionMs;
  const diagRaw = result.metrics.compositionTimings?.ownedComposeDiagnostic;
  const diag = diagRaw ? attachProductCompositionScope(diagRaw, compMs) : undefined;
  return {
    inventoryMs: result.metrics.inventoryMs,
    providerMs: result.metrics.providerMs,
    compositionMs: compMs,
    durationMs: result.metrics.durationMs,
    diag: diag && {
      timedRegionMs: diag.timedRegionMs,
      orchestration: diag.orchestration,
      rustWall: diag.rust.rustBuildWallMs,
      pull: diag.node.providerExtractionPullMs,
      handle: diag.node.providerStreamHandleMs,
      compositionScope: diag.compositionScope,
      dominantProviderPull: diag.dominantProviderPull,
      providerPullByProvider: diag.providerPullByProvider,
      slowPullSamples: diag.slowPullSamples,
      sharedSourceAnalysis: diag.sharedSourceAnalysis,
    },
  };
}

const session = createGraphProductBuildSession();
const cold = await buildNodeRepoGraph({ root: openBotRoot, session });
const warm = await buildNodeRepoGraph({ root: openBotRoot, session });

console.log(JSON.stringify({ cold: scope(cold), warm: scope(warm) }, null, 2));

await session.dispose();
await disposeResidentSessions();
rmSync(journalRoot, { recursive: true, force: true });
rmSync(snapshotRoot, { recursive: true, force: true });
