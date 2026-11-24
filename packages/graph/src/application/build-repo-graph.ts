import {
  runWithNativeCallGraphTelemetry,
  nativeCallGraphTelemetry,
} from './native-call-graph-telemetry.js';
import {
  runWithNativeSourceEdgeTelemetry,
  nativeSourceEdgeTelemetry,
} from './native-source-edge-telemetry.js';
import {
  runWithNativeSourcePipelineTelemetry,
  nativeSourcePipelineTelemetry,
} from './native-source-pipeline-telemetry.js';
import { realpathSync } from 'node:fs';

import {
  admitGraphProviderOutput,
  GraphProviderAdmissionError,
  validateGraphProviderDetectionRequest,
  validateGraphProviderDetectionResult,
  validateGraphProviderManifest,
} from '../conformance/index.js';
import { createProductOwnedNativeIdentityResolver } from '../conformance/identity.js';
import type {
  GraphDiagnostic,
  GraphFactBatch,
  GraphProviderInput,
  GraphProviderRunSummary,
  GraphValidationIssue,
  GraphWorkspaceFact,
} from '../contracts/index.js';
import {
  inventoryOmissionAccounting,
  inventorySurfaceExcludedDirectoryNames,
} from '../domain/inventory-surface.js';
import { isGraphFactAdmitted, sealProductOwnedGraphFact } from '../domain/admitted-graph-facts.js';
import { structurizeUnknownZone } from '../domain/unknown-cause.js';
import type { GraphFileInventoryResult } from '../ports/index.js';

import {
  canonicalRepositoryIdentity,
  aggregateInputDigest,
  promoteNativePartitionEnvelope,
} from './native-partition-session.js';
import {
  compactProtocolRequested,
  GRAPH_NATIVE_INPUT_DISABLED,
  readNativeInputConfigurationFromEnv,
  resolveNativeInputConfiguration,
} from './native-input-configuration.js';
import {
  resolveRustStructuralSourceDefault,
  runWithRustStructuralSourceFlag,
} from './rust-structural-source-env.js';
import {
  resolveRustSourceFileProjectionEnabled,
  runWithRustSourceFileProjectionFlag,
} from './rust-source-file-env.js';
import {
  resolveRustSourcePipelineEnabled,
  resolveSourcePipelineReadConcurrency,
  runWithSourcePipelineReadConcurrency,
  runWithRustSourcePipelineFlag,
} from './rust-source-pipeline-env.js';
import {
  resolveRustRepositoryRoutesEnabled,
  runWithRustRepositoryRoutesFlag,
} from './rust-repository-routes-env.js';
import {
  nativeRepositoryRoutesTelemetry,
  runWithNativeRepositoryRoutesTelemetry,
} from './native-repository-routes-telemetry.js';
import { attachProductCompositionScope } from './native-compose-diagnostic.js';
import {
  ProviderStreamPullTelemetry,
  type ProviderPullSlowPhase,
} from './provider-stream-pull-telemetry.js';

import {
  composeGraphWithFinalizedStreamMetadata,
  compositionQualityDigestMatches,
  computeGraphCompositionSemanticReceipt,
  sessionOwnedCompositionReceiptStillBinds,
  adoptFrozenGraphCompositionSource,
  retainOrIsolateGraphCompositionSource,
  snapshotAdmittedGraphCompositionSource,
} from './compose-graph.js';
import { GRAPH_STANDARD_COMPOSITION_POLICY } from './composition-types.js';
import type { GraphCompositionSource } from './composition-types.js';
import {
  compositionReceiptMatchesPublishedGraph,
  compositionSemanticReceiptsEqual,
} from './composition-types.js';
import {
  GRAPH_LOCATOR_FACT_SHARD_SCHEMA,
  compositionSourcesAreIdenticalFacts,
  lastSessionCompositionAnchor,
  lookupLocatorFactShard,
  rebindLocatorFactShards,
  rememberLocatorFactShard,
  discardStagedCompositionPreparation,
  rememberSessionCompositionAnchor,
  setLocatorFactShardExtractionEnvironment,
  stagedCompositionLineageDigest,
  setLocatorFactShardMembership,
} from './locator-fact-shards.js';
import {
  digestGraphExtractionEnvironment,
  graphProviderPermissionBlocks,
  reusedProviderSourcesSatisfyCurrentBoundary,
} from './extraction-environment.js';
import {
  freezeInventoryMembership,
  inventoryMembershipIsComplete,
} from './inventory-membership.js';
import {
  freezeSessionInventorySnapshot,
  inventoryPolicyBoundFromRequest,
  sessionInventoryReuseEligible,
} from './session-inventory-reuse.js';
import { graphPhaseTimings, recordGraphPhase, runWithGraphPhaseSession } from './phase-metrics.js';
import {
  resetSourceDeclarationsStructuralBatchProductTelemetry,
  runWithSourceDeclarationsStructuralBatchProductSession,
  takeSourceDeclarationsStructuralBatchProductTelemetry,
} from './structural-source-batch-product-telemetry.js';
import { graphDataMovementSnapshot, runWithGraphDataMovementSession } from './data-movement.js';
import { processLifetimePeakRssBytes, snapshotGraphBuildMemory } from './build-memory.js';
import type { GraphRepoBuildCompositionReuse } from './repo-build-types.js';
import type {
  GraphRepoBuildPolicy,
  GraphRepoBuildRequest,
  GraphRepoBuildResult,
} from './repo-build-types.js';

export const GRAPH_STANDARD_REPO_BUILD_POLICY: Readonly<GraphRepoBuildPolicy> = Object.freeze({
  network: 'deny',
  redactionProfile: 'portable-default',
  limits: Object.freeze({
    maxFiles: 100_000,
    maxTotalBytes: 512 * 1024 * 1024,
    maxFileBytes: 8 * 1024 * 1024,
    maxProviderReadBytes: 64 * 1024 * 1024,
    maxDepth: 64,
    maxDirectoryEntries: 100_000,
  }),
  excludedDirectories: inventorySurfaceExcludedDirectoryNames(),
  sensitiveFiles: 'omit-known',
  composition: GRAPH_STANDARD_COMPOSITION_POLICY,
});

function diagnostic(
  code: string,
  severity: GraphDiagnostic['severity'],
  path: string,
  message: string
): GraphDiagnostic {
  return { code, severity, path, message };
}

function codeLooksLikeResourceTruncation(code: string): boolean {
  return (
    code.includes('truncated') ||
    code.includes('budget') ||
    code === 'GRAPH_INPUT_ACCOUNTING_INCOMPLETE'
  );
}

function providerRunPreventsSessionAnchor(summary: GraphProviderRunSummary): boolean {
  return (
    ['failed', 'cancelled', 'invalid'].includes(summary.collection) ||
    ['blocked', 'unknown', 'failed', 'invalid'].includes(summary.detection)
  );
}

function sessionCompositionAnchorIsUnsafe(input: {
  readonly inventoryStatus: GraphFileInventoryResult['status'];
  readonly summaries: readonly GraphProviderRunSummary[];
  readonly diagnostics: readonly GraphDiagnostic[];
  readonly sources: readonly GraphCompositionSource[];
}): boolean {
  if (input.inventoryStatus !== 'complete') return true;
  if (input.summaries.some(providerRunPreventsSessionAnchor)) return true;
  const codes = [
    ...input.diagnostics.map((entry) => entry.code),
    ...input.sources.flatMap((source) => [
      ...source.batch.diagnostics.map((entry) => entry.code),
      ...source.batch.unknownZones.map((zone) => zone.code),
    ]),
  ];
  return codes.some(codeLooksLikeResourceTruncation);
}

function issueDiagnostics(
  providerId: string,
  issues: readonly GraphValidationIssue[]
): GraphDiagnostic[] {
  return issues.map((issue) =>
    diagnostic(
      issue.code,
      'error',
      `/providers/${encodeURIComponent(providerId)}${issue.path}`,
      issue.message
    )
  );
}

class GraphProviderDeadlineError extends Error {
  constructor() {
    super('Provider exceeded its admitted execution deadline.');
    this.name = 'GraphProviderDeadlineError';
  }
}

async function runProviderPhase<T>(
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T> | T
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) abort();
  else parentSignal?.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new GraphProviderDeadlineError());
      reject(new GraphProviderDeadlineError());
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      deadline,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    parentSignal?.removeEventListener('abort', abort);
  }
}

function validateBuildPolicy(policy: GraphRepoBuildPolicy): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const limits = Object.entries(policy.limits);
  if (
    limits.some(
      ([, value]) => !Number.isSafeInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER
    )
  ) {
    diagnostics.push(
      diagnostic(
        'GRAPH_REPO_POLICY_LIMIT_INVALID',
        'error',
        '/policy/limits',
        'Repository build limits must be positive safe integers.'
      )
    );
  }
  if (
    !policy.redactionProfile.trim() ||
    policy.excludedDirectories.some(
      (entry) =>
        !entry || entry === '.' || entry === '..' || entry.includes('/') || entry.includes('\\')
    ) ||
    new Set(policy.excludedDirectories).size !== policy.excludedDirectories.length
  ) {
    diagnostics.push(
      diagnostic(
        'GRAPH_REPO_POLICY_BOUNDARY_INVALID',
        'error',
        '/policy',
        'Repository build policy requires a redaction profile and unique directory basenames.'
      )
    );
  }
  return diagnostics;
}

