import { freezeOwnedGraph } from '../graph-owned-immutability.js';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import fsExtra from 'fs-extra';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterEach, describe, expect, it } from 'vitest';

import { buildCleanGitEnv } from '../utils/git-worktree.js';

import {
  assertWorkspaceKnowledgeGraphSourceBinding,
  buildWorkspaceKnowledgeGraph,
} from './support/workspace-knowledge-graph-oracle.js';
import {
  queryKnowledgeEntities,
  queryKnowledgeEvidence,
  queryKnowledgePath,
  searchKnowledgeGraph,
} from '../workspace-knowledge-graph-query.js';
import type { WorkspaceDependencyGraph } from '../contracts/workspace-dependency-graph-contract.js';
import { buildWorkspaceKnowledgeGraphChangeOverlay } from '../workspace-knowledge-graph-change-overlay.js';
import { buildWorkspaceGraphTokenEfficiencyReport } from '../workspace-graph-token-efficiency.js';
import {
  buildWorkspaceIntelligenceBenchmark,
  writeWorkspaceIntelligenceBenchmark,
} from '../workspace-intelligence-benchmark.js';
import type { WorkspaceContract } from '../utils/workspace-contract.js';
import { buildWorkspaceModel } from '../workspace-model.js';
import { hashWorkspaceModel } from '../workspace-model-hash.js';

const NOW = new Date('2026-07-21T12:00:00.000Z');

