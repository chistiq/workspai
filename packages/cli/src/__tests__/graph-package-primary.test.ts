import { searchKnowledgeGraph, knowledgeSearchMatchTerms } from '../graph-package-query-adapter.js';
import { freezeOwnedGraph } from '../graph-owned-immutability.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { projectDeclarationLine } from '../graph-package-workspace-algorithms.js';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWorkspaceKnowledgeGraph } from '../graph-package-primary.js';
import { buildProjectKnowledgeGraphReference } from '../workspace-knowledge-graph-projection.js';
import * as legacy from './support/workspace-knowledge-graph-oracle.js';
import { hashCanonicalJson } from '../workspace-model-hash.js';
import type { BuildWorkspaceKnowledgeGraphOptions } from '../workspace-knowledge-graph.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function options(root: string, ids: string[]): BuildWorkspaceKnowledgeGraphOptions {
  return {
    workspacePath: root,
    workspace: { name: 'cutover', profile: 'standard' },
    projects: ids.map((id) => ({ id, path: id, runtime: 'node' })),
    projectTopology: {
      schemaVersion: 'workspace-dependency-graph.v1',
      generatedAt: '2026-10-20T00:00:00.000Z',
      nodes: ids.map((id) => ({ id, path: id })),
      edges: [],
      stats: {
        nodeCount: ids.length,
        edgeCount: 0,
        inferredEdges: 0,
        contractEdges: 0,
        manualEdges: 0,
        authoritativeEdges: 0,
        lowConfidenceEdges: 0,
        orphanCount: ids.length,
        connectedNodeCount: 0,
        density: 0,
        edgeCoverageRatio: 0,
        evidenceCoverageRatio: 0,
        hotspotCount: 0,
        hasCycle: false,
      },
    },
    source: {
      kind: 'workspace-model',
      artifact: '.workspai/workspace-model.json',
      hashAlgorithm: 'sha256',
      hash: hashCanonicalJson({ workspace: 'cutover' }),
    },
  };
}

