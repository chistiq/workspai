// Pre-deletion semantic oracle. Provider version labels the current comparison contract.
// Never imported by the product runtime.
import {
  noteNativeCallGraph,
  noteNativeCallGraphMeasurement,
} from '../../src/application/native-call-graph-telemetry.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphEntityReference,
  type GraphFactBatch,
  type GraphProviderCollectionRequest,
  type GraphProviderInput,
  type GraphProviderRuntime,
  type GraphStructuralLanguage,
  type GraphUnknownZone,
  type GraphWorkspaceFact,
} from '../../src/contracts/index.js';
import { writeSync } from 'node:fs';
import type { GraphNativePort } from '../../src/ports/index.js';
import { extensionOf } from '../../src/providers/observed-edge-fact.js';
import {
  ObservedEdgeBuffer,
  projectObservedEdge,
  isNativeObservedEdge,
  encodeObservedEdgeGroup,
  type ProjectedObservedEdge,
} from './observed-edge-native-buffer-oracle.js';
import { isGeneratedSource } from '../../src/providers/generated-source.js';
import {
  MATRIX_SOURCE_EXTENSIONS,
  decodeMatrixSource,
  extractMatrixImportBindings,
  extractMatrixLocalImportLocators,
  extractMatrixReexportBindings,
  resolveMatrixImportBindingsFromClauses,
  resolveMatrixPythonImportBindingsFromClauses,
  resolveMatrixReexportBindingsFromClauses,
  matrixLanguageFor,
  matrixSameDirectoryPeers,
  matrixSourceExtractionBudget,
  matrixUsesNamedImports,
  scanMatrixCallSites,
  selectBalancedMatrixSources,
  type MatrixCallSite,
  type MatrixImportBinding,
  type MatrixReexportBinding,
} from '../../src/providers/matrix-source-language.js';
import { extractPublishedMatrixDeclarations } from '../../src/providers/route-native-declarations.js';
import {
  maskMatrixSourceLiteralsCached,
  matchAllInMatrixCodeView,
} from '../../src/providers/matrix-source-mask.js';
import { parseExportNameMap } from '../../src/providers/matrix-export-name-map.js';
import type { ProviderPullSlowPhase } from '../../src/providers/provider-stream-pull-telemetry.js';
import {
  SourceDeclarationsPrepareProfile,
  sourceDeclarationsPrepareProfileEnabled,
} from '../../src/providers/source-declarations-prepare-profile.js';
import { publishSourceDeclarationsStructuralBatchProductTelemetry } from '../../src/providers/structural-source-batch-product-telemetry.js';
import {
  RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION,
  rustNativeCallBindEnabled,
  rustStructuralSourceInvocationEnabled,
} from '../../src/providers/rust-structural-source-env.js';
import { rustSourcePipelineEnabled } from '../../src/application/rust-source-pipeline-env.js';
import { collectSourceDeclarationsViaPipeline } from '../../src/providers/source-declarations-pipeline.js';
import {
  rustStructuralSyntaxConfiguration,
  StructuralSourceRustBatchPrepare,
  type StructuralSourceRustBatchChunkReady,
} from '../../src/providers/structural-source-native-prepare.js';
import {
  sourceFileSyntaxCodeView,
  SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT,
  type NativeStructuralSourceFileSyntax,
  type SourceFileSyntax,
} from '../../src/providers/source-file-syntax.js';
import {
  contentAddressedCompute,
  contentAddressedFactKey,
  contentAddressedGet,
} from '../../src/providers/content-addressed-facts.js';
import { recordGraphDataMovement } from '../../src/application/data-movement.js';
import { recordGraphPhase } from '../../src/application/phase-metrics.js';
import {
  GRAPH_LOCATOR_FACT_SHARD_SCHEMA,
  appendReusedLocatorFacts,
  locatorCallEnvironmentDigest,
  lookupLocatorFactShard,
  materializeLocatorFactShardFacts,
  rememberLocatorFactShard,
  type GraphLocatorFactShard,
} from '../../src/application/locator-fact-shards.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../../src/conformance/portable-identifier-codec.js';

export const SOURCE_DECLARATIONS_PROVIDER_ID = 'workspai.graph.provider.source-declarations';
/**
 * Mandatory semantic implementation identity for this provider. Changing
 * detection, extraction, binding, call-resolution, identity, proof, or quality
 * semantics requires bumping this version (and/or
 * GRAPH_CALL_RESOLUTION_ENVIRONMENT_VERSION). Session reuse keys the full
 * manifest, so an unversioned implementation change would otherwise reuse
 * stale facts.
 */
export const GRAPH_SOURCE_DECLARATIONS_PROVIDER_VERSION = '0.1.4-candidate' as const;

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_FACTS = 500_000;
export const MAX_SYMBOLS_PER_FILE = SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT;
export const MAX_CALLS_PER_SYMBOL = 512;
export const NATIVE_DECLARATION_MIN_FILES = 24;

export interface GraphSourceDeclarationProviderOptions {
  readonly native?: GraphNativePort;
  readonly loadNative?: () => Promise<GraphNativePort | undefined>;
}

interface DeclaredSymbol {
  readonly name: string;
  readonly detail: 'function' | 'type' | 'value' | 'method';
  readonly line: number;
  readonly locator: string;
  readonly generated: boolean;
  /** Present when Rust projection already classified visibility. */
  readonly visible?: boolean;
  /** Present when Rust projection already classified default-export. */
  readonly isDefaultExport?: boolean;
  reference: GraphEntityReference | undefined;
}

type CallBinding = DeclaredSymbol | 'ambiguous' | undefined;

type CachedSourceSyntax = SourceFileSyntax;

interface SourceDeclarationShardExtras {
  readonly exportSignature: string;
  readonly dependencyLocators: readonly string[];
  readonly declared: readonly DeclaredSymbol[];
  readonly visible: readonly DeclaredSymbol[];
  readonly defaults: readonly DeclaredSymbol[];
  readonly exportPairs: readonly (readonly [string, string])[];
  readonly pythonAllNames: readonly string[] | undefined;
  readonly reexports: readonly MatrixReexportBinding[];
  readonly scanCoverage?: SourceDeclarationScanCoverage;
}

interface SourceDeclarationScanCoverage {
  externalCalls: number;
  excludedCalls: number;
  truncatedCalls: number;
}

function declarationBench(phase: string, startedAt: number): void {
  if (process.env.WORKSPAI_GRAPH_BENCH_CHILD !== '1') return;
  writeSync(
    2,
    `${JSON.stringify({
      schemaVersion: 'workspai.graph-producer-benchmark-progress.v1',
      event: 'declaration-split',
      phase,
      wallMs: Math.max(0, Math.round(performance.now() - startedAt)),
    })}\n`
  );
}

function isSourceDeclarationExtras(value: unknown): value is SourceDeclarationShardExtras {
  return (
    typeof value === 'object' && value !== null && 'exportSignature' in value && 'declared' in value
  );
}

function exportSignatureOf(
  visible: readonly DeclaredSymbol[],
  exportPairs: readonly (readonly [string, string])[]
): string {
  return [
    ...visible.map((symbol) => `${symbol.name}:${symbol.detail}`),
    ...exportPairs.map(([exported, local]) => `${exported}=${local}`),
  ]
    .sort((left, right) => left.localeCompare(right))
    .join('\0');
}

function indexFromExtras(extras: SourceDeclarationShardExtras): FileSymbolIndex {
  const visibleByName = new Map<string, DeclaredSymbol[]>();
  const allByName = new Map<string, DeclaredSymbol[]>();
  for (const symbol of extras.declared) {
    const all = allByName.get(symbol.name);
    if (all) all.push(symbol);
    else allByName.set(symbol.name, [symbol]);
  }
  for (const symbol of extras.visible) {
    const named = visibleByName.get(symbol.name);
    if (named) named.push(symbol);
    else visibleByName.set(symbol.name, [symbol]);
  }
  return {
    visible: extras.visible,
    visibleByName,
    allByName,
    visibleNames: new Set(visibleByName.keys()),
    defaults: extras.defaults,
  };
}

function sourceInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => MATRIX_SOURCE_EXTENSIONS.has(extensionOf(input.locator)))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

function extractSymbols(
  source: string,
  locator: string,
  native: GraphNativePort | undefined,
  codeView: string
): {
  readonly findings: readonly {
    name: string;
    detail: DeclaredSymbol['detail'];
    line: number;
  }[];
  readonly discovered: number;
  readonly truncated: boolean;
} {
  const all = extractPublishedMatrixDeclarations(
    source,
    matrixLanguageFor(locator),
    native,
    codeView
  ).declarations;
  return {
    findings: all.slice(0, MAX_SYMBOLS_PER_FILE),
    discovered: all.length,
    truncated: all.length > MAX_SYMBOLS_PER_FILE,
  };
}

function uniqueSymbols(symbols: readonly DeclaredSymbol[]): DeclaredSymbol[] {
  const seen = new Set<string>();
  const unique: DeclaredSymbol[] = [];
  for (const symbol of symbols) {
    const key = symbol.reference?.id ?? `${symbol.locator}:${symbol.detail}:${symbol.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(symbol);
  }
  return unique;
}

function named(symbols: readonly DeclaredSymbol[], name: string): DeclaredSymbol[] {
  return symbols.filter((symbol) => symbol.name === name);
}

function parsePythonAll(source: string, codeView: string): ReadonlySet<string> | undefined {
  if (codeView.length !== source.length) return undefined;
  const assigned = matchAllInMatrixCodeView(
    source,
    codeView,
    /^[^\S\r\n]*__all__\s*=\s*(\[[^\]]*\]|\([^)]*\))/gmu
  )[0];
  if (!assigned?.[1]) return undefined;
  const names = new Set<string>();
  for (const item of assigned[1].matchAll(/['"]([A-Za-z_][\w]*)['"]/gu)) {
    if (item[1]) names.add(item[1]);
  }
  return names;
}

function isVisibleOutsideFile(
  symbol: DeclaredSymbol,
  language: ReturnType<typeof matrixLanguageFor>,
  _source: string | undefined,
  lines: readonly string[] | undefined,
  exportMap: ReadonlyMap<string, string> | undefined,
  pythonAll: ReadonlySet<string> | undefined
): boolean {
  if (language === 'go') return /^[A-Z]/u.test(symbol.name);
  if (language === 'python') {
    if (pythonAll) return pythonAll.has(symbol.name);
    return !symbol.name.startsWith('_');
  }
  if (language === 'node' || language === null) {
    const line = lines?.[symbol.line - 1] ?? '';
    if (/^\s*export\b/u.test(line)) return true;
    if (!exportMap) return false;
    for (const exported of exportMap.values()) {
      if (exported === symbol.name) return true;
    }
    return false;
  }
  if (language === 'rust') {
    const line = lines?.[symbol.line - 1] ?? '';
    return /^\s*pub(?:\s|\()/u.test(line);
  }
  if (language === 'java' || language === 'kotlin' || language === 'dotnet') {
    const line = lines?.[symbol.line - 1] ?? '';
    return !/\bprivate\b/u.test(line);
  }
  return true;
}

type StructuralMatrixChannelMetrics = {
  nativeRustCodeViewUsed: number;
  typescriptMatrixRemaskCount: number;
  rustCodeViewLengthMismatchCount: number;
};

function structuralMatrixCodeView(
  source: string,
  language: GraphStructuralLanguage | null,
  contentDigest: string,
  codeView: string | undefined,
  metrics?: StructuralMatrixChannelMetrics
): string {
  if (codeView !== undefined && codeView.length === source.length) {
    if (metrics) metrics.nativeRustCodeViewUsed += 1;
    return codeView;
  }
  if (metrics) {
    if (codeView !== undefined) metrics.rustCodeViewLengthMismatchCount += 1;
    metrics.typescriptMatrixRemaskCount += 1;
  }
  return maskMatrixSourceLiteralsCached(source, language, contentDigest);
}

function defaultExportSymbols(
  symbols: readonly DeclaredSymbol[],
  source: string | undefined,
  lines: readonly string[] | undefined,
  codeView: string | undefined
): DeclaredSymbol[] {
  if (!source || !lines) return [];
  const direct = symbols.filter((symbol) =>
    /^\s*export\s+default\b/u.test(lines[symbol.line - 1] ?? '')
  );
  if (direct.length > 0) return direct;
  if (!codeView || codeView.length !== source.length) {
    for (const line of lines) {
      const identifier = line.match(/^\s*export\s+default\s+([A-Za-z_$][\w$]*)/u);
      if (identifier?.[1]) {
        return symbols.filter((symbol) => symbol.name === identifier[1]);
      }
    }
    return [];
  }
  for (const match of matchAllInMatrixCodeView(
    source,
    codeView,
    /^[^\S\r\n]*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?/gmu
  )) {
    const name = match[1];
    if (!name) continue;
    return symbols.filter((symbol) => symbol.name === name);
  }
  return [];
}

function importedCallCandidates(
  name: string,
  bindings: readonly MatrixImportBinding[],
  indexes: ReadonlyMap<string, FileSymbolIndex>,
  exportMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
  reexportsByFile: ReadonlyMap<string, readonly MatrixReexportBinding[]>
): DeclaredSymbol[] {
  noteNativeCallGraph('typescriptCandidateWalks');
  const matches: DeclaredSymbol[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    matches.push(
      ...symbolsForExportedName({
        locator: binding.locator,
        exportedName: binding.exportedName,
        localName: binding.localName,
        callName: name,
        indexes,
        exportMaps,
        reexportsByFile,
        seen,
        depth: 0,
      })
    );
  }
  return uniqueDeclaredSymbols(matches);
}

function uniqueDeclaredSymbols(symbols: readonly DeclaredSymbol[]): DeclaredSymbol[] {
  const seen = new Set<string>();
  const unique: DeclaredSymbol[] = [];
  for (const symbol of symbols) {
    const key = `${symbol.locator}:${symbol.detail}:${symbol.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(symbol);
  }
  return unique;
}

interface FileSymbolIndex {
  readonly visible: readonly DeclaredSymbol[];
  readonly visibleByName: ReadonlyMap<string, readonly DeclaredSymbol[]>;
  readonly allByName: ReadonlyMap<string, readonly DeclaredSymbol[]>;
  readonly visibleNames: ReadonlySet<string>;
  readonly defaults: readonly DeclaredSymbol[];
}

function buildFileSymbolIndex(
  locator: string,
  symbols: readonly DeclaredSymbol[],
  sources: ReadonlyMap<string, string>,
  codeViews: ReadonlyMap<string, string>,
  linesByFile: ReadonlyMap<string, readonly string[]>,
  exportMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
  pythonAllByFile: ReadonlyMap<string, ReadonlySet<string> | undefined>
): FileSymbolIndex {
  const language = matrixLanguageFor(locator);
  const source = sources.get(locator);
  const lines = linesByFile.get(locator);
  const exportMap = exportMaps.get(locator);
  const pythonAll = pythonAllByFile.get(locator);
  const projectedVisibility =
    symbols.length > 0 && symbols.every((symbol) => symbol.visible !== undefined);
  const projectedDefaults =
    symbols.length > 0 && symbols.every((symbol) => symbol.isDefaultExport !== undefined);
  const visible: DeclaredSymbol[] = [];
  const visibleByName = new Map<string, DeclaredSymbol[]>();
  const allByName = new Map<string, DeclaredSymbol[]>();
  for (const symbol of symbols) {
    const all = allByName.get(symbol.name);
    if (all) all.push(symbol);
    else allByName.set(symbol.name, [symbol]);
    const isVisible = projectedVisibility
      ? Boolean(symbol.visible)
      : isVisibleOutsideFile(symbol, language, source, lines, exportMap, pythonAll);
    if (!isVisible) continue;
    visible.push(symbol);
    const named = visibleByName.get(symbol.name);
    if (named) named.push(symbol);
    else visibleByName.set(symbol.name, [symbol]);
  }
  return {
    visible,
    visibleByName,
    allByName,
    visibleNames: new Set(visibleByName.keys()),
    defaults: projectedDefaults
      ? symbols.filter((symbol) => symbol.isDefaultExport)
      : defaultExportSymbols(symbols, source, lines, codeViews.get(locator)),
  };
}

function symbolsForExportedName(input: {
  readonly locator: string;
  readonly exportedName: string;
  readonly localName: string;
  readonly callName: string;
  readonly indexes: ReadonlyMap<string, FileSymbolIndex>;
  readonly exportMaps: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly reexportsByFile: ReadonlyMap<string, readonly MatrixReexportBinding[]>;
  readonly seen: Set<string>;
  readonly depth: number;
}): DeclaredSymbol[] {
  if (input.exportedName !== '*' && input.localName !== input.callName) return [];
  if (input.depth > 8) return [];
  const token = `${input.locator}\0${input.exportedName}\0${input.callName}`;
  if (input.seen.has(token)) return [];
  input.seen.add(token);
  const index = input.indexes.get(input.locator);
  const matches: DeclaredSymbol[] = [];
  if (index) {
    if (input.exportedName === '*') {
      if (input.localName !== '*' && input.localName !== input.callName) {
        // namespace import: calls are member-shaped and not resolved here
      } else {
        matches.push(...(index.visibleByName.get(input.callName) ?? []));
      }
    } else if (input.localName === input.callName) {
      if (input.exportedName === 'default') {
        matches.push(...index.defaults);
      } else {
        const localName =
          input.exportMaps.get(input.locator)?.get(input.exportedName) ?? input.exportedName;
        const pool =
          matrixLanguageFor(input.locator) === 'python' ? index.allByName : index.visibleByName;
        matches.push(...(pool.get(localName) ?? []));
      }
    }
  }
  const wanted = input.exportedName === '*' ? input.callName : input.exportedName;
  for (const reexport of input.reexportsByFile.get(input.locator) ?? []) {
    const followsStar = reexport.exportedName === '*';
    const followsNamed = reexport.exportedName === wanted;
    if (!followsStar && !followsNamed) continue;
    matches.push(
      ...symbolsForExportedName({
        ...input,
        locator: reexport.locator,
        exportedName: followsStar
          ? wanted
          : reexport.sourceExportedName === '*'
            ? wanted
            : reexport.sourceExportedName,
        // The binding alias survives a selected re-export hop.
        localName: input.callName,
        depth: input.depth + 1,
      })
    );
  }
  return matches;
}

export const DECLARATION_KEYWORD_LOOKBEHIND = 96;
export const CONSTRUCTOR_LOOKBEHIND = 16;

export function isKeywordDeclarationName(source: string, index: number): boolean {
  const start = Math.max(0, index - DECLARATION_KEYWORD_LOOKBEHIND);
  return /(?:^|[^A-Za-z0-9_$])(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|def|func|fn|fun)\s+$/u.test(
    source.slice(start, index)
  );
}

export function isConstructorCall(source: string, index: number): boolean {
  const start = Math.max(0, index - CONSTRUCTOR_LOOKBEHIND);
  return /(?:^|[^A-Za-z0-9_$])new\s+$/u.test(source.slice(start, index));
}

function isMemberCall(source: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && /[ \t]/u.test(source[cursor] ?? '')) cursor -= 1;
  return source[cursor] === '.';
}

