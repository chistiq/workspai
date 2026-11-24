import { selectImportInventoryNative } from './import-inventory-native.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  openEcmascriptImportSession,
  scanEcmascriptImportsNative,
  projectEcmascriptImportsCompactNative,
} from './ecmascript-imports-compact-native.js';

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
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';
import type { ProviderPullSlowPhase } from './provider-stream-pull-telemetry.js';

export const ECMASCRIPT_IMPORTS_PROVIDER_ID = 'workspai.graph.provider.ecmascript-imports';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 500_000;

function warning(code: string, scope: string, message: string): GraphDiagnostic {
  return { code, severity: 'warning', path: scope, message };
}

async function processEcmascriptImportInput(
  manifest: {
    readonly id: string;
    readonly version: string;
    readonly limits: { readonly maxFacts: number };
  },
  request: GraphProviderCollectionRequest,
  input: GraphProviderInput,
  inputIndex: number,
  factBudget: { remaining: number },
  native: GraphNativePort,
  importSession: number
): Promise<{
  readonly facts: GraphWorkspaceFact[];
  readonly nativeCompactBatches?: readonly NonNullable<GraphFactBatch['nativeCompactBatch']>[];
  readonly processing: GraphFactBatch['processing'][number];
  readonly diagnostics: GraphDiagnostic[];
  readonly unknownZones: GraphFactBatch['unknownZones'][number][];
}> {
  const notePhase = (phase: ProviderPullSlowPhase) => request.pullTelemetry?.setPhase(phase);
  const facts: GraphWorkspaceFact[] = [];
  const nativeCompactBatches: NonNullable<GraphFactBatch['nativeCompactBatch']>[] = [];
  const diagnostics: GraphDiagnostic[] = [];
  const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
  let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
  const inputDiagnostics: GraphDiagnostic[] = [];
  try {
    notePhase('esm-read');
    const source = request.sharedSourceAnalysis
      ? await request.sharedSourceAnalysis.readStrictUtf8Text(request, input, {
          maxBytes: MAX_SOURCE_BYTES,
        })
      : new TextDecoder('utf-8', { fatal: true }).decode(
          await request.readInput(input, {
            maxBytes: MAX_SOURCE_BYTES,
            signal: request.signal,
          })
        );
    notePhase('esm-mask');
    const publishedSpecifiers = request.sharedSourceAnalysis?.ecmascriptModuleSpecifiers(input);
    let uniqueSpecifiers: string[];
    let nativeComputed = request.sharedSourceAnalysis?.ecmascriptComputedModuleCall?.(input);
    if (publishedSpecifiers && nativeComputed !== undefined) {
      notePhase('esm-scan');
      // Rust BTreeSet order is codepoint Ord; product factIds use localeCompare order.
      uniqueSpecifiers = [...publishedSpecifiers].sort((left, right) => left.localeCompare(right));
    } else {
      if (!importSession) throw new Error('esm-native-session');
      notePhase('esm-scan');
      const scanned = scanEcmascriptImportsNative(native, importSession, source);
      uniqueSpecifiers = scanned.specifiers.sort((left, right) => left.localeCompare(right));
      nativeComputed = scanned.computed;
    }
    if (!importSession) throw new Error('esm-native-session');
    notePhase('esm-project');
    const projected = projectEcmascriptImportsCompactNative(native, importSession, {
      input,
      inputIndex,
      scope: request.scope,
      providerId: manifest.id,
      providerVersion: manifest.version,
      remaining: factBudget.remaining,
      specifiers: uniqueSpecifiers,
    });
    nativeCompactBatches.push(...projected.chunks);
    factBudget.remaining -= projected.factCount;
    for (let i = 0; i < projected.unresolved; i++)
      unknownZones.push({
        code: 'graph.ecmascript-local-import-unresolved',
        scope: input.locator,
        reason: 'A relative static import did not resolve to an inventoried source file.',
      });
    for (let i = 0; i < projected.unsupported; i++)
      unknownZones.push({
        code: 'graph.ecmascript-import-specifier-unsupported',
        scope: input.locator,
        reason: 'A static import specifier is not a portable relative or package locator.',
      });
    if (projected.truncated) {
      outcome = 'omitted';
      unknownZones.push({
        code: 'graph.ecmascript-imports-truncated',
        scope: input.locator,
        reason: 'Static import facts exceeded the provider output budget.',
      });
    }
    if (!request.consumeObservedEdgeNativeCompact) {
      for (const compact of nativeCompactBatches)
        facts.push(
          ...materializeNativeCompactFacts(native, compact, input.locator, request.observedAt)
        );
      nativeCompactBatches.length = 0;
    }
    // Preserve chunks already accepted before a later identity rejection.
    // The existing failure boundary emits the same input evidence as collect().
    if (projected.identityFailed) throw new Error('esm-native-module-identity');
    notePhase('esm-scan');
    if (nativeComputed === undefined) throw new Error('esm-native-scan-incomplete');
    const computed = nativeComputed;
    if (computed)
      unknownZones.push({
        code: 'graph.ecmascript-dynamic-import-unsupported',
        scope: input.locator,
        reason: 'Computed CommonJS or dynamic import targets are outside this profile.',
      });
  } catch {
    const failure = warning(
      'graph.ecmascript-source-invalid',
      input.locator,
      'Source input could not be decoded or analyzed within the admitted boundary.'
    );
    diagnostics.push(failure);
    inputDiagnostics.push(failure);
    unknownZones.push({
      code: 'graph.ecmascript-source-unreadable',
      scope: input.locator,
      reason: 'Static imports are unknown because the source input could not be admitted.',
    });
    outcome = 'failed';
  }
  return {
    facts,
    ...(nativeCompactBatches.length ? { nativeCompactBatches } : {}),
    processing: {
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: { id: 'ecmascript-static-imports', version: manifest.version },
      outcome,
      ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
      diagnostics: inputDiagnostics,
    },
    diagnostics,
    unknownZones,
  };
}

