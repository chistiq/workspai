import {
  encodeSourceFileNativeCompact,
  packSourceFileNativeRequest,
} from '../support/source-file-sf1-transport.js';
import { createHash } from 'node:crypto';
import { sealProductOwnedGraphFact } from '../../src/domain/admitted-graph-facts.js';

import { describe, expect, it } from 'vitest';

import {
  createNodeGraphProductHostPorts,
  loadNodeBundledGraphNativePort,
} from '../../src/adapters/node/index.js';
import {
  computeGraphCompositionSemanticReceipt,
  snapshotAdmittedGraphCompositionSource,
} from '../../src/application/compose-graph.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { admitGraphProviderOutput } from '../../src/conformance/index.js';
import { validateGraphFactBatch } from '../../src/conformance/foundation.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  defineGraphProviderManifest,
  type GraphFactBatch,
  type GraphWorkspaceFact,
} from '../../src/contracts/index.js';
import { requestForFacts } from '../application/fixtures/replay-stream-fixture.js';

const digest = Object.freeze({ algorithm: 'sha256' as const, value: 'a'.repeat(64) });
const scope = Object.freeze({
  kind: 'project' as const,
  projectIds: ['fixture-project'] as [string],
});

function sourceFileManifest(
  overrides: Partial<{
    entityKinds: string[];
    relationKinds: string[];
    maxFacts: number;
  }> = {}
) {
  return defineGraphProviderManifest({
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: 'workspai.graph.provider.repository-files',
    version: '0.1.0-candidate',
    displayName: 'Repository files',
    determinism: 'deterministic',
    capabilities: {
      entityKinds: overrides.entityKinds ?? ['repository', 'file'],
      relationKinds: overrides.relationKinds ?? ['contains'],
      relationSemantics: ['structural'],
      factFamilies: ['source.file'],
      allowedClaims: ['observed'],
    },
    permissions: {
      filesystem: 'read',
      network: 'deny',
      process: 'deny',
      credentials: 'deny',
    },
    limits: { maxDurationMs: 1_000, maxFacts: overrides.maxFacts ?? 10 },
    contractVersions: ['0.1.0-candidate'],
    supportedInputs: ['repository-files'],
    incremental: 'input',
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  });
}

function sourceFileFact(factId: string, objectId: string): GraphWorkspaceFact {
  return {
    factId,
    factType: 'source.file',
    subject: {
      id: 'entity:fixture:repo',
      identityScheme: GRAPH_IDENTITY_SCHEME,
      kind: 'repository',
      scope,
    },
    predicate: 'contains',
    object: {
      id: objectId,
      identityScheme: GRAPH_IDENTITY_SCHEME,
      kind: 'file',
      scope,
    },
    scope,
    evidence: [
      {
        id: 'evidence:fixture:1',
        sourceKind: 'source-file',
        relativeLocator: 'a.ts',
        digest,
      },
    ],
    provenance: {
      id: 'workspai.graph.provider.repository-files',
      version: '0.1.0-candidate',
    },
    derivation: 'observed',
    authority: 'observed',
    confidence: 1,
    freshness: { status: 'current' },
    truthLifecycle: { invalidatedBy: ['input-change', 'deletion'] },
    observedAt: '2026-09-08T12:00:00Z',
    inputDigest: digest,
    unknownZones: [],
  };
}

function compactBatch(
  bytes: Uint8Array,
  factIds: readonly string[],
  factCount = factIds.length
): GraphFactBatch {
  return {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: {
      id: 'workspai.graph.provider.repository-files',
      version: '0.1.0-candidate',
    },
    batchId: 'batch:fixture:compact',
    scope,
    inputs: [{ locator: 'a.ts', digest }],
    facts: [],
    nativeCompactBatch: { bytes, factCount, factIds },
    diagnostics: [],
    coverage: [{ dimension: 'source-files', observed: factCount, expected: factCount }],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [
      {
        input: { locator: 'a.ts', digest },
        provider: {
          id: 'workspai.graph.provider.repository-files',
          version: '0.1.0-candidate',
        },
        stage: { id: 'fixture', version: '0.1.0-candidate' },
        outcome: 'processed',
        outputDigest: digest,
        diagnostics: [],
      },
    ],
  };
}