function memberReceiver(source: string, index: number): string | undefined {
  let cursor = index - 1;
  while (cursor >= 0 && /[ \t]/u.test(source[cursor] ?? '')) cursor -= 1;
  if (source[cursor] !== '.') return undefined;
  cursor -= 1;
  if (source[cursor] === '?') cursor -= 1;
  while (cursor >= 0 && /[ \t]/u.test(source[cursor] ?? '')) cursor -= 1;
  const end = cursor + 1;
  while (cursor >= 0 && /[A-Za-z0-9_$]/u.test(source[cursor] ?? '')) cursor -= 1;
  const name = source.slice(cursor + 1, end);
  return name || undefined;
}

function isLocalMemberReceiver(receiver: string): boolean {
  return receiver === 'this' || receiver === 'self' || receiver === 'super';
}

const EXTERNAL_FREE_CALL_NAMES = new Set([
  'Array',
  'BigInt',
  'Boolean',
  'Buffer',
  'Date',
  'Error',
  'Intl',
  'JSON',
  'Map',
  'Math',
  'Number',
  'Object',
  'Promise',
  'Proxy',
  'Reflect',
  'Set',
  'String',
  'Symbol',
  'console',
  'decodeURIComponent',
  'encodeURIComponent',
  'fetch',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
  'process',
  'require',
  'structuredClone',
  'dict',
  'getattr',
  'hasattr',
  'int',
  'isinstance',
  'len',
  'list',
  'print',
  'range',
  'setattr',
  'str',
  'super',
  'tuple',
  'type',
]);

function isExternalFreeCall(siteName: string, knownNames: ReadonlySet<string>): boolean {
  return !knownNames.has(siteName) && EXTERNAL_FREE_CALL_NAMES.has(siteName);
}

function materializeDeclaredSymbolSync(
  symbol: DeclaredSymbol,
  request: GraphProviderCollectionRequest
): GraphEntityReference {
  if (symbol.reference) return symbol.reference;
  const identityInput = {
    namespace: 'workspai' as const,
    kind: 'symbol' as const,
    relativeLocator: `${symbol.locator}:${symbol.detail}:${symbol.name}`,
    caseSensitivity: 'sensitive' as const,
    scope: request.scope,
  };
  const identity = request.resolveIdentitySync ? request.resolveIdentitySync(identityInput) : null;
  if (identity) {
    if (!identity.accepted) throw new Error('Symbol identity could not be resolved.');
    symbol.reference = identity.value.reference;
    return identity.value.reference;
  }
  throw new Error('materializeDeclaredSymbolSync requires resolveIdentitySync');
}

async function materializeDeclaredSymbol(
  symbol: DeclaredSymbol,
  request: GraphProviderCollectionRequest
): Promise<GraphEntityReference> {
  if (symbol.reference) return symbol.reference;
  if (request.resolveIdentitySync) {
    return materializeDeclaredSymbolSync(symbol, request);
  }
  const identity = await request.resolveIdentity({
    namespace: 'workspai',
    kind: 'symbol',
    relativeLocator: `${symbol.locator}:${symbol.detail}:${symbol.name}`,
    caseSensitivity: 'sensitive',
    scope: request.scope,
  });
  if (!identity.accepted) throw new Error('Symbol identity could not be resolved.');
  symbol.reference = identity.value.reference;
  return identity.value.reference;
}

function preferCallable(matches: readonly DeclaredSymbol[]): CallBinding {
  const unique = uniqueSymbols(matches);
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  const behavioral = unique.filter(
    (symbol) => symbol.detail === 'function' || symbol.detail === 'method'
  );
  if (behavioral.length === 1) return behavioral[0];
  if (behavioral.length > 1) return 'ambiguous';
  const types = unique.filter((symbol) => symbol.detail === 'type');
  if (types.length === 1) return types[0];
  return 'ambiguous';
}

/**
 * Local unique wins. Authored imports then authored same-package peers.
 * Generated names stay in the call-target index as unique targets and never
 * create name collisions against authored symbols or against each other unless
 * no authored candidate exists and several generated symbols share the name.
 * Unreferenced generated internals are not materialized as define facts.
 */
function resolveCallTarget(
  name: string,
  local: readonly DeclaredSymbol[],
  imported: readonly DeclaredSymbol[],
  peers: readonly DeclaredSymbol[]
): CallBinding {
  noteNativeCallGraph('typescriptTargetResolves');
  const localHit = preferCallable(named(local, name));
  if (localHit !== undefined) return localHit;
  const authoredImported = preferCallable(imported.filter((symbol) => !symbol.generated));
  if (authoredImported !== undefined) return authoredImported;
  const authoredPeers = preferCallable(
    named(
      peers.filter((symbol) => !symbol.generated),
      name
    )
  );
  if (authoredPeers !== undefined) return authoredPeers;
  return preferCallable([...imported, ...named(peers, name)].filter((symbol) => symbol.generated));
}

function callBindSymbolKey(symbol: {
  readonly locator: string;
  readonly name: string;
  readonly detail: string;
}): string {
  return `${symbol.locator}\0${symbol.detail}\0${symbol.name}`;
}

function internCallBindSymbol(
  table: {
    readonly locator: string;
    readonly name: string;
    readonly detail: string;
    readonly generated: boolean;
  }[],
  indexByKey: Map<string, number>,
  symbol: DeclaredSymbol
): number {
  const key = callBindSymbolKey(symbol);
  const existing = indexByKey.get(key);
  if (existing !== undefined) return existing;
  const index = table.length;
  table.push({
    locator: symbol.locator,
    name: symbol.name,
    detail: symbol.detail,
    generated: symbol.generated,
  });
  indexByKey.set(key, index);
  return index;
}

function resolveCallTargetsViaNativeBatch(
  native: GraphNativePort | undefined,
  queries: readonly {
    readonly name: string;
    readonly local: readonly DeclaredSymbol[];
    readonly imported: readonly DeclaredSymbol[];
    readonly peers: readonly DeclaredSymbol[];
  }[]
): CallBinding[] | undefined {
  if (!native?.resolveCallTargetsBatch || queries.length === 0) return undefined;
  const symbols: {
    locator: string;
    name: string;
    detail: string;
    generated: boolean;
  }[] = [];
  const indexByKey = new Map<string, number>();
  const wireQueries = queries.map((query) => ({
    name: query.name,
    local: query.local.map((symbol) => internCallBindSymbol(symbols, indexByKey, symbol)),
    imported: query.imported.map((symbol) => internCallBindSymbol(symbols, indexByKey, symbol)),
    peers: query.peers.map((symbol) => internCallBindSymbol(symbols, indexByKey, symbol)),
  }));
  const batch = native.resolveCallTargetsBatch({ symbols, queries: wireQueries });
  if (batch.status !== 'complete' || !batch.results || batch.results.length !== queries.length) {
    return undefined;
  }
  const byKey = new Map<string, DeclaredSymbol>();
  for (const query of queries) {
    for (const symbol of [...query.local, ...query.imported, ...query.peers]) {
      byKey.set(callBindSymbolKey(symbol), symbol);
    }
  }
  return batch.results.map((result) => {
    if (result.kind === 'none') return undefined;
    if (result.kind === 'ambiguous') return 'ambiguous';
    return byKey.get(callBindSymbolKey(result.symbol));
  });
}

type CallGraphFileContext = {
  local: readonly DeclaredSymbol[];
  imported: readonly DeclaredSymbol[];
  peers: readonly DeclaredSymbol[];
  bindings: readonly MatrixImportBinding[];
};

function resolveCallGraphViaNativeBatch(
  native: GraphNativePort,
  owners: readonly { locator: string; count: number }[],
  pending: ReadonlyMap<string, readonly PendingCallBindQuery[]>,
  contexts: ReadonlyMap<string, CallGraphFileContext>,
  indexes: ReadonlyMap<string, FileSymbolIndex>,
  exports: ReadonlyMap<string, ReadonlyMap<string, string>>,
  reexports: ReadonlyMap<string, readonly MatrixReexportBinding[]>
): CallBinding[] | undefined {
  if (!native.resolveCallTargetsBatch) return undefined;
  const symbols: { locator: string; name: string; detail: string; generated: boolean }[] = [];
  const originals: DeclaredSymbol[] = [];
  const objectIds = new WeakMap<DeclaredSymbol, number>();
  const byIndex = new Map<string, number>();
  const ids = (pool: readonly DeclaredSymbol[]) =>
    pool.map((symbol) => {
      const cached = objectIds.get(symbol);
      if (cached !== undefined) return cached;
      const id = internCallBindSymbol(symbols, byIndex, symbol);
      originals[id] ??= symbol;
      objectIds.set(symbol, id);
      return id;
    });
  const fileIds = new Map<string, number>();
  const files = [...indexes].map(([locator, index], i) => {
    fileIds.set(locator, i);
    const context = contexts.get(locator);
    const language = matrixLanguageFor(locator);
    return {
      locator,
      namedImports: matrixUsesNamedImports(language),
      python: language === 'python',
      local: ids(context?.local ?? [...index.allByName.values()].flat()),
      visible: ids(index.visible),
      defaults: ids(index.defaults),
      imported: ids(context?.imported ?? []),
      peers: ids(context?.peers ?? []),
      bindings: context?.bindings ?? [],
      exports: [...(exports.get(locator) ?? [])],
      reexports: reexports.get(locator) ?? [],
    };
  });
  const queries = owners.flatMap((owner) =>
    (pending.get(owner.locator) ?? []).map((q) => ({
      fileIndex: fileIds.get(owner.locator),
      name: q.name,
      receiver: q.receiver,
      member: q.member,
      local: [],
      imported: [],
      peers: [],
    }))
  );
  const result = native.resolveCallTargetsBatch({ symbols, indexedFiles: files, queries });
  if (result.status !== 'complete' || result.results?.length !== queries.length) return undefined;
  noteNativeCallGraphMeasurement(result.metrics);
  noteNativeCallGraph('nativeIndexedFiles', files.length);
  noteNativeCallGraph('nativeQueries', queries.length);
  return result.results.map((hit) =>
    hit.kind === 'none'
      ? undefined
      : hit.kind === 'ambiguous'
        ? 'ambiguous'
        : (() => {
            if (hit.symbolIndex === undefined || !originals[hit.symbolIndex])
              throw new Error('native-call-graph-target-index');
            return originals[hit.symbolIndex];
          })()
  );
}

