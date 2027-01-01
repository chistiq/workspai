import {
  createWorkspaceKnowledgeGraphGeneration,
  sealWorkspaceKnowledgeGraph,
} from '../workspace-knowledge-graph-generation.js';
import { GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION } from '../graph-package-compatibility-renderer.js';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import fsExtra from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as graphPackageRuntime from '../graph-package-runtime.js';
import * as generationModule from '../workspace-knowledge-graph-generation.js';

import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS,
} from '../contracts/workspace-intelligence-runtime-registry.js';
import type { WorkspaceKnowledgeGraph } from '../contracts/workspace-knowledge-graph-contract.js';
import type { WorkspaceModel } from '../workspace-model.js';
import { hashWorkspaceModel } from '../workspace-model-hash.js';
import { readWorkspaceKnowledgeGraphSnapshot } from '../workspace-knowledge-graph-snapshot.js';
import {
  computeWorkspaceKnowledgeGraphInputFingerprint,
  inspectWorkspaceKnowledgeGraphInputs,
} from '../workspace-knowledge-graph.js';
import { buildCleanGitEnv } from '../utils/git-worktree.js';
import {
  writeWorkspaceArtifactJson,
  writeWorkspaceArtifactJsonSetAcrossRoots,
} from '../utils/artifact-path-compat.js';
import * as frames from '../utils/write-json-frames.js';
import { isAdmissibleWorkspaceKnowledgeGraph } from '../workspace-knowledge-graph-admission.js';

