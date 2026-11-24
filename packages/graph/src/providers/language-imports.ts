import { selectImportInventoryNative } from './import-inventory-native.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  openEcmascriptImportSession,
  projectEcmascriptImportsCompactNative,
} from './ecmascript-imports-compact-native.js';
import { scanLanguageImportsNative } from './language-imports-compact-native.js';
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
import { decodeMatrixSource } from './matrix-source-language.js';
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../conformance/portable-identifier-codec.js';
import type { GraphProviderCollectionRequest } from '../contracts/provider.js';

export const LANGUAGE_IMPORTS_PROVIDER_ID = 'workspai.graph.provider.language-imports';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 500_000;

function warning(code: string, path: string, message: string): GraphDiagnostic {
  return { code, severity: 'warning', path, message };
}

async function processLanguageImportInput(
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
  importSession: number,
  language: string
): Promise<{
  readonly facts: GraphWorkspaceFact[];
  readonly nativeCompactBatches?: readonly NonNullable<GraphFactBatch['nativeCompactBatch']>[];
  readonly processing: GraphFactBatch['processing'][number];
  readonly diagnostics: GraphDiagnostic[];
  readonly unknownZones: GraphFactBatch['unknownZones'][number][];
}> {
  const facts: GraphWorkspaceFact[] = [];
  const nativeCompactBatches: NonNullable<GraphFactBatch['nativeCompactBatch']>[] = [];
  const diagnostics: GraphDiagnostic[] = [];
  const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
  let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
  const inputDiagnostics: GraphDiagnostic[] = [];
  try {
    request.pullTelemetry?.setPhase('language-import-read');
    const decoded = request.sharedSourceAnalysis
      ? await request.sharedSourceAnalysis.readMatrixDecoded(request, input, {
          maxBytes: MAX_SOURCE_BYTES,
        })
      : decodeMatrixSource(
          await request.readInput(input, {
            maxBytes: MAX_SOURCE_BYTES,
            signal: request.signal,
          })
        );
    const source = decoded.text;
    if (decoded.encodingFallback) {
      const encoding = warning(
        'graph.language-source-encoding-fallback',
        input.locator,
        'Source was admitted with a latin1 fallback after UTF-8 rejected the bytes; declared imports remain observed under that encoding.'
      );
      diagnostics.push(encoding);
      inputDiagnostics.push(encoding);
    }
    let dynamic: boolean;
    {
      if (!importSession) throw new Error('language-native-session');
      request.pullTelemetry?.setPhase('language-import-scan');
      const scanned = scanLanguageImportsNative(native, source, language);
      // Preserve host ICU identity order until Unicode collation qualifies in WASM.
      request.pullTelemetry?.setPhase('language-import-sort');
      scanned.specifiers.sort((left, right) => left.localeCompare(right));
      request.pullTelemetry?.setPhase('language-import-project');
      const projected = projectEcmascriptImportsCompactNative(
        native,
        importSession,
        {
          input,
          inputIndex,
          scope: request.scope,
          providerId: manifest.id,
          providerVersion: manifest.version,
          remaining: factBudget.remaining,
          specifiers: scanned.specifiers,
        },
        language
      );
      if (projected.identityFailed || projected.unresolved || projected.unsupported)
        throw new Error('language-native-projection');
      nativeCompactBatches.push(...projected.chunks);
      factBudget.remaining -= projected.factCount;
      if (projected.truncated) {
        outcome = 'omitted';
        unknownZones.push({
          code: 'graph.language-imports-truncated',
          scope: input.locator,
          reason: 'Declared import facts exceeded the provider output budget.',
        });
      }
      dynamic = scanned.dynamic;
    }
    if (!request.consumeObservedEdgeNativeCompact) {
      for (const compact of nativeCompactBatches)
        facts.push(
          ...materializeNativeCompactFacts(native, compact, input.locator, request.observedAt)
        );
      nativeCompactBatches.length = 0;
    }
    if (dynamic) {
      unknownZones.push({
        code: 'graph.language-dynamic-import-unsupported',
        scope: input.locator,
        reason: 'Dynamic module loading is outside the declared-import profile.',
      });
      if (outcome !== 'omitted') outcome = 'unsupported';
    }
  } catch {
    const failure = warning(
      'graph.language-source-invalid',
      input.locator,
      'Source input could not be decoded or analyzed within the admitted boundary.'
    );
    diagnostics.push(failure);
    inputDiagnostics.push(failure);
    unknownZones.push({
      code: 'graph.language-source-unreadable',
      scope: input.locator,
      reason: 'Declared imports are unknown because source input could not be admitted.',
    });
    outcome = 'failed';
  }
  return {
    facts,
    ...(nativeCompactBatches.length ? { nativeCompactBatches } : {}),
    processing: {
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: {
        id: `${language}-declared-imports`,
        version: manifest.version,
      },
      outcome,
      ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
      diagnostics: inputDiagnostics,
    },
    diagnostics,
    unknownZones,
  };
}

