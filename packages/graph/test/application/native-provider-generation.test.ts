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
  providerGenerationScopeKey,
} from '../../src/application/native-partition-session.js';
import { resolveComposeBinary } from '../../src/application/owned-composition.js';
import { encodeGraphPartitionIdentity } from '../../src/conformance/portable-identifier-codec.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['generation-test'] as [string] };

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
    subject: entity('file:src/a.ts'),
    predicate: 'imports',
    object: entity(target, 'module'),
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

function sourceSlice(
  facts: readonly GraphWorkspaceFact[],
  subpartition = 0,
  locator = 'src/provider.ts'
): GraphCompositionSource {
  const input = { locator, digest };
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: 'provider', version: '1' },
    batchId: `batch:${subpartition}`,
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
    semanticSubpartition: subpartition,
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
    semanticSubpartition: subpartition,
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

function requestFor(...slices: GraphCompositionSource[]): GraphCompositionRequest {
  return {
    ontology,
    sources: slices,
    policy: GRAPH_STANDARD_COMPOSITION_POLICY,
  };
}

describe('native provider generation transactions', () => {
  let journalRoot = '';
  let previousJournal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-gen-journal-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
  });

  it('keeps multichunk scope digests native-compatible across warm generations', async () => {
    if (!resolveComposeBinary()) throw new Error('native engine required');
    const slices = Array.from({ length: 13 }, (_, index) =>
      sourceSlice([fact(`fact:c${index}`, `module:m${index}`)], index)
    );
    const request = requestFor(...slices);
    const session = await NativePartitionSession.open(request, '2026-10-18T00:00:00.000Z');
    try {
      let digest: string | undefined;
      for (let run = 0; run < 2; run++) {
        await session.beginBuild();
        await session.beginProviderGeneration(slices[0]!);
        for (const [index, slice] of slices.entries()) {
          await session.stageProviderGenerationPartition(
            encodeGraphPartitionIdentity('provider', '1', ['src/provider.ts'], index),
            slice,
            semanticFactCanonical
          );
        }
        const result = await session.commit(request, '2026-10-18T00:00:00.000Z');
        expect(result.factDigest).toMatch(/^[a-f0-9]{64}$/u);
        if (digest) expect(result.factDigest).toBe(digest);
        digest = result.factDigest;
      }
    } finally {
      await session.destroy();
    }
  }, 60_000);

  it('commits a generation atomically and abort leaves the prior snapshot unchanged', async () => {
    if (!resolveComposeBinary()) return;
    const sliceA = sourceSlice([fact('fact:a1', 'module:a')], 0);
    const request = requestFor(sliceA);
    const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
    const partitionA = encodeGraphPartitionIdentity('provider', '1', ['src/provider.ts'], 0);
    await session.beginProviderGeneration(sliceA);
    await session.stageProviderGenerationPartition(partitionA, sliceA, semanticFactCanonical);
    await session.commitProviderGeneration();
    const baseline = await session.commit(request, '2026-09-26T00:00:00.000Z');
    const baselineDigest = baseline.factDigest;

    const sliceB = sourceSlice([fact('fact:a2', 'module:b')], 0);
    await session.beginProviderGeneration(sliceB);
    await session.stageProviderGenerationPartition(partitionA, sliceB, semanticFactCanonical);
    await session.abortProviderGeneration();

    const sliceC = sourceSlice([fact('fact:a1', 'module:a')], 0);
    await session.beginProviderGeneration(sliceC);
    await session.stageProviderGenerationPartition(partitionA, sliceC, semanticFactCanonical);
    await session.commitProviderGeneration();
    const restored = await session.commit(requestFor(sliceC), '2026-09-26T00:00:00.000Z');
    expect(restored.factDigest).toBe(baselineDigest);
    await session.destroy();
  });

  it('replaces a generation with fewer subpartitions and drops the stale tail', async () => {
    if (!resolveComposeBinary()) return;
    const slice0 = sourceSlice([fact('fact:a1', 'module:a')], 0);
    const slice1 = sourceSlice([fact('fact:a2', 'module:b')], 1);
    const request = requestFor(slice0, slice1);
    const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
    expect(providerGenerationScopeKey(slice0).length).toBeGreaterThan(0);
    const partition0 = encodeGraphPartitionIdentity('provider', '1', ['src/provider.ts'], 0);
    const partition1 = encodeGraphPartitionIdentity('provider', '1', ['src/provider.ts'], 1);
    await session.beginProviderGeneration(slice0);
    await session.stageProviderGenerationPartition(partition0, slice0, semanticFactCanonical);
    await session.stageProviderGenerationPartition(partition1, slice1, semanticFactCanonical);
    await session.commitProviderGeneration();
    await session.commit(request, '2026-09-26T00:00:00.000Z');

    const onlyZero = sourceSlice([fact('fact:a3', 'module:c')], 0);
    await session.beginProviderGeneration(onlyZero);
    await session.stageProviderGenerationPartition(partition0, onlyZero, semanticFactCanonical);
    await session.commitProviderGeneration();
    const after = await session.commit(requestFor(onlyZero), '2026-09-26T00:00:00.000Z');
    expect(after.partitions.some((partition) => partition.partitionId.includes(':s1:'))).toBe(
      false
    );
    await session.destroy();
  });

  it('stages multiple provider scopes inside one build without intermediate generation commits', async () => {
    if (!resolveComposeBinary()) return;
    const slice0 = sourceSlice([fact('fact:a1', 'module:a')], 0, 'src/a.ts');
    const slice1 = sourceSlice([fact('fact:b1', 'module:b')], 0, 'src/b.ts');
    const request = requestFor(slice0, slice1);
    const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
    await session.beginBuild();
    const partitionA = encodeGraphPartitionIdentity('provider', '1', ['src/a.ts'], 0);
    const partitionB = encodeGraphPartitionIdentity('provider', '1', ['src/b.ts'], 0);
    await session.beginProviderGeneration(slice0);
    await session.stageProviderGenerationPartition(partitionA, slice0, semanticFactCanonical);
    await session.beginProviderGeneration(slice1);
    await session.stageProviderGenerationPartition(partitionB, slice1, semanticFactCanonical);
    const committed = await session.commit(request, '2026-09-26T00:00:00.000Z');
    expect(committed.partitions.map((entry) => entry.partitionId).sort()).toEqual(
      [partitionA, partitionB].sort()
    );
    expect(session.buildTransportStats().generationCount).toBe(2);
    await session.destroy();
  });
});
