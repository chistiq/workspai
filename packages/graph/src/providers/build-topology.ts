import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { selectBuildInputsNative, projectBuildTopologyNative } from './build-topology-native.js';
export const BUILD_TOPOLOGY_PROVIDER_ID = 'workspai.graph.provider.build-topology';
const MAX_BUILD_BYTES = 4 * 1024 * 1024,
  MAX_FACTS = 500_000;
export function createBuildTopologyProvider(
  options: { readonly loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
  const loadNative =
    options.loadNative ??
    (async () => {
      const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
      return loadNodeBundledGraphNativePort();
    });
  const requireNative = async () => {
    const native = await loadNative();
    if (!native?.sourcePipelineCommand) throw new Error('build-native-unavailable');
    return native;
  };
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: BUILD_TOPOLOGY_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'Bazel and CMake declared build topology',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'file', 'module'],
      relationKinds: ['contains', 'depends-on'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['build.target', 'build.configuration', 'build.dependency'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: MAX_FACTS, maxInputBytes: 128 * 1024 * 1024 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['bazel-declaration', 'cmake-declaration'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };
  async function* stream(request: GraphProviderCollectionRequest): AsyncGenerator<GraphFactBatch> {
    if (request.signal?.aborted) throw new Error('Build topology collection was cancelled.');
    const native = await requireNative();
    const ordered = [...request.inputs].sort((a, b) => a.locator.localeCompare(b.locator));
    const selected = selectBuildInputsNative(
      native,
      ordered.map((i) => i.locator)
    );
    const inputs = selected.map((s) => ordered[s.index]!);
    const base = {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      scope: request.scope,
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    } as const;
    yield {
      ...base,
      batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
      inputs: inputs.map((i) => ({ locator: i.locator, digest: i.digest })),
      facts: [],
      diagnostics: [],
      coverage: [
        { dimension: 'build-declaration', observed: inputs.length, expected: inputs.length },
      ],
      unknownZones: [],
      status: 'complete',
      processing: inputs.map((input) => ({
        input: { locator: input.locator, digest: input.digest },
        provider: base.provider,
        stage: { id: 'build-topology-receipt', version: manifest.version },
        outcome: 'processed' as const,
        outputDigest: input.digest,
        diagnostics: [],
      })),
    };
    let factCount = 0;
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Build topology collection was cancelled.');
      const diagnostics: GraphDiagnostic[] = [],
        unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
      let chunks: NonNullable<GraphFactBatch['nativeCompactBatch']>[] = [];
      try {
        request.pullTelemetry?.setPhase('build-read');
        const source = request.sharedSourceAnalysis
          ? await request.sharedSourceAnalysis.readStrictUtf8Text(request, input, {
              maxBytes: MAX_BUILD_BYTES,
            })
          : new TextDecoder('utf-8', { fatal: true }).decode(
              await request.readInput(input, { maxBytes: MAX_BUILD_BYTES, signal: request.signal })
            );
        request.pullTelemetry?.setPhase('build-project');
        const result = projectBuildTopologyNative(native, source, {
          input,
          inputIndex,
          scope: request.scope,
          providerId: manifest.id,
          providerVersion: manifest.version,
          remaining: MAX_FACTS - factCount,
        });
        chunks = result.chunks;
        factCount += result.factCount;
        if (result.truncated) throw new Error('Build topology fact limit exceeded.');
        if (result.dynamic) {
          unknownZones.push({
            code: 'graph.build-dependency-dynamic',
            scope: input.locator,
            reason: 'Computed build dependencies remain outside the static declaration profile.',
          });
          outcome = 'unsupported';
        }
      } catch (error) {
        if (request.signal?.aborted) throw error;
        const message =
          error instanceof Error
            ? error.message === 'strict-utf8-rejected'
              ? 'The encoded data was not valid for encoding utf-8'
              : error.message
            : 'The parser returned an unknown error.';
        diagnostics.push({
          code: 'graph.build-source-invalid',
          severity: 'warning',
          path: input.locator,
          message: `Build declaration could not be decoded or parsed within the admitted boundary. ${message}`,
        });
        unknownZones.push({
          code: 'graph.build-topology-unknown',
          scope: input.locator,
          reason: 'Build topology is unknown because the declaration was not admitted.',
        });
        outcome = 'failed';
      }
      const processing = {
        input: { locator: input.locator, digest: input.digest },
        provider: base.provider,
        stage: { id: 'build-topology', version: manifest.version },
        outcome,
        ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
        diagnostics,
      };
      const total = Math.max(1, chunks.length);
      for (let index = 0; index < total; index++) {
        const chunk = chunks[index],
          last = index === total - 1;
        const facts =
          chunk && !request.consumeObservedEdgeNativeCompact
            ? materializeNativeCompactFacts(native, chunk, input.locator, request.observedAt)
            : [];
        request.pullTelemetry?.setPhase('yield-batch');
        yield {
          ...base,
          batchId: encodeFactBatchIdentity(
            manifest.id,
            index === 0 ? input.locator : `${input.locator}\0${index}`
          ),
          ...(index > 0 ? { semanticSubpartition: index } : {}),
          inputs: [{ locator: input.locator, digest: input.digest }],
          facts,
          ...(chunk && request.consumeObservedEdgeNativeCompact
            ? { nativeCompactBatch: chunk }
            : {}),
          diagnostics: last ? diagnostics : [],
          coverage: [],
          unknownZones: last ? unknownZones : [],
          status: outcome === 'processed' ? 'complete' : 'partial',
          processing: [processing],
        };
      }
    }
  }
  return {
    manifest,
    detect: async (request) => {
      const native = await requireNative();
      const selected = selectBuildInputsNative(native, request.availableInputs);
      const kinds = new Set(selected.map((s) => s.kind));
      const matchedInputs = [
        ...(kinds.has(1) ? ['bazel-declaration'] : []),
        ...(kinds.has(2) ? ['cmake-declaration'] : []),
      ];
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: matchedInputs.length ? 'applicable' : 'not-applicable',
        matchedInputs,
        missingPermissions: [],
        diagnostics: [],
      };
    },
    partitionStream: stream,
    collect: async (request) => {
      const batches: GraphFactBatch[] = [];
      for await (const batch of stream({ ...request, consumeObservedEdgeNativeCompact: false }))
        batches.push(batch);
      const receipt = batches[0]!;
      const data = batches.slice(1);
      const processing = [
        ...new Map(data.flatMap((b) => b.processing).map((p) => [p.input.locator, p])).values(),
      ];
      return {
        ...receipt,
        facts: data.flatMap((b) => b.facts),
        diagnostics: data.flatMap((b) => b.diagnostics),
        unknownZones: data.flatMap((b) => b.unknownZones),
        processing,
        status: processing.some((p) => p.outcome !== 'processed') ? 'partial' : 'complete',
      };
    },
  };
}
