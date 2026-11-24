import { noteNativeSourceEdges } from '../application/native-source-edge-telemetry.js';
import { projectRepositoryRoutesCompactNative } from './repository-routes-compact-native.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphProviderCollectionRequest,
  type GraphProviderInput,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../contracts/index.js';
import { opaqueGraphDeclaredLocator } from '../domain/locator-identity.js';
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import { publishNativeRepositoryRoutesTelemetry } from '../application/native-repository-routes-telemetry.js';
import type { GraphNativePort } from '../ports/index.js';
export const REPOSITORY_ROUTES_PROVIDER_ID = 'workspai.graph.provider.repository-routes';

export interface GraphRepositoryRoutesProviderOptions {
  readonly native?: GraphNativePort;
  readonly loadNative?: () => Promise<GraphNativePort | undefined>;
}

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 100_000;
const SUPPORTED_EXTENSIONS = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.ts',
  '.tsx',
  '.py',
  '.go',
  '.java',
  '.cs',
  '.ex',
  '.exs',
  '.kt',
  '.kts',
]);

function extension(locator: string): string {
  const basename = locator.slice(locator.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  return dot <= 0 ? '' : basename.slice(dot).toLowerCase();
}

function routeInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => SUPPORTED_EXTENSIONS.has(extension(input.locator)))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function httpRouteDeclaredLocator(method: string, routePath: string): string {
  return opaqueGraphDeclaredLocator(
    'encoded',
    `${method} ${routePath.length === 0 ? '/' : routePath}`
  );
}

