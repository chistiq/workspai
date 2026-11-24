import type { GraphNativePort } from '../ports/index.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import {
  projectComposeRepositoryNative,
  type ComposeProjection,
} from './compose-topology-native.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../conformance/portable-identifier-codec.js';

import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderInput,
  type GraphProviderCollectionRequest,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../contracts/index.js';

export const COMPOSE_TOPOLOGY_PROVIDER_ID = 'workspai.graph.provider.compose-topology';

const MAX_COMPOSE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 250_000;

function composeInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => /(?:^|\/)(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/iu.test(input.locator))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createComposeTopologyProvider(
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
    id: COMPOSE_TOPOLOGY_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Docker Compose service topology',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'file', 'service', 'container', 'image'],
      relationKinds: ['contains', 'configured-by', 'depends-on', 'deployed-as', 'requires'],
      relationSemantics: ['structural', 'declarative'] as const,
      factFamilies: [
        'runtime.compose-service',
        'runtime.compose-configuration',
        'runtime.compose-dependency',
        'runtime.compose-container',
        'runtime.compose-image',
      ],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: MAX_FACTS, maxInputBytes: MAX_COMPOSE_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['docker-compose-yaml'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  async function collection(request: GraphProviderCollectionRequest, compactOnly: boolean) {
    if (request.signal?.aborted) throw new Error('Compose collection was cancelled.');
    const inputs = composeInputs(request.inputs);
    const facts: GraphWorkspaceFact[] = [];
    const diagnostics: GraphDiagnostic[] = [];
    const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
    const processing: GraphFactBatch['processing'][number][] = [];
    const sources: { input: GraphProviderInput; inputIndex: number; source: Uint8Array }[] = [];
    const readFailures = new Map<number, unknown>();
    let totalBytes = 0;
    for (const [inputIndex, input] of inputs.entries()) {
      try {
        const source = await request.readInput(input, {
          maxBytes: MAX_COMPOSE_BYTES,
          signal: request.signal,
        });
        if (source.byteLength > MAX_COMPOSE_BYTES - totalBytes)
          throw new Error('Compose repository input byte limit exceeded.');
        totalBytes += source.byteLength;
        sources.push({ input, inputIndex, source });
      } catch (error) {
        if (request.signal?.aborted) throw error;
        readFailures.set(inputIndex, error);
      }
    }
    const native = await loadNative();
    const projections = new Map<number, ComposeProjection>();
    let projectionFailure: unknown;
    if (sources.length) {
      try {
        if (!native) throw new Error('compose-native-unavailable');
        for (const projection of projectComposeRepositoryNative(native, sources, {
          scope: request.scope,
          providerId: manifest.id,
          providerVersion: manifest.version,
          remaining: MAX_FACTS,
        }))
          projections.set(projection.inputIndex, projection);
      } catch (error) {
        projectionFailure = error;
      }
    }
    for (const [inputIndex, input] of inputs.entries()) {
      let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
      const inputDiagnostics: GraphDiagnostic[] = [];
      try {
        if (readFailures.has(inputIndex)) throw readFailures.get(inputIndex);
        const projection = projections.get(inputIndex);
        if (!projection || !native) throw projectionFailure ?? new Error('Compose input missing.');
        if (!compactOnly) {
          for (const compact of projection.compacts) {
            for (const fact of materializeNativeCompactFacts(
              native,
              compact,
              input.locator,
              request.observedAt
            ))
              facts.push(fact);
          }
        }
        for (const [service, dependency] of projection.unresolved) {
          unknownZones.push({
            code: 'graph.compose-dependency-unresolved',
            scope: `${input.locator}#services/${service}/depends_on/${dependency}`,
            reason:
              'The dependency is not declared by any Compose document in the repository inventory.',
          });
        }
        if (projection.error) throw new Error(projection.error);
        for (const invalidService of projection.invalid) {
          unknownZones.push({
            code: 'graph.compose-service-definition-invalid',
            scope: `${input.locator}#services/${invalidService}`,
            reason: 'The Compose service definition is not a mapping.',
          });
          outcome = 'unsupported';
        }
      } catch (error) {
        const item: GraphDiagnostic = {
          code: 'graph.compose-document-invalid',
          severity: 'warning',
          path: input.locator,
          message: error instanceof Error ? error.message : 'Compose input could not be analyzed.',
        };
        diagnostics.push(item);
        inputDiagnostics.push(item);
        unknownZones.push({
          code: 'graph.compose-topology-unknown',
          scope: input.locator,
          reason: 'Compose topology could not be extracted within the safe parser boundary.',
        });
        outcome = 'failed';
      }
      processing.push({
        input: { locator: input.locator, digest: input.digest },
        provider: { id: manifest.id, version: manifest.version },
        stage: { id: 'compose-topology', version: manifest.version },
        outcome,
        ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
        diagnostics: inputDiagnostics,
      });
    }

    const batch = {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
      scope: request.scope,
      inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
      facts,
      diagnostics,
      coverage: [
        { dimension: 'compose-documents', observed: inputs.length, expected: inputs.length },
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
    return { batch, projections };
  }

  return {
    manifest,
    detect: (request) => ({
      contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      status: composeInputs(
        request.availableInputs.map((locator) => ({
          locator,
          mediaType: 'application/yaml',
          byteLength: 0,
          digest: { algorithm: 'sha256', value: '0'.repeat(64) },
        }))
      ).length
        ? 'applicable'
        : 'not-applicable',
      matchedInputs: request.availableInputs.some((locator) =>
        /(?:^|\/)(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/iu.test(locator)
      )
        ? ['docker-compose-yaml']
        : [],
      missingPermissions: [],
      diagnostics: [],
    }),
    collect: async (request) => (await collection(request, false)).batch,
    partitionStream: async function* (request) {
      if (!request.consumeObservedEdgeNativeCompact) {
        yield (await collection(request, false)).batch;
        return;
      }
      const { batch, projections } = await collection(request, true);
      yield {
        ...batch,
        facts: [],
        diagnostics: [],
        unknownZones: [],
        coverage: [{ dimension: 'compose-documents', observed: 0, expected: 0 }],
        status: 'complete',
        processing: batch.processing.map((entry) => ({
          ...entry,
          stage: { ...entry.stage, id: 'compose-topology-receipt' },
          outcome: 'processed',
          outputDigest: entry.input.digest,
          diagnostics: [],
        })),
      };
      for (const [index, input] of batch.inputs.entries()) {
        if (request.signal?.aborted) throw new Error('Compose collection was cancelled.');
        const compacts = projections.get(index)?.compacts ?? [];
        const processing = batch.processing[index]!;
        const diagnostics = processing.diagnostics;
        const unknownZones = batch.unknownZones.filter(
          (zone) => zone.scope === input.locator || zone.scope.startsWith(`${input.locator}#`)
        );
        for (const [subpartition, compact] of (compacts.length
          ? compacts
          : [undefined]
        ).entries()) {
          if (compact) noteNativeSourceEdges('projected', manifest.id, compact.factCount);
          yield {
            ...batch,
            batchId: encodeFactBatchIdentity(manifest.id, `${input.locator}\0${subpartition}`),
            semanticSubpartition: subpartition,
            inputs: [input],
            facts: [],
            ...(compact ? { nativeCompactBatch: compact } : {}),
            diagnostics: subpartition === 0 ? diagnostics : [],
            unknownZones: subpartition === 0 ? unknownZones : [],
            coverage: [
              {
                dimension: 'compose-documents',
                observed: subpartition === 0 ? 1 : 0,
                expected: subpartition === 0 ? 1 : 0,
              },
            ],
            processing: [processing],
            status:
              processing.outcome === 'processed' && unknownZones.length === 0
                ? 'complete'
                : 'partial',
          };
        }
      }
    },
  };
}
