/** Inventory control and transport. Rust owns surface classification, IDs and WGF. */
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  type GraphFactBatch,
  type GraphProviderManifest,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';
import type { GraphNativePort } from '../ports/index.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import { selectGovernanceInputsNative } from './native-governance-provider.js';
import {
  executeImportCommand,
  packImportCommand,
  decodeEcmascriptImportsCompactResponse,
} from './ecmascript-imports-compact-native.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
export function createNativeRepositorySurfacesProvider(
  manifest: GraphProviderManifest,
  options: { loadNative?: () => Promise<GraphNativePort | undefined> }
): GraphProviderRuntime {
  const load =
    options.loadNative ??
    (async () => (await import('../adapters/node/index.js')).loadNodeBundledGraphNativePort());
  const requireNative = async () => {
    const port = await load();
    if (!port?.sourcePipelineCommand) throw new Error('repository-surfaces-native-unavailable');
    return port;
  };
  async function* stream(request: GraphProviderCollectionRequest): AsyncGenerator<GraphFactBatch> {
    if (request.signal?.aborted) throw new Error('Repository surface collection was cancelled.');
    const native = await requireNative();
    const ordered = [...request.inputs].sort((a, b) => a.locator.localeCompare(b.locator));
    const inputs = selectGovernanceInputsNative(
      native,
      2,
      ordered.map((i) => i.locator)
    ).map((i) => ordered[i]!);
    const scope = canonicalizeGraphValue(request.scope);
    if (!scope.accepted) throw new Error('repository-surfaces-native-context');
    const base = {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      scope: request.scope,
      diagnostics: [],
      unknownZones: [],
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: 'complete',
    } as const;
    const processing = inputs.map((input) => ({
      input: { locator: input.locator, digest: input.digest },
      provider: base.provider,
      stage: { id: 'repository-surface-classification', version: manifest.version },
      outcome: 'processed' as const,
      outputDigest: input.digest,
      diagnostics: [],
    }));
    yield {
      ...base,
      batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
      inputs: inputs.map((i) => ({ locator: i.locator, digest: i.digest })),
      facts: [],
      coverage: [
        { dimension: 'repository-surfaces', observed: inputs.length, expected: inputs.length },
      ],
      processing,
    };
    let emitted = 0;
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Repository surface collection was cancelled.');
      const digest = canonicalizeGraphValue(input.digest);
      if (!digest.accepted) throw new Error('repository-surfaces-native-context');
      request.pullTelemetry?.setPhase('fact-project');
      const result = decodeEcmascriptImportsCompactResponse(
        executeImportCommand(
          native,
          packImportCommand(0, 20, [
            2,
            input.locator,
            scope.value,
            manifest.id,
            manifest.version,
            input.digest.algorithm,
            input.digest.value,
            digest.value,
            inputIndex,
            manifest.limits.maxFacts - emitted,
          ])
        )
      );
      if (
        result.identityFailed ||
        result.unresolved ||
        result.unsupported ||
        result.truncated ||
        result.factCount < 1 ||
        result.factCount > 5 ||
        result.chunks.length !== 1
      )
        throw new Error('repository-surfaces-native-response');
      emitted += result.factCount;
      if (request.consumeObservedEdgeNativeCompact)
        noteNativeSourceEdges('projected', manifest.id, result.factCount);
      {
        const compact = result.chunks[0]!;
        if (compact.factCount !== result.factCount)
          throw new Error('repository-surfaces-native-response');
        request.pullTelemetry?.setPhase('yield-batch');
        yield {
          ...base,
          batchId: encodeFactBatchIdentity(manifest.id, input.locator),
          inputs: [{ locator: input.locator, digest: input.digest }],
          facts: request.consumeObservedEdgeNativeCompact
            ? []
            : materializeNativeCompactFacts(native, compact, input.locator, request.observedAt),
          ...(request.consumeObservedEdgeNativeCompact ? { nativeCompactBatch: compact } : {}),
          coverage: [],
          processing: [processing[inputIndex]!],
        };
      }
    }
  }
  return {
    manifest,
    detect: async (request) => {
      const native = await requireNative();
      const indices = selectGovernanceInputsNative(native, 2, request.availableInputs);
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: indices.length ? 'applicable' : 'not-applicable',
        matchedInputs: indices.length ? [...manifest.supportedInputs] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    partitionStream: stream,
    collect: async (request) => {
      const batches: GraphFactBatch[] = [];
      for await (const b of stream({ ...request, consumeObservedEdgeNativeCompact: false }))
        batches.push(b);
      const [receipt, ...data] = batches;
      const byLocator = new Map(data.flatMap((b) => b.processing).map((p) => [p.input.locator, p]));
      return {
        ...receipt!,
        facts: data.flatMap((b) => b.facts),
        processing: [...byLocator.values()],
      };
    },
  };
}
