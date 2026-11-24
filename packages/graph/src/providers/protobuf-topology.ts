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
import type { GraphNativePort } from '../ports/index.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { projectProtobufDocumentNative } from './protobuf-topology-native.js';

export const PROTOBUF_TOPOLOGY_PROVIDER_ID = 'workspai.graph.provider.protobuf-topology';

const MAX_PROTO_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 500_000;

function protoInputs(inputs: readonly GraphProviderInput[]) {
  return inputs
    .filter((input) => input.locator.toLowerCase().endsWith('.proto'))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

function diagnostic(path: string): GraphDiagnostic {
  return {
    code: 'graph.protobuf-source-invalid',
    severity: 'warning',
    path,
    message: 'Protobuf source could not be decoded or parsed within the admitted boundary.',
  };
}

export function createProtobufTopologyProvider(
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
    id: PROTOBUF_TOPOLOGY_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Protobuf service and contract topology',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'contract', 'service', 'endpoint', 'schema'],
      relationKinds: ['declares', 'contains', 'requires', 'implements', 'exposes'],
      relationSemantics: ['declarative', 'structural'] as const,
      factFamilies: [
        'contract.protobuf',
        'contract.protobuf-import',
        'contract.protobuf-schema',
        'contract.protobuf-service',
        'contract.protobuf-rpc',
      ],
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
    supportedInputs: ['protobuf-source'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) =>
        locator.toLowerCase().endsWith('.proto')
      );
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['protobuf-source'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const native = await loadNative();
      const inputs = protoInputs(request.inputs);
      const facts: GraphWorkspaceFact[] = [];
      const diagnostics: GraphDiagnostic[] = [];
      const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      const processing: GraphFactBatch['processing'][number][] = [];
      for (const [inputIndex, input] of inputs.entries()) {
        const inputDiagnostics: GraphDiagnostic[] = [];
        let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
        try {
          if (!native) throw new Error('protobuf-native-unavailable');
          const source = await request.readInput(input, {
            maxBytes: MAX_PROTO_BYTES,
            signal: request.signal,
          });
          const projection = projectProtobufDocumentNative(native, source, {
            locator: input.locator,
            scope: request.scope,
            providerId: manifest.id,
            providerVersion: manifest.version,
            digest: input.digest,
            inputIndex,
            remaining: MAX_FACTS - facts.length,
          });
          const materialized = materializeNativeCompactFacts(
            native,
            projection.compact,
            input.locator,
            request.observedAt
          );
          for (const fact of materialized) {
            if (facts.length >= MAX_FACTS) throw new Error('protobuf-fact-limit');
            facts.push(fact);
          }
        } catch (error) {
          const failure = {
            ...diagnostic(input.locator),
            message: `${diagnostic(input.locator).message} ${
              error instanceof Error ? error.message : 'The parser returned an unknown error.'
            }`,
          };
          diagnostics.push(failure);
          inputDiagnostics.push(failure);
          unknownZones.push({
            code: 'graph.protobuf-topology-unknown',
            scope: input.locator,
            reason: 'Protobuf declarations are unknown because the source was not admitted.',
          });
          outcome = 'failed';
        }
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'protobuf-topology', version: manifest.version },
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
          { dimension: 'protobuf-source', observed: inputs.length, expected: inputs.length },
        ],
        unknownZones,
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: processing.some((entry) => entry.outcome !== 'processed') ? 'partial' : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
  };
}
