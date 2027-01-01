import { describe, expect, it } from 'vitest';

import {
  isGraphFactAdmitted,
  ownProductNestedValue,
  sealProductOwnedGraphFact,
} from '../../src/domain/admitted-graph-facts.js';
import { createObservedEdgeFact } from '../../src/providers/observed-edge-fact.js';
import {
  adoptFrozenGraphCompositionSource,
  snapshotAdmittedGraphCompositionSource,
} from '../../src/application/compose-graph.js';
import type { GraphCompositionSource } from '../../src/application/composition-types.js';
import { promoteNativePartitionEnvelope } from '../../src/application/native-partition-session.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  type GraphEntityReference,
  type GraphFactBatch,
  type GraphProviderInput,
  type GraphProviderManifest,
  type GraphScope,
  type GraphUnknownZone,
} from '../../src/contracts/index.js';

const digestValue = 'a'.repeat(64);

type ProjectScope = Extract<GraphScope, { readonly kind: 'project' }>;

function mutableScope(): ProjectScope {
  return { kind: 'project', projectIds: ['fixture-project'] };
}

function mutableDigest() {
  return { algorithm: 'sha256' as const, value: digestValue };
}

function mutableInput(locator = 'a.ts'): GraphProviderInput {
  return {
    locator,
    mediaType: 'text/typescript',
    byteLength: 1,
    digest: mutableDigest(),
  };
}

function mutableReference(id: string, scope: GraphScope): GraphEntityReference {
  return {
    id,
    identityScheme: GRAPH_IDENTITY_SCHEME,
    kind: 'file',
    scope,
  };
}

function sampleFact(
  factId: string,
  overrides?: {
    readonly scope?: GraphScope;
    readonly subject?: GraphEntityReference;
    readonly object?: GraphEntityReference;
    readonly source?: GraphProviderInput;
    readonly extensions?: Record<string, unknown>;
    readonly unknownZones?: GraphUnknownZone[];
  }
) {
  const scope = overrides?.scope ?? mutableScope();
  const source = overrides?.source ?? mutableInput();
  return createObservedEdgeFact({
    factId,
    factType: 'source.declaration',
    subject: overrides?.subject ?? mutableReference('entity:file:a.ts', scope),
    predicate: 'defines',
    object: overrides?.object ?? mutableReference('entity:symbol:a', scope),
    request: {
      scope,
      inputs: [source],
      observedAt: '2026-10-02T00:00:00.000Z',
      resolveIdentity: async () => ({ accepted: false, issues: [] }),
      resolveIdentitySync: () => ({ accepted: false, issues: [] }),
      readInput: async () => new Uint8Array(),
    },
    source,
    provider: { id: 'workspai.graph.provider.source-declarations', version: '0.0.0-test' },
    evidenceId: 'evidence:test',
    sourceKind: 'source-file',
    derivation: 'extracted',
    authority: 'observed',
    confidence: 0.7,
    extensions: overrides?.extensions ?? { symbolName: 'a' },
    unknownZones: overrides?.unknownZones,
  });
}

