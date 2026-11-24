// Frozen pre-deletion oracle. Not imported by product code.
import type { GraphNativePort } from '../../src/ports/index.js';
import {
  openEcmascriptImportSession,
  projectEcmascriptImportsCompactNative,
} from '../../src/providers/ecmascript-imports-compact-native.js';
import { scanLanguageImportsNative } from '../../src/providers/language-imports-compact-native.js';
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
import { admitDeclaredGraphLocator } from '../../src/domain/locator-identity.js';
import { collectRustUseImports } from '../../src/domain/rust-use.js';
import { appendReusedLocatorFacts } from '../../src/application/locator-fact-shards.js';
import {
  decodeMatrixSource,
  matrixSourceExtractionBudget,
  selectBalancedMatrixSources,
} from '../../src/providers/matrix-source-language.js';
import {
  encodeProviderCountBatchIdentity,
  encodeFactBatchIdentity,
} from '../../src/conformance/portable-identifier-codec.js';
import type { GraphProviderCollectionRequest } from '../../src/contracts/provider.js';

export const LANGUAGE_IMPORTS_PROVIDER_ID = 'workspai.graph.provider.language-imports';

type Language =
  | 'python'
  | 'go'
  | 'java'
  | 'dotnet'
  | 'rust'
  | 'c-cpp'
  | 'objective-c-matlab'
  | 'php'
  | 'ruby'
  | 'swift'
  | 'elixir'
  | 'kotlin';
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 500_000;

const EXTENSION_LANGUAGE: Readonly<Record<string, Language>> = Object.freeze({
  '.py': 'python',
  '.go': 'go',
  '.java': 'java',
  '.cs': 'dotnet',
  '.rs': 'rust',
  '.c': 'c-cpp',
  '.cc': 'c-cpp',
  '.cpp': 'c-cpp',
  '.cxx': 'c-cpp',
  '.h': 'c-cpp',
  '.hh': 'c-cpp',
  '.hpp': 'c-cpp',
  '.hxx': 'c-cpp',
  '.m': 'objective-c-matlab',
  '.mm': 'objective-c-matlab',
  '.php': 'php',
  '.rb': 'ruby',
  '.swift': 'swift',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
});

function extension(locator: string): string {
  const name = locator.slice(locator.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

function languageFor(locator: string): Language | null {
  return EXTENSION_LANGUAGE[extension(locator)] ?? null;
}

function supportedInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => languageFor(input.locator) !== null)
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

function stripComments(source: string, language: Language): string {
  const hashIsComment = language === 'python' || language === 'ruby' || language === 'elixir';
  const withoutBlocks = hashIsComment ? source : source.replace(/\/\*[\s\S]*?\*\//gu, '');
  return withoutBlocks
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trimStart();
      return hashIsComment ? !trimmed.startsWith('#') : !trimmed.startsWith('//');
    })
    .join('\n');
}

function extractGoImports(source: string): string[] {
  const imports: string[] = [];
  let block = false;
  for (const line of source.split(/\r?\n/u)) {
    if (/^\s*import\s*\(\s*$/u.test(line)) {
      block = true;
      continue;
    }
    if (block && /^\s*\)\s*$/u.test(line)) {
      block = false;
      continue;
    }
    const match = block
      ? /^\s*(?:[._A-Za-z][\w.]*\s+)?["`]([^"`]+)["`]/u.exec(line)
      : /^\s*import\s+(?:[._A-Za-z][\w.]*\s+)?["`]([^"`]+)["`]/u.exec(line);
    if (match?.[1]) imports.push(match[1]);
  }
  return imports;
}

