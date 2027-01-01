/** Rust-only source analysis, indexes, binding, identity and projection.
 * Host owns request control, I/O, wire transport and materialized API ordering.
 */
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphProviderCollectionRequest,
  type GraphProviderInput,
  type GraphProviderRuntime,
  type GraphUnknownZone,
  type GraphWorkspaceFact,
  type GraphStructuralLanguage,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import { SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT } from './source-file-syntax.js';
import { collectSourceDeclarationsViaPipeline } from './source-declarations-pipeline.js';
import { selectImportInventoryNative } from './import-inventory-native.js';
export const SOURCE_DECLARATIONS_PROVIDER_ID = 'workspai.graph.provider.source-declarations';
// Bump: mandatory native execution, request-bound sampling and read admission.
export const GRAPH_SOURCE_DECLARATIONS_PROVIDER_VERSION = '0.1.4-candidate' as const;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 500_000;
export const MAX_SYMBOLS_PER_FILE = SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT;
export const MAX_CALLS_PER_SYMBOL = 512;
export interface GraphSourceDeclarationProviderOptions {
  readonly native?: GraphNativePort;
  readonly loadNative?: () => Promise<GraphNativePort | undefined>;
}

interface SourceDeclarationCoverageMetrics {
  eligible: number;
  inputs: number;
  discoveredAuthoredSymbols: number;
  discoveredGeneratedSymbols: number;
  indexedGeneratedSymbols: number;
  emittedGeneratedSymbols: number;
  discoveredCalls: number;
  materializedCalls: number;
  callAmbiguousZones: number;
  callUnresolvedZones: number;
  examinedCallsFromArtifacts: number;
  materializedDeclarationFacts: number;
  scanExternal: number;
  scanExcluded: number;
  scanTruncated: number;
}

interface SourceDeclarationStreamState {
  readonly generatedLocators: Set<string>;
  coverage: SourceDeclarationCoverageMetrics;
  /**
   * Fact-free accounting envelopes deferred from the hot yield path.
   * Only retained when `retainDeferredAccounting` is true (`collect`);
   * `partitionStream` skips them entirely (native already discards empties).
   */
  readonly deferredAccountingBatches: GraphFactBatch[];
  readonly retainDeferredAccounting: boolean;
}

function createSourceDeclarationStreamState(
  retainDeferredAccounting = false
): SourceDeclarationStreamState {
  return {
    generatedLocators: new Set(),
    deferredAccountingBatches: [],
    retainDeferredAccounting,
    coverage: {
      eligible: 0,
      inputs: 0,
      discoveredAuthoredSymbols: 0,
      discoveredGeneratedSymbols: 0,
      indexedGeneratedSymbols: 0,
      emittedGeneratedSymbols: 0,
      discoveredCalls: 0,
      materializedCalls: 0,
      callAmbiguousZones: 0,
      callUnresolvedZones: 0,
      examinedCallsFromArtifacts: 0,
      materializedDeclarationFacts: 0,
      scanExternal: 0,
      scanExcluded: 0,
      scanTruncated: 0,
    },
  };
}

function assertUniqueInputLocators(inputs: readonly GraphProviderInput[]): void {
  const seen = new Set<string>();
  for (const input of inputs) {
    if (seen.has(input.locator)) throw new Error('graph.provider-input-locator-duplicate');
    seen.add(input.locator);
  }
}

function legacyCollectedFactRank(
  fact: GraphWorkspaceFact,
  generatedLocators: ReadonlySet<string>
): number {
  const locator = fact.evidence[0]?.relativeLocator ?? '';
  if (fact.factType === 'source.export') return 1;
  if (fact.factType === 'source.call') return 2;
  if (fact.factType === 'source.declaration' && generatedLocators.has(locator)) return 3;
  if (fact.factType === 'source.declaration') return 0;
  return 4;
}

function orderCollectedDeclarationFacts(
  facts: readonly GraphWorkspaceFact[],
  generatedLocators: ReadonlySet<string>
): GraphWorkspaceFact[] {
  return [...facts].sort((left, right) => {
    const rankLeft = legacyCollectedFactRank(left, generatedLocators);
    const rankRight = legacyCollectedFactRank(right, generatedLocators);
    if (rankLeft !== rankRight) return rankLeft - rankRight;
    return left.factId.localeCompare(right.factId);
  });
}