type PendingCallBindQuery = {
  readonly site: MatrixCallSite;
  readonly name: string;
  readonly local: readonly DeclaredSymbol[];
  readonly imported: readonly DeclaredSymbol[];
  readonly peers: readonly DeclaredSymbol[];
  readonly receiver?: string;
  readonly member?: boolean;
};

function collectPendingCallBindQueries(input: {
  readonly source: string;
  readonly language: ReturnType<typeof matrixLanguageFor>;
  readonly callSites: readonly MatrixCallSite[];
  readonly importBindings: readonly MatrixImportBinding[];
  readonly localSymbols: readonly DeclaredSymbol[];
  readonly importedSymbols: readonly DeclaredSymbol[];
  readonly peerSymbols: readonly DeclaredSymbol[];
  readonly knownNames: ReadonlySet<string>;
  readonly symbolIndexes: ReadonlyMap<string, FileSymbolIndex>;
  readonly exportMaps: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly reexportsByFile: ReadonlyMap<string, readonly MatrixReexportBinding[]>;
  readonly fileScan: { externalCalls: number; excludedCalls: number; truncatedCalls: number };
  readonly indexedNative?: boolean;
}): PendingCallBindQuery[] {
  const pendingBinds: PendingCallBindQuery[] = [];
  const namedImportLanguage = matrixUsesNamedImports(input.language);
  const freeBindings = input.importBindings.filter(
    (binding) => binding.exportedName !== '*' || binding.localName === '*'
  );
  const freeCandidateCache = new Map<string, DeclaredSymbol[]>();
  const memberCandidateCache = new Map<string, DeclaredSymbol[]>();
  for (const site of input.callSites) {
    const projectedCall =
      site.excludeKeyword !== undefined ||
      site.excludeCtor !== undefined ||
      site.isMember !== undefined;
    if (
      (projectedCall
        ? Boolean(site.excludeKeyword)
        : isKeywordDeclarationName(input.source, site.index)) ||
      (projectedCall ? Boolean(site.excludeCtor) : isConstructorCall(input.source, site.index))
    ) {
      input.fileScan.excludedCalls += 1;
      continue;
    }
    const receiver = projectedCall ? site.receiver : memberReceiver(input.source, site.index);
    const member = projectedCall ? Boolean(site.isMember) : isMemberCall(input.source, site.index);
    const memberNamespace =
      member && receiver && !isLocalMemberReceiver(receiver)
        ? input.importBindings.filter(
            (binding) => binding.localName === receiver && binding.exportedName === '*'
          )
        : [];
    if (member && !(receiver && isLocalMemberReceiver(receiver)) && memberNamespace.length === 0) {
      input.fileScan.externalCalls += 1;
      continue;
    }
    if (!receiver && isExternalFreeCall(site.name, input.knownNames)) {
      input.fileScan.externalCalls += 1;
      continue;
    }
    if (!receiver && !input.knownNames.has(site.name)) {
      continue;
    }
    let importedHits: DeclaredSymbol[];
    if (input.indexedNative) {
      importedHits = [];
    } else if (member) {
      const cacheKey = `${receiver ?? ''}\0${site.name}`;
      const cached = memberCandidateCache.get(cacheKey);
      if (cached) {
        importedHits = cached;
      } else {
        importedHits = importedCallCandidates(
          site.name,
          memberNamespace,
          input.symbolIndexes,
          input.exportMaps,
          input.reexportsByFile
        );
        memberCandidateCache.set(cacheKey, importedHits);
      }
    } else {
      const cached = freeCandidateCache.get(site.name);
      if (cached) {
        importedHits = cached;
      } else {
        importedHits = importedCallCandidates(
          site.name,
          freeBindings,
          input.symbolIndexes,
          input.exportMaps,
          input.reexportsByFile
        );
        freeCandidateCache.set(site.name, importedHits);
      }
    }
    pendingBinds.push({
      site,
      name: site.name,
      receiver,
      member,
      local:
        receiver && member && namedImportLanguage && !isLocalMemberReceiver(receiver)
          ? []
          : input.localSymbols,
      imported: input.indexedNative
        ? []
        : [...importedHits, ...(member ? [] : named(input.importedSymbols, site.name))],
      peers: member ? [] : input.peerSymbols,
    });
  }
  return pendingBinds;
}

