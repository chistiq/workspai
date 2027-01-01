import { createRepositoryFilesOracleProvider } from '../test/support/repository-files-oracle.js';
import { createSourceDeclarationsOracleProvider } from '../test/support/source-declarations-oracle.js';
import { createLanguageImportsOracleProvider } from '../test/support/language-imports-oracle.js';
import { createCodeownersOracleProvider } from '../test/support/codeowners-oracle.js';
import { createComposeTopologyOracle } from '../test/support/compose-topology-oracle.js';
import { createGitHeadOracleProvider } from '../test/support/git-head-oracle.js';
import { assertNativeRepositoryRoutesExecution } from '../src/application/native-repository-routes-telemetry.js';
import { assertNativeIdentityBatchExecution } from '../src/application/native-identity-telemetry.ts';
import { assertNativeCallGraphExecution } from '../src/application/native-call-graph-telemetry.ts';
/**
 * Safe-path OpenBot measurement v7: external process-tree RSS, full product /
 * reference identity (tracked+untracked), per-worker identity enforcement.
 *
 * - Worker is a child process; parent samples /proc only while the worker is live.
 * - Post-exit /proc reads are outside the measurement window (not counted as partial).
 * - digestMatch requires nonempty nativeFactDigest (no graph fallback).
 * - Each worker recomputes full identity; campaign rejects any row mismatch.
 * - Git identity is fail-closed: ENOBUFS/SIGTERM/null status never become digests.
 * - binarySha256 is the actual executable hash; sidecar is compared, not trusted.
 *
 * G8 BLOCKED — not a speedup / RSS superiority claim.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
  loadNodeBundledGraphNativePort,
} from '../src/adapters/node/index.ts';
import {
  createStandardRepositoryProviders,
  LANGUAGE_IMPORTS_PROVIDER_ID,
} from '../src/providers/index.js';
import { assertNativeSourceEdgesCommitted } from '../src/application/native-source-edge-telemetry.ts';
import { assertNativeSourcePipelineExecution } from '../src/application/native-source-pipeline-telemetry.ts';
import { disposeResidentSessions } from '../src/application/native-partition-session.ts';
import {
  assertSourceFileNativePathRequired,
  runWithSourceFileNativeProjectionSession,
  sourceFileNativeProjectionTelemetry,
  type SourceFileNativeProjectionTelemetry,
} from '../src/application/source-file-native-projection.ts';
import { resolveComposeBinary } from '../src/application/owned-composition.ts';
import { PROCESS_TREE_RSS_SAMPLER, sampleProcessTreeRssAudited } from './process-tree-rss.mjs';
import { attachMeasurementEnd, waitForMeasurementEndAck } from './rss-measurement-window.mjs';
import { requireGitStdout } from './safe-path-git.mjs';
import { assessNativeBuildParity } from './safe-path-build-parity.js';
import {
  safePathShouldAssertRepositoryRoutes,
  safePathShouldAssertSourceEdges,
} from './safe-path-execution-gates.js';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const repositoryRoot = join(packageRoot, '../..');
const requireFromPackage = createRequire(join(packageRoot, 'package.json'));
const openBotRoot = process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '';
if (!openBotRoot || !existsSync(openBotRoot)) {
  throw new Error('Set WORKSPAI_GRAPH_OPENBOT_ROOT to an existing reference checkout.');
}
const OUT =
  process.env.WORKSPAI_GRAPH_SAFE_PATH_OUT ?? join(tmpdir(), 'workspai-openbot-safe-path-measure.json');
const MODE = (process.env.WORKSPAI_GRAPH_SAFE_PATH_MODE ?? 'baseline').trim();
if (MODE === 'structural' || MODE === 'call-graph') {
  throw new Error(
    `${MODE} is now inside mandatory SP1; this mode has no independent production arm. Use source-pipeline for an explicitly frozen-oracle comparison.`
  );
}
if (MODE === 'repository-routes') {
  throw new Error(
    'repository-routes is now Rust-only; the removed TS arm cannot be used for a causal A/B. Use baseline for the current native path.'
  );
}
const BASELINE_RUNS = Math.max(
  1,
  Number(process.env.WORKSPAI_GRAPH_SAFE_PATH_BASELINE_RUNS ?? '1')
);
const REQUIRE_TREE_RSS = process.env.WORKSPAI_GRAPH_SAFE_PATH_REQUIRE_TREE_RSS !== '0';

const ADMISSION_PHASES = [
  'language-import-scan',
  'language-import-sort',
  'language-import-project',
  'fact-project',
  'native-source-edge-encode',
  'native-source-pack',
  'native-source-allocate',
  'native-source-wasm',
  'native-source-analyze',
  'native-source-bind',
  'native-source-index',
  'native-source-project',
  'native-source-copy',
  'native-source-decode',
  'esm-project',
  'source-file-project',
  'batch-admit',
  'batch-admit-validate',
  'batch-admit-compact-pack',
  'batch-admit-compact-execute',
  'batch-admit-compact-decode',
  'batch-admit-compact-detach',
  'batch-admit-snapshot',
  'batch-admit-snapshot-detach',
  'batch-admit-snapshot-isolate',
  'batch-admit-snapshot-isolate-clone',
  'batch-admit-snapshot-isolate-freeze',
  'batch-admit-snapshot-adopt',
  'batch-admit-rebind',
] as const;

const IDENTITY_ADJACENT_PHASES = [
  'call-bind',
  'symbol-index',
  'reexport-index',
  'source-file-identity',
] as const;

/** SD presence gate: pipeline skips TS fact-project by design; encode is the retained envelope. */
const SD_PRESENT_PHASE = 'native-source-edge-encode';