function validRepoScope(scope: GraphRepoBuildRequest['scope']): boolean {
  return (
    scope.kind === 'project' &&
    Array.isArray(scope.projectIds) &&
    scope.projectIds.length > 0 &&
    scope.projectIds.length <= 1_000 &&
    scope.projectIds.every(
      (id) => /^[a-z0-9][a-z0-9._:/#@+-]{0,511}$/u.test(id) && id.length <= 512
    ) &&
    new Set(scope.projectIds).size === scope.projectIds.length
  );
}

function providerIdentity(providerId: string, providerVersion: string) {
  return {
    id: typeof providerId === 'string' && providerId ? providerId : 'invalid-provider',
    version:
      typeof providerVersion === 'string' && providerVersion ? providerVersion : 'invalid-version',
  };
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function snapshotCompositionSource(source: GraphCompositionSource): GraphCompositionSource {
  return retainOrIsolateGraphCompositionSource(source);
}

function detachStreamBatchMetadata(source: GraphCompositionSource): GraphCompositionSource {
  const batch = source.batch;
  return {
    ...source,
    batch: {
      ...batch,
      inputs: batch.inputs.map((input) => ({ ...input, digest: { ...input.digest } })),
      diagnostics: batch.diagnostics.map((entry) => ({ ...entry })),
      coverage: batch.coverage.map((entry) => ({ ...entry })),
      unknownZones: batch.unknownZones.map((entry) => ({ ...entry })),
      unsupportedZones: batch.unsupportedZones.map((entry) => ({ ...entry })),
      processing: batch.processing.map((entry) => ({
        ...entry,
        input: { ...entry.input, digest: { ...entry.input.digest } },
        provider: { ...entry.provider },
        stage: { ...entry.stage },
        diagnostics: entry.diagnostics.map((diagnostic) => ({ ...diagnostic })),
        ...(entry.outputDigest ? { outputDigest: { ...entry.outputDigest } } : {}),
        ...(entry.priorDigest ? { priorDigest: { ...entry.priorDigest } } : {}),
      })),
      redaction: { ...batch.redaction },
      provider: { ...batch.provider },
    },
  };
}

function snapshotAdmittedSource(
  source: GraphCompositionSource,
  setPhase?: (phase: ProviderPullSlowPhase) => void
): GraphCompositionSource {
  const promoted = promoteNativePartitionEnvelope(source);
  const factsWereAdmitted =
    promoted.batch.facts.length > 0 &&
    promoted.batch.facts.every((fact) => isGraphFactAdmitted(fact));
  // Bounded streams do not transfer nested ownership. Always detach mutable
  // metadata; clone unadmitted fact trees (including evidence) while reusing
  // already-admitted immutable facts.
  if (source.streaming === 'bounded') {
    if (factsWereAdmitted) {
      setPhase?.('batch-admit-snapshot-detach');
      const detachedMeta = detachStreamBatchMetadata(promoted);
      setPhase?.('batch-admit-snapshot-adopt');
      return adoptFrozenGraphCompositionSource(detachedMeta);
    }
    // Full isolation already owns metadata and unadmitted fact trees. Copying
    // inputs/processing here first duplicated that boundary on every yield.
    // Compact-only isolation also detaches opaque bytes independently.
    const isolated = snapshotAdmittedGraphCompositionSource(promoted, (phase) => {
      setPhase?.(
        phase === 'clone'
          ? 'batch-admit-snapshot-isolate-clone'
          : 'batch-admit-snapshot-isolate-freeze'
      );
    });
    setPhase?.('batch-admit-snapshot-adopt');
    return adoptFrozenGraphCompositionSource(isolated);
  }
  if (factsWereAdmitted) {
    return adoptFrozenGraphCompositionSource(promoted);
  }
  const snapshotted = snapshotAdmittedGraphCompositionSource(promoted);
  return adoptFrozenGraphCompositionSource(snapshotted);
}

function rememberDefaultLocatorShards(
  providerId: string,
  providerVersion: string,
  source: GraphCompositionSource
): void {
  // Source-declarations already remembers shards before yield; skip map build when
  // every input is already covered.
  let missingShard = false;
  for (const [inputIndex, input] of source.batch.inputs.entries()) {
    if (
      !lookupLocatorFactShard({
        providerId,
        locator: input.locator,
        inputDigest: input.digest.value,
        inputIndex,
      })
    ) {
      missingShard = true;
      break;
    }
  }
  if (!missingShard) return;

  const observationOrigins = new Map(
    (source.partitionOwnership ?? []).flatMap((partition) =>
      partition.facts.map((fact) => [fact.factId, fact.observationOrigin] as const)
    )
  );
  const processingByLocator = new Map(
    source.batch.processing.map((record) => [record.input.locator, record])
  );
  const factsByLocator = new Map<string, GraphWorkspaceFact[]>();
  for (const fact of source.batch.facts) {
    const locator = fact.evidence[0]?.relativeLocator;
    if (!locator) continue;
    const group = factsByLocator.get(locator) ?? [];
    group.push(fact);
    factsByLocator.set(locator, group);
  }
  for (const [inputIndex, input] of source.batch.inputs.entries()) {
    const key = {
      providerId,
      locator: input.locator,
      inputDigest: input.digest.value,
      inputIndex,
    };
    if (lookupLocatorFactShard(key)) continue;
    const locatorFacts = factsByLocator.get(input.locator) ?? [];
    if (locatorFacts.length === 0) continue;
    const processing = processingByLocator.get(input.locator);
    if (!processing) continue;
    rememberLocatorFactShard({
      schema: GRAPH_LOCATOR_FACT_SHARD_SCHEMA,
      ...key,
      providerVersion,
      facts: Object.freeze(locatorFacts),
      observationOrigins: Object.freeze(
        locatorFacts.map(
          (fact) => [fact.factId, observationOrigins.get(fact.factId) ?? 'build-clock'] as const
        )
      ),
      unknownZones: Object.freeze(
        source.batch.unknownZones.filter((zone) => zone.scope === input.locator)
      ),
      processing,
      callEnvironmentDigest: '',
    });
  }
}

function immutableInput(input: GraphProviderInput): Readonly<GraphProviderInput> {
  return Object.freeze({
    locator: input.locator,
    mediaType: input.mediaType,
    byteLength: input.byteLength,
    digest: Object.freeze({ ...input.digest }),
  });
}

function validateInventory(
  inputs: readonly GraphProviderInput[],
  policy: GraphRepoBuildPolicy
): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const locators = new Set<string>();
  let totalBytes = 0;
  if (inputs.length > policy.limits.maxFiles) {
    diagnostics.push(
      diagnostic(
        'GRAPH_REPO_INVENTORY_FILE_LIMIT_EXCEEDED',
        'error',
        '/inventory/inputs',
        'Repository inventory exceeded the admitted file-count budget.'
      )
    );
  }
  for (const [index, input] of inputs.entries()) {
    const inputPath = `/inventory/inputs/${index}`;
    const portable =
      typeof input.locator === 'string' &&
      input.locator.length > 0 &&
      input.locator.length <= 4096 &&
      !input.locator.startsWith('/') &&
      !input.locator.includes('\\') &&
      !/^[A-Za-z]:/u.test(input.locator) &&
      !input.locator.split('/').includes('..');
    if (!portable || locators.has(input.locator)) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_INVENTORY_LOCATOR_INVALID',
          'error',
          `${inputPath}/locator`,
          'Inventory locators must be unique portable repository-relative paths.'
        )
      );
    }
    locators.add(input.locator);
    if (
      !Number.isSafeInteger(input.byteLength) ||
      input.byteLength < 0 ||
      input.byteLength > policy.limits.maxFileBytes
    ) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_INVENTORY_SIZE_INVALID',
          'error',
          `${inputPath}/byteLength`,
          'Inventory input size exceeds the admitted per-file budget.'
        )
      );
    } else totalBytes += input.byteLength;
    if (
      typeof input.mediaType !== 'string' ||
      input.mediaType.length === 0 ||
      input.digest?.algorithm !== 'sha256' ||
      !/^[a-f0-9]{64}$/u.test(input.digest.value)
    ) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_INVENTORY_METADATA_INVALID',
          'error',
          inputPath,
          'Inventory inputs require media type and a lowercase SHA-256 content digest.'
        )
      );
    }
  }
  if (totalBytes > policy.limits.maxTotalBytes) {
    diagnostics.push(
      diagnostic(
        'GRAPH_REPO_INVENTORY_BYTE_LIMIT_EXCEEDED',
        'error',
        '/inventory/inputs',
        'Repository inventory exceeded the admitted total-byte budget.'
      )
    );
  }
  return diagnostics;
}

function validateCompositionReuse(
  providers: readonly { manifest: { id: string } }[],
  compositionReuse: GraphRepoBuildCompositionReuse,
  allowReceiptBoundUncovered = false
): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const registered = new Set(providers.map((provider) => provider.manifest.id));
  const recompute = new Set(compositionReuse.providersToRecompute);
  const reusedIds = new Set(compositionReuse.reusedSources.map((source) => source.manifest.id));

  for (const providerId of recompute) {
    if (!registered.has(providerId)) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_INCREMENTAL_PROVIDER_UNKNOWN',
          'error',
          '/compositionReuse/providersToRecompute',
          `Provider ${providerId} is not registered for this build.`
        )
      );
    }
    if (reusedIds.has(providerId)) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_INCREMENTAL_PROVIDER_DOUBLE_COVERED',
          'error',
          '/compositionReuse',
          `Provider ${providerId} cannot be both reused and recomputed.`
        )
      );
    }
  }

  for (const providerId of registered) {
    if (!allowReceiptBoundUncovered && !recompute.has(providerId) && !reusedIds.has(providerId)) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_INCREMENTAL_PROVIDER_UNCOVERED',
          'error',
          '/compositionReuse',
          `Provider ${providerId} must be reused or explicitly recomputed.`
        )
      );
    }
  }

  const reusedProviders = new Set<string>();
  for (const source of compositionReuse.reusedSources) {
    if (reusedProviders.has(source.manifest.id)) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_INCREMENTAL_REUSED_PROVIDER_DUPLICATE',
          'error',
          '/compositionReuse/reusedSources',
          `Provider ${source.manifest.id} appears more than once in reused sources.`
        )
      );
    }
    reusedProviders.add(source.manifest.id);
  }

  return diagnostics;
}

