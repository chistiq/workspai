import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  GRAPH_STANDARD_COMPOSITION_POLICY,
  type GraphCompositionRequest,
  type GraphCompositionSource,
} from '../../src/application/composition-types.js';
import {
  disposeResidentSessions,
  NativePartitionSession,
  projectExplicitPartitions,
  providerGenerationScopeKey,
} from '../../src/application/native-partition-session.js';
import { resolveComposeBinary } from '../../src/application/owned-composition.js';
import { encodeGraphPartitionIdentity } from '../../src/conformance/portable-identifier-codec.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_ONTOLOGY_PROFILE_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphOntologyProfile,
  type GraphWorkspaceFact,
} from '../../src/contracts/index.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['stream-product-path'] as [string] };

const ontology: GraphOntologyProfile = {
  contract: GRAPH_ONTOLOGY_PROFILE_CONTRACT,
  id: 'workspai.graph.ontology.test',
  version: '1',
  entities: [
    { kind: 'file', family: 'source' },
    { kind: 'module', family: 'source' },
  ],
  relations: [
    {
      kind: 'imports',
      semantics: 'structural',
      subjectFamilies: ['source'],
      objectFamilies: ['source'],
      symmetric: false,
      transitive: false,
      allowedAuthorities: ['declared', 'observed', 'verified', 'inferred'],
      proofPolicy: { id: 'workspai.graph.proof.test', version: '1' },
    },
  ],
};

function entity(id: string, kind: 'file' | 'module' = 'file') {
  return { id, identityScheme: GRAPH_IDENTITY_SCHEME, kind, scope };
}

function fact(id: string, target: string): GraphWorkspaceFact {
  return {
    factId: id,
    factType: 'source.import',
    subject: entity('file:src/stream.ts'),
    predicate: 'imports',
    object: entity(target, 'module'),
    scope,
    evidence: [
      {
        id: `evidence:${id}`,
        sourceKind: 'source-file',
        relativeLocator: 'src/stream.ts',
        digest,
      },
    ],
    provenance: { id: 'stream-provider', version: '1' },
    derivation: 'extracted',
    authority: 'observed',
    confidence: 1,
    freshness: { status: 'current' },
    truthLifecycle: { invalidatedBy: ['input-change'] },
    observedAt: '2026-09-26T00:00:00.000Z',
    inputDigest: digest,
    unknownZones: [],
  };
}

function streamedSlice(facts: readonly GraphWorkspaceFact[]): GraphCompositionSource {
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: 'stream-provider', version: '1' },
    batchId: 'batch:stream',
    scope,
    inputs: [{ locator: 'src/stream.ts', digest }],
    facts: [...facts],
    diagnostics: [],
    coverage: [{ dimension: 'source-files', observed: 1, expected: 1 }],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [],
  };
  return {
    manifest: {
      contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
      id: 'stream-provider',
      version: '1',
      displayName: 'stream',
      determinism: 'deterministic',
      capabilities: {
        entityKinds: ['file', 'module'],
        relationKinds: ['imports'],
        relationSemantics: ['structural'],
        factFamilies: ['source.import'],
        allowedClaims: ['observed'],
      },
      permissions: { filesystem: 'none', network: 'deny', process: 'deny', credentials: 'deny' },
      limits: { maxDurationMs: 1_000, maxFacts: 100_000 },
      contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
      supportedInputs: ['source'],
      incremental: 'input',
      identitySchemes: [GRAPH_IDENTITY_SCHEME],
    },
    batch,
    streaming: 'bounded',
  };
}

function legacyShellSource(): GraphCompositionSource {
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: 'legacy-provider', version: '1' },
    batchId: 'batch:legacy',
    scope,
    inputs: [{ locator: 'package.json', digest }],
    facts: [fact('fact:legacy', 'module:legacy')],
    diagnostics: [],
    coverage: [],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [],
  };
  return {
    manifest: {
      contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
      id: 'legacy-provider',
      version: '1',
      displayName: 'legacy',
      determinism: 'deterministic',
      capabilities: {
        entityKinds: ['file', 'module'],
        relationKinds: ['imports'],
        relationSemantics: ['structural'],
        factFamilies: ['source.import'],
        allowedClaims: ['observed'],
      },
      permissions: { filesystem: 'none', network: 'deny', process: 'deny', credentials: 'deny' },
      limits: { maxDurationMs: 1_000, maxFacts: 100_000 },
      contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
      supportedInputs: ['source'],
      incremental: 'input',
      identitySchemes: [GRAPH_IDENTITY_SCHEME],
    },
    batch,
    streaming: 'legacy-array',
  };
}