type PhaseMs = Record<string, number>;

type RunRow = {
  readonly label: string;
  readonly nativeSourceEdgeProjection?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeSourceEdgeProjection'];
  readonly treatment: string;
  readonly rustStructural: boolean;
  readonly sourceEdgesNative: boolean;
  readonly sourcePipelineNative?: boolean;
  readonly sourceFileNative?: boolean;
  readonly nativeSourcePipeline?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeSourcePipeline'];
  readonly nativeSourceFileProjection?: SourceFileNativeProjectionTelemetry;
  readonly callGraphNative: boolean;
  readonly nativeRepositoryRoutes?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeRepositoryRoutes'];
  readonly nativeIdentity?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeIdentity'];
  readonly nativeCallGraph?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeCallGraph'];
  readonly status: string;
  readonly quality: unknown;
  readonly qualityDigest: string;
  readonly inventory: unknown;
  readonly nativeFactDigest: string | null;
  readonly wallMs: number;
  readonly compositionMs: number;
  readonly pullMs: number | null;
  readonly projectionAdmissionMs: number;
  readonly identityAdjacentMs: number;
  readonly identityProjectionAdmissionMs: number;
  readonly phaseMs: PhaseMs;
  readonly diagnosticsPresent: boolean;
  readonly nodeRssAfterMb: number | null;
  readonly treePeakRssMb: number | null;
  readonly treeRssKnown: boolean;
  readonly treeRssComparable: boolean;
  readonly treeRssSampler: string;
  readonly treeRssMeasurementWindow: string;
  readonly treeRssWorkerLauncher: string;
  readonly treeRssHandshakeCompleted: boolean;
  readonly treeRssSamples: number;
  readonly treeRssCompleteSamples: number;
  readonly treeRssPartialSamples: number;
  readonly treeRssInitialPartialSamples: number;
  readonly treeRssRetrySamples: number;
  readonly treeRssPartialDetails: readonly unknown[];
  readonly treeRssRootExitObservations: number;
  readonly treeRssErrorSamples: number;
  readonly treeRssMaxGapMs: number | null;
  readonly observedChildComms: string[];
  readonly observedComposeChild: boolean;
  readonly workerPid: number | null;
  readonly measurementWindowStartedAt: string | null;
  readonly measurementWindowEndedAt: string | null;
  readonly executionIdentity: Record<string, unknown>;
  readonly executionIdentityMatch: boolean;
};

const CAMPAIGN_IDENTITY_KEYS = [
  'sourceCommit',
  'sourceWorkingTreeContentDigest',
  'productTsContentDigest',
  'referenceCommit',
  'referenceClean',
  'referenceContentDigest',
  'binarySha256',
  'binarySidecarAligned',
  'wasmSha256',
  'embeddedSourceTreeDigest',
  'nativeSourceTreeDigest',
  'sourceBinaryAligned',
  'safePath',
] as const;

function requireGit(args: string[], cwd: string): string {
  return requireGitStdout(args, cwd);
}

function listUntrackedNonIgnoredFiles(cwd: string, roots: readonly string[]): string[] {
  const listed = requireGit(
    ['ls-files', '-z', '--others', '--exclude-standard', '--', ...roots],
    cwd
  );
  return listed.split('\0').filter(Boolean).sort();
}

function listTrackedFiles(cwd: string, roots: readonly string[]): string[] {
  const listed = requireGit(['ls-files', '-z', '--', ...roots], cwd);
  return listed.split('\0').filter(Boolean).sort();
}

function hashFileBytes(absolute: string): string {
  return createHash('sha256').update(readFileSync(absolute)).digest('hex');
}

function workingTreeContentDigest(cwd: string): {
  readonly commit: string;
  readonly dirty: boolean;
  readonly dirtyCount: string;
  readonly contentDigest: string;
} {
  const commit = requireGit(['rev-parse', 'HEAD'], cwd);
  const dirty = requireGit(['status', '--porcelain', '-uall'], cwd);
  const dirtyLines = dirty
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const isDirty = dirtyLines.length > 0;
  const tree = requireGit(['rev-parse', 'HEAD^{tree}'], cwd);
  if (!isDirty) {
    return {
      commit,
      dirty: false,
      dirtyCount: '0',
      contentDigest: tree,
    };
  }
  // Without `--exit-code`, git diff exits 0 when differences exist. Process
  // failures (ENOBUFS/SIGTERM/null status) must not be accepted as digests.
  const diff = requireGit(['diff', '--no-ext-diff', 'HEAD'], cwd);
  const staged = requireGit(['diff', '--cached', '--no-ext-diff', 'HEAD'], cwd);
  const untracked = listUntrackedNonIgnoredFiles(cwd, ['.']);
  const untrackedHash = createHash('sha256');
  for (const file of untracked) {
    const absolute = join(cwd, file);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    untrackedHash.update(file);
    untrackedHash.update('\0');
    untrackedHash.update(readFileSync(absolute));
    untrackedHash.update('\0');
  }
  const contentDigest = createHash('sha256')
    .update(commit)
    .update('\0')
    .update(dirty)
    .update('\0')
    .update(diff)
    .update('\0')
    .update(staged)
    .update('\0')
    .update(untrackedHash.digest('hex'))
    .digest('hex');
  return {
    commit,
    dirty: true,
    dirtyCount: String(dirtyLines.length),
    contentDigest,
  };
}

