import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
} from '../../src/adapters/node/index.js';
import {
  disposeResidentSessions,
  residentBuildObservations,
} from '../../src/application/native-partition-session.js';
import { resolveComposeBinary } from '../../src/application/owned-composition.js';
import type { NativeComposeDiagnosticRecord } from '../../src/application/native-compose-diagnostic.js';

const openBotRoot =
  process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '/home/opendesxi/Documents/InWork/Reference/OpenBot';
const OUT =
  process.env.WORKSPAI_GRAPH_OPENBOT_DIAG_OUT ??
  join(tmpdir(), 'workspai-openbot-cold-warm-diag.json');
const packageRoot = join(fileURLToPath(new URL('../..', import.meta.url)));
const repositoryRoot = join(packageRoot, '../..');
const requireFromPackage = createRequire(join(packageRoot, 'package.json'));

const TARGET_BUCKETS = [
  'metadataBookkeepingMs',
  'compactEncodeMs',
  'fingerprintMs',
  'trustedObservationMs',
  'providerExtractionPullMs',
] as const;

function runGit(args: string[], cwd: string): { status: number; stdout: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: result.status ?? 1, stdout: (result.stdout ?? '').trim() };
}

function measurementIdentity(): Record<string, unknown> {
  const binary = resolveComposeBinary();
  const binaryPath = binary?.path;
  let binarySha = '';
  let embeddedSourceTreeDigest = '';
  let nativeSourceTreeDigest = '';
  let identityLookupError: string | null = null;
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
    } catch (error) {
      identityLookupError = error instanceof Error ? error.message : String(error);
    }
  }
  const head = runGit(['rev-parse', 'HEAD'], repositoryRoot);
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  const composeBinOverride = process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
  const executionMode = composeBinOverride ? 'one-shot-override' : 'resident';
  return {
    measuredAt: new Date().toISOString(),
    sourceCommit: head.status === 0 ? head.stdout : '',
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    pid: process.pid,
    loadavg: { load1, load5, load15 },
    openBotRootBasename: openBotRoot.slice(openBotRoot.lastIndexOf('/') + 1),
    binaryPath: binaryPath ? binaryPath.slice(binaryPath.lastIndexOf('/') + 1) : null,
    binarySha256: binarySha || null,
    embeddedSourceTreeDigest: embeddedSourceTreeDigest || null,
    nativeSourceTreeDigest: nativeSourceTreeDigest || null,
    identityLookupError,
    sourceBinaryAligned:
      Boolean(embeddedSourceTreeDigest) &&
      Boolean(nativeSourceTreeDigest) &&
      embeddedSourceTreeDigest === nativeSourceTreeDigest,
    warmKeyVersion: 'workspai.graph.compact-warm-key.v1',
    rustStructuralSource: process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE === '1',
    executionMode,
    composeBinOverride: composeBinOverride ?? null,
    composeFault: process.env.WORKSPAI_GRAPH_COMPOSE_FAULT ?? null,
    childFault: process.env.WORKSPAI_GRAPH_CHILD_FAULT ?? null,
  };
}

function pickBuckets(
  diag: NativeComposeDiagnosticRecord | undefined
): Record<string, number> | null {
  if (!diag?.node) return null;
  const node = diag.node;
  const out: Record<string, number> = {};
  for (const key of TARGET_BUCKETS) {
    const value = Number((node as Record<string, unknown>)[key] ?? 0);
    out[key] = Number.isFinite(value) ? value : 0;
  }
  out.providerStreamPullMs = Number(node.providerStreamPullMs ?? out.providerExtractionPullMs ?? 0);
  return out;
}

function dominantBucket(buckets: Record<string, number> | null): {
  key: string;
  ms: number;
  share: number;
} | null {
  if (!buckets) return null;
  const entries = TARGET_BUCKETS.map((key) => [key, buckets[key] ?? 0] as const).sort(
    (left, right) => right[1] - left[1]
  );
  const total = entries.reduce((sum, [, ms]) => sum + ms, 0);
  const [key, ms] = entries[0] ?? ['none', 0];
  return {
    key,
    ms,
    share: total > 0 ? ms / total : 0,
  };
}

function encodedPartitionsEvidence(
  timings:
    | { readonly ownedEncodedPartitions?: number; readonly ownedIncrementalStatsKnown?: boolean }
    | undefined
): number | null {
  if (!timings || timings.ownedIncrementalStatsKnown !== true) return null;
  return timings.ownedEncodedPartitions ?? null;
}

