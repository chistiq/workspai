/** Rust owns OpenAPI/Swagger/AsyncAPI parsing, identity and compact fact projection. */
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
import { isOpenApiLocator } from './delivery-locators.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { warning } from './provider-support.js';
import {
  parseOpenApiContractNative,
  projectOpenApiContractNative,
} from './openapi-contract-native.js';

export const OPENAPI_CONTRACTS_PROVIDER_ID = 'workspai.graph.provider.openapi-contracts';
const MAX_BYTES = 4 * 1024 * 1024;

export function openApiEndpointIdentityLocator(
  title: string,
  method: string,
  route: string
): string {
  return `endpoints/${encodeURIComponent(title)}/${method}${route}`;
}
function contractInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => isOpenApiLocator(input.locator))
    .sort((a, b) => a.locator.localeCompare(b.locator));
}

export function createOpenApiContractsProvider(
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
    id: OPENAPI_CONTRACTS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'OpenAPI, Swagger and AsyncAPI contracts',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'service', 'api', 'endpoint', 'schema', 'event'],
      relationKinds: ['exposes', 'contains', 'declares', 'depends-on'],
      relationSemantics: ['declarative', 'structural'] as const,
      factFamilies: [
        'contract.openapi-api',
        'contract.openapi-endpoint',
        'contract.openapi-schema',
        'contract.asyncapi-event',
      ],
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
    supportedInputs: ['openapi-contracts'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) => isOpenApiLocator(locator));
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['openapi-contracts'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const inputs = contractInputs(request.inputs);
      const facts: GraphFactBatch['facts'][number][] = [];
      const diagnostics: GraphDiagnostic[] = [];
      const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      const processing: GraphFactBatch['processing'][number][] = [];
      const native = await loadNative();
      if (!native?.sourcePipelineCommand || !native.canonicalizeFactBatch)
        throw new Error('openapi-native-unavailable');
      for (const [inputIndex, input] of inputs.entries()) {
        if (request.signal?.aborted) throw new Error('OpenAPI collection was cancelled.');
        let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
        const inputDiagnostics: GraphDiagnostic[] = [];
        try {
          const source = await request.readInput(input, {
            maxBytes: MAX_BYTES,
            signal: request.signal,
          });
          const parsed = parseOpenApiContractNative(native, input.locator, source);
          const projected = projectOpenApiContractNative(native, parsed.plan, parsed.localeOrder, {
            locator: input.locator,
            scope: request.scope,
            providerId: manifest.id,
            providerVersion: manifest.version,
            digest: input.digest,
            inputIndex,
            remaining: manifest.limits.maxFacts - facts.length,
          });
          if (projected.compact)
            facts.push(
              ...materializeNativeCompactFacts(
                native,
                projected.compact,
                input.locator,
                request.observedAt
              )
            );
          if (projected.unsupported) {
            outcome = 'unsupported';
            unknownZones.push({
              code: 'graph.openapi-document-unrecognized',
              scope: input.locator,
              reason:
                'The file matched an OpenAPI locator but declared no OpenAPI, Swagger or AsyncAPI document.',
            });
          }
        } catch (error) {
          if (request.signal?.aborted) throw error;
          const failure = warning(
            'graph.openapi-invalid',
            input.locator,
            'OpenAPI input could not be admitted as a portable contract surface.'
          );
          diagnostics.push(failure);
          inputDiagnostics.push(failure);
          unknownZones.push({
            code: 'graph.openapi-unreadable',
            scope: input.locator,
            reason: 'OpenAPI topology remained unknown because the contract could not be admitted.',
          });
          outcome = 'failed';
        }
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'openapi-contracts', version: manifest.version },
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
          { dimension: 'openapi-documents', observed: inputs.length, expected: inputs.length },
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
