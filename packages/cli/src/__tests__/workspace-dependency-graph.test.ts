import os from 'os';
import path from 'path';
import fsExtra from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import { buildWorkspaceModel } from '../workspace-model.js';
import {
  graphHasCycle,
  hashDependencyGraph,
  inferWorkspaceDependencyGraph,
} from '../workspace-dependency-graph.js';
import type { WorkspaceContract } from '../utils/workspace-contract.js';

const FIXED_NOW = new Date('2026-06-22T00:00:00.000Z');

function makeContract(): WorkspaceContract {
  return {
    schemaVersion: 1,
    kind: 'rapidkit.workspace.contract',
    generatedAt: FIXED_NOW.toISOString(),
    workspace: { name: 'shop' },
    projects: [
      {
        slug: 'web',
        relativePath: 'web',
        modules: [],
        ports: [],
        contracts: {
          owns: [],
          apis: [],
          publishes: [],
          consumes: ['order.created'],
          dependsOn: ['api'],
          env: ['API_URL'],
        },
      },
      {
        slug: 'api',
        relativePath: 'api',
        modules: [],
        ports: [{ name: 'http', port: 8080, protocol: 'http' }],
        contracts: {
          owns: [],
          apis: [],
          publishes: ['order.created'],
          consumes: [],
          dependsOn: [],
          env: [],
        },
      },
    ],
  };
}

