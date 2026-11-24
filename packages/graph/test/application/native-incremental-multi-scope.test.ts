import { afterEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  GRAPH_STANDARD_COMPOSITION_POLICY,
  type GraphCompositionRequest,
  type GraphCompositionSource,
} from '../../src/application/composition-types.js';
import {
  NativePartitionSession,
  disposeResidentSessions,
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
const scope = { kind: 'project' as const, projectIds: ['incremental-multi-scope'] as [string] };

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

function fact(id: string, locator: string, target: string): GraphWorkspaceFact {
  return {
    factId: id,
    factType: 'source.import',
    subject: entity(`file:${locator}`),
    predicate: 'imports',
    object: entity(target, 'module'),
    scope,
    evidence: [
      {
        id: `evidence:${id}`,
        sourceKind: 'source-file',
        relativeLocator: locator,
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

function streamedSlice(
  facts: readonly GraphWorkspaceFact[],
  locator: string,
  inputDigest = digest
): GraphCompositionSource {
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: 'stream-provider', version: '1' },
    batchId: `batch:${locator}`,
    scope,
    inputs: [{ locator, digest: inputDigest }],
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

describe('native incremental multi-scope generations', () => {
  afterEach(async () => {
    await disposeResidentSessions();
  });

  it.skipIf(!resolveComposeBinary())(
    'preserves unchanged scopes when a second scope opens before prepare',
    async () => {
      const sliceA = streamedSlice([fact('fact:a', 'src/a.ts', 'module:a')], 'src/a.ts', {
        algorithm: 'sha256',
        value: 'aa'.repeat(32),
      });
      const sliceB = streamedSlice([fact('fact:b', 'src/b.ts', 'module:b')], 'src/b.ts', {
        algorithm: 'sha256',
        value: 'bb'.repeat(32),
      });
      expect(providerGenerationScopeKey(sliceA)).not.toBe(providerGenerationScopeKey(sliceB));
      const request: GraphCompositionRequest = {
        ontology,
        sources: [sliceA, sliceB],
        policy: GRAPH_STANDARD_COMPOSITION_POLICY,
      };
      const session = await NativePartitionSession.open(request, '2026-09-26T00:00:00.000Z');
      const pA = encodeGraphPartitionIdentity('stream-provider', '1', ['src/a.ts'], 0);
      const pB = encodeGraphPartitionIdentity('stream-provider', '1', ['src/b.ts'], 0);
      await session.beginBuild();
      await session.beginProviderGeneration(sliceA);
      await session.stageProviderGenerationPartition(pA, sliceA, semanticFactCanonical);
      await session.beginProviderGeneration(sliceB);
      await session.stageProviderGenerationPartition(pB, sliceB, semanticFactCanonical);
      const baseline = await session.commit(request, '2026-09-26T00:00:00.000Z');

      await session.beginBuild();
      await session.beginProviderGeneration(sliceA);
      session.registerUnchangedGenerationMember(pA, sliceA, semanticFactCanonical);
      await session.beginProviderGeneration(sliceB);
      session.registerUnchangedGenerationMember(pB, sliceB, semanticFactCanonical);
      const warmed = await session.commit(request, '2026-09-26T01:00:00.000Z');
      expect(warmed.recomputed).toBe(false);
      expect(warmed.factDigest).toBe(baseline.factDigest);
      await session.destroy();
    },
    120_000
  );
});
