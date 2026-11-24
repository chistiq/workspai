import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  canonicalFactKeysFromNative,
  compactFactSupported,
  encodeCompactFactBatch,
} from '../../src/application/compact-fact-ir.js';
import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  encodeNativeCompactPartitionFacts,
  partitionFingerprintCompactV3,
} from '../../src/application/compact-native-partition.js';
import type { GraphCompositionRequest } from '../../src/application/composition-types.js';
import { GRAPH_IDENTITY_SCHEME, type GraphWorkspaceFact } from '../../src/contracts/index.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['app'] as [string] };

function entity(id: string, kind: string): GraphWorkspaceFact['subject'] {
  return {
    id,
    identityScheme: GRAPH_IDENTITY_SCHEME,
    kind,
    scope,
  };
}

function fact(overrides: Partial<GraphWorkspaceFact> = {}): GraphWorkspaceFact {
  return {
    factId: 'fact:1',
    factType: 'source.static-import',
    subject: entity('file:src/a.ts', 'file'),
    predicate: 'imports',
    object: entity('module:left', 'module'),
    scope,
    evidence: [
      {
        id: 'evidence:1',
        sourceKind: 'source-file',
        relativeLocator: 'src/a "quote".ts',
        digest,
      },
    ],
    provenance: { id: 'workspai.graph.provider.ecmascript-imports', version: '1' },
    derivation: 'extracted',
    authority: 'observed',
    confidence: 0.9,
    freshness: { status: 'current', renewal: 'input-change' },
    truthLifecycle: { invalidatedBy: ['input-change', 'deletion'] },
    observedAt: '2026-09-12T00:00:00.000Z',
    inputDigest: digest,
    unknownZones: [],
    extensions: { moduleSpecifier: './left' },
    ...overrides,
  };
}

function fingerprintSource(
  value: GraphWorkspaceFact,
  observationOrigin: 'build-clock' | 'source'
): GraphCompositionRequest['sources'][number] {
  return {
    manifest: {
      id: value.provenance.id,
      version: value.provenance.version,
      contract: { id: 'workspai.graph.provider', version: '1' },
      name: 'fixture',
      description: 'fixture',
      runtime: 'host',
      capabilities: { relationKinds: ['imports'] },
    } as unknown as GraphCompositionRequest['sources'][number]['manifest'],
    batch: {
      contract: { id: 'workspai.graph.fact-batch', version: '0.1.0-candidate' },
      provider: value.provenance,
      batchId: 'batch:fixture',
      scope,
      inputs: [{ locator: 'src/a.ts', digest }],
      facts: [value],
      diagnostics: [],
      coverage: [],
      unknownZones: [],
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: 'complete',
      processing: [],
    },
    partitionOwnership: [
      {
        locator: 'src/a.ts',
        facts: [{ factId: value.factId, observationOrigin }],
      },
    ],
  };
}

describe('compact fact canonical kernel', () => {
  it('rejects facts whose unknown zones the v1 record cannot carry', () => {
    expect(compactFactSupported(fact())).toBe(true);
    expect(
      compactFactSupported(
        fact({
          unknownZones: [{ code: 'graph.example', scope: 'src/a.ts', reason: 'outside v1' }],
        })
      )
    ).toBe(false);
    expect(
      encodeCompactFactBatch([fact({ unknownZones: [{ code: 'x', scope: 'y', reason: 'z' }] })])
    ).toBe(undefined);
  });

  it('matches the TypeScript semantic fact string, including escapes and renewal order', async () => {
    const native = await createNodeRustWasmGraphNativePort();
    const facts = [
      fact(),
      fact({
        factId: 'fact:literal',
        predicate: 'annotates',
        object: { kind: 'string', value: 'line\nbreak' },
        extensions: undefined,
        freshness: { status: 'current' },
        evidence: [
          {
            id: 'evidence:2',
            sourceKind: 'source-file',
            relativeLocator: 'src/b.ts',
            digest: { ...digest, canonicalization: 'workspai.canonical-json.v1' },
          },
        ],
      }),
    ];
    const keys = canonicalFactKeysFromNative(
      facts,
      (bytes) => {
        const result = native.canonicalizeFactBatch?.(bytes);
        return result?.status === 'complete' ? result.canonical : undefined;
      },
      semanticFactCanonical
    );
    expect(keys).toEqual(facts.map((item) => semanticFactCanonical(item)));
  });

  it('tracks explicit observation and valid-until changes without build-clock drift', () => {
    const base = fact();
    const compact = encodeNativeCompactPartitionFacts([base]).compactBatch;
    const buildClock = fingerprintSource(base, 'build-clock');
    const advancedClock = fingerprintSource(
      fact({ observedAt: '2026-09-13T00:00:00.000Z' }),
      'build-clock'
    );
    expect(partitionFingerprintCompactV3(advancedClock, compact)).toBe(
      partitionFingerprintCompactV3(buildClock, compact)
    );

    const explicit = fingerprintSource(base, 'source');
    const changedExplicit = fingerprintSource(
      fact({ observedAt: '2026-09-13T00:00:00.000Z' }),
      'source'
    );
    expect(partitionFingerprintCompactV3(changedExplicit, compact)).not.toBe(
      partitionFingerprintCompactV3(explicit, compact)
    );

    const changedValidity = fact({
      freshness: { ...base.freshness, validUntil: '2026-10-01T00:00:00.000Z' },
    });
    expect(
      partitionFingerprintCompactV3(
        fingerprintSource(changedValidity, 'build-clock'),
        encodeNativeCompactPartitionFacts([changedValidity]).compactBatch
      )
    ).not.toBe(partitionFingerprintCompactV3(buildClock, compact));
  });
});