describe('workspace dependency graph inference', () => {
  const tempDirs: string[] = [];

  async function makeWorkspace(): Promise<string> {
    const dir = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-graph-'));
    tempDirs.push(dir);
    await fsExtra.outputJson(path.join(dir, '.rapidkit', 'workspace.json'), {
      workspace_name: 'shop',
    });
    // api project (the dependency / producer)
    await fsExtra.outputJson(path.join(dir, 'api', 'package.json'), {
      name: '@acme/api',
      version: '1.0.0',
    });
    await fsExtra.outputFile(
      path.join(dir, 'api', 'client.ts'),
      'export const client = () => 1;\n'
    );
    // web project (the consumer) depends on api by package + cross-boundary import
    await fsExtra.outputJson(path.join(dir, 'web', 'package.json'), {
      name: '@acme/web',
      dependencies: { '@acme/api': 'workspace:*' },
    });
    await fsExtra.outputFile(
      path.join(dir, 'web', 'app.ts'),
      "import { client } from '../api/client';\nexport const run = () => client();\n"
    );
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await fsExtra.remove(dir);
    }
  });

  it('infers typed multi-source edges with evidence and stable ordering', async () => {
    const workspacePath = await makeWorkspace();
    const model = await buildWorkspaceModel({ workspacePath, now: FIXED_NOW });

    const graph = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      contract: makeContract(),
      now: FIXED_NOW,
    });

    expect(graph.schemaVersion).toBe('workspace-dependency-graph.v1');
    expect(graph.nodes.map((node) => node.id)).toEqual(['api', 'web']);

    const webToApi = graph.edges.filter((edge) => edge.from === 'web' && edge.to === 'api');
    const kinds = webToApi.map((edge) => edge.kind).sort();
    expect(kinds).toEqual([
      'code-import',
      'event-pub-sub',
      'package-dep',
      'service-dependsOn',
      'shared-resource',
    ]);

    const packageDep = webToApi.find((edge) => edge.kind === 'package-dep');
    expect(packageDep?.source).toBe('inferred');
    expect(packageDep?.confidence).toBe('high');
    expect(packageDep?.evidence[0].file).toBe('web/package.json');

    const codeImport = webToApi.find((edge) => edge.kind === 'code-import');
    expect(codeImport?.source).toBe('inferred');
    expect(codeImport?.confidence).toBe('medium');
    expect(codeImport?.evidence[0].file).toBe('web/app.ts');

    const dependsOn = webToApi.find((edge) => edge.kind === 'service-dependsOn');
    expect(dependsOn?.source).toBe('contract');

    const pubSub = webToApi.find((edge) => edge.kind === 'event-pub-sub');
    expect(pubSub?.source).toBe('contract');

    const shared = webToApi.find((edge) => edge.kind === 'shared-resource');
    expect(shared?.source).toBe('inferred');
    expect(shared?.confidence).toBe('low');

    expect(graph.stats).toMatchObject({
      nodeCount: 2,
      edgeCount: 5,
      inferredEdges: 3,
      contractEdges: 2,
      manualEdges: 0,
      authoritativeEdges: 2,
      lowConfidenceEdges: 1,
      orphanCount: 0,
      connectedNodeCount: 2,
      density: 2.5,
      edgeCoverageRatio: 1,
      evidenceCoverageRatio: 1,
      hotspotCount: 0,
      hasCycle: false,
    });
    const apiNode = graph.nodes.find((node) => node.id === 'api');
    expect(apiNode?.operationalProfile).toMatchObject({
      weight: 'high',
      verificationPriority: 'strict',
      centrality: { fanIn: 1, fanOut: 0, reach: 1, isHotspot: false },
    });
    expect(apiNode?.operationalProfile?.reasons).toContain('Change reaches 1 dependent project(s)');
    expect(graph.diagnostics?.map((diagnostic) => diagnostic.code)).toEqual([
      'graph.low_confidence_edges',
    ]);
  });

  it('diagnoses graph coverage gaps when projects exist but dependency evidence is missing', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-graph-empty-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputJson(path.join(workspacePath, '.rapidkit', 'workspace.json'), {
      workspace_name: 'isolated',
    });
    await fsExtra.outputJson(path.join(workspacePath, 'web', 'package.json'), {
      name: '@acme/web',
      version: '1.0.0',
    });
    await fsExtra.outputJson(path.join(workspacePath, 'api', 'package.json'), {
      name: '@acme/api',
      version: '1.0.0',
    });

    const model = await buildWorkspaceModel({ workspacePath, now: FIXED_NOW });
    const graph = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      now: FIXED_NOW,
    });

    expect(graph.stats).toMatchObject({
      nodeCount: 2,
      edgeCount: 0,
      orphanCount: 2,
      connectedNodeCount: 0,
      density: 0,
      edgeCoverageRatio: 0,
      evidenceCoverageRatio: 1,
      hotspotCount: 0,
      hasCycle: false,
    });
    expect(graph.nodes.every((node) => node.operationalProfile?.weight === 'low')).toBe(true);
    expect(
      graph.nodes.every((node) => node.operationalProfile?.verificationPriority === 'normal')
    ).toBe(true);
    expect(graph.diagnostics).toEqual([
      {
        code: 'graph.edges.missing',
        severity: 'warning',
        message: 'Projects were detected, but no inter-project dependency edges were found.',
        recommendation:
          'Run graph explain, add workspace contract relationships, or define manual graph overrides for operational dependencies that code imports cannot reveal.',
        nodeIds: ['api', 'web'],
      },
    ]);
  });

  it('does not report an actionable orphan warning for a single-project workspace', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-graph-singleton-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputJson(path.join(workspacePath, '.rapidkit', 'workspace.json'), {
      workspace_name: 'singleton',
    });
    await fsExtra.outputJson(path.join(workspacePath, 'api', 'package.json'), {
      name: '@acme/api',
      version: '1.0.0',
    });

    const model = await buildWorkspaceModel({ workspacePath, now: FIXED_NOW });
    const graph = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      now: FIXED_NOW,
    });

    expect(graph.stats).toMatchObject({ nodeCount: 1, edgeCount: 0, orphanCount: 1 });
    expect(graph.diagnostics ?? []).toEqual([]);
    expect(graph.nodes[0].operationalProfile?.reasons).toEqual([
      'Single-project workspace; inter-project dependency edges are not applicable',
    ]);
  });

  it('does not infer dependency edges between overlapping aggregate and nested boundaries', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-graph-overlap-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputFile(
      path.join(workspacePath, 'repo', 'shared.ts'),
      'export const shared = true;\n'
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'repo', 'index.ts'),
      "import './nodejs/src/session';\n"
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'repo', 'nodejs', 'src', 'session.ts'),
      "import { shared } from '../../shared';\nexport const session = shared;\n"
    );

    const graph = await inferWorkspaceDependencyGraph({
      workspacePath,
      model: {
        projects: [
          { name: 'aggregate', path: 'repo', runtime: 'node' },
          { name: 'node-sdk', path: 'repo/nodejs', runtime: 'node' },
        ],
      },
      now: FIXED_NOW,
    });

    expect(graph.edges).toEqual([]);
    expect(graph.stats.hasCycle).toBe(false);
  });

  it('lets a manual override win over an inferred edge of the same kind', async () => {
    const workspacePath = await makeWorkspace();
    await fsExtra.outputJson(
      path.join(workspacePath, '.workspai', 'workspace-graph.overrides.json'),
      {
        edges: [
          {
            from: 'web',
            to: 'api',
            kind: 'code-import',
            evidence: [{ file: 'docs/architecture.md', detail: 'hand-declared link' }],
          },
        ],
      }
    );

    const model = await buildWorkspaceModel({ workspacePath, now: FIXED_NOW });
    const graph = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      contract: makeContract(),
      now: FIXED_NOW,
    });

    const codeImport = graph.edges.find(
      (edge) => edge.from === 'web' && edge.to === 'api' && edge.kind === 'code-import'
    );
    expect(codeImport?.source).toBe('manual');
    expect(codeImport?.evidence.some((item) => item.file === 'docs/architecture.md')).toBe(true);
    expect(graph.stats.manualEdges).toBe(1);
  });

  it('infers Python path and Go replace dependencies through the Rust static topology operation', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-graph-static-native-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputFile(
      path.join(workspacePath, 'apps', 'python-app', 'pyproject.toml'),
      '[tool.poetry.dependencies]\nshared = { path = "../shared" }\n'
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'apps', 'go-app', 'go.mod'),
      'module example.test/go-app\n\nreplace example.test/shared => ../shared\n'
    );
    await fsExtra.outputFile(path.join(workspacePath, 'apps', 'shared', 'README.md'), 'shared\n');

    const graph = await inferWorkspaceDependencyGraph({
      workspacePath,
      model: {
        projects: [
          { name: 'python-app', path: 'apps/python-app' },
          { name: 'go-app', path: 'apps/go-app' },
          { name: 'shared', path: 'apps/shared' },
        ],
      },
      now: FIXED_NOW,
    });

    const staticEdges = graph.edges.filter((edge) => edge.kind === 'package-dep');
    expect(staticEdges).toHaveLength(2);
    expect(staticEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: 'python-app',
          to: 'shared',
          evidence: [expect.objectContaining({ file: 'apps/python-app/pyproject.toml' })],
        }),
        expect.objectContaining({
          from: 'go-app',
          to: 'shared',
          evidence: [
            expect.objectContaining({
              file: 'apps/go-app/go.mod',
              detail: 'go.mod replace ../shared',
            }),
          ],
        }),
      ])
    );
  });

  it('is deterministic: same inputs produce the same hash', async () => {
    const workspacePath = await makeWorkspace();
    const model = await buildWorkspaceModel({ workspacePath, now: FIXED_NOW });

    const first = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      contract: makeContract(),
      now: FIXED_NOW,
    });
    const second = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      contract: makeContract(),
      now: FIXED_NOW,
    });

    expect(hashDependencyGraph(first)).toBe(hashDependencyGraph(second));
  });

  it('detects directed cycles for the integrity gate', () => {
    const nodes = [
      { id: 'a', path: 'a' },
      { id: 'b', path: 'b' },
    ];
    const acyclic = [
      {
        from: 'a',
        to: 'b',
        kind: 'package-dep' as const,
        source: 'inferred' as const,
        confidence: 'high' as const,
        evidence: [],
      },
    ];
    const cyclic = [
      ...acyclic,
      {
        from: 'b',
        to: 'a',
        kind: 'package-dep' as const,
        source: 'inferred' as const,
        confidence: 'high' as const,
        evidence: [],
      },
    ];
    expect(graphHasCycle(nodes, acyclic)).toBe(false);
    expect(graphHasCycle(nodes, cyclic)).toBe(true);
  });

  it('ignores comment-only imports and reports bounded source scans', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-graph-decoy-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputFile(
      path.join(workspacePath, 'a', 'a0.ts'),
      '// import {ghost} from "../b/missing";\n'
    );
    await fsExtra.outputFile(path.join(workspacePath, 'a', 'z.ts'), 'import "../b/value";\n');
    await fsExtra.outputFile(
      path.join(workspacePath, 'b', 'value.ts'),
      'export const value = 1;\n'
    );
    const model = {
      projects: [
        { name: 'a', path: 'a', runtime: 'node', framework: 'node' },
        { name: 'b', path: 'b', runtime: 'node', framework: 'node' },
      ],
    } as never;
    const bounded = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      maxImportFilesPerProject: 1,
    });
    expect(bounded.edges.filter((edge) => edge.kind === 'code-import')).toHaveLength(0);
    expect(bounded.diagnostics?.map((item) => item.code)).toContain(
      'graph.import_scan.file-budget'
    );
    const complete = await inferWorkspaceDependencyGraph({
      workspacePath,
      model,
      maxImportFilesPerProject: 10,
    });
    expect(complete.edges.filter((edge) => edge.kind === 'code-import')).toHaveLength(1);
    expect(complete.edges.find((edge) => edge.kind === 'code-import')?.to).toBe('b');
  });
});