function warning(code: string, scope: string, message: string): GraphDiagnostic {
  return { code, severity: 'warning', path: scope, message };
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

const EMPTY_BATCH_DIAGNOSTICS: GraphFactBatch['diagnostics'] = Object.freeze([]);
const EMPTY_BATCH_UNKNOWN_ZONES: GraphFactBatch['unknownZones'] = Object.freeze([]);
const EMPTY_BATCH_UNSUPPORTED_ZONES: GraphFactBatch['unsupportedZones'] = Object.freeze([]);
const EMPTY_BATCH_COVERAGE: GraphFactBatch['coverage'] = Object.freeze([]);

function locatorFactBatch(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  input: GraphFactBatch['inputs'][number],
  processing: GraphFactBatch['processing'][number],
  facts: readonly ProjectedObservedEdge[],
  diagnostics: readonly GraphDiagnostic[],
  unknownZones: readonly GraphUnknownZone[],
  subpartition: number,
  native?: GraphNativePort
): GraphFactBatch {
  let compact: GraphFactBatch['nativeCompactBatch'];
  if (facts[0] && isNativeObservedEdge(facts[0])) {
    request.pullTelemetry?.setPhase('native-source-edge-encode');
    try {
      compact = encodeObservedEdgeGroup(native!, facts);
    } finally {
      request.pullTelemetry?.setPhase('yield-batch');
    }
  }
  const batchKey = subpartition === 0 ? input.locator : `${input.locator}\0${String(subpartition)}`;
  return {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeFactBatchIdentity(manifest.id, batchKey),
    scope: request.scope,
    inputs: [input],
    facts: compact ? [] : (facts as readonly GraphWorkspaceFact[]),
    ...(compact ? { nativeCompactBatch: compact } : {}),
    diagnostics: diagnostics.length === 0 ? EMPTY_BATCH_DIAGNOSTICS : diagnostics.slice(),
    coverage: EMPTY_BATCH_COVERAGE,
    unknownZones: unknownZones.length === 0 ? EMPTY_BATCH_UNKNOWN_ZONES : unknownZones.slice(),
    unsupportedZones: EMPTY_BATCH_UNSUPPORTED_ZONES,
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: processing.outcome === 'processed' ? 'complete' : 'partial',
    processing: [processing],
    ...(subpartition > 0 ? { semanticSubpartition: subpartition } : {}),
  };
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

function pushSourceDeclarationLocatorFact(
  fact: ProjectedObservedEdge,
  factBudget: { remaining: number },
  locatorFacts: GraphWorkspaceFact[],
  buffer: ObservedEdgeBuffer,
  pending: GraphFactBatch[],
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  input: GraphFactBatch['inputs'][number],
  processing: GraphFactBatch['processing'][number],
  diagnostics: readonly GraphDiagnostic[],
  unknownZones: readonly GraphUnknownZone[],
  native?: GraphNativePort
): boolean {
  if (factBudget.remaining <= 0) return false;
  factBudget.remaining -= 1;
  if (!isNativeObservedEdge(fact)) locatorFacts.push(fact);
  const flushed = buffer.push(fact);
  if (flushed && flushed.length > 0) {
    pending.push(
      locatorFactBatch(
        manifest,
        request,
        input,
        processing,
        flushed,
        diagnostics,
        unknownZones,
        buffer.nextSubpartition - 1,
        native
      )
    );
  }
  return true;
}

function drainLocatorFactBatches(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  input: GraphProviderInput,
  processingRecord: GraphFactBatch['processing'][number],
  diagnostics: readonly GraphDiagnostic[],
  unknownZones: readonly GraphUnknownZone[],
  buffer: ObservedEdgeBuffer,
  pending: GraphFactBatch[],
  native?: GraphNativePort
): GraphFactBatch[] {
  const batches = pending.splice(0, pending.length);
  const tail = buffer.finish();
  if (tail && tail.length > 0) {
    batches.push(
      locatorFactBatch(
        manifest,
        request,
        { locator: input.locator, digest: input.digest },
        processingRecord,
        tail,
        diagnostics,
        unknownZones,
        buffer.nextSubpartition - 1,
        native
      )
    );
  }
  // Fact-free accounting envelopes are handled by yieldLocatorBatches so the
  // product partitionStream path can skip encodeFactBatchIdentity entirely.
  return batches;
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
  const eligible = sourceInputs(request.inputs);
  const selectedLocators = selectBalancedMatrixSources(
    eligible.map((input) => input.locator),
    matrixSourceExtractionBudget(eligible.length)
  );
  const selected = new Set(selectedLocators);
  const inputs = eligible.filter((input) => selected.has(input.locator));
  const available = new Set(eligible.map((input) => input.locator));
  const digestByLocator = new Map(inputs.map((input) => [input.locator, input.digest.value]));
  const factBudget = { remaining: manifest.limits.maxFacts };
  const diagnostics: GraphDiagnostic[] = [];
  const unknownZones: GraphUnknownZone[] = [];
  const processing: GraphFactBatch['processing'][number][] = [];
  const symbolsByFile = new Map<string, DeclaredSymbol[]>();
  const sources = new Map<string, string>();
  const codeViews = new Map<string, string>();
  const ecmascriptReexportClausesByFile = new Map<
    string,
    NativeStructuralSourceFileSyntax['ecmascriptReexportClauses']
  >();
  const ecmascriptImportClausesByFile = new Map<
    string,
    NativeStructuralSourceFileSyntax['ecmascriptImportClauses']
  >();
  const pythonImportClausesByFile = new Map<
    string,
    NativeStructuralSourceFileSyntax['pythonImportClauses']
  >();
  const nativeStructuralLocators = new Set<string>();
  const rememberNativeStructuralOwnership = (locator: string, syntax: SourceFileSyntax): void => {
    if (syntax.kind !== 'native-structural-ir') return;
    nativeStructuralLocators.add(locator);
    ecmascriptReexportClausesByFile.set(locator, syntax.ecmascriptReexportClauses);
    ecmascriptImportClausesByFile.set(locator, syntax.ecmascriptImportClauses);
    pythonImportClausesByFile.set(locator, syntax.pythonImportClauses);
  };
  const files = new Map<string, GraphEntityReference>();
  const generated = new Set<string>();
  const linesByFile = new Map<string, string[]>();
  const exportMaps = new Map<string, Map<string, string>>();
  const pythonAllByFile = new Map<string, ReadonlySet<string> | undefined>();
  const reexportsByFile = new Map<string, MatrixReexportBinding[]>();
  const callSitesByFile = new Map<string, readonly MatrixCallSite[]>();
  let discoveredAuthoredSymbols = 0;
  let discoveredGeneratedSymbols = 0;
  let indexedGeneratedSymbols = 0;
  let emittedGeneratedSymbols = 0;
  let discoveredCalls = 0;
  let emittedCalls = 0;
  let truncated = false;
  if (inputs.length < eligible.length) {
    truncated = true;
    diagnostics.push(
      warning(
        'graph.source-declarations-truncated',
        '.',
        `Declaration extraction sampled ${String(inputs.length)} file(s) from ${String(eligible.length)} matrix source file(s).`
      )
    );
    unknownZones.push({
      code: 'graph.source-declarations-truncated',
      scope: '.',
      reason: `Declaration extraction sampled ${String(inputs.length)} of ${String(eligible.length)} matrix source files; omitted files remain unknown.`,
    });
  }
  assertUniqueInputLocators(request.inputs);
  streamState.coverage.eligible = eligible.length;
  streamState.coverage.inputs = inputs.length;
  yield {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
    scope: request.scope,
    inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
    facts: [],
    diagnostics: [...diagnostics],
    coverage: [
      {
        dimension: 'source-declarations',
        observed: inputs.length,
        expected: eligible.length,
      },
    ],
    unknownZones: [...unknownZones],
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: truncated ? 'partial' : 'complete',
    processing: inputs.map((input) => ({
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: { id: 'source-declarations-receipt', version: manifest.version },
      outcome: 'processed' as const,
      outputDigest: input.digest,
      diagnostics: [],
    })),
  };

  let native = options.native;
  const rustStructuralBatchEnabled = rustStructuralSourceInvocationEnabled();
  const nativeStartedAt = performance.now();
  if (
    !native &&
    options.loadNative &&
    (inputs.length >= NATIVE_DECLARATION_MIN_FILES ||
      rustStructuralBatchEnabled ||
      request.consumeObservedEdgeNativeCompact ||
      request.consumeCallGraphNative ||
      rustSourcePipelineEnabled())
  ) {
    native = await options.loadNative();
  }
  declarationBench('native-load', nativeStartedAt);
  const nativeEdges = request.consumeObservedEdgeNativeCompact === true;
  if (nativeEdges && !native?.encodeObservedEdgeCompact)
    throw new Error('observed-edge-native-unavailable');
  const notePullPhase = (phase: ProviderPullSlowPhase) => request.pullTelemetry?.setPhase(phase);
  notePullPhase('prepare');
  const prepareProfile = sourceDeclarationsPrepareProfileEnabled()
    ? new SourceDeclarationsPrepareProfile(true)
    : null;
  const profileOn = prepareProfile !== null;
  const prepareLifecycle = {
    totalInputCount: inputs.length,
    restoredCount: 0,
    nativeEligibleCount: 0,
    typescriptFallbackCount: 0,
    rejectedCount: 0,
    nativeRustCodeViewUsed: 0,
    typescriptMatrixRemaskCount: 0,
    rustCodeViewLengthMismatchCount: 0,
    nativeImportClauseConsumers: 0,
    nativeReexportClauseConsumers: 0,
    nativePythonImportClauseConsumers: 0,
    nativeCallSiteConsumers: 0,
    nativeCallBindConsumers: 0,
    typescriptCallBindCount: 0,
    typescriptImportScanCount: 0,
    typescriptExportScanCount: 0,
    typescriptCallScanCount: 0,
  };
  const pipelineEnabled = rustSourcePipelineEnabled();
  if (pipelineEnabled) {
    if (!native?.openSourcePipelineSession || !native.sourcePipelineCommand) {
      throw new Error('source-pipeline-native-unavailable');
    }
    // Opt-in SP1 is exclusive: no silent TS dual-run after native failure.
    // Legacy SD compute remains the default-off production path / test oracle.
    try {
      for await (const batch of collectSourceDeclarationsViaPipeline({
        manifest,
        request,
        inputs,
        native,
        maxSourceBytes: MAX_SOURCE_BYTES,
      })) {
        for (const row of batch.coverage) {
          if (row.dimension === 'source-generated-symbols-indexed') {
            for (const input of batch.inputs) streamState.generatedLocators.add(input.locator);
            streamState.coverage.indexedGeneratedSymbols += row.observed;
            streamState.coverage.discoveredGeneratedSymbols += row.expected ?? row.observed;
          } else if (row.dimension === 'source-generated-symbols-materialized') {
            streamState.coverage.emittedGeneratedSymbols += row.observed;
          } else if (row.dimension === 'source-declaration-symbols') {
            streamState.coverage.discoveredAuthoredSymbols += row.expected ?? row.observed;
          } else if (row.dimension === 'source-declaration-calls') {
            streamState.coverage.discoveredCalls += row.expected ?? row.observed;
          }
        }
        yield batch;
      }
    } catch (error) {
      if (process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_DEBUG === '1') {
        const message = error instanceof Error ? error.message : String(error);
        writeSync(2, `source-pipeline-fail-closed:${message}\n`);
      }
      throw error;
    }
    prepareLifecycle.nativeEligibleCount = inputs.length;
    return;
  }
  const matrixChannelMetrics: StructuralMatrixChannelMetrics = prepareLifecycle;
  let syntaxCacheHitCount = 0;
  let syntaxCacheMissCount = 0;
  let chunkFinalizeMs = 0;
  const publishSharedCodeView = (
    input: GraphProviderInput,
    sourceText: string,
    view: string | undefined
  ): void => {
    if (!view) return;
    request.sharedSourceAnalysis?.rememberStructuralCodeView(input, view, sourceText.length);
  };
  const publishSharedModuleSpecifiers = (
    input: GraphProviderInput,
    syntax: SourceFileSyntax
  ): void => {
    if (syntax.kind !== 'native-structural-ir') return;
    // Overflow sentinel → undefined: never publish a partial list as a shared hit.
    if (syntax.moduleSpecifiers === undefined) return;
    request.sharedSourceAnalysis?.rememberModuleSpecifiers(input, syntax.moduleSpecifiers);
  };

  const preparedFiles: {
    readonly inputIndex: number;
    readonly input: GraphProviderInput;
    readonly extracted: {
      readonly findings: CachedSourceSyntax['findings'];
      readonly discovered: number;
      readonly truncated: boolean;
    };
    readonly generatedFile: boolean;
    readonly inputDiagnostics: GraphDiagnostic[];
    readonly restored?: boolean;
    outcome: GraphFactBatch['processing'][number]['outcome'];
  }[] = [];
  const restoredShards = new Map<string, GraphLocatorFactShard>();
  const exportSignatures = new Map<string, string>();
  const dependencyLocatorsByFile = new Map<string, readonly string[]>();
  type IdentityResult = Awaited<ReturnType<GraphProviderCollectionRequest['resolveIdentity']>>;
  const resolveIdentitySync = request.resolveIdentitySync;
  type IdentityInput = Parameters<GraphProviderCollectionRequest['resolveIdentity']>[0];
  type FileIdentityJob =
    IdentityResult | Promise<IdentityResult> | { readonly identityInput: IdentityInput };
  const resolveFileIdentity = (locator: string): FileIdentityJob => {
    const input = {
      namespace: 'workspai' as const,
      kind: 'file' as const,
      relativeLocator: locator,
      caseSensitivity: 'sensitive' as const,
      scope: request.scope,
    };
    if (request.resolveIdentities) return { identityInput: input };
    return resolveIdentitySync ? resolveIdentitySync(input) : request.resolveIdentity(input);
  };
  const fileIdentityJobs: FileIdentityJob[] = [];

  const prepareStartedAt = performance.now();
  let prepareProfileFinished = false;
  let structuralBatchTelemetryForPublish:
    ReturnType<StructuralSourceRustBatchPrepare['metrics']['telemetry']> | undefined;
  const finishPrepareProfileOnce = (): void => {
    if (!profileOn || !prepareProfile || prepareProfileFinished) return;
    prepareProfileFinished = true;
    prepareProfile.notePreparePullMs(performance.now() - prepareStartedAt);
    prepareProfile.attributeExclusiveResidual('prepareOrchestration');
    prepareProfile.finish();
  };
  type PendingPreparedFile = Readonly<{
    readonly inputIndex: number;
    readonly input: GraphProviderInput;
    readonly source: string;
    readonly decoded: { readonly encodingFallback: boolean };
    readonly syntaxKey: string;
    readonly inputByteLength: number;
    readonly inputDiagnostics: GraphDiagnostic[];
  }>;
  const pendingPreparedBySyntaxKey = new Map<string, PendingPreparedFile[]>();
  const pushPendingPreparedConsumer = (syntaxKey: string, pending: PendingPreparedFile): void => {
    const existing = pendingPreparedBySyntaxKey.get(syntaxKey);
    if (existing) existing.push(pending);
    else pendingPreparedBySyntaxKey.set(syntaxKey, [pending]);
  };
  const pendingPreparedConsumerCount = (): number => {
    let total = 0;
    for (const consumers of pendingPreparedBySyntaxKey.values()) total += consumers.length;
    return total;
  };
  const applyNativeSyntaxAfterBatch = (
    pending: PendingPreparedFile,
    syntax: CachedSourceSyntax
  ): void => {
    if (syntax.kind === 'native-structural-ir') {
      rememberNativeStructuralOwnership(pending.input.locator, syntax);
    }
    const codeView = sourceFileSyntaxCodeView(syntax);
    const extracted = {
      findings: syntax.findings,
      discovered: syntax.discovered,
      truncated: syntax.truncated,
    };
    sources.set(pending.input.locator, pending.source);
    if (codeView !== undefined) codeViews.set(pending.input.locator, codeView);
    publishSharedCodeView(pending.input, pending.source, codeView);
    publishSharedModuleSpecifiers(pending.input, syntax);
    const projectedVisibility =
      syntax.findings.length > 0 &&
      syntax.findings.every((finding) => finding.visible !== undefined);
    // Line split only feeds TS visibility/default-export heuristics. Rust projection
    // already classified those for native IR, so skip the O(source) materialization.
    if (!projectedVisibility) {
      linesByFile.set(pending.input.locator, pending.source.split(/\r?\n/u));
    }
    exportMaps.set(pending.input.locator, new Map(syntax.exportPairs));
    pythonAllByFile.set(
      pending.input.locator,
      syntax.pythonAllNames ? new Set(syntax.pythonAllNames) : undefined
    );
    callSitesByFile.set(pending.input.locator, syntax.callSites);
    // Generated path classification belongs to the consumer locator, not the
    // shared content-keyed syntax entry (identical bytes may be authored too).
    if (isGeneratedSource(pending.input.locator, pending.source)) {
      generated.add(pending.input.locator);
      streamState.generatedLocators.add(pending.input.locator);
    }
    if (pending.decoded.encodingFallback) {
      const encoding = warning(
        'graph.source-declaration-encoding-fallback',
        pending.input.locator,
        'Source was admitted with a latin1 fallback after UTF-8 rejected the bytes; declarations remain observed under that encoding.'
      );
      diagnostics.push(encoding);
      pending.inputDiagnostics.push(encoding);
    }
    const generatedFile = generated.has(pending.input.locator);
    if (generatedFile) {
      discoveredGeneratedSymbols += extracted.discovered;
      indexedGeneratedSymbols += extracted.findings.length;
    } else discoveredAuthoredSymbols += extracted.discovered;
    if (extracted.truncated) {
      truncated = true;
      const truncation = warning(
        'graph.source-declarations-truncated',
        pending.input.locator,
        `Symbol extraction stopped at ${String(MAX_SYMBOLS_PER_FILE)} declarations; remaining declarations are unknown.`
      );
      diagnostics.push(truncation);
      pending.inputDiagnostics.push(truncation);
      unknownZones.push({
        code: 'graph.source-declarations-truncated',
        scope: pending.input.locator,
        reason: `File exceeded ${String(MAX_SYMBOLS_PER_FILE)} extracted declarations; omitted declarations remain unknown.`,
      });
    }
    preparedFiles.push({
      inputIndex: pending.inputIndex,
      input: pending.input,
      extracted,
      generatedFile,
      inputDiagnostics: pending.inputDiagnostics,
      outcome: 'processed',
    });
    fileIdentityJobs.push(resolveFileIdentity(pending.input.locator));
  };
  const onRustBatchChunkReady = (chunk: StructuralSourceRustBatchChunkReady): void => {
    const finalizeChunk = (): void => {
      for (const item of chunk.items) {
        const consumers = pendingPreparedBySyntaxKey.get(item.syntaxKey);
        if (!consumers || consumers.length === 0) continue;
        const syntax = chunk.syntaxByLocator.get(item.locator);
        if (!syntax) continue;
        pendingPreparedBySyntaxKey.delete(item.syntaxKey);
        for (const pending of consumers) {
          applyNativeSyntaxAfterBatch(pending, syntax);
        }
      }
    };
    const chunkStarted = performance.now();
    if (profileOn && prepareProfile) {
      prepareProfile.time('structuralBatchChunkLocalFinalize', finalizeChunk, {
        files: chunk.consumerFileCount,
      });
    } else {
      finalizeChunk();
    }
    chunkFinalizeMs += performance.now() - chunkStarted;
  };
  const rustStructuralBatch =
    rustStructuralBatchEnabled && native?.analyzeStructuralSourceBatch
      ? new StructuralSourceRustBatchPrepare(prepareProfile, onRustBatchChunkReady)
      : null;
  try {
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Source declaration collection was cancelled.');
      let fileScope = profileOn ? prepareProfile!.beginFile() : null;
      const inputDiagnostics: GraphDiagnostic[] = [];
      const shard = nativeEdges
        ? undefined
        : lookupLocatorFactShard({
            providerId: SOURCE_DECLARATIONS_PROVIDER_ID,
            locator: input.locator,
            inputDigest: input.digest.value,
            inputIndex,
          });
      if (shard && isSourceDeclarationExtras(shard.extras)) {
        const tRestored = profileOn ? performance.now() : 0;
        restoredShards.set(input.locator, shard);
        exportSignatures.set(input.locator, shard.extras.exportSignature);
        dependencyLocatorsByFile.set(input.locator, shard.extras.dependencyLocators);
        symbolsByFile.set(input.locator, [...shard.extras.declared]);
        exportMaps.set(input.locator, new Map(shard.extras.exportPairs));
        pythonAllByFile.set(
          input.locator,
          shard.extras.pythonAllNames ? new Set(shard.extras.pythonAllNames) : undefined
        );
        reexportsByFile.set(input.locator, [...shard.extras.reexports]);
        const fileRef = shard.facts.find(
          (fact) => fact.predicate === 'defines' || fact.predicate === 'exports'
        )?.subject;
        if (fileRef) files.set(input.locator, fileRef);
        preparedFiles.push({
          inputIndex,
          input,
          extracted: {
            findings: shard.extras.declared.map((symbol) => ({
              name: symbol.name,
              detail: symbol.detail,
              line: symbol.line,
            })),
            discovered: shard.extras.declared.length,
            truncated: false,
          },
          generatedFile:
            shard.extras.declared.length > 0 &&
            shard.extras.declared.every((symbol) => symbol.generated),
          inputDiagnostics,
          outcome: 'processed',
          restored: true,
        });
        if (profileOn && fileScope) {
          fileScope.add('preparedFileBookkeeping', performance.now() - tRestored, { files: 1 });
        }
        prepareLifecycle.restoredCount += 1;
        const tFileIdentity = profileOn ? performance.now() : 0;
        fileIdentityJobs.push(
          fileRef
            ? {
                accepted: true as const,
                value: { reference: fileRef, normalizedLocator: input.locator },
                issues: [],
              }
            : resolveFileIdentity(input.locator)
        );
        if (profileOn && fileScope) {
          fileScope.add('fileIdentityDispatch', performance.now() - tFileIdentity);
          fileScope.close();
        }
        continue;
      }
      try {
        const shared = request.sharedSourceAnalysis;
        const tRead = profileOn ? performance.now() : 0;
        const matrixDecoded = shared
          ? await shared.readMatrixDecoded(request, input, { maxBytes: MAX_SOURCE_BYTES })
          : undefined;
        if (profileOn && fileScope) {
          fileScope.add('inputReadCacheLookup', performance.now() - tRead, { files: 1 });
        }
        let bytes: Uint8Array | undefined;
        if (!matrixDecoded) {
          const tReadInput = profileOn ? performance.now() : 0;
          bytes = await request.readInput(input, {
            maxBytes: MAX_SOURCE_BYTES,
            signal: request.signal,
          });
          if (profileOn && fileScope) {
            fileScope.add('inputReadCacheLookup', performance.now() - tReadInput, { files: 1 });
          }
        }
        const tDecode = profileOn ? performance.now() : 0;
        const decoded = matrixDecoded ?? decodeMatrixSource(bytes!);
        if (profileOn && fileScope) {
          fileScope.add('matrixDecode', performance.now() - tDecode, {
            files: 1,
            inputBytes: matrixDecoded?.inputByteLength ?? bytes!.byteLength,
          });
        }
        const source = decoded.text;
        const language = matrixLanguageFor(input.locator);
        recordGraphPhase('languageClassification', { files: 1, invocations: 1 });
        const inputByteLength = matrixDecoded?.inputByteLength ?? bytes!.byteLength;
        const sourceUtf8ByteLength = decoded.sourceUtf8ByteLength;
        const tSyntaxKey = profileOn ? performance.now() : 0;
        const rustStructuralActive = rustStructuralBatch !== null;
        const syntaxKey = contentAddressedFactKey({
          extractorId: SOURCE_DECLARATIONS_PROVIDER_ID,
          extractorVersion: `${manifest.version}:syntax:code-view`,
          contentDigest: input.digest.value,
          configuration: rustStructuralActive
            ? rustStructuralSyntaxConfiguration(language, native?.artifactDigest?.value)
            : `${language ?? 'unknown'}:${native?.extractDeclarations ? 'native' : 'typescript'}`,
        });
        let syntax = contentAddressedGet<CachedSourceSyntax>(syntaxKey);
        const syntaxCacheHit = syntax !== undefined;
        if (syntaxCacheHit) syntaxCacheHitCount += 1;
        else syntaxCacheMissCount += 1;
        if (profileOn && fileScope) {
          fileScope.add('syntaxCacheLookup', performance.now() - tSyntaxKey, { files: 1 });
        }
        if (!syntax) {
          if (rustStructuralBatch) {
            prepareLifecycle.nativeEligibleCount += 1;
            // Close local file attribution before batch enqueue/flush so global
            // structuralBatch* buckets own that wall without overlapping residual.
            if (profileOn && fileScope) {
              fileScope.close();
            }
            rustStructuralBatch.enqueue(
              {
                locator: input.locator,
                source,
                language,
                syntaxKey,
                encodingFallback: decoded.encodingFallback,
                sourceUtf8ByteLength,
              },
              native
            );
            rustStructuralBatch.flushCompleteChunks(native);
            syntax = contentAddressedGet<CachedSourceSyntax>(syntaxKey);
            if (!syntax && rustStructuralBatch.includesPendingSyntaxKey(syntaxKey)) {
              pushPendingPreparedConsumer(syntaxKey, {
                inputIndex,
                input,
                source,
                decoded,
                syntaxKey,
                inputByteLength,
                inputDiagnostics,
              });
              continue;
            }
            // File materialized in this flush; reopen local attribution for apply.
            if (profileOn && prepareProfile) {
              fileScope = prepareProfile.beginFile();
            }
          }
        }
        if (!syntax) {
          if (rustStructuralBatch) prepareLifecycle.typescriptFallbackCount += 1;
          const tComputeOuter = profileOn ? performance.now() : 0;
          let innerSyntaxBucketMs = 0;
          syntax = contentAddressedCompute(syntaxKey, (): CachedSourceSyntax => {
            const tMask = profileOn ? performance.now() : 0;
            const codeView = shared
              ? shared.matrixStructuralCodeView(input, matrixDecoded!)
              : maskMatrixSourceLiteralsCached(source, language, input.digest.value);
            if (profileOn && fileScope) {
              const maskMs = performance.now() - tMask;
              fileScope.add('structuralMasking', maskMs, { files: 1, inputBytes: inputByteLength });
              innerSyntaxBucketMs += maskMs;
            }
            if (!shared) {
              recordGraphPhase('parse', {
                wallMs: 0,
                files: 1,
                bytes: inputByteLength,
                cacheMisses: 1,
              });
            } else {
              recordGraphPhase('parse', { files: 1, cacheHits: 1, bytes: inputByteLength });
            }
            const tExtract = profileOn ? performance.now() : 0;
            const extractedSymbols = extractSymbols(source, input.locator, native, codeView);
            if (profileOn && fileScope) {
              const extractMs = performance.now() - tExtract;
              fileScope.add('declarationExtraction', extractMs, {
                files: 1,
                symbolsProduced: extractedSymbols.findings.length,
              });
              innerSyntaxBucketMs += extractMs;
            }
            if (native?.extractDeclarations) {
              recordGraphPhase('nodeNativeBoundary', {
                wallMs: 0,
                files: 1,
              });
              recordGraphDataMovement('nativeBoundary');
            }
            const tPython = profileOn ? performance.now() : 0;
            const pythonAll = language === 'python' ? parsePythonAll(source, codeView) : undefined;
            if (profileOn && fileScope) {
              const pyMs = performance.now() - tPython;
              if (pyMs > 0) {
                fileScope.add('pythonMetadata', pyMs, { files: 1 });
                innerSyntaxBucketMs += pyMs;
              }
            }
            recordGraphPhase('extract', {
              wallMs: 0,
              files: 1,
              facts: extractedSymbols.findings.length,
              cacheMisses: 1,
            });
            const tExport = profileOn ? performance.now() : 0;
            const exportPairs = shared
              ? shared.matrixExportPairs(input, matrixDecoded!)
              : Object.freeze([...parseExportNameMap(source, codeView)]);
            if (profileOn && fileScope) {
              const exportMs = performance.now() - tExport;
              fileScope.add('exportParsing', exportMs, { files: 1 });
              innerSyntaxBucketMs += exportMs;
            }
            const tCalls = profileOn ? performance.now() : 0;
            const callSites = shared
              ? shared.matrixCallSites(input, matrixDecoded!)
              : Object.freeze(scanMatrixCallSites(source, language, codeView));
            if (profileOn && fileScope) {
              const callMs = performance.now() - tCalls;
              fileScope.add('callSiteScanning', callMs, {
                files: 1,
                callsProduced: callSites.length,
              });
              innerSyntaxBucketMs += callMs;
            }
            const tGenerated = profileOn ? performance.now() : 0;
            const generatedFile = isGeneratedSource(input.locator, source);
            if (profileOn && fileScope) {
              const genMs = performance.now() - tGenerated;
              fileScope.add('generatedSourceDetection', genMs, { files: 1 });
              innerSyntaxBucketMs += genMs;
            }
            return {
              encodingFallback: decoded.encodingFallback,
              generated: generatedFile,
              kind: 'typescript-syntax',
              codeView,
              findings: extractedSymbols.findings,
              discovered: extractedSymbols.discovered,
              truncated: extractedSymbols.truncated,
              exportPairs,
              pythonAllNames: pythonAll ? Object.freeze([...pythonAll]) : undefined,
              callSites,
            };
          });
          if (profileOn && fileScope) {
            const computeMs = performance.now() - tComputeOuter;
            fileScope.add(
              'syntaxCacheComputeOverhead',
              Math.max(0, computeMs - innerSyntaxBucketMs)
            );
          }
        }
        if (!syntax) {
          throw new Error('Source syntax extraction did not produce a snapshot.');
        }
        if (syntax.kind === 'native-structural-ir') {
          rememberNativeStructuralOwnership(input.locator, syntax);
        }
        if (syntaxCacheHit) {
          recordGraphPhase('parse', { files: 1, cacheHits: 1, bytes: inputByteLength });
          recordGraphPhase('extract', { files: 1, cacheHits: 1, facts: syntax.findings.length });
          if (profileOn && prepareProfile) {
            prepareProfile.recordStats('structuralMasking', { files: 1, cacheHits: 1 });
            prepareProfile.recordStats('declarationExtraction', {
              files: 1,
              cacheHits: 1,
              symbolsProduced: syntax.findings.length,
            });
          }
        }
        const codeView = sourceFileSyntaxCodeView(syntax);
        const extracted = {
          findings: syntax.findings,
          discovered: syntax.discovered,
          truncated: syntax.truncated,
        };
        const tRetained = profileOn ? performance.now() : 0;
        sources.set(input.locator, source);
        if (codeView !== undefined) codeViews.set(input.locator, codeView);
        publishSharedCodeView(input, source, codeView);
        publishSharedModuleSpecifiers(input, syntax);
        if (profileOn && fileScope) {
          fileScope.add('retainedIrBookkeeping', performance.now() - tRetained, {
            files: 1,
            retainedByteDelta: source.length + (codeView?.length ?? 0),
          });
        }
        const tLines = profileOn ? performance.now() : 0;
        linesByFile.set(input.locator, source.split(/\r?\n/u));
        if (profileOn && fileScope) {
          fileScope.add('lineIndexMaterialization', performance.now() - tLines, {
            files: 1,
            inputBytes: source.length,
          });
        }
        const tPreparedMaps = profileOn ? performance.now() : 0;
        exportMaps.set(input.locator, new Map(syntax.exportPairs));
        pythonAllByFile.set(
          input.locator,
          syntax.pythonAllNames ? new Set(syntax.pythonAllNames) : undefined
        );
        callSitesByFile.set(input.locator, syntax.callSites);
        if (profileOn && fileScope) {
          fileScope.add('preparedFileBookkeeping', performance.now() - tPreparedMaps, { files: 1 });
        }
        const tDiag = profileOn ? performance.now() : 0;
        if (isGeneratedSource(input.locator, source)) {
          generated.add(input.locator);
          streamState.generatedLocators.add(input.locator);
        }
        if (decoded.encodingFallback) {
          const encoding = warning(
            'graph.source-declaration-encoding-fallback',
            input.locator,
            'Source was admitted with a latin1 fallback after UTF-8 rejected the bytes; declarations remain observed under that encoding.'
          );
          diagnostics.push(encoding);
          inputDiagnostics.push(encoding);
        }
        const generatedFile = generated.has(input.locator);
        if (generatedFile) {
          discoveredGeneratedSymbols += extracted.discovered;
          indexedGeneratedSymbols += extracted.findings.length;
        } else discoveredAuthoredSymbols += extracted.discovered;
        if (extracted.truncated) {
          truncated = true;
          const truncation = warning(
            'graph.source-declarations-truncated',
            input.locator,
            `Symbol extraction stopped at ${String(MAX_SYMBOLS_PER_FILE)} declarations; remaining declarations are unknown.`
          );
          diagnostics.push(truncation);
          inputDiagnostics.push(truncation);
          unknownZones.push({
            code: 'graph.source-declarations-truncated',
            scope: input.locator,
            reason: `File exceeded ${String(MAX_SYMBOLS_PER_FILE)} extracted declarations; omitted declarations remain unknown.`,
          });
        }
        if (profileOn && fileScope) {
          fileScope.add('diagnosticBookkeeping', performance.now() - tDiag);
        }
        const tPreparedPush = profileOn ? performance.now() : 0;
        preparedFiles.push({
          inputIndex,
          input,
          extracted,
          generatedFile,
          inputDiagnostics,
          outcome: 'processed',
        });
        if (profileOn && fileScope) {
          fileScope.add('preparedFileBookkeeping', performance.now() - tPreparedPush, { files: 1 });
        }
        const tFileIdentity = profileOn ? performance.now() : 0;
        fileIdentityJobs.push(resolveFileIdentity(input.locator));
        if (profileOn && fileScope) {
          fileScope.add('fileIdentityDispatch', performance.now() - tFileIdentity);
          fileScope.close();
        }
      } catch {
        const failure = warning(
          'graph.source-declaration-invalid',
          input.locator,
          'Source input could not be decoded or analyzed within the admitted boundary.'
        );
        diagnostics.push(failure);
        inputDiagnostics.push(failure);
        unknownZones.push({
          code: 'graph.source-declaration-unreadable',
          scope: input.locator,
          reason: 'Declarations are unknown because the source input could not be admitted.',
        });
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'source-declarations', version: manifest.version },
          outcome: 'failed',
          diagnostics: inputDiagnostics,
        });
        prepareLifecycle.rejectedCount += 1;
        if (profileOn) fileScope!.close();
      }
    }

    if (rustStructuralBatch) {
      rustStructuralBatch.flushRemainder(native);
      structuralBatchTelemetryForPublish = rustStructuralBatch.metrics.telemetry();
      if (prepareProfile) {
        prepareProfile.noteStructuralBatchProductContext({
          totalInputCount: prepareLifecycle.totalInputCount,
          restoredCount: prepareLifecycle.restoredCount,
          nativeEligibleCount: prepareLifecycle.nativeEligibleCount,
          nativeUniqueInputCount: structuralBatchTelemetryForPublish.uniqueSourceEncodeCount,
          nativeConsumerCount: structuralBatchTelemetryForPublish.candidateConsumerCount,
          typescriptFallbackCount: prepareLifecycle.typescriptFallbackCount,
          rejectedCount: prepareLifecycle.rejectedCount,
          telemetry: structuralBatchTelemetryForPublish,
        });
      }
    }
    if (pendingPreparedBySyntaxKey.size > 0) {
      for (const [syntaxKey, consumers] of [...pendingPreparedBySyntaxKey.entries()]) {
        let syntax = contentAddressedGet<CachedSourceSyntax>(syntaxKey);
        if (syntax) {
          pendingPreparedBySyntaxKey.delete(syntaxKey);
          for (const pending of consumers) {
            applyNativeSyntaxAfterBatch(pending, syntax);
          }
          continue;
        }
        pendingPreparedBySyntaxKey.delete(syntaxKey);
        for (const pending of consumers) {
          const language = matrixLanguageFor(pending.input.locator);
          prepareLifecycle.typescriptFallbackCount += 1;
          syntax = contentAddressedCompute(syntaxKey, (): CachedSourceSyntax => {
            const codeView = maskMatrixSourceLiteralsCached(
              pending.source,
              language,
              pending.input.digest.value
            );
            const extractedSymbols = extractSymbols(
              pending.source,
              pending.input.locator,
              native,
              codeView
            );
            const pythonAll =
              language === 'python' ? parsePythonAll(pending.source, codeView) : undefined;
            const exportPairs = Object.freeze([...parseExportNameMap(pending.source, codeView)]);
            const callSites = Object.freeze(
              scanMatrixCallSites(pending.source, language, codeView)
            );
            const generatedFile = isGeneratedSource(pending.input.locator, pending.source);
            return {
              encodingFallback: pending.decoded.encodingFallback,
              generated: generatedFile,
              kind: 'typescript-syntax',
              codeView,
              findings: extractedSymbols.findings,
              discovered: extractedSymbols.discovered,
              truncated: extractedSymbols.truncated,
              exportPairs,
              pythonAllNames: pythonAll ? Object.freeze([...pythonAll]) : undefined,
              callSites,
            };
          });
          applyNativeSyntaxAfterBatch(pending, syntax);
        }
      }
    }
    if (pendingPreparedConsumerCount() > 0) {
      throw new Error(
        `Rust structural batch left ${String(pendingPreparedConsumerCount())} prepared files without chunk-local finalize.`
      );
    }
    if (preparedFiles.length > 1) {
      const tPreparedFileOrdering = profileOn ? performance.now() : 0;
      const pairs = preparedFiles.map((prepared, index) => ({
        prepared,
        job: fileIdentityJobs[index]!,
      }));
      pairs.sort((left, right) => left.prepared.inputIndex - right.prepared.inputIndex);
      preparedFiles.length = 0;
      fileIdentityJobs.length = 0;
      for (const pair of pairs) {
        preparedFiles.push(pair.prepared);
        fileIdentityJobs.push(pair.job);
      }
      if (profileOn && prepareProfile) {
        prepareProfile.add('preparedFileOrdering', performance.now() - tPreparedFileOrdering, {
          files: preparedFiles.length,
        });
      }
    }

    declarationBench('prepare', prepareStartedAt);
    notePullPhase('symbol-index');
    const identityStartedAt = performance.now();
    const nativeSymbolIdentities: IdentityResult[][] = [];
    if (request.resolveIdentities) {
      const started = profileOn ? performance.now() : 0;
      const batchInputs: IdentityInput[] = [];
      const destinations: (
        | { kind: 'file'; index: number }
        | { kind: 'symbol'; preparedIndex: number; symbolIndex: number }
      )[] = [];
      for (const [index, job] of fileIdentityJobs.entries()) {
        if ('identityInput' in job) {
          batchInputs.push(job.identityInput);
          destinations.push({ kind: 'file', index });
        }
      }
      for (const [preparedIndex, prepared] of preparedFiles.entries()) {
        if (prepared.restored || prepared.generatedFile) continue;
        for (const [symbolIndex, symbol] of prepared.extracted.findings.entries()) {
          batchInputs.push({
            namespace: 'workspai',
            kind: 'symbol',
            relativeLocator: `${prepared.input.locator}:${symbol.detail}:${symbol.name}`,
            caseSensitivity: 'sensitive',
            scope: request.scope,
          });
          destinations.push({ kind: 'symbol', preparedIndex, symbolIndex });
        }
      }
      const identities = batchInputs.length ? await request.resolveIdentities(batchInputs) : [];
      if (identities.length !== batchInputs.length)
        throw new Error('source-declarations-identity-batch-count');
      for (const [index, destination] of destinations.entries()) {
        const result = identities[index]!;
        if (destination.kind === 'file') fileIdentityJobs[destination.index] = result;
        else {
          const symbols = (nativeSymbolIdentities[destination.preparedIndex] ??= []);
          symbols[destination.symbolIndex] = result;
        }
      }
      if (profileOn && prepareProfile)
        prepareProfile.add('nativeIdentityBatch', performance.now() - started, {
          files: preparedFiles.length,
        });
    }
    const tFileIdentityAwait = profileOn ? performance.now() : 0;
    const fileIdentities: IdentityResult[] = resolveIdentitySync
      ? (fileIdentityJobs as IdentityResult[])
      : await Promise.all(fileIdentityJobs as Promise<IdentityResult>[]);
    if (profileOn && prepareProfile) {
      prepareProfile.add('fileIdentityAwait', performance.now() - tFileIdentityAwait);
    }
    const symbolOwners: { readonly preparedIndex: number; readonly symbolIndex: number }[] = [];
    const symbolIdentities: IdentityResult[] = [];
    const tSymbolDispatch = profileOn ? performance.now() : 0;
    if (resolveIdentitySync || request.resolveIdentities) {
      for (const [preparedIndex, prepared] of preparedFiles.entries()) {
        if (prepared.restored) {
          const file = fileIdentities[preparedIndex];
          if (file?.accepted) files.set(prepared.input.locator, file.value.reference);
          continue;
        }
        const file = fileIdentities[preparedIndex];
        if (!file?.accepted) {
          const failure = warning(
            'graph.source-declaration-invalid',
            prepared.input.locator,
            'Source input could not be decoded or analyzed within the admitted boundary.'
          );
          diagnostics.push(failure);
          prepared.inputDiagnostics.push(failure);
          unknownZones.push({
            code: 'graph.source-declaration-unreadable',
            scope: prepared.input.locator,
            reason: 'Declarations are unknown because the source input could not be admitted.',
          });
          processing.push({
            input: { locator: prepared.input.locator, digest: prepared.input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'source-declarations', version: manifest.version },
            outcome: 'failed',
            diagnostics: prepared.inputDiagnostics,
          });
          continue;
        }
        files.set(prepared.input.locator, file.value.reference);
        if (prepared.generatedFile) continue;
        for (const [symbolIndex, symbol] of prepared.extracted.findings.entries()) {
          symbolOwners.push({ preparedIndex, symbolIndex });
          if (request.resolveIdentities) {
            const identity = nativeSymbolIdentities[preparedIndex]?.[symbolIndex];
            if (!identity) throw new Error('source-declarations-identity-batch-missing');
            symbolIdentities.push(identity);
          } else {
            symbolIdentities.push(
              resolveIdentitySync!({
                namespace: 'workspai',
                kind: 'symbol',
                relativeLocator: `${prepared.input.locator}:${symbol.detail}:${symbol.name}`,
                caseSensitivity: 'sensitive',
                scope: request.scope,
              })
            );
          }
        }
      }
      if (profileOn && prepareProfile) {
        prepareProfile.add('symbolIdentityDispatch', performance.now() - tSymbolDispatch);
        prepareProfile.add('symbolIdentityAwait', 0);
      }
    } else {
      const symbolIdentityJobs: Promise<IdentityResult>[] = [];
      for (const [preparedIndex, prepared] of preparedFiles.entries()) {
        if (prepared.restored) {
          const file = fileIdentities[preparedIndex];
          if (file?.accepted) files.set(prepared.input.locator, file.value.reference);
          continue;
        }
        const file = fileIdentities[preparedIndex];
        if (!file?.accepted) {
          const failure = warning(
            'graph.source-declaration-invalid',
            prepared.input.locator,
            'Source input could not be decoded or analyzed within the admitted boundary.'
          );
          diagnostics.push(failure);
          prepared.inputDiagnostics.push(failure);
          unknownZones.push({
            code: 'graph.source-declaration-unreadable',
            scope: prepared.input.locator,
            reason: 'Declarations are unknown because the source input could not be admitted.',
          });
          processing.push({
            input: { locator: prepared.input.locator, digest: prepared.input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'source-declarations', version: manifest.version },
            outcome: 'failed',
            diagnostics: prepared.inputDiagnostics,
          });
          continue;
        }
        files.set(prepared.input.locator, file.value.reference);
        if (prepared.generatedFile) continue;
        for (const [symbolIndex, symbol] of prepared.extracted.findings.entries()) {
          symbolOwners.push({ preparedIndex, symbolIndex });
          symbolIdentityJobs.push(
            request.resolveIdentity({
              namespace: 'workspai',
              kind: 'symbol',
              relativeLocator: `${prepared.input.locator}:${symbol.detail}:${symbol.name}`,
              caseSensitivity: 'sensitive',
              scope: request.scope,
            })
          );
        }
      }
      if (profileOn && prepareProfile) {
        prepareProfile.add('symbolIdentityDispatch', performance.now() - tSymbolDispatch);
      }
      const tSymbolIdentityAwait = profileOn ? performance.now() : 0;
      symbolIdentities.push(...(await Promise.all(symbolIdentityJobs)));
      if (profileOn && prepareProfile) {
        prepareProfile.add('symbolIdentityAwait', performance.now() - tSymbolIdentityAwait);
      }
    }
    recordGraphPhase('factDeduplication', {
      wallMs: performance.now() - identityStartedAt,
      facts: symbolIdentities.length,
      files: preparedFiles.length,
    });
    recordGraphDataMovement('deduplicated', Math.max(1, symbolIdentities.length));
    const identitiesByPrepared = new Map<number, Map<number, IdentityResult>>();
    const tIdentityMaps = profileOn ? performance.now() : 0;
    for (const [jobIndex, owner] of symbolOwners.entries()) {
      const bySymbol = identitiesByPrepared.get(owner.preparedIndex) ?? new Map();
      bySymbol.set(owner.symbolIndex, symbolIdentities[jobIndex]!);
      identitiesByPrepared.set(owner.preparedIndex, bySymbol);
    }
    if (profileOn && prepareProfile) {
      prepareProfile.add('preparedFileBookkeeping', performance.now() - tIdentityMaps);
    }

    let tDeclaredBuild = 0;
    if (profileOn) tDeclaredBuild = performance.now();
    for (const [preparedIndex, prepared] of preparedFiles.entries()) {
      if (prepared.restored) continue;
      const file = files.get(prepared.input.locator);
      if (!file) continue;
      const declared: DeclaredSymbol[] = [];
      if (!prepared.generatedFile) {
        const identities = identitiesByPrepared.get(preparedIndex) ?? new Map();
        for (const [symbolIndex, symbol] of prepared.extracted.findings.entries()) {
          const identity = identities.get(symbolIndex);
          if (!identity?.accepted) throw new Error('Symbol identity could not be resolved.');
          declared.push({
            name: symbol.name,
            detail: symbol.detail,
            line: symbol.line,
            locator: prepared.input.locator,
            reference: identity.value.reference,
            generated: false,
            ...(symbol.visible !== undefined ? { visible: symbol.visible } : {}),
            ...(symbol.isDefaultExport !== undefined
              ? { isDefaultExport: symbol.isDefaultExport }
              : {}),
          });
        }
      } else {
        for (const symbol of prepared.extracted.findings) {
          declared.push({
            name: symbol.name,
            detail: symbol.detail,
            line: symbol.line,
            locator: prepared.input.locator,
            reference: undefined,
            generated: true,
            ...(symbol.visible !== undefined ? { visible: symbol.visible } : {}),
            ...(symbol.isDefaultExport !== undefined
              ? { isDefaultExport: symbol.isDefaultExport }
              : {}),
          });
        }
      }
      symbolsByFile.set(prepared.input.locator, declared);
      processing.push({
        input: { locator: prepared.input.locator, digest: prepared.input.digest },
        provider: { id: manifest.id, version: manifest.version },
        stage: { id: 'source-declarations', version: manifest.version },
        outcome: prepared.outcome,
        ...(prepared.outcome === 'processed' ? { outputDigest: prepared.input.digest } : {}),
        diagnostics: prepared.inputDiagnostics,
      });
    }
    if (profileOn && prepareProfile) {
      prepareProfile.add('preparedFileBookkeeping', performance.now() - tDeclaredBuild);
    }

    notePullPhase('symbol-index');
    const symbolIndexes = new Map<string, FileSymbolIndex>();
    const tSymbolMap = profileOn ? performance.now() : 0;
    for (const [locator, declared] of symbolsByFile) {
      const restored = restoredShards.get(locator);
      if (restored && isSourceDeclarationExtras(restored.extras)) {
        symbolIndexes.set(locator, indexFromExtras(restored.extras));
        continue;
      }
      symbolIndexes.set(
        locator,
        buildFileSymbolIndex(
          locator,
          declared,
          sources,
          codeViews,
          linesByFile,
          exportMaps,
          pythonAllByFile
        )
      );
      exportSignatures.set(
        locator,
        exportSignatureOf(symbolIndexes.get(locator)?.visible ?? [], [
          ...(exportMaps.get(locator) ?? []),
        ])
      );
    }
    if (profileOn && prepareProfile) {
      prepareProfile.add('symbolMapConstruction', performance.now() - tSymbolMap);
    }

    notePullPhase('reexport-index');
    const tReexportIndex = profileOn ? performance.now() : 0;
    const nativeModuleResolveByFile = new Map<string, Map<string, string | null>>();
    if (native?.resolveModuleLocatorsBatch && nativeStructuralLocators.size > 0) {
      const queries: {
        readonly language: GraphStructuralLanguage | null;
        readonly fromLocator: string;
        readonly specifier: string;
      }[] = [];
      const owners: { readonly locator: string; readonly specifier: string }[] = [];
      for (const locator of nativeStructuralLocators) {
        const language = matrixLanguageFor(locator);
        if (language !== 'node' && language !== 'python' && language !== null) continue;
        const seen = new Set<string>();
        const enqueue = (specifier: string): void => {
          if (seen.has(specifier)) return;
          seen.add(specifier);
          queries.push({ language, fromLocator: locator, specifier });
          owners.push({ locator, specifier });
        };
        for (const clause of ecmascriptReexportClausesByFile.get(locator) ?? []) {
          enqueue(clause.specifier);
        }
        for (const clause of ecmascriptImportClausesByFile.get(locator) ?? []) {
          enqueue(clause.specifier);
        }
        for (const clause of pythonImportClausesByFile.get(locator) ?? []) {
          enqueue(clause.specifier);
        }
      }
      if (queries.length > 0) {
        const batch = native.resolveModuleLocatorsBatch({
          available: [...available],
          queries,
        });
        if (batch.status === 'complete' && batch.resolved) {
          for (const [index, owner] of owners.entries()) {
            let bySpecifier = nativeModuleResolveByFile.get(owner.locator);
            if (!bySpecifier) {
              bySpecifier = new Map();
              nativeModuleResolveByFile.set(owner.locator, bySpecifier);
            }
            bySpecifier.set(owner.specifier, batch.resolved[index] ?? null);
          }
        }
      }
    }
    for (const [locator, sourceText] of sources) {
      const language = matrixLanguageFor(locator);
      recordGraphPhase('moduleResolution', { files: 1, invocations: 1 });
      if (nativeStructuralLocators.has(locator)) {
        prepareLifecycle.nativeReexportClauseConsumers += 1;
        reexportsByFile.set(
          locator,
          resolveMatrixReexportBindingsFromClauses(
            locator,
            ecmascriptReexportClausesByFile.get(locator) ?? [],
            language,
            available,
            nativeModuleResolveByFile.get(locator)
          )
        );
        continue;
      }
      prepareLifecycle.typescriptExportScanCount += 1;
      const storedView = codeViews.get(locator);
      const matrixView = structuralMatrixCodeView(
        sourceText,
        language,
        digestByLocator.get(locator) ?? '',
        storedView
      );
      reexportsByFile.set(
        locator,
        extractMatrixReexportBindings(locator, sourceText, language, available, matrixView)
      );
    }
    if (profileOn && prepareProfile) {
      prepareProfile.add('reexportIndex', performance.now() - tReexportIndex, {
        files: sources.size,
      });
    }

    // The prepare profile measures active provider preparation through the
    // completed re-export index. Finishing it before the first fact-batch yield
    // keeps downstream call binding and consumer suspension out of the prepare
    // denominator while the finally block still records early failures.
    finishPrepareProfileOnce();

    const callBindStartedAt = performance.now();
    let computePhase: ProviderPullSlowPhase = 'fact-project';
    notePullPhase(computePhase);
    const enterComputePhase = (phase: 'fact-project' | 'call-bind'): void => {
      computePhase = phase;
      notePullPhase(phase);
    };
    const scanCoverageByLocator = new Map<string, SourceDeclarationScanCoverage>();
    const nativeCallGraphContexts = new Map<string, CallGraphFileContext>();
    const nativeCallBindResultsByLocator = new Map<string, CallBinding[]>();
    const nativePendingBindsByLocator = new Map<string, PendingCallBindQuery[]>();
    const nativeCallBindScanByLocator = new Map<
      string,
      { externalCalls: number; excludedCalls: number; truncatedCalls: number }
    >();
    if (
      (request.consumeCallGraphNative || rustNativeCallBindEnabled()) &&
      native?.resolveCallTargetsBatch &&
      (request.consumeCallGraphNative || nativeStructuralLocators.size > 0)
    ) {
      enterComputePhase('call-bind');
      const crossFileQueries: PendingCallBindQuery[] = [];
      const owners: { locator: string; count: number }[] = [];
      for (const input of inputs) {
        if (
          generated.has(input.locator) ||
          (!request.consumeCallGraphNative && !nativeStructuralLocators.has(input.locator))
        )
          continue;
        const callSites = callSitesByFile.get(input.locator);
        if (!callSites || callSites.length === 0) continue;
        const sourceText = sources.get(input.locator);
        if (!sourceText) continue;
        const language = matrixLanguageFor(input.locator);
        const nativeResolved = nativeModuleResolveByFile.get(input.locator);
        const importBindings = !nativeStructuralLocators.has(input.locator)
          ? extractMatrixImportBindings(
              input.locator,
              sourceText,
              language,
              available,
              codeViews.get(input.locator)!
            )
          : language === 'node' || language === null
            ? resolveMatrixImportBindingsFromClauses(
                input.locator,
                ecmascriptImportClausesByFile.get(input.locator) ?? [],
                language,
                available,
                nativeResolved
              )
            : language === 'python'
              ? resolveMatrixPythonImportBindingsFromClauses(
                  input.locator,
                  pythonImportClausesByFile.get(input.locator) ?? [],
                  available,
                  nativeResolved
                )
              : [];
        const importedLocators = [
          ...new Set(importBindings.map((binding) => binding.locator)),
        ].sort((a, b) => a.localeCompare(b));
        const peerLocators = matrixSameDirectoryPeers(input.locator, available);
        const localSymbols = symbolsByFile.get(input.locator) ?? [];
        const importedSymbols = matrixUsesNamedImports(language)
          ? []
          : importedLocators.flatMap((locator) => symbolIndexes.get(locator)?.visible ?? []);
        const peerSymbols = peerLocators.flatMap(
          (locator) => symbolIndexes.get(locator)?.visible ?? []
        );
        const knownNames = new Set([
          ...localSymbols.map((symbol) => symbol.name),
          ...importedSymbols.map((symbol) => symbol.name),
          ...peerSymbols.map((symbol) => symbol.name),
          ...importBindings.flatMap((binding) =>
            binding.exportedName === '*'
              ? [...(symbolIndexes.get(binding.locator)?.visibleNames ?? [])]
              : [binding.localName]
          ),
        ]);
        nativeCallGraphContexts.set(input.locator, {
          local: localSymbols,
          imported: importedSymbols,
          peers: peerSymbols,
          bindings: importBindings,
        });
        const scratchScan = { externalCalls: 0, excludedCalls: 0, truncatedCalls: 0 };
        const binds = collectPendingCallBindQueries({
          source: sourceText,
          language,
          callSites,
          importBindings,
          localSymbols,
          importedSymbols,
          peerSymbols,
          knownNames,
          symbolIndexes,
          exportMaps,
          reexportsByFile,
          fileScan: scratchScan,
          indexedNative: request.consumeCallGraphNative,
        });
        if (binds.length === 0) continue;
        nativePendingBindsByLocator.set(input.locator, binds);
        nativeCallBindScanByLocator.set(input.locator, { ...scratchScan });
        owners.push({ locator: input.locator, count: binds.length });
        crossFileQueries.push(...binds);
      }
      const flat = request.consumeCallGraphNative
        ? resolveCallGraphViaNativeBatch(
            native,
            owners,
            nativePendingBindsByLocator,
            nativeCallGraphContexts,
            symbolIndexes,
            exportMaps,
            reexportsByFile
          )
        : resolveCallTargetsViaNativeBatch(native, crossFileQueries);
      if (flat) {
        let offset = 0;
        for (const owner of owners) {
          nativeCallBindResultsByLocator.set(
            owner.locator,
            flat.slice(offset, offset + owner.count)
          );
          offset += owner.count;
        }
        prepareLifecycle.nativeCallBindConsumers = owners.length;
      } else {
        if (request.consumeCallGraphNative) throw new Error('native-call-graph-incomplete');
        nativePendingBindsByLocator.clear();
        nativeCallBindScanByLocator.clear();
      }
    }
    const yieldLocatorBatches = function* (
      input: GraphProviderInput,
      processingRecord: GraphFactBatch['processing'][number],
      locatorDiagnostics: readonly GraphDiagnostic[],
      locatorUnknownZones: readonly GraphUnknownZone[],
      buffer: ObservedEdgeBuffer,
      pending: GraphFactBatch[]
    ): Generator<GraphFactBatch> {
      notePullPhase('yield-batch');
      try {
        const drained = drainLocatorFactBatches(
          manifest,
          request,
          input,
          processingRecord,
          locatorDiagnostics,
          locatorUnknownZones,
          buffer,
          pending,
          native
        );
        if (drained.length === 0) {
          // Aggregate collect still accounts for every selected input. Product
          // partitionStream skips fact-free envelopes (native discards them).
          // Avoid encodeFactBatchIdentity on this hot empty path.
          if (locatorDiagnostics.length > 0 || locatorUnknownZones.length > 0) {
            notePullPhase('yield-batch');
            yield locatorFactBatch(
              manifest,
              request,
              { locator: input.locator, digest: input.digest },
              processingRecord,
              [],
              locatorDiagnostics,
              locatorUnknownZones,
              0
            );
          } else if (streamState.retainDeferredAccounting) {
            streamState.deferredAccountingBatches.push({
              contract: GRAPH_FACT_BATCH_CONTRACT,
              provider: { id: manifest.id, version: manifest.version },
              // joinSourceDeclarationBatches ignores locator batchIds.
              batchId: encodeFactBatchIdentity(manifest.id, input.locator),
              scope: request.scope,
              inputs: [{ locator: input.locator, digest: input.digest }],
              facts: [],
              diagnostics: EMPTY_BATCH_DIAGNOSTICS,
              coverage: EMPTY_BATCH_COVERAGE,
              unknownZones: EMPTY_BATCH_UNKNOWN_ZONES,
              unsupportedZones: EMPTY_BATCH_UNSUPPORTED_ZONES,
              redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
              status: processingRecord.outcome === 'processed' ? 'complete' : 'partial',
              processing: [processingRecord],
            });
          }
          return;
        }
        for (const batch of drained) {
          notePullPhase('yield-batch');
          yield batch;
        }
      } finally {
        notePullPhase(computePhase);
      }
    };
    const rememberLocatorShard = (
      inputIndex: number,
      input: GraphProviderInput,
      locatorFacts: readonly GraphWorkspaceFact[]
    ): void => {
      if (nativeEdges) return;
      const index = symbolIndexes.get(input.locator);
      const processingRecord = processing.find((record) => record.input.locator === input.locator);
      if (!index || !processingRecord) return;
      rememberLocatorFactShard({
        schema: GRAPH_LOCATOR_FACT_SHARD_SCHEMA,
        providerId: SOURCE_DECLARATIONS_PROVIDER_ID,
        providerVersion: manifest.version,
        locator: input.locator,
        inputDigest: input.digest.value,
        inputIndex,
        facts: Object.freeze([...locatorFacts]),
        observationOrigins: Object.freeze(
          locatorFacts.map(
            (fact) =>
              [fact.factId, fact.partitionOwner?.observationOrigin ?? 'build-clock'] as const
          )
        ),
        unknownZones: Object.freeze(unknownZones.filter((zone) => zone.scope === input.locator)),
        processing: processingRecord,
        callEnvironmentDigest: locatorCallEnvironmentDigest(
          dependencyLocatorsByFile.get(input.locator) ?? [],
          exportSignatures,
          reexportsByFile
        ),
        extras: Object.freeze({
          exportSignature: exportSignatures.get(input.locator) ?? '',
          dependencyLocators: dependencyLocatorsByFile.get(input.locator) ?? [],
          declared: symbolsByFile.get(input.locator) ?? [],
          visible: index.visible,
          defaults: index.defaults,
          exportPairs: Object.freeze([...(exportMaps.get(input.locator) ?? [])]),
          pythonAllNames: pythonAllByFile.get(input.locator)
            ? Object.freeze([...(pythonAllByFile.get(input.locator) ?? [])])
            : undefined,
          reexports: Object.freeze([...(reexportsByFile.get(input.locator) ?? [])]),
          scanCoverage: scanCoverageByLocator.get(input.locator),
        } satisfies SourceDeclarationShardExtras),
      });
    };

    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Source declaration collection was cancelled.');
      enterComputePhase('fact-project');
      const restored = restoredShards.get(input.locator);
      // A restored shard is not published into aggregate processing until reuse
      // succeeds (or the fallback regeneration path explicitly adopts it).
      const processingRecord =
        processing.find((record) => record.input.locator === input.locator) ?? restored?.processing;
      if (!processingRecord) continue;
      const locatorDiagnostics = processingRecord.diagnostics;
      const locatorUnknownZones = unknownZones.filter((zone) => zone.scope === input.locator);
      const buffer = new ObservedEdgeBuffer({
        providerId: manifest.id,
        sourceLocator: input.locator,
      });
      const locatorFacts: GraphWorkspaceFact[] = [];
      const pending: GraphFactBatch[] = [];
      const inputRef = { locator: input.locator, digest: input.digest };

      if (generated.has(input.locator)) {
        const restored = restoredShards.get(input.locator);
        if (restored && !processing.some((record) => record.input.locator === input.locator)) {
          processing.push(restored.processing);
        }
        continue;
      }

      const fileScan: SourceDeclarationScanCoverage = {
        externalCalls: 0,
        excludedCalls: 0,
        truncatedCalls: 0,
      };
      const language = matrixLanguageFor(input.locator);
      let source = sources.get(input.locator);
      let codeView = codeViews.get(input.locator);
      const file = files.get(input.locator);
      if (!file) {
        for (const batch of yieldLocatorBatches(
          input,
          processingRecord,
          locatorDiagnostics,
          locatorUnknownZones,
          buffer,
          pending
        )) {
          yield batch;
        }
        continue;
      }

      const prepared = preparedFiles.find((entry) => entry.input.locator === input.locator);
      if (prepared && !prepared.restored && !prepared.generatedFile) {
        for (const [symbolIndex, symbol] of prepared.extracted.findings.entries()) {
          if (factBudget.remaining <= 0) {
            prepared.outcome = 'omitted';
            truncated = true;
            unknownZones.push({
              code: 'graph.source-declarations-truncated',
              scope: input.locator,
              reason: 'Declaration facts exceeded the provider output budget.',
            });
            break;
          }
          const declaredSymbol = symbolsByFile
            .get(input.locator)
            ?.find(
              (entry) =>
                entry.name === symbol.name &&
                entry.detail === symbol.detail &&
                entry.line === symbol.line
            );
          if (!declaredSymbol?.reference) continue;
          if (
            !pushSourceDeclarationLocatorFact(
              projectObservedEdge(
                {
                  factId: `fact:source-declaration:${String(prepared.inputIndex).padStart(8, '0')}:${String(symbolIndex).padStart(8, '0')}:${input.digest.value}`,
                  factType: 'source.declaration',
                  subject: file,
                  predicate: 'defines',
                  object: declaredSymbol.reference,
                  request,
                  source: input,
                  provider: manifest,
                  evidenceId: `evidence:source-declaration:${String(prepared.inputIndex).padStart(8, '0')}`,
                  sourceKind: 'source-file',
                  derivation: 'extracted',
                  authority: 'observed',
                  confidence: 0.7,
                  extensions: Object.freeze({ symbolName: symbol.name }),
                },
                nativeEdges
              ),
              factBudget,
              locatorFacts,
              buffer,
              pending,
              manifest,
              request,
              inputRef,
              processingRecord,
              locatorDiagnostics,
              locatorUnknownZones,
              native
            )
          ) {
            prepared.outcome = 'omitted';
            truncated = true;
            break;
          }
        }
      }

      const nativeOwnedForDependencies = nativeStructuralLocators.has(input.locator);
      const nativeResolved = nativeModuleResolveByFile.get(input.locator);
      const nativeDependencyBindings = nativeOwnedForDependencies
        ? language === 'node' || language === null
          ? resolveMatrixImportBindingsFromClauses(
              input.locator,
              ecmascriptImportClausesByFile.get(input.locator) ?? [],
              language,
              available,
              nativeResolved
            )
          : language === 'python'
            ? resolveMatrixPythonImportBindingsFromClauses(
                input.locator,
                pythonImportClausesByFile.get(input.locator) ?? [],
                available,
                nativeResolved
              )
            : undefined
        : undefined;
      const importedLocators =
        dependencyLocatorsByFile.get(input.locator) ??
        (nativeDependencyBindings
          ? [...new Set(nativeDependencyBindings.map((binding) => binding.locator))].sort((a, b) =>
              a.localeCompare(b)
            )
          : source
            ? extractMatrixLocalImportLocators(
                input.locator,
                source,
                language,
                available,
                structuralMatrixCodeView(
                  source,
                  language,
                  input.digest.value,
                  codeView,
                  matrixChannelMetrics
                )
              )
            : []);
      const peerLocators = matrixSameDirectoryPeers(input.locator, available);
      const dependencyLocators = [...new Set([...importedLocators, ...peerLocators])].sort(
        (left, right) => left.localeCompare(right)
      );
      dependencyLocatorsByFile.set(input.locator, dependencyLocators);
      const callEnvironmentDigest = nativeEdges
        ? ''
        : locatorCallEnvironmentDigest(dependencyLocators, exportSignatures, reexportsByFile);
      const reuseFacts: GraphWorkspaceFact[] = [];
      if (
        !nativeEdges &&
        appendReusedLocatorFacts(
          {
            providerId: SOURCE_DECLARATIONS_PROVIDER_ID,
            locator: input.locator,
            inputDigest: input.digest.value,
            inputIndex,
          },
          callEnvironmentDigest,
          reuseFacts,
          processing,
          unknownZones
        )
      ) {
        const contribution = isSourceDeclarationExtras(restored?.extras)
          ? restored.extras.scanCoverage
          : undefined;
        scanCoverageByLocator.set(input.locator, contribution ?? { ...fileScan });
        for (const fact of reuseFacts) {
          pushSourceDeclarationLocatorFact(
            fact,
            factBudget,
            locatorFacts,
            buffer,
            pending,
            manifest,
            request,
            inputRef,
            processingRecord,
            locatorDiagnostics,
            unknownZones.filter((zone) => zone.scope === input.locator),
            native
          );
        }
        for (const batch of yieldLocatorBatches(
          input,
          processingRecord,
          locatorDiagnostics,
          unknownZones.filter((zone) => zone.scope === input.locator),
          buffer,
          pending
        )) {
          yield batch;
        }
        rememberLocatorShard(inputIndex, input, locatorFacts);
        continue;
      }
      if (restored) {
        processing.push(restored.processing);
        if (isSourceDeclarationExtras(restored.extras)) {
          for (const fact of materializeLocatorFactShardFacts(restored).filter(
            (entry) => entry.factType === 'source.declaration'
          )) {
            pushSourceDeclarationLocatorFact(
              fact,
              factBudget,
              locatorFacts,
              buffer,
              pending,
              manifest,
              request,
              inputRef,
              processingRecord,
              locatorDiagnostics,
              locatorUnknownZones,
              native
            );
          }
        }
      }
      if (!source) {
        const bytes = await request.readInput(input, {
          maxBytes: MAX_SOURCE_BYTES,
          signal: request.signal,
        });
        const decoded = decodeMatrixSource(bytes);
        source = decoded.text;
        sources.set(input.locator, source);
      }
      const nativeOwned = nativeStructuralLocators.has(input.locator);
      if (!codeView && !nativeOwned) {
        codeView = maskMatrixSourceLiteralsCached(source!, language, input.digest.value);
        codeViews.set(input.locator, codeView);
        publishSharedCodeView(input, source!, codeView);
      }
      if (source && (codeView || nativeOwned)) {
        const declared = symbolIndexes.get(input.locator)?.visible ?? [];
        for (const [symbolIndex, symbol] of declared.entries()) {
          if (!symbol.reference) continue;
          if (factBudget.remaining <= 0) {
            truncated = true;
            unknownZones.push({
              code: 'graph.source-exports-truncated',
              scope: input.locator,
              reason: 'Export facts exceeded the provider output budget.',
            });
            break;
          }
          pushSourceDeclarationLocatorFact(
            projectObservedEdge(
              {
                factId: `fact:source-export:${String(inputIndex).padStart(8, '0')}:${String(symbolIndex).padStart(8, '0')}:${input.digest.value}`,
                factType: 'source.export',
                subject: file,
                predicate: 'exports',
                object: symbol.reference,
                request,
                source: input,
                provider: manifest,
                evidenceId: `evidence:source-export:${String(inputIndex).padStart(8, '0')}`,
                sourceKind: 'source-file',
                derivation: 'extracted',
                authority: 'observed',
                confidence: 0.7,
                extensions: Object.freeze({ symbolName: symbol.name }),
              },
              nativeEdges
            ),
            factBudget,
            locatorFacts,
            buffer,
            pending,
            manifest,
            request,
            inputRef,
            processingRecord,
            locatorDiagnostics,
            locatorUnknownZones,
            native
          );
        }
      }
      if (!source || (!codeView && !nativeOwned)) {
        for (const batch of yieldLocatorBatches(
          input,
          processingRecord,
          locatorDiagnostics,
          locatorUnknownZones,
          buffer,
          pending
        )) {
          yield batch;
        }
        rememberLocatorShard(inputIndex, input, locatorFacts);
        continue;
      }
      enterComputePhase('call-bind');
      const graphReady =
        request.consumeCallGraphNative && nativePendingBindsByLocator.has(input.locator);
      const importBindings =
        nativeCallGraphContexts.get(input.locator)?.bindings ??
        nativeDependencyBindings ??
        (nativeOwned
          ? language === 'node' || language === null
            ? (() => {
                prepareLifecycle.nativeImportClauseConsumers += 1;
                return resolveMatrixImportBindingsFromClauses(
                  input.locator,
                  ecmascriptImportClausesByFile.get(input.locator) ?? [],
                  language,
                  available,
                  nativeModuleResolveByFile.get(input.locator)
                );
              })()
            : language === 'python'
              ? (() => {
                  prepareLifecycle.nativePythonImportClauseConsumers += 1;
                  return resolveMatrixPythonImportBindingsFromClauses(
                    input.locator,
                    pythonImportClausesByFile.get(input.locator) ?? [],
                    available,
                    nativeModuleResolveByFile.get(input.locator)
                  );
                })()
              : (() => {
                  prepareLifecycle.typescriptImportScanCount += 1;
                  return extractMatrixImportBindings(
                    input.locator,
                    source,
                    language,
                    available,
                    codeView!
                  );
                })()
          : (() => {
              prepareLifecycle.typescriptImportScanCount += 1;
              return extractMatrixImportBindings(
                input.locator,
                source,
                language,
                available,
                structuralMatrixCodeView(
                  source,
                  language,
                  input.digest.value,
                  codeView,
                  matrixChannelMetrics
                )
              );
            })());
      const localSymbols = graphReady ? [] : (symbolsByFile.get(input.locator) ?? []);
      const importedSymbols =
        graphReady || matrixUsesNamedImports(language)
          ? []
          : importedLocators.flatMap((locator) => symbolIndexes.get(locator)?.visible ?? []);
      const peerSymbols = graphReady
        ? []
        : peerLocators.flatMap((locator) => symbolIndexes.get(locator)?.visible ?? []);
      const knownNames = graphReady
        ? new Set<string>()
        : new Set([
            ...localSymbols.map((symbol) => symbol.name),
            ...importedSymbols.map((symbol) => symbol.name),
            ...peerSymbols.map((symbol) => symbol.name),
            ...importBindings.flatMap((binding) =>
              binding.exportedName === '*'
                ? [...(symbolIndexes.get(binding.locator)?.visibleNames ?? [])]
                : [binding.localName]
            ),
          ]);
      let callIndex = 0;
      const emittedForName = new Map<string, number>();
      const ambiguousNames = new Set<string>();
      const truncatedNames = new Set<string>();
      const nativeCallSites = callSitesByFile.get(input.locator);
      const callSitesForFile =
        nativeCallSites ??
        (nativeOwned
          ? []
          : (() => {
              prepareLifecycle.typescriptCallScanCount += 1;
              return scanMatrixCallSites(
                source,
                language,
                structuralMatrixCodeView(
                  source,
                  language,
                  input.digest.value,
                  codeView,
                  matrixChannelMetrics
                )
              );
            })());
      if (nativeOwned && nativeCallSites) {
        prepareLifecycle.nativeCallSiteConsumers += 1;
      }
      const reusedNativeBinds =
        nativeOwned || request.consumeCallGraphNative
          ? nativePendingBindsByLocator.get(input.locator)
          : undefined;
      const pendingBinds =
        reusedNativeBinds ??
        collectPendingCallBindQueries({
          source: source!,
          language,
          callSites: callSitesForFile,
          importBindings,
          localSymbols,
          importedSymbols,
          peerSymbols,
          knownNames,
          symbolIndexes,
          exportMaps,
          reexportsByFile,
          fileScan,
        });
      if (reusedNativeBinds) {
        const priorScan = nativeCallBindScanByLocator.get(input.locator);
        if (priorScan) {
          fileScan.externalCalls += priorScan.externalCalls;
          fileScan.excludedCalls += priorScan.excludedCalls;
          fileScan.truncatedCalls += priorScan.truncatedCalls;
        }
      }
      const nativeBindResults =
        (nativeOwned || request.consumeCallGraphNative) && pendingBinds.length > 0
          ? nativeCallBindResultsByLocator.get(input.locator)
          : undefined;
      if (nativeOwned && pendingBinds.length > 0 && !nativeBindResults) {
        prepareLifecycle.typescriptCallBindCount += 1;
      }
      for (const [pendingIndex, bind] of pendingBinds.entries()) {
        const site = bind.site;
        const target = nativeBindResults
          ? nativeBindResults[pendingIndex]
          : resolveCallTarget(bind.name, bind.local, bind.imported, bind.peers);
        if (target === 'ambiguous') {
          discoveredCalls += 1;
          if (!ambiguousNames.has(site.name)) {
            ambiguousNames.add(site.name);
            unknownZones.push({
              code: 'graph.source-call-ambiguous',
              scope: input.locator,
              reason: `Call sites for ${site.name} resolved to multiple local declarations and were left unknown.`,
            });
          }
          continue;
        }
        if (!target) {
          continue;
        }
        discoveredCalls += 1;
        const emittedCount = emittedForName.get(site.name) ?? 0;
        if (emittedCount >= MAX_CALLS_PER_SYMBOL) {
          truncated = true;
          fileScan.truncatedCalls += 1;
          if (!truncatedNames.has(site.name)) {
            truncatedNames.add(site.name);
            unknownZones.push({
              code: 'graph.source-calls-truncated',
              scope: input.locator,
              reason: `Call extraction for ${site.name} stopped at ${String(MAX_CALLS_PER_SYMBOL)} sites; remaining calls are unknown.`,
            });
          }
          continue;
        }
        if (factBudget.remaining <= 0) {
          truncated = true;
          fileScan.truncatedCalls += 1;
          unknownZones.push({
            code: 'graph.source-calls-truncated',
            scope: input.locator,
            reason: 'Call facts exceeded the provider output budget.',
          });
          break;
        }
        const targetReference = await materializeDeclaredSymbol(target, request);
        pushSourceDeclarationLocatorFact(
          projectObservedEdge(
            {
              factId: `fact:source-call:${String(inputIndex).padStart(8, '0')}:${String(callIndex).padStart(8, '0')}:${input.digest.value}`,
              factType: 'source.call',
              subject: file,
              predicate: 'calls',
              object: targetReference,
              request,
              source: input,
              provider: manifest,
              evidenceId: `evidence:source-call:${String(inputIndex).padStart(8, '0')}`,
              sourceKind: 'source-file',
              derivation: 'extracted',
              authority: 'observed',
              confidence: 0.7,
              extensions: Object.freeze({ calleeName: site.name }),
            },
            nativeEdges
          ),
          factBudget,
          locatorFacts,
          buffer,
          pending,
          manifest,
          request,
          inputRef,
          processingRecord,
          locatorDiagnostics,
          locatorUnknownZones,
          native
        );
        callIndex += 1;
        emittedCalls += 1;
        emittedForName.set(site.name, emittedCount + 1);
      }
      scanCoverageByLocator.set(input.locator, { ...fileScan });
      streamState.coverage.scanExternal += fileScan.externalCalls;
      streamState.coverage.scanExcluded += fileScan.excludedCalls;
      streamState.coverage.scanTruncated += fileScan.truncatedCalls;
      for (const batch of yieldLocatorBatches(
        input,
        processingRecord,
        locatorDiagnostics,
        unknownZones.filter((zone) => zone.scope === input.locator),
        buffer,
        pending
      )) {
        yield batch;
      }
      rememberLocatorShard(inputIndex, input, locatorFacts);
    }
    for (const [inputIndex, input] of inputs.entries()) {
      if (request.signal?.aborted) throw new Error('Source declaration collection was cancelled.');
      if (!generated.has(input.locator)) continue;
      enterComputePhase('fact-project');
      const processingRecord = processing.find((record) => record.input.locator === input.locator);
      if (!processingRecord) continue;
      const locatorDiagnostics = processingRecord.diagnostics;
      const locatorUnknownZones = unknownZones.filter((zone) => zone.scope === input.locator);
      const buffer = new ObservedEdgeBuffer({
        providerId: manifest.id,
        sourceLocator: input.locator,
      });
      const locatorFacts: GraphWorkspaceFact[] = [];
      const pending: GraphFactBatch[] = [];
      const inputRef = { locator: input.locator, digest: input.digest };
      const file = files.get(input.locator);
      if (file) {
        const declared = symbolsByFile.get(input.locator) ?? [];
        for (const [symbolIndex, symbol] of declared.entries()) {
          if (!symbol.reference) continue;
          if (factBudget.remaining <= 0) {
            truncated = true;
            unknownZones.push({
              code: 'graph.source-declarations-truncated',
              scope: input.locator,
              reason: 'Declaration facts exceeded the provider output budget.',
            });
            break;
          }
          emittedGeneratedSymbols += 1;
          pushSourceDeclarationLocatorFact(
            projectObservedEdge(
              {
                factId: `fact:source-declaration:${String(inputIndex).padStart(8, '0')}:${String(symbolIndex).padStart(8, '0')}:${input.digest.value}`,
                factType: 'source.declaration',
                subject: file,
                predicate: 'defines',
                object: symbol.reference,
                request,
                source: input,
                provider: manifest,
                evidenceId: `evidence:source-declaration:${String(inputIndex).padStart(8, '0')}`,
                sourceKind: 'source-file',
                derivation: 'extracted',
                authority: 'observed',
                confidence: 0.7,
                extensions: Object.freeze({ symbolName: symbol.name }),
              },
              nativeEdges
            ),
            factBudget,
            locatorFacts,
            buffer,
            pending,
            manifest,
            request,
            inputRef,
            processingRecord,
            locatorDiagnostics,
            locatorUnknownZones,
            native
          );
        }
      }
      for (const batch of yieldLocatorBatches(
        input,
        processingRecord,
        locatorDiagnostics,
        locatorUnknownZones,
        buffer,
        pending
      )) {
        yield batch;
      }
      rememberLocatorShard(inputIndex, input, locatorFacts);
    }
    streamState.coverage.discoveredAuthoredSymbols = discoveredAuthoredSymbols;
    streamState.coverage.discoveredGeneratedSymbols = discoveredGeneratedSymbols;
    streamState.coverage.indexedGeneratedSymbols = indexedGeneratedSymbols;
    streamState.coverage.emittedGeneratedSymbols = emittedGeneratedSymbols;
    streamState.coverage.discoveredCalls = discoveredCalls;
    recordGraphPhase('moduleResolution', {
      wallMs: performance.now() - callBindStartedAt,
      files: inputs.length,
      facts: emittedCalls,
    });
    declarationBench('call-bind', callBindStartedAt);
    const rememberStartedAt = performance.now();
    declarationBench('remember', rememberStartedAt);
  } finally {
    if (structuralBatchTelemetryForPublish) {
      publishSourceDeclarationsStructuralBatchProductTelemetry({
        structuralSourceContractVersion: RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION,
        totalInputCount: prepareLifecycle.totalInputCount,
        restoredCount: prepareLifecycle.restoredCount,
        nativeEligibleCount: prepareLifecycle.nativeEligibleCount,
        nativeUniqueInputCount: structuralBatchTelemetryForPublish.uniqueSourceEncodeCount,
        nativeConsumerCount: structuralBatchTelemetryForPublish.candidateConsumerCount,
        typescriptFallbackCount: prepareLifecycle.typescriptFallbackCount,
        nativeRustCodeViewUsed: prepareLifecycle.nativeRustCodeViewUsed,
        typescriptMatrixRemaskCount: prepareLifecycle.typescriptMatrixRemaskCount,
        rustCodeViewLengthMismatchCount: prepareLifecycle.rustCodeViewLengthMismatchCount,
        nativeImportClauseConsumers: prepareLifecycle.nativeImportClauseConsumers,
        nativeReexportClauseConsumers: prepareLifecycle.nativeReexportClauseConsumers,
        nativePythonImportClauseConsumers: prepareLifecycle.nativePythonImportClauseConsumers,
        nativeCallSiteConsumers: prepareLifecycle.nativeCallSiteConsumers,
        nativeCallBindConsumers: prepareLifecycle.nativeCallBindConsumers,
        typescriptCallBindCount: prepareLifecycle.typescriptCallBindCount,
        typescriptImportScanCount: prepareLifecycle.typescriptImportScanCount,
        typescriptExportScanCount: prepareLifecycle.typescriptExportScanCount,
        typescriptCallScanCount: prepareLifecycle.typescriptCallScanCount,
        rejectedCount: prepareLifecycle.rejectedCount,
        syntaxCacheHitCount,
        syntaxCacheMissCount,
        chunkFinalizeMs: Math.round(chunkFinalizeMs * 1000) / 1000,
        requestBytes: structuralBatchTelemetryForPublish.requestBytes,
        responseBytes: structuralBatchTelemetryForPublish.responseBytes,
        outputRetryCount: structuralBatchTelemetryForPublish.outputRetryCount,
        rejectedItemCount: structuralBatchTelemetryForPublish.rejectedItemCount,
        telemetry: structuralBatchTelemetryForPublish,
      });
    }
    finishPrepareProfileOnce();
  }
}

export function createSourceDeclarationsOracleProvider(
  options: GraphSourceDeclarationProviderOptions = {}
): GraphProviderRuntime {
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
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) =>
        MATRIX_SOURCE_EXTENSIONS.has(extensionOf(locator))
      );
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
          options
        ),
        streamState
      );
    },
    partitionStream: (request) => {
      const streamState = createSourceDeclarationStreamState(false);
      return streamSourceDeclarationBatches(manifest, request, streamState, options);
    },
  };
}
