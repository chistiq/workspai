import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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
  composeGraph,
  executeGraphReferenceCompositionTask,
} from '../../src/application/compose-graph.js';
import {
  disposeResidentSessions,
  residentSessionObservation,
  restartPooledResidentSession,
} from '../../src/application/native-partition-session.js';
import { encodeGraphPartitionIdentity } from '../../src/conformance/portable-identifier-codec.js';
import { resolveVerifiedComposeBinary } from '../../src/application/owned-composition.js';
import {
  GRAPH_STANDARD_COMPOSITION_POLICY,
  type GraphCompositionRequest,
  type GraphCompositionSource,
} from '../../src/application/composition-types.js';
import type {
  GraphExecutionPorts,
  GraphWorkerTaskRequest,
  GraphWorkerTaskResult,
} from '../../src/ports/index.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['app'] as [string] };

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
    observedAt: '2026-09-08T12:00:00.000Z',
    inputDigest: digest,
    unknownZones: [],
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

function source(
  facts: readonly GraphWorkspaceFact[],
  provider = 'provider'
): GraphCompositionSource {
  const input = { locator: `src/${provider}.ts`, digest };
  const batch: GraphFactBatch = {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: provider, version: '1' },
    batchId: `batch:${provider}`,
    scope,
    inputs: [input],
    facts: facts.map((item) => ({ ...item, provenance: { id: provider, version: '1' } })),
    diagnostics: [],
    coverage: [{ dimension: 'source-files', observed: 1, expected: 1 }],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [
      {
        input,
        provider: { id: provider, version: '1' },
        stage: { id: 'extract', version: '1' },
        outcome: 'processed',
        outputDigest: digest,
        diagnostics: [],
      },
    ],
  };
  return {
    manifest: {
      contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
      id: provider,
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
  };
}

function ports(now = '2026-09-22T00:00:00.000Z'): GraphExecutionPorts {
  return {
    clock: { now: () => new Date(now) },
    digest: {
      algorithm: 'sha256',
      digest: async (input) => createHash('sha256').update(input).digest('hex'),
      digestSync: (input) => createHash('sha256').update(input).digest('hex'),
      createStreamingDigest: () => {
        const hash = createHash('sha256');
        return {
          update: (chunk: Uint8Array) => {
            hash.update(chunk);
          },
          digest: async () => hash.digest('hex'),
        };
      },
    },
    cancellation: { throwIfAborted: () => undefined, aborted: false },
    scheduler: { yield: async () => undefined },
    workers: {
      async execute<TInput, TOutput>(
        request: GraphWorkerTaskRequest<TInput>
      ): Promise<GraphWorkerTaskResult<TOutput>> {
        return {
          status: 'complete',
          output: executeGraphReferenceCompositionTask(request.input as never) as TOutput,
          diagnostics: [],
          metrics: { durationMs: 0, inputBytes: 0, outputBytes: 0 },
        };
      },
    },
  };
}

function verifiedComposeBinaryReady(): boolean {
  const binary = resolveVerifiedComposeBinary();
  return Boolean(binary && !('problem' in binary));
}