const PRODUCT_IDENTITY_ROOTS = [
  'packages/graph/src',
  'packages/graph/scripts',
  'packages/graph/test/scripts',
  'packages/graph/test/providers/source-file-native-projection.test.ts',
  'crates/graph-engine/src',
] as const;

function productTsContentDigest(): {
  readonly digest: string;
  readonly inputCount: number;
  readonly dirty: boolean;
  readonly untrackedCount: number;
} {
  const tracked = listTrackedFiles(repositoryRoot, PRODUCT_IDENTITY_ROOTS);
  const untracked = listUntrackedNonIgnoredFiles(repositoryRoot, PRODUCT_IDENTITY_ROOTS);
  const inputs: Array<{ path: string; digest: string; tracked: boolean }> = [];
  for (const file of tracked) {
    const absolute = join(repositoryRoot, file);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    inputs.push({ path: file, digest: hashFileBytes(absolute), tracked: true });
  }
  for (const file of untracked) {
    const absolute = join(repositoryRoot, file);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    inputs.push({ path: file, digest: hashFileBytes(absolute), tracked: false });
  }
  inputs.sort((left, right) => left.path.localeCompare(right.path));
  return {
    digest: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
    inputCount: inputs.length,
    dirty: untracked.length > 0 || workingTreeContentDigest(repositoryRoot).dirty,
    untrackedCount: untracked.length,
  };
}

function campaignIdentityFingerprint(identity: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of CAMPAIGN_IDENTITY_KEYS) out[key] = identity[key] ?? null;
  return out;
}

function campaignIdentitiesEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>
): boolean {
  for (const key of CAMPAIGN_IDENTITY_KEYS) {
    if ((left[key] ?? null) !== (right[key] ?? null)) return false;
  }
  return true;
}

function sumPhases(phases: PhaseMs | undefined, keys: readonly string[]): number {
  if (!phases) return Number.NaN;
  let total = 0;
  let seen = 0;
  for (const key of keys) {
    const value = phases[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      total += value;
      seen += 1;
    }
  }
  return seen > 0 ? Math.round(total * 1000) / 1000 : Number.NaN;
}

function measurementIdentity(): Record<string, unknown> {
  const binary = resolveComposeBinary();
  const binaryPath = binary?.path;
  let binarySha = '';
  let embeddedSourceTreeDigest = '';
  let nativeSourceTreeDigest = '';
  let binarySidecarSha = '';
  let binarySidecarAligned = true;
  if (binaryPath && existsSync(binaryPath)) {
    binarySha = createHash('sha256').update(readFileSync(binaryPath)).digest('hex');
    const sidecar = `${binaryPath}.sha256`;
    if (existsSync(sidecar)) {
      binarySidecarSha = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0] ?? '';
      binarySidecarAligned = binarySidecarSha.length > 0 && binarySidecarSha === binarySha;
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
      // leave empty
    }
  }
  let wasmSha = '';
  const wasmPath = join(packageRoot, 'dist/native/graph-engine.wasm');
  if (existsSync(wasmPath)) {
    wasmSha = createHash('sha256').update(readFileSync(wasmPath)).digest('hex');
  }
  const product = workingTreeContentDigest(repositoryRoot);
  const tsProduct = productTsContentDigest();
  const reference = workingTreeContentDigest(openBotRoot);
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  return {
    measuredAt: new Date().toISOString(),
    sourceCommit: product.commit,
    sourceWorkingTreeDirty: product.dirty,
    sourceWorkingTreeDirtyCount: product.dirtyCount,
    sourceWorkingTreeContentDigest: product.contentDigest,
    productTsContentDigest: tsProduct.digest,
    productTsInputCount: tsProduct.inputCount,
    productTsUntrackedCount: tsProduct.untrackedCount,
    productTsDirty: tsProduct.dirty,
    openBotRootBasename: basename(openBotRoot),
    referenceCommit: reference.commit,
    referenceClean: !reference.dirty,
    referenceDirtyCount: reference.dirtyCount,
    referenceContentDigest: reference.contentDigest,
    node: process.version,
    binarySha256: binarySha || null,
    binarySidecarSha256: binarySidecarSha || null,
    binarySidecarAligned,
    embeddedSourceTreeDigest: embeddedSourceTreeDigest || null,
    nativeSourceTreeDigest: nativeSourceTreeDigest || null,
    sourceBinaryAligned:
      Boolean(embeddedSourceTreeDigest) &&
      Boolean(nativeSourceTreeDigest) &&
      embeddedSourceTreeDigest === nativeSourceTreeDigest,
    wasmSha256: wasmSha || null,
    loadavg: { load1, load5, load15 },
    mode: MODE,
    processTreeRssSampler: PROCESS_TREE_RSS_SAMPLER,
    safePath: 'product-owned-admit-once+product-owned-resolver+async-inflight',
  };
}