describe('compact semantic admission (Rust)', () => {
  it('reports exclusive transport stages without bypassing semantic rejection', async () => {
    const native = (await loadNodeBundledGraphNativePort())!;
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact])!;
    const phases: string[] = [];
    const options = {
      admitCompactBatch: (request: Uint8Array) => native.admitCompactBatch!(request),
      noteCompactAdmitPhase: (phase: 'pack' | 'execute' | 'decode' | 'detach') =>
        phases.push(phase),
    };
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded.bytes, [fact.factId]),
      options
    );
    expect(admitted.accepted).toBe(true);
    expect(phases).toEqual(['pack', 'execute', 'decode', 'detach']);
    phases.length = 0;
    const rejected = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded.bytes.subarray(0, 12), [fact.factId]),
      options
    );
    expect(rejected.accepted).toBe(false);
    expect(phases).toEqual(['pack', 'execute']);
  });

  it('rejects truncated 12-byte WGF that header checks alone would accept', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.admitCompactBatch).toBeTypeOf('function');
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const truncated = encoded!.bytes.subarray(0, 12);
    expect(truncated.byteLength).toBe(12);
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(truncated, ['fact:source-file:a']),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(admitted.accepted).toBe(false);
    if (!admitted.accepted) {
      expect(admitted.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining(['GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID'])
      );
    }
  });

  it('rejects declared factIds that differ from encoded ids', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded!.bytes, ['fact:fake']),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(admitted.accepted).toBe(false);
    if (!admitted.accepted) {
      expect(admitted.issues.map((issue) => issue.code)).toContain(
        'GRAPH_FACT_BATCH_NATIVE_COMPACT_ID_MISMATCH'
      );
    }
  });

  it('rejects encoded contains/file facts under a disallowed manifest', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const admitted = admitGraphProviderOutput(
      sourceFileManifest({ entityKinds: ['repository'], relationKinds: ['imports'] }),
      compactBatch(encoded!.bytes, ['fact:source-file:a']),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(admitted.accepted).toBe(false);
    if (!admitted.accepted) {
      expect(admitted.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining([expect.stringMatching(/GRAPH_(RELATION|ENTITY)_/)])
      );
    }
  });

  it('re-admits a previously admitted frozen compact batch without mutating the caller', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const caller = compactBatch(encoded!.bytes.slice(), [fact.factId]);
    const options = { admitCompactBatch: (req: Uint8Array) => native!.admitCompactBatch!(req) };
    const first = admitGraphProviderOutput(sourceFileManifest(), caller, options);
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    expect(Object.isFrozen(first.batch)).toBe(true);
    expect(Object.isFrozen(caller)).toBe(false);
    expect(caller.nativeCompactBatch?.admissionReceipt).toBeUndefined();
    const second = admitGraphProviderOutput(first.manifest, first.batch, options);
    expect(second.accepted).toBe(true);
    if (!second.accepted) return;
    expect(second.batch).not.toBe(first.batch);
    expect(second.batch.nativeCompactBatch?.admissionReceipt?.contentDigestHex).toMatch(
      /^[a-f0-9]{64}$/
    );
    // Caller buffer mutation must not affect either owned envelope.
    caller.nativeCompactBatch!.bytes[0] = 0;
    expect(first.batch.nativeCompactBatch!.bytes[0]).toBe(0x57);
    expect(second.batch.nativeCompactBatch!.bytes[0]).toBe(0x57);
  });

  it('admits valid native SF1→WGF2 and binds a detached receipt', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.encodeSourceFileCompact).toBeTypeOf('function');
    const encoded = encodeSourceFileNativeCompact(native!, {
      subject: {
        id: 'repository:demo',
        kind: 'repository',
        identityScheme: GRAPH_IDENTITY_SCHEME,
        scope,
      },
      scope,
      providerId: 'workspai.graph.provider.repository-files',
      providerVersion: '0.1.0-candidate',
      rows: [
        {
          factId: `fact:repository-file:00000000:${digest.value}`,
          evidenceId: 'evidence:repository-file:00000000',
          input: {
            locator: 'a.ts',
            mediaType: 'text/plain',
            byteLength: 1,
            digest,
          },
          object: {
            id: 'file:a.ts',
            kind: 'file',
            identityScheme: GRAPH_IDENTITY_SCHEME,
            scope,
          },
        },
      ],
    });
    const original = encoded.bytes;
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(original, [...encoded.factIds]),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(admitted.accepted).toBe(true);
    if (!admitted.accepted) return;
    const compact = admitted.batch.nativeCompactBatch!;
    expect(compact.admissionReceipt?.contentDigestHex).toMatch(/^[a-f0-9]{64}$/);
    expect(compact.admissionReceipt?.factCount).toBe(1);
    // Detached: mutating the caller buffer must not change admitted bytes.
    original[0] = 0;
    expect(compact.bytes[0]).toBe(0x57); // 'W'
  });

  it('detaches compact snapshot metadata and frozen payload aliases from callers', () => {
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact])!;
    const mutableScope = {
      kind: 'project' as const,
      projectIds: ['fixture-project'] as [string, ...string[]],
    };
    const callerBatch = {
      ...compactBatch(encoded.bytes, [fact.factId]),
      scope: mutableScope,
      diagnostics: [
        { code: 'fixture.note', severity: 'info' as const, path: 'a.ts', message: 'before' },
      ],
      nativeCompactBatch: Object.freeze({
        bytes: encoded.bytes,
        factCount: 1,
        factIds: [fact.factId],
      }),
    };
    const manifest = sourceFileManifest();
    const snapshot = snapshotAdmittedGraphCompositionSource({ manifest, batch: callerBatch });
    expect(Object.isFrozen(mutableScope.projectIds)).toBe(false);
    expect(Object.isFrozen(callerBatch.diagnostics[0])).toBe(false);
    mutableScope.projectIds.push('later');
    callerBatch.diagnostics[0]!.message = 'after';
    encoded.bytes.fill(0);
    expect(snapshot.batch.scope).toEqual({ kind: 'project', projectIds: ['fixture-project'] });
    expect(snapshot.batch.diagnostics[0]!.message).toBe('before');
    expect(snapshot.batch.nativeCompactBatch!.bytes[0]).toBe(0x57);
  });

  it('reuses only product-sealed manifest tables across fresh admission shells', () => {
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact])!;
    const original = structuredClone(sourceFileManifest());
    const borrowed = {
      ...original,
      permissions: {
        ...original.permissions,
        network: original.permissions.network as 'deny' | 'allow',
      },
    };
    const sealedCapabilities = sealProductOwnedGraphFact(structuredClone(borrowed.capabilities));
    const manifest = Object.freeze({ ...borrowed, capabilities: sealedCapabilities });
    const snapshot = snapshotAdmittedGraphCompositionSource({
      manifest,
      batch: compactBatch(encoded.bytes, [fact.factId]),
    });
    expect(snapshot.manifest.capabilities).toBe(sealedCapabilities);
    expect(snapshot.manifest.permissions).not.toBe(borrowed.permissions);
    expect(Object.isFrozen(borrowed.permissions)).toBe(false);
    borrowed.permissions.network = 'allow';
    expect(snapshot.manifest.permissions.network).toBe('deny');
  });

  it.each(['cold', 'mixed'] as const)(
    'owns materialized %s metadata without recloning sealed manifest tables',
    (mode) => {
      const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
      const original = structuredClone(sourceFileManifest());
      const permissions = { ...original.permissions, network: 'deny' as 'deny' | 'allow' };
      const capabilities = sealProductOwnedGraphFact(structuredClone(original.capabilities));
      const facts = [fact];
      if (mode === 'mixed') {
        facts.push(
          sealProductOwnedGraphFact(sourceFileFact('fact:source-file:b', 'entity:fixture:file-b'))
        );
      }
      const snapshot = snapshotAdmittedGraphCompositionSource({
        manifest: { ...original, capabilities, permissions },
        batch: { ...compactBatch(new Uint8Array(), []), nativeCompactBatch: undefined, facts },
      });
      expect(snapshot.manifest.capabilities).toBe(capabilities);
      expect(snapshot.manifest.permissions).not.toBe(permissions);
      expect(snapshot.batch.facts[0]).not.toBe(fact);
      if (mode === 'mixed') expect(snapshot.batch.facts[1]).toBe(facts[1]);
      expect(Object.isFrozen(permissions)).toBe(false);
      expect(Object.isFrozen(fact)).toBe(false);
      permissions.network = 'allow';
      expect(snapshot.manifest.permissions.network).toBe('deny');
    }
  );

  it('fails closed when compact admit port is missing', () => {
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded!.bytes, ['fact:source-file:a'])
    );
    expect(admitted.accepted).toBe(false);
    if (!admitted.accepted) {
      expect(admitted.issues.map((issue) => issue.code)).toContain(
        'GRAPH_FACT_BATCH_NATIVE_COMPACT_ADMIT_UNAVAILABLE'
      );
    }
  });

  it('rejects forged receipt on truncated bytes without admit port', () => {
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const truncated = encoded!.bytes.subarray(0, 12);
    const forgedDigest = createHash('sha256').update(truncated).digest('hex');
    const batch = compactBatch(truncated, ['fact:source-file:a']);
    const withForged = {
      ...batch,
      nativeCompactBatch: {
        ...batch.nativeCompactBatch!,
        admissionReceipt: {
          contentDigestHex: forgedDigest,
          factCount: 1,
          factIds: ['fact:source-file:a'],
        },
      },
    };
    const admitted = admitGraphProviderOutput(sourceFileManifest(), withForged);
    expect(admitted.accepted).toBe(false);
    if (!admitted.accepted) {
      expect(admitted.issues.map((issue) => issue.code)).toContain(
        'GRAPH_FACT_BATCH_NATIVE_COMPACT_ADMIT_UNAVAILABLE'
      );
    }
  });

  it('re-admits under a new manifest instead of trusting a prior receipt', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const first = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded!.bytes, ['fact:source-file:a']),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    const rebound = admitGraphProviderOutput(
      sourceFileManifest({ entityKinds: ['repository'], relationKinds: ['imports'] }),
      {
        ...first.batch,
        nativeCompactBatch: first.batch.nativeCompactBatch,
      },
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(rebound.accepted).toBe(false);
  });

  it('rejects out-of-range confidence on the compact path like TS', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = {
      ...sourceFileFact('fact:source-file:a', 'entity:fixture:file-a'),
      confidence: 2,
    };
    const ts = validateGraphFactBatch(
      {
        ...compactBatch(new Uint8Array([1]), ['fact:source-file:a']),
        facts: [fact],
        nativeCompactBatch: undefined,
      },
      sourceFileManifest()
    );
    expect(ts.accepted).toBe(false);
    const encoded = encodeCompactFactBatch([fact]);
    // Encoder may refuse unsupported confidence; if it encodes, admit must reject.
    if (!encoded) return;
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded.bytes, ['fact:source-file:a']),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(admitted.accepted).toBe(false);
  });

  it('revokes trusted snapshot bypass after nativeCompactBatch bytes mutate', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded!.bytes, ['fact:source-file:a']),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(admitted.accepted).toBe(true);
    if (!admitted.accepted) return;
    const snap = snapshotAdmittedGraphCompositionSource({
      manifest: admitted.manifest,
      batch: admitted.batch,
    });
    let admitCalls = 0;
    const ports = {
      ...createNodeGraphProductHostPorts(),
      native: {
        ...native!,
        admitCompactBatch: (req: Uint8Array) => {
          admitCalls += 1;
          return native!.admitCompactBatch!(req);
        },
      },
    };
    // Keep a plausible WGF header so re-admission reaches the Rust port; only
    // the sealed content digest must change.
    const mutable = snap.batch.nativeCompactBatch!.bytes;
    expect(mutable.byteLength).toBeGreaterThan(16);
    mutable[16] ^= 0xff;
    const receipt = await computeGraphCompositionSemanticReceipt(
      { ...requestForFacts(1), sources: [snap] },
      ports
    );
    expect(receipt.accepted).toBe(false);
    expect(admitCalls).toBeGreaterThan(0);
    const direct = admitGraphProviderOutput(snap.manifest, snap.batch, {
      admitCompactBatch: (req) => native!.admitCompactBatch!(req),
    });
    expect(direct.accepted).toBe(false);
  });

  it('admits top-level source.nativeCompactBatch only after collapsing into batch', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = sourceFileFact('fact:source-file:a', 'entity:fixture:file-a');
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const good = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded!.bytes, ['fact:source-file:a']),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(good.accepted).toBe(true);
    if (!good.accepted) return;
    const { nativeCompactBatch, ...batchWithout } = good.batch;
    expect(nativeCompactBatch).toBeDefined();
    const disallowed = sourceFileManifest({
      entityKinds: ['repository'],
      relationKinds: ['imports'],
    });
    let admitCalls = 0;
    const ports = {
      ...createNodeGraphProductHostPorts(),
      native: {
        ...native!,
        admitCompactBatch: (req: Uint8Array) => {
          admitCalls += 1;
          return native!.admitCompactBatch!(req);
        },
      },
    };
    const receipt = await computeGraphCompositionSemanticReceipt(
      {
        ...requestForFacts(1),
        sources: [
          {
            manifest: disallowed,
            batch: batchWithout,
            nativeCompactBatch,
          },
        ],
      },
      ports
    );
    expect(receipt.accepted).toBe(false);
    expect(admitCalls).toBeGreaterThan(0);
    const direct = admitGraphProviderOutput(
      disallowed,
      { ...batchWithout, nativeCompactBatch },
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(direct.accepted).toBe(false);
  });

  it('accepts contractual inputDigest.canonicalization on TS and compact paths', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fact = {
      ...sourceFileFact('fact:source-file:a', 'entity:fixture:file-a'),
      inputDigest: {
        algorithm: 'sha256' as const,
        value: digest.value,
        canonicalization: 'workspai.graph.semantic-fact.v1',
      },
    };
    const ts = validateGraphFactBatch(
      {
        ...compactBatch(new Uint8Array([1]), ['fact:source-file:a']),
        facts: [fact],
        nativeCompactBatch: undefined,
      },
      sourceFileManifest()
    );
    expect(ts.accepted).toBe(true);
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const admitted = admitGraphProviderOutput(
      sourceFileManifest(),
      compactBatch(encoded!.bytes, [fact.factId]),
      { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
    );
    expect(admitted.accepted).toBe(true);
  });

  it('rejects nested identityScheme/inputDigest JSON and arbitrary lifecycle', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const cases: Array<{ name: string; mutate: (fact: GraphWorkspaceFact) => void }> = [
      {
        name: 'nested-scheme',
        mutate: (fact) => {
          (fact.subject as { identityScheme: unknown }).identityScheme = {
            nested: GRAPH_IDENTITY_SCHEME,
          };
        },
      },
      {
        name: 'nested-digest',
        mutate: (fact) => {
          (fact as { inputDigest: unknown }).inputDigest = {
            nested: { algorithm: 'sha256', value: 'ab'.repeat(32) },
          };
        },
      },
      {
        name: 'arbitrary-lifecycle',
        mutate: (fact) => {
          (fact.truthLifecycle as { invalidatedBy: string[] }).invalidatedBy = ['arbitrary'];
        },
      },
    ];
    for (const sample of cases) {
      const fact = structuredClone(sourceFileFact('fact:source-file:a', 'entity:fixture:file-a'));
      sample.mutate(fact);
      const ts = validateGraphFactBatch(
        {
          ...compactBatch(new Uint8Array([1]), ['fact:source-file:a']),
          facts: [fact],
          nativeCompactBatch: undefined,
        },
        sourceFileManifest()
      );
      expect(ts.accepted, sample.name).toBe(false);
      const encoded = encodeCompactFactBatch([fact]);
      if (!encoded) continue;
      const admitted = admitGraphProviderOutput(
        sourceFileManifest(),
        compactBatch(encoded.bytes, [fact.factId]),
        { admitCompactBatch: (req) => native!.admitCompactBatch!(req) }
      );
      expect(admitted.accepted, sample.name).toBe(false);
    }
  });

  it('still packs SF1 under the host request byte budget', () => {
    expect(() =>
      packSourceFileNativeRequest({
        subject: {
          id: 'repository:demo',
          kind: 'repository',
          identityScheme: GRAPH_IDENTITY_SCHEME,
          scope,
        },
        scope,
        providerId: 'workspai.graph.provider.repository-files',
        providerVersion: '0.1.0-candidate',
        rows: [
          {
            factId: 'fact:x',
            evidenceId: 'evidence:x',
            input: {
              locator: 'a.ts',
              mediaType: 'text/plain',
              byteLength: 1,
              digest,
            },
            object: {
              id: 'file:a.ts',
              kind: 'file',
              identityScheme: GRAPH_IDENTITY_SCHEME,
              scope,
            },
          },
        ],
      })
    ).not.toThrow();
  });
});
