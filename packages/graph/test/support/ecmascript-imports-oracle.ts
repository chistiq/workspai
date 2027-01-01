// Frozen pre-deletion oracle. Not imported by product code.
import { noteNativeSourceEdges } from '../../src/providers/native-source-edge-telemetry.js';
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../../src/ports/index.js';
import {
  openEcmascriptImportSession,
  scanEcmascriptImportsNative,
  projectEcmascriptImportsCompactNative,
} from '../../src/providers/ecmascript-imports-compact-native.js';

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
} from '../../src/contracts/index.js';
import { ECMASCRIPT_STATIC_IMPORT_PATTERN } from '../../src/providers/ecmascript-import-pattern.js';
import {
  maskMatrixSourceLiteralsCached,
  matchAllInMatrixCodeView,
} from '../../src/providers/matrix-source-mask.js';
import { admitDeclaredGraphLocator } from '../../src/domain/locator-identity.js';
import {
  classifyModuleSpecifier,
  resolveEcmaScriptModuleLocator,
} from '../../src/domain/module-resolution.js';
import { appendReusedLocatorFacts } from '../../src/application/locator-fact-shards.js';
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../../src/conformance/portable-identifier-codec.js';
import type { GraphProviderCollectionRequest } from '../../src/contracts/provider.js';
import type { ProviderPullSlowPhase } from '../../src/providers/provider-stream-pull-telemetry.js';

export const ECMASCRIPT_IMPORTS_PROVIDER_ID = 'workspai.graph.provider.ecmascript-imports';

const SOURCE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 500_000;
const LITERAL_COMMONJS_REQUIRE = /\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/gmu;
const LITERAL_DYNAMIC_IMPORT = /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/gmu;

