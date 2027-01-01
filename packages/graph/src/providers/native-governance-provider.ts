/** Native governance control adapter. No classifier/identity/fact projection in TS. */
import { Buffer } from 'node:buffer';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  type GraphFactBatch,
  type GraphProviderManifest,
  type GraphProviderRuntime,
  type GraphDiagnostic,
} from '../contracts/index.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import {
  packImportCommand,
  executeImportCommand,
  decodeEcmascriptImportsCompactResponse,
} from './ecmascript-imports-compact-native.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
export interface GovernanceControlProfile {
  readonly profile: 0 | 1;
  readonly stage: string;
  readonly supportedInput: string;
  readonly invalidCode: string;
  readonly invalidMessage: string;
  readonly unreadableCode: string;
  readonly unreadableReason: string;
  readonly truncatedCode: string;
  readonly truncatedReason: string;
}
export function selectGovernanceInputsNative(
  native: GraphNativePort,
  profile: 0 | 1 | 2,
  locators: readonly string[]
) {
  if (locators.length > 100_000) throw new Error('governance-input-budget');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 19, [profile, locators.length, ...locators])
  );
  if (bytes.length < 8 || Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'GSI1')
    throw new Error('governance-inventory-wire');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    count = v.getUint32(4, true);
  if (count > locators.length || bytes.length !== 8 + 4 * count)
    throw new Error('governance-inventory-count');
  const indices: number[] = [];
  let previous = -1;
  for (let n = 0; n < count; n++) {
    const i = v.getUint32(8 + 4 * n, true);
    if (i <= previous || i >= locators.length) throw new Error('governance-inventory-index');
    indices.push(i);
    previous = i;
  }
  return indices;
}
export function createNativeGovernanceProvider(
  manifest: GraphProviderManifest,
  policy: GovernanceControlProfile,
  options: { loadNative?: () => Promise<GraphNativePort | undefined> }
): GraphProviderRuntime {
  const load =
    options.loadNative ??
    (async () => {
      const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
      return loadNodeBundledGraphNativePort();
    });
  const requireNative = async () => {
    const native = await load();
    if (!native?.sourcePipelineCommand) throw new Error('governance-native-unavailable');
    return native;
  };
  async function* stream(request: GraphProviderCollectionRequest): AsyncGenerator<GraphFactBatch> {
    if (request.signal?.aborted) throw new Error('Governance collection was cancelled.');
    const native = await requireNative(),
      ordered = [...request.inputs].sort((a, b) => a.locator.localeCompare(b.locator));
    const indices = selectGovernanceInputsNative(
        native,
        policy.profile,
        ordered.map((i) => i.locator)
      ),
      inputs = indices.map((i) => ordered[i]!);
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
      coverage: [{ dimension: policy.stage, observed: inputs.length, expected: inputs.length }],
      unknownZones: [],
      status: 'complete',
      processing: inputs.map((input) => ({
        input: { locator: input.locator, digest: input.digest },
        provider: base.provider,
        stage: { id: policy.stage + '-receipt', version: manifest.version },
        outcome: 'processed' as const,
        outputDigest: input.digest,
        diagnostics: [],
      })),
    };
    let emitted = 0;
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Governance collection was cancelled.');
      const diagnostics: GraphDiagnostic[] = [],
        unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
      let compact: GraphFactBatch['nativeCompactBatch'];
      try {
        const bytes = await request.readInput(input, {
          maxBytes: 2 * 1024 * 1024,
          signal: request.signal,
        });
        if (bytes.length > 2 * 1024 * 1024) throw new Error('governance-input-bytes');
        const scope = canonicalizeGraphValue(request.scope),
          digest = canonicalizeGraphValue(input.digest);
        if (!scope.accepted || !digest.accepted) throw new Error('governance-native-context');
        const result = decodeEcmascriptImportsCompactResponse(
          executeImportCommand(
            native,
            packImportCommand(0, 20, [
              policy.profile,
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
          result.factCount > 1 ||
          (!result.truncated && result.factCount !== 1) ||
          (result.truncated && result.factCount !== 0)
        )
          throw new Error('governance-native-response');
        if (result.truncated) {
          outcome = 'omitted';
          unknownZones.push({
            code: policy.truncatedCode,
            scope: input.locator,
            reason: policy.truncatedReason,
          });
        } else {
          compact = result.chunks[0];
          emitted += result.factCount;
          if (request.consumeObservedEdgeNativeCompact)
            noteNativeSourceEdges('projected', manifest.id, result.factCount);
        }
      } catch (error) {
        if (request.signal?.aborted) throw error;
        diagnostics.push({
          code: policy.invalidCode,
          severity: 'warning',
          path: input.locator,
          message: policy.invalidMessage,
        });
        unknownZones.push({
          code: policy.unreadableCode,
          scope: input.locator,
          reason: policy.unreadableReason,
        });
        outcome = 'failed';
      }
      const processing = {
        input: { locator: input.locator, digest: input.digest },
        provider: base.provider,
        stage: { id: policy.stage, version: manifest.version },
        outcome,
        ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
        diagnostics,
      };
      yield {
        ...base,
        batchId: encodeFactBatchIdentity(manifest.id, input.locator),
        inputs: [{ locator: input.locator, digest: input.digest }],
        facts:
          compact && !request.consumeObservedEdgeNativeCompact
            ? materializeNativeCompactFacts(native, compact, input.locator, request.observedAt)
            : [],
        ...(compact && request.consumeObservedEdgeNativeCompact
          ? { nativeCompactBatch: compact }
          : {}),
        diagnostics,
        coverage: [],
        unknownZones,
        status: outcome === 'processed' ? 'complete' : 'partial',
        processing: [processing],
      };
    }
  }
  return {
    manifest,
    detect: async (request) => {
      const native = await requireNative();
      const indices = selectGovernanceInputsNative(native, policy.profile, request.availableInputs);
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: indices.length ? 'applicable' : 'not-applicable',
        matchedInputs: indices.length ? [policy.supportedInput] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    partitionStream: stream,
    collect: async (request) => {
      const batches: GraphFactBatch[] = [];
      for await (const b of stream({ ...request, consumeObservedEdgeNativeCompact: false }))
        batches.push(b);
      const receipt = batches[0]!,
        data = batches.slice(1),
        processing = data.flatMap((b) => b.processing);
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