describe.skipIf(!resolveComposeBinary() || !existsSync(openBotRoot))(
  'OpenBot cold/warm compose diagnostic buckets',
  () => {
    let journalRoot = '';
    let snapshotRoot = '';
    let previousJournal: string | undefined;
    let previousSnapshot: string | undefined;
    let previousKernel: string | undefined;
    let previousCompact: string | undefined;
    let previousDiag: string | undefined;
    let previousStructural: string | undefined;
    let previousComposeBin: string | undefined;
    let previousComposeFault: string | undefined;
    let previousChildFault: string | undefined;

    beforeEach(() => {
      previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
      previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
      previousKernel = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      previousCompact = process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
      previousDiag = process.env.WORKSPAI_GRAPH_COMPOSE_DIAG;
      previousStructural = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      previousComposeBin = process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
      previousComposeFault = process.env.WORKSPAI_GRAPH_COMPOSE_FAULT;
      previousChildFault = process.env.WORKSPAI_GRAPH_CHILD_FAULT;
      journalRoot = mkdtempSync(join(tmpdir(), 'workspai-openbot-diag-journal-'));
      snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-openbot-diag-snapshot-'));
      process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
      process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
      process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
      process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
      process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
      // Product default is on for compose-kernel; pin =1 for measurement identity.
      process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
      // Resident path is required for compose diagnostics and known incremental stats.
      // COMPOSE_BIN forces one-shot owned composition (encodedPartitions=0, no diag).
      if (process.env.WORKSPAI_GRAPH_OPENBOT_ALLOW_COMPOSE_BIN !== '1') {
        delete process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
      }
      delete process.env.WORKSPAI_GRAPH_COMPOSE_FAULT;
      delete process.env.WORKSPAI_GRAPH_CHILD_FAULT;
    });

    afterEach(async () => {
      await disposeResidentSessions();
      if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
      if (snapshotRoot) rmSync(snapshotRoot, { recursive: true, force: true });
      if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
      else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
      if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
      else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
      if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
      if (previousCompact === undefined) delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
      else process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = previousCompact;
      if (previousDiag === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_DIAG;
      else process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = previousDiag;
      if (previousStructural === undefined)
        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      else process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = previousStructural;
      if (previousComposeBin === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
      else process.env.WORKSPAI_GRAPH_COMPOSE_BIN = previousComposeBin;
      if (previousComposeFault === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_FAULT;
      else process.env.WORKSPAI_GRAPH_COMPOSE_FAULT = previousComposeFault;
      if (previousChildFault === undefined) delete process.env.WORKSPAI_GRAPH_CHILD_FAULT;
      else process.env.WORKSPAI_GRAPH_CHILD_FAULT = previousChildFault;
    });

    it('records cold vs warm target buckets on the product path', async () => {
      const identity = measurementIdentity();
      const loadBefore = loadavg();
      const session = createGraphProductBuildSession();

      const coldStarted = Date.now();
      const cold = await buildNodeRepoGraph({ root: openBotRoot, session });
      const coldWallMs = Date.now() - coldStarted;
      expect(cold.status === 'complete' || cold.status === 'partial').toBe(true);
      const coldTimings = cold.metrics.compositionTimings;
      const coldDiag = coldTimings?.ownedComposeDiagnostic;
      const coldBuckets = pickBuckets(coldDiag);
      const coldResident = residentBuildObservations().at(-1);

      const warmStarted = Date.now();
      const warm = await buildNodeRepoGraph({ root: openBotRoot, session });
      const warmWallMs = Date.now() - warmStarted;
      expect(
        warm.status === 'complete' || warm.status === 'partial',
        JSON.stringify(warm.diagnostics)
      ).toBe(true);
      const coldFactDigest =
        cold.nativeSnapshot?.factDigest.value ?? cold.graph?.generation.factSetDigest.value;
      const warmFactDigest =
        warm.nativeSnapshot?.factDigest.value ?? warm.graph?.generation.factSetDigest.value;
      expect(typeof coldFactDigest).toBe('string');
      expect(coldFactDigest!.length).toBeGreaterThan(0);
      expect(warmFactDigest).toBe(coldFactDigest);
      const warmTimings = warm.metrics.compositionTimings;
      const warmDiag = warmTimings?.ownedComposeDiagnostic;
      const warmBuckets = pickBuckets(warmDiag);
      const warmResident = residentBuildObservations().at(-1);

      const loadAfter = loadavg();
      const coldDominant = dominantBucket(coldBuckets);
      const warmDominant = dominantBucket(warmBuckets);

      const report = {
        schema: 'workspai.graph.openbot-cold-warm-diag.v1',
        admitted: false,
        g8: 'BLOCKED',
        identity,
        process: {
          loadBefore: { load1: loadBefore[0], load5: loadBefore[1], load15: loadBefore[2] },
          loadAfter: { load1: loadAfter[0], load5: loadAfter[1], load15: loadAfter[2] },
        },
        note: [
          'metadataBookkeepingMs includes warm-key computation among other bookkeeping;',
          'it is not a pure warm-key bucket.',
          'encodedPartitions is null when ownedIncrementalStatsKnown is false',
          '(one-shot COMPOSE_BIN path); never treat unknown zeros as reuse proof.',
          'Warm target-bucket zeros after extraction reuse mean those instrumented paths were not entered;',
          'residual warm wall/compositionMs can remain outside this five-bucket set.',
          'providerPullPhaseMs is exclusive post-prepare attribution inside provider pull walls;',
          'yield-batch is only drain/yield; batch-admit-* are exclusive host post-yield slices',
          '(validate / snapshot-detach|isolate-clone|isolate-freeze|adopt / rebind);',
          'legacy batch-admit remains if unbound;',
          'esm-read/esm-mask/esm-scan/esm-resolve/esm-project are exclusive ecmascript-imports compute slices;',
          'providerPullByProvider ranks providers by pullWallMs (includes batch-admit host work).',
        ].join(' '),
        cold: {
          wallMs: coldWallMs,
          compositionMs: cold.metrics.compositionMs,
          inventoryMs: cold.metrics.inventoryMs,
          status: cold.status,
          factDigest: coldFactDigest ?? null,
          nativeFactDigest: cold.nativeSnapshot?.factDigest.value ?? null,
          incrementalStatsKnown: coldTimings?.ownedIncrementalStatsKnown === true,
          encodedPartitions: encodedPartitionsEvidence(coldTimings),
          encodedPartitionIds: coldResident?.encodedPartitionIds ?? null,
          boundaryBytes: coldResident?.boundaryBytes ?? null,
          buckets: coldBuckets,
          dominantAmongTargets: coldDominant,
          composeDiagnosticPresent: Boolean(coldDiag),
          providerPullPhaseMs: coldDiag?.providerPullPhaseMs ?? null,
          dominantProviderPull: coldDiag?.dominantProviderPull ?? null,
          providerPullByProvider: coldDiag?.providerPullByProvider?.slice(0, 12) ?? null,
          slowPullSamples: coldDiag?.slowPullSamples?.slice(0, 8) ?? null,
          nativeSourcePipeline: cold.metrics.nativeSourcePipeline,
          structuralBatch: cold.metrics.sourceDeclarationsStructuralBatch
            ? {
                nativeCallSiteConsumers:
                  cold.metrics.sourceDeclarationsStructuralBatch.nativeCallSiteConsumers,
                nativeCallBindConsumers:
                  cold.metrics.sourceDeclarationsStructuralBatch.nativeCallBindConsumers,
                typescriptCallBindCount:
                  cold.metrics.sourceDeclarationsStructuralBatch.typescriptCallBindCount,
                typescriptCallScanCount:
                  cold.metrics.sourceDeclarationsStructuralBatch.typescriptCallScanCount,
                typescriptImportScanCount:
                  cold.metrics.sourceDeclarationsStructuralBatch.typescriptImportScanCount,
                typescriptExportScanCount:
                  cold.metrics.sourceDeclarationsStructuralBatch.typescriptExportScanCount,
                typescriptFallbackCount:
                  cold.metrics.sourceDeclarationsStructuralBatch.typescriptFallbackCount,
                nativeEligibleCount:
                  cold.metrics.sourceDeclarationsStructuralBatch.nativeEligibleCount,
              }
            : null,
        },
        warm: {
          wallMs: warmWallMs,
          compositionMs: warm.metrics.compositionMs,
          inventoryMs: warm.metrics.inventoryMs,
          compositionScope: warmTimings?.ownedComposeDiagnostic?.compositionScope ?? null,
          orchestration: warmTimings?.ownedComposeDiagnostic?.orchestration ?? null,
          status: warm.status,
          factDigest: warmFactDigest ?? null,
          nativeFactDigest: warm.nativeSnapshot?.factDigest.value ?? null,
          incrementalStatsKnown: warmTimings?.ownedIncrementalStatsKnown === true,
          encodedPartitions: encodedPartitionsEvidence(warmTimings),
          encodedPartitionIds: warmResident?.encodedPartitionIds ?? null,
          boundaryBytes: warmResident?.boundaryBytes ?? null,
          buckets: warmBuckets,
          dominantAmongTargets: warmDominant,
          composeDiagnosticPresent: Boolean(warmDiag),
          providerPullPhaseMs: warmDiag?.providerPullPhaseMs ?? null,
          dominantProviderPull: warmDiag?.dominantProviderPull ?? null,
          slowPullSamples: warmDiag?.slowPullSamples?.slice(0, 8) ?? null,
          structuralBatch: warm.metrics.sourceDeclarationsStructuralBatch
            ? {
                nativeCallSiteConsumers:
                  warm.metrics.sourceDeclarationsStructuralBatch.nativeCallSiteConsumers,
                nativeCallBindConsumers:
                  warm.metrics.sourceDeclarationsStructuralBatch.nativeCallBindConsumers,
                typescriptCallBindCount:
                  warm.metrics.sourceDeclarationsStructuralBatch.typescriptCallBindCount,
                typescriptCallScanCount:
                  warm.metrics.sourceDeclarationsStructuralBatch.typescriptCallScanCount,
                typescriptFallbackCount:
                  warm.metrics.sourceDeclarationsStructuralBatch.typescriptFallbackCount,
              }
            : null,
        },
        deltaMs: coldBuckets
          ? Object.fromEntries(
              TARGET_BUCKETS.map((key) => [
                key,
                Number(((coldBuckets[key] ?? 0) - (warmBuckets?.[key] ?? 0)).toFixed(3)),
              ])
            )
          : null,
        nextTargetRecommendation: coldDominant?.key ?? null,
      };

      writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
      console.log(`OPENBOT_COLD_WARM_DIAG ${OUT}`);
      console.log(
        JSON.stringify(
          {
            executionMode: identity.executionMode,
            coldDominant: report.cold.dominantAmongTargets,
            warmDominant: report.warm.dominantAmongTargets,
            coldBuckets: report.cold.buckets,
            warmBuckets: report.warm.buckets,
            coldProviderPullPhaseMs: report.cold.providerPullPhaseMs,
            coldDominantProviderPull: report.cold.dominantProviderPull,
            coldStructuralBatch: report.cold.structuralBatch,
            encodedCold: report.cold.encodedPartitions,
            encodedWarm: report.warm.encodedPartitions,
            incrementalStatsKnownCold: report.cold.incrementalStatsKnown,
            incrementalStatsKnownWarm: report.warm.incrementalStatsKnown,
          },
          null,
          2
        )
      );

      expect(identity.executionMode).toBe('resident');
      expect(identity.identityLookupError).toBeNull();
      expect(identity.sourceBinaryAligned).toBe(true);
      expect(report.cold.composeDiagnosticPresent).toBe(true);
      expect(report.warm.composeDiagnosticPresent).toBe(true);
      expect(report.cold.incrementalStatsKnown).toBe(true);
      expect(report.warm.incrementalStatsKnown).toBe(true);
      expect(report.cold.encodedPartitions).toBeGreaterThan(0);
      expect(report.warm.encodedPartitions).toBe(0);
      expect(report.cold.buckets).not.toBeNull();
      expect(report.cold.providerPullPhaseMs).toBeTruthy();
      expect(report.cold.providerPullPhaseMs!['native-source-index']).toBeGreaterThan(0);
      expect(report.cold.providerPullPhaseMs!['native-source-project']).toBeGreaterThan(0);
      expect(report.cold.providerPullPhaseMs!['yield-batch']).toBeGreaterThan(0);
      expect(
        (report.cold.providerPullPhaseMs!['batch-admit-validate'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit-snapshot'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit-snapshot-detach'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit-snapshot-isolate'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit-snapshot-isolate-clone'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit-snapshot-isolate-freeze'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit-snapshot-adopt'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit-rebind'] ?? 0) +
          (report.cold.providerPullPhaseMs!['batch-admit'] ?? 0)
      ).toBeGreaterThan(0);
      expect(
        (report.cold.providerPullPhaseMs!['esm-read'] ?? 0) +
          (report.cold.providerPullPhaseMs!['esm-mask'] ?? 0) +
          (report.cold.providerPullPhaseMs!['esm-scan'] ?? 0) +
          (report.cold.providerPullPhaseMs!['esm-mask-scan'] ?? 0) +
          (report.cold.providerPullPhaseMs!['esm-resolve'] ?? 0) +
          (report.cold.providerPullPhaseMs!['esm-project'] ?? 0)
      ).toBeGreaterThan(0);
      assertNativeSourcePipelineExecution(report.cold.nativeSourcePipeline);
      await session.dispose();
    }, 1_800_000);
  }
);
