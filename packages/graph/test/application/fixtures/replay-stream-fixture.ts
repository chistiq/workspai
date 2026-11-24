import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_ONTOLOGY_PROFILE_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphOntologyProfile,
  type GraphWorkspaceFact,
} from '../../../src/contracts/index.js';
import { encodeGraphPartitionIdentity } from '../../../src/conformance/portable-identifier-codec.js';
import { resolveVerifiedComposeBinary } from '../../../src/application/owned-composition.js';
import {
  GRAPH_STANDARD_COMPOSITION_POLICY,
  type GraphCompositionRequest,
  type GraphCompositionSource,
} from '../../../src/application/composition-types.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['app'] as [string] };

export function verifiedComposeBinaryReady(): boolean {
  const binary = resolveVerifiedComposeBinary();
  return Boolean(binary && !('problem' in binary));
}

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
    observedAt: '2026-09-22T00:00:00.000Z',
    inputDigest: digest,
    unknownZones: [],
    partitionOwner: { locator, observationOrigin: 'build-clock' as const },
  };
}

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

function streamSource(facts: readonly GraphWorkspaceFact[]): GraphCompositionSource {
  const locators = [
    ...new Set(facts.map((item) => item.partitionOwner?.locator ?? 'src/stream.ts')),
  ];
  const inputs = locators.map((locator) => ({ locator, digest }));
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: 'stream-provider', version: '1' },
    batchId: 'batch:stream',
    scope,
    inputs,
    facts,
    diagnostics: [],
    coverage: [{ dimension: 'source-files', observed: facts.length, expected: facts.length }],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: locators.map((locator) => ({
      input: { locator, digest },
      provider: { id: 'stream-provider', version: '1' },
      stage: { id: 'extract', version: '1' },
      outcome: 'processed' as const,
      outputDigest: digest,
      diagnostics: [],
    })),
  };
  return {
    manifest: {
      contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
      id: 'stream-provider',
      version: '1',
      displayName: 'stream-provider',
      determinism: 'deterministic',
      capabilities: {
        entityKinds: ['file', 'module'],
        relationKinds: ['imports'],
        relationSemantics: ['structural'],
        factFamilies: ['source.import'],
        allowedClaims: ['observed', 'declared', 'verified', 'inferred'],
      },
      permissions: { filesystem: 'none', network: 'deny', process: 'deny', credentials: 'deny' },
      limits: { maxDurationMs: 1_000, maxFacts: 10_000 },
      contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
      supportedInputs: ['source'],
      incremental: 'input',
      identitySchemes: [GRAPH_IDENTITY_SCHEME],
    },
    batch,
    streaming: 'bounded',
  };
}

export function requestForFacts(count: number): GraphCompositionRequest {
  const facts = Array.from({ length: count }, (_, index) =>
    fact(`fact:${index}`, `src/part-${index}.ts`, `module:${index}`)
  );
  return {
    ontology,
    policy: GRAPH_STANDARD_COMPOSITION_POLICY,
    sources: [streamSource(facts)],
  };
}

export function partitionIdFor(source: GraphCompositionSource): string {
  return encodeGraphPartitionIdentity(
    source.manifest.id,
    source.manifest.version,
    source.batch.inputs.map((input) => input.locator),
    source.semanticSubpartition ?? source.batch.semanticSubpartition ?? 0
  );
}