describe('workspace knowledge graph', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const directory = tempDirs.pop();
      if (directory) await fsExtra.remove(directory);
    }
  });

  async function fixture(): Promise<string> {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-knowledge-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'platform' },
      projects: [],
    });
    await fsExtra.outputJson(path.join(root, 'api', '.workspai', 'project.json'), {
      runtime: 'node',
      framework: 'nestjs',
    });
    await fsExtra.outputJson(path.join(root, 'api', 'package.json'), {
      name: '@platform/api',
      version: '1.0.0',
      dependencies: { '@nestjs/core': '^11.0.0' },
    });
    await fsExtra.outputFile(
      path.join(root, 'api', '.env.example'),
      'DATABASE_URL=postgres://user:secret@db/app\nJWT_SECRET=never-export-this\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'test', 'health.spec.ts'),
      'router.get(\'/fixture-only\', () => {});\ntest("ok",()=>{});\n'
    );
    await fsExtra.outputJson(path.join(root, 'api', 'test', 'fixtures', 'package.json'), {
      name: '@fixture/not-production',
      dependencies: { 'fixture-only-module': '1.0.0' },
    });
    await fsExtra.outputFile(
      path.join(root, 'api', '.vscode-test', 'extensions', 'fake', 'fake.ts'),
      "router.get('/generated-only', () => {});\n"
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'graphify-out', 'generated.ts'),
      "router.get('/graph-generated-only', () => {});\n"
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', 'health.controller.ts'),
      "import { Controller, Get } from '@nestjs/common';\nimport { NestFactory } from '@nestjs/core';\nimport { healthValue } from './health.service';\nexport class HealthController {\n  @Get('/health')\n  health() { return healthValue(); }\n}\n"
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', 'health.service.ts'),
      "export function healthValue() { return 'ok'; }\n"
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', 'routes', 'users.ts'),
      'export const usersOperation = { identifier: "listUsers", handler: listUsers };\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', 'protocol', 'users.ts'),
      'export const usersContract = { operationId: "listUsers" };\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', '.rapidkit', 'vendor', 'generated.controller.ts'),
      "export class GeneratedController { @Get('/generated-copy') copy() {} }\n"
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'openapi.yaml'),
      [
        'openapi: 3.1.0',
        'info:',
        '  title: Platform API',
        '  version: 1.0.0',
        'paths:',
        '  /users:',
        '    get:',
        '      operationId: listUsers',
        '      tags: [users]',
        '      responses:',
        "        '200':",
        '          content:',
        '            application/json:',
        '              schema:',
        "                $ref: '#/components/schemas/User'",
        'components:',
        '  schemas:',
        '    User:',
        '      type: object',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'k8s', 'deployment.yaml'),
      [
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: api',
        '  namespace: production',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'docs', 'adr', 'ADR-0001-database.md'),
      '# Use PostgreSQL\n\nStatus: accepted\n'
    );
    await fsExtra.outputFile(path.join(root, 'api', 'README.md'), '# Platform API\n');
    await fsExtra.outputFile(
      path.join(root, 'api', 'schema.graphql'),
      'type Query { health: String! }\ntype User { id: ID! }\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'service.proto'),
      'syntax = "proto3";\nservice Users { rpc List (User) returns (User); }\nmessage User { string id = 1; }\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'asyncapi.yaml'),
      'asyncapi: 3.0.0\ninfo:\n  title: Platform Events\nchannels:\n  user.created: {}\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'Dockerfile'),
      'FROM node:22-alpine AS runtime\nCMD ["node", "dist/main.js"]\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'infra', 'main.tf'),
      'resource "aws_sqs_queue" "events" { name = "events" }\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'platform.tf'),
      'resource "aws_rds_cluster" "primary" { engine = "postgresql" }\n'
    );

    await fsExtra.outputJson(path.join(root, 'web', '.workspai', 'project.json'), {
      runtime: 'python',
      framework: 'fastapi',
    });
    await fsExtra.outputFile(
      path.join(root, 'web', 'pyproject.toml'),
      '[project]\nname = "platform-web"\nversion = "2.0.0"\ndependencies = ["fastapi"]\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'docker-compose.yml'),
      [
        'services:',
        '  api:',
        '    image: platform/api:latest',
        '    environment:',
        '      - API_TOKEN=compose-secret-must-not-leak',
        '    depends_on:',
        '      - db',
        '  db:',
        '    image: postgres:17',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'docker-compose.observability.yaml'),
      [
        'services:',
        '  api:',
        '    environment:',
        '      - FEATURE_FLAG',
        '  telemetry:',
        '    image: platform/telemetry:latest',
        '    depends_on:',
        '      - api',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'compose.yml'),
      ['legacy-cache:', '  image: redis:7', '  depends_on:', '    - api'].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, '.github', 'workflows', 'ci.yml'),
      'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n'
    );
    await fsExtra.outputFile(
      path.join(root, '.github', 'CODEOWNERS'),
      'api/** @platform/backend\n'
    );
    await fsExtra.outputFile(
      path.join(
        root,
        '.venv.broken',
        'lib',
        'python3.12',
        'site-packages',
        'private_recovery_package.py'
      ),
      'RECOVERY_ENVIRONMENT_SECRET = "must-never-enter-the-graph"\n'
    );
    return root;
  }

  function topology(): WorkspaceDependencyGraph {
    return {
      schemaVersion: 'workspace-dependency-graph.v1',
      generatedAt: NOW.toISOString(),
      nodes: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      edges: [
        {
          from: 'web',
          to: 'api',
          kind: 'service-dependsOn',
          source: 'contract',
          confidence: 'high',
          evidence: [
            {
              file: '.workspai/workspace.contract.json',
              detail: 'web dependsOn api',
            },
          ],
        },
      ],
      stats: {
        nodeCount: 2,
        edgeCount: 1,
        inferredEdges: 0,
        contractEdges: 1,
        manualEdges: 0,
        authoritativeEdges: 1,
        lowConfidenceEdges: 0,
        orphanCount: 0,
        connectedNodeCount: 2,
        density: 0.5,
        edgeCoverageRatio: 1,
        evidenceCoverageRatio: 1,
        hotspotCount: 0,
        hasCycle: false,
      },
    };
  }

  function modelSource() {
    return {
      kind: 'workspace-model',
      artifact: '.workspai/reports/workspace-model.json',
      hashAlgorithm: 'sha256',
      hash: 'a'.repeat(64),
    } as const;
  }

  it('preserves source evidence when another registered project is missing', async () => {
    const root = await fixture();
    const missingProject = path.join(root, 'removed-projects', 'removed');
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'removed', path: 'external/removed', absolutePath: missingProject },
        { id: 'api', path: 'api', runtime: 'node' },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    expect(graph.diagnostics.map(({ code }) => code)).not.toContain(
      'graph.provider.source-structure.failed'
    );
    expect(graph.proofs).toContainEqual(
      expect.objectContaining({
        provider: 'source-structure',
        artifact: 'api/src/health.service.ts',
      })
    );
  });

  it('retains declaration evidence late in a symbol-dense project', async () => {
    const root = await fixture();
    const denseFiles = Array.from({ length: 102 }, (_, index) =>
      fsExtra.outputFile(
        path.join(root, 'api', 'src', 'dense', `section-${index}.go`),
        'package dense\n' +
          Array.from(
            { length: 100 },
            (_, symbol) => `func Dense${index}Symbol${symbol}() {}\n`
          ).join('')
      )
    );
    const artifact = 'api/src/workflow/retry.go';
    const python = 'api/src/workflow/sessions.py';
    const members = Array.from(
      { length: 110 },
      (_, index) => `    def method_${index}(self): pass`
    );
    await Promise.all([
      ...denseFiles,
      fsExtra.outputFile(
        path.join(root, artifact),
        'package workflow\nfunc getBackoffInterval() {}\n'
      ),
      fsExtra.outputFile(
        path.join(root, python),
        ['class BaseStore:', ...members, 'class FileSessionStore(BaseStore): pass'].join('\n')
      ),
    ]);
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(graph.proofs).toContainEqual(
      expect.objectContaining({ artifact, line: 2, detail: 'function: getBackoffInterval' })
    );
    expect(graph.proofs).toContainEqual(
      expect.objectContaining({ artifact: python, line: 112, detail: 'type: FileSessionStore' })
    );
    const result = searchKnowledgeGraph(graph, {
      query: 'Find getBackoffInterval in the workflow retry implementation',
      projectId: 'api',
      minimumTermMatches: 2,
      matchFileSymbols: true,
    });
    expect(result.entities[0]?.label).toBe('getBackoffInterval');
    expect(graph.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'graph.provider.source_structure.symbol_limit_reached' })
    );
  }, 30_000);

  it('retrieves multilingual test sources without treating test fixtures as production', async () => {
    const root = await fixture();
    const cases = [
      [
        'python/src/document.py',
        'class ParcelDocument: pass',
        'python/tests/test_document.py',
        'ParcelDocument()',
        'ParcelDocument python',
      ],
      [
        'src/retry.go',
        'package retry\nfunc NewBackoffPolicy() {}',
        'src/retry_test.go',
        'package retry\nfunc TestPolicy() { NewBackoffPolicy() }',
        'BackoffPolicy go',
      ],
      [
        'src/delay.go',
        'package retry\ntype LinearDelayPolicy struct {}',
        'src/delay_test.go',
        'package retry\nvar policy *LinearDelayPolicy',
        'LinearDelayPolicy go',
      ],
      [
        'src/overrides.rs',
        'pub fn parse_overrides() {}',
        'src/tests.rs',
        'fn test_parse() { parse_overrides(); }',
        'parse_overrides rust',
      ],
      [
        'src/overrides.ts',
        'export function parseOverrides() {}',
        'tests/overrides.test.ts',
        'parseOverrides()',
        'parseOverrides typescript',
      ],
    ];
    await fsExtra.outputFile(
      path.join(root, 'api/python/pyproject.toml'),
      '[project]\nname = "parcel"\n'
    );
    for (const [source, body, test, testBody] of cases) {
      await fsExtra.outputFile(path.join(root, 'api', source), body);
      await fsExtra.outputFile(path.join(root, 'api', test), testBody);
    }
    await fsExtra.outputFile(
      path.join(root, 'api', 'tests/fixtures/fake.test.ts'),
      'parseOverrides();'
    );
    const options = {
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    };
    const graph = await buildWorkspaceKnowledgeGraph(options);
    for (const artifact of ['api/python/src/document.py', 'api/python/tests/test_document.py']) {
      expect(
        graph.entities.find((entity) => entity.label === artifact)?.attributes.packageManifests
      ).toEqual(['api/python/pyproject.toml']);
    }
    for (const [, , test, , query] of cases) {
      const result = searchKnowledgeGraph(graph, {
        query,
        projectId: 'api',
        limit: 12,
        projection: 'agent',
      });
      expect(
        result.proofs.map((proof) => proof.artifact),
        query
      ).toContain(`api/${test}`);
      expect(
        graph.entities.find((entity) => entity.label === `api/${test}`)?.attributes
      ).toMatchObject({ role: 'test', referenceSemantics: 'lexical-only' });
    }
    expect(graph.entities.some((entity) => entity.label.endsWith('fixtures/fake.test.ts'))).toBe(
      false
    );
    expect(graph.entities.some((entity) => entity.label.includes('/fixture-only'))).toBe(false);
    const cached = await buildWorkspaceKnowledgeGraph({ ...options, previousGraph: graph });
    expect(cached.entities.find((entity) => entity.label === 'api/src/tests.rs')).toEqual(
      graph.entities.find((entity) => entity.label === 'api/src/tests.rs')
    );

    for (let index = 0; index < 110; index += 1) {
      await fsExtra.outputFile(
        path.join(root, 'api', `tests/budget-${index}.test.ts`),
        'testBudget();'
      );
    }
    const bounded = await buildWorkspaceKnowledgeGraph({ ...options, sourceFilesPerProject: 100 });
    expect(
      bounded.diagnostics.some(
        (entry) => entry.code === 'graph.provider.test_source_evidence.incomplete'
      )
    ).toBe(true);
    expect(
      bounded.providers.find((provider) => provider.id === 'test-source-evidence')
        ?.inputCoverage?.[0]
    ).toMatchObject({ status: 'bounded', suppliedFiles: 100, fileBudget: 100 });
  });

  it('builds shared-entity project scope once per immutable graph', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    const dependency =
      graph.entities.find((entity) => entity.kind === 'module' && !entity.projectId) ??
      graph.entities.find((entity) => !entity.projectId)!;
    for (let index = 0; index < 250; index += 1) {
      graph.entities.push({
        ...dependency,
        id: `shared-${index}`,
        label: `shared dependency ${index}`,
      });
    }
    const relations = graph.relations;
    let reads = 0;
    Object.defineProperty(graph, 'relations', {
      get: () => {
        reads += 1;
        return relations;
      },
    });
    freezeOwnedGraph(graph);
    reads = 0;
    searchKnowledgeGraph(graph, { query: 'shared dependency', projectId: 'api' });
    expect(reads).toBeLessThan(8);
    const firstReads = reads;
    searchKnowledgeGraph(graph, { query: 'shared dependency', projectId: 'api' });
    expect(reads - firstReads).toBeLessThan(3);
  });

  it('does not report a missing test provider result for fixture-only trees', async () => {
    const root = await fixture();
    await fsExtra.remove(path.join(root, 'api/test'));
    await fsExtra.outputFile(path.join(root, 'api/tests/fixtures/fake.test.ts'), 'fakeFixture();');
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    expect(graph.providers.find((provider) => provider.id === 'test-source-evidence')?.status).toBe(
      'skipped'
    );
  });

  it.each([
    ['py', 'realCall()\nsecret = "literalSecret()"\n# commentSecret()\n"""docSecret()"""'],
    [
      'ts',
      'realCall(); const secret = "literalSecret()"; /* commentSecret() */ const template = `docSecret()`;',
    ],
    ['go', 'realCall(); secret := `literalSecret()`; // commentSecret()'],
    [
      'rs',
      'fn check<\'a>(value: &\'a str) { realCall(); let s = r##"literalSecret()"##; /* commentSecret() */ }',
    ],
  ])('keeps test literals and comments out of %s reference evidence', async (extension, source) => {
    const root = await fixture();
    const artifact = `api/tests/privacy.test.${extension}`;
    await fsExtra.outputFile(path.join(root, artifact), source);
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    const references = graph.entities.find((entity) => entity.label === artifact)?.attributes
      .referencedIdentifiers;
    expect(references).toContain('realCall');
    expect(JSON.stringify(references)).not.toMatch(/literalSecret|commentSecret|docSecret/);
  });

  it('retains file evidence when import matches exceed the agent proof budget', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    const template = graph.entities.find((entity) => entity.kind === 'file')!;
    const proof = graph.proofs[0];
    graph.entities = Array.from({ length: 12 }, (_, index) => ({
      ...template,
      id: `needle-${index}`,
      kind: index < 10 ? ('module' as const) : ('file' as const),
      label: `needle ${index}`,
      proofIds: [`proof-${index}`],
      identity: {
        ...template.identity,
        key: `candidate-${index}`,
        aliases: index < 10 ? ['needle'] : [],
      },
      attributes: { artifact: `api/needle-${index}.ts`, ...(index === 11 ? { role: 'test' } : {}) },
    }));
    graph.proofs = graph.entities.map((entity, index) => ({
      ...proof,
      id: `proof-${index}`,
      artifact: String(entity.attributes.artifact),
    }));
    graph.relations = [];
    const result = searchKnowledgeGraph(graph, {
      query: 'needle',
      projectId: 'api',
      limit: 12,
      projection: 'agent',
    });
    expect(result.entities).toHaveLength(12);
    expect(result.proofs.length).toBeLessThanOrEqual(8);
    for (const entity of result.entities.filter((entry) => entry.kind === 'file')) {
      expect(entity.proofIds).toHaveLength(1);
      expect(result.proofs.some((entry) => entry.id === entity.proofIds[0])).toBe(true);
    }
  });

  function contract(): WorkspaceContract {
    return {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      generatedAt: NOW.toISOString(),
      workspace: { name: 'platform', profile: 'enterprise' },
      projects: [
        {
          slug: 'api',
          relativePath: 'api',
          runtime: 'node',
          framework: 'nestjs',
          modules: [],
          ports: [{ name: 'http', port: 3000, protocol: 'http' }],
          contracts: {
            owns: ['users'],
            apis: [{ name: 'Contract API', basePath: '/api' }],
            publishes: ['user.created'],
            consumes: [],
            dependsOn: [],
            env: ['DATABASE_URL'],
          },
        },
        {
          slug: 'web',
          relativePath: 'web',
          runtime: 'python',
          framework: 'fastapi',
          modules: [],
          ports: [{ name: 'http', port: 8000, protocol: 'http' }],
          contracts: {
            owns: [],
            apis: [],
            publishes: [],
            consumes: ['user.created'],
            dependsOn: ['api'],
            env: [],
          },
        },
      ],
    };
  }

  it('binds identity, structural hash, and project topology to the canonical model', async () => {
    const root = await fixture();
    const model = await buildWorkspaceModel({ workspacePath: root, now: NOW });
    expect(model.graph).toBeDefined();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: {
        name: model.workspace.name,
        ...(model.workspace.profile ? { profile: model.workspace.profile } : {}),
      },
      projects: model.projects.map((project) => ({
        id: project.name,
        path: project.path,
        runtime: project.runtime,
        framework: project.framework,
      })),
      projectTopology: model.graph!,
      contract: contract(),
      now: NOW,
      source: {
        kind: 'workspace-model',
        artifact: '.workspai/reports/workspace-model.json',
        hashAlgorithm: 'sha256',
        hash: hashWorkspaceModel(model),
      },
    });

    expect(() => assertWorkspaceKnowledgeGraphSourceBinding(graph, model)).not.toThrow();

    const mismatchedTopology = structuredClone(graph);
    mismatchedTopology.projectTopology.nodes = mismatchedTopology.projectTopology.nodes.slice(1);
    expect(() => assertWorkspaceKnowledgeGraphSourceBinding(mismatchedTopology, model)).toThrow(
      'project topology does not match'
    );

    const mismatchedIdentity = structuredClone(graph);
    mismatchedIdentity.workspace.name = 'different-workspace';
    expect(() => assertWorkspaceKnowledgeGraphSourceBinding(mismatchedIdentity, model)).toThrow(
      'identity does not match'
    );
  });

  it('returns bounded proof-carrying search context without emitting the whole graph', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    const result = searchKnowledgeGraph(graph, { query: 'health endpoint', limit: 2 });

    expect(result.schemaVersion).toBe('workspace-knowledge-search.v1');
    expect(result.graphSourceHash).toBe(graph.source.hash);
    expect(result.entities.length).toBeLessThanOrEqual(2);
    expect(result.entities.some((entity) => /health/i.test(entity.label))).toBe(true);
    expect(result.proofs.length).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThan(JSON.stringify(graph).length);
  });

  it('rejects empty manifest identifiers and guarantees schema-safe entity identity text', async () => {
    const root = await fixture();
    await fsExtra.outputJson(path.join(root, 'api', 'package.json'), {
      name: '@platform/api',
      version: '1.0.0',
      dependencies: { '': '1.0.0', '  ': '2.0.0', '@nestjs/core': '^11.0.0' },
    });

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    expect(graph.entities.every((entity) => entity.label.trim().length > 0)).toBe(true);
    expect(
      graph.entities.every((entity) =>
        entity.identity.aliases.every((alias) => alias.trim().length > 0)
      )
    ).toBe(true);
    expect(
      graph.entities.some((entity) => entity.kind === 'module' && entity.label === '@nestjs/core')
    ).toBe(true);
    expect(graph.entities.some((entity) => entity.identity.key === 'dependency:npm:')).toBe(false);
  });

  it('keeps generated test hosts and fixture code out of production architecture surfaces', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    expect(graph.entities.some((entity) => /fixture-only|generated-only/.test(entity.label))).toBe(
      false
    );
    expect(graph.entities.some((entity) => entity.label === '@fixture/not-production')).toBe(false);
    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'file' && String(entity.attributes.artifact).includes('.vscode-test')
      )
    ).toBe(false);
    expect(JSON.stringify(graph)).not.toContain('graph-generated-only');
    expect(graph.entities.some((entity) => entity.kind === 'test-suite')).toBe(true);
  });

  it('maps adopted projects outside the workspace to stable portable artifact identities', async () => {
    const workspacePath = await fixture();
    const externalProject = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-external-project-')
    );
    tempDirs.push(externalProject);
    await fsExtra.outputJson(path.join(externalProject, 'package.json'), {
      name: '@platform/external-api',
    });
    await fsExtra.outputFile(
      path.join(externalProject, 'src', 'server.ts'),
      "router.get('/external-health', () => {});\n"
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'platform' },
      projects: [
        {
          id: 'external-api',
          path: path.relative(workspacePath, externalProject),
          runtime: 'node',
        },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    const artifacts = graph.proofs.map((proof) => proof.artifact);
    expect(artifacts.some((artifact) => artifact.startsWith('external/external-api/'))).toBe(true);
    expect(artifacts.every((artifact) => !artifact.split('/').includes('..'))).toBe(true);
    expect(JSON.stringify(graph)).not.toContain(externalProject);
  });

  it('models VS Code extension contributions as proof-backed semantic surfaces', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-vscode-extension-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'extensions' },
      projects: [],
    });
    await fsExtra.outputJson(path.join(root, 'extension', 'package.json'), {
      name: 'example-extension',
      main: './dist/extension.js',
      engines: { vscode: '^1.106.0' },
      contributes: {
        commands: [
          { command: 'example.openDashboard', title: 'Open Dashboard', category: 'Example' },
          { command: 'example.runDoctor', title: 'Run Doctor', category: 'Example' },
        ],
        viewsContainers: {
          activitybar: [{ id: 'example-container', title: 'Example' }],
        },
        views: {
          'example-container': [{ id: 'example-dashboard', name: 'Dashboard', type: 'webview' }],
        },
        configuration: {
          title: 'Example',
          properties: {
            'example.trace.enabled': {
              type: 'boolean',
              description: 'Enable trace evidence.',
            },
          },
        },
        chatParticipants: [{ id: 'example.agent', name: 'example', fullName: 'Example Agent' }],
      },
    });
    await fsExtra.outputJson(path.join(root, 'extension', 'contracts', 'surface.json'), {
      schemaVersion: 'example.v1',
    });
    await fsExtra.outputFile(
      path.join(root, 'extension', 'src', 'extension.ts'),
      "import surface from '../contracts/surface.json';\nexport function activate() { return surface; }\n"
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'extensions' },
      projects: [
        {
          id: 'extension',
          path: 'extension',
          runtime: 'node',
          framework: 'vscode-extension',
        },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.providers.find((provider) => provider.id === 'vscode-extension-manifest')
    ).toMatchObject({ status: 'passed' });
    expect(
      graph.entities.filter(
        (entity) => entity.kind === 'api' && entity.attributes.surface === 'vscode-command'
      )
    ).toHaveLength(2);
    expect(graph.entities.find((entity) => entity.label === 'example.openDashboard')).toMatchObject(
      { attributes: { title: 'Open Dashboard', surface: 'vscode-command' } }
    );
    expect(graph.entities.find((entity) => entity.label === 'example-dashboard')).toMatchObject({
      attributes: { surface: 'vscode-webview' },
    });
    expect(graph.entities.find((entity) => entity.label === 'example.trace.enabled')).toMatchObject(
      { kind: 'schema', attributes: { surface: 'vscode-configuration' } }
    );
    expect(graph.entities.find((entity) => entity.label === 'example.agent')).toMatchObject({
      kind: 'api',
      attributes: { surface: 'vscode-chat-participant' },
    });
    expect(
      graph.entities.find((entity) => entity.label.endsWith('contracts/surface.json'))
    ).toMatchObject({ kind: 'file' });
    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'module' &&
          entity.attributes.specifier === '../contracts/surface.json' &&
          entity.attributes.resolution === 'unresolved-local'
      )
    ).toBe(false);
  });

  it('discovers nested VS Code extension manifests inside a platform project', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-vscode-platform-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'editor-platform' },
      projects: [],
    });
    await fsExtra.outputJson(path.join(root, 'package.json'), {
      name: 'editor-platform',
      private: true,
    });
    await fsExtra.outputJson(path.join(root, 'extensions', 'git', 'package.json'), {
      name: 'builtin-git',
      engines: { vscode: '^1.100.0' },
      contributes: {
        commands: [{ command: 'git.openRepository', title: 'Open Repository' }],
      },
    });
    await fsExtra.outputJson(path.join(root, 'extensions', 'plain-node', 'package.json'), {
      name: 'plain-node-package',
    });

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'editor-platform' },
      projects: [
        {
          id: 'editor',
          path: '.',
          runtime: 'node',
          framework: 'electron',
        },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.providers.find((provider) => provider.id === 'vscode-extension-manifest')
    ).toMatchObject({ status: 'passed' });
    expect(graph.entities.find((entity) => entity.label === 'builtin-git')).toMatchObject({
      kind: 'package',
      attributes: {
        surface: 'vscode-extension',
        extensionPath: 'extensions/git',
        vscodeEngine: '^1.100.0',
      },
    });
    expect(graph.entities.find((entity) => entity.label === 'git.openRepository')).toMatchObject({
      kind: 'api',
      attributes: { surface: 'vscode-command' },
    });
    expect(
      graph.entities.some(
        (entity) =>
          entity.label === 'plain-node-package' && entity.attributes.surface === 'vscode-extension'
      )
    ).toBe(false);
    expect(
      graph.relations.some(
        (relation) =>
          graph.entities.find((entity) => entity.id === relation.from)?.label === 'editor' &&
          graph.entities.find((entity) => entity.id === relation.to)?.label === 'builtin-git' &&
          relation.kind === 'contains'
      )
    ).toBe(true);
  });

  it('models Python console scripts, resolves package imports, and excludes worked examples', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-python-project-'));
    tempDirs.push(root);
    await fsExtra.outputFile(
      path.join(root, 'app', 'pyproject.toml'),
      [
        '[build-system]',
        'build-backend = "setuptools.build_meta"',
        '[project]',
        'name = "sample-app"',
        'version = "1.0.0"',
        'requires-python = ">=3.11"',
        '[project.scripts]',
        'sample = "sample.cli:main"',
        'sample-mcp = "sample.serve:_main"',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'app', 'sample', '__init__.py'),
      'from .worker import run\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'app', 'sample', 'worker.py'),
      '# Express routes (`app.get("/", handler)`) are examples only.\ndef run(): return 1\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'app', 'worked', 'demo.py'),
      'def phantom_worked_symbol(): return 1\n'
    );
    await fsExtra.outputFile(path.join(root, 'app', 'worked', 'README.md'), '# Worked demo\n');
    await fsExtra.outputFile(
      path.join(root, 'app', 'scripts', 'python-template.ts'),
      'const generated = `\\nfrom .._jsonrpc import Client\\n`;\nexport const keep = true;\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'app', 'sample', 'generated', 'client.py'),
      'class GeneratedClient: pass\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'app', 'e2e', 'test_client.py'),
      'def phantom_e2e_symbol(): return 1\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'python' },
      projects: [{ id: 'app', path: 'app', runtime: 'python', framework: 'python' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.providers.find((provider) => provider.id === 'python-project-manifest')
    ).toMatchObject({ status: 'passed', discoveredEntities: 2, discoveredRelations: 2 });
    expect(
      graph.entities.filter(
        (entity) => entity.kind === 'api' && entity.attributes.surface === 'python-console-script'
      )
    ).toHaveLength(2);
    expect(graph.entities.find((entity) => entity.label === 'sample-mcp')).toMatchObject({
      attributes: { entrypoint: 'sample.serve:_main' },
    });
    expect(
      graph.relations.some((relation) => {
        const from = graph.entities.find((entity) => entity.id === relation.from);
        const to = graph.entities.find((entity) => entity.id === relation.to);
        return (
          relation.kind === 'imports' &&
          String(from?.label).endsWith('sample/__init__.py') &&
          String(to?.label).endsWith('sample/worker.py')
        );
      })
    ).toBe(true);
    expect(graph.entities.some((entity) => entity.kind === 'endpoint')).toBe(false);
    expect(JSON.stringify(graph)).not.toContain('phantom_worked_symbol');
    expect(JSON.stringify(graph)).not.toContain('Worked demo');
    expect(
      graph.entities
        .filter((entity) => entity.kind === 'symbol' || entity.kind === 'module')
        .some((entity) => JSON.stringify(entity).includes('phantom_e2e_symbol'))
    ).toBe(false);
    expect(
      graph.entities.find((entity) => entity.label === 'app/e2e/test_client.py')
    ).toMatchObject({ attributes: { role: 'test', referenceSemantics: 'lexical-only' } });
    expect(
      graph.entities.some(
        (entity) => entity.kind === 'module' && entity.attributes.specifier === '.._jsonrpc'
      )
    ).toBe(false);
    expect(
      graph.entities.find((entity) => String(entity.label).endsWith('sample/generated/client.py'))
    ).toMatchObject({ attributes: { language: 'python', generated: true } });
    expect(
      graph.entities.find(
        (entity) => entity.kind === 'test-suite' && entity.attributes.language === 'python'
      )
    ).toMatchObject({ attributes: { fileCount: 1, language: 'python' } });
  });

  it('uses language-aware imports and resolves project-root C/C++ includes', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-native-imports-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'native' },
      projects: [],
    });
    await fsExtra.outputFile(path.join(root, 'native', 'include', 'local.h'), '#pragma once\n');
    await fsExtra.outputFile(
      path.join(root, 'native', 'src', 'main.cc'),
      '#include "include/local.h"\nint main() { return 0; }\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'native', 'src', 'lib.rs'),
      'const TEMPLATE: &str = r#"\nimport "./ghost.js";\n"#;\nuse crate::real;\npub mod real;\n'
    );
    await fsExtra.outputFile(path.join(root, 'native', 'src', 'real.rs'), 'pub fn run() {}\n');

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'native' },
      projects: [{ id: 'native', path: 'native', runtime: 'cpp', framework: 'cpp' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.entities.some(
        (entity) => entity.kind === 'module' && entity.attributes.specifier === './ghost.js'
      )
    ).toBe(false);
    expect(
      graph.relations.some((relation) => {
        if (relation.kind !== 'imports') return false;
        const target = graph.entities.find((entity) => entity.id === relation.to);
        return String(target?.label).endsWith('native/include/local.h');
      })
    ).toBe(true);
  });

  it('extracts proof-carrying HTTP routes from Go Gin, Rust Axum, and ASP.NET source', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-http-routes-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'polyglot-http' },
      projects: [],
    });
    await fsExtra.outputFile(
      path.join(root, 'go-api', 'internal', 'server.go'),
      [
        'package server',
        '// @Router /api/v1/health/live [get]',
        'func routes(r *gin.Engine) {',
        '  r.POST("/api/v1/jobs", createJob)',
        '}',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'rust-api', 'src', 'main.rs'),
      [
        'use axum::{routing::get, Router};',
        'fn app() -> Router {',
        '  Router::new().route("/health", get(health))',
        '}',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'dotnet-api', 'src', 'Program.cs'),
      [
        'var app = builder.Build();',
        'app.MapGet("/", () => Results.Ok());',
        'app.MapHealthChecks("/health/live");',
        'app.MapGet("/api/v1/info", () => Results.Ok());',
      ].join('\n')
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'polyglot-http' },
      projects: [
        { id: 'go-api', path: 'go-api', runtime: 'go', framework: 'gin' },
        { id: 'rust-api', path: 'rust-api', runtime: 'rust', framework: 'axum' },
        { id: 'dotnet-api', path: 'dotnet-api', runtime: 'dotnet', framework: 'dotnet' },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.entities
        .filter((entity) => entity.kind === 'endpoint')
        .map((entity) => `${entity.projectId}:${entity.label}`)
        .sort()
    ).toEqual([
      'dotnet-api:GET /',
      'dotnet-api:GET /api/v1/info',
      'dotnet-api:GET /health/live',
      'go-api:GET /api/v1/health/live',
      'go-api:POST /api/v1/jobs',
      'rust-api:GET /health',
    ]);
    for (const endpoint of graph.entities.filter((entity) => entity.kind === 'endpoint')) {
      expect(endpoint.identity.key).not.toContain('\0');
      expect(endpoint.identity.key.length).toBeGreaterThan(0);
      expect(endpoint.label.trim().length).toBeGreaterThan(0);
      const proof = graph.proofs.find((candidate) => endpoint.proofIds.includes(candidate.id));
      expect(proof).toMatchObject({ provider: 'source-structure', trust: 'observed' });
      expect(proof?.line).toBeGreaterThan(0);
    }
    const rootRoute = graph.entities.find((entity) => entity.label === 'GET /');
    expect(rootRoute?.identity.key).toMatch(/^source-endpoint:dotnet-api:.+:GET:\/$/u);

    const compound = searchKnowledgeGraph(graph, {
      query: 'Where is the Axum router and health handler defined?',
      projectId: 'rust-api',
      limit: 5,
    });
    expect(compound.entities.map((entity) => entity.label)).toContain('GET /health');
    expect(compound.proofs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ artifact: 'rust-api/src/main.rs', line: 3 }),
      ])
    );

    const dotnet = searchKnowledgeGraph(graph, {
      query: 'Where is the ASP.NET health endpoint mapped?',
      projectId: 'dotnet-api',
      limit: 5,
    });
    expect(dotnet.entities[0]?.label).toBe('GET /health/live');
    expect(dotnet.entities.map((entity) => entity.label)).toContain('GET /health/live');
    expect(dotnet.proofs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ artifact: 'dotnet-api/src/Program.cs', line: 3 }),
      ])
    );
  });

  it('resolves local imports against the full fingerprint inventory beyond the extraction window', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-large-imports-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'api', 'package.json'), {
      name: '@example/large-api',
    });
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', '000-importer.ts'),
      "import { target } from './zzz-target';\nexport const value = target;\n"
    );
    await Promise.all(
      Array.from({ length: 105 }, (_, index) =>
        fsExtra.outputFile(
          path.join(root, 'api', 'src', `middle-${String(index).padStart(3, '0')}.ts`),
          `export const value${index} = ${index};\n`
        )
      )
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', 'zzz-target.ts'),
      'export const target = true;\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'large-imports' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      now: NOW,
      maxFilesPerProject: 100,
      source: modelSource(),
    });

    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'module' &&
          entity.attributes.specifier === './zzz-target' &&
          entity.attributes.resolution === 'unresolved-local'
      )
    ).toBe(false);
    expect(
      graph.relations.some((relation) => {
        if (relation.kind !== 'imports') return false;
        const target = graph.entities.find((entity) => entity.id === relation.to);
        return String(target?.label).endsWith('src/zzz-target.ts');
      })
    ).toBe(true);
  });

  it('keeps the complete project inventory when adaptive deep providers are bounded', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-adaptive-inventory-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'platform', 'package.json'), {
      name: '@example/platform',
      workspaces: ['apps/*'],
    });
    await Promise.all(
      Array.from({ length: 140 }, (_, index) =>
        fsExtra.outputFile(
          path.join(
            root,
            'platform',
            'apps',
            index % 2 === 0 ? 'api' : 'worker',
            'src',
            `unit-${String(index).padStart(3, '0')}.ts`
          ),
          `export const unit${index} = ${index};\n`
        )
      )
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'adaptive-inventory' },
      projects: [
        { id: 'platform', path: 'platform', runtime: 'node', framework: 'node', kind: 'platform' },
      ],
      projectTopology: topology(),
      now: NOW,
      maxFilesPerProject: 100,
      semanticFilesPerProject: 100,
      sourceFilesPerProject: 100,
      source: modelSource(),
    });

    const scope = graph.source.inputs?.scopes.find(
      (candidate) => candidate.kind === 'project' && candidate.id === 'platform'
    );
    expect(scope).toMatchObject({
      fileCount: 141,
      eligibleFileCount: 141,
      eligibleFileCountExact: true,
      inventoryMode: 'complete',
      truncated: false,
    });
    expect(scope?.selection).toMatchObject({
      strategy: 'component-language-round-robin-v1',
      semanticFileCount: 100,
      deepFileCount: 100,
      sourceExtractionFileBudget: 100,
    });
    const language = graph.entities.find(
      (entity) => entity.kind === 'language' && entity.attributes.language === 'typescript'
    );
    expect(language?.attributes.fileCount).toBe(140);
    const sourceCoverage = graph.providers.find((provider) => provider.id === 'source-structure')
      ?.inputCoverage?.[0];
    expect(sourceCoverage).toMatchObject({
      tier: 'adaptive-deep',
      status: 'bounded',
      eligibleFiles: 141,
      suppliedFiles: 100,
      fileBudget: 100,
      selectionStrategy: 'component-language-round-robin-v1',
    });
    const extractedFiles = graph.entities
      .filter((entity) => entity.kind === 'file')
      .map((entity) => String(entity.attributes.artifact));
    expect(extractedFiles.some((artifact) => artifact.includes('/apps/api/'))).toBe(true);
    expect(extractedFiles.some((artifact) => artifact.includes('/apps/worker/'))).toBe(true);
    expect(graph.quality.completeness).toMatchObject({
      status: 'bounded',
      inventory: { boundedScopes: 0, eligibleFileCountExact: true },
      providers: { bounded: expect.any(Number), failed: 0 },
    });
  });

  it('uses an explicit emergency inventory bound without silently claiming completeness', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-emergency-inventory-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'api', 'package.json'), { name: 'api' });
    await Promise.all(
      Array.from({ length: 130 }, (_, index) =>
        fsExtra.outputFile(
          path.join(root, 'api', 'src', `module-${String(index).padStart(3, '0')}.ts`),
          `export const module${index} = ${index};\n`
        )
      )
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'emergency-inventory' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      now: NOW,
      inventoryFileLimitPerProject: 100,
      source: modelSource(),
    });

    const scope = graph.source.inputs?.scopes.find(
      (candidate) => candidate.kind === 'project' && candidate.id === 'api'
    );
    expect(scope).toMatchObject({
      fileCount: 100,
      eligibleFileCount: 101,
      eligibleFileCountExact: false,
      inventoryMode: 'emergency-bounded',
      truncated: true,
    });
    expect(graph.quality.completeness?.inventory).toMatchObject({
      boundedScopes: 1,
      eligibleFileCountExact: false,
    });
    expect(
      graph.diagnostics.some(
        (diagnostic) => diagnostic.code === 'graph.input.project_file_limit_reached'
      )
    ).toBe(true);
  });

  it('inventories systems languages and compiler DSLs without unsafe generic parsing', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-language-inventory-'));
    tempDirs.push(root);
    const projectRoot = path.join(root, 'compiler');
    const languageFiles: Record<string, string> = {
      'frontend/lowering.f90': 'subroutine lower()\nend subroutine lower\n',
      'ir/pipeline.ll': 'define i32 @main() { ret i32 0 }\n',
      'dialects/ops.mlir': 'module {}\n',
      'targets/instructions.td': 'def Instruction;\n',
      'runtime/startup.S': '.text\n',
      'bindings/api.mm': '@interface Api\n@end\n',
      'shaders/pass.hlsl': 'float4 main() : SV_Target { return 0; }\n',
    };
    await Promise.all(
      Object.entries(languageFiles).map(([relative, contents]) =>
        fsExtra.outputFile(path.join(projectRoot, relative), contents)
      )
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'language-inventory' },
      projects: [{ id: 'compiler', path: 'compiler', runtime: 'cpp', framework: 'cpp' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    const counts = Object.fromEntries(
      graph.entities
        .filter((entity) => entity.kind === 'language')
        .map((entity) => [String(entity.attributes.language), entity.attributes.fileCount])
    );
    expect(counts).toMatchObject({
      fortran: 1,
      'llvm-ir': 1,
      mlir: 1,
      tablegen: 1,
      assembly: 1,
      'objective-cpp': 1,
      hlsl: 1,
    });
    expect(graph.providers.find((provider) => provider.id === 'source-structure')?.status).toBe(
      'skipped'
    );
  });

  it('rejects tracked files replaced by worktree symlinks before provider reads', async () => {
    if (process.platform === 'win32') return;
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-git-symlink-inventory-'));
    const outsideRoot = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-git-symlink-target-')
    );
    tempDirs.push(root, outsideRoot);
    const projectRoot = path.join(root, 'api');
    const trackedPath = path.join(projectRoot, 'src', 'tracked.ts');
    const outsidePath = path.join(outsideRoot, 'outside.ts');
    await fsExtra.outputJson(path.join(projectRoot, 'package.json'), { name: 'api' });
    await fsExtra.outputFile(trackedPath, 'export const safe = true;\n');
    await fsExtra.outputFile(outsidePath, 'export const must_not_escape_project = true;\n');
    execFileSync('git', ['init'], {
      cwd: projectRoot,
      env: buildCleanGitEnv(),
      stdio: 'ignore',
    });
    execFileSync('git', ['add', 'package.json', 'src/tracked.ts'], {
      cwd: projectRoot,
      env: buildCleanGitEnv(),
      stdio: 'ignore',
    });
    await fsExtra.remove(trackedPath);
    await fsExtra.symlink(outsidePath, trackedPath);

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'git-symlink-inventory' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    const scope = graph.source.inputs?.scopes.find(
      (candidate) => candidate.kind === 'project' && candidate.id === 'api'
    );
    expect(scope).toMatchObject({ fileCount: 1, eligibleFileCount: 1, truncated: false });
    expect(JSON.stringify(graph)).not.toContain('must_not_escape_project');
    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'file' && String(entity.attributes.artifact).endsWith('/src/tracked.ts')
      )
    ).toBe(false);
  });

  it('binds only unambiguous calls to locally imported source symbols', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-symbol-binding-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'service', 'package.json'), { name: 'service' });
    await fsExtra.outputFile(
      path.join(root, 'service', 'src', 'handler.ts'),
      "import { loadUser } from './users';\nexport function handler() { return loadUser(); }\n"
    );
    await fsExtra.outputFile(
      path.join(root, 'service', 'src', 'users.ts'),
      'export function loadUser() { return { id: 1 }; }\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'symbol-binding' },
      projects: [{ id: 'service', path: 'service', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    const call = graph.relations.find((relation) => relation.kind === 'calls');
    expect(call).toBeDefined();
    expect(graph.entities.find((entity) => entity.id === call?.to)?.label).toBe('loadUser');
    expect(call?.trust).toBe('observed');
    expect(call?.confidence).toBe('medium');
    expect(call?.proofIds.length).toBeGreaterThan(0);
  });

  it('indexes flat destructured local names as source discovery evidence', async () => {
    const root = await fixture();
    const artifact = 'api/src/copy.tsx';
    const localizedName = '\u0632\u0628\u0627\u0646';
    await fsExtra.outputFile(
      path.join(root, artifact),
      [
        'const example = `',
        '  const { templateLiteral } = source;',
        '`;',
        '/*',
        '  const { commentedOut } = source;',
        '*/',
        'const exampleWithContinuation = "\\',
        '  const { stringLiteral } = source;";',
        'const { defaultValue = "one, commaSeparatedText, two" } = copy;',
        'const {',
        `  language: ${localizedName},`,
        '  flags,',
        '  ...metadata,',
        '} = copy;',
        'flags();',
      ].join('\n')
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    const localBindings = graph.entities.filter(
      (entity) => entity.attributes.symbolKind === 'destructured-binding'
    );
    expect(localBindings.map((entity) => entity.label).sort()).toEqual([
      'flags',
      'metadata',
      localizedName,
    ]);
    const proofs = new Map(graph.proofs.map((proof) => [proof.id, proof]));
    for (const binding of localBindings) {
      expect(proofs.get(binding.proofIds[0])).toMatchObject({ artifact, line: 10 });
      expect(graph.relations.some(({ to, kind }) => to === binding.id && kind === 'calls')).toBe(
        false
      );
    }
  });

  it('records ambiguous call findings separately for each owning project', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-scoped-binding-'));
    tempDirs.push(root);
    for (const name of ['first', 'second']) {
      await fsExtra.outputJson(path.join(root, name, 'package.json'), { name });
      for (const file of ['left.ts', 'right.ts']) {
        await fsExtra.outputFile(
          path.join(root, name, 'src', file),
          'export function loadRecord() { return 1; }\n'
        );
      }
      await fsExtra.outputFile(
        path.join(root, name, 'src/handler.ts'),
        "import * as left from './left';\nimport * as right from './right';\nexport function handler() { return left.loadRecord() + right.loadRecord(); }\n"
      );
    }
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'scoped-binding' },
      projects: ['first', 'second'].map((id) => ({
        id,
        path: id,
        runtime: 'node',
        framework: 'node',
      })),
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    const findings = graph.diagnostics.filter(
      (entry) => entry.code === 'graph.provider.source_symbol_binding.ambiguous_calls'
    );
    expect(findings).toHaveLength(2);
    const owners = findings.map((finding) => {
      expect(finding.entityIds).toHaveLength(1);
      expect(finding.message).toMatch(/^2 call site/);
      return graph.entities.find((entity) => entity.id === finding.entityIds![0])?.projectId;
    });
    expect(owners.sort()).toEqual(['first', 'second']);
  });

  it('parses Python, Cargo, and Maven dependencies without manifest metadata pollution', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-polyglot-manifests-'));
    tempDirs.push(root);
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'python', 'pyproject.toml'),
      [
        '[build-system]',
        'requires = ["setuptools>=70"]',
        'build-backend = "setuptools.build_meta"',
        '[project]',
        'name = "python-sdk"',
        'version = "1.0.0"',
        'authors = [{name = "Example"}]',
        'dependencies = ["httpx>=0.24", "pydantic[email]>=2"]',
        '[project.urls]',
        'Homepage = "https://example.test"',
        '[project.optional-dependencies]',
        'telemetry = ["opentelemetry-api>=1"]',
        '[dependency-groups]',
        'dev = ["pytest>=8"]',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'rust', 'Cargo.toml'),
      [
        '[package]',
        'name = "rust-sdk"',
        'version = "1.0.0"',
        'edition = "2024"',
        'rust-version = "1.85"',
        '[dependencies]',
        'tokio = { version = "1" }',
        'serde_json = "1"',
        '[dev-dependencies]',
        'tempfile = "3"',
        '[[test]]',
        'name = "integration"',
        'required-features = ["test-support"]',
        "[target.'cfg(windows)'.dependencies]",
        'windows-sys = "0.59"',
      ].join('\n')
    );
    await fsExtra.outputJson(path.join(root, 'sdk', 'node', 'package.json'), {
      name: '@example/node-sdk',
      version: '1.0.0',
      main: './dist/index.js',
      types: './dist/index.d.ts',
      exports: { '.': './dist/index.js', './extension': './dist/extension.js' },
      engines: { node: '>=20' },
      dependencies: { zod: '^4' },
    });
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'go', 'go.mod'),
      'module example.test/go-sdk\n\ngo 1.24\n\nrequire example.test/dependency v1.0.0\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'dotnet', 'DotnetSdk.csproj'),
      '<Project><PropertyGroup><TargetFrameworks>net8.0;net10.0</TargetFrameworks><RootNamespace>Example.SDK</RootNamespace><Version>1.0.0</Version></PropertyGroup></Project>'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'java', 'pom.xml'),
      [
        '<project>',
        '<artifactId>java-sdk</artifactId><version>1.0.0</version>',
        '<dependencies>',
        '<dependency><groupId>com.fasterxml.jackson.core</groupId><artifactId>jackson-databind</artifactId></dependency>',
        '<dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId></dependency>',
        '</dependencies>',
        '<build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId></plugin></plugins></build>',
        '</project>',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'node', 'index.ts'),
      'export const createClient = () => ({});\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'go', 'client.go'),
      'package sdk\ntype Client struct{}\nfunc NewClient() *Client { return &Client{} }\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'go', 'test', 'client_test.go'),
      'package sdk\nfunc TestClient(t *testing.T) {}\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'rust', 'src', 'lib.rs'),
      'pub struct Client;\npub async fn connect() {}\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'java', 'src', 'Client.java'),
      'public class Client {\n  public String send(String value) { return value; }\n}\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'dotnet', 'Client.cs'),
      'public class Client {\n  public async Task SendAsync() { await Task.CompletedTask; }\n}\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'python', 'generated', 'rpc.py'),
      '# Generated from: api.schema.json\nclass SessionStartEvent: pass\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'go', 'generated', 'rpc.go'),
      '// Code generated by scripts/codegen/go.ts; DO NOT EDIT.\npackage generated\ntype SessionStartEvent struct{}\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'sdk', 'dotnet', 'generated.h'),
      '// This file is autogenerated from:\n// templates/generated.h.in\nstruct GeneratedHeader {};\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'polyglot' },
      projects: [
        {
          id: 'sdk',
          path: 'sdk',
          runtime: 'dotnet',
          runtimeCandidates: ['dotnet', 'go', 'java', 'node', 'python', 'rust'],
          framework: 'dotnet',
        },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });
    const packages = graph.entities.filter((entity) => entity.kind === 'package');
    expect(
      packages.find((entity) => entity.label === 'python-sdk')?.attributes.dependencies
    ).toEqual(['httpx', 'opentelemetry-api', 'pydantic', 'pytest']);
    expect(JSON.stringify(packages.find((entity) => entity.label === 'python-sdk'))).not.toContain(
      'Homepage'
    );
    expect(packages.find((entity) => entity.label === 'rust-sdk')?.attributes.dependencies).toEqual(
      ['serde_json', 'tempfile', 'tokio', 'windows-sys']
    );
    expect(packages.find((entity) => entity.label === 'rust-sdk')?.attributes).toMatchObject({
      edition: '2024',
      rustVersion: '1.85',
    });
    expect(packages.find((entity) => entity.label === 'java-sdk')?.attributes.dependencies).toEqual(
      ['com.fasterxml.jackson.core:jackson-databind', 'org.junit.jupiter:junit-jupiter']
    );
    expect(
      packages.find((entity) => entity.label === '@example/node-sdk')?.attributes
    ).toMatchObject({
      entrypoints: ['./dist/index.js', './dist/index.d.ts'],
      exports: ['.', './extension'],
      runtimeConstraints: ['node:>=20'],
    });
    expect(
      packages.find((entity) => entity.label === 'example.test/go-sdk')?.attributes
    ).toMatchObject({
      goVersion: '1.24',
    });
    expect(packages.find((entity) => entity.label === 'DotnetSdk')?.attributes).toMatchObject({
      targetFrameworks: ['net8.0', 'net10.0'],
      rootNamespace: 'Example.SDK',
    });
    const symbols = graph.entities
      .filter((entity) => entity.kind === 'symbol')
      .map((entity) => entity.label);
    expect(symbols).toEqual(
      expect.arrayContaining([
        'createClient',
        'Client',
        'NewClient',
        'connect',
        'send',
        'SendAsync',
      ])
    );
    expect(
      graph.entities.find(
        (entity) => entity.kind === 'test-suite' && entity.attributes.language === 'go'
      )
    ).toMatchObject({ attributes: { fileCount: 1, language: 'go' } });
    expect(graph.entities.filter((entity) => entity.kind === 'runtime-unit')).toHaveLength(6);
    expect(
      graph.entities.find(
        (entity) =>
          entity.kind === 'lifecycle-stage' &&
          entity.attributes.runtime === 'rust' &&
          entity.attributes.stage === 'init'
      )
    ).toMatchObject({ attributes: { command: 'cargo fetch', stage: 'init' } });
    expect(graph.entities.find((entity) => entity.kind === 'protocol')).toMatchObject({
      label: 'SessionStartEvent',
      attributes: { languages: ['go', 'python'], implementationCount: 2 },
    });
    expect(
      graph.relations.filter((relation) => relation.kind === 'implements-protocol')
    ).toHaveLength(2);
    expect(graph.relations.some((relation) => relation.kind === 'equivalent-to')).toBe(true);
    expect(graph.relations.some((relation) => relation.kind === 'generated-from')).toBe(true);
    expect(graph.entities.some((entity) => entity.label.length === 0)).toBe(false);
    expect(
      graph.entities.find(
        (entity) =>
          entity.kind === 'schema' &&
          entity.attributes.sourceReference === 'templates/generated.h.in'
      )
    ).toMatchObject({ label: 'generated.h.in' });
  });

  it('resolves Cargo workspace package metadata and publishes the Rust toolchain contract', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-cargo-workspace-'));
    tempDirs.push(root);
    await fsExtra.outputFile(
      path.join(root, 'Cargo.toml'),
      [
        '[workspace]',
        'members = ["crates/editor"]',
        '[workspace.package]',
        'version = "2.0.0"',
        'edition = "2024"',
        'rust-version = "1.90"',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'crates', 'editor', 'Cargo.toml'),
      [
        '[package]',
        'name = "editor"',
        'version.workspace = true',
        'edition.workspace = true',
        'rust-version = { workspace = true }',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'rust-toolchain.toml'),
      [
        '[toolchain]',
        'channel = "1.90.0"',
        'profile = "minimal"',
        'components = ["clippy", "rustfmt"]',
        'targets = ["wasm32-wasip2", "x86_64-unknown-linux-musl"]',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'crates', 'editor', 'src', 'editor.rs'),
      'pub struct Editor;\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'editor' },
      projects: [{ id: 'editor', path: '.', runtime: 'rust', framework: 'rust' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.entities.find((entity) => entity.kind === 'package' && entity.label === 'editor')
        ?.attributes
    ).toMatchObject({ version: '2.0.0', edition: '2024', rustVersion: '1.90' });
    const rust = graph.entities.find(
      (entity) => entity.kind === 'language' && entity.attributes.language === 'rust'
    );
    expect(rust?.attributes).toMatchObject({
      toolchainChannel: '1.90.0',
      toolchainProfile: 'minimal',
      toolchainComponents: ['clippy', 'rustfmt'],
      toolchainTargets: ['wasm32-wasip2', 'x86_64-unknown-linux-musl'],
    });
    expect(
      rust?.proofIds.some((proofId) =>
        graph.proofs.some(
          (proof) => proof.id === proofId && proof.artifact.endsWith('rust-toolchain.toml')
        )
      )
    ).toBe(true);
    expect(
      graph.providers.find((provider) => provider.id === 'source-language-inventory')?.version
    ).toBe('1.2.1');
  });

  it('keeps deep Go workspace manifests and membership beyond the ordinary file budget', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-go-workspace-graph-'));
    tempDirs.push(root);
    await Promise.all(
      Array.from({ length: 140 }, (_, index) =>
        fsExtra.outputFile(
          path.join(root, `source-${String(index).padStart(3, '0')}.go`),
          'package root\n'
        )
      )
    );
    await fsExtra.outputFile(
      path.join(root, 'go.work'),
      ['go 1.24', 'use (', '  .', '  ./staging/alpha', '  ./staging/beta', ')'].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'go.mod'),
      [
        'module example.com/platform',
        'go 1.24',
        'require (',
        '  example.com/alpha v0.0.0',
        '  example.com/beta v0.0.0',
        ')',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'staging', 'alpha', 'go.mod'),
      'module example.com/alpha\ngo 1.24\nrequire example.com/beta v0.0.0\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'staging', 'beta', 'go.mod'),
      'module example.com/beta\ngo 1.24\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'go-platform' },
      projects: [{ id: 'platform', path: '.', runtime: 'go', framework: 'go', kind: 'platform' }],
      projectTopology: topology(),
      maxFilesPerProject: 100,
      now: NOW,
      source: modelSource(),
    });

    const packages = graph.entities.filter(
      (entity) => entity.kind === 'package' && entity.attributes.ecosystem === 'go'
    );
    expect(packages.map((entity) => entity.label).sort()).toEqual([
      'example.com/alpha',
      'example.com/beta',
      'example.com/platform',
    ]);
    const workspaceEntity = graph.entities.find(
      (entity) => entity.kind === 'module' && entity.identity.aliases.includes('go.work')
    );
    expect(workspaceEntity?.attributes).toMatchObject({
      ecosystem: 'go',
      members: ['.', './staging/alpha', './staging/beta'],
    });
    expect(
      graph.relations.filter(
        (relation) =>
          relation.from === workspaceEntity?.id &&
          packages.some((candidate) => candidate.id === relation.to) &&
          relation.kind === 'contains'
      )
    ).toHaveLength(3);
    const rootPackage = packages.find((entity) => entity.label === 'example.com/platform');
    const localDependencyTargets = graph.relations
      .filter((relation) => relation.from === rootPackage?.id && relation.kind === 'depends-on')
      .map((relation) => packages.find((candidate) => candidate.id === relation.to)?.label)
      .filter(Boolean)
      .sort();
    expect(localDependencyTargets).toEqual(['example.com/alpha', 'example.com/beta']);
    expect(
      graph.proofs.some(
        (proof) =>
          (proof.artifact === 'go.work' || proof.artifact.endsWith('/go.work')) &&
          proof.pointer === '/use'
      )
    ).toBe(true);
  });

  it('models language roles, local Cargo dependencies, and Deno Rust-JS bridges', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-deno-bridge-'));
    tempDirs.push(root);
    await fsExtra.outputFile(
      path.join(root, 'Cargo.toml'),
      [
        '[package]',
        'name = "deno-app"',
        'version = "1.0.0"',
        '[dependencies]',
        'deno_core.workspace = true',
        'serde.workspace = true',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'libs', 'core', 'Cargo.toml'),
      ['[package]', 'name = "deno_core"', 'version = "1.0.0"'].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'libs', 'core', 'src', 'lib.rs'),
      'pub struct JsRuntime;\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'ext', 'cron', 'lib.rs'),
      [
        'deno_core::extension!(deno_cron,',
        '  ops = [op_cron_next],',
        '  lazy_loaded_js = ["01_cron.ts"],',
        ');',
        '#[op2]',
        'fn op_cron_next() -> bool { true }',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'ext', 'cron', '01_cron.ts'),
      'export const next = () => core.ops.op_cron_next();\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'tests', 'ffi', 'fixture.c'),
      'int fixture(void) { return 1; }\n'
    );
    await fsExtra.outputJson(path.join(root, 'tests', 'specs', 'fixture', 'package.json'), {
      name: 'not-a-runtime-unit',
      scripts: { test: 'false' },
    });

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'deno' },
      projects: [
        {
          id: 'deno',
          path: '.',
          runtime: 'rust',
          runtimeCandidates: ['rust', 'deno', 'node', 'c'],
          framework: 'rust',
        },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.entities.find(
        (entity) => entity.kind === 'language' && entity.attributes.language === 'c'
      )
    ).toMatchObject({ attributes: { productionFileCount: 0, testFileCount: 1 } });
    expect(
      graph.relations.filter((relation) => relation.kind === 'uses-language')
    ).not.toHaveLength(0);
    const packages = new Map(
      graph.entities
        .filter((entity) => entity.kind === 'package')
        .map((entity) => [entity.label, entity])
    );
    expect(packages.get('deno-app')?.attributes.dependencies).toEqual(['deno_core', 'serde']);
    expect(
      graph.relations.some(
        (relation) =>
          relation.kind === 'depends-on' &&
          relation.from === packages.get('deno-app')?.id &&
          relation.to === packages.get('deno_core')?.id
      )
    ).toBe(true);
    const protocolDeclaration = graph.entities.find(
      (entity) => entity.kind === 'file' && entity.label.endsWith('src/protocol/users.ts')
    );
    expect(
      graph.relations.some(
        (relation) => relation.kind === 'implements' && relation.from === protocolDeclaration?.id
      )
    ).toBe(false);
    expect(graph.entities.some((entity) => entity.label === 'deno_core.workspace')).toBe(false);
    const bridge = graph.entities.find(
      (entity) => entity.kind === 'protocol' && entity.label.includes('deno_cron Rust JavaScript')
    );
    const operation = graph.entities.find(
      (entity) => entity.kind === 'symbol' && entity.label === 'op_cron_next'
    );
    const script = graph.entities.find(
      (entity) => entity.kind === 'file' && entity.label.endsWith('ext/cron/01_cron.ts')
    );
    expect(bridge).toMatchObject({
      attributes: { mechanism: 'deno_core::extension!' },
    });
    expect(
      graph.relations.some(
        (relation) =>
          relation.kind === 'calls' && relation.from === script?.id && relation.to === operation?.id
      )
    ).toBe(true);
    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'runtime-unit' &&
          String(entity.attributes.manifest).includes('not-a-runtime-unit')
      )
    ).toBe(false);
    const architectureSearch = searchKnowledgeGraph(graph, {
      query: 'language binding core dependency',
      projectId: 'deno',
      limit: 5,
    });
    expect(architectureSearch.entities.map((entity) => entity.kind)).toEqual(
      expect.arrayContaining(['language', 'package', 'protocol'])
    );
  });

  it('does not classify unrelated Rust extension macros as Deno runtime bridges', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-rust-extension-macro-'));
    tempDirs.push(root);
    await fsExtra.outputFile(
      path.join(root, 'Cargo.toml'),
      ['[package]', 'name = "editor-extension"', 'version = "1.0.0"'].join('\n')
    );
    await fsExtra.outputFile(
      path.join(root, 'src', 'lib.rs'),
      [
        'const AUTOGEN_HEADERS: [&str; 1] = ["Code generated by"];',
        'zed::register_extension!(EditorExtension);',
      ].join('\n')
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'editor' },
      projects: [
        {
          id: 'editor',
          path: '.',
          runtime: 'rust',
          runtimeCandidates: ['unknown', 'rust'],
          framework: 'rust',
        },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.providers.find((provider) => provider.id === 'runtime-bridge-semantics')
    ).toMatchObject({ status: 'skipped', diagnostics: [] });
    expect(graph.providers.find((provider) => provider.id === 'polyglot-semantics')).toMatchObject({
      status: 'skipped',
      diagnostics: [],
    });
    expect(
      graph.entities.some(
        (entity) => entity.kind === 'protocol' && entity.attributes.runtimeBridge === 'deno-core'
      )
    ).toBe(false);
    expect(
      graph.diagnostics.some(
        (diagnostic) => diagnostic.code === 'graph.knowledge.empty_label_normalized'
      )
    ).toBe(false);
    expect(
      graph.entities.some(
        (entity) => entity.kind === 'schema' && entity.attributes.discoveredFromGeneratedHeader
      )
    ).toBe(false);
  });

  it('keeps same-name monorepo packages distinct by portable manifest boundary', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-package-boundary-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'package.json'), {
      name: 'shared-name',
      private: true,
      dependencies: { turbo: '^2.0.0' },
    });
    await fsExtra.outputJson(path.join(root, 'packages', 'cli', 'package.json'), {
      name: 'shared-name',
      version: '1.0.0',
      bin: { shared: './bin/shared.js' },
    });
    await fsExtra.outputFile(
      path.join(root, 'packages', 'cli', 'src', 'index.mts'),
      "import { helper } from './helper.js';\nexport { helper };\n"
    );
    await fsExtra.outputFile(
      path.join(root, 'packages', 'cli', 'src', 'helper.ts'),
      'export const helper = true;\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'monorepo' },
      projects: [{ id: 'monorepo', path: '.', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    const packages = graph.entities.filter(
      (entity) => entity.kind === 'package' && entity.label === 'shared-name'
    );
    expect(packages).toHaveLength(2);
    expect(packages.map((entity) => entity.attributes.manifest).sort()).toEqual([
      'package.json',
      'packages/cli/package.json',
    ]);
    expect(
      graph.diagnostics.some(
        (diagnostic) => diagnostic.code === 'graph.knowledge.attribute_conflict'
      )
    ).toBe(false);
    const indexModule = graph.entities.find(
      (entity) => entity.kind === 'file' && entity.label.endsWith('/src/index.mts')
    );
    const helperModule = graph.entities.find(
      (entity) => entity.kind === 'file' && entity.label.endsWith('/src/helper.ts')
    );
    expect(
      graph.relations.some(
        (relation) =>
          relation.kind === 'imports' &&
          relation.from === indexModule?.id &&
          relation.to === helperModule?.id
      )
    ).toBe(true);
  });

  it('weights meaningful rare terms above natural-language stopwords', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    for (let index = 0; index < 40; index += 1) {
      graph.entities.push({
        id: `synthetic-check-${index}`,
        kind: 'symbol',
        label: `check-windows-${index}`,
        identity: {
          key: `symbol:check-windows-${index}`,
          scope: 'workspace',
          aliases: [],
          fingerprint: `check-${index}`,
        },
        attributes: {},
        proofIds: [],
      });
    }
    graph.entities.push({
      id: 'synthetic-user-authentication',
      kind: 'symbol',
      label: 'User authentication',
      identity: {
        key: 'symbol:user-authentication',
        scope: 'workspace',
        aliases: ['authenticate user'],
        fingerprint: 'user-authentication',
      },
      attributes: {},
      proofIds: [],
    });

    const result = searchKnowledgeGraph(graph, {
      query: 'how do we check who a user is',
      limit: 5,
    });

    expect(result.entities[0]?.label).toMatch(/user/i);
    expect(
      result.entities.filter((entity) => entity.label.startsWith('check-windows')).length
    ).toBe(0);
  });

  it('keeps named subjects ahead of generic relationship matches', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push(
      {
        id: 'synthetic-generic-application-connection',
        kind: 'file',
        label: 'application/connection.ts',
        projectId: 'api',
        identity: {
          key: 'file:api:application/connection.ts',
          scope: 'project',
          aliases: [],
          fingerprint: 'generic-application-connection',
        },
        attributes: {},
        proofIds: [],
      },
      {
        id: 'synthetic-zephyr-gate-bridge',
        kind: 'module',
        label: 'ZephyrGate connection bridge',
        projectId: 'api',
        identity: {
          key: 'module:api:zephyr-gate-bridge',
          scope: 'project',
          aliases: [],
          fingerprint: 'zephyr-gate-bridge',
        },
        attributes: {},
        proofIds: [],
      }
    );

    const result = searchKnowledgeGraph(graph, {
      query: 'How does ZephyrGate connect to the application?',
      limit: 5,
    });

    expect(result.entities[0]?.id).toBe('synthetic-zephyr-gate-bridge');
    expect(
      result.entities.some((entity) => entity.id === 'synthetic-generic-application-connection')
    ).toBe(false);
  });

  it('does not confuse authentication with authorship while retaining auth identifiers', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities = ['authoredMetadata', 'authorName', 'authMiddleware', 'authorization'].map(
      (label) => ({
        id: label,
        kind: 'symbol',
        label,
        projectId: 'api',
        identity: { key: `symbol:api:${label}`, scope: 'project', aliases: [], fingerprint: label },
        attributes: {},
        proofIds: [],
      })
    );
    for (const query of ['authentication', 'authenticate', 'auth']) {
      const ids = searchKnowledgeGraph(graph, { query, limit: 8 }).entities.map(
        (entity) => entity.id
      );
      expect(ids).not.toContain('authoredMetadata');
      expect(ids).not.toContain('authorName');
      expect(ids).toContain('authMiddleware');
      expect(ids).toContain('authorization');
    }
    expect(
      searchKnowledgeGraph(graph, { query: 'authoredMetadata', limit: 1 }).entities[0]?.id
    ).toBe('authoredMetadata');
  });

  it('prefers authored source over compiled copies unless generated output is requested', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push(
      {
        id: 'synthetic-authored-router',
        kind: 'file',
        label: 'src/server/router/request-routing.ts',
        projectId: 'api',
        identity: {
          key: 'file:api:src/server/router/request-routing.ts',
          scope: 'project',
          aliases: [],
          fingerprint: 'authored-router',
        },
        attributes: { artifact: 'src/server/router/request-routing.ts' },
        proofIds: [],
      },
      {
        id: 'synthetic-compiled-router',
        kind: 'file',
        label: 'src/compiled/router/server-request-routing.development.js',
        projectId: 'api',
        identity: {
          key: 'file:api:src/compiled/router/server-request-routing.development.js',
          scope: 'project',
          aliases: [],
          fingerprint: 'compiled-router',
        },
        attributes: { artifact: 'src/compiled/router/server-request-routing.development.js' },
        proofIds: [],
      },
      {
        id: 'synthetic-fixture-router',
        kind: 'file',
        label: 'tests/__fixtures__/server-request-routing.development.ts',
        projectId: 'api',
        identity: {
          key: 'file:api:tests/__fixtures__/server-request-routing.development.ts',
          scope: 'project',
          aliases: [],
          fingerprint: 'fixture-router',
        },
        attributes: { artifact: 'tests/__fixtures__/server-request-routing.development.ts' },
        proofIds: [],
      }
    );

    expect(
      searchKnowledgeGraph(graph, {
        query: 'development server request routing',
        projectId: 'api',
        limit: 5,
      }).entities[0]?.id
    ).toBe('synthetic-authored-router');
    expect(
      searchKnowledgeGraph(graph, {
        query: 'compiled server request routing',
        projectId: 'api',
        limit: 5,
      }).entities[0]?.id
    ).toBe('synthetic-compiled-router');
  });

  it('marks generated files and symbols in a single-runtime project before optional deep analysis', async () => {
    const root = await fixture();
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', 'records.ts'),
      'export function recordsStore() { return []; }\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'src', 'records_mock.ts'),
      '// Code generated by FixtureGenerator. DO NOT EDIT.\nexport function recordsStoreMock() { return []; }\n'
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    const file = graph.entities.find(
      (entity) => entity.kind === 'file' && entity.label.endsWith('/records_mock.ts')
    );
    const symbol = graph.entities.find((entity) => entity.label === 'recordsStoreMock');
    expect(file?.attributes.generated).toBe(true);
    expect(symbol?.attributes.generated).toBe(true);
    expect(
      graph.entities.find((entity) => entity.label === 'recordsStore')?.attributes.generated
    ).not.toBe(true);
    expect(
      searchKnowledgeGraph(graph, { query: 'records store', projectId: 'api', limit: 5 })
        .entities[0]?.attributes.generated
    ).not.toBe(true);
    expect(
      searchKnowledgeGraph(graph, {
        query: 'generated records store mock',
        projectId: 'api',
        limit: 10,
      }).entities.some((entity) => entity.id === symbol?.id)
    ).toBe(true);
  });

  it('does not let a generic service intent outrank multi-term repository evidence', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push(
      {
        id: 'synthetic-generic-service',
        kind: 'api',
        label: 'EchoService',
        projectId: 'api',
        identity: {
          key: 'api:echo-service',
          scope: 'project',
          aliases: ['service'],
          fingerprint: 'echo-service',
        },
        attributes: {},
        proofIds: [],
      },
      {
        id: 'synthetic-extension-host-ipc',
        kind: 'file',
        label: 'src/workbench/services/extensions/common/extensionHostIpc.ts',
        projectId: 'web',
        identity: {
          key: 'file:web:extension-host-ipc',
          scope: 'project',
          aliases: ['extension host IPC'],
          fingerprint: 'extension-host-ipc',
        },
        attributes: {},
        proofIds: [],
      }
    );

    const result = searchKnowledgeGraph(graph, {
      query: 'extension host workbench IPC service',
      limit: 5,
    });

    expect(result.entities[0]?.id).toBe('synthetic-extension-host-ipc');
    expect(result.entities.some((entity) => entity.id === 'synthetic-generic-service')).toBe(false);
  });

  it('does not let a generic schema intent outrank a matching authored document', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push(
      {
        id: 'synthetic-generic-schema',
        kind: 'schema',
        label: 'AddItemRequest',
        projectId: 'api',
        identity: {
          key: 'protobuf-message:api:AddItemRequest',
          scope: 'project',
          aliases: [],
          fingerprint: 'generic-schema',
        },
        attributes: { specification: 'protobuf' },
        proofIds: [],
      },
      {
        id: 'synthetic-telemetry-schema-document',
        kind: 'document',
        label: 'OpenTelemetry Demo Telemetry Schema',
        projectId: 'api',
        identity: {
          key: 'document:api:telemetry-schema-readme',
          scope: 'project',
          aliases: [],
          fingerprint: 'telemetry-schema-document',
        },
        attributes: { artifact: 'telemetry-schema/README.md' },
        proofIds: [],
      }
    );

    const result = searchKnowledgeGraph(graph, {
      query: 'Where is the telemetry schema defined?',
      limit: 5,
    });

    expect(result.entities[0]?.id).toBe('synthetic-telemetry-schema-document');
  });

  it('normalizes common engineering terms before ranking bounded evidence', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push(
      {
        id: 'auth-service-module',
        kind: 'module',
        label: 'auth-service',
        projectId: 'api',
        identity: {
          key: 'module:api:auth-service',
          scope: 'project',
          aliases: [],
          fingerprint: 'auth-service-module',
        },
        attributes: {},
        proofIds: [],
      },
      {
        id: 'generic-api-module',
        kind: 'module',
        label: 'analytics-api',
        projectId: 'api',
        identity: {
          key: 'module:api:analytics-api',
          scope: 'project',
          aliases: [],
          fingerprint: 'generic-api-module',
        },
        attributes: {},
        proofIds: [],
      }
    );

    const result = searchKnowledgeGraph(graph, {
      query: 'improve authentication reliability verification',
      projectId: 'api',
      minimumTermMatches: 1,
      limit: 5,
    });

    expect(result.entities[0]?.id).toBe('auth-service-module');
  });

  it('retrieves bounded cross-cutting evidence for long architecture queries', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'compiler', path: 'api', runtime: 'cpp', framework: 'cpp' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push(
      {
        id: 'clang-ir-lowering',
        kind: 'module',
        label: 'ClangToLLVMIRLoweringPass',
        projectId: 'compiler',
        identity: {
          key: 'module:compiler:clang-ir-lowering',
          scope: 'project',
          aliases: [],
          fingerprint: 'clang-ir-lowering',
        },
        attributes: { language: 'cpp' },
        proofIds: [],
      },
      {
        id: 'optimization-pipeline',
        kind: 'module',
        label: 'OptimizationLevel pipeline',
        projectId: 'compiler',
        identity: {
          key: 'module:compiler:optimization-pipeline',
          scope: 'project',
          aliases: [],
          fingerprint: 'optimization-pipeline',
        },
        attributes: { language: 'cpp' },
        proofIds: [],
      }
    );

    const result = searchKnowledgeGraph(graph, {
      query: 'Clang AST LLVM IR lowering optimization pass pipeline',
      projectId: 'compiler',
      limit: 12,
    });

    expect(result.entities.map((entity) => entity.id)).toEqual(
      expect.arrayContaining(['clang-ir-lowering', 'optimization-pipeline'])
    );
  });

  it('diversifies broad operational architecture searches across consumer surfaces', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    for (const [id, kind, label] of [
      ['synthetic-owner', 'owner', 'API ownership'],
      ['synthetic-pipeline', 'pipeline', 'API CI workflow'],
    ] as const) {
      graph.entities.push({
        id,
        kind,
        label,
        projectId: 'api',
        identity: {
          key: `${kind}:api:${id}`,
          scope: 'project',
          aliases: [],
          fingerprint: id,
        },
        attributes: {},
        proofIds: [],
      });
    }

    const result = searchKnowledgeGraph(graph, {
      query: 'ownership CI deployment documentation',
      projectId: 'api',
      limit: 12,
    });

    expect(result.entities.map((entity) => entity.kind)).toEqual(
      expect.arrayContaining(['owner', 'pipeline', 'container', 'document'])
    );
  });

  it('keeps project-scoped agent retrieval out of unrelated project entities', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    const result = searchKnowledgeGraph(graph, {
      query: 'project source package health',
      projectId: 'api',
      projection: 'agent',
    });

    expect(result.projectId).toBe('api');
    expect(result.entities.length).toBeGreaterThan(0);
    expect(result.entities.every((entity) => entity.projectId === 'api')).toBe(true);
  });

  it('treats a scoped project-name query as a bounded architecture overview', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    const result = searchKnowledgeGraph(graph, {
      query: 'api',
      projectId: 'api',
      projection: 'agent',
      limit: 12,
    });

    expect(result.entities[0]).toMatchObject({ kind: 'project', projectId: 'api' });
    expect(
      result.entities.every((entity) => !['file', 'module', 'symbol'].includes(entity.kind))
    ).toBe(true);
    expect(result.totalMatches).toBeLessThan(
      graph.entities.filter((entity) => entity.projectId === 'api').length
    );
  });

  it('uses camel-case query coverage and language facets to rank polyglot symbols', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    for (const [id, language] of [
      ['typescript-client', 'typescript'],
      ['java-client', 'java'],
    ] as const) {
      graph.entities.push({
        id,
        kind: 'symbol',
        label: 'CopilotClient',
        projectId: 'api',
        identity: {
          key: `symbol:api:${language}:CopilotClient`,
          scope: 'project',
          aliases: [],
          fingerprint: id,
        },
        attributes: { language, symbolKind: 'type' },
        proofIds: [],
      });
    }
    graph.entities.push({
      id: 'typescript-noise',
      kind: 'symbol',
      label: 'unrelated',
      projectId: 'api',
      identity: {
        key: 'symbol:api:typescript:unrelated',
        scope: 'project',
        aliases: [],
        fingerprint: 'typescript-noise',
      },
      attributes: { language: 'typescript', symbolKind: 'value' },
      proofIds: [],
    });

    const result = searchKnowledgeGraph(graph, {
      query: 'TypeScript CopilotClient public session',
      projectId: 'api',
      limit: 5,
    });

    expect(result.entities[0]?.id).toBe('typescript-client');
    expect(result.entities.some((entity) => entity.id === 'typescript-noise')).toBe(false);
    expect(result.entities.some((entity) => entity.id === 'java-client')).toBe(false);
  });

  it('keeps cross-language implementations discoverable when several languages are mentioned', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push({
      id: 'python-imports-resolver',
      kind: 'file',
      label: 'src/package-json-imports-fallback-array-resolver.py',
      projectId: 'api',
      identity: {
        key: 'file:api:src/package-json-imports-fallback-array-resolver.py',
        scope: 'project',
        aliases: [],
        fingerprint: 'python-imports-resolver',
      },
      attributes: { language: 'python', role: 'source' },
      proofIds: [],
    });

    const result = searchKnowledgeGraph(graph, {
      query: 'JavaScript TypeScript package.json imports fallback array resolver',
      projectId: 'api',
      limit: 8,
    });

    expect(result.entities.some((entity) => entity.id === 'python-imports-resolver')).toBe(true);
    expect(result.entities.find((entity) => entity.id === 'python-imports-resolver')?.kind).toBe(
      'file'
    );
  });

  it('treats Node.js as a JavaScript and TypeScript runtime family facet', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'sdk', path: 'api', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push(
      {
        id: 'typescript-session-events',
        kind: 'file',
        label: 'nodejs/src/session-events.ts',
        projectId: 'sdk',
        identity: {
          key: 'file:sdk:nodejs/src/session-events.ts',
          scope: 'project',
          aliases: [],
          fingerprint: 'typescript-session-events',
        },
        attributes: { language: 'typescript' },
        proofIds: [],
      },
      {
        id: 'javascript-release-script',
        kind: 'file',
        label: 'nodejs/scripts/release.js',
        projectId: 'sdk',
        identity: {
          key: 'file:sdk:nodejs/scripts/release.js',
          scope: 'project',
          aliases: [],
          fingerprint: 'javascript-release-script',
        },
        attributes: { language: 'javascript' },
        proofIds: [],
      },
      {
        id: 'python-session-events',
        kind: 'file',
        label: 'python/session-events.py',
        projectId: 'sdk',
        identity: {
          key: 'file:sdk:python/session-events.py',
          scope: 'project',
          aliases: [],
          fingerprint: 'python-session-events',
        },
        attributes: { language: 'python' },
        proofIds: [],
      },
      {
        id: 'generated-session-event-version',
        kind: 'file',
        label: 'nodejs/src/session-event-version.ts',
        projectId: 'sdk',
        identity: {
          key: 'file:sdk:nodejs/src/session-event-version.ts',
          scope: 'project',
          aliases: [],
          fingerprint: 'generated-session-event-version',
        },
        attributes: { language: 'typescript', generated: true },
        proofIds: [],
      }
    );

    for (const query of [
      'Where is session event handling implemented in the Node.js SDK?',
      'NodeJS session event handling',
    ]) {
      const result = searchKnowledgeGraph(graph, {
        query,
        projectId: 'sdk',
        limit: 5,
      });

      expect(result.entities[0]?.id).toBe('typescript-session-events');
      expect(result.entities.some((entity) => entity.id === 'javascript-release-script')).toBe(
        false
      );
      expect(result.entities.some((entity) => entity.id === 'python-session-events')).toBe(false);
      expect(result.entities[0]?.id).not.toBe('generated-session-event-version');
    }
  });

  it('normalizes plural implementation nouns in conversational source questions', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'sdk', path: 'api', runtime: 'java', framework: 'java' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push({
      id: 'java-tool-definition',
      kind: 'symbol',
      label: 'ToolDefinition',
      projectId: 'sdk',
      identity: {
        key: 'symbol:sdk:src/main/java/rpc/ToolDefinition.java',
        scope: 'project',
        aliases: [],
        fingerprint: 'java-tool-definition',
      },
      attributes: { language: 'java', symbolKind: 'type' },
      proofIds: [],
    });

    const result = searchKnowledgeGraph(graph, {
      query: 'Where are tools defined in the Java SDK?',
      projectId: 'sdk',
      limit: 5,
    });

    expect(result.entities[0]?.id).toBe('java-tool-definition');
  });

  it('uses source evidence to constrain service results by requested language', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'demo', path: 'api', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities = [
      {
        id: 'java-ad-service',
        kind: 'service',
        label: 'ad',
        projectId: 'demo',
        identity: { key: 'service:demo:ad', scope: 'project', aliases: [], fingerprint: 'ad' },
        attributes: {},
        proofIds: [],
      },
      {
        id: 'python-recommendation-service',
        kind: 'service',
        label: 'recommendation',
        projectId: 'demo',
        identity: {
          key: 'service:demo:recommendation',
          scope: 'project',
          aliases: [],
          fingerprint: 'recommendation',
        },
        attributes: {},
        proofIds: [],
      },
      {
        id: 'java-ad-source',
        kind: 'file',
        label: 'src/ad/main/java/AdService.java',
        projectId: 'demo',
        identity: {
          key: 'file:demo:src/ad/main/java/AdService.java',
          scope: 'project',
          aliases: [],
          fingerprint: 'java-ad-source',
        },
        attributes: { language: 'java' },
        proofIds: [],
      },
      {
        id: 'python-recommendation-source',
        kind: 'file',
        label: 'src/recommendation/service.py',
        projectId: 'demo',
        identity: {
          key: 'file:demo:src/recommendation/service.py',
          scope: 'project',
          aliases: [],
          fingerprint: 'python-recommendation-source',
        },
        attributes: { language: 'python' },
        proofIds: [],
      },
    ];

    const ids = searchKnowledgeGraph(graph, {
      query: 'Which services are implemented in Java?',
      projectId: 'demo',
      limit: 8,
    }).entities.map((entity) => entity.id);

    expect(ids).toContain('java-ad-service');
    expect(ids).toContain('java-ad-source');
    expect(ids).not.toContain('python-recommendation-service');
    expect(ids).not.toContain('python-recommendation-source');
  });

  it('prioritizes build manifests when a caller asks how a named service is built', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'demo', path: 'api', runtime: 'rust', framework: 'rust' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.entities.push({
      id: 'shipping-build-manifest',
      kind: 'file',
      label: 'src/shipping/Cargo.toml',
      projectId: 'demo',
      identity: {
        key: 'file:demo:src/shipping/Cargo.toml',
        scope: 'project',
        aliases: [],
        fingerprint: 'shipping-build-manifest',
      },
      attributes: {},
      proofIds: [],
    });

    const result = searchKnowledgeGraph(graph, {
      query: 'How is the shipping service built?',
      projectId: 'demo',
      limit: 8,
    });

    expect(result.entities[0]?.id).toBe('shipping-build-manifest');
  });

  it('hard-bounds every high-cardinality field in the agent search projection', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    const target = graph.entities.find((entity) => entity.kind === 'project')!;
    target.identity.aliases = Array.from({ length: 40 }, (_, index) => `api-alias-${index}`);
    target.attributes = {
      values: Array.from({ length: 40 }, (_, index) => `value-${index}`),
      large: 'x'.repeat(2_000),
    };
    for (let index = 0; index < 80; index += 1) {
      const proofId = `synthetic-proof-${index}`;
      graph.proofs.push({
        id: proofId,
        artifact: `api/proof-${index}.json`,
        provider: 'test',
        trust: 'observed',
        confidence: 'high',
        freshness: 'fresh',
      });
      target.proofIds.push(proofId);
    }

    const result = searchKnowledgeGraph(graph, {
      query: target.identity.key,
      limit: 1,
      projection: 'agent',
    });

    expect(result.budget?.mode).toBe('agent');
    expect(result.proofs.length).toBeLessThanOrEqual(16);
    expect(result.entities[0].proofIds.length).toBeLessThanOrEqual(4);
    expect(result.entities[0].identity.aliases.length).toBeLessThanOrEqual(8);
    expect(result.entities[0].attributes.values).toHaveLength(8);
    expect(String(result.entities[0].attributes.large)).toHaveLength(256);
    expect(result.budget?.omitted.proofs).toBeGreaterThan(0);
    expect(result.budget?.omitted.proofReferences).toBeGreaterThan(0);
    expect(result.truncated).toBe(true);
    const emittedProofs = new Set(result.proofs.map((proof) => proof.id));
    expect(result.entities[0].proofIds.every((proofId) => emittedProofs.has(proofId))).toBe(true);
  });

  it('reconciles copied protobuf contracts into one proof-carrying semantic identity', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-protobuf-identity-'));
    tempDirs.push(root);
    const protobuf =
      'syntax = "proto3";\npackage shop.v1;\nservice CheckoutService {}\nmessage CheckoutRequest {}\n';
    for (const project of ['checkout', 'frontend']) {
      await fsExtra.outputJson(path.join(root, project, '.workspai', 'project.json'), {
        runtime: 'go',
      });
      await fsExtra.outputFile(path.join(root, project, 'checkout.proto'), protobuf);
    }
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'shop' },
      projects: [
        { id: 'checkout', path: 'checkout', runtime: 'go' },
        { id: 'frontend', path: 'frontend', runtime: 'go' },
      ],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    const services = graph.entities.filter((entity) => entity.label === 'CheckoutService');
    expect(services).toHaveLength(1);
    expect(services[0].proofIds).toHaveLength(2);
    expect(
      graph.relations.filter(
        (relation) => relation.kind === 'exposes' && relation.to === services[0].id
      )
    ).toHaveLength(2);
    expect(
      searchKnowledgeGraph(graph, { query: 'checkout service', kind: 'api' }).entities[0]?.id
    ).toBe(services[0].id);
    expect(
      queryKnowledgeEntities(graph, 'api', 'frontend').some(
        (entity) => entity.label === 'CheckoutService'
      )
    ).toBe(true);
    const frontendScope = searchKnowledgeGraph(graph, {
      query: 'checkout service schema',
      projectId: 'frontend',
      limit: 5,
    });
    expect(frontendScope.entities.map((entity) => entity.kind)).toEqual(
      expect.arrayContaining(['api', 'schema'])
    );
    expect(graph.quality.bindingCoverage?.apiRuntimeRegistration).toMatchObject({
      eligibleCount: 0,
      boundCount: 0,
      unknownCount: 0,
      coverageRatio: null,
    });
  });

  it('keeps conflicting protobuf definitions as explicit variants instead of merging attributes', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-protobuf-variants-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'api', '.workspai', 'project.json'), {
      runtime: 'cpp',
    });
    await fsExtra.outputFile(
      path.join(root, 'api', 'v1', 'checkout.proto'),
      'syntax = "proto3";\npackage shop.v1;\nservice CheckoutService {}\nmessage CheckoutRequest { string id = 1; }\n'
    );
    await fsExtra.outputFile(
      path.join(root, 'api', 'experimental', 'checkout.proto'),
      'syntax = "proto3";\npackage shop.v1;\nservice CheckoutService {}\nmessage CheckoutRequest { int64 id = 1; }\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'shop' },
      projects: [{ id: 'api', path: 'api', runtime: 'cpp' }],
      projectTopology: topology(),
      now: NOW,
      source: modelSource(),
    });

    expect(graph.entities.filter((entity) => entity.label === 'CheckoutService')).toHaveLength(2);
    expect(graph.entities.filter((entity) => entity.label === 'CheckoutRequest')).toHaveLength(2);
    expect(
      graph.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === 'graph.knowledge.attribute_conflict' &&
          diagnostic.message.includes('Checkout')
      )
    ).toBe(false);
  });

  it('distinguishes non-applicable providers from applicable providers with empty output', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-provider-quality-'));
    tempDirs.push(root);
    await fsExtra.outputFile(path.join(root, '.gitlab', 'CODEOWNERS'), '# no owners declared\n');
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'empty' },
      projects: [],
      projectTopology: {
        schemaVersion: 'workspace-dependency-graph.v1',
        generatedAt: NOW.toISOString(),
        nodes: [],
        edges: [],
        stats: {
          nodeCount: 0,
          edgeCount: 0,
          inferredEdges: 0,
          contractEdges: 0,
          manualEdges: 0,
          authoritativeEdges: 0,
          lowConfidenceEdges: 0,
          orphanCount: 0,
          connectedNodeCount: 0,
          density: 0,
          edgeCoverageRatio: 1,
          evidenceCoverageRatio: 1,
          hotspotCount: 0,
          hasCycle: false,
        },
      },
      now: NOW,
      source: modelSource(),
    });

    expect(graph.providers.find((provider) => provider.id === 'codeowners')).toMatchObject({
      status: 'partial',
      discoveredEntities: 0,
      discoveredRelations: 0,
      proofCount: 0,
    });
    expect(graph.providers.find((provider) => provider.id === 'openapi')?.status).toBe('skipped');
    expect(graph.quality.providerSuccessRatio).toBe(1);
    expect(graph.quality.unknownCount).toBeGreaterThanOrEqual(1);
    expect(graph.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      'graph.provider.codeowners.empty_result'
    );
  });

  it('projects repository-authored Prow scripts as external CI pipelines', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-prow-graph-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'mesh', '.workspai', 'project.json'), {
      runtime: 'go',
      kind: 'platform',
    });
    await fsExtra.outputFile(
      path.join(root, 'mesh', 'prow', 'presubmit.sh'),
      '#!/usr/bin/env bash\nmake test\n'
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'mesh-workspace' },
      projects: [{ id: 'mesh', path: 'mesh', runtime: 'go' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'mesh', path: 'mesh', runtime: 'go' }],
        edges: [],
      },
      now: NOW,
      source: modelSource(),
    });

    expect(graph.providers.find((provider) => provider.id === 'ci-workflow')).toMatchObject({
      status: 'passed',
      discoveredEntities: 1,
    });
    expect(graph.entities).toContainEqual(
      expect.objectContaining({
        kind: 'pipeline',
        label: 'presubmit.sh · Prow',
        projectId: 'mesh',
        attributes: expect.objectContaining({ triggers: ['external-provider'] }),
      })
    );
  });

  it('discovers Kubernetes manifests by content outside conventional directory names', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-kubernetes-content-'));
    tempDirs.push(root);
    await fsExtra.outputJson(path.join(root, 'api', '.workspai', 'project.json'), {
      runtime: 'go',
    });
    await fsExtra.outputFile(
      path.join(root, 'release', 'all-resources.yaml'),
      'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: checkout\n  namespace: shop\n'
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'shop' },
      projects: [{ id: 'api', path: 'api', runtime: 'go' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'api', path: 'api', runtime: 'go' }],
        edges: [],
        stats: { ...topology().stats, nodeCount: 1, edgeCount: 0, orphanCount: 1 },
      },
      now: NOW,
      source: modelSource(),
    });

    expect(graph.providers.find((provider) => provider.id === 'kubernetes')).toMatchObject({
      status: 'passed',
      discoveredEntities: 2,
      discoveredRelations: 2,
    });
    expect(graph.entities.some((entity) => entity.label === 'Deployment/checkout')).toBe(true);
  });

  it('runs CI, infrastructure, and ownership providers against adopted external projects', async () => {
    const workspaceRoot = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-external-workspace-')
    );
    const externalRoot = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-external-project-')
    );
    tempDirs.push(workspaceRoot, externalRoot);
    await fsExtra.outputFile(
      path.join(externalRoot, '.github', 'workflows', 'ci.yml'),
      'name: External CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n'
    );
    await fsExtra.outputFile(
      path.join(externalRoot, '.github', 'CODEOWNERS'),
      '* @platform/external\n'
    );
    await fsExtra.outputFile(
      path.join(externalRoot, 'terraform', 'main.tf'),
      'resource "google_container_cluster" "primary" {}\n'
    );
    await fsExtra.outputFile(
      path.join(externalRoot, 'helm-chart', 'Chart.yaml'),
      'apiVersion: v2\nname: external\nversion: 1.0.0\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: workspaceRoot,
      workspace: { name: 'platform' },
      projects: [
        {
          id: 'external',
          path: 'external',
          absolutePath: externalRoot,
          runtime: 'node',
        },
      ],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'external', path: 'external', runtime: 'node' }],
        edges: [],
        stats: { ...topology().stats, nodeCount: 1, edgeCount: 0, orphanCount: 1 },
      },
      now: NOW,
      source: modelSource(),
    });

    for (const providerId of ['ci-workflow', 'codeowners', 'infrastructure-as-code']) {
      expect(graph.providers.find((provider) => provider.id === providerId)?.status).toBe('passed');
    }
    expect(graph.entities.some((entity) => entity.kind === 'pipeline')).toBe(true);
    expect(graph.entities.some((entity) => entity.kind === 'owner')).toBe(true);
    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'deployment' &&
          (entity.label === 'google_container_cluster.primary' ||
            entity.label === 'external Helm chart')
      )
    ).toBe(true);
    expect(
      graph.proofs.some((proof) =>
        proof.artifact.startsWith('external/external/.github/workflows/')
      )
    ).toBe(true);
  });

  it('models distributed Prow OWNERS manifests as portable ownership evidence', async () => {
    const workspaceRoot = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-owners-workspace-')
    );
    const projectRoot = path.join(workspaceRoot, 'platform');
    tempDirs.push(workspaceRoot);
    await fsExtra.outputFile(path.join(projectRoot, 'go.mod'), 'module example.com/platform\n');
    await fsExtra.outputFile(
      path.join(projectRoot, 'pkg', 'controlplane', 'OWNERS'),
      'approvers:\n  - platform-admin\nreviewers:\n  - runtime-reviewer\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: workspaceRoot,
      workspace: { name: 'platform' },
      projects: [{ id: 'platform', path: 'platform', runtime: 'go' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'platform', path: 'platform', runtime: 'go' }],
        edges: [],
        stats: { ...topology().stats, nodeCount: 1, edgeCount: 0, orphanCount: 1 },
      },
      now: NOW,
      source: modelSource(),
    });

    expect(graph.providers.find((provider) => provider.id === 'codeowners')).toMatchObject({
      status: 'passed',
      version: '1.2.0',
    });
    expect(
      graph.entities.some((entity) => entity.kind === 'owner' && entity.label === '@platform-admin')
    ).toBe(true);
    expect(
      graph.entities.some(
        (entity) => entity.kind === 'owner' && entity.label === '@runtime-reviewer'
      )
    ).toBe(true);
    expect(
      graph.proofs.some(
        (proof) =>
          proof.artifact === 'platform/pkg/controlplane/OWNERS' && proof.pointer === '/approvers/0'
      )
    ).toBe(true);
    expect(JSON.stringify(graph)).not.toContain(workspaceRoot);
  });

  it('keeps canonical source visible when a large vendored tree exceeds extraction limits', async () => {
    const workspaceRoot = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-balanced-source-workspace-')
    );
    const projectRoot = path.join(workspaceRoot, 'editor');
    tempDirs.push(workspaceRoot);
    await fsExtra.outputJson(path.join(projectRoot, 'package.json'), {
      name: 'editor',
      scripts: { build: 'tsc' },
    });
    await fsExtra.outputFile(
      path.join(projectRoot, 'src', 'extensionHostStartup.ts'),
      'export function startCanonicalExtensionHost() { return "ready"; }\n'
    );
    await Promise.all(
      Array.from({ length: 1_005 }, (_, index) =>
        fsExtra.outputFile(
          path.join(
            projectRoot,
            'external',
            'mirror',
            `vendored-${String(index).padStart(4, '0')}.ts`
          ),
          `export const vendored${index} = ${index};\n`
        )
      )
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: workspaceRoot,
      workspace: { name: 'editor-platform' },
      projects: [{ id: 'editor', path: 'editor', runtime: 'node' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'editor', path: 'editor', runtime: 'node' }],
        edges: [],
        stats: { ...topology().stats, nodeCount: 1, edgeCount: 0, orphanCount: 1 },
      },
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.entities.some(
        (entity) => entity.kind === 'file' && entity.label === 'editor/src/extensionHostStartup.ts'
      )
    ).toBe(true);
    expect(
      graph.entities.some(
        (entity) => entity.kind === 'symbol' && entity.label === 'startCanonicalExtensionHost'
      )
    ).toBe(true);
  });

  it('does not present a development container as deployment evidence', async () => {
    const root = await fixture();
    await fsExtra.outputFile(
      path.join(root, 'api', '.devcontainer', 'Dockerfile'),
      'FROM mcr.microsoft.com/devcontainers/typescript-node:22\n'
    );

    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'api', path: 'api', runtime: 'node' }],
        edges: [],
        stats: { ...topology().stats, nodeCount: 1, edgeCount: 0, orphanCount: 1 },
      },
      now: NOW,
      source: modelSource(),
    });

    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'container' &&
          String(entity.attributes.artifact).includes('.devcontainer/Dockerfile')
      )
    ).toBe(false);
    expect(
      graph.relations.some(
        (relation) =>
          relation.kind === 'deploys' &&
          graph.proofs.some(
            (proof) =>
              relation.proofIds.includes(proof.id) &&
              proof.artifact.includes('.devcontainer/Dockerfile')
          )
      )
    ).toBe(false);
  });

  it('reports reproducible retrieval-payload savings without claiming model billing savings', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    const report = await buildWorkspaceGraphTokenEfficiencyReport({
      workspacePath: root,
      graph,
      query: 'health endpoint',
      limit: 1,
      now: NOW,
    });

    expect(report).toMatchObject({
      schemaVersion: 'workspace-graph-token-efficiency.v1',
      generatedAt: NOW.toISOString(),
      methodology: {
        id: 'indexed-corpus-vs-bounded-retrieval.v1',
        estimated: true,
        charsPerToken: 4,
      },
      retrieval: { matchCount: 1 },
    });
    expect(report.corpus.artifactCount).toBeGreaterThan(0);
    expect(report.corpus.characterCount).toBeGreaterThan(report.retrieval.characterCount);
    expect(report.savings.reductionPercent).toBeGreaterThan(0);
    expect(report.methodology.claimBoundary).toMatch(/does not claim.*billing savings/i);
  });

  it('runs a deterministic multi-scenario benchmark without presenting estimates as measured usage', async () => {
    const root = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    const report = await buildWorkspaceIntelligenceBenchmark({
      workspacePath: root,
      graph,
      suite: 'agent-core.v1',
      limit: 3,
      now: NOW,
    });

    expect(report).toMatchObject({
      schemaVersion: 'workspace-intelligence-benchmark.v1',
      generatedAt: NOW.toISOString(),
      suite: { id: 'agent-core.v1', version: 1 },
      methodology: { deterministic: true, networkRequired: false },
      retrievalSummary: {
        provenance: 'estimated',
        scenarioCount: 5,
        matchedScenarioCount: 5,
        status: 'passed',
      },
      evaluation: {
        availability: 'unavailable',
        provenance: 'unavailable',
        trustedMeasuredReductionPercent: null,
      },
    });
    expect(report.scenarios.map((scenario) => scenario.id)).toEqual([
      'architecture',
      'ownership',
      'interfaces',
      'change-safety',
      'delivery',
    ]);
    expect(report.scenarios.every((scenario) => scenario.queryOrigin === 'graph-derived')).toBe(
      true
    );
    expect(report.scenarios.every((scenario) => scenario.targetEntityId.length > 0)).toBe(true);
    expect(report.scenarios.every((scenario) => scenario.targetRetrieved)).toBe(true);
    expect(report.methodology.claimBoundary).toMatch(/do not establish.*billing savings/i);
    const outputPath = await writeWorkspaceIntelligenceBenchmark(root, report);
    expect(await fsExtra.readJson(outputPath)).toEqual(report);
  });

  it('reads portable external proof artifacts through the workspace contract', async () => {
    const root = await fixture();
    const externalRoot = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-external-proof-'));
    tempDirs.push(externalRoot);
    await fsExtra.outputFile(path.join(externalRoot, 'README.md'), 'native proof\n'.repeat(1_000));
    await fsExtra.outputJson(path.join(root, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'platform' },
      projects: [
        {
          slug: 'native',
          relativePath: 'external/native',
          externalPath: externalRoot,
          source: 'adopted-local',
          modules: [],
          ports: [],
          contracts: { owns: [], apis: [], publishes: [], consumes: [], dependsOn: [], env: [] },
        },
      ],
    });
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'platform' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' }],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    graph.proofs = [
      {
        ...graph.proofs[0],
        artifact: 'external/native/README.md',
      },
    ];

    const report = await buildWorkspaceGraphTokenEfficiencyReport({
      workspacePath: root,
      graph,
      query: 'health endpoint',
      limit: 1,
      now: NOW,
    });

    expect(report.corpus).toMatchObject({ artifactCount: 1, unreadableArtifacts: [] });
    expect(report.corpus.characterCount).toBeGreaterThan(10_000);
  });

  it('builds a portable polyglot entity graph with proof-carrying relations', async () => {
    const workspacePath = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'platform', profile: 'enterprise' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    expect(graph.schemaVersion).toBe('workspace-knowledge-graph.v1');
    expect(graph.generatedAt).toBe(NOW.toISOString());
    expect(JSON.stringify(graph)).not.toContain('.venv.broken');
    expect(JSON.stringify(graph)).not.toContain('private_recovery_package');
    expect(graph.providers.map((provider) => provider.id)).toEqual([
      'architecture-decisions',
      'authored-api-implementation-binding',
      'ci-workflow',
      'codeowners',
      'compose',
      'documentation',
      'dynamic-api-registration-binding',
      'incremental-project-cache',
      'infrastructure-as-code',
      'interface-contracts',
      'kubernetes',
      'openapi',
      'polyglot-semantics',
      'python-project-manifest',
      'runtime-bridge-semantics',
      'source-language-inventory',
      'source-structure',
      'source-symbol-binding',
      'test-source-evidence',
      'vscode-extension-manifest',
      'workspace-foundation',
      'workspace-service-contract',
    ]);
    expect(new Set(graph.entities.map((entity) => entity.kind))).toEqual(
      new Set([
        'workspace',
        'project',
        'language',
        'package',
        'module',
        'file',
        'symbol',
        'environment',
        'test-suite',
        'api',
        'endpoint',
        'schema',
        'protocol',
        'service',
        'container',
        'database',
        'queue',
        'deployment',
        'pipeline',
        'owner',
        'document',
        'decision',
      ])
    );
    expect(graph.relations.some((relation) => relation.kind === 'depends-on')).toBe(true);
    expect(graph.relations.some((relation) => relation.kind === 'exposes')).toBe(true);
    expect(graph.relations.some((relation) => relation.kind === 'references')).toBe(true);
    const usersEndpoint = graph.entities.find(
      (entity) => entity.kind === 'endpoint' && entity.attributes.operationId === 'listUsers'
    );
    const usersImplementation = graph.entities.find(
      (entity) => entity.kind === 'file' && entity.label.endsWith('src/routes/users.ts')
    );
    expect(
      graph.relations.some(
        (relation) =>
          relation.kind === 'implements' &&
          relation.from === usersImplementation?.id &&
          relation.to === usersEndpoint?.id &&
          relation.trust === 'corroborated'
      )
    ).toBe(true);
    expect(graph.relations.some((relation) => relation.kind === 'deploys')).toBe(true);
    expect(graph.relations.some((relation) => relation.kind === 'owns')).toBe(true);
    expect(graph.relations.some((relation) => relation.kind === 'publishes')).toBe(true);
    expect(graph.relations.some((relation) => relation.kind === 'consumes')).toBe(true);
    expect(
      graph.providers.every(
        (provider) =>
          provider.status === 'skipped' ||
          provider.discoveredEntities + provider.discoveredRelations + provider.proofCount > 0
      )
    ).toBe(true);
    expect(graph.quality).toMatchObject({
      portable: true,
      secretValuesEmitted: false,
      entityProofCoverageRatio: 1,
      relationProofCoverageRatio: 1,
      providerSuccessRatio: 1,
      bindingCoverage: {
        apiImplementation: {
          eligibleCount: 2,
          boundCount: 2,
          unknownCount: 0,
          coverageRatio: 1,
        },
        projectTests: {
          eligibleCount: 2,
          boundCount: 1,
          unknownCount: 1,
          coverageRatio: 0.5,
        },
      },
    });
    const localImport = graph.relations.find((relation) => {
      if (relation.kind !== 'imports') return false;
      const target = graph.entities.find((entity) => entity.id === relation.to);
      return target?.kind === 'file' && target.label === 'api/src/health.service.ts';
    });
    expect(localImport).toMatchObject({ confidence: 'high' });
    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'module' &&
          entity.attributes.specifier === './health.service' &&
          entity.attributes.resolution === 'unresolved-local'
      )
    ).toBe(false);
    expect(
      graph.entities.filter((entity) => entity.kind === 'module' && entity.label === '@nestjs/core')
    ).toHaveLength(1);
    expect(
      graph.entities.some(
        (entity) =>
          entity.kind === 'module' &&
          entity.label === '@nestjs/common' &&
          entity.projectId === 'api'
      )
    ).toBe(true);
    expect(graph.proofs.every((proof) => !path.isAbsolute(proof.artifact))).toBe(true);
    const referencedProofIds = new Set(
      [...graph.entities, ...graph.relations].flatMap((entry) => entry.proofIds)
    );
    expect(graph.proofs.every((proof) => referencedProofIds.has(proof.id))).toBe(true);
    expect(JSON.stringify(graph)).not.toContain('never-export-this');
    expect(JSON.stringify(graph)).not.toContain('postgres://user:secret');
    expect(JSON.stringify(graph)).not.toContain('compose-secret-must-not-leak');
    expect(JSON.stringify(graph)).toContain('API_TOKEN');
    expect(
      graph.entities.some((entity) => entity.kind === 'service' && entity.label === 'telemetry')
    ).toBe(true);
    expect(
      graph.entities.some((entity) => entity.kind === 'service' && entity.label === 'legacy-cache')
    ).toBe(true);
    const apiServices = graph.entities.filter(
      (entity) =>
        entity.kind === 'service' &&
        entity.label === 'api' &&
        entity.identity.key.startsWith('compose-service:')
    );
    expect(apiServices).toHaveLength(1);
    expect(apiServices[0].attributes.environmentKeys).toEqual(['API_TOKEN', 'FEATURE_FLAG']);
    const telemetry = graph.entities.find(
      (entity) => entity.kind === 'service' && entity.label === 'telemetry'
    );
    expect(
      graph.relations.some(
        (relation) =>
          relation.from === telemetry?.id &&
          relation.to === apiServices[0].id &&
          relation.kind === 'depends-on'
      )
    ).toBe(true);
    expect(graph.proofs.some((proof) => proof.artifact.includes('.rapidkit/vendor'))).toBe(false);
    expect(graph.entities.some((entity) => entity.label.includes('generated-copy'))).toBe(false);

    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const dependencySchema = await fsExtra.readJson(
      path.resolve('contracts/workspace-intelligence/workspace-dependency-graph.v1.json')
    );
    const knowledgeSchema = await fsExtra.readJson(
      path.resolve('contracts/workspace-intelligence/workspace-knowledge-graph.v1.json')
    );
    ajv.addSchema(dependencySchema);
    const validate = ajv.compile(knowledgeSchema);
    expect(validate(graph), JSON.stringify(validate.errors)).toBe(true);
  });

  it('creates a deterministic, proof-aware change overlay with bounded impact', async () => {
    const workspacePath = await fixture();
    const base = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });
    const openApiPath = path.join(workspacePath, 'api', 'openapi.yaml');
    const openApi = await fsExtra.readFile(openApiPath, 'utf8');
    await fsExtra.outputFile(
      openApiPath,
      openApi.replace(
        'components:',
        '  /health:\n    get:\n      operationId: health\n      responses: {}\ncomponents:'
      )
    );
    const head = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: new Date('2026-07-21T12:01:00.000Z'),
      source: modelSource(),
    });
    const overlay = buildWorkspaceKnowledgeGraphChangeOverlay(base, head, NOW);

    expect(overlay.schemaVersion).toBe('workspace-knowledge-graph-change-overlay.v1');
    expect(overlay.entities.added.map((entity) => entity.label)).toContain('GET /health');
    expect(overlay.changedArtifacts).toContain('api/openapi.yaml');
    expect(overlay.summary).toMatchObject({
      entityAdds: 1,
      relationAdds: 2,
      risk: 'medium',
    });
    expect(overlay.summary.proofChanges).toBeGreaterThan(0);
    expect(
      overlay.proofs.changed.some((change) => change.changedFields.includes('contentHash'))
    ).toBe(true);
    expect(
      overlay.relations.added.some(
        (relation) => relation.kind === 'implements' && relation.trust === 'corroborated'
      )
    ).toBe(true);
    expect(overlay.impactedEntityIds.length).toBeGreaterThanOrEqual(2);

    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    ajv.addSchema(
      await fsExtra.readJson(
        path.resolve('contracts/workspace-intelligence/workspace-dependency-graph.v1.json')
      )
    );
    ajv.addSchema(
      await fsExtra.readJson(
        path.resolve('contracts/workspace-intelligence/workspace-knowledge-graph.v1.json')
      )
    );
    const validate = ajv.compile(
      await fsExtra.readJson(
        path.resolve(
          'contracts/workspace-intelligence/workspace-knowledge-graph-change-overlay.v1.json'
        )
      )
    );
    expect(validate(overlay), JSON.stringify(validate.errors)).toBe(true);
  });

  it('does not report unchanged manifests when a shared dependency gains a new proof', async () => {
    const workspacePath = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-overlay-shared-proof-')
    );
    tempDirs.push(workspacePath);
    await fsExtra.outputJson(path.join(workspacePath, 'packages', 'existing', 'package.json'), {
      name: '@example/existing',
      dependencies: { zod: '^4.0.0' },
    });
    const input = {
      workspacePath,
      workspace: { name: 'shared-proof' },
      projects: [{ id: 'platform', path: '.', runtime: 'node', framework: 'node' }],
      projectTopology: topology(),
      source: modelSource(),
    } as const;
    const base = await buildWorkspaceKnowledgeGraph({ ...input, now: NOW });

    await fsExtra.outputJson(path.join(workspacePath, 'packages', 'z-added', 'package.json'), {
      name: '@example/added',
      dependencies: { zod: '^4.0.0' },
    });
    const head = await buildWorkspaceKnowledgeGraph({
      ...input,
      now: new Date('2026-07-21T12:01:00.000Z'),
    });
    const overlay = buildWorkspaceKnowledgeGraphChangeOverlay(base, head, NOW);

    expect(overlay.changedArtifacts).toEqual(['packages/z-added/package.json']);
    expect(
      overlay.entities.changed.some(
        (change) => change.after?.label === 'zod' && change.changedFields.includes('proofIds')
      )
    ).toBe(true);
  });

  it('reuses unchanged project scopes while rescanning the changed project', async () => {
    const workspacePath = await fixture();
    await fsExtra.outputFile(
      path.join(workspacePath, 'web', '.github', 'workflows', 'verify.yml'),
      'name: Verify\non:\n  push:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: []\n'
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'web', '.github', 'CODEOWNERS'),
      '* @platform-team\n'
    );
    const options = {
      workspacePath,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      source: modelSource(),
    };
    const base = await buildWorkspaceKnowledgeGraph({ ...options, now: NOW });
    await fsExtra.outputFile(
      path.join(workspacePath, 'api', 'src', 'incremental.ts'),
      "export function incrementalRoute() { return 'ready'; }\n"
    );
    const head = await buildWorkspaceKnowledgeGraph({
      ...options,
      now: new Date('2026-07-21T12:01:00.000Z'),
      previousGraph: base,
    });

    expect(
      head.providers.find((provider) => provider.id === 'incremental-project-cache')
    ).toMatchObject({
      status: 'passed',
    });
    const baseWebProofs = new Set(
      base.entities
        .filter((entity) => entity.projectId === 'web')
        .flatMap((entity) => entity.proofIds)
    );
    const headWebProofs = new Set(
      head.entities
        .filter((entity) => entity.projectId === 'web')
        .flatMap((entity) => entity.proofIds)
    );
    expect([...baseWebProofs].every((proofId) => headWebProofs.has(proofId))).toBe(true);
    expect(
      head.entities.some(
        (entity) => entity.projectId === 'api' && entity.label === 'incrementalRoute'
      )
    ).toBe(true);
    expect(
      head.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === 'graph.provider.ci-workflow.empty_result' ||
          diagnostic.code === 'graph.provider.codeowners.empty_result'
      )
    ).toBe(false);

    const reusableHead = structuredClone(head);
    const reusableDiagnostic = {
      code: 'graph.provider.source_structure.unresolved_local_imports',
      severity: 'warning' as const,
      message: 'Synthetic reusable provider diagnostic.',
      recommendation: 'Keep this diagnostic attached to reused provider evidence.',
    };
    reusableHead.diagnostics.push(reusableDiagnostic);
    reusableHead.providers
      .find((provider) => provider.id === 'source-structure')
      ?.diagnostics.push(`${reusableDiagnostic.code}: ${reusableDiagnostic.message}`);
    const unchanged = await buildWorkspaceKnowledgeGraph({
      ...options,
      now: new Date('2026-07-21T12:01:30.000Z'),
      previousGraph: reusableHead,
    });
    expect(
      unchanged.providers.find((provider) => provider.id === 'incremental-project-cache')
    ).toMatchObject({ status: 'passed', version: '1.4.0' });
    for (const providerId of ['source-language-inventory', 'source-structure'] as const) {
      const original = reusableHead.providers.find((provider) => provider.id === providerId);
      const reused = unchanged.providers.find((provider) => provider.id === providerId);
      expect(reused).toMatchObject({
        status: original?.status,
        discoveredEntities: original?.discoveredEntities,
        discoveredRelations: original?.discoveredRelations,
        proofCount: original?.proofCount,
      });
      expect(reused?.diagnostics).toContain(
        'Provider evidence reused from unchanged project scopes.'
      );
    }
    expect(
      unchanged.diagnostics.some(
        (diagnostic) => diagnostic.code === 'graph.provider.source-symbol-binding.empty_result'
      )
    ).toBe(false);
    expect(
      unchanged.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === reusableDiagnostic.code &&
          diagnostic.message === reusableDiagnostic.message
      )
    ).toBe(true);
    expect(
      head.entities
        .filter((entity) => !unchanged.entities.some((candidate) => candidate.id === entity.id))
        .map((entity) => ({ id: entity.id, kind: entity.kind, label: entity.label }))
    ).toEqual([]);
    expect(unchanged.relations).toHaveLength(head.relations.length);
    expect(new Set(unchanged.proofs.map((proof) => proof.id))).toEqual(
      new Set(head.proofs.map((proof) => proof.id))
    );

    const semanticHead = await buildWorkspaceKnowledgeGraph({
      ...options,
      projects: options.projects.map((project) =>
        project.id === 'api'
          ? { ...project, runtime: 'ruby', framework: 'rails', kit: 'adopted.rails' }
          : project
      ),
      now: new Date('2026-07-21T12:01:45.000Z'),
      previousGraph: unchanged,
    });
    const semanticApi = semanticHead.entities.find(
      (entity) => entity.kind === 'project' && entity.projectId === 'api'
    );
    expect(semanticApi?.attributes).toMatchObject({
      runtime: 'ruby',
      framework: 'rails',
      kit: 'adopted.rails',
    });
    expect(
      semanticHead.diagnostics.some(
        (diagnostic) => diagnostic.code === 'graph.knowledge.attribute_conflict'
      )
    ).toBe(false);

    const incompatible = structuredClone(head);
    const sourceProvider = incompatible.providers.find(
      (provider) => provider.id === 'source-structure'
    );
    if (sourceProvider) sourceProvider.version = '0.0.0';
    const fullRebuild = await buildWorkspaceKnowledgeGraph({
      ...options,
      now: new Date('2026-07-21T12:02:00.000Z'),
      previousGraph: incompatible,
    });
    expect(
      fullRebuild.providers.find((provider) => provider.id === 'incremental-project-cache')
    ).toMatchObject({ status: 'skipped', version: '1.4.0' });
  });

  it('uses full scans for overlapping project boundaries so unchanged child artifacts stay stable', async () => {
    const workspacePath = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'workspai-overlapping-project-graph-')
    );
    tempDirs.push(workspacePath);
    await fsExtra.outputFile(
      path.join(workspacePath, 'repo', 'root.ts'),
      "export const rootValue = 'before';\n"
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'repo', 'child', 'main.ts'),
      "export const childValue = 'stable';\n"
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'repo', 'child', 'Dockerfile'),
      'FROM node:22-alpine\n'
    );
    const options = {
      workspacePath,
      workspace: { name: 'overlapping-projects' },
      projects: [
        { id: 'root', path: 'repo', runtime: 'node', framework: 'node' },
        { id: 'child', path: 'repo/child', runtime: 'node', framework: 'node' },
      ],
      projectTopology: topology(),
      source: modelSource(),
    };
    const base = await buildWorkspaceKnowledgeGraph({ ...options, now: NOW });

    await fsExtra.outputFile(
      path.join(workspacePath, 'repo', 'root.ts'),
      "export const rootValue = 'after';\n"
    );
    const head = await buildWorkspaceKnowledgeGraph({
      ...options,
      now: new Date('2026-07-21T12:01:00.000Z'),
      previousGraph: base,
    });
    const overlay = buildWorkspaceKnowledgeGraphChangeOverlay(base, head, NOW);

    expect(
      head.providers.find((provider) => provider.id === 'incremental-project-cache')
    ).toMatchObject({
      status: 'skipped',
      diagnostics: [expect.stringContaining('Overlapping project boundaries')],
    });
    expect(overlay.changedArtifacts).toContain('repo/root.ts');
    expect(overlay.changedArtifacts.some((artifact) => artifact.endsWith('Dockerfile'))).toBe(
      false
    );
  });

  it('supports entity, evidence and shortest proof-path queries', async () => {
    const workspacePath = await fixture();
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'platform' },
      projects: [
        { id: 'api', path: 'api', runtime: 'node', framework: 'nestjs' },
        { id: 'web', path: 'web', runtime: 'python', framework: 'fastapi' },
      ],
      projectTopology: topology(),
      contract: contract(),
      now: NOW,
      source: modelSource(),
    });

    expect(queryKnowledgeEntities(graph, 'endpoint').map((entity) => entity.label)).toEqual([
      'GET /health',
      'GET /users',
    ]);
    const evidence = queryKnowledgeEvidence(graph, 'GET /users');
    expect(evidence.found).toBe(true);
    expect(evidence.proofs[0]).toMatchObject({
      provider: 'openapi',
      artifact: 'api/openapi.yaml',
      pointer: '/paths/~1users/get',
      trust: 'authoritative',
    });
    const webProject = graph.entities.find(
      (entity) => entity.kind === 'project' && entity.projectId === 'web'
    );
    expect(webProject).toBeDefined();
    const pathResult = queryKnowledgePath(graph, webProject?.id ?? '', 'GET /users');
    expect(pathResult.found).toBe(true);
    expect(pathResult.hops.map((hop) => hop.kind)).toEqual(['depends-on', 'exposes', 'contains']);
    expect(pathResult.proofs.length).toBeGreaterThanOrEqual(3);
  });

  it('uses project scope to resolve otherwise ambiguous evidence and path targets', () => {
    const shared = {
      kind: 'symbol' as const,
      label: 'Charge',
      attributes: {},
      proofIds: [],
    };
    const graph = {
      schemaVersion: 'workspace-knowledge-graph.v1' as const,
      generatedAt: NOW,
      workspace: { name: 'platform' },
      source: modelSource(),
      entities: [
        {
          ...shared,
          id: 'symbol:a:charge',
          projectId: 'a',
          identity: {
            key: 'symbol:a:charge',
            scope: 'project' as const,
            aliases: [],
            fingerprint: 'a',
          },
        },
        {
          ...shared,
          id: 'symbol:b:charge',
          projectId: 'b',
          identity: {
            key: 'symbol:b:charge',
            scope: 'project' as const,
            aliases: [],
            fingerprint: 'b',
          },
        },
      ],
      relations: [],
      proofs: [],
      diagnostics: [],
      summary: { entityCount: 2, relationCount: 0, proofCount: 0, byKind: { symbol: 2 } },
    };

    expect(queryKnowledgeEvidence(graph, 'Charge').found).toBe(false);
    expect(queryKnowledgeEvidence(graph, 'Charge', 'a')).toMatchObject({
      found: true,
      target: { id: 'symbol:a:charge' },
    });
    expect(queryKnowledgePath(graph, 'Charge', 'Charge', 'b')).toMatchObject({
      found: true,
      resolvedFrom: 'symbol:b:charge',
      resolvedTo: 'symbol:b:charge',
    });
  });

  it('binds dynamic and configuration-driven API registration without fabricating endpoint handlers', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-dynamic-api-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputJson(path.join(workspacePath, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      generatedAt: NOW.toISOString(),
      workspace: { name: 'dynamic-api' },
      projects: [],
    });
    await fsExtra.outputJson(path.join(workspacePath, 'api', 'package.json'), {
      name: 'dynamic-api',
    });
    await fsExtra.outputFile(
      path.join(workspacePath, 'api', 'openapi.yaml'),
      [
        'openapi: 3.1.0',
        'info:',
        '  title: Dynamic API',
        '  version: 1.0.0',
        'paths:',
        '  /widgets:',
        '    get:',
        '      responses: {}',
      ].join('\n')
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'api', 'src', 'server.ts'),
      "export function install(app: any, generatedRouter: any) { app.use('/api', generatedRouter); }\n"
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'api', 'src', 'types.ts'),
      'export interface GenericAPIServer { name: string }\n'
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'dynamic-api' },
      projects: [{ id: 'api', path: 'api', runtime: 'node', framework: 'custom' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'api', path: 'api', runtime: 'node', framework: 'custom' }],
        edges: [],
        stats: {
          ...topology().stats,
          nodeCount: 1,
          edgeCount: 0,
          contractEdges: 0,
          authoritativeEdges: 0,
          orphanCount: 1,
          connectedNodeCount: 0,
          density: 0,
          edgeCoverageRatio: 0,
          evidenceCoverageRatio: 1,
        },
      },
      now: NOW,
      source: modelSource(),
    });

    const api = graph.entities.find((entity) => entity.kind === 'api');
    const endpoint = graph.entities.find((entity) => entity.kind === 'endpoint');
    const registration = graph.entities.find(
      (entity) =>
        entity.kind === 'runtime-unit' &&
        entity.attributes.mechanism === 'runtime-generated-routing'
    );
    expect(api).toBeDefined();
    expect(registration).toBeDefined();
    expect(
      graph.entities.filter(
        (entity) =>
          entity.kind === 'runtime-unit' &&
          entity.attributes.mechanism === 'runtime-generated-routing'
      )
    ).toHaveLength(1);
    expect(
      graph.relations.some(
        (relation) =>
          relation.kind === 'implements' &&
          relation.from === registration?.id &&
          relation.to === api?.id
      )
    ).toBe(true);
    expect(
      graph.relations.some(
        (relation) => relation.kind === 'implements' && relation.to === endpoint?.id
      )
    ).toBe(false);
    expect(graph.quality.bindingCoverage?.apiRuntimeRegistration).toMatchObject({
      eligibleCount: 1,
      boundCount: 1,
      unknownCount: 0,
      coverageRatio: 1,
    });
    expect(graph.quality.bindingCoverage?.apiImplementation).toMatchObject({
      eligibleCount: 1,
      boundCount: 0,
      unknownCount: 1,
      coverageRatio: 0,
    });
  });

  it('separates GraphQL executable documents from runtime-served schema APIs', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-graphql-doc-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputJson(path.join(workspacePath, 'web', 'package.json'), {
      name: 'graphql-client',
    });
    await fsExtra.outputFile(
      path.join(workspacePath, 'web', 'src', 'get-user.query.graphql'),
      'query GetUser($id: ID!) { user(id: $id) { id type } }\n'
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'web', 'src', 'user.fragment.graphql'),
      'fragment UserFields on User { id type }\n'
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'web', 'src', 'viewer.query.graphql'),
      '{ viewer { id } }\n'
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'graphql-client' },
      projects: [{ id: 'web', path: 'web', runtime: 'node' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'web', path: 'web', runtime: 'node' }],
        edges: [],
        stats: {
          ...topology().stats,
          nodeCount: 1,
          edgeCount: 0,
          contractEdges: 0,
          authoritativeEdges: 0,
          orphanCount: 1,
          connectedNodeCount: 0,
          density: 0,
          edgeCoverageRatio: 0,
          evidenceCoverageRatio: 1,
        },
      },
      now: NOW,
      source: modelSource(),
    });

    expect(graph.entities.filter((entity) => entity.kind === 'api')).toHaveLength(0);
    expect(
      graph.entities.find(
        (entity) =>
          entity.kind === 'symbol' &&
          entity.attributes.operationKind === 'query' &&
          entity.label === 'GetUser'
      )?.label
    ).toBe('GetUser');
    expect(
      graph.entities.find(
        (entity) => entity.kind === 'symbol' && entity.attributes.symbolKind === 'fragment'
      )?.label
    ).toBe('UserFields');
    expect(
      graph.entities.find(
        (entity) =>
          entity.kind === 'symbol' &&
          entity.attributes.operationKind === 'query' &&
          entity.label.startsWith('anonymous-')
      )
    ).toBeDefined();
    expect(graph.quality.bindingCoverage?.apiRuntimeRegistration).toEqual({
      eligibleCount: 0,
      boundCount: 0,
      unknownCount: 0,
      coverageRatio: null,
    });
  });

  it('binds a GraphQL schema API through a proof-carrying Rails mount', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-graphql-rails-'));
    tempDirs.push(workspacePath);
    await fsExtra.outputFile(
      path.join(workspacePath, 'api', 'Gemfile'),
      "source 'https://rubygems.org'\n"
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'api', 'schema.graphql'),
      'type Query { health: String! }\nextend type Query { viewer: String }\n'
    );
    await fsExtra.outputFile(
      path.join(workspacePath, 'api', 'config', 'routes.rb'),
      "Rails.application.routes.draw do\n  mount GraphqlSchema, at: '/graphql'\nend\n"
    );
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath,
      workspace: { name: 'graphql-rails' },
      projects: [{ id: 'api', path: 'api', runtime: 'ruby', framework: 'rails' }],
      projectTopology: {
        ...topology(),
        nodes: [{ id: 'api', path: 'api', runtime: 'ruby', framework: 'rails' }],
        edges: [],
        stats: {
          ...topology().stats,
          nodeCount: 1,
          edgeCount: 0,
          contractEdges: 0,
          authoritativeEdges: 0,
          orphanCount: 1,
          connectedNodeCount: 0,
          density: 0,
          edgeCoverageRatio: 0,
          evidenceCoverageRatio: 1,
        },
      },
      now: NOW,
      source: modelSource(),
    });

    const api = graph.entities.find(
      (entity) => entity.kind === 'api' && entity.attributes.surface === 'graphql-schema'
    );
    const registration = graph.entities.find(
      (entity) =>
        entity.kind === 'runtime-unit' &&
        entity.attributes.mechanism === 'runtime-generated-routing'
    );
    expect(api).toBeDefined();
    expect(registration).toBeDefined();
    expect(
      graph.relations.some(
        (relation) =>
          relation.kind === 'implements' &&
          relation.from === registration?.id &&
          relation.to === api?.id
      )
    ).toBe(true);
    expect(graph.quality.bindingCoverage?.apiRuntimeRegistration).toEqual({
      eligibleCount: 1,
      boundCount: 1,
      unknownCount: 0,
      coverageRatio: 1,
    });
  });
});
