import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { selectRepositoryInventoryNative } from './repository-inventory-native.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../contracts/index.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import { graphUnsupportedObservation } from '../domain/unknown-cause.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';
import type { GraphNativePort } from '../ports/index.js';
import { encodeSourceFileNativeInventoryChunks } from './source-file-native-encode.js';
import {
  noteSourceFileEligibleInputs,
  noteSourceFileNativeProjection,
} from './source-file-native-projection.js';

export const REPOSITORY_FILES_PROVIDER_ID = 'workspai.graph.provider.repository-files';

export interface RepositoryFilesProviderOptions {
  readonly loadNative?: () => Promise<GraphNativePort | undefined>;
}

async function requireRepositoryNative(
  options: RepositoryFilesProviderOptions
): Promise<GraphNativePort> {
  const native = await options.loadNative?.();
  if (!native?.encodeSourceFileCompact || !native.sourcePipelineCommand)
    throw new Error('source-file-native-encode-unavailable');
  return native;
}

async function* streamRepositoryFileBatches(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  options: RepositoryFilesProviderOptions
): AsyncGenerator<GraphFactBatch> {
  const nativeConsumer = request.consumeSourceFileNativeCompact === true;
  const native = await requireRepositoryNative(options);
  const inventory = selectRepositoryInventoryNative(
    native,
    request.inputs.map((input) => input.locator)
  );
  const inputs = inventory.rows.map((row) => request.inputs[row.index]!);
  const unsupportedZones = inventory.rows
    .filter((row) => row.known && !row.supported)
    .map((row) =>
      graphUnsupportedObservation({
        code: 'graph.source-language-unsupported',
        scope: request.inputs[row.index]!.locator,
        reason: `Semantic extraction is not admitted for ${row.extension} inputs; inventory and provenance remain preserved.`,
        provider: REPOSITORY_FILES_PROVIDER_ID,
        stage: 'provider-collect',
        language: row.extension.slice(1),
      })
    );
  const processing = inputs.map((input) => ({
    input: { locator: input.locator, digest: input.digest },
    provider: { id: manifest.id, version: manifest.version },
    stage: { id: 'repository-file-inventory', version: manifest.version },
    outcome: 'processed' as const,
    outputDigest: input.digest,
    diagnostics: [],
  }));
  yield {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
    scope: request.scope,
    inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
    facts: [],
    diagnostics: [],
    coverage: [
      {
        dimension: 'repository-files',
        observed: inputs.length,
        expected: inputs.length,
      },
      {
        dimension: 'recognized-code-semantic-depth',
        observed: inventory.supported,
        expected: inventory.recognized,
      },
    ],
    unknownZones: [],
    unsupportedZones,
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: unsupportedZones.length > 0 ? 'partial' : 'complete',
    processing,
  };

  // Bound projection, admission and transport together. The Rust request uses
  // original inventory indices, so fact/evidence membership is unchanged.
  const chunkSize = 128;
  for (let start = 0; start < inputs.length; start += chunkSize) {
    if (request.signal?.aborted) throw new Error('Repository file collection was cancelled.');
    const chunk = inputs.slice(start, start + chunkSize);
    noteSourceFileEligibleInputs(chunk.length);
    request.pullTelemetry?.setPhase('source-file-project');
    const partitions = encodeSourceFileNativeInventoryChunks(native, {
      scope: request.scope,
      providerId: manifest.id,
      providerVersion: manifest.version,
      rows: chunk.map((input, offset) => ({ inputIndex: start + offset, input })),
    });
    noteSourceFileNativeProjection(
      chunk.length,
      partitions.reduce((total, batch) => total + batch.bytes.byteLength, 0)
    );
    for (const [offset, compact] of partitions.entries()) {
      if (request.signal?.aborted) throw new Error('Repository file collection was cancelled.');
      const input = chunk[offset]!;
      request.pullTelemetry?.setPhase('yield-batch');
      yield {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeFactBatchIdentity(manifest.id, input.locator),
        scope: request.scope,
        inputs: [{ locator: input.locator, digest: input.digest }],
        facts: nativeConsumer
          ? []
          : materializeNativeCompactFacts(native, compact, input.locator, request.observedAt),
        diagnostics: [],
        coverage: [],
        unknownZones: [],
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: 'complete',
        processing: [processing[start + offset]!],
        ...(nativeConsumer ? { nativeCompactBatch: compact } : {}),
      };
    }
  }
}

async function joinRepositoryFileBatches(
  batches: AsyncIterable<GraphFactBatch>
): Promise<GraphFactBatch> {
  let receipt: GraphFactBatch | undefined;
  const inputs: GraphFactBatch['inputs'][number][] = [];
  const facts: GraphWorkspaceFact[] = [];
  const processing: GraphFactBatch['processing'][number][] = [];
  for await (const batch of batches) {
    if (batch.nativeCompactBatch) {
      throw new Error(
        'repository-files collect cannot materialize nativeCompactBatch; use partitionStream with consumeSourceFileNativeCompact'
      );
    }
    if (batch.facts.length === 0 && batch.coverage.length > 0) {
      receipt = batch;
      continue;
    }
    inputs.push(...batch.inputs);
    facts.push(...batch.facts);
    processing.push(...batch.processing);
  }
  if (!receipt) throw new Error('repository-files stream did not emit a receipt');
  return {
    ...receipt,
    inputs,
    facts,
    processing,
  };
}

export function createRepositoryFilesProvider(
  options: RepositoryFilesProviderOptions = {}
): GraphProviderRuntime {
  const resolvedOptions: RepositoryFilesProviderOptions = {
    loadNative:
      options.loadNative ??
      (async () => {
        const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
        return loadNodeBundledGraphNativePort();
      }),
  };
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: REPOSITORY_FILES_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'Repository files',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'file'],
      relationKinds: ['contains'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['source.file'],
      allowedClaims: ['observed'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 100_000 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['repository-files'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: async (request) => {
      const native = await requireRepositoryNative(resolvedOptions);
      const applicable =
        selectRepositoryInventoryNative(native, request.availableInputs).rows.length > 0;
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['repository-files'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    partitionStream: (request) => streamRepositoryFileBatches(manifest, request, resolvedOptions),
    collect: async (request) =>
      joinRepositoryFileBatches(
        streamRepositoryFileBatches(
          manifest,
          { ...request, consumeSourceFileNativeCompact: false },
          resolvedOptions
        )
      ),
  };
}
