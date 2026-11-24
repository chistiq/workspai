import { describe, expect, it } from 'vitest';
import {
  decodeWorkspaceFactProjection,
  decodeWorkspaceMergedRecords,
  decodeWorkspaceQualityAggregate,
} from '../../src/application/workspace-composition-native.js';
import { packImportCommand } from '../../src/ports/source-pipeline-wire.js';

describe('workspace bundle command contract', () => {
  it('keeps the merged workspace pipeline as one Rust operation', () => {
    expect(() => packImportCommand(0, 52, ['{}'])).toThrow('esm-native-session');
    expect(() => packImportCommand(0, 53, ['{}'])).toThrow('esm-native-session');
    expect(() => packImportCommand(0, 54, ['{}'])).toThrow('esm-native-session');
    expect(packImportCommand(0, 55, ['{}']).byteLength).toBeGreaterThan(16);
  });
});

function response(rows: readonly { id: string; json: string }[]): Uint8Array {
  const encoder = new TextEncoder();
  const encoded = rows.map((row) => [encoder.encode(row.id), encoder.encode(row.json)] as const);
  const size = 8 + encoded.reduce((total, [id, fact]) => total + 8 + id.length + fact.length, 0);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  bytes.set(encoder.encode('WSF2'));
  view.setUint32(4, rows.length, true);
  let at = 8;
  for (const [id, fact] of encoded) {
    view.setUint32(at, id.length, true);
    at += 4;
    bytes.set(id, at);
    at += id.length;
    view.setUint32(at, fact.length, true);
    at += 4;
    bytes.set(fact, at);
    at += fact.length;
  }
  return bytes;
}

describe('Rust workspace fact projection wire', () => {
  it('decodes canonical facts and binds their IDs to the frame', () => {
    const json = '{"factId":"fact:workspace-membership:1"}';
    const decoded = decodeWorkspaceFactProjection(
      response([{ id: 'fact:workspace-membership:1', json }])
    );
    expect(decoded).toEqual({
      factCount: 1,
      factIds: ['fact:workspace-membership:1'],
      canonicalFacts: [json],
    });
  });

  it('rejects mismatched IDs, noncanonical JSON, duplicate IDs and trailing bytes', () => {
    expect(() =>
      decodeWorkspaceFactProjection(response([{ id: 'fact:a', json: '{"factId":"fact:b"}' }]))
    ).toThrow('workspace-native-fact-id-mismatch');
    expect(() =>
      decodeWorkspaceFactProjection(response([{ id: 'fact:a', json: '{ "factId":"fact:a" }' }]))
    ).toThrow('workspace-native-fact-canonical');
    expect(() =>
      decodeWorkspaceFactProjection(
        response([
          { id: 'fact:a', json: '{"factId":"fact:a"}' },
          { id: 'fact:a', json: '{"factId":"fact:a"}' },
        ])
      )
    ).toThrow('workspace-native-id');
    const trailing = new Uint8Array([
      ...response([{ id: 'fact:a', json: '{"factId":"fact:a"}' }]),
      0,
    ]);
    expect(() => decodeWorkspaceFactProjection(trailing)).toThrow('workspace-native-trailing');
  });
});

describe('Rust workspace identity merge response', () => {
  const encoder = new TextEncoder();

  it('decodes merged identity buckets and explicit conflicts', () => {
    const decoded = decodeWorkspaceMergedRecords(
      encoder.encode(
        JSON.stringify({
          nodes: [{ id: 'node:a' }],
          edges: [],
          assertions: [],
          disputes: [],
          unresolved: [],
          ontology: [],
          diagnostics: [],
          conflicts: [{ field: 'nodes', id: 'node:conflict' }],
        })
      )
    );
    expect(decoded.nodes).toEqual([{ id: 'node:a' }]);
    expect(decoded.conflicts).toEqual([{ field: 'nodes', id: 'node:conflict' }]);
  });

  it('rejects duplicate response identities and invalid conflict sections', () => {
    const response = (conflicts: unknown, nodes: unknown = []): Uint8Array =>
      encoder.encode(
        JSON.stringify({
          nodes,
          edges: [],
          assertions: [],
          disputes: [],
          unresolved: [],
          ontology: [],
          diagnostics: [],
          conflicts,
        })
      );
    expect(() => decodeWorkspaceMergedRecords(response([], [{ id: 'x' }, { id: 'x' }]))).toThrow(
      'workspace-native-merge-duplicate-id'
    );
    expect(() => decodeWorkspaceMergedRecords(response([{ field: 'invented', id: 'x' }]))).toThrow(
      'workspace-native-merge-conflicts'
    );
  });
});

describe('Rust workspace quality response', () => {
  const encoder = new TextEncoder();
  const valid = {
    contract: { id: 'quality', version: '1' },
    generation: { id: 'generation:abc' },
    integrity: 'pass',
    determinism: 'pass',
    incrementalEquivalence: 'not-assessed',
    coverage: [],
    proofStates: {
      supported: 0,
      corroborated: 0,
      verified: 0,
      disputed: 0,
      insufficient: 0,
      unresolved: 0,
    },
    unknownZones: [],
    unsupportedZones: [],
    staleZones: [],
    conflicts: [],
    orphans: [],
    providerFailures: [],
    releaseClaims: [],
  };

  it('accepts the bounded quality contract shape', () => {
    expect(decodeWorkspaceQualityAggregate(encoder.encode(JSON.stringify(valid)))).toMatchObject({
      integrity: 'pass',
      determinism: 'pass',
      incrementalEquivalence: 'not-assessed',
    });
  });

  it('rejects malformed proof-state counts and quality fields', () => {
    expect(() =>
      decodeWorkspaceQualityAggregate(
        encoder.encode(
          JSON.stringify({ ...valid, proofStates: { ...valid.proofStates, supported: -1 } })
        )
      )
    ).toThrow('workspace-native-quality-proof-states');
    expect(() =>
      decodeWorkspaceQualityAggregate(
        encoder.encode(JSON.stringify({ ...valid, releaseClaims: null }))
      )
    ).toThrow('workspace-native-quality-array');
  });
});
