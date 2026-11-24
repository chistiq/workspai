// Frozen old source.file implementation. Test-only; provider version relabeled for comparison.
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
  GRAPH_STANDARD_STRUCTURAL_EXTRACTOR_PROFILE,
} from '../../src/contracts/index.js';
import { appendReusedLocatorFacts } from '../../src/application/locator-fact-shards.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../../src/conformance/portable-identifier-codec.js';
import { graphUnsupportedObservation } from '../../src/domain/unknown-cause.js';
import type { GraphProviderCollectionRequest } from '../../src/contracts/provider.js';
import type { GraphNativePort } from '../../src/ports/index.js';
import { createObservedEdgeFact } from '../../src/providers/observed-edge-fact.js';
import { rustSourceFileProjectionEnabled } from '../../src/providers/rust-source-file-env.js';
import { isHostSuppliedGraphInputLocator } from '../../src/providers/scope-containment.js';
import { encodeSourceFileNativeInventoryChunks } from '../../src/providers/source-file-native-encode.js';
import {
  noteSourceFileEligibleInputs,
  noteSourceFileNativeProjection,
  noteSourceFileTypescriptProjection,
} from '../../src/providers/source-file-native-projection.js';

export const REPOSITORY_FILES_PROVIDER_ID = 'workspai.graph.provider.repository-files';

export interface RepositoryFilesProviderOptions {
  readonly loadNative?: () => Promise<GraphNativePort | undefined>;
}

const SUPPORTED_SOURCE_EXTENSIONS = new Set(
  GRAPH_STANDARD_STRUCTURAL_EXTRACTOR_PROFILE.languages.flatMap((profile) => profile.extensions)
);
const KNOWN_SOURCE_EXTENSIONS = new Set([
  ...SUPPORTED_SOURCE_EXTENSIONS,
  '.c',
  '.cc',
  '.clj',
  '.cljs',
  '.cpp',
  '.dart',
  '.ex',
  '.exs',
  '.fs',
  '.fsx',
  '.groovy',
  '.hs',
  '.kt',
  '.kts',
  '.lua',
  '.m',
  '.mlx',
  '.mlapp',
  '.p',
  '.mm',
  '.php',
  '.rb',
  '.scala',
  '.sol',
  '.swift',
  '.zig',
]);

