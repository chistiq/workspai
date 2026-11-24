import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceKnowledgeGraph } from '../contracts/workspace-knowledge-graph-contract.js';
import * as native from '../graph-package-workspace-algorithms.js';
import * as query from '../workspace-knowledge-graph-query.js';
import * as oracle from './support/knowledge-search-oracle.js';
import { freezeOwnedGraph } from '../graph-owned-immutability.js';
import { captureGraphConsumerExecution } from '../graph-consumer-execution.js';

function fixture(): WorkspaceKnowledgeGraph {
  return {
    source: { hash: 'a'.repeat(64) },
    entities: Array.from({ length: 36 }, (_, i) => ({
      id: `entity-${i}`,
      kind: i < 2 ? 'project' : i % 3 ? 'file' : 'module',
      label: i < 2 ? `project-${i}` : `\u6587\u4ef6🎉-${i} session event`,
      ...(i % 4 ? { projectId: `project-${i % 2}` } : {}),
      identity: { key: `key-${i}`, aliases: [`Alias-${i}`, 'shared', 'shared'] },
      attributes: { language: i % 2 ? 'typescript' : 'python', generated: i % 7 === 0 },
      proofIds: [`proof-${i}`],
    })),
    relations: Array.from({ length: 75 }, (_, i) => ({
      id: `relation-${i}`,
      from: `entity-${i % 36}`,
      to: `entity-${(i * 7) % 39}`,
      kind: 'imports',
      proofIds: [`proof-${i % 36}`],
    })),
    proofs: Array.from({ length: 36 }, (_, i) => ({
      id: `proof-${i}`,
      artifact: `src/source-${i}.ts`,
    })),
  } as unknown as WorkspaceKnowledgeGraph;
}