type WorkerBuildRow = {
  readonly label: string;
  readonly nativeSourceEdgeProjection?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeSourceEdgeProjection'];
  readonly treatment: string;
  readonly rustStructural: boolean;
  readonly sourceEdgesNative: boolean;
  readonly sourcePipelineNative?: boolean;
  readonly sourceFileNative?: boolean;
  readonly nativeSourcePipeline?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeSourcePipeline'];
  readonly nativeSourceFileProjection?: SourceFileNativeProjectionTelemetry;
  readonly callGraphNative: boolean;
  readonly nativeRepositoryRoutes?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeRepositoryRoutes'];
  readonly nativeIdentity?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeIdentity'];
  readonly nativeCallGraph?: import('../src/application/repo-build-types.js').GraphRepoBuildMetrics['nativeCallGraph'];
  readonly status: string;
  readonly quality: unknown;
  readonly qualityDigest: string;
  readonly inventory: unknown;
  readonly nativeFactDigest: string | null;
  readonly wallMs: number;
  readonly compositionMs: number;
  readonly pullMs: number | null;
  readonly projectionAdmissionMs: number;
  readonly identityAdjacentMs: number;
  readonly identityProjectionAdmissionMs: number;
  readonly phaseMs: PhaseMs;
  readonly diagnosticsPresent: boolean;
  readonly nodeRssAfterMb: number | null;
  readonly workerCampaignIdentity: Record<string, unknown>;
};