function emptyResult(
  status: 'failed' | 'cancelled',
  diagnostics: readonly GraphDiagnostic[],
  providerSummaries: readonly GraphProviderRunSummary[],
  metrics: {
    readonly inputFiles: number;
    readonly inputBytes: number;
    readonly omittedFiles: number;
    readonly omittedBytes: number;
    readonly omittedFileAccounting?: GraphRepoBuildResult['metrics']['omittedFileAccounting'];
    readonly omittedByteAccounting?: GraphRepoBuildResult['metrics']['omittedByteAccounting'];
    readonly nativeAttempt?: GraphRepoBuildResult['metrics']['nativeAttempt'];
  },
  zones: {
    readonly unknownZones: GraphRepoBuildResult['quality']['unknownZones'];
    readonly unsupportedZones: GraphRepoBuildResult['quality']['unsupportedZones'];
    readonly omittedSubtrees?: GraphRepoBuildResult['quality']['omittedSubtrees'];
  } = { unknownZones: [], unsupportedZones: [] }
): GraphRepoBuildResult {
  const omittedSubtrees = Object.freeze([...(zones.omittedSubtrees ?? [])]);
  return {
    status,
    quality: {
      unknownZones: zones.unknownZones,
      unsupportedZones: zones.unsupportedZones,
      omittedSubtrees,
      providerFailures: providerSummaries
        .filter(
          (summary) =>
            ['failed', 'invalid'].includes(summary.detection) ||
            ['failed', 'cancelled', 'invalid'].includes(summary.collection)
        )
        .map((summary) => ({
          providerId: summary.provider.id,
          code: 'GRAPH_PROVIDER_UNAVAILABLE',
        })),
    },
    providers: providerSummaries,
    diagnostics,
    metrics: {
      inputFiles: metrics.inputFiles,
      inputBytes: metrics.inputBytes,
      providerFacts: providerSummaries.reduce((sum, summary) => sum + summary.factCount, 0),
      omittedFiles: metrics.omittedFiles,
      omittedBytes: metrics.omittedBytes,
      omittedFileAccounting: metrics.omittedFileAccounting,
      omittedByteAccounting: metrics.omittedByteAccounting,
      omittedSubtrees,
      ...(metrics.nativeAttempt ? { nativeAttempt: metrics.nativeAttempt } : {}),
    },
  };
}

const EMPTY_INVENTORY_METRICS = Object.freeze({
  inputFiles: 0,
  inputBytes: 0,
  omittedFiles: 0,
  omittedBytes: 0,
  omittedFileAccounting: 'enumerated' as const,
  omittedByteAccounting: 'measured' as const,
});

function metricsFromInventory(
  inventory: {
    readonly inputs: readonly { readonly byteLength: number }[];
    readonly omittedFiles: number;
    readonly omittedBytes: number;
    readonly omittedSubtrees?: Parameters<typeof inventoryOmissionAccounting>[0];
  },
  inputBytes?: number
) {
  return {
    inputFiles: inventory.inputs.length,
    inputBytes: inputBytes ?? inventory.inputs.reduce((sum, input) => sum + input.byteLength, 0),
    omittedFiles: inventory.omittedFiles,
    omittedBytes: inventory.omittedBytes,
    ...inventoryOmissionAccounting(inventory.omittedSubtrees ?? []),
  };
}

/**
 * Builds one repository graph from host-inventoried inputs and admitted provider batches.
 * The function owns orchestration only: filesystem access remains behind the injected port,
 * and canonical truth is produced exclusively by the reference composer.
 */
export async function buildRepoGraph(
  request: GraphRepoBuildRequest
): Promise<GraphRepoBuildResult> {
  const nativeInput = resolveNativeInputConfiguration(
    request.nativeInput ?? readNativeInputConfigurationFromEnv()
  );
  const structuralEnabled =
    request.rustStructuralSource ??
    resolveRustStructuralSourceDefault({ kernelRequested: nativeInput.kernelRequested });
  const sourceFileNativeEnabled = resolveRustSourceFileProjectionEnabled(
    request.rustSourceFileNative
  );
  const sourcePipelineNativeEnabled = resolveRustSourcePipelineEnabled(
    request.rustSourcePipelineNative
  );
  const readConcurrency = resolveSourcePipelineReadConcurrency(
    request.sourcePipelineReadConcurrency
  );
  const repositoryRoutesNativeEnabled = resolveRustRepositoryRoutesEnabled(
    request.rustRepositoryRoutesNative
  );
  const resolved: GraphRepoBuildRequest = {
    ...request,
    rustStructuralSource: structuralEnabled,
    rustSourceFileNative: sourceFileNativeEnabled,
    rustCallGraphNative:
      request.rustCallGraphNative ?? process.env.WORKSPAI_GRAPH_NATIVE_CALL_GRAPH === '1',
    rustSourceEdgesNative:
      request.rustSourceEdgesNative ?? process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_EDGES === '1',
    // Kept as a request compatibility field; product identity is always Rust-owned.
    rustIdentityNative: true,
    rustSourcePipelineNative: sourcePipelineNativeEnabled,
    rustRepositoryRoutesNative: repositoryRoutesNativeEnabled,
    nativeInput,
  };
  const execute = async () => {
    return runWithRustStructuralSourceFlag(structuralEnabled, () =>
      runWithRustSourceFileProjectionFlag(sourceFileNativeEnabled, () =>
        runWithRustSourcePipelineFlag(sourcePipelineNativeEnabled, () =>
          runWithRustRepositoryRoutesFlag(repositoryRoutesNativeEnabled, () =>
            runWithGraphPhaseSession(() =>
              runWithGraphDataMovementSession(() =>
                runWithSourceDeclarationsStructuralBatchProductSession(() =>
                  // Native-only providers execute regardless of obsolete opt-in flags.
                  // Keep ACK/FINALIZE evidence request-local on the default path too.
                  runWithNativeSourceEdgeTelemetry(async () => {
                    const result = await executeRepoGraphBuild(resolved);
                    return {
                      ...result,
                      metrics: {
                        ...result.metrics,
                        nativeSourceEdgeProjection: nativeSourceEdgeTelemetry(),
                      },
                    };
                  })
                )
              )
            )
          )
        )
      )
    );
  };
  const executeWithPipelineTelemetryInner = async () => {
    const run = async () => {
      // SP1 is mandatory; collect request-local execution evidence even when
      // an obsolete opt-out flag is present.
      return runWithNativeSourcePipelineTelemetry(async () => {
        const result = await execute();
        return {
          ...result,
          metrics: {
            ...result.metrics,
            nativeSourcePipeline: nativeSourcePipelineTelemetry(),
          },
        };
      });
    };
    if (!repositoryRoutesNativeEnabled) return run();
    return runWithNativeRepositoryRoutesTelemetry(async () => {
      const result = await run();
      return {
        ...result,
        metrics: {
          ...result.metrics,
          nativeRepositoryRoutes: nativeRepositoryRoutesTelemetry(),
        },
      };
    });
  };
  const executeWithPipelineTelemetry = () =>
    runWithSourcePipelineReadConcurrency(readConcurrency, executeWithPipelineTelemetryInner);
  if (!resolved.rustCallGraphNative) return executeWithPipelineTelemetry();
  return runWithNativeCallGraphTelemetry(async () => {
    const result = await executeWithPipelineTelemetry();
    return {
      ...result,
      metrics: { ...result.metrics, nativeCallGraph: nativeCallGraphTelemetry() },
    };
  });
}