async function* streamEcmascriptImportBatches(
  manifest: {
    readonly id: string;
    readonly version: string;
    readonly limits: { readonly maxFacts: number };
  },
  request: GraphProviderCollectionRequest,
  options: {
    readonly skipEmptyLocatorBatches?: boolean;
    readonly loadNative?: () => Promise<GraphNativePort | undefined>;
  } = {}
): AsyncGenerator<GraphFactBatch> {
  if (request.signal?.aborted) throw new Error('Source import collection was cancelled.');
  const native = await options.loadNative?.();
  if (
    !native?.sourcePipelineCommand ||
    !native.openSourcePipelineSession ||
    !native.releaseSourcePipelineSession
  ) {
    throw new Error('observed-edge-native-unavailable');
  }
  const ordered = [...request.inputs].sort((a, b) => a.locator.localeCompare(b.locator));
  const inventory = selectImportInventoryNative(
    native,
    'ecmascript',
    false,
    ordered.map((input) => input.locator)
  );
  const inputs = inventory.selected.map(({ index }) => ordered[index]!);
  const importSession = openEcmascriptImportSession(
    native,
    request.inputs.map((input) => input.locator)
  );
  try {
    yield {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
      scope: request.scope,
      inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
      facts: [],
      diagnostics: [],
      coverage: [
        { dimension: 'ecmascript-source', observed: inputs.length, expected: inputs.length },
      ],
      unknownZones: [],
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: 'complete',
      processing: inputs.map((input) => ({
        input: { locator: input.locator, digest: input.digest },
        provider: { id: manifest.id, version: manifest.version },
        stage: { id: 'ecmascript-static-imports-receipt', version: manifest.version },
        outcome: 'processed' as const,
        outputDigest: input.digest,
        diagnostics: [],
      })),
    };
    const factBudget = { remaining: manifest.limits.maxFacts };
    const skipEmpty = options.skipEmptyLocatorBatches === true;
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Source import collection was cancelled.');
      const processed = await processEcmascriptImportInput(
        manifest,
        request,
        input,
        inputIndex,
        factBudget,
        native,
        importSession
      );
      if (
        skipEmpty &&
        processed.facts.length === 0 &&
        !processed.nativeCompactBatches?.length &&
        processed.diagnostics.length === 0 &&
        processed.unknownZones.length === 0
      ) {
        continue;
      }
      request.pullTelemetry?.setPhase('yield-batch');
      const compactSlices = processed.nativeCompactBatches ?? [undefined];
      for (const [subpartition, compact] of compactSlices.entries()) {
        yield {
          contract: GRAPH_FACT_BATCH_CONTRACT,
          provider: { id: manifest.id, version: manifest.version },
          batchId: encodeFactBatchIdentity(
            manifest.id,
            subpartition === 0 ? input.locator : `${input.locator}\0${subpartition}`
          ),
          ...(subpartition > 0 ? { semanticSubpartition: subpartition } : {}),
          scope: request.scope,
          inputs: [{ locator: input.locator, digest: input.digest }],
          facts: processed.facts,
          ...(compact ? { nativeCompactBatch: compact } : {}),
          diagnostics: processed.diagnostics,
          coverage: [],
          unknownZones: processed.unknownZones,
          unsupportedZones: [],
          redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
          status: processed.processing.outcome === 'processed' ? 'complete' : 'partial',
          processing: [processed.processing],
        };
      }
    }
  } finally {
    if (native && importSession) native.releaseSourcePipelineSession?.(importSession);
  }
}