/** Worker: build only — no tree RSS sampling (parent owns the sampler). */
async function runWorkerBuild(label: string, rustStructural: boolean): Promise<WorkerBuildRow> {
  // Recompute full campaign identity inside the worker so the parent can detect
  // A→B→A drift that parent start/end comparison would miss.
  const workerCampaignIdentity = campaignIdentityFingerprint(measurementIdentity());
  const journalRoot = mkdtempSync(join(tmpdir(), `safe-path-${label}-j-`));
  const snapshotRoot = mkdtempSync(join(tmpdir(), `safe-path-${label}-s-`));
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
  // SP1 has its own projection telemetry and must not be gated by the separate
  // compact-edge provider family in either treatment arm.
  const sourceEdgesNative = safePathShouldAssertSourceEdges(MODE, rustStructural);
  const useSourceOracle = (MODE === 'source-pipeline' || MODE === 'native-core') && !rustStructural;
  const useSourceFileOracle = (MODE === 'source-file' || MODE === 'native-core') && !rustStructural;
  const useProviderBoundaryOracle = MODE === 'provider-boundaries' && !rustStructural;
  const sourcePipelineNative = !useSourceOracle;
  const sourceFileNative =
    MODE === 'language-imports' ||
    ((MODE === 'source-file' || MODE === 'native-core') && rustStructural);
  const repositoryRoutesNative = true; // mandatory engine path; no legacy TS arm exists
  const callGraphNative = MODE === 'call-graph' && rustStructural;
  const identityNative = MODE === 'identity' && rustStructural;
  const structuralOn =
    MODE === 'provider-boundaries' ||
    MODE === 'identity' ||
    MODE === 'call-graph' ||
    MODE === 'source-edges' ||
    MODE === 'repository-routes' ||
    MODE === 'source-pipeline' ||
    MODE === 'source-file' ||
    MODE === 'native-core' ||
    MODE === 'language-imports' ||
    rustStructural;
  process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = structuralOn ? '1' : '0';
  if (sourcePipelineNative) process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE = '1';
  else delete process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE;
  delete process.env.WORKSPAI_GRAPH_NATIVE_IDENTITY;
  delete process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_EDGES;
  delete process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE;
  delete process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
  delete process.env.WORKSPAI_GRAPH_COMPOSE_FAULT;
  delete process.env.WORKSPAI_GRAPH_CHILD_FAULT;

  await disposeResidentSessions();
  const session = createGraphProductBuildSession();
  try {
    const started = performance.now();
    const { cold, sourceFileTelemetry } = await runWithSourceFileNativeProjectionSession(
      async () => {
        const cold = await buildNodeRepoGraph({
          root: openBotRoot,
          session,
          ...(MODE === 'language-imports' ||
          useSourceOracle ||
          useSourceFileOracle ||
          useProviderBoundaryOracle
            ? {
                providers: createStandardRepositoryProviders({
                  loadNative: () => loadNodeBundledGraphNativePort(),
                }).map((provider) => {
                  if (useProviderBoundaryOracle) {
                    if (provider.manifest.id === 'workspai.graph.provider.codeowners')
                      return createCodeownersOracleProvider();
                    if (provider.manifest.id === 'workspai.graph.provider.compose-topology')
                      return createComposeTopologyOracle();
                    if (provider.manifest.id === 'workspai.graph.provider.git-head')
                      return createGitHeadOracleProvider();
                  }
                  if (
                    useSourceFileOracle &&
                    provider.manifest.id === 'workspai.graph.provider.repository-files'
                  )
                    return createRepositoryFilesOracleProvider({
                      loadNative: loadNodeBundledGraphNativePort,
                    });
                  if (
                    useSourceOracle &&
                    provider.manifest.id === 'workspai.graph.provider.source-declarations'
                  )
                    return createSourceDeclarationsOracleProvider({
                      loadNative: loadNodeBundledGraphNativePort,
                    });
                  if (
                    MODE !== 'language-imports' ||
                    provider.manifest.id !== LANGUAGE_IMPORTS_PROVIDER_ID
                  )
                    return provider;
                  const selected = rustStructural
                    ? provider
                    : createLanguageImportsOracleProvider();
                  return {
                    ...selected,
                    partitionStream: (request) =>
                      selected.partitionStream!({
                        ...request,
                        consumeObservedEdgeNativeCompact: rustStructural,
                      }),
                  };
                }),
              }
            : {}),
          rustStructuralSource: structuralOn,
          rustSourceEdgesNative: sourceEdgesNative,
          rustSourcePipelineNative: sourcePipelineNative,
          rustRepositoryRoutesNative: repositoryRoutesNative,
          rustCallGraphNative: callGraphNative,
          rustIdentityNative: identityNative,
          rustSourceFileNative: sourceFileNative,
        });
        return { cold, sourceFileTelemetry: sourceFileNativeProjectionTelemetry() };
      }
    );
    if (sourceFileNative) {
      if (!sourceFileTelemetry) throw new Error('source-file-telemetry-missing');
      assertSourceFileNativePathRequired(sourceFileTelemetry);
    }
    if (sourceEdgesNative) {
      assertNativeSourceEdgesCommitted(cold.metrics.nativeSourceEdgeProjection ?? [], true);
    }
    // A source-pipeline campaign may use a repository with no route-eligible
    // inputs. Keep the route gate strict whenever it is the measured unit or
    // the build actually observed eligible route inputs; zero-input families
    // cannot prove execution and must not block an unrelated provider A/B.
    if (
      repositoryRoutesNative &&
      safePathShouldAssertRepositoryRoutes(
        MODE,
        cold.metrics.nativeRepositoryRoutes?.eligibleInputs ?? 0
      )
    )
      assertNativeRepositoryRoutesExecution(cold.metrics.nativeRepositoryRoutes);
    if (sourcePipelineNative) {
      assertNativeSourcePipelineExecution(cold.metrics.nativeSourcePipeline);
    }
    if (MODE === 'language-imports' && rustStructural) {
      const row = cold.metrics.nativeSourceEdgeProjection?.find(
        (row) => row.providerId === LANGUAGE_IMPORTS_PROVIDER_ID
      );
      if (!row || row.projected <= 0) throw new Error('language-import-native-no-projection');
      assertNativeSourceEdgesCommitted([row], true);
    }
    if (callGraphNative) assertNativeCallGraphExecution(cold.metrics.nativeCallGraph);
    if (identityNative) assertNativeIdentityBatchExecution(cold.metrics.nativeIdentity);
    const wallMs = Math.round(performance.now() - started);
    const diag = cold.metrics.compositionTimings?.ownedComposeDiagnostic;
    const phaseMs = { ...(diag?.providerPullPhaseMs ?? {}) } as PhaseMs;
    const diagnosticsPresent =
      Boolean(diag) &&
      Object.keys(phaseMs).length > 0 &&
      Number.isFinite(phaseMs[sourcePipelineNative ? 'native-source-project' : SD_PRESENT_PHASE]) &&
      (MODE !== 'repository-routes' ||
        ['route-read', 'route-observe', 'route-project'].every((key) =>
          Number.isFinite(phaseMs[key])
        ));
    const projectionAdmissionMs = sumPhases(phaseMs, ADMISSION_PHASES);
    // Pipeline-on folds symbol-index/call-bind/reexport into encode; absent keys are 0, not NaN.
    const identityAdjacentRaw = sumPhases(phaseMs, IDENTITY_ADJACENT_PHASES);
    const identityAdjacentMs =
      sourcePipelineNative && IDENTITY_ADJACENT_PHASES.every((key) => phaseMs[key] === undefined)
        ? 0
        : identityAdjacentRaw;
    const { generation: _qualityGeneration, ...qualityGraph } = cold.quality.graph ?? {};
    const quality = { ...cold.quality, graph: qualityGraph };
    return {
      label,
      treatment:
        MODE === 'provider-boundaries'
          ? rustStructural
            ? 'provider-boundaries-on'
            : 'provider-boundaries-off'
          : MODE === 'language-imports'
            ? rustStructural
              ? 'language-imports-on'
              : 'language-imports-off'
            : MODE === 'native-core'
              ? sourcePipelineNative && sourceFileNative
                ? 'native-core-on'
                : 'native-core-off'
              : MODE === 'source-file'
                ? sourceFileNative
                  ? 'source-file-on'
                  : 'source-file-off'
                : MODE === 'repository-routes'
                  ? repositoryRoutesNative
                    ? 'repository-routes-on'
                    : 'repository-routes-off'
                  : MODE === 'identity'
                    ? identityNative
                      ? 'identity-on'
                      : 'identity-off'
                    : MODE === 'call-graph'
                      ? callGraphNative
                        ? 'call-graph-on'
                        : 'call-graph-off'
                      : MODE === 'source-pipeline'
                        ? sourcePipelineNative
                          ? 'source-pipeline-on'
                          : 'source-pipeline-off'
                        : MODE === 'source-edges'
                          ? sourceEdgesNative
                            ? 'source-edge-projection-on'
                            : 'source-edge-projection-off'
                          : rustStructural
                            ? 'structural-on'
                            : 'structural-off',
      rustStructural: structuralOn,
      sourceEdgesNative,
      sourcePipelineNative,
      sourceFileNative,
      callGraphNative,
      nativeRepositoryRoutes: cold.metrics.nativeRepositoryRoutes,
      nativeIdentity: cold.metrics.nativeIdentity,
      nativeCallGraph: cold.metrics.nativeCallGraph,
      nativeSourcePipeline: cold.metrics.nativeSourcePipeline,
      nativeSourceFileProjection: sourceFileTelemetry,
      nativeSourceEdgeProjection: cold.metrics.nativeSourceEdgeProjection,
      status: cold.status,
      quality,
      qualityDigest: createHash('sha256').update(JSON.stringify(quality)).digest('hex'),
      inventory: {
        inputFiles: cold.metrics.inputFiles,
        inputBytes: cold.metrics.inputBytes,
        omittedFiles: cold.metrics.omittedFiles,
        omittedBytes: cold.metrics.omittedBytes,
      },
      nativeFactDigest: cold.nativeSnapshot?.factDigest?.value ?? null,
      wallMs,
      compositionMs: cold.metrics.compositionMs,
      pullMs: Number(diag?.node?.providerExtractionPullMs ?? NaN) || null,
      projectionAdmissionMs,
      identityAdjacentMs,
      identityProjectionAdmissionMs:
        Number.isFinite(projectionAdmissionMs) && Number.isFinite(identityAdjacentMs)
          ? Math.round((projectionAdmissionMs + identityAdjacentMs) * 1000) / 1000
          : Number.NaN,
      phaseMs,
      diagnosticsPresent,
      nodeRssAfterMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      workerCampaignIdentity,
    };
  } finally {
    await session.dispose?.();
    await disposeResidentSessions();
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  }
}