async function executeRepoGraphBuild(
  request: GraphRepoBuildRequest
): Promise<GraphRepoBuildResult> {
  resetSourceDeclarationsStructuralBatchProductTelemetry();
  const startedAt = performance.now();
  const memoryStages = [snapshotGraphBuildMemory('start')];
  const captureMemory = (at: string): void => {
    memoryStages.push(snapshotGraphBuildMemory(at));
  };
  const diagnostics: GraphDiagnostic[] = [];
  const summaries: GraphProviderRunSummary[] = [];
  const sources: GraphCompositionSource[] = [];
  const pausedPartitionStreams: AsyncIterator<GraphFactBatch>[] = [];
  // Keep stream quality without retaining compact bytes or JS fact bodies.
  const streamedProviderQuality = new Map<
    string,
    {
      diagnostics: GraphFactBatch['diagnostics'][number][];
      unknownZones: GraphFactBatch['unknownZones'][number][];
      unsupportedZones: GraphFactBatch['unsupportedZones'][number][];
      coverage: GraphFactBatch['coverage'][number][];
      partial: boolean;
    }
  >();
  const finalizedStreamSources = (): readonly GraphCompositionSource[] =>
    sources.map((source) => {
      const quality = streamedProviderQuality.get(source.manifest.id);
      if (!quality) return source;
      const streamedCoverage = new Map<
        string,
        { dimension: string; observed: number; expected?: number }
      >();
      for (const entry of quality.coverage) {
        const prior = streamedCoverage.get(entry.dimension);
        streamedCoverage.set(entry.dimension, {
          dimension: entry.dimension,
          observed: (prior?.observed ?? 0) + entry.observed,
          ...((!prior || prior.expected !== undefined) && entry.expected !== undefined
            ? { expected: (prior?.expected ?? 0) + entry.expected }
            : {}),
        });
      }
      const coverage = new Map(source.batch.coverage.map((entry) => [entry.dimension, entry]));
      for (const entry of streamedCoverage.values()) {
        const receipt = coverage.get(entry.dimension);
        coverage.set(entry.dimension, {
          dimension: entry.dimension,
          observed: (receipt?.observed ?? 0) + entry.observed,
          ...((!receipt || receipt.expected !== undefined) && entry.expected !== undefined
            ? { expected: Math.max(receipt?.expected ?? 0, entry.expected) }
            : {}),
        });
      }
      return {
        ...source,
        ...(streamedProviderFacts.get(source.manifest.id) !== undefined
          ? { streamedFactCount: streamedProviderFacts.get(source.manifest.id)! }
          : {}),
        batch: {
          ...source.batch,
          diagnostics: [...source.batch.diagnostics, ...quality.diagnostics],
          unknownZones: [...source.batch.unknownZones, ...quality.unknownZones],
          unsupportedZones: [...source.batch.unsupportedZones, ...quality.unsupportedZones],
          coverage: [...coverage.values()],
          status: quality.partial ? 'partial' : source.batch.status,
        },
      };
    });
  let streamedAdmittedFactTotal = 0;
  const streamedProviderFacts = new Map<string, number>();
  let inventory: GraphFileInventoryResult;

  if (!request.root.trim()) {
    return emptyResult(
      'failed',
      [diagnostic('GRAPH_REPO_ROOT_INVALID', 'error', '/root', 'Repository root is required.')],
      summaries,
      EMPTY_INVENTORY_METRICS
    );
  }
  const policyDiagnostics = validateBuildPolicy(request.policy);
  if (policyDiagnostics.length > 0) {
    return emptyResult('failed', policyDiagnostics, summaries, EMPTY_INVENTORY_METRICS);
  }
  if (!validRepoScope(request.scope)) {
    return emptyResult(
      'failed',
      [
        diagnostic(
          'GRAPH_REPO_SCOPE_INVALID',
          'error',
          '/scope',
          'Repository graph builds require a bounded project scope with portable identifiers.'
        ),
      ],
      summaries,
      EMPTY_INVENTORY_METRICS
    );
  }
  // Host uniquely owns this scope clone; seal so product fact construction can
  // reuse it without re-cloning or freezing the caller's original scope tree.
  const scope = sealProductOwnedGraphFact(deepFreeze(structuredClone(request.scope)));
  let identityBackend = request.ports.native;
  try {
    if (!identityBackend?.resolveIdentityBatch) {
      identityBackend = await request.ports.loadNative?.();
    }
  } catch (error) {
    return emptyResult(
      'failed',
      [
        diagnostic(
          'GRAPH_NATIVE_IDENTITY_UNAVAILABLE',
          'error',
          '/native/identity',
          error instanceof Error ? error.message : 'The Rust identity engine could not be loaded.'
        ),
      ],
      summaries,
      EMPTY_INVENTORY_METRICS
    );
  }
  if (!identityBackend?.resolveIdentityBatch) {
    return emptyResult(
      'failed',
      [
        diagnostic(
          'GRAPH_NATIVE_IDENTITY_UNAVAILABLE',
          'error',
          '/native/identity',
          'The Rust identity engine is required to build repository graph identities.'
        ),
      ],
      summaries,
      EMPTY_INVENTORY_METRICS
    );
  }
  let rememberedRepositoryIdentity = request.root;
  try {
    rememberedRepositoryIdentity = realpathSync(request.root);
  } catch {
    rememberedRepositoryIdentity = request.root;
  }
  const rememberedInventoryPolicy = inventoryPolicyBoundFromRequest({
    maxFiles: request.policy.limits.maxFiles,
    maxTotalBytes: request.policy.limits.maxTotalBytes,
    maxFileBytes: request.policy.limits.maxFileBytes,
    maxDepth: request.policy.limits.maxDepth,
    maxDirectoryEntries: request.policy.limits.maxDirectoryEntries,
    excludedDirectories: request.policy.excludedDirectories,
    sensitiveFiles: request.policy.sensitiveFiles,
  });

  try {
    request.ports.cancellation.throwIfAborted();
    if (request.admittedInputs !== undefined) {
      inventory = {
        status: 'complete',
        inputs: request.admittedInputs,
        diagnostics: [],
        omittedFiles: 0,
        omittedBytes: 0,
        omittedFileAccounting: 'enumerated',
        omittedByteAccounting: 'measured',
        omittedSubtrees: Object.freeze([]),
        unknownZones: [],
        unsupportedZones: [],
        hashedFiles: request.admittedInputs.length,
        enumeratedFiles: request.admittedInputs.length,
        inventoryMs: 0,
      };
    } else {
      const inventoryStartedAt = performance.now();
      const priorSessionInventory = !request.compositionReuse
        ? lastSessionCompositionAnchor()?.sessionInventory
        : undefined;
      const sessionInventoryReuse =
        priorSessionInventory &&
        sessionInventoryReuseEligible(
          priorSessionInventory,
          {
            root: request.root,
            maxFiles: rememberedInventoryPolicy.maxFiles,
            maxTotalBytes: rememberedInventoryPolicy.maxTotalBytes,
            maxFileBytes: rememberedInventoryPolicy.maxFileBytes,
            maxDepth: rememberedInventoryPolicy.maxDepth,
            maxDirectoryEntries: rememberedInventoryPolicy.maxDirectoryEntries,
            excludedDirectories: rememberedInventoryPolicy.excludedDirectories,
            sensitiveFiles: rememberedInventoryPolicy.sensitiveFiles,
          },
          rememberedRepositoryIdentity
        )
          ? priorSessionInventory
          : undefined;
      inventory = await request.ports.fileSource.inventory({
        root: request.root,
        maxFiles: rememberedInventoryPolicy.maxFiles,
        maxTotalBytes: rememberedInventoryPolicy.maxTotalBytes,
        maxFileBytes: rememberedInventoryPolicy.maxFileBytes,
        maxDepth: rememberedInventoryPolicy.maxDepth,
        maxDirectoryEntries: rememberedInventoryPolicy.maxDirectoryEntries,
        excludedDirectories: rememberedInventoryPolicy.excludedDirectories,
        sensitiveFiles: rememberedInventoryPolicy.sensitiveFiles,
        signal: request.ports.signal,
        ...(sessionInventoryReuse ? { sessionInventoryReuse } : {}),
      });
      inventory = {
        ...inventory,
        inventoryMs:
          inventory.inventoryMs ?? Math.max(0, Math.round(performance.now() - inventoryStartedAt)),
        hashedFiles: inventory.hashedFiles ?? inventory.inputs.length,
        enumeratedFiles:
          inventory.enumeratedFiles ??
          inventory.membershipLocators?.length ??
          inventory.inputs.length,
      };
    }
  } catch {
    const cancelled = request.ports.cancellation.aborted || request.ports.signal?.aborted === true;
    return emptyResult(
      cancelled ? 'cancelled' : 'failed',
      [
        diagnostic(
          cancelled ? 'GRAPH_REPO_INVENTORY_CANCELLED' : 'GRAPH_REPO_INVENTORY_FAILED',
          cancelled ? 'info' : 'error',
          '/inventory',
          cancelled
            ? 'Repository inventory was cancelled.'
            : 'Repository inventory failed at the admitted host boundary.'
        ),
      ],
      summaries,
      EMPTY_INVENTORY_METRICS
    );
  }

  diagnostics.push(...inventory.diagnostics);
  const inventoryOmittedSubtrees = Object.freeze([...(inventory.omittedSubtrees ?? [])]);
  const inventoryAccounting = inventoryOmissionAccounting(inventoryOmittedSubtrees);
  const inventoryZones = {
    unknownZones: inventory.unknownZones.map((zone) =>
      structurizeUnknownZone(zone, { provider: 'graph.repository-inventory', stage: 'inventory' })
    ),
    unsupportedZones: inventory.unsupportedZones.map((zone) =>
      structurizeUnknownZone(zone, { provider: 'graph.repository-inventory', stage: 'inventory' })
    ),
    omittedSubtrees: inventoryOmittedSubtrees,
  };
  const inventoryValidation = validateInventory(inventory.inputs, request.policy);
  if (inventoryValidation.length > 0) {
    diagnostics.push(...inventoryValidation);
    return emptyResult(
      'failed',
      diagnostics,
      summaries,
      metricsFromInventory(inventory, 0),
      inventoryZones
    );
  }
  const inputBytes = inventory.inputs.reduce((sum, input) => sum + input.byteLength, 0);
  recordGraphPhase('inventory', {
    wallMs: inventory.inventoryMs ?? 0,
    files: inventory.inputs.length,
    bytes: inputBytes,
  });
  captureMemory('afterInventory');
  if (inventory.status === 'cancelled') {
    return emptyResult(
      'cancelled',
      diagnostics,
      summaries,
      metricsFromInventory(inventory, inputBytes),
      inventoryZones
    );
  }
  if (inventory.status === 'failed') {
    return emptyResult(
      'failed',
      diagnostics,
      summaries,
      metricsFromInventory(inventory, inputBytes),
      inventoryZones
    );
  }

  const admittedInputs = Object.freeze(inventory.inputs.map(immutableInput));
  const inputByLocator = new Map(admittedInputs.map((input) => [input.locator, input]));
  const compositionReuse = request.compositionReuse;
  // Deterministic id order, with structural IR producers before consumers that reuse
  // published mask/specifier state (alphabetical alone puts ecmascript-imports first).
  const providerStreamPriority = (providerId: string): number => {
    if (providerId === 'workspai.graph.provider.source-declarations') return 0;
    if (providerId === 'workspai.graph.provider.ecmascript-imports') return 1;
    if (providerId === 'workspai.graph.provider.language-imports') return 2;
    return 50;
  };
  const providers = [...request.providers].sort((left, right) => {
    const leftId = String(left.manifest?.id ?? '');
    const rightId = String(right.manifest?.id ?? '');
    const byPriority = providerStreamPriority(leftId) - providerStreamPriority(rightId);
    if (byPriority !== 0) return byPriority;
    const byId = leftId.localeCompare(rightId);
    return (
      byId ||
      String(left.manifest?.version ?? '').localeCompare(String(right.manifest?.version ?? ''))
    );
  });
  const providerIdentities = new Set<string>();
  for (const provider of providers) {
    const key = `${String(provider.manifest?.id ?? '')}\u0000${String(provider.manifest?.version ?? '')}`;
    if (providerIdentities.has(key)) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_PROVIDER_DUPLICATE',
          'error',
          '/providers',
          'Repository builds require unique provider identity and version pairs.'
        )
      );
    }
    providerIdentities.add(key);
  }
  if (diagnostics.some((entry) => entry.code === 'GRAPH_REPO_PROVIDER_DUPLICATE')) {
    return emptyResult(
      'failed',
      diagnostics,
      summaries,
      metricsFromInventory(inventory, inputBytes),
      inventoryZones
    );
  }
  if (compositionReuse) {
    diagnostics.push(
      ...validateCompositionReuse(
        providers,
        compositionReuse,
        request.verifiedIncrementalCanonicalReuse === true
      )
    );
    if (diagnostics.some((entry) => entry.severity === 'error')) {
      return emptyResult(
        'failed',
        diagnostics,
        summaries,
        metricsFromInventory(inventory, inputBytes),
        inventoryZones
      );
    }
  }
  const observedAt = request.ports.clock.now().toISOString();
  const nativeIdentity = createProductOwnedNativeIdentityResolver({
    resolveIdentityBatch: (bytes) => identityBackend.resolveIdentityBatch!(bytes),
  });
  const resolveIdentity = nativeIdentity.resolveScalar;
  const resolveIdentitySync = nativeIdentity.resolveSync;
  const fileBytes = new Map<string, Promise<Uint8Array>>();
  const providersToRecompute = compositionReuse
    ? new Set(compositionReuse.providersToRecompute)
    : null;
  const reusedByProvider = compositionReuse
    ? new Map(compositionReuse.reusedSources.map((source) => [source.manifest.id, source]))
    : null;
  const verifiedPreviousProviderSummaries = request.verifiedIncrementalCanonicalReuse
    ? new Map(
        (request.verifiedIncrementalProviderSummaries ?? []).map((summary) => [
          summary.provider.id,
          summary,
        ])
      )
    : null;
  const availableInputLocators = Object.freeze(admittedInputs.map((input) => input.locator));
  const providersStartedAt = performance.now();
  let extractionEnvironmentDigest: string | undefined;
  try {
    const environment = await digestGraphExtractionEnvironment({
      root: request.root,
      scope,
      ontology: request.ontology,
      providers,
      policy: request.policy,
      inputs: admittedInputs,
      digest: request.ports.digest,
    });
    extractionEnvironmentDigest = environment.digest.value;
    setLocatorFactShardExtractionEnvironment(environment.stableBoundaryDigest.value);
  } catch {
    extractionEnvironmentDigest = undefined;
  }
  setLocatorFactShardMembership(admittedInputs.map((input) => input.locator));
  const sessionExtracted =
    !compositionReuse && extractionEnvironmentDigest ? lastSessionCompositionAnchor() : undefined;
  let reuseSessionExtractedSources = Boolean(
    sessionExtracted &&
    extractionEnvironmentDigest &&
    sessionExtracted.extractionEnvironmentDigest === extractionEnvironmentDigest &&
    sessionExtracted.sources.length > 0
  );
  if (reuseSessionExtractedSources && sessionExtracted) {
    try {
      request.ports.cancellation.throwIfAborted();
      const boundary = reusedProviderSourcesSatisfyCurrentBoundary({
        sources: sessionExtracted.sources,
        request,
        inputs: admittedInputs,
      });
      if (!boundary.ok) reuseSessionExtractedSources = false;
    } catch {
      if (request.ports.cancellation.aborted || request.ports.signal?.aborted === true) {
        diagnostics.push(
          diagnostic(
            'GRAPH_REPO_BUILD_CANCELLED',
            'info',
            '/providers',
            'Repository graph build was cancelled.'
          )
        );
        return emptyResult(
          'cancelled',
          diagnostics,
          summaries,
          metricsFromInventory(inventory, inputBytes),
          inventoryZones
        );
      }
      reuseSessionExtractedSources = false;
    }
  }
  if (reuseSessionExtractedSources && sessionExtracted) {
    for (const source of sessionExtracted.sources) {
      sources.push(source);
      summaries.push({
        provider: { id: source.manifest.id, version: source.manifest.version },
        detection: 'not-applicable',
        collection: 'not-run',
        factCount: source.batch.facts.length,
        diagnostics: [
          diagnostic(
            'GRAPH_PROVIDER_REUSED_FROM_PRIOR_GENERATION',
            'info',
            `/providers/${encodeURIComponent(source.manifest.id)}`,
            'Provider output was reused without re-execution.'
          ),
        ],
      });
    }
  }

  const sharedSourceAnalysis = request.ports.createSharedSourceAnalysis?.();
  const pullTelemetry = new ProviderStreamPullTelemetry();
  try {
    if (!reuseSessionExtractedSources) {
      for (const provider of providers) {
        let deferLocatorShardsUntilPartitionStream = false;
        try {
          request.ports.cancellation.throwIfAborted();
        } catch {
          diagnostics.push(
            diagnostic(
              'GRAPH_REPO_BUILD_CANCELLED',
              'info',
              '/providers',
              'Repository graph build was cancelled.'
            )
          );
          return emptyResult(
            'cancelled',
            diagnostics,
            summaries,
            metricsFromInventory(inventory, inputBytes),
            inventoryZones
          );
        }
        const identity = providerIdentity(provider.manifest.id, provider.manifest.version);
        if (providersToRecompute && !providersToRecompute.has(identity.id)) {
          const reused = reusedByProvider?.get(identity.id);
          if (!reused) {
            const priorSummary = verifiedPreviousProviderSummaries?.get(identity.id);
            if (priorSummary) {
              summaries.push({
                ...priorSummary,
                collection: 'not-run',
                diagnostics: [
                  ...priorSummary.diagnostics,
                  diagnostic(
                    'GRAPH_PROVIDER_REUSED_FROM_PRIOR_GENERATION',
                    'info',
                    `/providers/${encodeURIComponent(identity.id)}`,
                    'Provider output and detection status were reused from the receipt-verified unchanged generation.'
                  ),
                ],
              });
              continue;
            }
            diagnostics.push(
              diagnostic(
                'GRAPH_REPO_INCREMENTAL_REUSED_SOURCE_MISSING',
                'error',
                `/providers/${encodeURIComponent(identity.id)}`,
                'Incremental builds require reused provider output for skipped providers.'
              )
            );
            continue;
          }
          const reusedBoundary = reusedProviderSourcesSatisfyCurrentBoundary({
            sources: [reused],
            request,
            inputs: admittedInputs,
          });
          if (!reusedBoundary.ok) {
            diagnostics.push(
              diagnostic(
                'GRAPH_REPO_INCREMENTAL_REUSED_SOURCE_POLICY_DENIED',
                'error',
                `/providers/${encodeURIComponent(identity.id)}`,
                'Reused provider output does not satisfy the current provider policy boundary.'
              )
            );
            continue;
          }
          try {
            sources.push(snapshotCompositionSource(reused));
          } catch {
            diagnostics.push(
              diagnostic(
                'GRAPH_REPO_INCREMENTAL_REUSED_SOURCE_NOT_SNAPSHOTTABLE',
                'error',
                `/providers/${encodeURIComponent(identity.id)}`,
                'Reused provider output could not be detached into an immutable snapshot.'
              )
            );
            continue;
          }
          summaries.push({
            ...(verifiedPreviousProviderSummaries?.get(identity.id) ?? {
              provider: identity,
              detection: 'not-applicable' as const,
              collection: 'not-run' as const,
              factCount: reused.batch.facts.length,
              diagnostics: [],
            }),
            collection: 'not-run',
            diagnostics: [
              ...(verifiedPreviousProviderSummaries?.get(identity.id)?.diagnostics ?? []),
              diagnostic(
                'GRAPH_PROVIDER_REUSED_FROM_PRIOR_GENERATION',
                'info',
                `/providers/${encodeURIComponent(identity.id)}`,
                'Provider output was reused without re-execution.'
              ),
            ],
          });
          continue;
        }
        let manifestSnapshot: unknown;
        try {
          // This is already a detached per-build control snapshot. Record its
          // immutable ownership so every streamed batch can reuse its tables
          // without copying them again. Provider aliases remain untouched.
          manifestSnapshot = sealProductOwnedGraphFact(structuredClone(provider.manifest));
        } catch {
          manifestSnapshot = null;
        }
        const manifest = validateGraphProviderManifest(manifestSnapshot);
        if (!manifest.accepted) {
          const providerDiagnostics = issueDiagnostics(identity.id, manifest.issues);
          diagnostics.push(...providerDiagnostics);
          summaries.push({
            provider: identity,
            detection: 'invalid',
            collection: 'not-run',
            factCount: 0,
            diagnostics: providerDiagnostics,
          });
          continue;
        }

        const permissionBlocks = graphProviderPermissionBlocks(manifest.value, request.policy);
        if (permissionBlocks.length > 0) {
          diagnostics.push(...permissionBlocks);
          summaries.push({
            provider: identity,
            detection: 'blocked',
            collection: 'not-run',
            factCount: 0,
            diagnostics: permissionBlocks,
          });
          continue;
        }

        const detectionRequest = {
          availableInputs: availableInputLocators,
          scopeKind: 'project',
          networkAllowed: request.policy.network === 'allow',
        } as const;
        const validDetectionRequest = validateGraphProviderDetectionRequest(detectionRequest);
        if (!validDetectionRequest.accepted) {
          const providerDiagnostics = issueDiagnostics(identity.id, validDetectionRequest.issues);
          diagnostics.push(...providerDiagnostics);
          summaries.push({
            provider: identity,
            detection: 'invalid',
            collection: 'not-run',
            factCount: 0,
            diagnostics: providerDiagnostics,
          });
          continue;
        }

        let detected: unknown;
        const detectionStartedAt = performance.now();
        try {
          detected = await runProviderPhase(
            manifest.value.limits.maxDurationMs,
            request.ports.signal,
            () => provider.detect(validDetectionRequest.value)
          );
        } catch (error) {
          const timedOut = error instanceof GraphProviderDeadlineError;
          const providerDiagnostics = [
            diagnostic(
              timedOut ? 'GRAPH_PROVIDER_DETECTION_TIMEOUT' : 'GRAPH_PROVIDER_DETECTION_FAILED',
              'error',
              `/providers/${encodeURIComponent(identity.id)}/detection`,
              timedOut
                ? 'Provider detection exceeded its admitted execution deadline.'
                : 'Provider detection failed within its admitted boundary.'
            ),
          ];
          diagnostics.push(...providerDiagnostics);
          summaries.push({
            provider: identity,
            detection: 'failed',
            collection: 'not-run',
            factCount: 0,
            diagnostics: providerDiagnostics,
            detectionMs: Math.max(0, Math.round(performance.now() - detectionStartedAt)),
          });
          continue;
        }
        const detectionMs = Math.max(0, Math.round(performance.now() - detectionStartedAt));
        const detection = validateGraphProviderDetectionResult(detected, manifest.value);
        if (!detection.accepted) {
          const providerDiagnostics = issueDiagnostics(identity.id, detection.issues);
          diagnostics.push(...providerDiagnostics);
          summaries.push({
            provider: identity,
            detection: 'invalid',
            collection: 'not-run',
            factCount: 0,
            diagnostics: providerDiagnostics,
            detectionMs,
          });
          continue;
        }
        if (detection.value.status !== 'applicable') {
          summaries.push({
            provider: identity,
            detection: detection.value.status,
            collection: 'not-run',
            factCount: 0,
            diagnostics: [],
            detectionMs,
          });
          continue;
        }

        let collected: unknown;
        const collectionStartedAt = performance.now();
        try {
          let providerReadBytes = 0;
          const readInput = async (
            input: GraphProviderInput,
            options: { readonly maxBytes: number; readonly signal?: AbortSignal },
            providerSignal: AbortSignal | undefined
          ) => {
            const admitted = inputByLocator.get(input.locator);
            if (!admitted || admitted.digest.value !== input.digest.value) {
              throw new Error('Provider requested an input outside the admitted inventory.');
            }
            const totalBudget = Math.min(
              request.policy.limits.maxProviderReadBytes,
              manifest.value.limits.maxInputBytes ?? Number.MAX_SAFE_INTEGER
            );
            const maxBytes = Math.min(options.maxBytes, totalBudget);
            if (!Number.isInteger(maxBytes) || maxBytes <= 0 || admitted.byteLength > maxBytes) {
              throw new Error('Provider input read exceeds the admitted byte budget.');
            }
            providerReadBytes += admitted.byteLength;
            if (providerReadBytes > totalBudget) {
              throw new Error('Provider cumulative reads exceed the admitted byte budget.');
            }
            const cacheKey = `${admitted.locator}\u0000${admitted.digest.value}`;
            const cached = fileBytes.get(cacheKey);
            if (cached) return cached;
            const pending = request.ports.fileSource.read(request.root, admitted, {
              maxBytes,
              signal: options.signal ?? providerSignal,
            });
            fileBytes.set(cacheKey, pending);
            return pending;
          };
          const kernelStream =
            Boolean(request.nativeInput?.kernelRequested) &&
            !process.env.WORKSPAI_GRAPH_COMPOSE_FAULT &&
            !process.env.WORKSPAI_GRAPH_CHILD_FAULT &&
            !process.env.WORKSPAI_GRAPH_COMPOSE_BIN &&
            typeof provider.partitionStream === 'function';
          if (kernelStream && provider.partitionStream) {
            deferLocatorShardsUntilPartitionStream = true;
            const partitionStream = provider.partitionStream;
            // Compact-only source.file emission is request-scoped: only when the
            // product stream consumer will ingest WGF2 (kernel + compact).
            const consumeSourceFileNativeCompact = compactProtocolRequested(
              request.nativeInput ?? GRAPH_NATIVE_INPUT_DISABLED
            );
            collected = await runProviderPhase(
              manifest.value.limits.maxDurationMs,
              request.ports.signal,
              async (providerSignal) => {
                const iterator = partitionStream({
                  scope,
                  inputs: admittedInputs,
                  observedAt,
                  signal: request.ports.signal ?? providerSignal,
                  resolveIdentity,
                  resolveIdentitySync,
                  ...(nativeIdentity ? { resolveIdentities: nativeIdentity.resolve } : {}),
                  readInput: (input, options) =>
                    readInput(input, options, request.ports.signal ?? providerSignal),
                  sharedSourceAnalysis,
                  pullTelemetry,
                  ...(consumeSourceFileNativeCompact
                    ? { consumeSourceFileNativeCompact: true }
                    : {}),
                  ...(request.rustCallGraphNative ? { consumeCallGraphNative: true } : {}),
                  // Migrated providers are Rust-only. A compact kernel consumer
                  // must ingest their WGF directly even when obsolete flags are off.
                  ...(consumeSourceFileNativeCompact
                    ? { consumeObservedEdgeNativeCompact: true }
                    : {}),
                })[Symbol.asyncIterator]();
                const first = await iterator.next();
                if (
                  first.done ||
                  first.value.facts.length > 0 ||
                  first.value.nativeCompactBatch !== undefined ||
                  first.value.coverage.length === 0
                ) {
                  throw new Error('partition stream did not emit a receipt');
                }
                pausedPartitionStreams.push(iterator);
                return first.value;
              }
            );
          } else {
            collected = await runProviderPhase(
              manifest.value.limits.maxDurationMs,
              request.ports.signal,
              (providerSignal) =>
                provider.collect({
                  scope,
                  inputs: admittedInputs,
                  observedAt,
                  signal: providerSignal,
                  resolveIdentity,
                  resolveIdentitySync,
                  ...(nativeIdentity ? { resolveIdentities: nativeIdentity.resolve } : {}),
                  readInput: (input, options) => readInput(input, options, providerSignal),
                  sharedSourceAnalysis,
                  pullTelemetry,
                  // Never set consumeSourceFileNativeCompact: collect materializes
                  // JS facts and cannot ingest compact-only batches.
                })
            );
          }
        } catch (error) {
          const cancelled =
            request.ports.cancellation.aborted || request.ports.signal?.aborted === true;
          if (cancelled) {
            diagnostics.push(
              diagnostic(
                'GRAPH_REPO_BUILD_CANCELLED',
                'info',
                `/providers/${encodeURIComponent(identity.id)}/collection`,
                'Repository graph build was cancelled during provider collection.'
              )
            );
            return emptyResult(
              'cancelled',
              diagnostics,
              summaries,
              metricsFromInventory(inventory, inputBytes),
              inventoryZones
            );
          }
          const timedOut = error instanceof GraphProviderDeadlineError;
          const cause =
            error instanceof Error && error.message.length > 0 ? error.message : String(error);
          const providerDiagnostics = [
            diagnostic(
              timedOut ? 'GRAPH_PROVIDER_COLLECTION_TIMEOUT' : 'GRAPH_PROVIDER_COLLECTION_FAILED',
              'error',
              `/providers/${encodeURIComponent(identity.id)}/collection`,
              timedOut
                ? 'Provider collection exceeded its admitted execution deadline.'
                : `Provider collection failed within its admitted boundary. (${cause})`
            ),
          ];
          diagnostics.push(...providerDiagnostics);
          summaries.push({
            provider: identity,
            detection: detection.value.status,
            collection: 'invalid',
            factCount: 0,
            diagnostics: providerDiagnostics,
            detectionMs,
            collectionMs: Math.max(0, Math.round(performance.now() - collectionStartedAt)),
          });
          continue;
        }
        const collectionMs = Math.max(0, Math.round(performance.now() - collectionStartedAt));

        const admissionStartedAt = performance.now();
        const admitOptions = request.ports.native?.admitCompactBatch
          ? {
              admitCompactBatch: (packed: Uint8Array) =>
                request.ports.native!.admitCompactBatch!(packed),
            }
          : undefined;
        const admission = admitGraphProviderOutput(manifest.value, collected, admitOptions);
        recordGraphPhase('providerAdmission', {
          wallMs: performance.now() - admissionStartedAt,
          facts: admission.accepted ? admission.batch.facts.length : 0,
        });
        if (!admission.accepted) {
          const providerDiagnostics = issueDiagnostics(identity.id, admission.issues);
          diagnostics.push(...providerDiagnostics);
          summaries.push({
            provider: identity,
            detection: detection.value.status,
            collection: 'invalid',
            factCount: 0,
            diagnostics: providerDiagnostics,
            detectionMs,
            collectionMs,
          });
          continue;
        }
        if (admission.batch.redaction.policy !== request.policy.redactionProfile) {
          const providerDiagnostics = [
            diagnostic(
              'GRAPH_PROVIDER_REDACTION_POLICY_MISMATCH',
              'error',
              `/providers/${encodeURIComponent(identity.id)}/redaction`,
              'Provider output does not attest the repository build redaction profile.'
            ),
          ];
          diagnostics.push(...providerDiagnostics);
          summaries.push({
            provider: identity,
            detection: detection.value.status,
            collection: 'invalid',
            factCount: 0,
            diagnostics: providerDiagnostics,
            detectionMs,
            collectionMs,
          });
          continue;
        }
        diagnostics.push(...admission.batch.diagnostics);
        summaries.push({
          provider: identity,
          detection: detection.value.status,
          collection: admission.batch.status,
          factCount: deferLocatorShardsUntilPartitionStream ? 0 : admission.batch.facts.length,
          diagnostics: admission.batch.diagnostics,
          detectionMs,
          collectionMs,
        });
        if (['complete', 'partial'].includes(admission.batch.status)) {
          try {
            const snapshot = snapshotAdmittedSource({
              manifest: admission.manifest,
              batch: admission.batch,
            });
            sources.push(snapshot);
            if (!deferLocatorShardsUntilPartitionStream) {
              rebindLocatorFactShards(identity.id, snapshot.batch.facts);
              rememberDefaultLocatorShards(identity.id, identity.version, snapshot);
            }
          } catch {
            const providerDiagnostics = [
              diagnostic(
                'GRAPH_PROVIDER_OUTPUT_NOT_SNAPSHOTTABLE',
                'error',
                `/providers/${encodeURIComponent(identity.id)}/batch`,
                'Admitted provider output could not be detached into an immutable snapshot.'
              ),
            ];
            diagnostics.push(...providerDiagnostics);
            summaries[summaries.length - 1] = {
              ...summaries[summaries.length - 1]!,
              collection: 'invalid',
              factCount: 0,
              diagnostics: [
                ...summaries[summaries.length - 1]!.diagnostics,
                ...providerDiagnostics,
              ],
            };
          }
        }
      }
    }

    const providerMs = Math.max(0, Math.round(performance.now() - providersStartedAt));
    captureMemory('afterProviders');

    if (
      diagnostics.some(
        (entry) => entry.severity === 'error' && entry.code.startsWith('GRAPH_REPO_INCREMENTAL')
      )
    ) {
      return emptyResult(
        'failed',
        diagnostics,
        summaries,
        metricsFromInventory(inventory, inputBytes),
        inventoryZones
      );
    }

    if (sources.length === 0) {
      diagnostics.push(
        diagnostic(
          'GRAPH_REPO_NO_ADMITTED_PROVIDER_OUTPUT',
          'error',
          '/providers',
          'No applicable provider produced an admitted fact batch.'
        )
      );
      return emptyResult(
        'failed',
        diagnostics,
        summaries,
        metricsFromInventory(inventory, inputBytes),
        inventoryZones
      );
    }

    const compositionStartedAt = performance.now();
    const sessionAnchor = lastSessionCompositionAnchor();
    const identicalSessionFacts = Boolean(
      sessionAnchor && compositionSourcesAreIdenticalFacts(sources, sessionAnchor.sources)
    );
    const reuseCandidate =
      request.reuseCanonicalBuild?.receipt && request.reuseCanonicalBuild.quality
        ? request.reuseCanonicalBuild
        : identicalSessionFacts
          ? sessionAnchor
          : undefined;
    let reusedCanonical = false;
    if (
      reuseCandidate?.receipt &&
      reuseCandidate.quality &&
      ((compositionReuse !== undefined &&
        compositionReuse.reusedSources.length === sources.length) ||
        identicalSessionFacts)
    ) {
      try {
        request.ports.cancellation.throwIfAborted();
        const verifiedIncrementalReuse =
          request.verifiedIncrementalCanonicalReuse === true &&
          compositionReuse?.providersToRecompute.length === 0 &&
          compositionReuse.reusedSources.length === sources.length &&
          request.verifiedIncrementalProviderSummaries?.length === providers.length &&
          providers.every((provider) =>
            request.verifiedIncrementalProviderSummaries?.some(
              (summary) => summary.provider.id === provider.manifest.id
            )
          ) &&
          request.verifiedIncrementalProviderSummaries?.every(
            (summary) =>
              !['failed', 'cancelled', 'invalid'].includes(summary.collection) &&
              !['blocked', 'unknown', 'failed', 'invalid'].includes(summary.detection)
          ) &&
          reuseCandidate === request.reuseCanonicalBuild &&
          Boolean(reuseCandidate.graph);
        if (verifiedIncrementalReuse && reuseCandidate.graph) {
          reusedCanonical =
            compositionReceiptMatchesPublishedGraph(
              reuseCandidate.receipt,
              reuseCandidate.graph,
              reuseCandidate.quality
            ) &&
            reuseCandidate.receipt.architectureEpoch ===
              request.policy.composition.architectureEpoch &&
            (await compositionQualityDigestMatches(
              reuseCandidate.quality,
              reuseCandidate.receipt.qualityDigest,
              request.ports
            ));
        }
        if (reusedCanonical) {
          // The incremental planner has already verified complete inventory
          // equality and current semantic stamps. The base receipt binds this
          // graph to those exact inputs; re-digesting receipt-only stream
          // placeholders would falsely look like an empty graph.
        } else {
          const previousSources = identicalSessionFacts ? sessionAnchor?.sources : undefined;
          const liveReceipt =
            identicalSessionFacts && previousSources
              ? (await sessionOwnedCompositionReceiptStillBinds(
                  {
                    ontology: request.ontology,
                    sources,
                    policy: request.policy.composition,
                  },
                  previousSources,
                  reuseCandidate.receipt,
                  request.ports
                ))
                ? { accepted: true as const, value: reuseCandidate.receipt }
                : { accepted: false as const }
              : await computeGraphCompositionSemanticReceipt(
                  {
                    ontology: request.ontology,
                    sources,
                    policy: request.policy.composition,
                  },
                  request.ports
                );
          reusedCanonical = false;
          if (liveReceipt.accepted && reuseCandidate.graph) {
            reusedCanonical =
              compositionSemanticReceiptsEqual(liveReceipt.value, reuseCandidate.receipt) &&
              compositionReceiptMatchesPublishedGraph(
                reuseCandidate.receipt,
                reuseCandidate.graph,
                reuseCandidate.quality
              ) &&
              liveReceipt.value.architectureEpoch ===
                request.policy.composition.architectureEpoch &&
              (reuseCandidate.quality === sessionAnchor?.quality ||
                (await compositionQualityDigestMatches(
                  reuseCandidate.quality,
                  reuseCandidate.receipt.qualityDigest,
                  request.ports
                )));
          }
        }
      } catch {
        if (request.ports.cancellation.aborted || request.ports.signal?.aborted === true) {
          return emptyResult(
            'cancelled',
            [
              diagnostic(
                'GRAPH_REPO_BUILD_CANCELLED',
                'info',
                '/composition',
                'Repository graph build was cancelled during composition receipt verification.'
              ),
            ],
            summaries,
            metricsFromInventory(inventory, inputBytes),
            inventoryZones
          );
        }
        reusedCanonical = false;
      }
    }
    const retainResidentPartitions =
      Boolean(reuseSessionExtractedSources) &&
      Boolean(request.nativeInput?.kernelRequested) &&
      pausedPartitionStreams.length === 0;
    const composed = reusedCanonical
      ? undefined
      : await composeGraphWithFinalizedStreamMetadata(
          {
            ontology: request.ontology,
            sources,
            policy: request.policy.composition,
            repositoryIdentity: canonicalRepositoryIdentity(request.scope, request.root),
            pullTelemetry,
            sharedSourceAnalysis,
            ...(retainResidentPartitions ? { retainResidentPartitions: true } : {}),
            ...(request.materializeNativeSnapshot ? { materializeNativeSnapshot: true } : {}),
            ...(pausedPartitionStreams.length > 0
              ? {
                  streamSources: async function* () {
                    const sourcesByProviderId = new Map(
                      sources.map((source) => [source.manifest.id, source] as const)
                    );
                    for (const iterator of pausedPartitionStreams) {
                      while (true) {
                        const next = await iterator.next();
                        if (next.done) break;
                        // Provider leaves phase at yield-batch when it yields. Host
                        // admission/snapshot/rebind below are still inside the timed
                        // pull wall — attribute exclusive sub-phases, not packaging.
                        const providerSource = sourcesByProviderId.get(next.value.provider.id);
                        const streamContext = {
                          provider: next.value.provider,
                          batchId: next.value.batchId,
                          locator: next.value.inputs[0]?.locator,
                        };
                        if (!providerSource) {
                          pullTelemetry.setPhase('batch-admit');
                          throw new GraphProviderAdmissionError(
                            [
                              {
                                code: 'GRAPH_PARTITION_PROVIDER_BINDING_MISSING',
                                path: '/sources',
                                message:
                                  'Streamed partition batch could not be bound to an admitted provider source.',
                              },
                            ],
                            streamContext
                          );
                        }
                        pullTelemetry.setPhase('batch-admit-validate');
                        const streamAdmitOptions = request.ports.native?.admitCompactBatch
                          ? {
                              noteCompactAdmitPhase: (
                                phase: 'pack' | 'execute' | 'decode' | 'detach'
                              ) => pullTelemetry.setPhase(`batch-admit-compact-${phase}`),
                              admitCompactBatch: (packed: Uint8Array) =>
                                request.ports.native!.admitCompactBatch!(packed),
                            }
                          : undefined;
                        const admission = admitGraphProviderOutput(
                          providerSource.manifest,
                          next.value,
                          streamAdmitOptions
                        );
                        pullTelemetry.setPhase('batch-admit-validate');
                        if (!admission.accepted) {
                          throw new GraphProviderAdmissionError(admission.issues, streamContext);
                        }
                        const compact = admission.batch.nativeCompactBatch;
                        const locator = admission.batch.inputs[0]?.locator;
                        const snapshot = snapshotAdmittedSource(
                          {
                            manifest: admission.manifest,
                            batch: admission.batch,
                            streaming: 'bounded',
                            semanticSubpartition: admission.batch.semanticSubpartition,
                            ...(compact && locator
                              ? {
                                  nativeCompactBatch: compact,
                                  partitionOwnership: [
                                    {
                                      locator,
                                      facts: compact.factIds.map((factId) => ({
                                        factId,
                                        observationOrigin: 'build-clock' as const,
                                      })),
                                    },
                                  ],
                                }
                              : {}),
                          },
                          (phase) => pullTelemetry.setPhase(phase)
                        );
                        const admittedFactCount =
                          compact?.factCount ?? admission.batch.facts.length;
                        if (admission.batch.facts.length > 0) {
                          pullTelemetry.setPhase('batch-admit-rebind');
                          rebindLocatorFactShards(admission.manifest.id, snapshot.batch.facts);
                          rememberDefaultLocatorShards(
                            admission.manifest.id,
                            admission.manifest.version,
                            snapshot
                          );
                        }
                        if (admittedFactCount > 0) {
                          streamedAdmittedFactTotal += admittedFactCount;
                          streamedProviderFacts.set(
                            admission.manifest.id,
                            (streamedProviderFacts.get(admission.manifest.id) ?? 0) +
                              admittedFactCount
                          );
                        }
                        const quality = streamedProviderQuality.get(admission.manifest.id) ?? {
                          diagnostics: [],
                          unknownZones: [],
                          unsupportedZones: [],
                          coverage: [],
                          partial: false,
                        };
                        quality.diagnostics.push(...snapshot.batch.diagnostics);
                        quality.unknownZones.push(...snapshot.batch.unknownZones);
                        quality.unsupportedZones.push(...snapshot.batch.unsupportedZones);
                        quality.coverage.push(...snapshot.batch.coverage);
                        quality.partial ||= snapshot.batch.status === 'partial';
                        streamedProviderQuality.set(admission.manifest.id, quality);
                        yield snapshot;
                      }
                    }
                  },
                }
              : {}),
            nativeInput: request.nativeInput,
          },
          request.ports,
          finalizedStreamSources
        );
    if (composed?.accepted) {
      const finalizedSources = finalizedStreamSources();
      for (const [index, source] of finalizedSources.entries()) sources[index] = source;
      for (let index = 0; index < summaries.length; index += 1) {
        const summary = summaries[index]!;
        const quality = streamedProviderQuality.get(summary.provider.id);
        if (!quality) continue;
        summaries[index] = {
          ...summary,
          collection: quality.partial ? 'partial' : summary.collection,
          diagnostics: [...summary.diagnostics, ...quality.diagnostics],
        };
        diagnostics.push(...quality.diagnostics);
      }
    }
    if (composed?.accepted && streamedProviderFacts.size > 0) {
      for (let index = 0; index < summaries.length; index += 1) {
        const streamed = streamedProviderFacts.get(summaries[index]!.provider.id);
        if (streamed !== undefined) {
          summaries[index] = { ...summaries[index]!, factCount: streamed };
        }
      }
      // Only finalize receipt placeholders (empty fact batches with expected set).
      // Per-locator stream coverage must keep its local observed counts.
      for (let index = 0; index < sources.length; index += 1) {
        const source = sources[index]!;
        const streamed = streamedProviderFacts.get(source.manifest.id);
        if (
          streamed === undefined ||
          source.batch.facts.length > 0 ||
          source.batch.coverage.length === 0
        ) {
          continue;
        }
        sources[index] = {
          ...source,
          batch: {
            ...source.batch,
            coverage: source.batch.coverage.map((entry) =>
              entry.observed === 0 && entry.expected !== undefined && entry.expected > 0
                ? { ...entry, observed: streamed }
                : entry
            ),
          },
        };
      }
    }
    const compositionMs = Math.max(0, Math.round(performance.now() - compositionStartedAt));
    recordGraphPhase('composition', {
      wallMs: compositionMs,
      facts: summaries.reduce((sum, summary) => sum + summary.factCount, 0),
    });
    if (composed && composed.accepted && composed.timings) {
      recordGraphPhase('factCanonicalization', { wallMs: composed.timings.semanticDigestMs });
      recordGraphPhase('contentDigest', { wallMs: composed.timings.contentDigestMs });
      recordGraphPhase('graphIndexConstruction', { wallMs: composed.timings.edgeProofMs });
    }
    if (composed && !composed.accepted) {
      discardStagedCompositionPreparation();
      diagnostics.push(...issueDiagnostics('composition', composed.issues));
      return emptyResult(
        composed.code === 'cancelled' ? 'cancelled' : 'failed',
        diagnostics,
        summaries,
        {
          ...metricsFromInventory(inventory, inputBytes),
          ...(composed.nativeAttempt ? { nativeAttempt: composed.nativeAttempt } : {}),
        },
        inventoryZones
      );
    }
    const nativeSnapshot = composed?.accepted ? composed.value.snapshot : undefined;
    const graph = reusedCanonical
      ? reuseCandidate!.graph
      : composed && composed.accepted && composed.value.representation === 'materialized'
        ? composed.value.graph
        : undefined;
    const qualityGraph = reusedCanonical
      ? reuseCandidate?.quality
      : composed && composed.accepted
        ? composed.value.quality
        : undefined;
    const compositionReceipt = reusedCanonical
      ? reuseCandidate?.receipt
      : composed && composed.accepted
        ? composed.value.receipt
        : undefined;
    if (!graph && !nativeSnapshot) {
      discardStagedCompositionPreparation();
      return emptyResult(
        'failed',
        diagnostics,
        summaries,
        metricsFromInventory(inventory, inputBytes),
        inventoryZones
      );
    }

    const incomplete =
      (Boolean(reuseSessionExtractedSources) && sessionExtracted?.incomplete === true) ||
      inventory.status === 'partial' ||
      summaries.some((summary) =>
        ['partial', 'failed', 'cancelled', 'invalid'].includes(summary.collection)
      ) ||
      summaries.some((summary) =>
        ['blocked', 'unknown', 'failed', 'invalid'].includes(summary.detection)
      );
    if (
      (graph || nativeSnapshot) &&
      qualityGraph &&
      compositionReceipt &&
      extractionEnvironmentDigest &&
      !sessionCompositionAnchorIsUnsafe({
        inventoryStatus: inventory.status,
        summaries,
        diagnostics,
        sources,
      })
    ) {
      const sessionInventory = freezeSessionInventorySnapshot(inventory, {
        repositoryIdentity: rememberedRepositoryIdentity,
        policy: rememberedInventoryPolicy,
      });
      rememberSessionCompositionAnchor({
        sources: Object.freeze([...sources]),
        ...(graph ? { graph } : {}),
        quality: qualityGraph,
        receipt: compositionReceipt,
        extractionEnvironmentDigest,
        lineageDigest: stagedCompositionLineageDigest(),
        incomplete,
        ...(sessionInventory ? { sessionInventory } : {}),
      });
    } else {
      discardStagedCompositionPreparation();
    }
    const phaseTimings = graphPhaseTimings();
    const phaseSummary = {
      phaseTimings,
      cacheHits: phaseTimings.reduce((sum, timing) => sum + timing.cacheHits, 0),
      cacheMisses: phaseTimings.reduce((sum, timing) => sum + timing.cacheMisses, 0),
      filesRead: phaseTimings.find((timing) => timing.phase === 'fileRead')?.files ?? 0,
      filesParsed: phaseTimings.find((timing) => timing.phase === 'parse')?.files ?? 0,
      filesExtracted: phaseTimings.find((timing) => timing.phase === 'extract')?.files ?? 0,
    };
    captureMemory('end');
    const nativeWithoutFacts = Boolean(nativeSnapshot && !graph);
    const sourceDeclarationsStructuralBatch =
      takeSourceDeclarationsStructuralBatchProductTelemetry();
    return {
      status: incomplete ? 'partial' : 'complete',
      ...(graph ? { graph } : {}),
      ...(nativeWithoutFacts
        ? {
            sourceSummaries: Object.freeze(
              sources.map((source) => ({
                providerId: source.manifest.id,
                providerVersion: source.manifest.version,
                batchId: source.batch.batchId,
                factCount:
                  streamedProviderFacts.get(source.manifest.id) ?? source.batch.facts.length,
                inputDigest: aggregateInputDigest(source.batch.inputs),
                unknownZoneCount: source.batch.unknownZones.length,
                unsupportedZoneCount: source.batch.unsupportedZones.length,
              }))
            ),
          }
        : { compositionSources: Object.freeze([...sources]) }),
      ...(compositionReceipt ? { compositionReceipt } : {}),
      ...(nativeSnapshot ? { nativeSnapshot } : {}),
      admittedInputs,
      inventoryMembership: freezeInventoryMembership(
        inventory.membershipLocators ?? admittedInputs.map((input) => input.locator),
        {
          complete: inventoryMembershipIsComplete({
            ...inventory,
            membershipLocators:
              inventory.membershipLocators ?? admittedInputs.map((input) => input.locator),
          }),
        }
      ),
      quality: {
        graph: qualityGraph,
        unknownZones: [
          ...inventory.unknownZones,
          ...sources.flatMap((source) => source.batch.unknownZones),
        ].map((zone) => structurizeUnknownZone(zone, { stage: 'repository-build' })),
        unsupportedZones: [
          ...inventory.unsupportedZones,
          ...sources.flatMap((source) => source.batch.unsupportedZones),
        ].map((zone) => structurizeUnknownZone(zone, { stage: 'repository-build' })),
        omittedSubtrees: inventoryOmittedSubtrees,
        providerFailures: summaries
          .filter(
            (summary) =>
              ['failed', 'invalid'].includes(summary.detection) ||
              ['failed', 'cancelled', 'invalid'].includes(summary.collection)
          )
          .map((summary) => ({
            providerId: summary.provider.id,
            code: 'GRAPH_PROVIDER_UNAVAILABLE',
          })),
      },
      providers: summaries,
      diagnostics: [
        ...diagnostics,
        ...(graph?.diagnostics ?? []),
        ...(nativeWithoutFacts
          ? [
              {
                code: 'GRAPH_NATIVE_SNAPSHOT',
                severity: 'info' as const,
                path: '',
                message:
                  'The native snapshot is the graph body. Materialize it explicitly or query it; this result has no JavaScript node array.',
              },
            ]
          : []),
      ],
      metrics: {
        inputFiles: inventory.inputs.length,
        inputBytes,
        providerFacts: (() => {
          const ownedRustFacts =
            composed && composed.accepted ? composed.timings?.ownedRustFacts : undefined;
          if (ownedRustFacts !== undefined && ownedRustFacts > 0) return ownedRustFacts;
          if (streamedAdmittedFactTotal > 0) return streamedAdmittedFactTotal;
          return summaries.reduce((sum, summary) => sum + summary.factCount, 0);
        })(),
        omittedFiles: inventory.omittedFiles,
        omittedBytes: inventory.omittedBytes,
        omittedFileAccounting: inventoryAccounting.omittedFileAccounting,
        omittedByteAccounting: inventoryAccounting.omittedByteAccounting,
        omittedSubtrees: inventoryOmittedSubtrees,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        providerMs,
        compositionMs,
        inventoryMs: inventory.inventoryMs ?? 0,
        hashedFiles: inventory.hashedFiles ?? inventory.inputs.length,
        enumeratedFiles:
          inventory.enumeratedFiles ??
          inventory.membershipLocators?.length ??
          inventory.inputs.length,
        filesRead: phaseSummary.filesRead,
        filesParsed: phaseSummary.filesParsed,
        filesExtracted: phaseSummary.filesExtracted,
        cacheHits: phaseSummary.cacheHits,
        cacheMisses: phaseSummary.cacheMisses,
        phaseTimings: phaseSummary.phaseTimings,
        ...(composed?.timings
          ? {
              compositionTimings: Object.freeze({
                ...composed.timings,
                ...(composed.timings.ownedComposeDiagnostic
                  ? {
                      ownedComposeDiagnostic: attachProductCompositionScope(
                        composed.timings.ownedComposeDiagnostic,
                        compositionMs
                      ),
                    }
                  : {}),
              }),
            }
          : {}),
        ...(graphDataMovementSnapshot() ? { dataMovement: graphDataMovementSnapshot() } : {}),
        memory: memoryStages[memoryStages.length - 1],
        memoryStages: Object.freeze(memoryStages),
        peakObservedRssBytes: Math.max(...memoryStages.map((stage) => stage.rssBytes)),
        processLifetimePeakRssBytes: processLifetimePeakRssBytes(),
        providerTimings: Object.freeze(
          summaries
            .filter((summary) => summary.detectionMs !== undefined)
            .map((summary) => ({
              providerId: summary.provider.id,
              detectionMs: summary.detectionMs ?? 0,
              collectionMs: summary.collectionMs ?? 0,
              factCount: summary.factCount,
            }))
        ),
        ...(sourceDeclarationsStructuralBatch ? { sourceDeclarationsStructuralBatch } : {}),
        ...(nativeIdentity
          ? {
              nativeIdentity: {
                ...nativeIdentity.stats(),
                typescriptScalarResolverConsumers: 0,
                typescriptScalarResolverByKind: {},
                typescriptIdentityDigestCalls: 0,
              },
            }
          : {}),
      },
    };
  } finally {
    sharedSourceAnalysis?.release();
  }
}