async function joinSourceDeclarationBatches(
  manifest: {
    readonly id: string;
    readonly version: string;
    readonly limits: { readonly maxFacts: number };
  },
  request: GraphProviderCollectionRequest,
  batches: AsyncIterable<GraphFactBatch>,
  streamState: SourceDeclarationStreamState
): Promise<GraphFactBatch> {
  const collected: GraphFactBatch[] = [];
  for await (const batch of batches) collected.push(batch);
  const receipt = collected[0];
  if (!receipt || receipt.facts.length > 0) throw new Error('source-declarations-receipt');
  const locatorBatches = [...collected.slice(1), ...streamState.deferredAccountingBatches];
  const facts = orderCollectedDeclarationFacts(
    locatorBatches.flatMap((batch) => batch.facts),
    streamState.generatedLocators
  );
  const processing = locatorBatches
    .flatMap((batch) => batch.processing)
    .sort((left, right) => left.input.locator.localeCompare(right.input.locator));
  const diagnostics = [
    ...receipt.diagnostics,
    ...locatorBatches.flatMap((batch) => batch.diagnostics),
  ].sort((left, right) =>
    `${left.code}\0${left.path ?? ''}`.localeCompare(`${right.code}\0${right.path ?? ''}`)
  );
  const unknownZones = [
    ...receipt.unknownZones,
    ...locatorBatches.flatMap((batch) => batch.unknownZones),
  ];
  const materializedCalls = facts.filter((fact) => fact.factType === 'source.call').length;
  const callAmbiguousZones = unknownZones.filter(
    (zone) => zone.code === 'graph.source-call-ambiguous'
  ).length;
  const callUnresolvedZones = unknownZones.filter((zone) =>
    zone.code.includes('source-call')
  ).length;
  const examinedCallsFromArtifacts = materializedCalls + callAmbiguousZones + callUnresolvedZones;
  const materializedDeclarationFacts = facts.filter(
    (fact) => fact.factType === 'source.declaration'
  ).length;
  const metrics = streamState.coverage;
  const coverage = [
    {
      dimension: 'source-declarations',
      observed: metrics.inputs,
      expected: metrics.eligible,
    },
    {
      dimension: 'source-declaration-symbols',
      observed: materializedDeclarationFacts,
      expected: Math.max(
        materializedDeclarationFacts,
        metrics.discoveredAuthoredSymbols + metrics.emittedGeneratedSymbols
      ),
    },
    {
      dimension: 'source-generated-symbols-indexed',
      observed: metrics.indexedGeneratedSymbols,
      expected: metrics.discoveredGeneratedSymbols,
    },
    {
      dimension: 'source-generated-symbols-materialized',
      observed: metrics.emittedGeneratedSymbols,
      expected: metrics.indexedGeneratedSymbols,
    },
    {
      dimension: 'source-declaration-calls',
      observed: materializedCalls,
      expected: Math.max(materializedCalls, metrics.discoveredCalls),
    },
    {
      dimension: 'source-calls-examined',
      observed: examinedCallsFromArtifacts,
    },
    {
      dimension: 'source-calls-resolved',
      observed: materializedCalls,
      expected: examinedCallsFromArtifacts,
    },
    {
      dimension: 'source-calls-ambiguous',
      observed: callAmbiguousZones,
      expected: examinedCallsFromArtifacts,
    },
    {
      dimension: 'source-calls-unresolved',
      observed: callUnresolvedZones,
      expected: examinedCallsFromArtifacts,
    },
    {
      dimension: 'source-calls-external',
      observed: metrics.scanExternal,
    },
    {
      dimension: 'source-calls-excluded',
      observed: metrics.scanExcluded,
    },
    {
      dimension: 'source-calls-truncated',
      observed: metrics.scanTruncated,
    },
  ];
  const truncated =
    receipt.status === 'partial' ||
    locatorBatches.some((batch) => batch.status === 'partial') ||
    unknownZones.length > 0 ||
    processing.some((entry) => entry.outcome !== 'processed');
  return {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeProviderCountBatchIdentity(manifest.id, receipt.inputs.length),
    scope: request.scope,
    inputs: receipt.inputs,
    facts,
    diagnostics,
    coverage,
    unknownZones,
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: truncated ? 'partial' : 'complete',
    processing,
  } satisfies GraphFactBatch;
}

