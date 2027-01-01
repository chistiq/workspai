import type { GraphNativePort } from '../ports/index.js';
import {
  projectSourceEntrypointNative,
  selectSourceEntrypointsNative,
} from './source-entrypoints-compact-native.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderInput,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../contracts/index.js';
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';

export const SOURCE_ENTRYPOINTS_PROVIDER_ID = 'workspai.graph.provider.source-entrypoints';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 100_000;
async function processSourceEntrypointInput(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  input: GraphProviderInput,
  inputIndex: number,
  native: GraphNativePort,
  directArtifact: boolean
): Promise<{
  readonly facts: GraphWorkspaceFact[];
  readonly nativeCompactBatch?: GraphFactBatch['nativeCompactBatch'];
  readonly processing: GraphFactBatch['processing'][number];
  readonly diagnostics: GraphDiagnostic[];
  readonly unknownZones: GraphFactBatch['unknownZones'][number][];
}> {
  const facts: GraphWorkspaceFact[] = [];
  let nativeCompactBatch: GraphFactBatch['nativeCompactBatch'];
  const diagnostics: GraphDiagnostic[] = [];
  const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
  let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
  const inputDiagnostics: GraphDiagnostic[] = [];
  try {
    request.pullTelemetry?.setPhase('entrypoint-read');
    const sourceText = directArtifact
      ? ''
      : request.sharedSourceAnalysis
        ? await request.sharedSourceAnalysis.readStrictUtf8Text(request, input, {
            maxBytes: MAX_SOURCE_BYTES,
          })
        : new TextDecoder('utf-8', { fatal: true }).decode(
            await request.readInput(input, { maxBytes: MAX_SOURCE_BYTES, signal: request.signal })
          );
    request.pullTelemetry?.setPhase('entrypoint-project');
    nativeCompactBatch = projectSourceEntrypointNative(native, sourceText, {
      input,
      inputIndex,
      scope: request.scope,
      providerId: manifest.id,
      providerVersion: manifest.version,
    });
    if (nativeCompactBatch && !request.consumeObservedEdgeNativeCompact) {
      facts.push(
        ...materializeNativeCompactFacts(
          native,
          nativeCompactBatch,
          input.locator,
          request.observedAt
        )
      );
      nativeCompactBatch = undefined;
    }
  } catch (error) {
    nativeCompactBatch = undefined;
    const item: GraphDiagnostic = {
      code: 'graph.entrypoint-source-invalid',
      severity: 'warning',
      path: input.locator,
      message:
        error instanceof Error
          ? error.message === 'strict-utf8-rejected'
            ? 'The encoded data was not valid for encoding utf-8'
            : error.message
          : 'Entrypoint source could not be analyzed.',
    };
    diagnostics.push(item);
    inputDiagnostics.push(item);
    unknownZones.push({
      code: 'graph.entrypoint-unknown',
      scope: input.locator,
      reason: 'Entrypoint status is unknown because the candidate source could not be read safely.',
    });
    outcome = 'failed';
  }
  return {
    facts,
    ...(nativeCompactBatch ? { nativeCompactBatch } : {}),
    processing: {
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: { id: 'source-entrypoint-detection', version: manifest.version },
      outcome,
      ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
      diagnostics: inputDiagnostics,
    },
    diagnostics,
    unknownZones,
  };
}

async function* streamSourceEntrypointBatches(
  manifest: {
    readonly id: string;
    readonly version: string;
  },
  request: GraphProviderCollectionRequest,
  options: {
    readonly skipEmptyLocatorBatches?: boolean;
    readonly loadNative?: () => Promise<GraphNativePort | undefined>;
  } = {}
): AsyncGenerator<GraphFactBatch> {
  if (request.signal?.aborted) throw new Error('Source entrypoint collection was cancelled.');
  const native = await options.loadNative?.();
  if (!native?.sourcePipelineCommand) throw new Error('entrypoint-native-unavailable');
  const ordered = [...request.inputs].sort((a, b) => a.locator.localeCompare(b.locator));
  const selected = selectSourceEntrypointsNative(
    native,
    ordered.map((input) => input.locator)
  );
  const inputs = selected.map(({ index }) => ordered[index]!);
  yield {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
    scope: request.scope,
    inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
    facts: [],
    diagnostics: [],
    coverage: [
      { dimension: 'entrypoint-candidates', observed: inputs.length, expected: inputs.length },
    ],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: inputs.map((input) => ({
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: { id: 'source-entrypoint-receipt', version: manifest.version },
      outcome: 'processed' as const,
      outputDigest: input.digest,
      diagnostics: [],
    })),
  };
  const skipEmpty = options.skipEmptyLocatorBatches === true;
  for (const [inputIndex, input] of inputs.entries()) {
    if (request.signal?.aborted) throw new Error('Source entrypoint collection was cancelled.');
    const processed = await processSourceEntrypointInput(
      manifest,
      request,
      input,
      inputIndex,
      native,
      selected[inputIndex]!.directArtifact
    );
    if (
      skipEmpty &&
      !processed.nativeCompactBatch &&
      processed.facts.length === 0 &&
      processed.diagnostics.length === 0 &&
      processed.unknownZones.length === 0
    ) {
      continue;
    }
    request.pullTelemetry?.setPhase('yield-batch');
    yield {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      batchId: encodeFactBatchIdentity(manifest.id, input.locator),
      scope: request.scope,
      inputs: [{ locator: input.locator, digest: input.digest }],
      facts: processed.facts,
      ...(processed.nativeCompactBatch ? { nativeCompactBatch: processed.nativeCompactBatch } : {}),
      diagnostics: processed.diagnostics,
      coverage: [],
      unknownZones: processed.unknownZones,
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: processed.processing.outcome === 'processed' ? 'complete' : 'partial',
      processing: [processed.processing],
    };
  }
}

export function createSourceEntrypointsProvider(
  options: { readonly loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
  const loadNative =
    options.loadNative ??
    (async () => {
      const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
      return loadNodeBundledGraphNativePort();
    });
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: SOURCE_ENTRYPOINTS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Cross-language source entrypoints',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'command'],
      relationKinds: ['declares'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['source.entrypoint'],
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
    supportedInputs: ['cross-language-source-entrypoints', 'matlab-application-artifacts'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: async (request) => {
      const native = await loadNative();
      if (!native?.sourcePipelineCommand) throw new Error('entrypoint-native-unavailable');
      const applicable = selectSourceEntrypointsNative(native, request.availableInputs).length > 0;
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
      for await (const batch of streamSourceEntrypointBatches(
        manifest,
        { ...request, consumeObservedEdgeNativeCompact: false },
        { loadNative }
      )) {
        batches.push(batch);
      }
      const receipt = batches[0];
      if (!receipt || receipt.facts.length > 0) {
        throw new Error('source-entrypoints-receipt');
      }
      const processing = batches
        .slice(1)
        .flatMap((batch) => batch.processing)
        .sort((left, right) => left.input.locator.localeCompare(right.input.locator));
      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeProviderCountBatchIdentity(manifest.id, receipt.inputs.length),
        scope: request.scope,
        inputs: receipt.inputs,
        facts: batches.slice(1).flatMap((batch) => batch.facts),
        diagnostics: batches.slice(1).flatMap((batch) => batch.diagnostics),
        coverage: receipt.coverage,
        unknownZones: batches.slice(1).flatMap((batch) => batch.unknownZones),
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: processing.some((entry) => entry.outcome !== 'processed') ? 'partial' : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
    partitionStream: (request) =>
      streamSourceEntrypointBatches(manifest, request, {
        loadNative,
        skipEmptyLocatorBatches: true,
      }),
  };
}
