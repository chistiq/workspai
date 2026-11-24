import { createSourceDeclarationsOracleProvider } from '../test/support/source-declarations-oracle.js';
import { decodeProjectResponse } from '../src/providers/source-pipeline-native.js';
/**
 * Compare source-declarations canonical facts: legacy native-edges vs SP1.
 * Writes /tmp/workspai-source-pipeline-fact-diff.json — does not claim speedup.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
  loadNodeBundledGraphNativePort,
} from '../src/adapters/node/index.ts';
import { assertNativeSourcePipelineExecution } from '../src/application/native-source-pipeline-telemetry.ts';
import { disposeResidentSessions } from '../src/application/native-partition-session.ts';
import { createStandardRepositoryProviders } from '../src/providers/index.ts';
import type { GraphNativePort } from '../src/ports/index.ts';
import { SOURCE_DECLARATIONS_PROVIDER_ID } from '../src/providers/source-declarations.ts';
import {
  addedCallsTargetDeclaredSymbols,
  compareLegacyQualityPreservation,
  semanticMultiplicityDiff,
} from './source-pipeline-semantic-diff.js';

const openBotRoot =
  process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '/tmp/workspai-openbot-clean-ba3ab6e4';
if (!existsSync(openBotRoot)) {
  console.error('missing openbot pin', openBotRoot);
  process.exit(2);
}

type FactRow = {
  readonly factId: string;
  readonly factType: string;
  readonly predicate: string;
  readonly subjectId: string;
  readonly objectId: string;
  readonly locator: string;
  readonly extension: string;
  readonly canonical: string;
};

function parseCanonical(canonical: string): FactRow | undefined {
  try {
    const value = JSON.parse(canonical) as {
      factId?: string;
      factType?: string;
      predicate?: string;
      subject?: { id?: string };
      object?: { id?: string };
      evidence?: { relativeLocator?: string }[];
      extensions?: Record<string, unknown>;
    };
    if (!value.factId || !value.factType || !value.predicate) return undefined;
    const extension = value.extensions
      ? Object.entries(value.extensions)
          .map(([k, v]) => `${k}=${String(v)}`)
          .sort()
          .join(',')
      : '';
    return {
      factId: value.factId,
      factType: value.factType,
      predicate: value.predicate,
      subjectId: value.subject?.id ?? '',
      objectId: value.object?.id ?? '',
      locator: value.evidence?.[0]?.relativeLocator ?? '',
      extension,
      canonical,
    };
  } catch {
    return undefined;
  }
}

function semanticKey(row: FactRow): string {
  return [
    row.factType,
    row.predicate,
    row.subjectId,
    row.objectId,
    row.locator,
    row.extension,
  ].join('\0');
}

function capturingNative(base: GraphNativePort, sink: string[]): GraphNativePort {
  const record = (bytes: Uint8Array | undefined) => {
    if (!bytes || bytes.byteLength < 8 || !base.canonicalizeFactBatch) return;
    const result = base.canonicalizeFactBatch(bytes);
    if (result.status !== 'complete' || !result.canonical) return;
    for (const entry of result.canonical) sink.push(entry);
  };
  return {
    ...base,
    encodeObservedEdgeCompact(request) {
      const result = base.encodeObservedEdgeCompact!(request);
      if (result.status === 'complete') record(result.bytes);
      return result;
    },
    sourcePipelineCommand(request) {
      const result = base.sourcePipelineCommand!(request);
      if (result.status === 'complete' && result.bytes && result.bytes.byteLength > 0) {
        // Control ops return empty; PROJECT uses the current versioned decoder.
        if (result.bytes[0] === 0x53 && result.bytes[1] === 0x50) {
          record(decodeProjectResponse(result.bytes).bytes);
        } else if (result.bytes[0] === 0x57) {
          record(result.bytes);
        }
      }
      return result;
    },
  };
}

async function collect(label: string, pipeline: boolean) {
  const sink: string[] = [];
  const base = (await loadNodeBundledGraphNativePort())!;
  const native = capturingNative(base, sink);
  const journalRoot = mkdtempSync(join(tmpdir(), `sp1-diff-${label}-j-`));
  const snapshotRoot = mkdtempSync(join(tmpdir(), `sp1-diff-${label}-s-`));
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  delete process.env.WORKSPAI_GRAPH_NATIVE_CALL_GRAPH;
  delete process.env.WORKSPAI_GRAPH_NATIVE_IDENTITY;
  if (pipeline) process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE = '1';
  else delete process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE;

  const session = createGraphProductBuildSession();
  try {
    const result = await buildNodeRepoGraph({
      root: openBotRoot,
      session,
      rustStructuralSource: true,
      rustSourceEdgesNative: true,
      rustSourcePipelineNative: pipeline,
      rustCallGraphNative: false,
      rustIdentityNative: false,
      providers: createStandardRepositoryProviders({
        loadNative: async () => native,
      }).map((provider) =>
        !pipeline && provider.manifest.id === SOURCE_DECLARATIONS_PROVIDER_ID
          ? createSourceDeclarationsOracleProvider({ native })
          : provider
      ),
    });
    const structural =
      result.metrics.sourceDeclarationsStructuralBatch ?? result.sourceDeclarationsStructuralBatch;
    const digest = result.nativeSnapshot?.factDigest?.value ?? '';
    const rows = sink
      .map(parseCanonical)
      .filter((row): row is FactRow => row !== undefined)
      // SD provider only — ESM imports also use encodeObservedEdgeCompact.
      .filter(
        (row) =>
          row.factType === 'source.declaration' ||
          row.factType === 'source.export' ||
          row.factType === 'source.call'
      );
    // Exclude only the build-clock generation marker, preserving semantic quality.
    // Failed/cancelled builds may legitimately have no composed graph-quality
    // section; keep those results reportable instead of crashing the harness.
    const qualityGraph = result.quality.graph;
    const comparableQuality = qualityGraph
      ? {
          ...result.quality,
          graph: Object.fromEntries(
            Object.entries(qualityGraph).filter(([key]) => key !== 'generation')
          ),
        }
      : result.quality;
    return {
      label,
      pipeline,
      status: result.status,
      digest,
      rows,
      quality: comparableQuality,
      qualityGraphAvailable: qualityGraph !== undefined,
      diagnosticCodes: [...new Set(result.diagnostics.map((diagnostic) => diagnostic.code))].sort(),
      providerFailures: result.quality.providerFailures,
      execution: result.metrics.nativeSourcePipeline,
      structuralFallback: structural?.typescriptFallbackCount ?? null,
    };
  } finally {
    try {
      await session.dispose();
    } finally {
      try {
        await disposeResidentSessions();
      } finally {
        rmSync(journalRoot, { recursive: true, force: true });
        rmSync(snapshotRoot, { recursive: true, force: true });
      }
    }
  }
}

const legacy = await collect('legacy', false);
const sp1 = await collect('sp1', true);

const legacyById = new Map(legacy.rows.map((row) => [row.factId, row]));
const sp1ById = new Map(sp1.rows.map((row) => [row.factId, row]));
const legacySemantics = legacy.rows.map(semanticKey);
const sp1Semantics = sp1.rows.map(semanticKey);

const onlyLegacyIds = [...legacyById.keys()].filter((id) => !sp1ById.has(id)).sort();
const onlySp1Ids = [...sp1ById.keys()].filter((id) => !legacyById.has(id)).sort();
const sharedIdContentMismatch = [...legacyById.keys()]
  .filter((id) => sp1ById.has(id))
  .filter((id) => legacyById.get(id)!.canonical !== sp1ById.get(id)!.canonical)
  .sort();

const semanticDiff = semanticMultiplicityDiff(legacySemantics, sp1Semantics);

function summarize(ids: string[], byId: Map<string, FactRow>, limit = 12) {
  return ids.slice(0, limit).map((id) => {
    const row = byId.get(id)!;
    return {
      factId: row.factId,
      factType: row.factType,
      predicate: row.predicate,
      locator: row.locator,
      subjectId: row.subjectId,
      objectId: row.objectId,
      extension: row.extension,
    };
  });
}

function summarizeSem(differences: ReadonlyMap<string, number>, rows: FactRow[], limit = 12) {
  const firstRowByKey = new Map<string, FactRow>();
  for (const row of rows) {
    const key = semanticKey(row);
    if (!firstRowByKey.has(key)) firstRowByKey.set(key, row);
  }
  return [...differences.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(0, limit)
    .map(([key, multiplicity]) => {
      const row = firstRowByKey.get(key)!;
      return {
        factType: row.factType,
        predicate: row.predicate,
        locator: row.locator,
        subjectId: row.subjectId,
        objectId: row.objectId,
        extension: row.extension,
        factId: row.factId,
        multiplicity,
      };
    });
}

function totalMultiplicity(differences: ReadonlyMap<string, number>): number {
  return [...differences.values()].reduce((total, count) => total + count, 0);
}

const typeHist = (rows: FactRow[]) => {
  const out: Record<string, number> = {};
  for (const row of rows) out[row.factType] = (out[row.factType] ?? 0) + 1;
  return out;
};

let nativeExecuted = false;
try {
  assertNativeSourcePipelineExecution(sp1.execution);
  nativeExecuted = true;
} catch {
  // Non-executed runs are diagnostics, never successful parity evidence.
}
const comparable =
  nativeExecuted &&
  [legacy, sp1].every(
    (run) =>
      (run.status === 'complete' || run.status === 'partial') &&
      /^[a-f0-9]{64}$/.test(run.digest) &&
      run.rows.length > 0
  );
const qualityMatch = JSON.stringify(legacy.quality) === JSON.stringify(sp1.quality);
const qualityCompatibility = compareLegacyQualityPreservation(legacy.quality, sp1.quality);
const addedRows = onlySp1Ids.map((id) => sp1ById.get(id)!);
const sp1DeclaredSymbolIds = new Set(
  sp1.rows.filter((row) => row.factType === 'source.declaration').map((row) => row.objectId)
);
const additiveCallsSupported = addedCallsTargetDeclaredSymbols(addedRows, sp1DeclaredSymbolIds);
const nonRegressiveSemantics =
  comparable &&
  onlyLegacyIds.length === 0 &&
  sharedIdContentMismatch.length === 0 &&
  qualityCompatibility.preserved &&
  (addedRows.length === 0 || additiveCallsSupported);
const factsMatch =
  comparable &&
  legacy.digest === sp1.digest &&
  legacy.rows.length === sp1.rows.length &&
  onlyLegacyIds.length === 0 &&
  onlySp1Ids.length === 0 &&
  sharedIdContentMismatch.length === 0;
const parity = factsMatch && qualityMatch;

const report = {
  artifactClass: 'diagnostic',
  nativeExecuted,
  comparable,
  parity,
  factsMatch,
  qualityMatch,
  qualityCompatibilityMatch: qualityCompatibility.preserved,
  qualityCompatibility,
  semanticCompatibility: {
    status: !comparable
      ? 'not-comparable'
      : factsMatch && qualityMatch
        ? 'exact'
        : nonRegressiveSemantics
          ? 'additive-supported'
          : 'regression',
    noLegacyFactLoss: onlyLegacyIds.length === 0,
    noSharedFactIdentityChanges: sharedIdContentMismatch.length === 0,
    addedFactCount: addedRows.length,
    allAddedFactsAreCallsToDeclaredSymbols: additiveCallsSupported,
    legacyQualityPreserved: qualityCompatibility.preserved,
  },
  schema: 'workspai.graph.source-pipeline-fact-diff.v3',
  openBot: openBotRoot,
  g8: 'BLOCKED',
  legacy: {
    status: legacy.status,
    qualityGraphAvailable: legacy.qualityGraphAvailable,
    diagnosticCodes: legacy.diagnosticCodes,
    providerFailures: legacy.providerFailures,
    quality: legacy.quality,
    digest: legacy.digest,
    count: legacy.rows.length,
    byType: typeHist(legacy.rows),
    structuralFallback: legacy.structuralFallback,
  },
  sp1: {
    status: sp1.status,
    qualityGraphAvailable: sp1.qualityGraphAvailable,
    diagnosticCodes: sp1.diagnosticCodes,
    providerFailures: sp1.providerFailures,
    quality: sp1.quality,
    digest: sp1.digest,
    count: sp1.rows.length,
    execution: sp1.execution,
    byType: typeHist(sp1.rows),
    structuralFallback: sp1.structuralFallback,
  },
  idDiff: {
    onlyLegacyCount: onlyLegacyIds.length,
    onlySp1Count: onlySp1Ids.length,
    sharedIdContentMismatchCount: sharedIdContentMismatch.length,
    onlyLegacySample: summarize(onlyLegacyIds, legacyById),
    onlySp1Sample: summarize(onlySp1Ids, sp1ById),
    sharedMismatchSample: sharedIdContentMismatch.slice(0, 8).map((id) => ({
      factId: id,
      legacy: summarize([id], legacyById)[0],
      sp1: summarize([id], sp1ById)[0],
      legacyCanonicalHash: createHash('sha256')
        .update(legacyById.get(id)!.canonical)
        .digest('hex')
        .slice(0, 16),
      sp1CanonicalHash: createHash('sha256')
        .update(sp1ById.get(id)!.canonical)
        .digest('hex')
        .slice(0, 16),
    })),
  },
  semanticDiff: {
    comparison: 'multiset',
    onlyLegacyCount: totalMultiplicity(semanticDiff.onlyLeft),
    onlySp1Count: totalMultiplicity(semanticDiff.onlyRight),
    onlyLegacySample: summarizeSem(semanticDiff.onlyLeft, legacy.rows),
    onlySp1Sample: summarizeSem(semanticDiff.onlyRight, sp1.rows),
  },
};

const outPath =
  process.env.WORKSPAI_GRAPH_FACT_DIFF_ARTIFACT ?? '/tmp/workspai-source-pipeline-fact-diff.json';
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
console.error('wrote', outPath);

process.exitCode = !comparable ? 2 : parity ? 0 : 1;