describe.skipIf(!verifiedComposeBinaryReady())('native non-stream resident path', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;

  beforeAll(() => {
    const binary = fileURLToPath(
      new URL('../../../../target/release/graph-compose-graph', import.meta.url)
    );
    if (existsSync(binary)) return;
    const env = { ...process.env };
    delete env.CARGO_TARGET_DIR;
    execFileSync(
      'cargo',
      [
        'build',
        '--offline',
        '--release',
        '-p',
        'workspai-graph-engine',
        '--bin',
        'graph-compose-graph',
      ],
      {
        cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
        env,
        stdio: 'inherit',
      }
    );
  }, 180_000);

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-nonstream-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-nonstream-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (journalRoot) rmSync(journalRoot, { recursive: true, force: true });
    if (snapshotRoot) rmSync(snapshotRoot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
  });

  it('composes through the resident session without TypeScript fallback', async () => {
    const firstClock = '2026-09-22T00:00:00.000Z';
    const build = (clock: string): GraphCompositionRequest => {
      const base = source(
        [fact('fact:file-a', 'module:left'), fact('fact:file-b', 'module:right')],
        'file-clock'
      );
      const inputA = { locator: 'src/a.ts', digest };
      const inputB = {
        locator: 'src/b.ts',
        digest: { algorithm: 'sha256' as const, value: 'cd'.repeat(32) },
      };
      const [left, right] = base.batch.facts;
      if (!left || !right) throw new Error('fixture facts missing');
      const leftEvidence = left.evidence[0];
      const rightEvidence = right.evidence[0];
      const processing = base.batch.processing[0];
      if (!leftEvidence || !rightEvidence || !processing)
        throw new Error('fixture evidence missing');
      return {
        ontology,
        policy: GRAPH_STANDARD_COMPOSITION_POLICY,
        sources: [
          {
            ...base,
            batch: {
              ...base.batch,
              inputs: [inputA, inputB],
              facts: [
                {
                  ...left,
                  observedAt: clock,
                  partitionOwner: {
                    locator: 'src/a.ts',
                    observationOrigin: 'build-clock' as const,
                  },
                  inputDigest: inputA.digest,
                  evidence: [
                    { ...leftEvidence, relativeLocator: 'src/a.ts', digest: inputA.digest },
                  ],
                },
                {
                  ...right,
                  observedAt: clock,
                  partitionOwner: {
                    locator: 'src/b.ts',
                    observationOrigin: 'build-clock' as const,
                  },
                  inputDigest: inputB.digest,
                  evidence: [
                    {
                      ...rightEvidence,
                      id: 'evidence:fact:file-b',
                      relativeLocator: 'src/b.ts',
                      digest: inputB.digest,
                    },
                  ],
                },
              ],
              processing: [
                { ...processing, input: inputA },
                { ...processing, input: inputB, outputDigest: inputB.digest },
              ],
            },
          },
        ],
      };
    };

    const previous = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    try {
      const request = build(firstClock);
      const result = await composeGraph(request, ports(firstClock));
      expect(result.accepted).toBe(true);
      if (!result.accepted) return;
      expect(result.timings?.ownedTypescriptFacts).toBe(0);
      expect(result.timings?.ownedFallbackReason ?? '').toBe('');
      expect(result.timings?.ownedRustFacts ?? 0).toBeGreaterThan(0);

      const observation = residentSessionObservation(request);
      expect(observation?.encodedPartitionIds).toEqual([
        encodeGraphPartitionIdentity('file-clock', '1', ['src/a.ts']),
        encodeGraphPartitionIdentity('file-clock', '1', ['src/b.ts']),
        encodeGraphPartitionIdentity('file-clock', '1', ['synthetic:receipt']),
      ]);
    } finally {
      if (previous === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previous;
    }
  });

  it('restarts the native child from the journal and stays warm on rebuild', async () => {
    const firstClock = '2026-09-22T00:00:00.000Z';
    const build = (clock: string): GraphCompositionRequest => {
      const base = source(
        [fact('fact:file-a', 'module:left'), fact('fact:file-b', 'module:right')],
        'file-clock'
      );
      const inputA = { locator: 'src/a.ts', digest };
      const inputB = {
        locator: 'src/b.ts',
        digest: { algorithm: 'sha256' as const, value: 'cd'.repeat(32) },
      };
      const [left, right] = base.batch.facts;
      if (!left || !right) throw new Error('fixture facts missing');
      const leftEvidence = left.evidence[0];
      const rightEvidence = right.evidence[0];
      const processing = base.batch.processing[0];
      if (!leftEvidence || !rightEvidence || !processing)
        throw new Error('fixture evidence missing');
      return {
        ontology,
        policy: GRAPH_STANDARD_COMPOSITION_POLICY,
        sources: [
          {
            ...base,
            batch: {
              ...base.batch,
              inputs: [inputA, inputB],
              facts: [
                {
                  ...left,
                  observedAt: clock,
                  partitionOwner: {
                    locator: 'src/a.ts',
                    observationOrigin: 'build-clock' as const,
                  },
                  inputDigest: inputA.digest,
                  evidence: [
                    { ...leftEvidence, relativeLocator: 'src/a.ts', digest: inputA.digest },
                  ],
                },
                {
                  ...right,
                  observedAt: clock,
                  partitionOwner: {
                    locator: 'src/b.ts',
                    observationOrigin: 'build-clock' as const,
                  },
                  inputDigest: inputB.digest,
                  evidence: [
                    {
                      ...rightEvidence,
                      id: 'evidence:fact:file-b',
                      relativeLocator: 'src/b.ts',
                      digest: inputB.digest,
                    },
                  ],
                },
              ],
              processing: [
                { ...processing, input: inputA },
                { ...processing, input: inputB, outputDigest: inputB.digest },
              ],
            },
          },
        ],
      };
    };

    const previous = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    try {
      const firstRequest = build(firstClock);
      const first = await composeGraph(firstRequest, ports(firstClock));
      expect(first.accepted).toBe(true);
      if (!first.accepted) return;
      const opened = residentSessionObservation(firstRequest);
      expect(opened?.encodedPartitions).toBeGreaterThan(0);

      await restartPooledResidentSession();

      const secondRequest = build(firstClock);
      const second = await composeGraph(secondRequest, ports(firstClock));
      expect(second.accepted).toBe(true);
      if (!second.accepted) return;
      const warmed = residentSessionObservation(secondRequest);
      expect(warmed?.encodedPartitions).toBe(0);
      expect(warmed?.boundaryBytes).toBe(0);
      expect(warmed?.recomputed).toBe(false);
      expect(second.timings?.ownedTypescriptFacts).toBe(0);
      expect(second.timings?.ownedFallbackReason ?? '').toBe('');
      if (second.accepted && first.accepted) {
        expect(second.value.receipt.factSetDigest.value).toBe(
          first.value.receipt.factSetDigest.value
        );
      }
    } finally {
      if (previous === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previous;
    }
  }, 120_000);
});
