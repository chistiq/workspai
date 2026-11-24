import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../contracts/index.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';
import { isHostSuppliedGraphInputLocator } from './scope-containment.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import type { GraphNativePort } from '../ports/index.js';
import { projectCodeownersNative } from './codeowners-native.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';

export const CODEOWNERS_PROVIDER_ID = 'workspai.graph.provider.codeowners';

const CODEOWNERS_LOCATORS = new Set(['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']);
const MAX_CODEOWNERS_BYTES = 2 * 1024 * 1024;
const MAX_FACTS = 250_000;

function isCodeowners(locator: string): boolean {
  return CODEOWNERS_LOCATORS.has(locator);
}

function factBatch(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  input: GraphFactBatch['inputs'][number],
  processing: GraphFactBatch['processing'][number],
  compact: NonNullable<GraphFactBatch['nativeCompactBatch']>,
  subpartition: number,
  native: GraphNativePort
): GraphFactBatch {
  return {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeFactBatchIdentity(manifest.id, `${input.locator}\0${subpartition}`),
    scope: request.scope,
    inputs: [input],
    facts: request.consumeObservedEdgeNativeCompact
      ? []
      : materializeNativeCompactFacts(native, compact, input.locator, request.observedAt),
    ...(request.consumeObservedEdgeNativeCompact ? { nativeCompactBatch: compact } : {}),
    diagnostics: [],
    coverage: [],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [processing],
    semanticSubpartition: subpartition,
  };
}

async function* streamCodeownersBatches(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  loadNative: () => Promise<GraphNativePort | undefined>
): AsyncGenerator<GraphFactBatch> {
  const inputs = request.inputs.filter((input) => isCodeowners(input.locator));
  const candidateFiles = request.inputs
    .filter(
      (input) => !isCodeowners(input.locator) && !isHostSuppliedGraphInputLocator(input.locator)
    )
    .sort((left, right) => left.locator.localeCompare(right.locator));
  const diagnostics: GraphDiagnostic[] = [];
  const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
  const processing: GraphFactBatch['processing'][number][] = [];
  const parsed: {
    readonly input: (typeof inputs)[number];
    readonly chunks: readonly NonNullable<GraphFactBatch['nativeCompactBatch']>[];
    readonly outcome: GraphFactBatch['processing'][number]['outcome'];
  }[] = [];
  const native = await loadNative();
  if (!native?.sourcePipelineCommand) throw new Error('codeowners-native-unavailable');

  const candidateLocators = candidateFiles.map((file) => file.locator);
  let produced = 0;
  for (const [inputIndex, input] of inputs.entries()) {
    let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
    const inputDiagnostics: GraphDiagnostic[] = [];
    let chunks: readonly NonNullable<GraphFactBatch['nativeCompactBatch']>[] = [];
    try {
      const bytes = await request.readInput(input, {
        maxBytes: MAX_CODEOWNERS_BYTES,
        signal: request.signal,
      });
      const decoded = projectCodeownersNative(native, bytes, candidateLocators, {
        locator: input.locator,
        scope: request.scope,
        providerId: manifest.id,
        providerVersion: manifest.version,
        digest: input.digest,
        inputIndex,
        remaining: MAX_FACTS - produced,
      });
      chunks = decoded.chunks;
      produced += decoded.factCount;
      for (const line of decoded.invalidLines) {
        unknownZones.push({
          code: 'graph.codeowners-rule-invalid',
          scope: `${input.locator}#L${line}`,
          reason: 'The CODEOWNERS rule could not be represented by the portable matcher.',
        });
        outcome = 'unsupported';
      }
    } catch (error) {
      const item: GraphDiagnostic = {
        code: 'graph.codeowners-document-invalid',
        severity: 'warning',
        path: input.locator,
        message: error instanceof Error ? error.message : 'CODEOWNERS could not be analyzed.',
      };
      diagnostics.push(item);
      inputDiagnostics.push(item);
      unknownZones.push({
        code: 'graph.codeowners-ownership-unknown',
        scope: input.locator,
        reason: 'Repository ownership could not be extracted within the admitted boundary.',
      });
      outcome = 'failed';
      chunks = [];
    }
    processing.push({
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: { id: 'codeowners-matching', version: manifest.version },
      outcome,
      ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
      diagnostics: inputDiagnostics,
    });
    parsed.push({ input, chunks, outcome });
  }

  yield {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
    scope: request.scope,
    inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
    facts: [],
    diagnostics,
    coverage: [
      {
        dimension: 'codeowners-files',
        observed: processing.filter((entry) => entry.outcome === 'processed').length,
        expected: inputs.length,
      },
    ],
    unknownZones,
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: processing.some((entry) => entry.outcome !== 'processed') ? 'partial' : 'complete',
    processing,
  };

  for (const [inputIndex, entry] of parsed.entries()) {
    if (entry.outcome === 'failed') continue;
    const inputRecord = processing[inputIndex];
    if (!inputRecord) continue;
    for (const [subpartition, compact] of entry.chunks.entries()) {
      if (request.signal?.aborted) throw new Error('CODEOWNERS collection was cancelled.');
      if (request.consumeObservedEdgeNativeCompact)
        noteNativeSourceEdges('projected', manifest.id, compact.factCount);
      yield factBatch(
        manifest,
        request,
        { locator: entry.input.locator, digest: entry.input.digest },
        inputRecord,
        compact,
        subpartition,
        native
      );
    }
  }
}

async function joinCodeownersBatches(
  batches: AsyncIterable<GraphFactBatch>
): Promise<GraphFactBatch> {
  let receipt: GraphFactBatch | undefined;
  const facts: GraphWorkspaceFact[] = [];
  for await (const batch of batches) {
    if (batch.facts.length === 0 && batch.coverage.length > 0) {
      receipt = batch;
      continue;
    }
    facts.push(...batch.facts);
  }
  if (!receipt) throw new Error('codeowners stream did not emit a receipt');
  return { ...receipt, facts };
}

export function createCodeownersProvider(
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
    id: CODEOWNERS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'CODEOWNERS file ownership',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'owner', 'team'],
      relationKinds: ['owned-by', 'reviewed-by'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['ownership.codeowners'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: MAX_FACTS, maxInputBytes: MAX_CODEOWNERS_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['github-codeowners'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => ({
      contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      status: request.availableInputs.some(isCodeowners) ? 'applicable' : 'not-applicable',
      matchedInputs: request.availableInputs.some(isCodeowners) ? ['github-codeowners'] : [],
      missingPermissions: [],
      diagnostics: [],
    }),
    partitionStream: (request) => streamCodeownersBatches(manifest, request, loadNative),
    collect: (request) =>
      joinCodeownersBatches(
        streamCodeownersBatches(
          manifest,
          {
            ...request,
            consumeObservedEdgeNativeCompact: false,
          },
          loadNative
        )
      ),
  };
}
