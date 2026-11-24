import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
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

const journalRoot = mkdtempSync(join(tmpdir(), 'prep-prof-j-'));
const snapshotRoot = mkdtempSync(join(tmpdir(), 'prep-prof-s-'));
const profilePath = join(tmpdir(), 'workspai-prepare-profile-openbot.json');
process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE = '1';
process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE_ARTIFACT = profilePath;

const session = createGraphProductBuildSession();
const cold = await buildNodeRepoGraph({
  root: openBotRoot,
  session,
  rustStructuralSource: true,
});
const diag = cold.metrics.compositionTimings?.ownedComposeDiagnostic;
let profile = null;
try {
  profile = JSON.parse(readFileSync(profilePath, 'utf8'));
} catch {
  profile = null;
}
const buckets = profile?.buckets
  ? Object.entries(profile.buckets)
      .map(([k, v]: [string, any]) => [k, v.wallMs ?? v] as const)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 15)
  : null;

const report = {
  pull: diag?.node?.providerExtractionPullMs,
  dominantPull: diag?.dominantProviderPull,
  preparePullMs: profile?.preparePullMs,
  topBuckets: buckets,
  namedAttributionPct: profile?.namedAttributionPct,
  structuralBatch: cold.sourceDeclarationsStructuralBatch,
};
writeFileSync('/tmp/workspai-prepare-profile-summary.json', `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));

await session.dispose();
await disposeResidentSessions();
rmSync(journalRoot, { recursive: true, force: true });
rmSync(snapshotRoot, { recursive: true, force: true });