function spawnFreshRun(
  label: string,
  rustStructural: boolean,
  frozenCampaignIdentity: Record<string, unknown>
): Promise<RunRow> {
  const script = fileURLToPath(import.meta.url);
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', script, '--worker-run', label, rustStructural ? '1' : '0'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          WORKSPAI_GRAPH_OPENBOT_ROOT: openBotRoot,
          WORKSPAI_GRAPH_SAFE_PATH_WORKER: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        shell: false,
      }
    );

    let stdout = '';
    let stderr = '';
    let treePeakRssMb: number | null = null;
    let completeSamples = 0;
    let partialSamples = 0;
    let initialPartialSamples = 0;
    let retrySamples = 0;
    let rootExitObservations = 0;
    const partialDetails: unknown[] = [];
    let errorSamples = 0;
    let samples = 0;
    let maxGapMs: number | null = null;
    let lastSampleAt = Date.now();
    let samplingActive = true;
    const measurementWindowStartedAt = new Date().toISOString();
    let measurementWindowEndedAt: string | null = null;
    const observedChildComms = new Set<string>();
    const [load1 = 0, load5 = 0, load15 = 0] = loadavg();

    const sampleTree = (): void => {
      // Never sample after the worker has exited — post-exit /proc misses are
      // expected and must not inflate partialSamples.
      if (!samplingActive || !child.pid) return;
      const now = Date.now();
      const gap = now - lastSampleAt;
      lastSampleAt = now;
      maxGapMs = maxGapMs === null ? gap : Math.max(maxGapMs, gap);
      // Short-lived helpers (git/mktemp/nc) can TOCTOU mid-walk; one immediate
      // resample keeps the complete-only gate without counting a single race.
      const audited = sampleProcessTreeRssAudited(child.pid);
      const sample = audited.sample;
      if (sample.coverage === 'exited' && audited.initialSample.coverage === 'exited') {
        rootExitObservations += 1;
        samplingActive = false;
        measurementWindowEndedAt = new Date().toISOString();
        return;
      }
      initialPartialSamples += audited.initialPartialSamples;
      retrySamples += audited.retrySamples;
      if (audited.initialPartialSamples && partialDetails.length < 8) {
        partialDetails.push(audited.initialSample);
      }
      samples += 1;
      if (sample.coverage === 'complete') {
        completeSamples += 1;
        if (typeof sample.mb === 'number') {
          treePeakRssMb = treePeakRssMb === null ? sample.mb : Math.max(treePeakRssMb, sample.mb);
        }
      } else if (sample.coverage === 'partial') {
        partialSamples += 1;
      } else {
        errorSamples += 1;
      }
      for (const comm of sample.observedChildComms) observedChildComms.add(comm);
    };

    sampleTree();
    const poll = setInterval(sampleTree, 20);
    const handshakeCompleted = attachMeasurementEnd(child, label, () => {
      sampleTree();
      samplingActive = false;
      clearInterval(poll);
      measurementWindowEndedAt = new Date().toISOString();
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      samplingActive = false;
      clearInterval(poll);
      reject(error);
    });
    child.once('exit', () => {
      samplingActive = false;
      clearInterval(poll);
      if (!measurementWindowEndedAt) measurementWindowEndedAt = new Date().toISOString();
    });
    child.once('close', (code) => {
      samplingActive = false;
      clearInterval(poll);
      if (!measurementWindowEndedAt) measurementWindowEndedAt = new Date().toISOString();
      if (code !== 0) {
        reject(new Error(`worker ${label} failed (status=${String(code)}):\n${stderr || stdout}`));
        return;
      }
      const line = stdout
        .split('\n')
        .map((entry) => entry.trim())
        .filter((entry) => entry.startsWith('{'))
        .at(-1);
      if (!line) {
        reject(new Error(`worker ${label} produced no JSON row`));
        return;
      }
      const workerRow = JSON.parse(line) as WorkerBuildRow;
      const comms = [...observedChildComms];
      const observedComposeChild = comms.some((comm) => comm.startsWith('graph-compose'));
      const treeRssKnown = completeSamples > 0 && errorSamples === 0 && observedComposeChild;
      const treeRssComparable =
        treeRssKnown && partialSamples === 0 && initialPartialSamples === 0 && handshakeCompleted();
      const executionIdentityMatch = campaignIdentitiesEqual(
        frozenCampaignIdentity,
        workerRow.workerCampaignIdentity
      );
      resolve({
        label: workerRow.label,
        treatment: workerRow.treatment,
        nativeSourceEdgeProjection: workerRow.nativeSourceEdgeProjection,
        rustStructural: workerRow.rustStructural,
        sourceEdgesNative: workerRow.sourceEdgesNative,
        sourcePipelineNative: workerRow.sourcePipelineNative,
        sourceFileNative: workerRow.sourceFileNative,
        callGraphNative: workerRow.callGraphNative,
        nativeRepositoryRoutes: workerRow.nativeRepositoryRoutes,
        nativeIdentity: workerRow.nativeIdentity,
        nativeCallGraph: workerRow.nativeCallGraph,
        nativeSourcePipeline: workerRow.nativeSourcePipeline,
        nativeSourceFileProjection: workerRow.nativeSourceFileProjection,
        status: workerRow.status,
        quality: workerRow.quality,
        qualityDigest: workerRow.qualityDigest,
        inventory: workerRow.inventory,
        nativeFactDigest: workerRow.nativeFactDigest,
        wallMs: workerRow.wallMs,
        compositionMs: workerRow.compositionMs,
        pullMs: workerRow.pullMs,
        projectionAdmissionMs: workerRow.projectionAdmissionMs,
        identityAdjacentMs: workerRow.identityAdjacentMs,
        identityProjectionAdmissionMs: workerRow.identityProjectionAdmissionMs,
        phaseMs: workerRow.phaseMs,
        diagnosticsPresent: workerRow.diagnosticsPresent,
        nodeRssAfterMb: workerRow.nodeRssAfterMb,
        treePeakRssMb: treeRssKnown ? treePeakRssMb : null,
        treeRssKnown,
        treeRssComparable,
        treeRssMeasurementWindow: 'ipc-completion-before-exit.v1',
        treeRssWorkerLauncher: 'node-import-tsx',
        treeRssHandshakeCompleted: handshakeCompleted(),
        treeRssSampler: PROCESS_TREE_RSS_SAMPLER,
        treeRssSamples: samples,
        treeRssCompleteSamples: completeSamples,
        treeRssPartialSamples: partialSamples,
        treeRssInitialPartialSamples: initialPartialSamples,
        treeRssRetrySamples: retrySamples,
        treeRssPartialDetails: partialDetails,
        treeRssRootExitObservations: rootExitObservations,
        treeRssErrorSamples: errorSamples,
        treeRssMaxGapMs: maxGapMs,
        observedChildComms: comms,
        observedComposeChild,
        workerPid: child.pid ?? null,
        measurementWindowStartedAt,
        measurementWindowEndedAt,
        executionIdentity: {
          measuredAt: measurementWindowStartedAt,
          loadavg: { load1, load5, load15 },
          workerSpawnPid: child.pid ?? null,
          openBotRootBasename: basename(openBotRoot),
          campaign: workerRow.workerCampaignIdentity,
        },
        executionIdentityMatch,
      });
    });
  });
}

