import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { buildWorkspaceKnowledgeGraph } from '../graph-package-primary.js';
import { assertWorkspaceKnowledgeGraphSourceBinding } from '../workspace-knowledge-graph-binding.js';
import {
  buildProjectKnowledgeGraphReference,
  projectWorkspaceKnowledgeGraph,
} from '../workspace-knowledge-graph-projection.js';
import { readWorkspaceKnowledgeGraphSnapshot } from '../workspace-knowledge-graph-snapshot.js';
import { workspaceKnowledgeGraphIntegrityMatches } from './support/workspace-integrity-oracle.js';
import { queryKnowledgeEntities } from '../graph-package-query-adapter.js';
import { hashWorkspaceModel } from '../workspace-model-hash.js';
import type { WorkspaceModel } from '../workspace-model.js';
import type { WorkspaceDependencyGraph } from '../contracts/workspace-dependency-graph-contract.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('publishes and reuses duplicate display names across internal and external roots with nonempty scoped references', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'graph-duplicate-lifecycle-'));
  const external = await mkdtemp(path.join(os.tmpdir(), 'graph-duplicate-external-'));
  roots.push(root, external);
  await mkdir(path.join(root, 'packages/a'), { recursive: true });
  await writeFile(
    path.join(root, 'packages/a/index.ts'),
    'export function inside() { return 1; }\ninside();\n'
  );
  await writeFile(
    path.join(external, 'index.ts'),
    'export function outside() { return 2; }\noutside();\n'
  );
  await writeFile(path.join(root, 'package.json'), '{"name":"workspace-root"}');
  const topology: WorkspaceDependencyGraph = {
    schemaVersion: 'workspace-dependency-graph.v1',
    generatedAt: '2026-10-20T00:00:00Z',
    nodes: [{ id: 'shared', path: 'packages/a' }],
    edges: [],
    stats: {
      nodeCount: 1,
      edgeCount: 0,
      inferredEdges: 0,
      contractEdges: 0,
      manualEdges: 0,
      authoritativeEdges: 0,
      lowConfidenceEdges: 0,
      orphanCount: 1,
      connectedNodeCount: 0,
      density: 0,
      edgeCoverageRatio: 0,
      evidenceCoverageRatio: 1,
      hotspotCount: 0,
      hasCycle: false,
    },
  };
  const model = {
    schemaVersion: 'workspace-model.v1',
    generatedAt: topology.generatedAt,
    workspace: { name: 'duplicate-lifecycle', profile: 'standard' },
    projects: [
      { name: 'shared', path: 'packages/a', runtime: 'node', framework: 'node' },
      {
        name: 'shared',
        path: 'external/shared',
        absolutePath: external,
        runtime: 'node',
        framework: 'node',
      },
    ],
    projectTopology: topology,
    graph: topology,
    evidence: {},
  } as unknown as WorkspaceModel;
  const graph = await buildWorkspaceKnowledgeGraph({
    workspacePath: root,
    workspace: model.workspace,
    projects: model.projects.map((project) => ({
      id: project.name,
      path: project.path,
      ...(project.absolutePath ? { absolutePath: project.absolutePath } : {}),
      runtime: project.runtime,
      framework: project.framework,
    })),
    projectTopology: topology,
    source: {
      kind: 'workspace-model',
      artifact: '.workspai/reports/workspace-model.json',
      hashAlgorithm: 'sha256',
      hash: hashWorkspaceModel(model),
    },
  });
  expect(() => assertWorkspaceKnowledgeGraphSourceBinding(graph, model)).not.toThrow();
  await mkdir(path.join(root, '.workspai/reports'), { recursive: true });
  await writeFile(path.join(root, '.workspai/reports/workspace-model.json'), JSON.stringify(model));
  await writeFile(
    path.join(root, '.workspai/reports/workspace-knowledge-graph.json'),
    JSON.stringify(graph)
  );
  const loaded = await readWorkspaceKnowledgeGraphSnapshot(root);
  expect(loaded.status).toBe('hit');
  if (loaded.status !== 'hit') throw new Error(JSON.stringify(loaded));
  const projects = loaded.graph.entities.filter((entity) => entity.kind === 'project');
  expect(projects).toHaveLength(2);
  expect(new Set(projects.map((project) => project.projectId)).size).toBe(2);
  for (const project of projects) {
    const id = project.projectId!;
    expect(queryKnowledgeEntities(loaded.graph, 'file', id).length).toBeGreaterThan(0);
    const reference = buildProjectKnowledgeGraphReference(loaded.graph, id, 'shared');
    expect(reference.summary.entityCount).toBeGreaterThan(0);
    expect(reference.summary.relationCount).toBeGreaterThan(0);
    expect(reference.summary.proofCount).toBeGreaterThan(0);
    expect(reference.canonical.boundedQuery).toContain(`project:${id}`);
    const projection = projectWorkspaceKnowledgeGraph(loaded.graph, id);
    expect(workspaceKnowledgeGraphIntegrityMatches(projection)).toBe(true);
    expect(projection.quality.completeness?.status).toBe('bounded');
  }
  expect(
    loaded.graph.entities.some(
      (entity) => entity.kind !== 'workspace' && entity.projectId === undefined
    )
  ).toBe(true);
  expect(() => buildProjectKnowledgeGraphReference(loaded.graph, 'shared')).toThrow(
    'GRAPH_PROJECT_NAME_AMBIGUOUS'
  );
});
