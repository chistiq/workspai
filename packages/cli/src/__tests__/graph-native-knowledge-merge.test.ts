import { describe, expect, it } from 'vitest';
import {
  executeWorkspaceAlgorithm,
  mergeWorkspaceKnowledgeRecords,
} from '../graph-package-workspace-algorithms.js';
import type { WorkspaceKnowledgeGraph } from '../contracts/workspace-knowledge-graph-contract.js';

describe('native knowledge merge selection protocol', () => {
  it('retains host-owned unique bodies without returning reconstructed JS facts', () => {
    const entity = {
      id: 'file-a',
      proofIds: ['proof-a'],
      attributes: { detail: 'x'.repeat(64 * 1024) },
    };
    const input = {
      entities: [entity],
      relations: [],
      proofs: [{ id: 'proof-a' }],
    } as unknown as Pick<WorkspaceKnowledgeGraph, 'entities' | 'relations' | 'proofs'>;
    const result = mergeWorkspaceKnowledgeRecords(input, null);
    expect(result.entities[0]).toBe(entity);
    expect(result.counts.entities).toEqual({ count: 1, proofCoveredCount: 1 });
    expect(result.execution).toMatchObject({
      materializedInputRows: 0,
      topologyProjected: false,
      retainedInputBytes: 0,
    });
    expect(result.collisions).toEqual([]);
  });

  it('projects topology inside the merge and preserves duplicate/conflict semantics', () => {
    const topology = {
      generatedAt: '2026-10-24T00:00:00.000Z',
      workspace: { name: 'merge-test' },
      projects: [{ id: 'api', path: 'api' }],
      projectTopology: { edges: [] },
    };
    const projected = executeWorkspaceAlgorithm({
      operation: 'workspace-topology-knowledge-projection',
      ...topology,
    }) as Pick<WorkspaceKnowledgeGraph, 'entities' | 'relations' | 'proofs'>;
    const first = projected.entities[0]!;
    const input = {
      entities: [first, first, { ...first, label: 'different' }],
      relations: [],
      proofs: [],
    };
    const merged = mergeWorkspaceKnowledgeRecords(input, topology);
    expect(merged.entities[0]).toBe(first);
    expect(merged.entities).toEqual(projected.entities);
    expect(merged.relations).toEqual(projected.relations);
    expect(merged.proofs).toEqual(projected.proofs);
    expect(merged.collisions).toEqual([{ field: 'entities', id: first.id }]);
    expect(merged.execution.topologyProjected).toBe(true);
  });

  it('rejects invalid identities and removes the former full-body merge endpoint', () => {
    expect(() =>
      executeWorkspaceAlgorithm({
        operation: 'workspace-knowledge-graph-merge-plan',
        entities: [{ id: '' }],
        relations: [],
        proofs: [],
      })
    ).toThrow('GRAPH_WORKSPACE_ALGORITHM_FAILED');
    expect(() =>
      executeWorkspaceAlgorithm({
        operation: 'workspace-knowledge-graph-merge',
        entities: [],
        relations: [],
        proofs: [],
      })
    ).toThrow('GRAPH_WORKSPACE_ALGORITHM_FAILED');
  });
});
