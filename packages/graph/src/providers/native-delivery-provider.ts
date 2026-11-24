/** Delivery provider host control: Rust owns interpretation, identity and WGF projection. */
import {
  GRAPH_FACT_BATCH_CONTRACT,
  type GraphFactBatch,
  type GraphProviderInput,
  type GraphProviderManifest,
  type GraphProviderCollectionRequest,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
import { warning } from './provider-support.js';
export interface DeliveryProjectionContext {
  locator: string;
  scope: unknown;
  providerId: string;
  providerVersion: string;
  digest: { algorithm: string; value: string };
  inputDigest: unknown;
  inputIndex: number;
  remaining: number;
}
interface Policy {
  stage: string;
  coverage: string;
  processedCoverage?: boolean;
  invalidCode: string;
  invalidMessage: string;
  unreadableCode: string;
  unreadableReason: string;
  unsupported?: { code: string; reason: string };
}
export function nativeDeliveryCollection(
  manifest: GraphProviderManifest,
  loadNative: () => Promise<GraphNativePort | undefined>,
  select: (inputs: readonly GraphProviderInput[]) => GraphProviderInput[],
  project: (
    native: GraphNativePort,
    source: Uint8Array,
    context: DeliveryProjectionContext
  ) => {
    compact?: GraphFactBatch['nativeCompactBatch'];
    unsupported?: boolean;
  },
  policy: Policy
) {
  async function* stream(request: GraphProviderCollectionRequest): AsyncGenerator<GraphFactBatch> {
    if (request.signal?.aborted) throw new Error('Delivery collection was cancelled.');
    const native = await loadNative();
    if (
      !native?.sourcePipelineCommand ||
      (!request.consumeObservedEdgeNativeCompact && !native.canonicalizeFactBatch)
    )
      throw new Error(`${policy.stage}-native-unavailable`);
    const inputs = select(request.inputs);
    const base = {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      scope: request.scope,
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    } as const;
    yield {
      ...base,
      batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
      inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
      facts: [],
      diagnostics: [],
      // The first batch declares the coverage dimension; locator batches own
      // the observations and expectations so failures cannot be counted twice.
      coverage: [{ dimension: policy.coverage, observed: 0, expected: 0 }],
      unknownZones: [],
      unsupportedZones: [],
      status: 'complete',
      processing: inputs.map((input) => ({
        input: { locator: input.locator, digest: input.digest },
        provider: base.provider,
        stage: { id: `${policy.stage}-receipt`, version: manifest.version },
        outcome: 'processed',
        outputDigest: input.digest,
        diagnostics: [],
      })),
    };
    let emitted = 0;
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Delivery collection was cancelled.');
      const diagnostics: GraphFactBatch['diagnostics'][number][] = [];
      const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      const unsupportedZones: GraphFactBatch['unsupportedZones'][number][] = [];
      let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
      let compact: GraphFactBatch['nativeCompactBatch'];
      let facts: GraphFactBatch['facts'] = [];
      try {
        request.pullTelemetry?.setPhase('delivery-read');
        const source = await request.readInput(input, {
          maxBytes: 4 * 1024 * 1024,
          signal: request.signal,
        });
        if (request.signal?.aborted) throw new Error('Delivery collection was cancelled.');
        request.pullTelemetry?.setPhase('delivery-project');
        const result = project(native, source, {
          locator: input.locator,
          scope: request.scope,
          providerId: manifest.id,
          providerVersion: manifest.version,
          digest: input.digest,
          inputDigest: input.digest,
          inputIndex,
          remaining: manifest.limits.maxFacts - emitted,
        });
        compact = result.compact;
        if (compact && compact.factCount > manifest.limits.maxFacts - emitted)
          throw new Error('delivery-native-fact-limit');
        if (result.unsupported && policy.unsupported)
          unsupportedZones.push({
            ...policy.unsupported,
            scope: input.locator,
          });
        if (compact && !request.consumeObservedEdgeNativeCompact)
          facts = materializeNativeCompactFacts(native, compact, input.locator, request.observedAt);
        emitted += compact?.factCount ?? 0;
        if (compact && request.consumeObservedEdgeNativeCompact)
          noteNativeSourceEdges('projected', manifest.id, compact.factCount);
      } catch (error) {
        if (request.signal?.aborted) throw error;
        compact = undefined;
        facts = [];
        diagnostics.push(warning(policy.invalidCode, input.locator, policy.invalidMessage));
        unknownZones.push({
          code: policy.unreadableCode,
          scope: input.locator,
          reason: policy.unreadableReason,
        });
        outcome = 'failed';
      }
      yield {
        ...base,
        batchId: encodeFactBatchIdentity(manifest.id, input.locator),
        inputs: [{ locator: input.locator, digest: input.digest }],
        facts,
        ...(compact && request.consumeObservedEdgeNativeCompact
          ? { nativeCompactBatch: compact }
          : {}),
        diagnostics,
        unknownZones,
        unsupportedZones,
        coverage: [
          {
            dimension: policy.coverage,
            observed: policy.processedCoverage && outcome !== 'processed' ? 0 : 1,
            expected: 1,
          },
        ],
        status: outcome === 'processed' ? 'complete' : 'partial',
        processing: [
          {
            input: { locator: input.locator, digest: input.digest },
            provider: base.provider,
            stage: { id: policy.stage, version: manifest.version },
            outcome,
            ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
            diagnostics,
          },
        ],
      };
    }
  }
  return {
    partitionStream: stream,
    collect: async (request: GraphProviderCollectionRequest): Promise<GraphFactBatch> => {
      let receipt: GraphFactBatch | undefined;
      const batches: GraphFactBatch[] = [];
      for await (const batch of stream({ ...request, consumeObservedEdgeNativeCompact: false })) {
        if (!receipt) receipt = batch;
        else batches.push(batch);
      }
      if (!receipt) throw new Error('delivery-missing-receipt');
      return {
        ...receipt,
        facts: batches.flatMap((batch) => batch.facts),
        diagnostics: batches.flatMap((batch) => batch.diagnostics),
        unknownZones: batches.flatMap((batch) => batch.unknownZones),
        unsupportedZones: batches.flatMap((batch) => batch.unsupportedZones),
        processing: batches.flatMap((batch) => batch.processing),
        coverage: [
          {
            dimension: policy.coverage,
            observed: batches.reduce((sum, batch) => sum + (batch.coverage[0]?.observed ?? 0), 0),
            expected: batches.length,
          },
        ],
        status: batches.some((batch) => batch.status !== 'complete') ? 'partial' : 'complete',
      };
    },
  };
}