describe('native stream product path', () => {
  let journalRoot = '';
  let previousJournal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-stream-product-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
  });

  it('flushes streamed generations before legacy UPSERT partitions (OpenBot-shaped path)', async () => {
    if (!resolveComposeBinary()) return;
    const streamed = streamedSlice([fact('fact:stream', 'module:stream')]);
    const legacy = legacyShellSource();
    const request: GraphCompositionRequest = {
      ontology,
      sources: [{ ...legacy, batch: { ...legacy.batch, facts: [] } }],
      policy: GRAPH_STANDARD_COMPOSITION_POLICY,
    };
    const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
    await session.beginBuild();
    const slice = projectExplicitPartitions(streamed)[0]!;
    const partitionId = encodeGraphPartitionIdentity('stream-provider', '1', ['src/stream.ts'], 0);
    expect(providerGenerationScopeKey(slice).length).toBeGreaterThan(0);
    await session.beginProviderGeneration(slice);
    await session.stageProviderGenerationPartition(partitionId, slice, semanticFactCanonical);
    await session.flushOpenProviderGenerationToWire();
    const legacyPartition = encodeGraphPartitionIdentity('legacy-provider', '1', ['package.json']);
    await session.upsertIfChanged(legacyPartition, legacy, semanticFactCanonical);
    const committed = await session.commit(
      {
        ...request,
        sources: [streamed, legacy],
      },
      '2026-09-26T00:00:00.000Z'
    );
    expect(committed.partitions.map((entry) => entry.partitionId).sort()).toEqual(
      [partitionId, legacyPartition].sort()
    );
    await session.destroy();
  }, 120_000);

  it('keeps unchanged semantic subpartitions when only one member changes', async () => {
    if (!resolveComposeBinary()) return;
    const slice0Base = streamedSlice([fact('fact:s0', 'module:a')]);
    const slice0 = { ...slice0Base, batch: { ...slice0Base.batch, semanticSubpartition: 0 } };
    const slice1Base = streamedSlice([fact('fact:s1', 'module:b')]);
    const slice1 = { ...slice1Base, batch: { ...slice1Base.batch, semanticSubpartition: 1 } };
    const request: GraphCompositionRequest = {
      ontology,
      sources: [slice0, slice1],
      policy: GRAPH_STANDARD_COMPOSITION_POLICY,
    };
    const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
    const p0 = encodeGraphPartitionIdentity('stream-provider', '1', ['src/stream.ts'], 0);
    const p1 = encodeGraphPartitionIdentity('stream-provider', '1', ['src/stream.ts'], 1);
    await session.beginBuild();
    await session.beginProviderGeneration(slice0);
    await session.stageProviderGenerationPartition(p0, slice0, semanticFactCanonical);
    await session.stageProviderGenerationPartition(p1, slice1, semanticFactCanonical);
    const baseline = await session.commit(request, '2026-09-26T00:00:00.000Z');

    const changedBase = streamedSlice([fact('fact:s1b', 'module:c')]);
    const changed = {
      ...changedBase,
      batch: { ...changedBase.batch, semanticSubpartition: 1 },
    };
    await session.beginBuild();
    await session.beginProviderGeneration(changed);
    session.registerUnchangedGenerationMember(p0, slice0, semanticFactCanonical);
    await session.stageProviderGenerationPartition(p1, changed, semanticFactCanonical);
    const after = await session.commit(request, '2026-09-26T12:00:00.000Z');
    expect(after.partitions.some((entry) => entry.partitionId === p0)).toBe(true);
    expect(after.partitions.some((entry) => entry.partitionId === p1)).toBe(true);
    expect(after.factDigest).not.toBe(baseline.factDigest);
    await session.destroy();
  });
});
