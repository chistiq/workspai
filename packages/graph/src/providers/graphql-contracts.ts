/** GraphQL contract provider; Rust owns scanning, identity and compact projection. */
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderInput,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { isGraphqlLocator } from './delivery-locators.js';
import { warning } from './provider-support.js';
import {
  parseGraphqlContractNative,
  projectGraphqlContractNative,
} from './graphql-contract-native.js';

export const GRAPHQL_CONTRACTS_PROVIDER_ID = 'workspai.graph.provider.graphql-contracts';
const MAX_BYTES = 4 * 1024 * 1024;

function graphqlInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => isGraphqlLocator(input.locator))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createGraphqlContractsProvider(
  options: {
    readonly native?: GraphNativePort;
    readonly loadNative?: () => Promise<GraphNativePort | undefined>;
  } = {}
): GraphProviderRuntime {
  const loadNative = options.native
    ? async () => options.native
    : (options.loadNative ??
      (async () => {
        const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
        return loadNodeBundledGraphNativePort();
      }));
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: GRAPHQL_CONTRACTS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'GraphQL schema and executable contracts',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'file', 'api', 'schema', 'symbol'],
      relationKinds: ['contains', 'exposes', 'defines', 'consumes'],
      relationSemantics: ['declarative', 'structural'] as const,
      factFamilies: ['contract.graphql-schema', 'contract.graphql-operation'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 250_000, maxInputBytes: MAX_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['graphql-contracts'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };
  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) => isGraphqlLocator(locator));
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['graphql-contracts'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const inputs = graphqlInputs(request.inputs);
      const facts: GraphFactBatch['facts'][number][] = [];
      const diagnostics: GraphDiagnostic[] = [];
      const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      const processing: GraphFactBatch['processing'][number][] = [];
      const native = await loadNative();
      if (!native?.sourcePipelineCommand || !native.canonicalizeFactBatch)
        throw new Error('graphql-native-unavailable');
      for (const [inputIndex, input] of inputs.entries()) {
        if (request.signal?.aborted) throw new Error('GraphQL collection was cancelled.');
        let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
        const inputDiagnostics: GraphDiagnostic[] = [];
        try {
          const source = await request.readInput(input, {
            maxBytes: MAX_BYTES,
            signal: request.signal,
          });
          const plan = parseGraphqlContractNative(native, source);
          const projected = projectGraphqlContractNative(native, plan, {
            locator: input.locator,
            scope: request.scope,
            providerId: manifest.id,
            providerVersion: manifest.version,
            digest: input.digest,
            inputIndex,
            remaining: manifest.limits.maxFacts - facts.length,
          });
          facts.push(
            ...materializeNativeCompactFacts(
              native,
              projected.compact,
              input.locator,
              request.observedAt
            )
          );
        } catch (error) {
          if (request.signal?.aborted) throw error;
          const failure = warning(
            'graph.graphql-invalid',
            input.locator,
            'GraphQL input could not be admitted as a portable contract surface.'
          );
          diagnostics.push(failure);
          inputDiagnostics.push(failure);
          unknownZones.push({
            code: 'graph.graphql-unreadable',
            scope: input.locator,
            reason: 'GraphQL topology remained unknown because the document could not be admitted.',
          });
          outcome = 'failed';
        }
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'graphql-contracts', version: manifest.version },
          outcome,
          ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
          diagnostics: inputDiagnostics,
        });
      }
      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
        scope: request.scope,
        inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
        facts,
        diagnostics,
        coverage: [
          { dimension: 'graphql-documents', observed: inputs.length, expected: inputs.length },
        ],
        unknownZones,
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status:
          processing.some((entry) => entry.outcome !== 'processed') || unknownZones.length > 0
            ? 'partial'
            : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
  };
}