function extension(locator: string): string {
  const basename = locator.slice(locator.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  return dot <= 0 ? '' : basename.slice(dot).toLowerCase();
}

function isKnownSourceExtension(value: string): boolean {
  // MEX modules are executable code surfaces even though their platform suffix
  // varies. MATLAB data, figures, toolboxes and installers remain artifacts,
  // not source-code coverage candidates.
  return KNOWN_SOURCE_EXTENSIONS.has(value) || /^\.mex[a-z0-9_]*$/u.test(value);
}

async function* streamRepositoryFileBatches(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  options: RepositoryFilesProviderOptions
): AsyncGenerator<GraphFactBatch> {
  // Compact-only emission requires an explicit consumer that can ingest WGF2
  // (kernel stream + compact). Flag alone is not enough — collect()/legacy
  // kernel must keep TS facts so source.file is never silently dropped.
  const nativeConsumer = request.consumeSourceFileNativeCompact === true;
  const nativeRequested = rustSourceFileProjectionEnabled();
  let native: GraphNativePort | undefined;
  if (nativeRequested && nativeConsumer) {
    native = options.loadNative ? await options.loadNative() : undefined;
    if (!native?.encodeSourceFileCompact) {
      throw new Error('source-file-native-encode-unavailable');
    }
  } else if (nativeRequested && !nativeConsumer) {
    // Requested but consumer cannot ingest compact-only: stay on TS facts.
    native = undefined;
  }

  if (!native) request.pullTelemetry?.setPhase('source-file-identity');
  const repository = native
    ? undefined
    : await request.resolveIdentity({
        namespace: 'workspai',
        kind: 'repository',
        relativeLocator: '.',
        caseSensitivity: 'sensitive',
        scope: request.scope,
      });
  if (repository && !repository.accepted) {
    throw new Error(`Repository identity failed: ${repository.issues[0]?.code ?? 'unknown'}`);
  }
  request.pullTelemetry?.setPhase('other');

  const inputs = request.inputs.filter(
    (input) => !input.locator.startsWith('.git/') && !isHostSuppliedGraphInputLocator(input.locator)
  );
  const recognizedCodeInputs = inputs.filter((input) =>
    isKnownSourceExtension(extension(input.locator))
  );
  const semanticallySupportedInputs = recognizedCodeInputs.filter((input) =>
    SUPPORTED_SOURCE_EXTENSIONS.has(extension(input.locator))
  );
  const unsupportedZones = inputs
    .filter((input) => {
      const sourceExtension = extension(input.locator);
      return (
        isKnownSourceExtension(sourceExtension) && !SUPPORTED_SOURCE_EXTENSIONS.has(sourceExtension)
      );
    })
    .map((input) =>
      graphUnsupportedObservation({
        code: 'graph.source-language-unsupported',
        scope: input.locator,
        reason: `Semantic extraction is not admitted for ${extension(input.locator)} inputs; inventory and provenance remain preserved.`,
        provider: REPOSITORY_FILES_PROVIDER_ID,
        stage: 'provider-collect',
        language: extension(input.locator).replace(/^\./u, ''),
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
        observed: semanticallySupportedInputs.length,
        expected: recognizedCodeInputs.length,
      },
    ],
    unknownZones: [],
    unsupportedZones,
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: unsupportedZones.length > 0 ? 'partial' : 'complete',
    processing,
  };

  if (native) {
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
          facts: [],
          diagnostics: [],
          coverage: [],
          unknownZones: [],
          unsupportedZones: [],
          redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
          status: 'complete',
          processing: [processing[start + offset]!],
          nativeCompactBatch: compact,
        };
      }
    }
    return;
  }

  for (const [index, input] of inputs.entries()) {
    if (request.signal?.aborted) throw new Error('Repository file collection was cancelled.');
    const facts: GraphWorkspaceFact[] = [];
    if (
      !appendReusedLocatorFacts(
        {
          providerId: REPOSITORY_FILES_PROVIDER_ID,
          locator: input.locator,
          inputDigest: input.digest.value,
          inputIndex: index,
        },
        '',
        facts,
        [],
        []
      )
    ) {
      noteSourceFileEligibleInputs(1);
      request.pullTelemetry?.setPhase('source-file-identity');
      const file = await request.resolveIdentity({
        namespace: 'workspai',
        kind: 'file',
        relativeLocator: input.locator,
        caseSensitivity: 'sensitive',
        scope: request.scope,
      });
      if (!file.accepted) {
        throw new Error(
          `File identity failed for ${input.locator}: ${file.issues[0]?.code ?? 'unknown'}`
        );
      }
      const factId = `fact:repository-file:${String(index).padStart(8, '0')}:${input.digest.value}`;
      const evidenceId = `evidence:repository-file:${String(index).padStart(8, '0')}`;
      if (!repository?.accepted) throw new Error('repository-file-identity-unavailable');
      request.pullTelemetry?.setPhase('source-file-project');
      facts.push(
        createObservedEdgeFact({
          factId,
          factType: 'source.file',
          subject: repository.value.reference,
          predicate: 'contains',
          object: file.value.reference,
          request,
          source: input,
          provider: { id: manifest.id, version: manifest.version },
          evidenceId,
          sourceKind: 'source-file',
          derivation: 'observed',
          authority: 'observed',
          confidence: 1,
        })
      );
      noteSourceFileTypescriptProjection(1);
    }
    request.pullTelemetry?.setPhase('yield-batch');
    yield {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      batchId: encodeFactBatchIdentity(manifest.id, input.locator),
      scope: request.scope,
      inputs: [{ locator: input.locator, digest: input.digest }],
      facts,
      diagnostics: [],
      coverage: [],
      unknownZones: [],
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: 'complete',
      processing: [
        {
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'repository-file-inventory', version: manifest.version },
          outcome: 'processed',
          outputDigest: input.digest,
          diagnostics: [],
        },
      ],
    };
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

export function createRepositoryFilesOracleProvider(
  options: RepositoryFilesProviderOptions = {}
): GraphProviderRuntime {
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
    detect: (request) => ({
      contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      status: request.availableInputs.some(
        (input) => !input.startsWith('.git/') && !isHostSuppliedGraphInputLocator(input)
      )
        ? 'applicable'
        : 'not-applicable',
      matchedInputs: request.availableInputs.some(
        (input) => !input.startsWith('.git/') && !isHostSuppliedGraphInputLocator(input)
      )
        ? ['repository-files']
        : [],
      missingPermissions: [],
      diagnostics: [],
    }),
    partitionStream: (request) => streamRepositoryFileBatches(manifest, request, options),
    collect: async (request) =>
      joinRepositoryFileBatches(streamRepositoryFileBatches(manifest, request, options)),
  };
}