const workerArgs = process.argv.slice(2);
if (workerArgs[0] === '--worker-run') {
  const label = workerArgs[1] ?? 'worker';
  const on = workerArgs[2] === '1';
  const row = await runWorkerBuild(label, on);
  await new Promise<void>((resolve, reject) =>
    process.stdout.write(`${JSON.stringify(row)}\n`, (error) => (error ? reject(error) : resolve()))
  );
  await waitForMeasurementEndAck(label);
  process.exit(0);
}

function planRuns(): Array<{ label: string; on: boolean }> {
  if (
    MODE === 'identity' ||
    MODE === 'call-graph' ||
    MODE === 'structural' ||
    MODE === 'source-edges' ||
    MODE === 'source-pipeline' ||
    MODE === 'source-file' ||
    MODE === 'native-core' ||
    MODE === 'provider-boundaries' ||
    MODE === 'language-imports' ||
    MODE === 'repository-routes'
  ) {
    const pairs = Number(process.env.WORKSPAI_GRAPH_SAFE_PATH_PAIRS ?? '2');
    if (!Number.isSafeInteger(pairs) || pairs < 2 || pairs > 16) throw new Error('safe-path-pairs');
    return Array.from({ length: pairs }, (_, i) =>
      i % 2 === 0
        ? [
            { label: `off-${i + 1}`, on: false },
            { label: `on-${i + 1}`, on: true },
          ]
        : [
            { label: `on-${i + 1}`, on: true },
            { label: `off-${i + 1}`, on: false },
          ]
    ).flat();
  }
  return Array.from({ length: BASELINE_RUNS }, (_, index) => ({
    label: `safe-${index + 1}`,
    on: true,
  }));
}

