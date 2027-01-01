import { describe, expect, it } from 'vitest';
import { executeWorkspaceAlgorithm } from '../graph-package-workspace-algorithms.js';

describe('native workspace topology ordering policy', () => {
  it('produces versioned, deterministic Unicode ordering in the packaged WASM engine', () => {
    const graph = executeWorkspaceAlgorithm({
      operation: 'workspace-dependency-finalize',
      generatedAt: '2026-10-23T00:00:00.000Z',
      nodes: [
        { id: '\u00e9', path: '\u00e9' },
        { id: 'z', path: 'z' },
        { id: '\u00e4', path: '\u00e4' },
      ],
      candidates: [
        {
          from: '\u00e9',
          to: 'z',
          kind: 'package-dep',
          source: 'inferred',
          confidence: 'high',
          evidence: [
            { file: '\u00e9/package.json' },
            { file: 'z/package.json' },
            { file: '\u00e4/package.json' },
          ],
        },
      ],
    }) as {
      orderingPolicy: string;
      nodes: Array<{ id: string }>;
      edges: Array<{ evidence: Array<{ file: string }> }>;
    };

    expect(graph.orderingPolicy).toBe('workspai.workspace-topology-order.v1');
    expect(graph.nodes.map((node) => node.id)).toEqual(['z', '\u00e4', '\u00e9']);
    expect(graph.edges[0]?.evidence.map((item) => item.file)).toEqual([
      'z/package.json',
      '\u00e4/package.json',
      '\u00e9/package.json',
    ]);
  });
});