function extractImports(source: string, language: Language): string[] {
  const syntax = stripComments(source, language);
  const imports: string[] = [];
  if (language === 'go') return extractGoImports(syntax);
  if (language === 'c-cpp') {
    for (const match of syntax.matchAll(/^\s*#\s*include\s*[<"]([^>"\r\n]+)[>"]/gmu))
      if (match[1]) imports.push(match[1].trim());
    return imports;
  }
  if (language === 'objective-c-matlab') {
    for (const pattern of [
      /^\s*#\s*(?:include|import)\s*[<"]([^>"\r\n]+)[>"]/gmu,
      /^\s*import\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:\.\*)?)\s*;?\s*$/gmu,
    ])
      for (const match of syntax.matchAll(pattern)) if (match[1]) imports.push(match[1].trim());
    return imports;
  }
  if (language === 'php') {
    for (const pattern of [
      /^\s*use\s+(?:function\s+|const\s+)?([^;{\r\n]+)\s*;/gmu,
      /\b(?:require|require_once|include|include_once)\s*(?:\(\s*)?["']([^"']+)["']/gmu,
    ])
      for (const match of syntax.matchAll(pattern)) if (match[1]) imports.push(match[1].trim());
    return imports;
  }
  if (language === 'ruby') {
    for (const match of syntax.matchAll(
      /^\s*(?:require|require_relative|load)\s*(?:\(\s*)?["']([^"']+)["']/gmu
    ))
      if (match[1]) imports.push(match[1].trim());
    return imports;
  }
  if (language === 'swift') {
    for (const match of syntax.matchAll(
      /^\s*(?:@testable\s+|@_exported\s+)?import\s+(?:\w+\s+)?([A-Za-z_]\w*)/gmu
    ))
      if (match[1]) imports.push(match[1]);
    return imports;
  }
  if (language === 'elixir') {
    for (const match of syntax.matchAll(
      /^\s*(?:alias|import|require|use)\s+([A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*)/gmu
    ))
      if (match[1]) imports.push(match[1]);
    return imports;
  }
  if (language === 'rust') {
    return collectRustUseImports(syntax).map((item) => item.path);
  }
  const patterns: readonly RegExp[] =
    language === 'python'
      ? [/^\s*import\s+([A-Za-z_][\w.]*)/gmu, /^\s*from\s+([.A-Za-z_][\w.]*)\s+import\s+/gmu]
      : language === 'java'
        ? [/^\s*import\s+(?:static\s+)?([A-Za-z_$][\w$.*]*)\s*;/gmu]
        : language === 'kotlin'
          ? [/^\s*import\s+([A-Za-z_$][\w$.*]*)(?:\s+as\s+[A-Za-z_]\w*)?\s*$/gmu]
          : language === 'dotnet'
            ? [
                /^\s*(?:global\s+)?using\s+(?:[A-Za-z_]\w*\s*=\s*)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*;/gmu,
              ]
            : [];
  for (const pattern of patterns) {
    for (const match of syntax.matchAll(pattern)) if (match[1]) imports.push(match[1].trim());
  }
  return imports;
}

function unsupportedDynamicSyntax(source: string, language: Language): boolean {
  return (
    (language === 'python' && /\b(?:__import__|importlib\.import_module)\s*\(/u.test(source)) ||
    ((language === 'java' || language === 'kotlin') && /\bClass\.forName\s*\(/u.test(source)) ||
    (language === 'dotnet' && /\bAssembly\.(?:Load|LoadFrom|LoadFile)\s*\(/u.test(source)) ||
    (language === 'go' && /\bplugin\.Open\s*\(/u.test(source)) ||
    (language === 'rust' && /\blibloading\b/u.test(source)) ||
    (language === 'c-cpp' && /\b(?:dlopen|LoadLibrary(?:A|W)?)\s*\(/u.test(source)) ||
    (language === 'objective-c-matlab' && /\b(?:NSClassFromString|dlopen)\s*\(/u.test(source)) ||
    (language === 'php' &&
      /\b(?:require_once|include_once|require|include)\b\s*\(?\s*\$/u.test(source)) ||
    (language === 'ruby' &&
      /\b(?:require_relative|require|load)\b\s*\(?\s*[^"'\s]/u.test(source)) ||
    (language === 'swift' && /\bdlopen\s*\(/u.test(source)) ||
    (language === 'elixir' &&
      /\b(?:Module\.concat|Code\.(?:require_file|eval_file))\s*\(/u.test(source))
  );
}

function importedModuleLocator(imported: string): string {
  return admitDeclaredGraphLocator(imported, 'encoded');
}

function joinPortableLocator(directory: string, relative: string): string | undefined {
  const parts = [...(directory === '.' ? [] : directory.split('/')), ...relative.split('/')];
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') return undefined;
    out.push(part);
  }
  return out.join('/');
}

/**
 * Bind a path-shaped declared import to an admitted repository file.
 * Bare module names stay modules. Missing files stay modules. `..` is refused.
 */
export function resolveDeclaredImportLocator(
  importer: string,
  specifier: string,
  locators: ReadonlySet<string>,
  language?: Language
): string | undefined {
  if (language === 'python') {
    if (!specifier || /[\\\0]/u.test(specifier)) return undefined;
    const level = specifier.match(/^\.+/u)?.[0].length ?? 0;
    const module = specifier.slice(level);
    if (
      (!module && level === 0) ||
      (module && module.split('.').some((part) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(part)))
    )
      return undefined;
    const directory = importer.includes('/') ? importer.slice(0, importer.lastIndexOf('/')) : '';
    const parts = directory ? directory.split('/') : [];
    if (level > 0) {
      if (!parts.length || level - 1 >= parts.length) return undefined;
      parts.length -= level - 1;
    }
    const moduleParts = module ? module.split('.') : [];
    const base = [...(level === 0 ? [] : parts), ...moduleParts].join('/');
    const candidates = [base ? `${base}/__init__.py` : '__init__.py', `${base}.py`];
    return candidates.find((candidate) => locators.has(candidate));
  }
  if (
    !specifier ||
    specifier.startsWith('/') ||
    specifier.includes('\\') ||
    specifier.includes('..') ||
    !(specifier.startsWith('.') || specifier.includes('/') || specifier.includes('.'))
  ) {
    return undefined;
  }
  const directory = importer.includes('/') ? importer.slice(0, importer.lastIndexOf('/')) : '.';
  const normalized = specifier.replace(/^\.\//u, '');
  const relative = joinPortableLocator(directory, normalized);
  if (relative && locators.has(relative)) return relative;
  if (locators.has(normalized)) return normalized;
  return undefined;
}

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
  admittedLocators: ReadonlySet<string>,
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
  const facts: GraphWorkspaceFact[] = [];
  const nativeCompactBatches: NonNullable<GraphFactBatch['nativeCompactBatch']>[] = [];
  const diagnostics: GraphDiagnostic[] = [];
  const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
  const reusedProcessing: GraphFactBatch['processing'][number][] = [];
  if (
    !native &&
    appendReusedLocatorFacts(
      {
        providerId: LANGUAGE_IMPORTS_PROVIDER_ID,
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
    if (!processing) throw new Error('Reused language-import shard has no processing record.');
    diagnostics.push(...processing.diagnostics);
    return {
      facts,
      processing,
      diagnostics,
      unknownZones,
    };
  }
  const language = languageFor(input.locator);
  if (!language) {
    return {
      facts,
      processing: {
        input: { locator: input.locator, digest: input.digest },
        provider: { id: manifest.id, version: manifest.version },
        stage: { id: 'declared-imports', version: manifest.version },
        outcome: 'omitted',
        diagnostics: [],
      },
      diagnostics,
      unknownZones,
    };
  }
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
    if (native) {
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
    } else {
      request.pullTelemetry?.setPhase('language-import-project');
      const subject = await request.resolveIdentity({
        namespace: 'workspai',
        kind: 'file',
        relativeLocator: input.locator,
        caseSensitivity: 'sensitive',
        scope: request.scope,
      });
      if (!subject.accepted) throw new Error('Source identity could not be resolved.');
      const imports = [...new Set(extractImports(source, language))].sort((left, right) =>
        left.localeCompare(right)
      );
      for (const [importIndex, imported] of imports.entries()) {
        if (factBudget.remaining <= 0) {
          outcome = 'omitted';
          unknownZones.push({
            code: 'graph.language-imports-truncated',
            scope: input.locator,
            reason: 'Declared import facts exceeded the provider output budget.',
          });
          break;
        }
        const resolvedFile = resolveDeclaredImportLocator(
          input.locator,
          imported,
          admittedLocators,
          language
        );
        const target = await request.resolveIdentity(
          resolvedFile
            ? {
                namespace: 'workspai',
                kind: 'file',
                relativeLocator: resolvedFile,
                caseSensitivity: 'sensitive',
                scope: request.scope,
              }
            : {
                namespace: `${language}-module`,
                kind: 'module',
                relativeLocator: importedModuleLocator(imported),
                caseSensitivity: language === 'dotnet' ? 'insensitive' : 'sensitive',
                scope: request.scope,
              }
        );
        if (!target.accepted) throw new Error('Imported module identity could not be resolved.');
        facts.push({
          factId: `fact:language-import:${String(inputIndex).padStart(8, '0')}:${String(importIndex).padStart(8, '0')}:${input.digest.value}`,
          factType: 'source.declared-import',
          subject: subject.value.reference,
          predicate: 'imports',
          object: target.value.reference,
          scope: request.scope,
          evidence: [
            {
              id: `evidence:language-import:${String(inputIndex).padStart(8, '0')}`,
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
          extensions: Object.freeze({ moduleSpecifier: imported }),
        });
        factBudget.remaining -= 1;
      }
      dynamic = unsupportedDynamicSyntax(source, language);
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
        id: `${languageFor(input.locator) ?? 'unknown'}-declared-imports`,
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
  const eligible = supportedInputs(request.inputs);
  const selectedLocators = new Set(
    selectBalancedMatrixSources(
      eligible.map((input) => input.locator),
      matrixSourceExtractionBudget(eligible.length)
    )
  );
  const inputs = eligible.filter((input) => selectedLocators.has(input.locator));
  const admittedLocators = new Set(request.inputs.map((input) => input.locator));
  const native = request.consumeObservedEdgeNativeCompact
    ? await options.loadNative?.()
    : undefined;
  if (
    request.consumeObservedEdgeNativeCompact &&
    (!native?.sourcePipelineCommand ||
      !native.openSourcePipelineSession ||
      !native.releaseSourcePipelineSession)
  )
    throw new Error('language-native-unavailable');
  const importSession = native
    ? openEcmascriptImportSession(native, [...admittedLocators])
    : undefined;
  try {
    const sampled = inputs.length < eligible.length;
    const receiptUnknownZones: GraphFactBatch['unknownZones'][number][] = sampled
      ? [
          {
            code: 'graph.language-imports-truncated',
            scope: '.',
            reason: `Declared-import extraction sampled ${String(inputs.length)} of ${String(eligible.length)} matrix source files; omitted files remain unknown.`,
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
          expected: eligible.length,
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
        admittedLocators,
        factBudget,
        native,
        importSession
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

export function createLanguageImportsOracleProvider(
  options: { readonly loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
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
    detect: (request) => {
      const languages = new Set(
        request.availableInputs
          .map(languageFor)
          .filter((language): language is Language => language !== null)
      );
      const matchedInputs = [...languages].sort().map((language) => `${language}-source`);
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
        options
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
    partitionStream: (request) => streamLanguageImportBatches(manifest, request, options),
  };
}