describe('independent package production cutover', () => {
  it('only locates unambiguous declarations with a current scoped file digest', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graph-line-'));
    roots.push(root);
    const digest = (source: string) => createHash('sha256').update(source).digest('hex');
    const locate = (source: string) =>
      projectDeclarationLine(root, 'entry.ts', 'price', digest(source));
    const valid = '// const { price } = fake;\nconst { total: price } = input;\n';
    await writeFile(path.join(root, 'entry.ts'), valid);
    expect(locate(valid)).toBe(2);
    expect(locate(valid + ' ')).toBeUndefined();
    expect(projectDeclarationLine(root, '../entry.ts', 'price', digest(valid))).toBeUndefined();
    for (const source of [
      valid.repeat(2),
      valid + ' '.repeat(256 * 1024),
      '// const { price } = fake;',
    ]) {
      await writeFile(path.join(root, 'entry.ts'), source);
      expect(locate(source)).toBeUndefined();
    }
  });

  it('makes scoped declaration evidence available to task routes without polluting general searches', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graph-task-declarations-'));
    roots.push(root);
    for (const id of ['api', 'peer']) {
      await mkdir(path.join(root, id));
      await writeFile(path.join(root, id, 'package.json'), JSON.stringify({ name: id }));
      await writeFile(
        path.join(root, id, 'entry.ts'),
        [
          'const {',
          '  subtotal: calculateSubtotal,',
          '  computeDiscount,',
          '  ...metadata',
          '} = pricing;',
          '/* const { privateComment } = ignored; */',
          'const { skipped = "no, fakeName" } = other;',
        ].join('\n')
      );
    }
    const graph = freezeOwnedGraph(
      await buildWorkspaceKnowledgeGraph(options(root, ['api', 'peer']))
    );
    const labels = graph.entities.filter(({ kind }) => kind === 'symbol').map(({ label }) => label);
    expect(labels).toContainEqual(expect.stringMatching(/:calculateSubtotal$/u));
    expect(labels).not.toContainEqual(expect.stringMatching(/:privateComment$/u));
    expect(labels).not.toContainEqual(expect.stringMatching(/:fakeName$/u));
    const request = { projectId: 'api', query: 'subtotal discount', kind: 'file' as const };
    const task = searchKnowledgeGraph(graph, { ...request, matchFileSymbols: true });
    expect(task.entities).toHaveLength(1);
    expect(task.entities[0]).toMatchObject({
      projectId: 'api',
      attributes: { artifact: 'api/entry.ts' },
    });
    expect(knowledgeSearchMatchTerms(task.entities[0], request.query, graph)).toEqual([
      'subtotal',
      'discount',
    ]);
    expect(searchKnowledgeGraph(graph, request).entities).toEqual([]);
    expect(
      searchKnowledgeGraph(graph, { ...request, query: 'subtotal', matchFileSymbols: true })
        .entities
    ).toEqual([]);
    expect(searchKnowledgeGraph(graph, { ...request, matchFileSymbols: true }).entities).toEqual(
      task.entities
    );
  });

  it('builds multiple projects and workspace files using Rust without running the previous composer', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graph-primary-'));
    roots.push(root);
    for (const id of ['api', 'web']) {
      await mkdir(path.join(root, id));
      await writeFile(path.join(root, id, 'package.json'), JSON.stringify({ name: id }));
      await writeFile(
        path.join(root, id, 'index.ts'),
        'export function run() { return 1; }\nrun();\n'
      );
    }
    await writeFile(path.join(root, 'package.json'), '{"name":"workspace-root"}');
    const previous = vi.spyOn(legacy, 'buildWorkspaceKnowledgeGraph');
    const request = options(root, ['api', 'web']);
    request.projectTopology.edges.push({
      from: 'web',
      to: 'api',
      kind: 'service-dependsOn',
      source: 'contract',
      confidence: 'high',
      evidence: [{ file: 'service.contract.json' }],
    });
    const result = await buildWorkspaceKnowledgeGraph(request);
    expect(previous).not.toHaveBeenCalled();
    expect(result.source.hash).toBe(request.source.hash);
    expect(result.workspace.profile).toBe('standard');
    expect(result.providers).toHaveLength(3);
    const providerIds = new Set(result.providers.map((provider) => provider.id));
    expect(
      result.proofs
        .filter((proof) => proof.artifact.endsWith('/index.ts'))
        .every((proof) => providerIds.has(proof.provider))
    ).toBe(true);
    expect(
      result.providers.every((provider) => provider.id.endsWith(':workspai.graph.package'))
    ).toBe(true);
    const entityIds = new Set(result.entities.map((entity) => entity.id));
    const proofIds = new Set(result.proofs.map((proof) => proof.id));
    expect(entityIds.size).toBe(result.entities.length);
    expect(proofIds.size).toBe(result.proofs.length);
    expect(result.entities.map((entity) => entity.id)).toEqual(
      [...entityIds].sort((left, right) => left.localeCompare(right))
    );
    expect(result.quality.entityCount).toBe(result.entities.length);
    expect(result.quality.relationCount).toBe(result.relations.length);
    expect(result.quality.proofCount).toBe(result.proofs.length);
    expect(result.quality.entityProofCoverageRatio).toBe(
      result.entities.filter((entity) => entity.proofIds.length > 0).length / result.entities.length
    );
    expect(result.quality.relationProofCoverageRatio).toBe(
      result.relations.filter((relation) => relation.proofIds.length > 0).length /
        result.relations.length
    );
    expect(
      result.relations.every(
        (relation) => entityIds.has(relation.from) && entityIds.has(relation.to)
      )
    ).toBe(true);
    expect(
      result.relations.every((relation) => relation.proofIds.every((id) => proofIds.has(id)))
    ).toBe(true);
    expect(result.proofs.some((proof) => proof.artifact === 'api/index.ts')).toBe(true);
    expect(
      result.proofs
        .filter((proof) => proof.artifact === 'api/index.ts')
        .every((proof) => /^[a-f0-9]{64}$/u.test(proof.contentHash ?? ''))
    ).toBe(true);
    expect(result.proofs.some((proof) => proof.artifact === 'web/index.ts')).toBe(true);
    expect(
      result.diagnostics.some(
        (diagnostic) => diagnostic.code === 'GRAPH_COMPAT_SOURCE_UNBOUND_TO_MODEL'
      )
    ).toBe(false);
    expect(
      result.relations.some(
        (relation) =>
          relation.kind === 'depends-on' &&
          relation.proofIds.some((id) => id.startsWith('proof:topology:'))
      )
    ).toBe(true);
  });

  it('assigns nested Python sources and proofs only to their registered owner', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graph-primary-nested-'));
    roots.push(root);
    await mkdir(path.join(root, 'web/api'), { recursive: true });
    await writeFile(path.join(root, 'web/index.ts'), 'export function shared() { return 1; }\n');
    await writeFile(path.join(root, 'web/api/main.py'), 'def shared():\n    return 2\n');
    await writeFile(path.join(root, 'web/api/pyproject.toml'), '[project]\nname = "api"\n');
    const request = options(root, ['web', 'api']);
    request.projects[1] = { id: 'api', path: 'web/api', runtime: 'python', framework: 'fastapi' };
    request.projectTopology.nodes[1] = { id: 'api', path: 'web/api' };
    const graph = await buildWorkspaceKnowledgeGraph(request);
    const symbols = graph.entities.filter(
      (item) => item.kind === 'symbol' && item.label.includes('shared')
    );
    expect(symbols.map((item) => item.projectId).sort()).toEqual(['api', 'web']);
    const childProofs = graph.proofs.filter((proof) => proof.artifact.startsWith('web/api/'));
    expect(childProofs.length).toBeGreaterThan(0);
    expect(childProofs.every((proof) => proof.provider.startsWith('api:'))).toBe(true);
    expect(graph.source.inputs?.scopes.find((scope) => scope.id === 'web')?.fileCount).toBe(1);
    const result = searchKnowledgeGraph(graph, { query: 'shared', projectId: 'web', limit: 12 });
    expect(result.entities.some((entity) => entity.label.includes('index.ts'))).toBe(true);
    expect(result.entities.some((entity) => entity.label.includes('main.py'))).toBe(false);
  });

  it('supports an empty workspace and never silently falls back after invalid input', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graph-primary-empty-'));
    roots.push(root);
    const previous = vi.spyOn(legacy, 'buildWorkspaceKnowledgeGraph');
    const result = await buildWorkspaceKnowledgeGraph(options(root, []));
    expect(result.entities.some((entity) => entity.kind === 'workspace')).toBe(true);
    const invalid = options(root, ['api']);
    invalid.projectTopology.nodes = [];
    await expect(buildWorkspaceKnowledgeGraph(invalid)).rejects.toThrow('TOPOLOGY_ENDPOINT');
    expect(previous).not.toHaveBeenCalled();
  });

  it('keeps duplicate display names distinct by repository path and marks ambiguous topology bounded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'graph-primary-duplicate-'));
    roots.push(root);
    for (const projectPath of ['packages/a', 'packages/b', 'packages/web']) {
      await mkdir(path.join(root, projectPath), { recursive: true });
      await writeFile(path.join(root, projectPath, 'index.ts'), 'export const value = 1;\n');
    }
    const request = options(root, []);
    request.projects.push(
      { id: 'shared', path: 'packages/a' },
      { id: 'shared', path: 'packages/b' },
      { id: 'web', path: 'packages/web' }
    );
    request.projectTopology.nodes = [
      { id: 'shared', path: 'packages/a' },
      { id: 'web', path: 'packages/web' },
    ];
    request.projectTopology.edges = [
      {
        from: 'web',
        to: 'shared',
        kind: 'package-dep',
        source: 'inferred',
        confidence: 'high',
        evidence: [{ file: 'packages/web/package.json' }],
      },
    ];
    const graph = await buildWorkspaceKnowledgeGraph(request);
    const shared = graph.entities.filter(
      (entity) => entity.kind === 'project' && entity.label === 'shared'
    );
    expect(shared).toHaveLength(2);
    expect(new Set(shared.map((entity) => entity.id)).size).toBe(2);
    expect(
      graph.projectTopology.nodes.filter((node) => node.id.startsWith('shared#'))
    ).toHaveLength(2);
    expect(graph.projectTopology.edges).toHaveLength(0);
    expect(
      graph.diagnostics.some((item) => item.code === 'graph.package.ambiguous_project_ids')
    ).toBe(true);
    expect(graph.quality.completeness?.status).toBe('bounded');
    const projectIds = shared.map((entity) => entity.projectId!);
    for (const projectId of projectIds) {
      const reference = buildProjectKnowledgeGraphReference(graph, projectId, 'shared');
      expect(reference.project.name).toBe('shared');
      expect(reference.summary.entityCount).toBeGreaterThan(0);
      expect(reference.canonical.boundedQuery).toContain(`project:${projectId}`);
    }
    expect(() => buildProjectKnowledgeGraphReference(graph, 'shared')).toThrow(
      'GRAPH_PROJECT_NAME_AMBIGUOUS'
    );
  });
});
