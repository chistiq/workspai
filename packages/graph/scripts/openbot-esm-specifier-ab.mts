/**
 * Whole-structural on/off OpenBot comparison with measurement integrity guards.
 *
 * - Each run is a fresh Node process (no shared heap / module cache).
 * - Balanced order: off, on, on, off.
 * - Samples peak RSS during the build (not only after).
 * - Requires every run complete with the same nonempty native digest.
 *
 * This is still a whole-structural toggle, not an ESM-only treatment.
 * Not a G8 qualification claim.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { buildNodeRepoGraph, createGraphProductBuildSession } from '../src/adapters/node/index.ts';
import { disposeResidentSessions } from '../src/application/native-partition-session.ts';
import { resolveComposeBinary } from '../src/application/owned-composition.ts';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const requireFromPackage = createRequire(join(packageRoot, 'package.json'));
const openBotRoot = process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '';
if (!openBotRoot || !existsSync(openBotRoot)) {
  throw new Error('Set WORKSPAI_GRAPH_OPENBOT_ROOT to an existing reference checkout.');
}
const OUT =
  process.env.WORKSPAI_GRAPH_ESM_AB_OUT ?? join(tmpdir(), 'workspai-openbot-esm-specifier-ab.json');

type RunRow = {
  readonly label: string;
  readonly rustStructural: boolean;
  readonly status: string;
  readonly factDigest: string | null;
  readonly wallMs: number;
  readonly compositionMs: number;
  readonly pullMs: number | null;
  readonly esmMaskMs: number | null;
  readonly esmScanMs: number | null;
  readonly esmPullMs: number | null;
  readonly rssAfterMb: number;
  readonly peakRssMb: number;
  readonly nativeEligibleCount: number | null;
  readonly typescriptFallbackCount: number | null;
};

function rssMb(): number {
  return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
}

function measurementIdentity(): Record<string, unknown> {
  const binary = resolveComposeBinary();
  const binaryPath = binary?.path;
  let binarySha = '';
  let embeddedSourceTreeDigest = '';
  let nativeSourceTreeDigest = '';
  if (binaryPath && existsSync(binaryPath)) {
    binarySha = createHash('sha256').update(readFileSync(binaryPath)).digest('hex');
    const sidecar = `${binaryPath}.sha256`;
    if (existsSync(sidecar)) {
      binarySha = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0] ?? binarySha;
    }
    try {
      const artifact = requireFromPackage('./scripts/native-binary-artifact.mjs') as {
        readBuildIdentity: (path: string) => string;
        parseComposeBuildIdentity: (line: string) => { sourceTreeDigest?: string };
        nativeSourceTreeDigest: () => string;
      };
      embeddedSourceTreeDigest =
        artifact.parseComposeBuildIdentity(artifact.readBuildIdentity(binaryPath))
          .sourceTreeDigest ?? '';
      nativeSourceTreeDigest = artifact.nativeSourceTreeDigest();
    } catch {
      // leave empty; parent marks aligned false
    }
  }
  let wasmSha = '';
  const wasmPath = join(packageRoot, 'dist/native/graph-engine.wasm');
  if (existsSync(wasmPath)) {
    wasmSha = createHash('sha256').update(readFileSync(wasmPath)).digest('hex');
  }
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  return {
    measuredAt: new Date().toISOString(),
    openBotRoot,
    binarySha256: binarySha || null,
    embeddedSourceTreeDigest: embeddedSourceTreeDigest || null,
    nativeSourceTreeDigest: nativeSourceTreeDigest || null,
    sourceBinaryAligned:
      Boolean(embeddedSourceTreeDigest) &&
      Boolean(nativeSourceTreeDigest) &&
      embeddedSourceTreeDigest === nativeSourceTreeDigest,
    wasmSha256: wasmSha || null,
    loadavg: { load1, load5, load15 },
    treatment: 'whole-structural-rustStructuralSource',
  };
}

async function runOnceInProcess(label: string, rustStructural: boolean): Promise<RunRow> {
  const journalRoot = mkdtempSync(join(tmpdir(), `esm-ab-${label}-j-`));
  const snapshotRoot = mkdtempSync(join(tmpdir(), `esm-ab-${label}-s-`));
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
  process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = rustStructural ? '1' : '0';
  delete process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
  delete process.env.WORKSPAI_GRAPH_COMPOSE_FAULT;
  delete process.env.WORKSPAI_GRAPH_CHILD_FAULT;

  await disposeResidentSessions();
  let peakRssMb = rssMb();
  const sampler = setInterval(() => {
    peakRssMb = Math.max(peakRssMb, rssMb());
  }, 25);
  sampler.unref?.();

  const session = createGraphProductBuildSession();
  try {
    const started = performance.now();
    const cold = await buildNodeRepoGraph({
      root: openBotRoot,
      session,
      rustStructuralSource: rustStructural,
    });
    const wallMs = Math.round(performance.now() - started);
    peakRssMb = Math.max(peakRssMb, rssMb());
    const diag = cold.metrics.compositionTimings?.ownedComposeDiagnostic;
    const phases = (diag?.providerPullPhaseMs ?? undefined) as Record<string, number> | undefined;
    const esmPull = diag?.providerPullByProvider?.find(
      (row: { providerId: string }) =>
        row.providerId === 'workspai.graph.provider.ecmascript-imports'
    );
    const batch = cold.metrics.sourceDeclarationsStructuralBatch;
    const factDigest =
      cold.nativeSnapshot?.factDigest?.value ??
      cold.graph?.generation?.factSetDigest?.value ??
      null;
    return {
      label,
      rustStructural,
      status: cold.status,
      factDigest,
      wallMs,
      compositionMs: cold.metrics.compositionMs,
      pullMs: Number(diag?.node?.providerExtractionPullMs ?? NaN) || null,
      esmMaskMs: phases?.['esm-mask'] ?? null,
      esmScanMs: phases?.['esm-scan'] ?? null,
      esmPullMs: esmPull?.pullWallMs ?? null,
      rssAfterMb: rssMb(),
      peakRssMb,
      nativeEligibleCount: batch?.nativeEligibleCount ?? null,
      typescriptFallbackCount: batch?.typescriptFallbackCount ?? null,
    };
  } finally {
    clearInterval(sampler);
    await session.dispose?.();
    await disposeResidentSessions();
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  }
}

function spawnFreshRun(label: string, rustStructural: boolean): RunRow {
  const script = fileURLToPath(import.meta.url);
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', script, '--worker-run', label, rustStructural ? '1' : '0'],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        WORKSPAI_GRAPH_OPENBOT_ROOT: openBotRoot,
        WORKSPAI_GRAPH_ESM_AB_WORKER: '1',
      },
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  if (result.status !== 0) {
    throw new Error(
      `worker ${label} failed (status=${String(result.status)}):\n${result.stderr || result.stdout}`
    );
  }
  const line = (result.stdout || '')
    .split('\n')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith('{'))
    .at(-1);
  if (!line) throw new Error(`worker ${label} produced no JSON row`);
  return JSON.parse(line) as RunRow;
}

const workerArgs = process.argv.slice(2);
if (workerArgs[0] === '--worker-run') {
  const label = workerArgs[1] ?? 'worker';
  const on = workerArgs[2] === '1';
  const row = await runOnceInProcess(label, on);
  process.stdout.write(`${JSON.stringify(row)}\n`);
  process.exit(0);
}

// Parent: balanced fresh-process order
const order: Array<{ label: string; on: boolean }> = [
  { label: 'off-1', on: false },
  { label: 'on-1', on: true },
  { label: 'on-2', on: true },
  { label: 'off-2', on: false },
];

const identity = measurementIdentity();
const runs: RunRow[] = [];
for (const step of order) {
  runs.push(spawnFreshRun(step.label, step.on));
}

const complete = runs.every((run) => run.status === 'complete');
const nonemptyDigests = runs
  .map((run) => run.factDigest)
  .filter((value): value is string => Boolean(value));
const digestMatch =
  complete && nonemptyDigests.length === runs.length && new Set(nonemptyDigests).size === 1;

const report = {
  schema: 'workspai.graph.openbot-esm-specifier-ab.v2',
  g8: 'BLOCKED',
  note: [
    'Fresh Node process per run; balanced off/on/on/off order; peak RSS sampled during build.',
    'Treatment is whole rustStructuralSource toggle — not ESM-only causal isolation.',
    'Not a G8 qualification or speedup/RSS claim.',
  ].join(' '),
  identity,
  digestMatch,
  digests: [...new Set(nonemptyDigests)],
  runs,
};

writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
if (!digestMatch || identity.sourceBinaryAligned !== true) process.exitCode = 2;