describe('Rust query index and scope ownership', () => {
  it('streams a query index beyond the old request and vertex limits with bounded frames', async () => {
    const count = 100_001;
    const ownerKey = 'large-public-query-transfer';
    const request = {
      operation: 'workspace-query-index',
      ownerKey,
      stringCount: count * 9,
      entities: Array.from({ length: count }, (_, id) => ({ id, aliases: [id, id + count] })),
      relations: Array.from({ length: count - 1 }, (_, id) => [id, id + 1]),
      entityProjects: Array(count).fill(null),
      entityKinds: Array(count).fill(0),
      relationIds: Array.from({ length: count - 1 }, (_, id) => count * 2 + id),
      entityProofs: Array.from({ length: count }, (_, id) => [count * 4 + id, count * 5 + id]),
      relationProofs: Array.from({ length: count - 1 }, (_, id) => [
        count * 4 + id,
        count * 5 + id,
      ]),
      proofIds: Array.from({ length: count * 2 }, (_, id) => count * 4 + id),
      entityOrder: Array.from({ length: count }, (_, id) => id),
      order: Array.from({ length: count * 9 }, (_, id) => id),
    };
    try {
      const result = await captureGraphConsumerExecution('large-query-transfer', () =>
        native.openWorkspaceQueryIndex(request)
      );
      expect(result.value).toMatchObject({ ready: true });
      const appends = result.evidence.events.filter(
        (event) => event.operation === 'workspace-query-index-append'
      );
      expect(appends.reduce((sum, event) => sum + (event.requestBytes ?? 0), 0)).toBeGreaterThan(
        16 * 1024 * 1024
      );
      expect(appends.every((event) => (event.requestBytes ?? Infinity) <= 1024 * 1024 + 20)).toBe(
        true
      );
      expect(
        native.executeWorkspaceAlgorithm({
          operation: 'workspace-query-select',
          ownerKey,
          query: 'resolve',
          project: null,
          exact: null,
          alias: count - 1,
        })
      ).toMatchObject({ ready: true, found: true, position: count - 1 });
    } finally {
      native.executeWorkspaceAlgorithm({ operation: 'workspace-query-index-release', ownerKey });
    }
  });
  it('streams search documents beyond the former one-request limit without changing results', async () => {
    const graph = freezeOwnedGraph({
      source: { hash: 'a'.repeat(64) },
      entities: Array.from({ length: 2000 }, (_, i) => ({
        id: `large-module-${i}`,
        kind: 'module',
        label: 'RustGraph',
        projectId: 'p',
        identity: { key: 'rust_graph', aliases: [] },
        attributes: { language: 'rust', description: 'graph '.repeat(1500) },
        proofIds: [],
      })),
      relations: [],
      proofs: [],
    } as unknown as WorkspaceKnowledgeGraph);
    const options = { query: 'rust graph', projection: 'agent' as const };
    const result = await captureGraphConsumerExecution('large-search-transfer', () =>
      query.searchKnowledgeGraph(graph, options)
    );
    expect(result.value).toEqual(oracle.searchKnowledgeGraph(graph, options));
    const appends = result.evidence.events.filter(
      (event) => event.operation === 'workspace-search-index-append'
    );
    expect(appends.length).toBeGreaterThan(16);
    expect(appends.reduce((sum, event) => sum + (event.requestBytes ?? 0), 0)).toBeGreaterThan(
      16 * 1024 * 1024
    );
    expect(appends.every((event) => (event.requestBytes ?? Infinity) <= 1024 * 1024 + 20)).toBe(
      true
    );
    expect(
      result.evidence.events.some((event) => event.operation === 'workspace-search-index-commit')
    ).toBe(true);
  });
  it('keeps repeated path requests bounded and reopens an evicted native index', () => {
    const graph = freezeOwnedGraph(fixture());
    const spy = vi.spyOn(native, 'executeWorkspaceAlgorithm');
    const openSpy = vi.spyOn(native, 'openWorkspaceQueryIndex');
    try {
      const first = query.queryKnowledgePath(graph, 'alias-2', 'alias-3');
      const opens = openSpy.mock.calls;
      expect(opens).toHaveLength(1);
      const ownerKey = (opens[0]![0] as { ownerKey: string }).ownerKey;
      expect(query.queryKnowledgePath(graph, 'alias-2', 'alias-3')).toEqual(first);
      const paths = spy.mock.calls.filter(
        ([request]) => (request as { query?: string }).query === 'path'
      );
      expect(paths).toHaveLength(2);
      expect(JSON.stringify(paths[1]![0]).length).toBeLessThan(256);
      expect(paths[1]![0]).not.toHaveProperty('adjacency');
      native.executeWorkspaceAlgorithm({ operation: 'workspace-query-index-release', ownerKey });
      expect(query.queryKnowledgePath(graph, 'alias-2', 'alias-3')).toEqual(first);
      expect(openSpy.mock.calls).toHaveLength(2);
    } finally {
      spy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('keeps unknown kinds and project scopes distinct from unfiltered queries', () => {
    const graph = fixture();
    expect(query.queryKnowledgeEntities(graph, 'nonexistent-kind')).toEqual([]);
    expect(query.queryKnowledgeEntities(graph, undefined, 'nonexistent-project')).toEqual([]);
    expect(
      query.searchKnowledgeGraph(graph, { query: 'session', kind: 'nonexistent-kind' }).entities
    ).toEqual([]);
  });

  it('binds selected proof lists to record ordinals when callers repeat an entity ID', () => {
    const graph = fixture();
    graph.entities.push({
      ...graph.entities[2]!,
      label: 'other repeated entity',
      identity: { ...graph.entities[2]!.identity, aliases: ['other-alias'] },
      proofIds: ['proof-7'],
    });
    for (const projection of ['full', 'agent'] as const) {
      const options = { query: 'session', projection, limit: 1 };
      expect(query.searchKnowledgeGraph(graph, options)).toEqual(
        oracle.searchKnowledgeGraph(graph, options)
      );
    }
  });

  it('propagates native failure without rebuilding a TypeScript index', () => {
    const graph = fixture();
    const failure = new Error('native-index-unavailable');
    const spy = vi.spyOn(native, 'executeWorkspaceAlgorithm').mockImplementation(() => {
      throw failure;
    });
    try {
      expect(() => query.queryKnowledgeEvidence(graph, 'alias-2')).toThrow(failure);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(Object.isFrozen(graph.entities[2].identity)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves search, evidence, alias and scope behavior including dangling and parallel edges', () => {
    const graph = fixture();
    for (const projectId of [undefined, 'project-0', 'project-1', 'unknown']) {
      for (const needle of [
        '',
        'session event',
        'python session',
        '\u6587\u4ef6🎉',
        'language dependency build',
      ]) {
        for (const projection of ['agent', 'full'] as const)
          expect(
            query.searchKnowledgeGraph(graph, { query: needle, projectId, projection })
          ).toEqual(oracle.searchKnowledgeGraph(graph, { query: needle, projectId, projection }));
      }
      for (const target of ['ALIAS-2', 'shared', 'relation-2', 'missing'])
        expect(query.queryKnowledgeEvidence(graph, target, projectId)).toEqual(
          oracle.queryKnowledgeEvidence(graph, target, projectId)
        );
      expect(query.queryKnowledgeEntities(graph, undefined, projectId)).toEqual(
        oracle.queryKnowledgeEntities(graph, undefined, projectId)
      );
    }
  });

  it('materializes search relations from bounded selected-node adjacency in graph order', () => {
    const graph = fixture();
    const options = {
      query: 'session event',
      projectId: 'project-0',
      limit: 7,
      relationsPerEntity: 1,
      projection: 'full' as const,
    };
    const relationFilter = vi.spyOn(graph.relations, 'filter');
    const actual = query.searchKnowledgeGraph(graph, options);
    expect(relationFilter).not.toHaveBeenCalled();
    relationFilter.mockRestore();
    const expected = oracle.searchKnowledgeGraph(graph, options);
    expect(actual).toEqual(expected);
    expect(actual.relations.length).toBeGreaterThan(0);
  });

  it('does not reuse indexes from mutable callers, and does not rebuild within a scoped search', () => {
    const graph = fixture();
    const spy = vi.spyOn(native, 'executeWorkspaceAlgorithm');
    const openSpy = vi.spyOn(native, 'openWorkspaceQueryIndex');
    try {
      query.searchKnowledgeGraph(graph, { query: 'session', projectId: 'project-0' });
      expect(openSpy.mock.calls).toHaveLength(1);
      graph.entities[2].identity.aliases.push('new-alias');
      expect(query.resolveKnowledgeTarget(graph, 'new-alias')).toEqual(
        oracle.resolveKnowledgeTarget(graph, 'new-alias')
      );
      graph.relations.push({ ...graph.relations[0], from: 'entity-0', to: 'entity-4' });
      expect(query.queryKnowledgeEntities(graph, undefined, 'project-0')).toEqual(
        oracle.queryKnowledgeEntities(graph, undefined, 'project-0')
      );
    } finally {
      spy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('builds a recursively immutable graph index once across consumers', () => {
    const graph = fixture();
    const freeze = (value: unknown): void => {
      if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    };
    freeze(graph);
    const spy = vi.spyOn(native, 'executeWorkspaceAlgorithm');
    const openSpy = vi.spyOn(native, 'openWorkspaceQueryIndex');
    try {
      query.queryKnowledgeEvidence(graph, 'alias-2');
      query.searchKnowledgeGraph(graph, { query: 'session', projectId: 'project-1' });
      query.queryKnowledgeEntities(graph, undefined, 'project-0');
      expect(openSpy.mock.calls).toHaveLength(1);
    } finally {
      spy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('reopens the resident search slot when a frozen graph changes scope or kind', () => {
    const graph = fixture();
    const freeze = (value: unknown): void => {
      if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    };
    freeze(graph);
    const spy = vi.spyOn(native, 'openWorkspaceSearchIndex');
    try {
      const queries = [
        { query: 'session', projectId: 'project-0' },
        { query: 'session', projectId: 'project-1' },
        { query: 'session', kind: 'module' as const },
      ];
      for (const options of queries) {
        expect(query.searchKnowledgeGraph(graph, options)).toEqual(
          oracle.searchKnowledgeGraph(graph, options)
        );
      }
      const opens = spy.mock.calls;
      expect(opens).toHaveLength(3);
      expect(new Set(opens.map(([ownerKey]) => ownerKey)).size).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });
});
