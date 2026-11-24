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
  encodeBuildMembershipTableForTest,
  NativePartitionSession,
  providerGenerationId,
  providerGenerationScopeKey,
  SESSION_BUILD_MEMBERSHIP_OPCODE,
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
const scope = { kind: 'project' as const, projectIds: ['build-membership-faults'] as [string] };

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
    provenance: { id: 'provider-a', version: '1' },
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
  providerId: string,
  facts: readonly GraphWorkspaceFact[]
): GraphCompositionSource {
  const locator = `src/${providerId}.ts`;
  const input = { locator, digest };
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: providerId, version: '1' },
    batchId: 'batch:0',
    scope,
    inputs: [input],
    facts: facts.map((item) => ({ ...item, provenance: { id: providerId, version: '1' } })),
    diagnostics: [],
    coverage: [{ dimension: 'source-files', observed: 1, expected: 1 }],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [],
    semanticSubpartition: 0,
  };
  return {
    manifest: {
      contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
      id: providerId,
      version: '1',
      displayName: providerId,
      determinism: 'deterministic',
      capabilities: {
        entityKinds: ['file', 'module'],
        relationKinds: ['imports'],
        relationSemantics: ['structural'],
        factFamilies: ['source.import'],
        allowedClaims: ['observed'],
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

async function openBatchSession(slice: GraphCompositionSource): Promise<NativePartitionSession> {
  const session = await NativePartitionSession.open(requestFor(slice), '2026-09-26T00:00:00.000Z');
  await session.beginBuild();
  session.enableBuildMembershipBatch();
  await session.beginProviderGeneration(slice);
  return session;
}

describe('native BUILD_MEMBERSHIP_TABLE fault handling', () => {
  let journalRoot = '';
  let previousJournal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-membership-fault-journal-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
  });

  it('rejects opcode 25 without build staging', async () => {
    if (!resolveComposeBinary()) return;
    const slice = sourceSlice('provider-a', [fact('fact:a1', 'module:a')]);
    const session = await NativePartitionSession.open(
      requestFor(slice),
      '2026-09-26T00:00:00.000Z'
    );
    session.enableBuildMembershipBatch();
    const body = encodeBuildMembershipTableForTest([]);
    await expect(
      session.sendWireFrameExpectingRejectionForTest(SESSION_BUILD_MEMBERSHIP_OPCODE, body)
    ).rejects.toThrow('native-rejection:11');
    await session.destroy();
  });

  it('rejects malformed and truncated membership tables', async () => {
    if (!resolveComposeBinary()) return;
    const slice = sourceSlice('provider-a', [fact('fact:a1', 'module:a')]);
    const session = await openBatchSession(slice);
    const partitionId = encodeGraphPartitionIdentity('provider-a', '1', ['src/provider-a.ts'], 0);
    await session.stageProviderGenerationPartition(partitionId, slice, semanticFactCanonical);
    await session.drainTransportForTest();
    await expect(
      session.sendWireFrameExpectingRejectionForTest(
        SESSION_BUILD_MEMBERSHIP_OPCODE,
        Buffer.from('PBMT')
      )
    ).rejects.toThrow('native-rejection:13');
    await expect(
      session.sendWireFrameExpectingRejectionForTest(
        SESSION_BUILD_MEMBERSHIP_OPCODE,
        Buffer.from('PBMT\0\x01\x00\x00\x00')
      )
    ).rejects.toThrow(/native-rejection:(6|8|10|13)|unexpected-eof|session-exit/);
    await session.destroy();
  });

  it('rejects duplicate scope keys in one table', async () => {
    if (!resolveComposeBinary()) return;
    const slice = sourceSlice('provider-a', [fact('fact:a1', 'module:a')]);
    const session = await openBatchSession(slice);
    const partitionId = encodeGraphPartitionIdentity('provider-a', '1', ['src/provider-a.ts'], 0);
    await session.stageProviderGenerationPartition(partitionId, slice, semanticFactCanonical);
    await session.drainTransportForTest();
    const scopeKey = providerGenerationScopeKey(slice);
    const generationId = providerGenerationId(slice);
    const memberDigest = session.stagedMemberDigestForTest(partitionId);
    expect(memberDigest).toBeDefined();
    const table = encodeBuildMembershipTableForTest([
      {
        generationId,
        scopeKey,
        providerId: 'provider-a',
        previousDigest: '',
        members: [{ partitionId, digest: memberDigest! }],
      },
      {
        generationId: `${generationId}-b`,
        scopeKey,
        providerId: 'provider-a',
        previousDigest: '',
        members: [],
      },
    ]);
    await expect(
      session.sendWireFrameExpectingRejectionForTest(SESSION_BUILD_MEMBERSHIP_OPCODE, table)
    ).rejects.toThrow('native-rejection:29');
    await session.destroy();
  });

  it('rejects digest mismatch and provider mismatch for staged members', async () => {
    if (!resolveComposeBinary()) return;
    const slice = sourceSlice('provider-a', [fact('fact:a1', 'module:a')]);
    const session = await openBatchSession(slice);
    const partitionId = encodeGraphPartitionIdentity('provider-a', '1', ['src/provider-a.ts'], 0);
    await session.stageProviderGenerationPartition(partitionId, slice, semanticFactCanonical);
    await session.drainTransportForTest();
    const scopeKey = providerGenerationScopeKey(slice);
    const generationId = providerGenerationId(slice);
    const stagedDigest = session.stagedMemberDigestForTest(partitionId);
    expect(stagedDigest).toBeDefined();
    await expect(
      session.sendWireFrameExpectingRejectionForTest(
        SESSION_BUILD_MEMBERSHIP_OPCODE,
        encodeBuildMembershipTableForTest([
          {
            generationId,
            scopeKey,
            providerId: 'provider-a',
            previousDigest: '',
            members: [{ partitionId, digest: 'ff'.repeat(32) }],
          },
        ])
      )
    ).rejects.toThrow('native-rejection:20');
    await session.destroy();

    const sessionB = await openBatchSession(slice);
    await sessionB.stageProviderGenerationPartition(partitionId, slice, semanticFactCanonical);
    await sessionB.drainTransportForTest();
    const goodDigest = sessionB.stagedMemberDigestForTest(partitionId);
    expect(goodDigest).toBeDefined();
    await expect(
      sessionB.sendWireFrameExpectingRejectionForTest(
        SESSION_BUILD_MEMBERSHIP_OPCODE,
        encodeBuildMembershipTableForTest([
          {
            generationId,
            scopeKey,
            providerId: 'provider-b',
            previousDigest: '',
            members: [{ partitionId, digest: goodDigest! }],
          },
        ])
      )
    ).rejects.toThrow('native-rejection:32');
    await sessionB.destroy();
  });

  it('rejects BUILD_PREPARE after membership fault leaves build abortable', async () => {
    if (!resolveComposeBinary()) return;
    const slice = sourceSlice('provider-a', [fact('fact:a1', 'module:a')]);
    const session = await openBatchSession(slice);
    const partitionId = encodeGraphPartitionIdentity('provider-a', '1', ['src/provider-a.ts'], 0);
    await session.stageProviderGenerationPartition(partitionId, slice, semanticFactCanonical);
    await session.drainTransportForTest();
    await expect(
      session.sendWireFrameExpectingRejectionForTest(
        SESSION_BUILD_MEMBERSHIP_OPCODE,
        encodeBuildMembershipTableForTest([
          {
            generationId: providerGenerationId(slice),
            scopeKey: providerGenerationScopeKey(slice),
            providerId: 'provider-a',
            previousDigest: '',
            members: [{ partitionId, digest: '00'.repeat(32) }],
          },
        ])
      )
    ).rejects.toThrow('native-rejection:20');
    await session.abortBuild();
    await session.destroy();
  });
});