async function* streamSourceDeclarationBatches(
  manifest: {
    readonly id: string;
    readonly version: string;
    readonly limits: { readonly maxFacts: number };
  },
  request: GraphProviderCollectionRequest,
  streamState: SourceDeclarationStreamState,
  options: GraphSourceDeclarationProviderOptions
): AsyncGenerator<GraphFactBatch> {
  if (request.signal?.aborted) throw new Error('Source declaration collection was cancelled.');
  assertUniqueInputLocators(request.inputs);
  const native = options.native ?? (await options.loadNative?.());
  if (!native?.openSourcePipelineSession || !native.sourcePipelineCommand)
    throw new Error('source-pipeline-native-unavailable');
  const ordered = [...request.inputs].sort((a, b) => a.locator.localeCompare(b.locator));
  const inventory = selectImportInventoryNative(
    native,
    'structural',
    true,
    ordered.map((input) => input.locator)
  );
  const inputs = inventory.selected.map(({ index }) => ordered[index]!);
  const sampled = inputs.length < inventory.eligibleCount;
  const diagnostics: GraphFactBatch['diagnostics'] = sampled
    ? [
        {
          code: 'graph.source-declarations-truncated',
          severity: 'warning',
          path: '.',
          message: `Declaration extraction sampled ${String(inputs.length)} file(s) from ${String(inventory.eligibleCount)} matrix source file(s).`,
        },
      ]
    : [];
  const unknownZones: GraphUnknownZone[] = sampled
    ? [
        {
          code: 'graph.source-declarations-truncated',
          scope: '.',
          reason: `Declaration extraction sampled ${String(inputs.length)} of ${String(inventory.eligibleCount)} matrix source files; omitted files remain unknown.`,
        },
      ]
    : [];
  streamState.coverage.eligible = inventory.eligibleCount;
  streamState.coverage.inputs = inputs.length;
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
        dimension: 'source-declarations',
        observed: inputs.length,
        expected: inventory.eligibleCount,
      },
    ],
    unknownZones,
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: sampled ? 'partial' : 'complete',
    processing: inputs.map((input) => ({
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: { id: 'source-declarations-receipt', version: manifest.version },
      outcome: 'processed',
      outputDigest: input.digest,
      diagnostics: [],
    })),
  };
  if (inputs.length === 0) return;
  for await (const batch of collectSourceDeclarationsViaPipeline({
    manifest,
    request,
    inputs,
    inputLanguages: inventory.selected.map((row) => row.language as GraphStructuralLanguage),
    native,
    maxSourceBytes: MAX_SOURCE_BYTES,
  })) {
    for (const row of batch.coverage) {
      if (row.dimension === 'source-generated-symbols-indexed') {
        for (const input of batch.inputs) streamState.generatedLocators.add(input.locator);
        streamState.coverage.indexedGeneratedSymbols += row.observed;
        streamState.coverage.discoveredGeneratedSymbols += row.expected ?? row.observed;
      } else if (row.dimension === 'source-calls-external')
        streamState.coverage.scanExternal += row.observed;
      else if (row.dimension === 'source-calls-excluded')
        streamState.coverage.scanExcluded += row.observed;
      else if (row.dimension === 'source-calls-truncated')
        streamState.coverage.scanTruncated += row.observed;
      else if (row.dimension === 'source-generated-symbols-materialized')
        streamState.coverage.emittedGeneratedSymbols += row.observed;
      else if (row.dimension === 'source-declaration-symbols')
        streamState.coverage.discoveredAuthoredSymbols += row.expected ?? row.observed;
      else if (row.dimension === 'source-declaration-calls')
        streamState.coverage.discoveredCalls += row.expected ?? row.observed;
    }
    yield batch;
  }
}

export function createSourceDeclarationsProvider(
  options: GraphSourceDeclarationProviderOptions = {}
): GraphProviderRuntime {
  const loadNative =
    options.loadNative ??
    (async () => {
      const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
      return loadNodeBundledGraphNativePort();
    });
  const resolvedOptions = { ...options, loadNative };
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: SOURCE_DECLARATIONS_PROVIDER_ID,
    version: GRAPH_SOURCE_DECLARATIONS_PROVIDER_VERSION,
    displayName: 'Source declarations and local calls',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'symbol'],
      relationKinds: ['defines', 'calls', 'exports'],
      relationSemantics: ['structural', 'behavioral'] as const,
      factFamilies: ['source.declaration', 'source.call', 'source.export'],
      allowedClaims: ['observed'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: MAX_FACTS, maxInputBytes: 128 * 1024 * 1024 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['source-declarations'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: async (request) => {
      const native = options.native ?? (await loadNative());
      if (!native?.sourcePipelineCommand) throw new Error('source-pipeline-native-unavailable');
      const applicable =
        selectImportInventoryNative(native, 'structural', false, request.availableInputs)
          .eligibleCount > 0;
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['source-declarations'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const streamState = createSourceDeclarationStreamState(true);
      return joinSourceDeclarationBatches(
        manifest,
        request,
        streamSourceDeclarationBatches(
          manifest,
          { ...request, consumeObservedEdgeNativeCompact: false },
          streamState,
          resolvedOptions
        ),
        streamState
      );
    },
    partitionStream: (request) => {
      const streamState = createSourceDeclarationStreamState(false);
      return streamSourceDeclarationBatches(manifest, request, streamState, resolvedOptions);
    },
  };
}
