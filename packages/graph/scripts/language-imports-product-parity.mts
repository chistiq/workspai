import { createRepositorySurfacesOracleProvider } from '../test/support/repository-surfaces-oracle.js';
import { createRepositoryFilesOracleProvider } from '../test/support/repository-files-oracle.js';
import { decodeSourceFileInventoryChunksResponse } from '../src/providers/source-file-native-encode.js';
import { createDocumentationSurfacesOracleProvider } from '../test/support/documentation-surfaces-oracle.js';
import { createArchitectureDecisionsOracleProvider } from '../test/support/architecture-decisions-oracle.js';
import { createBuildTopologyOracleProvider } from '../test/support/build-topology-oracle.js';
import { createEcmascriptImportsOracleProvider } from '../test/support/ecmascript-imports-oracle.js';
import { createLanguageImportsOracleProvider } from '../test/support/language-imports-oracle.js';
import { createSourceEntrypointsOracleProvider } from '../test/support/source-entrypoints-oracle.js';
import { createSourceLanguageOracleProvider } from '../test/support/source-language-oracle.js';
/** Whole-product semantic parity, not a latency/RSS campaign. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
  loadNodeBundledGraphNativePort,
} from '../src/adapters/node/index.js';
import { disposeResidentSessions } from '../src/application/native-partition-session.js';
import { encodeCompactFactBatch } from '../src/application/compact-fact-ir.js';
import {
  createStandardRepositoryProviders,
  LANGUAGE_IMPORTS_PROVIDER_ID,
  ECMASCRIPT_IMPORTS_PROVIDER_ID,
  SOURCE_ENTRYPOINTS_PROVIDER_ID,
  SOURCE_LANGUAGE_PROVIDER_ID,
  BUILD_TOPOLOGY_PROVIDER_ID,
  DOCUMENTATION_SURFACES_PROVIDER_ID,
  ARCHITECTURE_DECISIONS_PROVIDER_ID,
  REPOSITORY_FILES_PROVIDER_ID,
} from '../src/providers/index.js';
import { decodeSourceLanguageResponse } from '../src/providers/source-language-compact-native.js';
import type { GraphFactBatch } from '../src/contracts/index.js';
import { decodeEcmascriptImportsCompactResponse } from '../src/providers/ecmascript-imports-compact-native.js';

const root = process.argv[2],
  out = process.argv[3];
if (!root || !out) throw new Error('usage: language-imports-product-parity.mts ROOT ARTIFACT');
const family = process.argv[4] ?? 'language-imports';
if (
  ![
    'language-imports',
    'ecmascript-imports',
    'entrypoints',
    'source-language',
    'build-topology',
    'documentation',
    'architecture-decisions',
    'repository-files',
    'repository-surfaces',
  ].includes(family)
)
  throw new Error('unknown family');
const familyId =
  family === 'repository-surfaces'
    ? 'workspai.graph.provider.repository-surfaces'
    : family === 'repository-files'
      ? REPOSITORY_FILES_PROVIDER_ID
      : family === 'documentation'
        ? DOCUMENTATION_SURFACES_PROVIDER_ID
        : family === 'architecture-decisions'
          ? ARCHITECTURE_DECISIONS_PROVIDER_ID
          : family === 'build-topology'
            ? BUILD_TOPOLOGY_PROVIDER_ID
            : family === 'entrypoints'
              ? SOURCE_ENTRYPOINTS_PROVIDER_ID
              : family === 'source-language'
                ? SOURCE_LANGUAGE_PROVIDER_ID
                : family === 'ecmascript-imports'
                  ? ECMASCRIPT_IMPORTS_PROVIDER_ID
                  : LANGUAGE_IMPORTS_PROVIDER_ID;
const projectOp =
  family === 'documentation' ||
  family === 'architecture-decisions' ||
  family === 'repository-surfaces'
    ? 20
    : family === 'build-topology'
      ? 16
      : family === 'entrypoints'
        ? 11
        : family === 'source-language'
          ? 12
          : family === 'ecmascript-imports'
            ? 7
            : 10;
process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
delete process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
delete process.env.WORKSPAI_GRAPH_COMPOSE_FAULT;
delete process.env.WORKSPAI_GRAPH_CHILD_FAULT;
const base = await loadNodeBundledGraphNativePort();
if (!base?.sourcePipelineCommand || !base.canonicalizeFactBatch)
  throw new Error('native-unavailable');
async function run(compact: boolean) {
  const journal = mkdtempSync(join(tmpdir(), 'language-parity-j-'));
  const snapshot = mkdtempSync(join(tmpdir(), 'language-parity-s-'));
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
  const rows: string[] = [];
  let scans = 0,
    projections = 0,
    tsIdentityCalls = 0;
  const recordLegacy = (batch: GraphFactBatch) => {
    if (!batch.facts.length) return;
    // A materialized oracle can exceed the encoder's 8192-fact batch limit.
    // Bound observer chunks without changing product limits or dropping facts.
    for (let offset = 0; offset < batch.facts.length; offset += 128) {
      const encoded = encodeCompactFactBatch(batch.facts.slice(offset, offset + 128));
      if (!encoded) throw new Error('legacy-encode-failed');
      const canonical = base!.canonicalizeFactBatch!(encoded.bytes);
      if (canonical.status !== 'complete') throw new Error('canonical-failed');
      rows.push(...canonical.canonical);
    }
  };
  const native = {
    ...base!,
    encodeSourceFileCompact(bytes: Uint8Array) {
      const result = base!.encodeSourceFileCompact!(bytes);
      if (
        family === 'repository-files' &&
        bytes.byteLength >= 8 &&
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) === 7
      ) {
        projections++;
        if (result.status !== 'complete' || !result.bytes)
          throw new Error('native-source-file-failed');
        const wire = result.bytes;
        if (wire.byteLength < 16) throw new Error('source-file-response-truncated');
        const count = new DataView(wire.buffer, wire.byteOffset, wire.byteLength).getUint32(
          8,
          true
        );
        for (const chunk of decodeSourceFileInventoryChunksResponse(wire, count)) {
          const canonical = base!.canonicalizeFactBatch!(chunk.bytes);
          if (canonical.status !== 'complete') throw new Error('canonical-failed');
          rows.push(...canonical.canonical);
        }
      }
      return result;
    },
    sourcePipelineCommand(bytes: Uint8Array) {
      const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
      const result = base!.sourcePipelineCommand!(bytes);
      if (
        (op === 9 && family === 'language-imports') ||
        (op === 8 && family === 'ecmascript-imports') ||
        (op === 11 && family === 'entrypoints') ||
        (op === 12 && family === 'source-language') ||
        (op === 17 && family === 'build-topology')
      )
        scans++;
      if (
        family !== 'repository-files' &&
        op === projectOp &&
        (op !== 20 ||
          new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(16, true) ===
            (family === 'documentation' ? 0 : family === 'repository-surfaces' ? 2 : 1))
      ) {
        projections++;
        if (result.status !== 'complete' || !result.bytes)
          throw new Error('native-language-failed');
        const chunks =
          family === 'source-language'
            ? decodeSourceLanguageResponse(result.bytes, 100_000).chunks.map(
                (chunk) => chunk.compact
              )
            : decodeEcmascriptImportsCompactResponse(result.bytes).chunks;
        for (const chunk of chunks) {
          const canonical = base!.canonicalizeFactBatch!(chunk.bytes);
          if (canonical.status !== 'complete') throw new Error('canonical-failed');
          rows.push(...canonical.canonical);
        }
      }
      return result;
    },
  };
  const providers = createStandardRepositoryProviders({ loadNative: async () => native }).map(
    (provider) => {
      if (provider.manifest.id !== familyId) return provider;
      if (!compact) {
        // Compare the original collect boundary with the independent frozen oracle.
        const { partitionStream: _stream, ...legacyProvider } =
          family === 'repository-surfaces'
            ? createRepositorySurfacesOracleProvider()
            : family === 'repository-files'
              ? createRepositoryFilesOracleProvider()
              : family === 'documentation'
                ? createDocumentationSurfacesOracleProvider()
                : family === 'architecture-decisions'
                  ? createArchitectureDecisionsOracleProvider()
                  : family === 'build-topology'
                    ? createBuildTopologyOracleProvider()
                    : family === 'source-language'
                      ? createSourceLanguageOracleProvider()
                      : family === 'entrypoints'
                        ? createSourceEntrypointsOracleProvider()
                        : family === 'ecmascript-imports'
                          ? createEcmascriptImportsOracleProvider()
                          : createLanguageImportsOracleProvider();
        if (legacyProvider.manifest.id !== familyId) throw new Error('oracle-provider-identity');
        return {
          ...legacyProvider,
          collect: async (request: Parameters<typeof provider.collect>[0]) => {
            const batch = (await legacyProvider.collect(request)) as GraphFactBatch;
            recordLegacy(batch);
            return batch;
          },
        };
      }
      return {
        ...provider,
        async *partitionStream(
          request: Parameters<NonNullable<typeof provider.partitionStream>>[0]
        ) {
          for await (const batch of provider.partitionStream!({
            ...request,
            consumeObservedEdgeNativeCompact: compact,
            resolveIdentity: compact
              ? async () => {
                  tsIdentityCalls++;
                  throw new Error('TS language identity rerun');
                }
              : request.resolveIdentity,
          })) {
            if (!compact) recordLegacy(batch);
            yield batch;
          }
        },
      };
    }
  );
  const session = createGraphProductBuildSession();
  try {
    const result = await buildNodeRepoGraph({
      root,
      session,
      providers,
      rustStructuralSource: true,
      rustSourceEdgesNative: true,
      rustSourcePipelineNative: true,
      rustSourceFileNative: family === 'repository-files' && !compact ? false : true,
      rustRepositoryRoutesNative: true,
      rustCallGraphNative: false,
      rustIdentityNative: false,
    });
    const digest = result.nativeSnapshot?.factDigest?.value;
    if (!digest) {
      writeFileSync(
        `${out}.failure.json`,
        JSON.stringify(
          {
            family,
            compact,
            status: result.status,
            diagnostics: result.diagnostics,
            quality: result.quality,
            providers: result.providers,
          },
          null,
          2
        ) + '\n'
      );
      throw new Error('empty-native-digest');
    }
    // Build-clock generation metadata is not semantic coverage evidence.
    const { generation: _generation, ...qualityGraph } = result.quality.graph;
    return {
      compact,
      status: result.status,
      digest,
      factCount: rows.length,
      rows: rows.sort(),
      scans,
      projections,
      tsIdentityCalls,
      providerFailures: result.quality.providerFailures,
      quality: { ...result.quality, graph: qualityGraph },
    };
  } finally {
    await session.dispose();
    await disposeResidentSessions();
    rmSync(journal, { recursive: true, force: true });
    rmSync(snapshot, { recursive: true, force: true });
  }
}
const legacy = await run(false),
  native = await run(true);
const canonicalMatch = JSON.stringify(legacy.rows) === JSON.stringify(native.rows);
const digestMatch = legacy.digest === native.digest;
const qualityMatch = JSON.stringify(legacy.quality) === JSON.stringify(native.quality);
const pass =
  canonicalMatch &&
  digestMatch &&
  qualityMatch &&
  legacy.status === native.status &&
  native.projections > 0 &&
  native.tsIdentityCalls === 0;
const artifact = {
  schema: 'workspai.graph.language-import-product-parity.v1',
  artifactClass: 'diagnostic',
  family,
  root,
  canonicalMatch,
  digestMatch,
  qualityMatch,
  pass,
  legacy,
  native,
};
writeFileSync(out, JSON.stringify(artifact, null, 2) + '\n');
console.log(
  JSON.stringify({
    root,
    pass,
    canonicalMatch,
    digestMatch,
    qualityMatch,
    legacyFacts: legacy.factCount,
    nativeFacts: native.factCount,
    scans: native.scans,
    projections: native.projections,
    tsIdentityCalls: native.tsIdentityCalls,
    out,
  })
);
if (!pass) process.exitCode = 1;