const identityAtStart = measurementIdentity();
const frozenCampaignIdentity = campaignIdentityFingerprint(identityAtStart);
const order = planRuns();
const runs: RunRow[] = [];
for (const step of order) {
  runs.push(await spawnFreshRun(step.label, step.on, frozenCampaignIdentity));
}
const identityAtEnd = measurementIdentity();

const { buildsComplete, digestMatch, digests } = assessNativeBuildParity(runs);
const qualityMatch = runs.length > 0 && new Set(runs.map((run) => run.qualityDigest)).size === 1;
const diagnosticsPresent = runs.every((run) => run.diagnosticsPresent);
const regionFinite = runs.every(
  (run) =>
    Number.isFinite(run.projectionAdmissionMs) &&
    Number.isFinite(run.identityAdjacentMs) &&
    Number.isFinite(run.identityProjectionAdmissionMs)
);
const treeRssKnown = runs.every((run) => run.treeRssKnown);
const treeRssComparable = runs.every((run) => run.treeRssComparable);
const workerIdentitiesMatch = runs.every((run) => run.executionIdentityMatch);
const identityStable =
  campaignIdentitiesEqual(frozenCampaignIdentity, campaignIdentityFingerprint(identityAtEnd)) &&
  workerIdentitiesMatch;

const report = {
  schema: 'workspai.graph.openbot-safe-path-measure.v7',
  g8: 'BLOCKED',
  admitted: false,
  note: [
    'v4: parent-external RSS only while worker is live; post-exit /proc is outside the window.',
    'Product/reference digests include tracked and untracked non-ignored file bytes.',
    'Each worker recomputes campaign identity; A→B→A mid-campaign drift fails even if ends match.',
    'treeRssComparable requires complete initial and retry samples (no hidden partial/error) plus compose-child observation.',
    'projectionAdmissionMs / identityAdjacentMs are selected exclusive envelopes, not pure identity.',
    'source-pipeline mode: diagnosticsPresent requires native-source-edge-encode on the frozen oracle arm and native-source-project on SP1; identityAdjacentMs is 0 when those TS phases are absent (folded into native encode).',
    'native-core treatment toggles SD SP1 and source.file together; ESM/routes stay native in both arms. It is a grouped migration comparison, not a causal per-unit benchmark.',
    'language-imports treatment changes only that provider; SD SP1, source.file, ESM and routes stay native in both arms. Off uses the frozen test-only TS oracle; no removed production TS fallback is restored.',
    'provider-boundaries treatment compares Rust CODEOWNERS/Compose/Git HEAD against frozen test-only oracles; other providers and binaries stay identical. Zero-positive families in a reference are not qualified by digest equality.',
    'v7: source.file and SP1 are mandatory in production; source-file off explicitly selects its frozen test oracle. SP1 is mandatory in production. Source-pipeline/native-core off uses the frozen test-only source-declarations oracle; deprecated structural/call-graph modes reject instead of comparing SP1 to itself.',
    'Not a G8 qualification or speedup/RSS claim.',
  ].join(' '),
  identity: identityAtStart,
  identityAtEnd,
  frozenCampaignIdentity,
  identityStable,
  workerIdentitiesMatch,
  digestMatch,
  qualityMatch,
  buildsComplete,
  diagnosticsPresent,
  regionFinite,
  treeRssKnown,
  treeRssComparable,
  digests,
  regionKeys: {
    sdPresent: SD_PRESENT_PHASE,
    projectionAdmission: ADMISSION_PHASES,
    identityAdjacent: IDENTITY_ADJACENT_PHASES,
  },
  runs,
};

writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));

const memoryOk = !REQUIRE_TREE_RSS || treeRssComparable;
if (
  !buildsComplete ||
  !digestMatch ||
  !qualityMatch ||
  identityAtStart.sourceBinaryAligned !== true ||
  identityAtStart.binarySidecarAligned !== true ||
  !identityStable ||
  !workerIdentitiesMatch ||
  !diagnosticsPresent ||
  !regionFinite ||
  !memoryOk ||
  identityAtStart.referenceClean !== true
) {
  process.exitCode = 2;
}
