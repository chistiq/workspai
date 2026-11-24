import type { GraphNativePort } from '../ports/index.js';
import {
  detectSourceLanguageNative,
  projectSourceLanguageNative,
} from './source-language-compact-native.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../contracts/index.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../conformance/portable-identifier-codec.js';

export const SOURCE_LANGUAGE_PROVIDER_ID = 'workspai.graph.provider.source-language';

export function createSourceLanguageProvider(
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
    if (!native?.sourcePipelineCommand) throw new Error('source-language-native-unavailable');
    return native;
  };
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: SOURCE_LANGUAGE_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Source language inventory',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'language'],
      relationKinds: ['uses-language'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['source.language'],
      allowedClaims: ['observed'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 10_000 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['source-language'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  const runtime: GraphProviderRuntime = {
    manifest,
    detect: async (request) => {
      const applicable = detectSourceLanguageNative(await requireNative(), request.availableInputs);
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['source-language'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    partitionStream: async function* (request) {
      if (!request.consumeObservedEdgeNativeCompact) {
        const collected = (await runtime.collect(request)) as GraphFactBatch;
        yield { ...collected, facts: [] };
        if (collected.facts.length)
          yield {
            ...collected,
            batchId: encodeFactBatchIdentity(manifest.id, '.'),
            coverage: [],
            diagnostics: [],
            unknownZones: [],
            unsupportedZones: [],
            status: 'complete',
          };
        return;
      }
      if (request.signal?.aborted) throw new Error('Source language collection was cancelled.');
      const native = await requireNative();
      if (request.signal?.aborted) throw new Error('Source language collection was cancelled.');
      request.pullTelemetry?.setPhase('source-language-project');
      // Inventory order is the host locale contract; Rust filters and selects.
      const allInputs = [...request.inputs].sort((left, right) =>
        left.locator.localeCompare(right.locator)
      );
      const projected = projectSourceLanguageNative(native, {
        scope: request.scope,
        providerId: manifest.id,
        providerVersion: manifest.version,
        inputs: allInputs,
      });
      const inputs = projected.indices.map((index) => allInputs[index]!);
      request.pullTelemetry?.setPhase('yield-batch');
      const receipt = {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
        scope: request.scope,
        inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
        facts: [],
        diagnostics: [],
        coverage: [
          {
            dimension: 'source-language',
            observed: projected.chunks.length,
            expected: projected.chunks.length,
          },
        ],
        unknownZones: [],
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: 'complete',
        processing: inputs.map((input) => ({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'source-language', version: manifest.version },
          outcome: 'processed',
          outputDigest: input.digest,
          diagnostics: [],
        })),
      } satisfies GraphFactBatch;
      yield receipt;
      for (const { ownerIndex, compact } of projected.chunks) {
        const input = allInputs[ownerIndex]!;
        yield {
          ...receipt,
          batchId: encodeFactBatchIdentity(manifest.id, input.locator),
          inputs: [{ locator: input.locator, digest: input.digest }],
          coverage: [],
          nativeCompactBatch: compact,
          processing: [
            {
              input: { locator: input.locator, digest: input.digest },
              provider: receipt.provider,
              stage: { id: 'source-language', version: manifest.version },
              outcome: 'processed',
              outputDigest: input.digest,
              diagnostics: [],
            },
          ],
        };
      }
    },
    collect: async (request) => {
      // Deserialize the same Rust result; only attach host observation metadata.
      const facts: GraphWorkspaceFact[] = [];
      let receipt: GraphFactBatch | undefined;
      const native = await requireNative();
      if (!native.canonicalizeFactBatch)
        throw new Error('source-language-native-decoder-unavailable');
      for await (const batch of runtime.partitionStream!({
        ...request,
        consumeObservedEdgeNativeCompact: true,
      })) {
        if (!receipt) {
          receipt = batch;
          continue;
        }
        const compact = batch.nativeCompactBatch;
        if (!compact) throw new Error('source-language-materialization-missing');
        facts.push(
          ...materializeNativeCompactFacts(
            native,
            compact,
            batch.inputs[0]!.locator,
            request.observedAt
          )
        );
      }
      if (!receipt) throw new Error('source-language-materialization-receipt');
      return { ...receipt, facts } satisfies GraphFactBatch;
    },
  };
  return runtime;
}
