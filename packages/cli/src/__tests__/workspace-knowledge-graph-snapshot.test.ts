import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import fsExtra from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS,
} from '../contracts/workspace-intelligence-runtime-registry.js';
import type { WorkspaceKnowledgeGraph } from '../contracts/workspace-knowledge-graph-contract.js';
import type { WorkspaceModel } from '../workspace-model.js';
import { hashWorkspaceModel } from '../workspace-model-hash.js';
import { readWorkspaceKnowledgeGraphSnapshot } from '../workspace-knowledge-graph-snapshot.js';
import {
  buildWorkspaceKnowledgeGraph,
  computeWorkspaceKnowledgeGraphInputFingerprint,
  inspectWorkspaceKnowledgeGraphInputs,
} from '../workspace-knowledge-graph.js';
import { buildCleanGitEnv } from '../utils/git-worktree.js';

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
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => fsExtra.remove(root)));
  });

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
      nodes: [],
      edges: [],
      stats: { nodeCount: 0, edgeCount: 0, inferredEdges: 0, contractEdges: 0, manualEdges: 0 },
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
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name: 'snapshot', profile: 'polyglot' },
      projects: projects.map((project) => ({
        id: project.name,
        path: project.path,
        runtime: project.runtime,
      })),
      projectTopology: topology as WorkspaceKnowledgeGraph['projectTopology'],
      source: {
        kind: 'workspace-model',
        artifact: WORKSPACE_INTELLIGENCE_ARTIFACTS.model,
        hashAlgorithm: 'sha256',
        hash: hashWorkspaceModel(model),
      },
    });
    graph.source.inputs = await computeWorkspaceKnowledgeGraphInputFingerprint({
      workspacePath: root,
      projects: projects.map((project) => ({ id: project.name, path: project.path })),
      projectFileLimit: 100,
      workspaceFileLimit: 100,
    });
    await fsExtra.outputJson(path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.model), model);
    await fsExtra.outputJson(
      path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      graph
    );
    return { root, model, graph };
  }

  it('reuses a schema-valid graph bound to the persisted model hash', async () => {
    const { root } = await fixture();
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toMatchObject({
      status: 'hit',
      model: { workspace: { name: 'snapshot' } },
      graph: { workspace: { name: 'snapshot' } },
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
      const original = fsExtra.readJson;
      vi.spyOn(fsExtra, 'readJson').mockImplementation(async (file) => {
        if (String(file) === deniedPath) throw Object.assign(new Error('denied'), { code });
        return original(file);
      });
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'permission-denied',
      });
    }
  );

  it.each(['missing', 'older', 'malformed', 'duplicate'] as const)(
    'rejects %s provider generations even with live source fingerprints',
    async (mode) => {
      const { root, graph } = await fixture();
      if (mode === 'missing')
        graph.providers = graph.providers.filter(
          (provider) => provider.id !== 'test-source-evidence'
        );
      else if (mode === 'older')
        graph.providers.find((provider) => provider.id === 'source-structure')!.version = '0.0.0';
      else if (mode === 'duplicate') graph.providers.push({ ...graph.providers[0] });
      else graph.providers = [null] as unknown as WorkspaceKnowledgeGraph['providers'];
      await fsExtra.outputJson(
        path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
        graph
      );
      await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
        status: 'miss',
        reason: 'provider-mismatch',
      });
    }
  );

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
    await fsExtra.outputJson(
      path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      graph
    );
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
    await fsExtra.outputJson(
      path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      graph
    );
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'missing-input-fingerprint',
    });
  });

  it('rejects a tampered aggregate input hash even when every scope remains live', async () => {
    const { root, graph } = await fixture({ git: true });
    if (!graph.source.inputs) throw new Error('Expected graph input fingerprint.');
    graph.source.inputs.hash = 'f'.repeat(64);
    await fsExtra.outputJson(
      path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      graph
    );
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'live-input-mismatch',
    });
  });

  it('rejects snapshots containing explicitly stale proof evidence', async () => {
    const { root, graph } = await fixture();
    graph.proofs.push({ freshness: 'stale' } as WorkspaceKnowledgeGraph['proofs'][number]);
    await fsExtra.outputJson(
      path.join(root, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      graph
    );
    await expect(readWorkspaceKnowledgeGraphSnapshot(root)).resolves.toEqual({
      status: 'miss',
      reason: 'stale-proof',
    });
  });
});