describe('workspace knowledge graph snapshot', () => {
  const roots: string[] = [];
  const execFileAsync = promisify(execFile);

  async function git(cwd: string, args: string[]): Promise<void> {
    await execFileAsync('git', args, { cwd, env: buildCleanGitEnv() });
  }

  const gitIdentity = [
    '-c',
    'user.email=test@workspai.local',
    '-c',
    'user.name=Workspai Test',
    '-c',
    'commit.gpgsign=false',
  ];

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => fsExtra.remove(root)));
  });

  async function saveGraph(root: string, graph: WorkspaceKnowledgeGraph): Promise<void> {
    await fsExtra.outputJson(
      path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      sealWorkspaceKnowledgeGraph(graph)
    );
  }

  async function fixture(options: { git?: boolean; nestedGitProject?: boolean } = {}): Promise<{
    root: string;
    model: WorkspaceModel;
    graph: WorkspaceKnowledgeGraph;
  }> {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-graph-snapshot-'));
    roots.push(root);
    const topology = {
      schemaVersion: 'workspace-dependency-graph.v1',
      generatedAt: '2026-08-10T00:00:00.000Z',
      nodes: options.nestedGitProject ? [{ id: 'app', path: 'app' }] : [],
      edges: [],
      stats: {
        nodeCount: options.nestedGitProject ? 1 : 0,
        edgeCount: 0,
        inferredEdges: 0,
        contractEdges: 0,
        manualEdges: 0,
        authoritativeEdges: 0,
        lowConfidenceEdges: 0,
        orphanCount: options.nestedGitProject ? 1 : 0,
        connectedNodeCount: 0,
        density: 0,
        edgeCoverageRatio: options.nestedGitProject ? 0 : 1,
        evidenceCoverageRatio: 1,
        hotspotCount: 0,
        hasCycle: false,
      },
    };
    const projects = options.nestedGitProject
      ? [{ name: 'app', path: 'app', runtime: 'rust', framework: 'rust' }]
      : [];
    const model = {
      schemaVersion: WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS.model,
      generatedAt: '2026-08-10T00:00:00.000Z',
      workspace: { name: 'snapshot', profile: 'polyglot' },
      projects,
      projectTopology: topology,
      graph: topology,
      evidence: {},
      summary: {
        projectCount: projects.length,
        runtimes: options.nestedGitProject ? ['rust'] : [],
        frameworks: options.nestedGitProject ? ['rust'] : [],
        firstClassProjects: 0,
        extendedProjects: 0,
        observedProjects: 0,
      },
    } as unknown as WorkspaceModel;
    const graph = {
      schemaVersion: WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS.knowledgeGraph,
      generatedAt: '2026-08-10T00:00:00.000Z',
      generation: createWorkspaceKnowledgeGraphGeneration([
        {
          scopeId: projects[0]?.name ?? 'workspace',
          graphContractId: 'fixture.graph',
          graphContractVersion: '1',
          inputsDigest: 'a'.repeat(64),
          providerSetDigest: 'b'.repeat(64),
          compositionPolicyDigest: 'c'.repeat(64),
        },
      ]),
      source: {
        kind: 'workspace-model',
        artifact: WORKSPACE_INTELLIGENCE_ARTIFACTS.model,
        hashAlgorithm: 'sha256',
        hash: hashWorkspaceModel(model),
      },
      workspace: { name: 'snapshot', profile: 'polyglot' },
      projectTopology: topology,
      entities: [],
      relations: [],
      proofs: [],
      providers: [],
      quality: {
        entityCount: 0,
        relationCount: 0,
        proofCount: 0,
        entityProofCoverageRatio: 1,
        relationProofCoverageRatio: 1,
        providerSuccessRatio: 1,
        conflictCount: 0,
        unknownCount: 0,
        portable: true,
        secretValuesEmitted: false,
      },
      diagnostics: [],
    } as unknown as WorkspaceKnowledgeGraph;
    const sourceRoot = options.nestedGitProject ? path.join(root, 'app') : root;
    await fsExtra.outputFile(path.join(sourceRoot, 'src', 'main.rs'), 'fn main() {}\n');
    if (options.git) {
      await git(root, ['init', '--quiet']);
      await git(root, ['add', 'src/main.rs']);
      await git(root, [...gitIdentity, 'commit', '--quiet', '-m', 'fixture']);
    }
    if (options.nestedGitProject) {
      await git(sourceRoot, ['init', '--quiet']);
      await git(sourceRoot, ['add', 'src/main.rs']);
      await git(sourceRoot, [...gitIdentity, 'commit', '--quiet', '-m', 'fixture']);
    }
    graph.source.inputs = await computeWorkspaceKnowledgeGraphInputFingerprint({
      workspacePath: root,
      projects: projects.map((project) => ({ id: project.name, path: project.path })),
      projectFileLimit: 100,
      workspaceFileLimit: 100,
    });
    await fsExtra.outputJson(path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.model), model);
    await saveGraph(root, graph);
    return { root, model, graph };
  }

  it('reuses a schema-valid graph bound to the persisted model hash', async () => {
    const { root } = await fixture();
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
      model: { workspace: { name: 'snapshot' } },
      graph: { workspace: { name: 'snapshot' } },
    });
    const result = await readWorkspaceKnowledgeGraphSnapshot(root);
    if (result.status !== 'hit') throw new Error('Expected snapshot hit.');
    expect(Object.isFrozen(result.graph)).toBe(true);
    expect(Object.isFrozen(result.graph.entities)).toBe(true);
    expect(Object.isFrozen(result.graph.generation?.scopes)).toBe(true);
  });

  it('keeps graph writes compact and rolls back a set that exceeds the reader budget', async () => {
    const { root, graph } = await fixture();
    const relativePath = WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph;
    const sealed = sealWorkspaceKnowledgeGraph(graph);
    const file = await writeWorkspaceArtifactJson(root, relativePath, sealed);
    const expected = JSON.stringify(sealed) + '\n';
    expect(await fsExtra.readFile(file, 'utf8')).toBe(expected);
    const peer = '.workspai/cache/transaction-peer.json';
    await writeWorkspaceArtifactJson(root, peer, { revision: 1 });
    const write = frames.writeJsonFrames;
    const spy = vi
      .spyOn(frames, 'writeJsonFrames')
      .mockImplementation((target, payload, options) => {
        if (payload !== sealed) return write(target, payload, options);
        expect(options).toEqual({
          compact: true,
          maxBytes: graphPackageRuntime.GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES,
        });
        return write(target, payload, { ...options, maxBytes: Buffer.byteLength(expected) - 1 });
      });
    try {
      await expect(
        writeWorkspaceArtifactJsonSetAcrossRoots(root, peer, [
          { rootPath: root, relativePath: peer, payload: { revision: 2 } },
          { rootPath: root, relativePath, payload: sealed },
        ])
      ).rejects.toThrow('Workspace graph snapshot exceeds');
    } finally {
      spy.mockRestore();
    }
    expect(await fsExtra.readJson(path.join(root, peer))).toEqual({ revision: 1 });
    expect(await fsExtra.readFile(file, 'utf8')).toBe(expected);
    expect(await readWorkspaceKnowledgeGraphSnapshot(root)).toMatchObject({ status: 'hit' });
  });

  it('uses Rust integrity and has no legacy integrity checker in the product module', async () => {
    const { root } = await fixture();
    expect(generationModule).not.toHaveProperty('workspaceKnowledgeGraphIntegrityMatches');
    expect(await readWorkspaceKnowledgeGraphSnapshot(root)).toMatchObject({
      status: 'hit',
      integrityAuthority: 'rust',
    });
  });

  it.each([3, 4])('reuses topology ratios published with %i decimal places', async (digits) => {
    const { root, model, graph } = await fixture();
    const projects = Array.from({ length: 6 }, (_, i) => ({
      name: `app-${i}`,
      path: `app-${i}`,
      runtime: 'rust',
      framework: 'rust',
    }));
    for (const project of projects)
      await fsExtra.outputFile(path.join(root, project.path, 'main.rs'), 'fn main() {}');
    model.projects = projects as WorkspaceModel['projects'];
    const topology = graph.projectTopology;
    topology.nodes = projects.map((p) => ({ id: p.name, path: p.path }));
    topology.edges = [
      {
        from: 'app-0',
        to: 'app-1',
        kind: 'package-dep',
        source: 'inferred',
        confidence: 'high',
        evidence: [],
      },
    ];
    const round = (n: number) => Math.round(n * 10 ** digits) / 10 ** digits;
    Object.assign(topology.stats, {
      nodeCount: 6,
      edgeCount: 1,
      inferredEdges: 1,
      connectedNodeCount: 2,
      orphanCount: 4,
      density: round(1 / 30),
      edgeCoverageRatio: round(2 / 6),
      evidenceCoverageRatio: 0,
    });
    model.projectTopology = topology;
    model.graph = topology;
    graph.source.hash = hashWorkspaceModel(model);
    graph.source.inputs = await computeWorkspaceKnowledgeGraphInputFingerprint({
      workspacePath: root,
      projects: projects.map((p) => ({ id: p.name, path: p.path })),
      projectFileLimit: 100,
      workspaceFileLimit: 100,
    });
    await fsExtra.outputJson(path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.model), model);
    await saveGraph(root, graph);
    expect(await readWorkspaceKnowledgeGraphSnapshot(root)).toMatchObject({ status: 'hit' });
    // A value between the two published representations is still invalid.
    topology.stats.density = 0.0332;
    await saveGraph(root, graph);
    expect(await readWorkspaceKnowledgeGraphSnapshot(root)).toEqual({
      status: 'miss',
      reason: 'invalid-graph',
    });
  });

  it('invalidates a pre-cutover provider result even when its model and inputs still match', async () => {
    const { root, graph } = await fixture();
    graph.providers = [
      {
        id: 'workspai.legacy.source',
        version: '1',
        status: 'passed',
        permission: 'filesystem-read',
        discoveredEntities: 0,
        discoveredRelations: 0,
        proofCount: 0,
        diagnostics: [],
      },
    ] as WorkspaceKnowledgeGraph['providers'];
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'source-mismatch',
    });
    graph.providers = [
      {
        id: 'scope:workspai.graph.package',
        version: GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION,
        status: 'passed',
        permission: 'filesystem-read',
        discoveredEntities: 0,
        discoveredRelations: 0,
        proofCount: 0,
        diagnostics: [],
      },
    ] as WorkspaceKnowledgeGraph['providers'];
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
    });
  });

  it.each(['EACCES', 'EPERM'])(
    'preserves %s during artifact lookup instead of reporting missing evidence',
    async (code) => {
      const { root } = await fixture();
      vi.spyOn(fsExtra, 'stat').mockRejectedValueOnce(Object.assign(new Error('denied'), { code }));
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'permission-denied',
      });
    }
  );

  it.each(['EACCES', 'EPERM'])(
    'preserves %s while validating live input inventory without accepting stale evidence',
    async (code) => {
      const { root } = await fixture();
      vi.spyOn(fsExtra, 'readdir').mockRejectedValueOnce(
        Object.assign(new Error('denied'), { code })
      );
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'permission-denied',
      });
    }
  );

  it.each([
    ['model', 'EACCES'],
    ['model', 'EPERM'],
    ['knowledgeGraph', 'EACCES'],
    ['knowledgeGraph', 'EPERM'],
  ] as const)(
    'preserves a %s read denied with %s instead of reporting invalid JSON',
    async (artifact, code) => {
      const { root } = await fixture();
      const deniedPath = path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS[artifact]);
      const error = Object.assign(new Error('denied'), { code });
      let graphReadSettled = false;
      const readGraph = graphPackageRuntime.readNodeWorkspaceSnapshot;
      const graphRead = vi.spyOn(graphPackageRuntime, 'readNodeWorkspaceSnapshot');
      if (artifact === 'knowledgeGraph') {
        graphRead.mockRejectedValueOnce(error);
      } else {
        graphRead.mockImplementationOnce((...args) =>
          readGraph(...args).finally(() => {
            graphReadSettled = true;
          })
        );
        const original = fsExtra.readFile;
        vi.spyOn(fsExtra, 'readFile').mockImplementation(async (file) => {
          if (String(file) === deniedPath) throw error;
          return original(file);
        });
      }
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'permission-denied',
      });
      if (artifact === 'model') expect(graphReadSettled).toBe(true);
    }
  );

  it.each(['missing', 'older', 'malformed', 'duplicate'] as const)(
    'rejects %s package generations even with live source fingerprints',
    async (mode) => {
      const { root, graph: fixtureGraph } = await fixture();
      const graph = structuredClone(fixtureGraph);
      if (mode === 'missing') delete graph.generation;
      else if (mode === 'older') graph.generation!.rendererVersion = '0.0.0';
      else if (mode === 'duplicate')
        graph.generation!.scopes.push({ ...graph.generation!.scopes[0]! });
      else graph.generation!.scopes[0]!.providerSetDigest = 'invalid';
      await saveGraph(root, graph);
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'incompatible-generation',
      });
    }
  );

  it('isolates filesystem and nested Git scopes from a foreign pre-push worktree', async () => {
    const host = await fixture({ git: true });
    const { root, graph } = await fixture({ nestedGitProject: true });
    const projects = [{ id: 'app', path: 'app' }];
    vi.stubEnv('GIT_DIR', path.join(host.root, '.git'));
    vi.stubEnv('GIT_WORK_TREE', host.root);
    vi.stubEnv('GIT_INDEX_FILE', path.join(host.root, '.git', 'index'));
    vi.stubEnv('GIT_PREFIX', 'packages/cli/');

    const fingerprint = () =>
      computeWorkspaceKnowledgeGraphInputFingerprint({
        workspacePath: root,
        projects,
        projectFileLimit: 100,
        workspaceFileLimit: 100,
      });
    expect(await fingerprint()).toEqual(graph.source.inputs);
    await fsExtra.writeFile(path.join(host.root, 'src/main.rs'), 'fn unrelated() {}');
    expect(await readWorkspaceKnowledgeGraphSnapshot(root)).toMatchObject({ status: 'hit' });
    await fsExtra.writeFile(path.join(root, 'app/src/main.rs'), 'fn changed() {}');
    expect(await readWorkspaceKnowledgeGraphSnapshot(root)).toMatchObject({
      status: 'miss',
      reason: 'live-input-mismatch',
    });
  });

  it('uses Git tree and worktree state and detects repeated edits to an already-modified file', async () => {
    const { root, graph } = await fixture({ git: true });
    expect(graph.source.inputs?.scopes[0]?.strategy).toBe('git-worktree-v2');
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
    });
    await fsExtra.outputFile(path.join(root, 'src', 'main.rs'), 'fn main() { println!("one"); }\n');
    const first = await computeWorkspaceKnowledgeGraphInputFingerprint({
      workspacePath: root,
      projects: [],
      projectFileLimit: 100,
      workspaceFileLimit: 100,
    });
    await fsExtra.outputFile(path.join(root, 'src', 'main.rs'), 'fn main() { println!("two"); }\n');
    const second = await computeWorkspaceKnowledgeGraphInputFingerprint({
      workspacePath: root,
      projects: [],
      projectFileLimit: 100,
      workspaceFileLimit: 100,
    });
    expect(first.hash).not.toBe(second.hash);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'live-input-mismatch',
    });
  });

  it.each(['filesystem', 'git'] as const)(
    'changes only the deepest owner when editing a nested project in a %s inventory',
    async (strategy) => {
      const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-nested-inputs-'));
      roots.push(root);
      const projects = [
        { id: 'worker', path: 'web/api[1]/jobs' },
        { id: 'web', path: 'web' },
        { id: 'api', path: 'web/api[1]' },
      ];
      const child = path.join(root, 'web/api[1]/jobs/task.py');
      await fsExtra.outputFile(path.join(root, 'README.md'), 'Workspace\n');
      await fsExtra.outputFile(path.join(root, 'web/index.ts'), 'export const web = 1;\n');
      await fsExtra.outputFile(path.join(root, 'web/api[1]/main.py'), 'value = 1\n');
      await fsExtra.outputFile(
        path.join(root, 'web/api[1]-old/local.ts'),
        'export const local = 1;\n'
      );
      await fsExtra.outputFile(child, 'task = 1\n');
      if (strategy === 'git') {
        await git(root, ['init', '--quiet']);
        await git(root, ['add', '.']);
        await git(root, [...gitIdentity, 'commit', '--quiet', '-m', 'fixture']);
      }
      const options = { workspacePath: root, projects, projectFileLimit: 2, workspaceFileLimit: 2 };
      const expected = await computeWorkspaceKnowledgeGraphInputFingerprint(options);
      expect(
        expected.scopes.map(({ id, fileCount, truncated }) => [id, fileCount, truncated])
      ).toEqual([
        ['api', 1, false],
        ['web', 2, false],
        ['worker', 1, false],
        ['workspace', 1, false],
      ]);
      const inspect = () =>
        inspectWorkspaceKnowledgeGraphInputs({ workspacePath: root, projects, expected });
      expect((await inspect()).matches).toBe(true);
      await fsExtra.writeFile(child, 'task = 2\n');
      expect((await inspect()).findings.map(({ scope }) => scope.id)).toEqual(['worker']);
      if (strategy === 'git') {
        await git(root, ['add', '.']);
        expect((await inspect()).findings.map(({ scope }) => scope.id)).toEqual(['worker']);
      }
      await fsExtra.writeFile(child, 'task = 1\n');
      if (strategy === 'git') await git(root, ['add', '.']);
      await fsExtra.writeFile(path.join(root, 'web/api[1]/other.py'), 'value = 2\n');
      expect((await inspect()).findings.map(({ scope }) => scope.id)).toEqual(['api']);
    }
  );

  it('keeps a root project and its linked descendant distinct through path aliases', async () => {
    const { root } = await fixture({ git: true });
    const child = path.join(root, 'packages/api');
    await fsExtra.outputFile(path.join(child, 'index.ts'), 'export const child = true;\n');
    const alias = `${root}-alias`;
    roots.push(alias);
    await fsExtra.symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const projects = [
      { id: 'root-app', path: '.' },
      { id: 'linked', path: 'external/linked', absolutePath: path.join(alias, 'packages/api') },
    ];
    const options = { workspacePath: root, projects, projectFileLimit: 10, workspaceFileLimit: 10 };
    const expected = await computeWorkspaceKnowledgeGraphInputFingerprint(options);
    expect(expected.scopes.map(({ id, fileCount }) => [id, fileCount])).toEqual([
      ['linked', 1],
      ['root-app', 1],
      ['workspace', 0],
    ]);
    await fsExtra.writeFile(path.join(child, 'index.ts'), 'export const child = false;\n');
    const validation = await inspectWorkspaceKnowledgeGraphInputs({
      workspacePath: root,
      projects,
      expected,
    });
    expect(validation.findings.map(({ scope }) => scope.id)).toEqual(['linked']);
  });

  it('validates a nested Git project without weakening the non-Git workspace scope', async () => {
    const { root, graph } = await fixture({ nestedGitProject: true });
    expect(graph.source.inputs?.scopes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'workspace', strategy: 'content-merkle-v1' }),
        expect.objectContaining({ kind: 'project', id: 'app', strategy: 'git-worktree-v2' }),
      ])
    );
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
    });

    await fsExtra.outputFile(
      path.join(root, 'app', 'src', 'main.rs'),
      'fn main() { println!("changed"); }\n'
    );
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'live-input-mismatch',
    });
  });

  it('identifies the changed logical project without exposing machine paths or source contents', async () => {
    const { root, graph } = await fixture({ nestedGitProject: true });
    await fsExtra.outputFile(
      path.join(root, 'app/src/main.rs'),
      'fn main() { println!("changed"); }\n'
    );
    const snapshot = await readWorkspaceKnowledgeGraphSnapshot(root, {
      includeInputDiagnostics: true,
    });
    expect(snapshot).toMatchObject({
      status: 'miss',
      reason: 'live-input-mismatch',
      inputValidation: {
        matches: false,
        omittedFindings: 0,
        findings: [
          {
            scope: { kind: 'project', id: 'app' },
            reason: 'content-changed',
            expectedHash: graph.source.inputs!.scopes.find((scope) => scope.id === 'app')!.hash,
          },
        ],
      },
    });
    expect(JSON.stringify(snapshot)).not.toContain(root);
    expect(JSON.stringify(snapshot)).not.toContain('println!');
    if (snapshot.status !== 'miss') throw new Error('Expected miss');
    expect(snapshot.inputValidation?.findings[0].actualHash).toMatch(/^[a-f0-9]{64}$/);
    // Existing callers retain their original, small failure envelope.
    expect(await readWorkspaceKnowledgeGraphSnapshot(root)).not.toHaveProperty('inputValidation');
  });

  it('bounds findings while validating every scope and preserving a false aggregate verdict', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-input-findings-'));
    roots.push(root);
    const projects = Array.from({ length: 10 }, (_, i) => ({
      id: `project-${i}`,
      path: `project-${i}`,
    }));
    for (const project of projects)
      await fsExtra.outputFile(path.join(root, project.path, 'main.py'), 'value = 1\n');
    const expected = await computeWorkspaceKnowledgeGraphInputFingerprint({
      workspacePath: root,
      projects,
      projectFileLimit: 100,
      workspaceFileLimit: 100,
    });
    expect(
      (await inspectWorkspaceKnowledgeGraphInputs({ workspacePath: root, projects, expected }))
        .matches
    ).toBe(true);
    for (const project of projects)
      await fsExtra.outputFile(path.join(root, project.path, 'main.py'), 'value = 2\n');
    const validation = await inspectWorkspaceKnowledgeGraphInputs({
      workspacePath: root,
      projects,
      expected,
    });
    expect(validation.matches).toBe(false);
    expect(validation.findings).toHaveLength(8);
    expect(validation.omittedFindings).toBe(2);
    expect(validation.findings.every((finding) => finding.scope.kind === 'project')).toBe(true);
  });

  it.each(['filesystem', 'git'] as const)(
    'ignores Python bytecode caches but detects new test sources in a %s inventory',
    async (inventory) => {
      const { root } = await fixture({ git: inventory === 'git' });
      const cache = 'tests/__pycache__/test_parser.cpython-313.pyc';
      await fsExtra.outputFile(path.join(root, cache), Buffer.from([0, 1, 2]));
      if (inventory === 'git') await git(root, ['add', '--force', cache]);
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
        status: 'hit',
      });

      await fsExtra.outputFile(path.join(root, 'tests/test_parser.py'), 'def test_parse(): pass\n');
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
        status: 'miss',
        reason: 'live-input-mismatch',
      });
    }
  );

  it('does not invalidate Git-backed graph evidence when managed outputs change', async () => {
    const { root } = await fixture({ git: true });
    const managedReport = path.join(root, '.workspai', 'reports', 'generated.json');
    await fsExtra.outputJson(managedReport, { generatedAt: '2026-01-01T00:00:00.000Z' });
    await git(root, ['add', '.workspai/reports/generated.json']);
    await git(root, [...gitIdentity, 'commit', '--quiet', '-m', 'track managed output']);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
    });

    await fsExtra.outputJson(managedReport, { generatedAt: '2026-01-02T00:00:00.000Z' });
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
    });
  });

  it('does not let generated agent projections invalidate their source graph', async () => {
    const { root } = await fixture({ git: true });
    await fsExtra.outputFile(
      path.join(root, 'AGENTS.md'),
      '<!-- WORKSPAI:PROJECT-GROUNDING:START -->\nGenerated entry\n<!-- WORKSPAI:PROJECT-GROUNDING:END -->\n'
    );
    await fsExtra.outputFile(path.join(root, 'GEMINI.md'), '@./AGENTS.md\n');
    await fsExtra.outputFile(
      path.join(root, '.amazonq', 'rules', 'workspai-agent-entry.md'),
      'Read AGENTS.md first.\n'
    );
    await fsExtra.outputFile(
      path.join(root, '.github', 'agents', 'workspai-repair.agent.md'),
      'Generated repair agent.\n'
    );

    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
    });

    await fsExtra.outputFile(path.join(root, 'AGENTS.md'), 'Regenerated entry\n');
    await fsExtra.outputFile(
      path.join(root, '.github', 'agents', 'workspai-repair.agent.md'),
      'Regenerated repair agent.\n'
    );
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
    });
  });

  it.each([
    ['filesystem-backed', false],
    ['Git-backed', true],
  ] as const)(
    'does not let runtime-owned workspace metadata invalidate a %s graph',
    async (_strategy, git) => {
      const { root } = await fixture({ git });
      const marker = path.join(root, '.workspai-workspace');
      await fsExtra.outputJson(marker, {
        signature: 'RAPIDKIT_WORKSPACE',
        metadata: { custom: { workspaiTelemetry: { commandUsage: { first: 1 } } } },
      });
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
        status: 'hit',
      });

      await fsExtra.outputJson(marker, {
        signature: 'RAPIDKIT_WORKSPACE',
        metadata: { custom: { workspaiTelemetry: { commandUsage: { first: 1, second: 1 } } } },
      });
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
        status: 'hit',
      });
    }
  );

  it.runIf(process.platform !== 'win32')(
    'keeps the Git strategy when the workspace path is a logical alias of the physical worktree',
    async () => {
      const { root } = await fixture({ git: true });
      const aliasedRoot = `${root}-alias`;
      roots.push(aliasedRoot);
      await fsExtra.symlink(root, aliasedRoot, 'dir');

      const fingerprint = await computeWorkspaceKnowledgeGraphInputFingerprint({
        workspacePath: aliasedRoot,
        projects: [],
        projectFileLimit: 100,
        workspaceFileLimit: 100,
      });

      expect(fingerprint.scopes[0]).toMatchObject({
        kind: 'workspace',
        strategy: 'git-worktree-v2',
      });
    }
  );

  it('rejects a graph whose source hash does not match the model', async () => {
    const { root, graph } = await fixture();
    graph.source.hash = '0'.repeat(64);
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'source-mismatch',
    });
  });

  it.each([
    [
      'modified',
      async (root: string) =>
        fsExtra.outputFile(
          path.join(root, 'src', 'main.rs'),
          'fn main() { println!("changed"); }\n'
        ),
    ],
    [
      'added',
      async (root: string) =>
        fsExtra.outputFile(path.join(root, 'src', 'added.ts'), 'export const added = true;\n'),
    ],
    ['deleted', async (root: string) => fsExtra.remove(path.join(root, 'src', 'main.rs'))],
  ])('rejects a snapshot when a live input is %s', async (_scenario, mutate) => {
    const { root } = await fixture();
    await mutate(root);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'live-input-mismatch',
    });
  });

  it('rejects legacy graph snapshots without a live-input fingerprint', async () => {
    const { root, graph } = await fixture();
    delete graph.source.inputs;
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'missing-input-fingerprint',
    });
  });

  it('rejects a tampered aggregate input hash even when every scope remains live', async () => {
    const { root, graph } = await fixture({ git: true });
    if (!graph.source.inputs) throw new Error('Expected graph input fingerprint.');
    graph.source.inputs.hash = 'f'.repeat(64);
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'live-input-mismatch',
    });
  });

  it('rejects snapshots containing explicitly stale proof evidence', async () => {
    const { root, graph } = await fixture();
    graph.proofs.push({
      id: 'stale',
      provider: 'workspai.graph.package',
      artifact: 'src/main.rs',
      observedAt: graph.generatedAt,
      derivation: 'extracted',
      trust: 'observed',
      confidence: 'high',
      freshness: 'stale',
    });
    graph.quality.proofCount = 1;
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'stale-proof',
    });
  });
  it.each(['entities', 'relations', 'proofs', 'providers', 'diagnostics'] as const)(
    'rejects malformed %s without throwing',
    async (collection) => {
      const { root, graph } = await fixture();
      (graph[collection] as unknown[]).push(null);
      await saveGraph(root, graph);
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'invalid-graph',
      });
    }
  );
  it('invalidates an incompatible renderer epoch', async () => {
    const { root, graph } = await fixture();
    graph.providers.push({
      id: 'workspai.graph.package',
      version: 'unsupported-renderer-epoch',
      status: 'passed',
      permission: 'filesystem-read',
      discoveredEntities: 0,
      discoveredRelations: 0,
      proofCount: 0,
      diagnostics: [],
    });
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'source-mismatch',
    });
  });

  it('rejects valid-looking body edits whose artifact integrity seal is stale', async () => {
    const { root, graph } = await fixture();
    const sealed = sealWorkspaceKnowledgeGraph(graph);
    sealed.entities.push({
      id: 'unbound',
      kind: 'file',
      label: 'x',
      identity: { key: 'x', scope: 'workspace', aliases: [], fingerprint: 'f'.repeat(64) },
      attributes: {},
      proofIds: [],
    });
    sealed.quality.entityCount = 1;
    await fsExtra.outputJson(
      path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      sealed
    );
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'integrity-mismatch',
    });
  });
  it('rejects duplicate and dangling project topology records', async () => {
    const { root, graph } = await fixture();
    graph.projectTopology.nodes.push(
      { id: 'duplicate', path: 'one' },
      { id: 'duplicate', path: 'two' }
    );
    graph.projectTopology.stats.nodeCount = 2;
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'invalid-graph',
    });
  });

  it.each(['completeness', 'bindingCoverage', 'entityProofCoverageRatio'] as const)(
    'rejects malformed optional quality %s before returning a graph',
    async (field) => {
      const { root, graph } = await fixture();
      (graph.quality as unknown as Record<string, unknown>)[field] = null;
      await saveGraph(root, graph);
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'invalid-graph',
      });
    }
  );

  it('rejects dangling proof memberships and foreign project ownership', async () => {
    const { root, graph } = await fixture();
    graph.entities.push({
      id: 'file',
      kind: 'file',
      label: 'file',
      identity: { key: 'file', scope: 'workspace', aliases: [], fingerprint: 'f'.repeat(64) },
      attributes: {},
      proofIds: ['missing'],
    });
    graph.quality.entityCount = 1;
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'invalid-graph',
    });
    graph.entities[0]!.proofIds = [];
    graph.entities[0]!.projectId = 'foreign';
    await saveGraph(root, graph);
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'invalid-graph',
    });
  });

  it('bounds oversized collections before inspecting their records', async () => {
    const { graph } = await fixture();
    graph.entities = new Array(1_000_001);
    expect(isAdmissibleWorkspaceKnowledgeGraph(graph)).toBe(false);
  });
});