function extension(locator: string): string {
  const name = locator.slice(locator.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

function sourceInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => SOURCE_EXTENSIONS.has(extension(input.locator)))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

function hasComputedModuleCall(source: string, masked: string): boolean {
  const calls = [/\brequire\s*\(/gmu, /\bimport\s*\(/gmu] as const;
  const literal = /^(?:require|import)\s*\(\s*(['"])[^'"\r\n]+\1\s*\)/u;
  for (const pattern of calls) {
    for (const match of source.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (source[index] !== masked[index]) continue;
      if (!literal.test(source.slice(index))) return true;
    }
  }
  return false;
}

function resolveLocalImport(
  source: string,
  specifier: string,
  available: ReadonlySet<string>
): string | null {
  return resolveEcmaScriptModuleLocator({
    fromLocator: source,
    specifier,
    available,
  });
}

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
  available: ReadonlySet<string>,
  factBudget: { remaining: number },
  native?: GraphNativePort,
  importSession?: number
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
  const reusedProcessing: GraphFactBatch['processing'][number][] = [];
  if (
    !native &&
    appendReusedLocatorFacts(
      {
        providerId: ECMASCRIPT_IMPORTS_PROVIDER_ID,
        locator: input.locator,
        inputDigest: input.digest.value,
        inputIndex,
      },
      '',
      facts,
      reusedProcessing,
      unknownZones
    )
  ) {
    const processing = reusedProcessing[0];
    if (!processing) throw new Error('Reused ECMAScript-import shard has no processing record.');
    diagnostics.push(...processing.diagnostics);
    return {
      facts,
      processing,
      diagnostics,
      unknownZones,
    };
  }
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
    let codeView: string | undefined;
    let nativeComputed = request.sharedSourceAnalysis?.ecmascriptComputedModuleCall?.(input);
    if (publishedSpecifiers && (!native || nativeComputed !== undefined)) {
      notePhase('esm-scan');
      // Rust BTreeSet order is codepoint Ord; product factIds use localeCompare order.
      uniqueSpecifiers = [...publishedSpecifiers].sort((left, right) => left.localeCompare(right));
    } else if (native) {
      if (!importSession) throw new Error('esm-native-session');
      notePhase('esm-scan');
      const scanned = scanEcmascriptImportsNative(native, importSession, source);
      uniqueSpecifiers = scanned.specifiers.sort((left, right) => left.localeCompare(right));
      nativeComputed = scanned.computed;
    } else {
      codeView = request.sharedSourceAnalysis
        ? request.sharedSourceAnalysis.matrixStructuralCodeView(input, {
            text: source,
            encodingFallback: false,
            language: 'node',
            inputByteLength: Buffer.byteLength(source, 'utf8'),
          })
        : maskMatrixSourceLiteralsCached(source, 'node', input.digest.value);
      notePhase('esm-scan');
      const specifiers = [
        ...matchAllInMatrixCodeView(source, codeView, ECMASCRIPT_STATIC_IMPORT_PATTERN).map(
          (match) => match[1]
        ),
        ...matchAllInMatrixCodeView(source, codeView, LITERAL_COMMONJS_REQUIRE).map(
          (match) => match[2]
        ),
        ...matchAllInMatrixCodeView(source, codeView, LITERAL_DYNAMIC_IMPORT).map(
          (match) => match[2]
        ),
      ].filter((specifier): specifier is string => Boolean(specifier));
      uniqueSpecifiers = [...new Set(specifiers)].sort((left, right) => left.localeCompare(right));
    }
    if (native) {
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
      return {
        facts,
        nativeCompactBatches,
        diagnostics,
        unknownZones,
        processing: {
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'ecmascript-static-imports', version: manifest.version },
          outcome,
          ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
          diagnostics: inputDiagnostics,
        },
      };
    }
    notePhase('esm-project');
    const subject = await request.resolveIdentity({
      namespace: 'workspai',
      kind: 'file',
      relativeLocator: input.locator,
      caseSensitivity: 'sensitive',
      scope: request.scope,
    });
    if (!subject.accepted) throw new Error('Source identity could not be resolved.');

    for (const [specifierIndex, specifier] of uniqueSpecifiers.entries()) {
      if (factBudget.remaining <= 0) {
        outcome = 'omitted';
        unknownZones.push({
          code: 'graph.ecmascript-imports-truncated',
          scope: input.locator,
          reason: 'Static import facts exceeded the provider output budget.',
        });
        break;
      }
      notePhase('esm-resolve');
      const specifierClass = classifyModuleSpecifier(specifier);
      const local =
        specifierClass === 'relative'
          ? resolveLocalImport(input.locator, specifier, available)
          : null;
      if (specifierClass === 'relative' && !local) {
        unknownZones.push({
          code: 'graph.ecmascript-local-import-unresolved',
          scope: input.locator,
          reason: 'A relative static import did not resolve to an inventoried source file.',
        });
        continue;
      }
      if (specifierClass === 'unsupported') {
        unknownZones.push({
          code: 'graph.ecmascript-import-specifier-unsupported',
          scope: input.locator,
          reason: 'A static import specifier is not a portable relative or package locator.',
        });
        continue;
      }
      notePhase('esm-project');
      const object = await request.resolveIdentity({
        namespace: local ? 'workspai' : 'ecmascript-module',
        kind: local ? 'file' : 'module',
        relativeLocator: local ?? admitDeclaredGraphLocator(specifier, 'encoded'),
        caseSensitivity: 'sensitive',
        scope: request.scope,
      });
      if (!object.accepted) throw new Error('Imported entity identity could not be resolved.');
      noteNativeSourceEdges('typescript', manifest.id, 1);
      facts.push({
        factId: `fact:ecmascript-import:${String(inputIndex).padStart(8, '0')}:${String(specifierIndex).padStart(8, '0')}:${input.digest.value}`,
        factType: 'source.static-import',
        subject: subject.value.reference,
        predicate: 'imports',
        object: object.value.reference,
        scope: request.scope,
        evidence: [
          {
            id: `evidence:ecmascript-import:${String(inputIndex).padStart(8, '0')}`,
            sourceKind: 'source-file',
            relativeLocator: input.locator,
            digest: input.digest,
          },
        ],
        provenance: { id: manifest.id, version: manifest.version },
        derivation: 'extracted',
        authority: 'observed',
        confidence: 1,
        freshness: { status: 'current' },
        truthLifecycle: { invalidatedBy: ['input-change', 'deletion'] },
        observedAt: request.observedAt,
        partitionOwner: { locator: input.locator, observationOrigin: 'build-clock' },
        inputDigest: input.digest,
        unknownZones: [],
        extensions: Object.freeze({ moduleSpecifier: specifier }),
      });
      factBudget.remaining -= 1;
    }
    notePhase('esm-scan');
    const computedFromRust = request.sharedSourceAnalysis?.ecmascriptComputedModuleCall?.(input);
    const needsComputedCheck =
      computedFromRust === undefined && /\b(?:require|import)\s*\(/u.test(source);
    let computed = computedFromRust ?? false;
    if (needsComputedCheck) {
      const masked =
        codeView ??
        (request.sharedSourceAnalysis
          ? request.sharedSourceAnalysis.matrixStructuralCodeView(input, {
              text: source,
              encodingFallback: false,
              language: 'node',
              inputByteLength: Buffer.byteLength(source, 'utf8'),
            })
          : maskMatrixSourceLiteralsCached(source, 'node', input.digest.value));
      computed = hasComputedModuleCall(source, masked);
    }
    if (computed) {
      unknownZones.push({
        code: 'graph.ecmascript-dynamic-import-unsupported',
        scope: input.locator,
        reason: 'Computed CommonJS or dynamic import targets are outside this profile.',
      });
    }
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
  const inputs = sourceInputs(request.inputs);
  const native = request.consumeObservedEdgeNativeCompact
    ? await options.loadNative?.()
    : undefined;
  if (
    request.consumeObservedEdgeNativeCompact &&
    (!native?.sourcePipelineCommand ||
      !native.openSourcePipelineSession ||
      !native.releaseSourcePipelineSession)
  ) {
    throw new Error('observed-edge-native-unavailable');
  }
  const available = new Set(request.inputs.map((input) => input.locator));
  const importSession = native ? openEcmascriptImportSession(native, [...available]) : undefined;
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
        available,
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

export function createEcmascriptImportsOracleProvider(
  options: { readonly loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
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
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) =>
        SOURCE_EXTENSIONS.has(extension(locator))
      );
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
      for await (const batch of streamEcmascriptImportBatches(manifest, {
        ...request,
        consumeObservedEdgeNativeCompact: false,
      })) {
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
        ...options,
        skipEmptyLocatorBatches: true,
      }),
  };
}