async function* streamRepositoryRouteBatches(
  manifest: {
    readonly id: string;
    readonly version: string;
    readonly limits: { readonly maxFacts: number };
  },
  request: GraphProviderCollectionRequest,
  providerOptions: GraphRepositoryRoutesProviderOptions,
  options: { readonly skipEmptyLocatorBatches?: boolean } = {}
): AsyncGenerator<GraphFactBatch> {
  const inputs = routeInputs(request.inputs),
    provider = { id: manifest.id, version: manifest.version };
  yield {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider,
    batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
    scope: request.scope,
    inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
    facts: [],
    diagnostics: [],
    coverage: [
      { dimension: 'literal-routes', observed: 0 },
      { dimension: 'literal-route-inputs', observed: 0, expected: inputs.length },
    ],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: inputs.map((input) => ({
      input: { locator: input.locator, digest: input.digest },
      provider,
      stage: { id: 'literal-route-receipt', version: manifest.version },
      outcome: 'processed',
      outputDigest: input.digest,
      diagnostics: [],
    })),
  };
  if (inputs.length === 0) return;
  const native =
    providerOptions.native ??
    (providerOptions.loadNative
      ? await providerOptions.loadNative()
      : await (await import('../adapters/node/index.js')).loadNodeBundledGraphNativePort());
  if (!native?.sourcePipelineCommand) throw new Error('repository-routes-compact-unavailable');
  let remaining = manifest.limits.maxFacts,
    nativeObserve = 0;
  const unreadable = new Map<string, GraphFactBatch['diagnostics'][number]>();
  for (const [inputIndex, input] of inputs.entries()) {
    if (request.signal?.aborted) throw new Error('Route collection was cancelled.');
    request.pullTelemetry?.setPhase('route-read');
    let source: string;
    try {
      source = request.sharedSourceAnalysis
        ? await request.sharedSourceAnalysis.readStrictUtf8Text(request, input, {
            maxBytes: MAX_SOURCE_BYTES,
          })
        : new TextDecoder('utf-8', { fatal: true }).decode(
            await request.readInput(input, { maxBytes: MAX_SOURCE_BYTES, signal: request.signal })
          );
    } catch (error) {
      if (request.signal?.aborted) throw error;
      const diagnostic = {
        code: 'graph.route-source-invalid',
        severity: 'warning' as const,
        path: input.locator,
        message: 'Route source could not be decoded or read within the admitted boundary.',
      };
      unreadable.set(input.locator, diagnostic);
      yield {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider,
        batchId: encodeFactBatchIdentity(manifest.id, input.locator),
        scope: request.scope,
        inputs: [{ locator: input.locator, digest: input.digest }],
        facts: [],
        diagnostics: [diagnostic],
        coverage: [{ dimension: 'literal-routes', observed: 0 }],
        unknownZones: [
          {
            code: 'graph.route-source-unreadable',
            scope: input.locator,
            reason: 'Literal routes are unknown because source input could not be admitted.',
          },
        ],
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: 'partial',
        processing: [
          {
            input: { locator: input.locator, digest: input.digest },
            provider,
            stage: { id: 'literal-route-extraction', version: manifest.version },
            outcome: 'failed',
            diagnostics: [diagnostic],
          },
        ],
      };
      continue;
    }
    request.pullTelemetry?.setPhase('route-observe');
    const result = projectRepositoryRoutesCompactNative(
      native,
      {
        source,
        extension: extension(input.locator),
        input,
        scope: request.scope,
        providerId: manifest.id,
        providerVersion: manifest.version,
        inputIndex,
        remaining,
      },
      request.pullTelemetry
        ? (phase) =>
            request.pullTelemetry!.setPhase(phase === 'execute' ? 'route-wasm' : `route-${phase}`)
        : undefined
    );
    request.pullTelemetry?.setPhase('route-observe');
    if (result.factCount > remaining) throw new Error('repository-routes-fact-budget');
    if (request.consumeSourceFileNativeCompact)
      noteNativeSourceEdges('projected', manifest.id, result.factCount);
    remaining -= result.factCount;
    nativeObserve++;
    publishNativeRepositoryRoutesTelemetry({
      eligibleInputs: inputs.length,
      nativeObserve,
      typescriptObserve: 0,
      explicitFallback: 0,
      rejectedInputs: 0,
    });
    request.pullTelemetry?.setPhase('route-project');
    const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
    if (result.provenDynamic || result.extraCandidates)
      unknownZones.push({
        code: 'graph.dynamic-route-unsupported',
        scope: input.locator,
        reason: 'A route declaration uses a path that is not a supported literal.',
      });
    if (result.unprovenRouteShaped)
      unknownZones.push({
        code: 'graph.route-receiver-unproven',
        scope: input.locator,
        reason: 'A route-shaped HTTP call has no proven receiver binding.',
        cause: 'parser-limitation',
        stage: 'literal-route-extraction',
        provider: manifest.id,
        classificationOrigin: 'structured-producer',
      });
    if (result.identityRejected)
      unknownZones.push({
        code: 'graph.literal-route-identity-unsupported',
        scope: input.locator,
        reason: 'A literal route cannot be represented as a portable endpoint identity.',
      });
    if (result.truncated)
      unknownZones.push({
        code: 'graph.literal-routes-truncated',
        scope: input.locator,
        reason: 'Literal route facts exceeded the provider output budget.',
      });
    if (options.skipEmptyLocatorBatches && result.factCount === 0 && unknownZones.length === 0)
      continue;
    const outcome = result.truncated
      ? ('omitted' as const)
      : unknownZones.length
        ? ('unsupported' as const)
        : ('processed' as const);
    const chunks = result.chunks.length
      ? result.chunks
      : [{ bytes: new Uint8Array(), factCount: 0, factIds: [] }];
    for (const [chunkIndex, chunk] of chunks.entries()) {
      let facts: GraphWorkspaceFact[] = [];
      if (!request.consumeSourceFileNativeCompact && chunk.factCount > 0) {
        const decoded = native.canonicalizeFactBatch?.(chunk.bytes);
        if (
          !decoded ||
          decoded.status !== 'complete' ||
          decoded.canonical.length !== chunk.factCount
        )
          throw new Error('repository-routes-materialization-failed');
        facts = decoded.canonical.map(
          (value) =>
            ({
              ...JSON.parse(value),
              observedAt: request.observedAt,
              partitionOwner: { locator: input.locator, observationOrigin: 'build-clock' },
              unknownZones: [],
            }) as GraphWorkspaceFact
        );
      }
      yield {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider,
        batchId: encodeFactBatchIdentity(
          manifest.id,
          result.chunks.length > 1 ? `${input.locator}:route-chunk:${chunkIndex}` : input.locator
        ),
        scope: request.scope,
        inputs: [{ locator: input.locator, digest: input.digest }],
        facts,
        ...(request.consumeSourceFileNativeCompact && chunk.factCount > 0
          ? {
              nativeCompactBatch: {
                bytes: chunk.bytes,
                factCount: chunk.factCount,
                factIds: chunk.factIds,
              },
            }
          : {}),
        diagnostics: [],
        coverage: [
          {
            dimension: 'literal-routes',
            observed: chunk.factCount,
          },
        ],
        unknownZones: chunkIndex === 0 ? unknownZones : [],
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: outcome === 'processed' ? 'complete' : 'partial',
        processing: [
          {
            input: { locator: input.locator, digest: input.digest },
            provider,
            stage: { id: 'literal-route-extraction', version: manifest.version },
            outcome,
            ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
            diagnostics: [],
          },
        ],
      };
    }
  }
  // Count inspected inputs after the scan, including files with no routes.
  // Route facts are a different population and have no known total denominator.
  yield {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider,
    batchId: encodeFactBatchIdentity(manifest.id, 'route-scan-summary'),
    scope: request.scope,
    inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
    facts: [],
    diagnostics: [],
    coverage: [{ dimension: 'literal-route-inputs', observed: nativeObserve, expected: 0 }],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: nativeObserve === inputs.length ? 'complete' : 'partial',
    processing: inputs.map((input) => ({
      input: { locator: input.locator, digest: input.digest },
      provider,
      stage: { id: 'literal-route-scan-summary', version: manifest.version },
      outcome: unreadable.has(input.locator) ? 'failed' : 'processed',
      ...(!unreadable.has(input.locator) ? { outputDigest: input.digest } : {}),
      diagnostics: unreadable.has(input.locator) ? [unreadable.get(input.locator)!] : [],
    })),
  };
}