describe('product-owned fact seal', () => {
  it('ownProductNestedValue reuses only admitted frozen values', () => {
    const borrowed = { nested: { tags: ['a'] } };
    const detached = ownProductNestedValue(borrowed);
    expect(detached).not.toBe(borrowed);
    detached.nested.tags.push('b');
    expect(borrowed.nested.tags).toEqual(['a']);

    const sealed = sealProductOwnedGraphFact(structuredClone(borrowed));
    expect(ownProductNestedValue(sealed)).toBe(sealed);
  });

  it('createObservedEdgeFact does not freeze borrowed caller aliases', () => {
    const scope = mutableScope();
    const source = mutableInput();
    const subject = mutableReference('entity:file:a.ts', scope);
    const object = mutableReference('entity:symbol:a', scope);
    const extensions = { nested: { tags: ['first'] } };
    const unknownZone: GraphUnknownZone = {
      code: 'graph.test',
      scope: 'a.ts',
      reason: 'test',
    };

    const fact = sampleFact('fact:test:mutable-caller', {
      scope,
      source,
      subject,
      object,
      extensions,
      unknownZones: [unknownZone],
    });

    expect(isGraphFactAdmitted(fact)).toBe(true);
    expect(Object.isFrozen(fact)).toBe(true);
    expect(fact.extensions).not.toBe(extensions);
    expect(fact.inputDigest).not.toBe(source.digest);
    expect(fact.subject).not.toBe(subject);
    expect(fact.object).not.toBe(object);
    expect(fact.scope).not.toBe(scope);
    expect(fact.unknownZones[0]).not.toBe(unknownZone);

    expect(Object.isFrozen(scope)).toBe(false);
    expect(Object.isFrozen(scope.projectIds)).toBe(false);
    expect(Object.isFrozen(source.digest)).toBe(false);
    expect(Object.isFrozen(subject)).toBe(false);
    expect(Object.isFrozen(object)).toBe(false);
    expect(Object.isFrozen(extensions)).toBe(false);
    expect(Object.isFrozen(extensions.nested)).toBe(false);
    expect(Object.isFrozen(extensions.nested.tags)).toBe(false);
    expect(Object.isFrozen(unknownZone)).toBe(false);

    expect(() => {
      scope.projectIds.push('extra');
      extensions.nested.tags.push('next');
      (source.digest as { value: string }).value = 'b'.repeat(64);
      (subject as { kind: string }).kind = 'module';
      (unknownZone as { reason: string }).reason = 'mutated';
    }).not.toThrow();
    expect(fact.scope.kind).toBe('project');
    if (fact.scope.kind === 'project') {
      expect(fact.scope.projectIds).toEqual(['fixture-project']);
    }
    expect((fact.extensions as { nested: { tags: string[] } }).nested.tags).toEqual(['first']);
    expect(fact.inputDigest.value).toBe(digestValue);
    expect(fact.subject.kind).toBe('file');
    expect(fact.unknownZones[0]?.reason).toBe('test');
  });

  it('reuses product-admitted nested values without re-cloning', () => {
    const scope = sealProductOwnedGraphFact(
      structuredClone({ kind: 'project' as const, projectIds: ['fixture-project'] as [string] })
    );
    const subject = sealProductOwnedGraphFact(
      structuredClone(mutableReference('entity:file:a.ts', scope))
    );
    const object = sealProductOwnedGraphFact(
      structuredClone(mutableReference('entity:symbol:a', scope))
    );
    // Unique digest value avoids cross-test sharedEvidence cache collisions.
    const digest = sealProductOwnedGraphFact({
      algorithm: 'sha256' as const,
      value: 'c'.repeat(64),
    });
    const source: GraphProviderInput = {
      locator: 'reuse-admitted.ts',
      mediaType: 'text/typescript',
      byteLength: 1,
      digest,
    };
    const fact = createObservedEdgeFact({
      factId: 'fact:test:reuse-admitted',
      factType: 'source.declaration',
      subject,
      predicate: 'defines',
      object,
      request: {
        scope,
        inputs: [source],
        observedAt: '2026-10-02T00:00:00.000Z',
        resolveIdentity: async () => ({ accepted: false, issues: [] }),
        readInput: async () => new Uint8Array(),
      },
      source,
      provider: { id: 'workspai.graph.provider.source-declarations', version: '0.0.0-test' },
      evidenceId: 'evidence:reuse-admitted',
      sourceKind: 'source-file',
      derivation: 'extracted',
      authority: 'observed',
      confidence: 0.7,
    });
    expect(fact.scope).toBe(scope);
    expect(fact.subject).toBe(subject);
    expect(fact.object).toBe(object);
    expect(fact.inputDigest).toBe(digest);
  });

  it('admits createObservedEdgeFact once and skips isolate clone for sealed facts', () => {
    const fact = sampleFact('fact:test:1');
    expect(Object.isFrozen(fact)).toBe(true);
    expect(isGraphFactAdmitted(fact)).toBe(true);

    const manifest = Object.freeze({
      id: 'workspai.graph.provider.source-declarations',
      version: '0.0.0-test',
    }) as GraphProviderManifest;

    const batch = {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      batchId: 'batch:test',
      scope: fact.scope,
      inputs: [mutableInput()],
      facts: [fact],
      diagnostics: [],
      coverage: [],
      unknownZones: [],
      unsupportedZones: [],
      processing: [],
      redaction: { status: 'none' },
      status: 'complete',
    } as unknown as GraphFactBatch;

    const source: GraphCompositionSource = {
      manifest,
      batch,
      streaming: 'bounded',
    };

    const phases: Array<'clone' | 'freeze'> = [];
    const isolated = snapshotAdmittedGraphCompositionSource(source, (phase) => {
      phases.push(phase);
    });
    expect(isolated.batch.facts[0]).toBe(fact);
    expect(phases.filter((phase) => phase === 'clone').length).toBeLessThanOrEqual(1);
  });

  it('keeps mutable external aliases unadmitted so host isolate still clones them', () => {
    const sealed = sampleFact('fact:test:2');
    const mutableEvidence = [...sealed.evidence];
    const aliased = {
      ...sealed,
      evidence: mutableEvidence,
    };
    expect(isGraphFactAdmitted(aliased)).toBe(false);

    const clonedEvidence = mutableEvidence.map((entry) => structuredClone(entry));
    const isolatedFact = sealProductOwnedGraphFact({
      ...aliased,
      evidence: clonedEvidence,
    });
    expect(isGraphFactAdmitted(isolatedFact)).toBe(true);
    mutableEvidence.push({
      id: 'evidence:mutated',
      sourceKind: 'source-file',
      relativeLocator: 'b.ts',
      digest: mutableDigest(),
    } as (typeof mutableEvidence)[number]);
    expect(isolatedFact.evidence).toHaveLength(1);
    expect(isolatedFact.evidence[0]?.id).toBe(sealed.evidence[0]?.id);
  });

  it('promote strips partitionOwner without dropping product admission', () => {
    const fact = sampleFact('fact:test:promote');
    expect(fact.partitionOwner).toBeDefined();
    expect(isGraphFactAdmitted(fact)).toBe(true);
    const promoted = promoteNativePartitionEnvelope({
      manifest: {
        id: 'workspai.graph.provider.source-declarations',
        version: '0.0.0-test',
      } as GraphProviderManifest,
      batch: {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: {
          id: 'workspai.graph.provider.source-declarations',
          version: '0.0.0-test',
        },
        batchId: 'batch:test',
        scope: fact.scope,
        inputs: [mutableInput()],
        facts: [fact],
        diagnostics: [],
        coverage: [],
        unknownZones: [],
        unsupportedZones: [],
        processing: [],
        redaction: { status: 'none' },
        status: 'complete',
      } as unknown as GraphFactBatch,
      streaming: 'bounded',
    });
    const promotedFact = promoted.batch.facts[0];
    expect(promotedFact?.partitionOwner).toBeUndefined();
    expect(isGraphFactAdmitted(promotedFact!)).toBe(true);
    expect(promotedFact?.evidence).toBe(fact.evidence);
  });

  it('adopt after sealed snapshot preserves fact identity', () => {
    const fact = sampleFact('fact:test:4');
    const source: GraphCompositionSource = {
      manifest: {
        id: 'workspai.graph.provider.source-declarations',
        version: '0.0.0-test',
      } as GraphProviderManifest,
      batch: {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: {
          id: 'workspai.graph.provider.source-declarations',
          version: '0.0.0-test',
        },
        batchId: 'batch:test',
        scope: fact.scope,
        inputs: [mutableInput()],
        facts: [fact],
        diagnostics: [],
        coverage: [],
        unknownZones: [],
        unsupportedZones: [],
        processing: [],
        redaction: { status: 'none' },
        status: 'complete',
      } as unknown as GraphFactBatch,
    };
    const snap = snapshotAdmittedGraphCompositionSource(source);
    const adopted = adoptFrozenGraphCompositionSource(snap);
    expect(adopted.batch.facts[0]).toBe(fact);
  });

  it('compact-only snapshot avoids structuredClone of WGF bytes', () => {
    const bytes = new Uint8Array(4096);
    bytes[0] = 0x57;
    bytes[1] = 0x47;
    bytes[2] = 0x46;
    bytes[3] = 0x31;
    const source: GraphCompositionSource = {
      manifest: {
        id: 'workspai.graph.provider.source-declarations',
        version: '0.0.0-test',
      } as GraphProviderManifest,
      batch: {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: {
          id: 'workspai.graph.provider.source-declarations',
          version: '0.0.0-test',
        },
        batchId: 'batch:compact-only',
        scope: mutableScope(),
        inputs: [mutableInput()],
        facts: [],
        nativeCompactBatch: {
          bytes,
          factCount: 1,
          factIds: ['fact:source-declaration:00000000:deadbeef'],
        },
        diagnostics: [],
        coverage: [],
        unknownZones: [],
        unsupportedZones: [],
        processing: [],
        redaction: { status: 'none' },
        status: 'complete',
      } as unknown as GraphFactBatch,
    };
    const phases: Array<'clone' | 'freeze'> = [];
    const snap = snapshotAdmittedGraphCompositionSource(source, (phase) => {
      phases.push(phase);
    });
    expect(snap.batch.facts).toEqual([]);
    expect(snap.batch.nativeCompactBatch?.bytes).toBeInstanceOf(Uint8Array);
    expect(snap.batch.nativeCompactBatch?.bytes.byteLength).toBe(4096);
    // Detached copy for ownership, but not a full structuredClone of a fact tree.
    expect(snap.batch.nativeCompactBatch?.bytes).not.toBe(bytes);
    expect(phases).toEqual(['clone', 'freeze']);
  });
});