export function createEcmaScriptImportsProvider(
  options: { readonly loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
  const loadNative =
    options.loadNative ??
    (async () => {
      const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
      return loadNodeBundledGraphNativePort();
    });
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: ECMASCRIPT_IMPORTS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'ECMAScript static imports',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'module'],
      relationKinds: ['imports'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['source.static-import'],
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
    supportedInputs: ['ecmascript-source'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: async (request) => {
      const native = await loadNative();
      if (!native?.sourcePipelineCommand) throw new Error('observed-edge-native-unavailable');
      const applicable =
        selectImportInventoryNative(native, 'ecmascript', false, request.availableInputs)
          .eligibleCount > 0;
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['ecmascript-source'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const batches: GraphFactBatch[] = [];
      for await (const batch of streamEcmascriptImportBatches(
        manifest,
        {
          ...request,
          consumeObservedEdgeNativeCompact: false,
        },
        { loadNative }
      )) {
        batches.push(batch);
      }
      const receipt = batches[0];
      if (!receipt || receipt.facts.length > 0) {
        throw new Error('ecmascript-imports-receipt');
      }
      const facts = batches.slice(1).flatMap((batch) => batch.facts);
      const processing = batches
        .slice(1)
        .flatMap((batch) => batch.processing)
        .sort((left, right) => left.input.locator.localeCompare(right.input.locator));
      const diagnostics = batches.slice(1).flatMap((batch) => batch.diagnostics);
      const unknownZones = batches.slice(1).flatMap((batch) => batch.unknownZones);
      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeProviderCountBatchIdentity(manifest.id, receipt.inputs.length),
        scope: request.scope,
        inputs: receipt.inputs,
        facts,
        diagnostics: [...diagnostics].sort((left, right) =>
          `${left.code}\0${left.path ?? ''}`.localeCompare(`${right.code}\0${right.path ?? ''}`)
        ),
        coverage: receipt.coverage,
        unknownZones,
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: processing.some((entry) => entry.outcome !== 'processed') ? 'partial' : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
    partitionStream: (request) =>
      streamEcmascriptImportBatches(manifest, request, {
        loadNative,
        skipEmptyLocatorBatches: true,
      }),
  };
}
