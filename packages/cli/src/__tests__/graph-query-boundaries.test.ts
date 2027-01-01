import { describe, expect, it } from 'vitest';
import type { WorkspaceKnowledgeGraph } from '../contracts/workspace-knowledge-graph-contract.js';
import {
  queryKnowledgePath,
  queryKnowledgeEvidence,
  queryKnowledgeEntities,
  searchKnowledgeGraph,
} from '../workspace-knowledge-graph-query.js';
import { resolveGraphProjectScopeId } from '../graph-project-identity.js';
function fixture(): WorkspaceKnowledgeGraph {
  return {
    entities: ['a', 'b', 'z'].map((id) => ({
      id,
      kind: 'file',
      label: id,
      projectId: id === 'b' ? 'B' : 'A',
      identity: { key: id, aliases: [] },
      proofIds: [],
      attributes: {},
    })),
    relations: [
      { id: 'ab', from: 'a', to: 'b', kind: 'imports', proofIds: [] },
      { id: 'bz', from: 'b', to: 'z', kind: 'imports', proofIds: [] },
    ],
    proofs: [],
  } as unknown as WorkspaceKnowledgeGraph;
}
describe('query ownership and scope', () => {
  it('resolves unique display aliases and requires a path or ID for duplicate names', () => {
    const graph = fixture();
    graph.entities.push(
      ...['A', 'B'].map((id) => ({
        id: `project-${id}`,
        kind: 'project' as const,
        label: 'shared',
        projectId: id,
        identity: { key: id, aliases: [], scope: 'project' as const, fingerprint: id },
        attributes: {},
        proofIds: [],
      }))
    );
    graph.projectTopology = {
      nodes: [
        { id: 'A', path: 'packages/a' },
        { id: 'B', path: 'packages/b' },
      ],
    } as WorkspaceKnowledgeGraph['projectTopology'];
    expect(resolveGraphProjectScopeId(graph, 'shared', 'packages/b')).toBe('B');
    expect(() => queryKnowledgeEntities(graph, undefined, 'shared')).toThrow(
      'GRAPH_PROJECT_NAME_AMBIGUOUS'
    );
    expect(() => searchKnowledgeGraph(graph, { query: 'a', projectId: 'shared' })).toThrow(
      'GRAPH_PROJECT_NAME_AMBIGUOUS'
    );
    graph.entities.find((entity) => entity.id === 'project-A')!.label = 'unique';
    expect(queryKnowledgeEntities(graph, 'file', 'unique').map((entity) => entity.id)).toEqual([
      'a',
      'z',
    ]);
  });
  it('restricts exact relation IDs and every hop to the selected project', () => {
    const graph = fixture();
    expect(queryKnowledgeEvidence(graph, 'bz', 'A').found).toBe(false);
    expect(queryKnowledgePath(graph, 'a', 'z', 'A').found).toBe(false);
    expect(queryKnowledgePath(graph, 'a', 'z').found).toBe(true);
  });
  it('reflects array and nested caller mutations without freezing borrowed data', () => {
    const graph = fixture();
    expect(queryKnowledgePath(graph, 'a', 'z').found).toBe(true);
    graph.relations[1].to = 'b';
    expect(queryKnowledgePath(graph, 'a', 'z').found).toBe(false);
    graph.relations.length = 0;
    expect(queryKnowledgeEvidence(graph, 'ab').found).toBe(false);
    expect(Object.isFrozen(graph)).toBe(false);
  });
});
