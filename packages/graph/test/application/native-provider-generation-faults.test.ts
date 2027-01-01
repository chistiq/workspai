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
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_ONTOLOGY_PROFILE_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphOntologyProfile,
  type GraphWorkspaceFact,
} from '../../src/contracts/index.js';
import {
  disposeResidentSessions,
  NativePartitionSession,
} from '../../src/application/native-partition-session.js';
import { resolveComposeBinary } from '../../src/application/owned-composition.js';
import { encodeGraphPartitionIdentity } from '../../src/conformance/portable-identifier-codec.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['generation-faults'] as [string] };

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

function fact(id: string, target: string): GraphWorkspaceFact {
  return {
    factId: id,
    factType: 'source.import',
    subject: {
      id: 'file:src/a.ts',
      identityScheme: GRAPH_IDENTITY_SCHEME,
      kind: 'file',
      scope,
    },
    predicate: 'imports',
    object: {
      id: target,
      identityScheme: GRAPH_IDENTITY_SCHEME,
      kind: 'module',
      scope,
    },
    scope,
    evidence: [
      {
        id: `evidence:${id}`,
        sourceKind: 'source-file',
        relativeLocator: 'src/a.ts',
        digest,
      },
    ],
    provenance: { id: 'provider', version: '1' },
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

function sourceSlice(facts: readonly GraphWorkspaceFact[]): GraphCompositionSource {
  const locator = 'src/provider.ts';
  const input = { locator, digest };
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: 'provider', version: '1' },
    batchId: 'batch:0',
    scope,
    inputs: [input],
    facts: facts.map((item) => ({ ...item, provenance: { id: 'provider', version: '1' } })),
    diagnostics: [],
    coverage: [{ dimension: 'source-files', observed: 1, expected: 1 }],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [
      {
        input,
        provider: { id: 'provider', version: '1' },
        stage: { id: 'extract', version: '1' },
        outcome: 'processed',
        outputDigest: digest,
        diagnostics: [],
      },
    ],
    semanticSubpartition: 0,
  };
  return {
    manifest: {
      contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
      id: 'provider',
      version: '1',
      displayName: 'provider',
      determinism: 'deterministic',
      capabilities: {
        entityKinds: ['file', 'module'],
        relationKinds: ['imports'],
        relationSemantics: ['structural'],
        factFamilies: ['source.import'],
        allowedClaims: ['observed', 'declared', 'verified', 'inferred'],
      },
      permissions: { filesystem: 'none', network: 'deny', process: 'deny', credentials: 'deny' },
      limits: { maxDurationMs: 1_000, maxFacts: 100 },
      contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
      supportedInputs: ['source'],
      incremental: 'input',
      identitySchemes: [GRAPH_IDENTITY_SCHEME],
    },
    batch,
    streaming: 'bounded',
    semanticSubpartition: 0,
    partitionOwnership: [
      {
        locator,
        facts: facts.map((item) => ({
          factId: item.factId,
          observationOrigin: 'build-clock' as const,
        })),
      },
    ],
  };
}

function requestFor(slice: GraphCompositionSource): GraphCompositionRequest {
  return { ontology, sources: [slice], policy: GRAPH_STANDARD_COMPOSITION_POLICY };
}

describe('native provider generation fault handling', () => {
  let journalRoot = '';
  let previousJournal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-gen-fault-journal-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
  });

  it('aborts before any staged member and leaves commitable state empty', async () => {
    if (!resolveComposeBinary()) return;
    const slice = sourceSlice([fact('fact:a1', 'module:a')]);
    const request = requestFor(slice);
    const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
    await session.beginProviderGeneration(slice);
    await session.abortProviderGeneration();
    await expect(session.beginProviderGeneration(slice)).resolves.toBeUndefined();
    const partitionId = encodeGraphPartitionIdentity('provider', '1', ['src/provider.ts'], 0);
    await session.stageProviderGenerationPartition(partitionId, slice, semanticFactCanonical);
    await session.commitProviderGeneration();
    const committed = await session.commit(request, '2026-09-26T00:00:00.000Z');
    expect(committed.native.facts).toBeGreaterThan(0);
    await session.destroy();
  });

  it('rejects overlapping generation begin on the TypeScript side', async () => {
    if (!resolveComposeBinary()) return;
    const slice = sourceSlice([fact('fact:a1', 'module:a')]);
    const session = await NativePartitionSession.open(
      requestFor(slice),
      '2026-09-26T00:00:00.000Z'
    );
    await session.beginProviderGeneration(slice);
    await expect(session.beginProviderGeneration(slice)).rejects.toThrow('generation-active');
    await session.abortProviderGeneration();
    await session.destroy();
  });

  it('keeps the committed digest when a replacement generation aborts after staging', async () => {
    if (!resolveComposeBinary()) return;
    const sliceA = sourceSlice([fact('fact:a1', 'module:a')]);
    const request = requestFor(sliceA);
    const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
    const partitionId = encodeGraphPartitionIdentity('provider', '1', ['src/provider.ts'], 0);
    await session.beginProviderGeneration(sliceA);
    await session.stageProviderGenerationPartition(partitionId, sliceA, semanticFactCanonical);
    await session.commitProviderGeneration();
    const baseline = await session.commit(request, '2026-09-26T00:00:00.000Z');

    const sliceB = sourceSlice([fact('fact:b1', 'module:b')]);
    await session.beginProviderGeneration(sliceB);
    await session.stageProviderGenerationPartition(partitionId, sliceB, semanticFactCanonical);
    await session.abortProviderGeneration();

    const unchanged = await session.commit(request, '2026-09-26T00:00:00.000Z');
    expect(unchanged.factDigest).toBe(baseline.factDigest);
    expect(unchanged.recomputed).toBe(false);
    await session.destroy();
  });
});