export function createRepositoryRoutesProvider(
  providerOptions: GraphRepositoryRoutesProviderOptions = {}
): GraphProviderRuntime {
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: REPOSITORY_ROUTES_PROVIDER_ID,
    version: '0.2.0-candidate',
    displayName: 'Repository literal routes',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'endpoint'],
      relationKinds: ['exposes'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['source.literal-route'],
      allowedClaims: ['observed'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: MAX_FACTS, maxInputBytes: 128 * 1024 * 1024 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: [
      'node-source',
      'python-source',
      'go-source',
      'java-source',
      'dotnet-source',
      'elixir-source',
      'kotlin-source',
    ],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) =>
        SUPPORTED_EXTENSIONS.has(extension(locator))
      );
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? [...manifest.supportedInputs] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const batches: GraphFactBatch[] = [];
      for await (const batch of streamRepositoryRouteBatches(
        manifest,
        { ...request, consumeSourceFileNativeCompact: false },
        providerOptions
      )) {
        batches.push(batch);
      }
      const receipt = batches[0];
      if (!receipt || receipt.facts.length > 0) {
        throw new Error('repository-routes-receipt');
      }
      const facts = batches.slice(1).flatMap((batch) => batch.facts);
      const processing = [
        ...new Map(
          batches
            .slice(1)
            .flatMap((batch) => batch.processing)
            .filter((entry) => entry.stage.id === 'literal-route-extraction')
            .map((entry) => [entry.input.locator, entry])
        ).values(),
      ].sort((left, right) => left.input.locator.localeCompare(right.input.locator));
      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeProviderCountBatchIdentity(manifest.id, receipt.inputs.length),
        scope: request.scope,
        inputs: receipt.inputs,
        facts,
        diagnostics: batches.slice(1).flatMap((batch) => batch.diagnostics),
        coverage: [
          { dimension: 'literal-routes', observed: facts.length },
          {
            dimension: 'literal-route-inputs',
            observed: batches
              .flatMap((batch) => batch.coverage)
              .filter((item) => item.dimension === 'literal-route-inputs')
              .reduce((sum, item) => sum + item.observed, 0),
            expected: receipt.inputs.length,
          },
        ],
        unknownZones: batches.slice(1).flatMap((batch) => batch.unknownZones),
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: processing.some((entry) => entry.outcome !== 'processed') ? 'partial' : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
    partitionStream: (request) =>
      streamRepositoryRouteBatches(manifest, request, providerOptions, {
        skipEmptyLocatorBatches: true,
      }),
  };
}
