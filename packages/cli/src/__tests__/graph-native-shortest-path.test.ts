import { describe, expect, it } from 'vitest';
import type { WorkspaceKnowledgeGraph } from '../contracts/workspace-knowledge-graph-contract.js';
import { queryKnowledgePath } from '../graph-package-query-adapter.js';
import { queryKnowledgePath as oracle } from './support/knowledge-query-oracle.js';

function graph(size: number): WorkspaceKnowledgeGraph {
  return {
    entities: Array.from({ length: size }, (_, i) => ({
      id: `entity-${i}`,
      kind: 'file',
      label: `\u6587\u4ef6-${i}`,
      projectId: i % 2 ? 'A' : 'B',
      identity: {
        key: `key-${i}`,
        aliases: [`alias-${i}`],
        scope: 'project',
        fingerprint: 'f'.repeat(64),
      },
      attributes: {},
      proofIds: [],
    })),
    relations: [],
    proofs: [],
  } as unknown as WorkspaceKnowledgeGraph;
}
function connect(g: WorkspaceKnowledgeGraph, from: number, to: number, i: number) {
  g.relations.push({
    id: `relation-${i}`,
    from: `entity-${from}`,
    to: `entity-${to}`,
    kind: 'imports',
    derivation: 'extracted',
    trust: 'observed',
    confidence: 'high',
    proofIds: [`proof-${i}`],
  });
  g.proofs.push({
    id: `proof-${i}`,
    provider: 'test',
    artifact: 'source.ts',
    observedAt: '2026-10-23T00:00:00Z',
    derivation: 'extracted',
    trust: 'observed',
    confidence: 'high',
    freshness: 'fresh',
  });
}

describe('Rust consumer shortest path parity', () => {
  it('matches the frozen TS oracle over cycles, diamonds, parallel edges, ambiguity and scope', () => {
    let seed = 3917;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let trial = 0; trial < 25; trial++) {
      const g = graph(24);
      for (let i = 0; i < 80; i++)
        connect(g, Math.floor(random() * 24), Math.floor(random() * 24), i);
      for (const scope of [undefined, 'A', 'B']) {
        const from = Math.floor(random() * 24),
          to = Math.floor(random() * 24);
        expect(queryKnowledgePath(g, `alias-${from}`, `alias-${to}`, scope)).toEqual(
          oracle(g, `alias-${from}`, `alias-${to}`, scope)
        );
      }
      g.entities[1].identity.aliases.push('ambiguous');
      g.entities[2].identity.aliases.push('ambiguous');
      expect(queryKnowledgePath(g, 'ambiguous', 'entity-3')).toEqual(
        oracle(g, 'ambiguous', 'entity-3')
      );
      expect(queryKnowledgePath(g, 'missing', 'entity-3')).toEqual(
        oracle(g, 'missing', 'entity-3')
      );
      expect(queryKnowledgePath(g, 'relation-0', 'entity-3')).toEqual(
        oracle(g, 'relation-0', 'entity-3')
      );
    }
  });
  it('returns selected proof records and original hop direction when traversal is reversed', () => {
    const g = graph(3);
    connect(g, 0, 1, 0);
    connect(g, 1, 2, 1);
    connect(g, 0, 1, 2);
    expect(queryKnowledgePath(g, 'entity-2', 'entity-0')).toEqual(
      oracle(g, 'entity-2', 'entity-0')
    );
    expect(queryKnowledgePath(g, 'entity-0', 'entity-0')).toEqual(
      oracle(g, 'entity-0', 'entity-0')
    );
    g.relations[0].to = 'unknown';
    expect(queryKnowledgePath(g, 'entity-0', 'entity-2')).toEqual(
      oracle(g, 'entity-0', 'entity-2')
    );
  });
});