async function* streamLanguageImportBatches(
  manifest: {
    readonly id: string;
    readonly version: string;
    readonly limits: { readonly maxFacts: number };
  },
  request: GraphProviderCollectionRequest,
  options: { readonly loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): AsyncGenerator<GraphFactBatch> {
  if (request.signal?.aborted) throw new Error('Language import collection was cancelled.');
  const native = await options.loadNative?.();
  if (
    !native?.sourcePipelineCommand ||
    !native.openSourcePipelineSession ||
    !native.releaseSourcePipelineSession
  )
    throw new Error('language-native-unavailable');
  const ordered = [...request.inputs].sort((a, b) => a.locator.localeCompare(b.locator));
  const inventory = selectImportInventoryNative(
    native,
    'language',
    true,
    ordered.map((input) => input.locator)
  );
  const inputs = inventory.selected.map(({ index }) => ordered[index]!);
  const importSession = openEcmascriptImportSession(
    native,
    request.inputs.map((input) => input.locator)
  );
  try {
    const sampled = inputs.length < inventory.eligibleCount;
    const receiptUnknownZones: GraphFactBatch['unknownZones'][number][] = sampled
      ? [
          {
            code: 'graph.language-imports-truncated',
            scope: '.',
            reason: `Declared-import extraction sampled ${String(inputs.length)} of ${String(inventory.eligibleCount)} matrix source files; omitted files remain unknown.`,
          },
        ]
      : [];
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
          dimension: 'supported-language-source',
          observed: inputs.length,
          expected: inventory.eligibleCount,
        },
      ],
      unknownZones: receiptUnknownZones,
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: sampled ? 'partial' : 'complete',
      processing: inputs.map((input) => ({
        input: { locator: input.locator, digest: input.digest },
        provider: { id: manifest.id, version: manifest.version },
        stage: { id: 'declared-imports-receipt', version: manifest.version },
        outcome: 'processed' as const,
        outputDigest: input.digest,
        diagnostics: [],
      })),
    };
    const factBudget = { remaining: manifest.limits.maxFacts };
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Language import collection was cancelled.');
      const processed = await processLanguageImportInput(
        manifest,
        request,
        input,
        inputIndex,
        factBudget,
        native,
        importSession,
        inventory.selected[inputIndex]!.language
      );
      request.pullTelemetry?.setPhase('yield-batch');
      for (const [subpartition, compact] of (
        processed.nativeCompactBatches ?? [undefined]
      ).entries()) {
        yield {
          contract: GRAPH_FACT_BATCH_CONTRACT,
          provider: { id: manifest.id, version: manifest.version },
          batchId: encodeFactBatchIdentity(
            manifest.id,
            subpartition === 0 ? input.locator : `${input.locator}\0${subpartition}`
          ),
          ...(subpartition > 0 ? { semanticSubpartition: subpartition } : {}),
          ...(compact ? { nativeCompactBatch: compact } : {}),
          scope: request.scope,
          inputs: [{ locator: input.locator, digest: input.digest }],
          facts: processed.facts,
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

export function createLanguageImportsProvider(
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
    id: LANGUAGE_IMPORTS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Cross-language declared imports',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'module'],
      relationKinds: ['imports'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['source.declared-import'],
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
    supportedInputs: [
      'python-source',
      'go-source',
      'java-source',
      'dotnet-source',
      'rust-source',
      'c-cpp-source',
      'objective-c-matlab-source',
      'php-source',
      'ruby-source',
      'swift-source',
      'elixir-source',
      'kotlin-source',
    ],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: async (request) => {
      const native = await loadNative();
      if (!native?.sourcePipelineCommand) throw new Error('language-native-unavailable');
      const inventory = selectImportInventoryNative(
        native,
        'language',
        false,
        request.availableInputs
      );
      const matchedInputs = inventory.matched.map((language) => `${language}-source`);
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: matchedInputs.length > 0 ? 'applicable' : 'not-applicable',
        matchedInputs,
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const batches: GraphFactBatch[] = [];
      for await (const batch of streamLanguageImportBatches(
        manifest,
        { ...request, consumeObservedEdgeNativeCompact: false },
        { loadNative }
      )) {
        batches.push(batch);
      }
      const receipt = batches[0];
      if (!receipt || receipt.facts.length > 0) {
        throw new Error('language-imports-receipt');
      }
      const facts = batches.slice(1).flatMap((batch) => batch.facts);
      const processing = batches
        .slice(1)
        .flatMap((batch) => batch.processing)
        .sort((left, right) => left.input.locator.localeCompare(right.input.locator));
      const diagnostics = batches.slice(1).flatMap((batch) => batch.diagnostics);
      const unknownZones = [
        ...receipt.unknownZones,
        ...batches.slice(1).flatMap((batch) => batch.unknownZones),
      ];
      const sampled = receipt.status === 'partial';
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
        status:
          sampled || processing.some((entry) => entry.outcome !== 'processed')
            ? 'partial'
            : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
    partitionStream: (request) => streamLanguageImportBatches(manifest, request, { loadNative }),
  };
}
