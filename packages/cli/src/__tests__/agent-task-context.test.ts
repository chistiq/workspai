import * as graphRuntime from '../graph-package-runtime.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execa } from 'execa';
import fsExtra from 'fs-extra';

import { agentTaskContextByteBudget, buildAgentTaskContext } from '../agent-task-context.js';
import { invokeMcpToolForTest } from '../workspace-mcp-serve.js';
import * as projectAgentEntry from '../project-agent-entry.js';
import * as graphSnapshot from '../workspace-knowledge-graph-snapshot.js';
import * as graphView from '../workspace-graph-search-view.js';
import * as graphConsumer from '../graph-package-consumer-adapter.js';
import { syncProjectIntelligenceLens } from '../project-intelligence-lens.js';
import { writeProjectWorkspaceLink } from '../project-workspace-link.js';
import { buildWorkspaceModel, writeWorkspaceModel } from '../workspace-model.js';
import { buildWorkspaceAgentContext, writeWorkspaceAgentContext } from '../workspace-context.js';
import {
  buildWorkspaceOperationalSkills,
  writeWorkspaceOperationalSkills,
} from '../workspace-operational-skills.js';
import {
  buildWorkspaceAgentReportsIndex,
  AGENT_REPORTS_INDEX_PATH,
} from '../workspace-agent-sync.js';
import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_SUPPLEMENTAL_ARTIFACTS,
} from '../contracts/workspace-intelligence-runtime-registry.js';
import { hashCanonicalJson } from '../workspace-model-hash.js';
import { buildPolyglotLifecyclePlan } from '../polyglot-lifecycle-plan.js';
import { buildProjectLifecycleContext } from '../project-lifecycle-context.js';
import { buildAgentBootstrapView } from '../agent-bootstrap-view.js';
import * as workspaceArtifacts from '../utils/artifact-path-compat.js';
import { getVenvPythonPath, portablePathFrom } from '../utils/platform-capabilities.js';

let projectPath: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await graphRuntime.disposeResidentSessions();
  if (projectPath) await rm(projectPath, { recursive: true, force: true });
  projectPath = undefined;
});

async function managedProject(
  location: 'linked' | 'parent' | 'managed-default' = 'linked',
  pathAlias = false,
  configure?: (sourcePath: string) => Promise<void>
) {
  projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-agent-context-managed-'));
  const fixtureRoot = pathAlias ? path.join(projectPath, 'path-alias') : projectPath;
  if (pathAlias) await symlink(projectPath, fixtureRoot, 'dir');
  const homeDir = path.join(projectPath, 'test-home');
  const workspacePath =
    location === 'parent'
      ? fixtureRoot
      : location === 'managed-default'
        ? path.join(homeDir, '.workspai', 'workspaces', 'workspai')
        : path.join(projectPath, 'workspace');
  const sourcePath = path.join(fixtureRoot, 'sources', 'api');
  await fsExtra.outputFile(path.join(workspacePath, '.workspai-workspace'), 'lab\n');
  await fsExtra.outputJson(path.join(workspacePath, '.rapidkit/workspace.json'), {
    workspace_name: 'lab',
    profile: 'polyglot',
  });
  const projects = ['api', 'worker'].map((name) => ({
    slug: name,
    relativePath: `external/${name}`,
    externalPath: path.join(fixtureRoot, 'sources', name),
    relationship: 'adopted',
    runtime: 'node',
    framework: 'generic',
    modules: [],
    ports: [],
    contracts: { owns: [], apis: [], publishes: [], consumes: [], dependsOn: [], env: [] },
  }));
  await fsExtra.outputJson(
    path.join(workspacePath, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract),
    {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'lab', profile: 'polyglot' },
      projects,
    }
  );
  for (const project of projects) {
    await fsExtra.outputJson(path.join(project.externalPath, 'package.json'), {
      name: project.slug,
      version: '1.0.0',
      workspaces: ['packages/*'],
      scripts: { test: 'node --test', build: 'tsc' },
    });
    await fsExtra.outputFile(
      path.join(project.externalPath, 'src/index.ts'),
      'export function retryDelay(attempt: number) { return attempt * 100; }\n'
    );
    await fsExtra.outputFile(
      path.join(project.externalPath, 'tests/retry.test.ts'),
      'retryDelay(1);\n'
    );
    await fsExtra.outputJson(path.join(project.externalPath, '.workspai/project.json'), {
      schema_version: '1.0',
      name: project.slug,
      runtime: 'node',
      framework: 'generic',
      adoption: { managed_by: 'workspai', mode: 'linked' },
    });
    await writeProjectWorkspaceLink({
      workspacePath,
      projectPath: project.externalPath,
      projectName: project.slug,
      relationship: 'adopted',
      relativePath: project.relativePath,
    });
  }
  const lens = {
    workspacePath,
    projectPath: sourcePath,
    projectName: 'api',
    relationship: 'adopted' as const,
    mode: 'managed' as const,
  };
  await syncProjectIntelligenceLens(lens);
  await fsExtra.outputJson(path.join(sourcePath, 'packages/ui/package.json'), {
    name: 'ui',
    scripts: { test: 'vitest run', build: 'vite build' },
  });
  await fsExtra.outputFile(
    path.join(sourcePath, 'packages/ui/src/widget.ts'),
    'export const widget = 1;\n'
  );
  await configure?.(sourcePath);
  const model = await buildWorkspaceModel({ workspacePath, includeEvidence: true });
  await writeWorkspaceModel(model, workspacePath);
  const context = await buildWorkspaceAgentContext({ workspacePath, model, agent: 'generic' });
  await writeWorkspaceAgentContext(context, workspacePath);
  await writeWorkspaceOperationalSkills({
    workspacePath,
    skills: buildWorkspaceOperationalSkills({ workspacePath, model, context }),
    generatedAt: new Date().toISOString(),
    write: true,
  });
  await fsExtra.outputJson(
    path.join(workspacePath, AGENT_REPORTS_INDEX_PATH),
    await buildWorkspaceAgentReportsIndex({ workspacePath })
  );
  await syncProjectIntelligenceLens(lens);
  return { workspacePath, sourcePath, homeDir };
}

async function readCanonicalGraphArtifacts(workspacePath: string) {
  return Promise.all(
    [WORKSPACE_INTELLIGENCE_ARTIFACTS.model, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph].map(
      async (relativePath) => {
        const artifact = path.join(workspacePath, relativePath);
        const [contents, stats] = await Promise.all([
          readFile(artifact, 'utf8'),
          fs.promises.stat(artifact),
        ]);
        return { contents, mtimeMs: stats.mtimeMs };
      }
    )
  );
}

describe('agent task context', () => {
  it('resolves a linked MCP member from its workspace registration and rejects stale identities', async () => {
    const { workspacePath, sourcePath } = await managedProject();
    const before = await readCanonicalGraphArtifacts(workspacePath);
    const args = { projectId: 'api', task: 'Inspect retryDelay', path: 'src/index.ts' };
    const invoke = () => invokeMcpToolForTest(workspacePath, 'prepareProjectTaskContext', args);
    const context = await invoke();
    expect(context).toMatchObject({
      status: 'ready',
      scope: {
        project: 'api',
        projectPath: 'external/api',
        binding: 'canonical-project-member',
        workspaceResolution: { source: 'explicit' },
      },
      graph: { status: 'results', scope: { project: 'api' } },
      lifecycle: { selection: { path: args.path } },
    });
    expect(JSON.stringify(context)).not.toContain(sourcePath);
    expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(before);

    // A placeholder at the portable identity is never a fallback for a lost registration.
    const contractPath = path.join(
      workspacePath,
      WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract
    );
    const contract = await fsExtra.readJson(contractPath);
    await fsExtra.outputFile(path.join(workspacePath, 'external/api/src/index.ts'), 'export {};');
    await fsExtra.writeJson(contractPath, { ...contract, projects: contract.projects.slice(1) });
    await expect(invoke()).rejects.toThrow(/registration/i);
    await fsExtra.writeJson(contractPath, {
      ...contract,
      projects: [
        ...contract.projects,
        { ...contract.projects[0], externalPath: contract.projects[1].externalPath },
      ],
    });
    await expect(invoke()).rejects.toThrow(/registration/i);
  });

  it('keeps task refusals inside the full budget and preserves stdin during recovery', async () => {
    const { sourcePath } = await managedProject();
    const task = 'Private task ' + '\\'.repeat(3900);
    for (const taskStdin of [true, false]) {
      const refusal = await buildAgentTaskContext({
        projectPath: sourcePath,
        task,
        taskStdin,
        maxBytes: 8192,
      });
      if (refusal.status !== 'insufficient-budget') throw new Error('Expected budget refusal');
      expect(refusal.recovery[0].command?.args).toContain('--task-stdin');
      const wire = JSON.stringify(refusal) + '\n';
      expect(wire).not.toContain('Private task');
      expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(8192);
    }
  });

  it('keeps a foreign Goal warning visible without exposing its repair route as a task continuation', async () => {
    const { sourcePath } = await managedProject();
    const receipt = await projectAgentEntry.buildAgentBootstrapReceipt({ startPath: sourcePath });
    receipt.activeGoal = {
      present: true,
      appliesToProject: false,
      status: 'invalid',
      id: 'goal-foreign',
      objective: 'Repair the other project',
      goalPack: 'workspace:.workspai/goals/foreign/goal-pack.json',
    };
    receipt.status = 'degraded';
    receipt.readiness.agentGrounding = 'degraded';
    receipt.checks = receipt.checks.filter((check) => check.id !== 'active-goal');
    receipt.checks.push({
      id: 'active-goal',
      status: 'warning',
      message: 'Foreign goal is invalid; project evidence remains usable.',
    });
    receipt.nextActions = ['workspai goal --status --json'];
    const { integrity, ...unsigned } = receipt;
    receipt.integrity = { ...integrity, payloadHash: hashCanonicalJson(unsigned) };
    const view = buildAgentBootstrapView(receipt, { projectTask: true });
    expect(view.status).toBe('degraded');
    if (view.status === 'insufficient-budget') throw new Error('Unexpected budget refusal');
    expect(view.activeGoal).toEqual({ present: true, appliesToProject: false, status: 'invalid' });
    expect(view.checks.findings.some((finding) => finding.id === 'active-goal')).toBe(true);
    expect(view.nextActions.join(' ')).toContain('Continue authorized project work');
    expect(view.nextActions.join(' ')).not.toContain('workspai goal');
    expect(JSON.stringify(view.requiredReadOrder)).not.toContain('goals/foreign');
  });
  it.each([
    { args: ['doctor', 'workspace', '--project', '--json'] },
    { args: ['doctor', 'project', '--workspace', '--json'] },
  ])('rejects contradictory Doctor scopes before collecting evidence: %j', async ({ args }) => {
    const result = await execa(process.execPath, [path.resolve('dist/index.js'), ...args], {
      reject: false,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain('scopes are mutually exclusive');
  });

  it('does not advertise a proven foreign Skill in the project host entry', async () => {
    const { workspacePath, sourcePath } = await managedProject();
    const indexPath = path.join(workspacePath, '.workspai/reports/workspace-skills-index.json');
    const index = await fsExtra.readJson(indexPath);
    index.skills.push({
      skillId: 'worker-specialist',
      title: 'Worker specialist',
      path: '.workspai/skills/worker-specialist.md',
      schemaVersion: 'workspace-operational-skill.v1',
      scopedProjects: ['worker'],
    });
    await fsExtra.writeJson(indexPath, index);
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath: sourcePath,
      projectName: 'api',
      relationship: 'adopted',
      mode: 'managed',
    });
    expect(
      await fsExtra.pathExists(path.join(sourcePath, '.agents/skills/worker-specialist/SKILL.md'))
    ).toBe(false);
    expect(
      await fsExtra.pathExists(
        path.join(sourcePath, '.agents/skills/workspai-node-runtime-validation/SKILL.md')
      )
    ).toBe(true);
  });
  it('enters a canonical linked project once and returns scoped evidence without repeating completed reads', async () => {
    const { sourcePath } = await managedProject();
    const projectGrounding = await readFile(
      path.join(sourcePath, '.workspai', 'PROJECT-GROUNDING.md'),
      'utf8'
    );
    const bootstrap = vi.spyOn(projectAgentEntry, 'buildAgentBootstrapReceipt');
    const snapshots = vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot');
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Fix retryDelay calculation and test retries',
      path: 'src/index.ts',
    });
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(snapshots).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('ready');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Unexpected budget refusal');
    expect(result.scope).toMatchObject({
      project: 'api',
      workspace: 'lab',
      projectPath: 'external/api',
      binding: 'canonical-project-member',
      workspaceResolution: {
        status: 'resolved',
        source: 'local-link',
        managedDefault: false,
      },
    });
    expect(result.execution).toMatchObject({
      cwdBase: 'canonical-project-root',
      sourceReadsChangeCwd: false,
      workspaceLocator: {
        base: 'canonical-workspace-root',
        resolveCommand: 'workspai project workspace status --json',
        resolveCommandCwd: '.',
        pathField: 'workspacePath',
      },
    });
    expect(result.delivery).toEqual({
      status: 'prepared',
      hostLoading: 'not-observed',
      modelCompliance: 'not-observed',
    });
    expect(result.graph.status).toBe('results');
    if (result.graph.status !== 'results' || result.grounding.status !== 'ready') {
      throw new Error('Expected complete managed evidence');
    }
    expect(result.graph.matches.length).toBeGreaterThan(0);
    expect(result.graph.matches.every((match) => !match.project || match.project === 'api')).toBe(
      true
    );
    expect(result.graph.proofs.some((proof) => proof.artifact.endsWith('src/index.ts'))).toBe(true);
    expect(result.grounding.requiredReadOrder.join('\n')).not.toMatch(
      /command:workspai (agent bootstrap|project workspace status|workspace graph search)/
    );
    expect(result.grounding.requiredReadOrder).not.toContain(
      result.grounding.canonicalEvidence.projectContext
    );
    expect(result.grounding.requiredReadOrder).not.toContain(
      result.grounding.canonicalEvidence.workspaceSkillsIndex
    );
    expect(result.skill).toMatchObject({
      scope: 'project',
      project: 'api',
      runtimes: ['node'],
      skillId: 'workspai-node-runtime-validation',
      authority: 'guidance-only',
    });
    expect(JSON.stringify(result.skill)).not.toContain('worker');
    expect(result.grounding.nextActions.join('\n')).not.toContain(
      'workspai workspace graph search'
    );
    expect(result.lifecycle).toMatchObject({
      status: 'ready',
      units: [{ manifest: 'package.json' }],
    });
    expect(result.budget.usedBytes).toBe(Buffer.byteLength(`${JSON.stringify(result)}\n`, 'utf8'));
    expect(JSON.stringify(result)).not.toContain(sourcePath);
    expect(result.operatingRules.join(' ')).toContain('never require or execute that file');
    expect(result.operatingRules.join(' ')).toContain('locators, not a reading checklist');
    expect(result.operatingRules.join(' ')).toContain('silence alone is not failure');
    expect(result.operatingRules.join(' ')).toContain('Scope is this project');
    expect(result.operatingRules.join(' ')).toContain('workspaceResolution is authoritative');
    expect(result.operatingRules.join(' ')).toContain('delivery.hostLoading/modelCompliance');
    expect(projectGrounding).toContain('scope.workspaceResolution');
    expect(projectGrounding).toContain('managedDefault');
    expect(projectGrounding).toContain('do not repeat an identical CLI or MCP query');

    const cli = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--task',
        'Inspect the widget',
        '--path',
        'packages/ui/src/widget.ts',
      ],
      { cwd: path.join(sourcePath, 'packages/ui'), reject: false }
    );
    expect(cli.exitCode).toBe(0);
    const installedPacket = JSON.parse(cli.stdout);
    expect(installedPacket).toMatchObject({
      status: 'ready',
      scope: { project: 'api', binding: 'canonical-project-member' },
      lifecycle: { status: 'ready', units: [{ manifest: 'packages/ui/package.json' }] },
    });
    expect(installedPacket.lifecycle.units[0].stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'test', command: 'npm run test', cwd: 'packages/ui' }),
      ])
    );
    expect(installedPacket.budget.usedBytes).toBe(Buffer.byteLength(`${cli.stdout}\n`, 'utf8'));
    expect(cli.stdout).not.toContain(sourcePath);

    const fromParent = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--task',
        'Inspect the widget',
        '--project',
        path.relative(projectPath!, sourcePath),
        '--path',
        'packages/ui/src/widget.ts',
        '--for-agent',
        'copilot',
      ],
      { cwd: projectPath! }
    );
    expect(JSON.parse(fromParent.stdout)).toMatchObject({
      status: 'ready',
      scope: { project: 'api', binding: 'canonical-project-member' },
      selection: { source: 'explicit-project', verifiedBy: 'canonical-membership' },
    });

    // Hosts may save plain JSON with a .txt suffix. Parsing must not execute it
    // or send the whole packet back into the conversation via an error stack.
    const savedOutput = path.join(projectPath!, 'host-output.txt');
    await writeFile(savedOutput, cli.stdout);
    const savedPacket = JSON.parse(await readFile(savedOutput, 'utf8'));
    const selected = JSON.stringify({
      status: savedPacket.status,
      scope: savedPacket.scope,
      findings: savedPacket.grounding?.checks?.findings,
      graph: { status: savedPacket.graph?.status, proofs: savedPacket.graph?.proofs },
      lifecycle: savedPacket.lifecycle,
      skill: savedPacket.skill,
      execution: savedPacket.execution,
    });
    expect(JSON.parse(selected)).toMatchObject({
      status: 'ready',
      scope: { project: 'api' },
      findings: [],
    });
    expect(selected.length).toBeLessThan(cli.stdout.length);

    const budgetRequest = 'x'.repeat(4000);
    const budgetRefusal = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--task',
        budgetRequest,
        '--max-bytes',
        '8192',
      ],
      { cwd: sourcePath, reject: false }
    );
    expect(budgetRefusal.exitCode).toBe(0);
    const budgetPacket = JSON.parse(budgetRefusal.stdout);
    expect(budgetPacket).toMatchObject({
      status: 'insufficient-budget',
      budget: { maxBytes: 8192, accounting: 'utf8-json-with-newline' },
      nextActions: [expect.any(String)],
    });
    expect(budgetPacket).not.toHaveProperty('grounding');

    const strictRefusal = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--task',
        budgetRequest,
        '--max-bytes',
        '8192',
        '--strict',
      ],
      { cwd: sourcePath, reject: false }
    );
    expect(strictRefusal.exitCode).toBe(2);
    expect(JSON.parse(strictRefusal.stdout)).toMatchObject({
      status: 'insufficient-budget',
      budget: { maxBytes: 8192 },
    });
  });

  it('does not misreport a stale project link as unmanaged or recommend adoption', async () => {
    const { workspacePath, sourcePath } = await managedProject();
    const contractPath = path.join(
      workspacePath,
      WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract
    );
    const contract = await fsExtra.readJson(contractPath);
    contract.projects = contract.projects.filter(
      (project: { slug: string }) => project.slug !== 'api'
    );
    await fsExtra.writeJson(contractPath, contract);

    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Explain why the retry test is failing',
    });

    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected partial context for stale binding');
    expect(result.scope.workspaceResolution).toEqual({
      status: 'blocked',
      source: 'none',
      managedDefault: false,
      reason: 'project.workspace.link-stale',
    });
    expect(result.scope.binding).toBe('resolution-blocked');
    expect(result.grounding).toMatchObject({ status: 'unavailable' });
    expect(result.graph).toMatchObject({ status: 'unavailable' });
    expect(result.nextActions.join(' ')).toContain('Do not treat this target as unmanaged');
    expect(result.nextActions.join(' ')).not.toContain('Workspai adoption is optional');
  });

  it('does not fall through a marked parent with missing membership to a project link', async () => {
    const { sourcePath } = await managedProject();
    await fsExtra.outputFile(path.join(projectPath!, '.workspai-workspace'), 'parent\n');

    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Explain the retry implementation',
    });

    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected blocked parent resolution');
    expect(result.scope.workspaceResolution).toEqual({
      status: 'blocked',
      source: 'none',
      managedDefault: false,
      reason: 'project.workspace.membership-missing',
    });
    expect(result.scope.binding).toBe('resolution-blocked');
    expect(result.grounding).toMatchObject({ status: 'unavailable' });
    expect(result.graph).toMatchObject({ status: 'unavailable' });
  });

  it('identifies an ancestor workspace as the selected project workspace', async () => {
    const { sourcePath } = await managedProject('parent');

    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Explain the retry implementation',
    });

    expect(result.status).toBe('ready');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Expected a task context for a parent workspace');
    expect(result.scope.workspaceResolution).toEqual({
      status: 'resolved',
      source: 'parent',
      managedDefault: false,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'resolves ancestor workspace evidence from a symlink-aliased fixture root',
    async () => {
      const { sourcePath } = await managedProject('parent', true);
      const result = await buildAgentTaskContext({
        projectPath: sourcePath,
        task: 'Explain the retry implementation',
      });
      expect(result.status).toBe('ready');
      if (result.status !== 'ready') throw new Error('Expected ready context from aliased root');
      expect(result.scope.workspaceResolution).toEqual({
        status: 'resolved',
        source: 'parent',
        managedDefault: false,
      });
      expect(result.graph.status).toBe('results');
      expect(result.grounding.status).toBe('ready');
    }
  );

  it('distinguishes a linked managed-default workspace without emitting its path', async () => {
    const { sourcePath, homeDir } = await managedProject('managed-default');
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', homeDir);

    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Explain the retry implementation',
    });

    expect(result.status).toBe('ready');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Expected a task context for the managed default workspace');
    expect(result.scope.workspaceResolution).toEqual({
      status: 'resolved',
      source: 'local-link',
      managedDefault: true,
    });
    expect(JSON.stringify(result)).not.toContain(homeDir);
  });

  it.each(['parent', 'managed-default'] as const)(
    'reports a test-only Python fallback from the verified %s workspace',
    async (location) => {
      const unit = 'services/reader';
      const source = `${unit}/reader.py`;
      const { sourcePath, workspacePath, homeDir } = await managedProject(
        location,
        false,
        async (root) => {
          await fsExtra.outputFile(
            path.join(root, unit, 'pyproject.toml'),
            '[project]\nname = "reader"\nversion = "1.0.0"\n'
          );
          await fsExtra.outputFile(path.join(root, source), 'def read():\n    return 1\n');
          await fsExtra.outputFile(
            path.join(root, unit, 'tests/test_reader.py'),
            'import unittest\n'
          );
        }
      );
      vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', homeDir);
      vi.stubEnv('WORKSPAI_PYTHON', '');
      vi.stubEnv('VIRTUAL_ENV', '');
      const interpreter = getVenvPythonPath(path.join(workspacePath, '.venv'));
      await fsExtra.outputFile(interpreter, '', { mode: 0o755 });
      const workspacePython = {
        executable: `workspace:${portablePathFrom(workspacePath, interpreter)}`,
        dependencies: 'not-observed',
      };
      const request = {
        projectPath: sourcePath,
        task: 'Verify the reader behavior',
        path: source,
        view: 'route' as const,
      };
      const route = await buildAgentTaskContext(request);
      expect(route).toMatchObject({
        scope: {
          project: 'api',
          workspaceResolution: {
            source: location === 'parent' ? 'parent' : 'local-link',
            managedDefault: location === 'managed-default',
          },
        },
        actions: expect.arrayContaining([
          expect.objectContaining({
            id: 'lifecycle.test',
            cwd: unit,
            manifest: `${unit}/pyproject.toml`,
            argvSequence: [
              expect.objectContaining({ args: ['-m', 'unittest', 'discover', '-s', 'tests'] }),
            ],
            workspacePython,
          }),
        ]),
      });
      expect(JSON.stringify(route)).not.toContain(workspacePath);
      const plan = buildProjectLifecycleContext(sourcePath, {
        path: source,
        requireExistingPath: true,
      });
      expect(plan).toMatchObject({
        units: [
          {
            stages: expect.arrayContaining([
              expect.objectContaining({ stage: 'test', cwd: unit, workspacePython }),
            ]),
          },
        ],
      });
      if (!('units' in plan)) throw new Error('Expected the Python lifecycle plan');
      expect(plan.units[0].stages.find(({ stage }) => stage === 'init')).not.toHaveProperty(
        'workspacePython'
      );
      const focused = await buildAgentTaskContext({
        ...request,
        path: `${unit}/tests/test_reader.py`,
      });
      expect(focused).toMatchObject({
        actions: expect.arrayContaining([
          expect.objectContaining({
            id: 'lifecycle.test',
            cwd: unit,
            focus: `${unit}/tests/test_reader.py`,
            workspacePython,
            argvSequence: [
              expect.objectContaining({
                args: ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_reader.py'],
              }),
            ],
          }),
        ]),
      });

      await fsExtra.outputFile(getVenvPythonPath(path.join(sourcePath, '.venv')), '', {
        mode: 0o755,
      });
      const localRoute = await buildAgentTaskContext(request);
      if (!('actions' in localRoute)) throw new Error('Expected the local test route');
      const localCheck = localRoute.actions.find(({ id }) => id === 'lifecycle.test');
      expect(localCheck).toMatchObject({ cwd: unit, manifest: `${unit}/pyproject.toml` });
      expect(localCheck).not.toHaveProperty('workspacePython');
      expect(localRoute.execution.preflight).toBeUndefined();
    }
  );

  it('reports an unlinked source as unmanaged without claiming host tool availability', async () => {
    const { sourcePath } = await managedProject();
    await fsExtra.remove(path.join(sourcePath, '.workspai/workspace-link.local.json'));
    const snapshot = vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot');

    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Explain the retry implementation',
    });

    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected partial context without a binding');
    expect(result.scope.workspaceResolution).toEqual({
      status: 'unmanaged',
      source: 'none',
      managedDefault: false,
    });
    expect(result.graph).toMatchObject({
      status: 'unavailable',
      userAction: {
        kind: 'request-project-graph-access',
        status: 'requires-consent',
        managedDefaultOption: '--workspace-default',
        explicitWorkspaceOption: '--workspace',
      },
    });
    if (result.graph.status !== 'unavailable')
      throw new Error('Expected Graph access guidance on unavailable evidence');
    expect(result.graph.userAction?.message).toContain('Ask once');
    expect(snapshot).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(projectPath);
    expect(result.delivery).toEqual({
      status: 'prepared',
      hostLoading: 'not-observed',
      modelCompliance: 'not-observed',
    });
  });

  it.each(['EACCES', 'EPERM'])(
    'requests host read access to the existing link when canonical Graph reading fails with %s',
    async (code) => {
      const { sourcePath, workspacePath } = await managedProject();
      const graphPath = path.join(workspacePath, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph);
      const linkPath = path.join(sourcePath, '.workspai/workspace-link.local.json');
      const originalLink = await readFile(linkPath, 'utf8');
      const originalRead = graphRuntime.readNodeWorkspaceSnapshot;
      vi.spyOn(graphRuntime, 'readNodeWorkspaceSnapshot').mockImplementation((file) => {
        if (file === graphPath)
          return Promise.reject(Object.assign(new Error('local path must stay private'), { code }));
        return originalRead(file);
      });

      const result = await buildAgentTaskContext({
        projectPath: sourcePath,
        task: 'Inspect retryDelay',
        path: 'src/index.ts',
      });
      expect(result.status).toBe('partial');
      if (result.status !== 'partial') throw new Error('Expected an access-limited packet');
      expect(result.scope.workspaceResolution).toMatchObject({
        status: 'resolved',
        source: 'local-link',
      });
      expect(result.graph).toMatchObject({
        status: 'unavailable',
        reason: expect.stringContaining('permission-denied'),
        userAction: {
          kind: 'request-filesystem-read',
          retry: 'same-command',
          target: 'project-workspace-evidence',
        },
      });
      expect(JSON.stringify(result)).not.toContain(workspacePath);
      expect(JSON.stringify(result)).not.toContain('local path must stay private');
      expect(result.lifecycle.status).toBe('ready');
      expect(await readFile(linkPath, 'utf8')).toBe(originalLink);
      vi.restoreAllMocks();
      const retried = await buildAgentTaskContext({
        projectPath: sourcePath,
        task: 'Inspect retryDelay',
        path: 'src/index.ts',
      });
      expect(retried).toMatchObject({ status: 'ready', graph: { status: 'results' } });
    }
  );

  it('preserves a snapshot permission failure as a host access request without recommending refresh', async () => {
    const { sourcePath } = await managedProject();
    vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot').mockResolvedValue({
      status: 'miss',
      reason: 'permission-denied',
    });
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
    });
    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected partial context');
    expect(result.graph).toMatchObject({
      userAction: { kind: 'request-filesystem-read', retry: 'same-command' },
    });
    expect(result.nextActions.join(' ')).not.toContain('Refresh canonical workspace intelligence');
  });

  it('does not request host permission for malformed Graph evidence', async () => {
    const { sourcePath, workspacePath } = await managedProject();
    await fsExtra.writeFile(
      path.join(workspacePath, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph),
      '{broken-json'
    );
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
    });
    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected invalid evidence to be withheld');
    expect(result.graph).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('invalid-graph'),
    });
    expect(result.graph).not.toHaveProperty('userAction');
  });

  it('treats an empty completed Graph query as no matches instead of an access failure', async () => {
    const { sourcePath } = await managedProject();
    const result = await buildAgentTaskContext({ projectPath: sourcePath, task: 'zxqvjsapntrxe' });
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Expected task context');
    expect(result.graph).toMatchObject({
      status: 'results',
      retrieval: { status: 'no-matches' },
      matches: [],
    });
    expect(result.graph).not.toHaveProperty('userAction');
    expect(result.nextActions[0]).toContain('graph.retrieval.status=no-matches');
  });

  it('does not misclassify denied membership reads as a stale link or try the default workspace', async () => {
    const { sourcePath, workspacePath } = await managedProject();
    const contractPath = path.join(workspacePath, '.workspai/workspace.contract.json');
    const originalRead = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
      if (String(args[0]) === contractPath)
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return Reflect.apply(originalRead, fs, args);
    });
    const snapshot = vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot');
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
    });
    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected partial context');
    expect(result.graph).toMatchObject({
      userAction: { kind: 'request-filesystem-read', retry: 'same-command' },
    });
    expect(snapshot).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(workspacePath);
  });

  it('rejects a changed link binding before reading or requesting host access to its declared workspace', async () => {
    const { sourcePath, workspacePath } = await managedProject();
    const linkPath = path.join(sourcePath, '.workspai/workspace-link.local.json');
    const link = JSON.parse(await readFile(linkPath, 'utf8'));
    link.workspace.root = path.join(workspacePath, 'unverified');
    await writeFile(linkPath, JSON.stringify(link));
    const unverifiedContract = path.join(link.workspace.root, '.workspai/workspace.contract.json');
    const originalRead = fs.readFileSync;
    let readUnverifiedTarget = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
      if (String(args[0]) === unverifiedContract) {
        readUnverifiedTarget = true;
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return Reflect.apply(originalRead, fs, args);
    });
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
    });
    if (result.status !== 'partial')
      throw new Error('Expected the unverified binding to be blocked');
    expect(readUnverifiedTarget).toBe(false);
    expect(result.scope.workspaceResolution).toMatchObject({
      status: 'blocked',
      reason: 'project.workspace.link-stale',
    });
    expect(result.graph).not.toMatchObject({ userAction: { kind: 'request-filesystem-read' } });
  });

  it('keeps returned Graph results usable when unrelated grounding findings make the packet partial', async () => {
    const { sourcePath } = await managedProject();
    const receipt = await projectAgentEntry.buildAgentBootstrapReceipt({ startPath: sourcePath });
    receipt.status = 'degraded';
    receipt.readiness.agentGrounding = 'degraded';
    receipt.activeGoal = {
      present: true,
      appliesToProject: false,
      status: 'invalid',
      id: 'foreign-goal',
      objective: 'Repair worker',
    };
    receipt.checks = receipt.checks.filter((check) => check.id !== 'active-goal');
    receipt.checks.push({
      id: 'active-goal',
      status: 'warning',
      message: 'A foreign Goal is invalid.',
    });
    receipt.nextActions = [
      'workspai goal --status --json',
      'workspai workspace intelligence run --for-agent generic --strict --json',
      'workspai agent bootstrap --for-agent generic --strict --json',
    ];
    receipt.checks.push({
      id: 'verification-freshness',
      status: 'warning',
      message: 'A verification report is stale; structural evidence is current.',
    });
    const { integrity: _integrity, ...payload } = receipt;
    receipt.integrity.payloadHash = hashCanonicalJson(payload);
    vi.spyOn(projectAgentEntry, 'buildAgentBootstrapReceipt').mockResolvedValue(receipt);
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
    });
    expect(result).toMatchObject({
      status: 'partial',
      grounding: { status: 'degraded' },
      graph: { status: 'results' },
    });
    if (result.status !== 'partial') throw new Error('Expected partial context');
    expect(result.nextActions[0]).toContain('graph.status=results');
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
      view: 'route',
    });
    expect(route).toMatchObject({
      grounding: { activeGoal: { appliesToProject: false, status: 'invalid' } },
    });
    expect(JSON.stringify(route)).not.toContain('foreign-goal');
    expect(route).not.toHaveProperty('grounding.goalEvidence');
    expect(result.graph).not.toHaveProperty('userAction');
    if (result.grounding.status !== 'degraded') throw new Error('Expected advisory grounding');
    expect(result.grounding.nextActions.join(' ')).not.toMatch(
      /workspai (goal|workspace intelligence|agent bootstrap)/
    );
    expect(result.grounding.checks.findings).toHaveLength(2);
  });

  it('reads only the exact project Graph from the managed default after explicit workspace selection', async () => {
    const { sourcePath, homeDir } = await managedProject('managed-default');
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', homeDir);
    const linkPath = path.join(sourcePath, '.workspai/workspace-link.local.json');
    await fsExtra.remove(linkPath);

    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Explain the retry implementation',
      managedDefaultWorkspace: true,
    });

    expect(result.status).toBe('ready');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Expected project-scoped context after workspace selection');
    expect(result.scope.workspaceResolution).toEqual({
      status: 'resolved',
      source: 'explicit',
      managedDefault: true,
    });
    expect(result.scope.binding).toBe('canonical-project-member');
    expect(result.graph.status).toBe('results');
    expect(JSON.stringify(result)).not.toContain(homeDir);
    expect(await fsExtra.pathExists(linkPath)).toBe(false);
  });

  it('does not read or relink when an explicitly selected workspace lacks exact project membership', async () => {
    const { sourcePath } = await managedProject();
    const wrongWorkspace = path.join(projectPath!, 'other-workspace');
    await fsExtra.outputFile(path.join(wrongWorkspace, '.workspai-workspace'), 'other\n');
    await fsExtra.outputJson(path.join(wrongWorkspace, '.rapidkit/workspace.json'), {
      workspace_name: 'other',
      profile: 'polyglot',
    });
    const linkPath = path.join(sourcePath, '.workspai/workspace-link.local.json');
    const originalLink = await readFile(linkPath, 'utf8');
    const snapshot = vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot');

    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Explain the retry implementation',
      canonicalWorkspacePath: wrongWorkspace,
    });

    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected a safe native fallback');
    expect(result.scope.workspaceResolution).toMatchObject({
      status: 'blocked',
      reason: 'project.workspace.membership-missing',
    });
    expect(result.graph).toMatchObject({
      status: 'unavailable',
      userAction: {
        kind: 'request-project-graph-access',
        status: 'workspace-choice-unverified',
      },
    });
    expect(await readFile(linkPath, 'utf8')).toBe(originalLink);
    expect(snapshot).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(wrongWorkspace);
  });

  it('retains independently current source discovery when another project changes', async () => {
    const { sourcePath } = await managedProject();
    await fsExtra.outputFile(
      path.resolve(sourcePath, '../worker/src/index.ts'),
      'export const changed = true;\n'
    );
    const snapshot = vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot');
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Fix retryDelay',
      path: 'src/index.ts',
    });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('partial');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Expected partial packet');
    expect(result.graph).toMatchObject({
      status: 'results',
      validation: { scope: 'project-source-only', liveInputsValidated: true },
      scope: { project: 'api' },
      matches: expect.arrayContaining([expect.objectContaining({ label: 'retryDelay' })]),
    });
    expect(result.graph).not.toHaveProperty('expand');
    expect(result.grounding).toMatchObject({
      status: 'blocked',
      claims: { architecture: 'prohibited' },
      checks: {
        findings: expect.arrayContaining([
          expect.objectContaining({
            id: 'live-inputs',
            inputValidation: expect.objectContaining({ matches: false }),
          }),
        ]),
      },
    });
    expect(result.lifecycle.status).toBe('ready');
    expect(result.nextActions.join(' ')).toContain('continue authorized native project work');
    expect(JSON.stringify(result)).not.toContain(sourcePath);
  });

  it('keeps a failed snapshot read unavailable without retrying discovery inside the same packet', async () => {
    const { sourcePath } = await managedProject();
    const snapshot = vi
      .spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot')
      .mockRejectedValueOnce(new Error('Unavailable filesystem'));
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
      path: 'src/index.ts',
    });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('partial');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Expected partial packet');
    expect(result.graph).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('input-scan-failed'),
    });
    expect(result.lifecycle.status).toBe('ready');
  });

  it('routes the installed CLI to scoped source and manifest evidence in a smaller packet', async () => {
    const { sourcePath, workspacePath } = await managedProject();
    const args = [
      path.resolve('dist/index.js'),
      'agent',
      'context',
      '--project',
      '.',
      '--task',
      'Fix retryDelay calculation and test retries',
      '--path',
      'src/index.ts',
    ];
    const full = await execa(process.execPath, args, { cwd: sourcePath });
    const { stdout } = await execa(process.execPath, [...args, '--view', 'route'], {
      cwd: sourcePath,
    });
    const route = JSON.parse(stdout);
    expect(route).toMatchObject({
      schemaVersion: 'workspai.agent-task-route.v1',
      status: 'ready',
      scope: JSON.parse(full.stdout).scope,
      host: { availability: 'not-observed', permission: 'not-observed', execution: 'not-observed' },
      actions: [
        {
          id: 'source.inspect',
          files: expect.arrayContaining([
            expect.objectContaining({ path: 'src/index.ts', evidenceId: expect.any(String) }),
            expect.objectContaining({ path: 'tests/retry.test.ts' }),
          ]),
        },
        {
          id: 'lifecycle.test',
          cwd: '.',
          manifest: 'package.json',
          command: 'npm run test',
          provenance: 'manifest-derived',
        },
      ],
    });
    expect(route.graph.evidence.args).toEqual(
      expect.arrayContaining(['--scope', 'project:api', '--expected-graph-hash'])
    );
    const evidenceId: string = route.actions[0].files[0].evidenceId;
    const graphArgs: string[] = route.graph.evidence.args;
    const expanded = await execa(
      process.execPath,
      [args[0], ...graphArgs.map((value) => (value === '<id>' ? evidenceId : value))],
      { cwd: sourcePath }
    );
    expect(JSON.parse(expanded.stdout)).toMatchObject({ found: true });
    expect(route.budget.usedBytes).toBe(Buffer.byteLength(`${stdout}\n`));
    expect(route.budget.usedBytes).toBeLessThan(Buffer.byteLength(full.stdout) / 2);
    expect(stdout).not.toContain(workspacePath);
    expect(stdout).not.toContain('Fix retryDelay calculation and test retries');
    const { integrity, ...payload } = route;
    expect(integrity.payloadHash).toBe(
      createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    );

    const short = await execa(
      process.execPath,
      [...args, '--view', 'route', '--max-bytes', '1024', '--strict'],
      {
        cwd: sourcePath,
        reject: false,
      }
    );
    const refusal = JSON.parse(short.stdout);
    expect(short.exitCode).toBe(2);
    expect(refusal.status).toBe('insufficient-budget');
    expect(refusal).not.toHaveProperty('actions');
    expect(refusal.budget.usedBytes).toBeLessThanOrEqual(1024);
    const retried = await execa(
      process.execPath,
      [...args, '--view', 'route', '--max-bytes', String(refusal.budget.requiredBytes)],
      { cwd: sourcePath }
    );
    expect(JSON.parse(retried.stdout).actions).toEqual(route.actions);
  });

  it('does not pick the root test when a workspace member may own the change', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-task-route-monorepo-'));
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'route-root',
      workspaces: ['packages/*'],
      scripts: { test: 'node --test' },
    });
    await fsExtra.outputJson(path.join(projectPath, 'packages/ui/package.json'), {
      name: 'route-ui',
      scripts: { test: 'node --test' },
    });
    await fsExtra.outputFile(
      path.join(projectPath, 'packages/ui/widget.js'),
      'export const widget = true;\n'
    );
    const request = { projectPath, view: 'route' as const, task: 'Fix the widget' };
    const ambiguous = await buildAgentTaskContext(request);
    expect(ambiguous).toMatchObject({
      status: 'partial',
      actions: [
        { id: 'source.search' },
        {
          id: 'lifecycle.select',
          cwd: '.',
          args: expect.arrayContaining(['<verified-source-path>']),
        },
        { id: 'graph.access', when: 'graph-needed', approval: 'canonical-workspace-selection' },
      ],
    });
    const selected = await buildAgentTaskContext({ ...request, path: 'packages/ui/widget.js' });
    expect(selected).toMatchObject({
      actions: [
        { id: 'source.inspect', files: [{ path: 'packages/ui/widget.js' }] },
        {
          id: 'lifecycle.test',
          cwd: 'packages/ui',
          workspaceOwner: { root: '.', manifest: 'package.json' },
        },
        { id: 'graph.access' },
      ],
    });
  });

  it('routes declared lint, build and UI observation even when there is no test script', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-task-validation-'));
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'review-ui',
      scripts: {
        lint: 'eslint .',
        typecheck: 'tsc --noEmit',
        build: 'vite build',
        prebuild: 'npm run check:content',
        'check:content': 'node check-content.js',
        dev: 'vite',
      },
    });
    const target = 'src/View.tsx';
    await fsExtra.outputFile(path.join(projectPath, target), 'export const View = () => null;');
    const request = { projectPath, task: 'Improve keyboard navigation', path: target };
    const route = await buildAgentTaskContext({ ...request, view: 'route' });
    expect(route).toMatchObject({
      status: 'partial',
      host: { availability: 'not-observed', permission: 'not-observed', execution: 'not-observed' },
      actions: [
        { id: 'source.inspect', files: [{ path: target }] },
        {
          id: 'lifecycle.review',
          reason: 'no-suggested-test',
          validation: {
            checks: [
              {
                kind: 'lint',
                manifest: 'package.json',
                cwd: '.',
                effect: 'execute-project-check',
                provenance: 'declared-script',
                argvSequence: [{ executable: 'npm', args: ['run', 'lint'] }],
              },
              { kind: 'typecheck', command: 'npm run typecheck' },
              { kind: 'build', command: 'npm run build', hookScripts: ['prebuild'] },
            ],
            behavior: {
              kind: 'ui-observation',
              source: target,
              hostAvailability: 'not-observed',
              preview: {
                effect: 'start-local-process',
                cwd: '.',
                argvSequence: [{ executable: 'npm', args: ['run', 'dev'] }],
              },
            },
          },
        },
        { id: 'graph.access' },
      ],
    });
    const wire = JSON.stringify(route);
    expect(wire).not.toContain('check-content.js');
    expect(wire).not.toContain('Improve keyboard navigation');
    expect(wire).not.toContain('check:content');

    const plan = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'project',
        'lifecycle',
        'plan',
        '--path',
        target,
        '--strict',
        '--json',
      ],
      { cwd: projectPath }
    );
    if (!('actions' in route)) throw new Error('Expected a task route');
    const check = route.actions.find((action) => action.id === 'lifecycle.review');
    expect(JSON.parse(plan.stdout).validation).toEqual(check?.validation);
  });

  it('treats navigation verbs as prose while retaining explicit Go source filters', async () => {
    const target = 'components/request-flow.tsx';
    const { workspacePath, sourcePath } = await managedProject('linked', false, async (root) => {
      await fsExtra.outputFile(
        path.join(root, target),
        [
          'export function RequestFlow() {',
          '  const service = "store";',
          '  const brief = "A description";',
          '  function back() { return service; }',
          '  return <section>{back()}{brief}</section>;',
          '}',
        ].join('\n')
      );
      await fsExtra.outputFile(
        path.join(root, 'components/home-request-starter.tsx'),
        'export function HomeRequestStarter() { return "example"; }\n'
      );
      await fsExtra.outputFile(path.join(root, 'worker/go.mod'), 'module example.net/worker\n');
      await fsExtra.outputFile(
        path.join(root, 'worker/request.go'),
        'package worker\nfunc GoRequest() {}\n'
      );
      await fsExtra.outputFile(
        path.join(root, 'components/datepicker.tsx'),
        'export default () => null;\n'
      );
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'In the Persian homepage, choosing an example and starting a request should go straight to choosing a subtype for that service; allow going back to change service without losing the brief. If writing a custom brief, show the service picker first. Verify both flows at mobile width and run relevant project checks.',
      view: 'route',
    });
    expect(route).toMatchObject({
      graph: { status: 'candidates' },
      actions: expect.arrayContaining([
        {
          id: 'source.inspect',
          scope: 'project',
          effect: 'read',
          files: expect.arrayContaining([expect.objectContaining({ path: target })]),
        },
      ]),
    });
    const snapshot = await graphSnapshot.readWorkspaceKnowledgeGraphSnapshot(workspacePath);
    if (snapshot.status !== 'hit') throw new Error('Expected fresh Graph evidence');
    const explicit = graphView.buildWorkspaceGraphSearchView(snapshot.graph, {
      query: 'Go source request',
      projectId: 'api',
    });
    if (explicit.status !== 'results') throw new Error('Expected bounded Graph evidence');
    expect(explicit.proofs.map(({ artifact }) => artifact)).toContain(
      'external/api/worker/request.go'
    );
    expect(explicit.proofs.map(({ artifact }) => artifact)).not.toContain(`external/api/${target}`);
    const narrow = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Check datepicker quizzical zephyr',
      view: 'route',
    });
    expect(narrow).toMatchObject({
      actions: [
        {
          id: 'source.inspect',
          files: [expect.objectContaining({ path: 'components/datepicker.tsx' })],
        },
        expect.objectContaining({ scope: 'project' }),
      ],
    });
  });

  it('exposes an optional declared preview when Graph has no matches', async () => {
    const { sourcePath } = await managedProject('linked', false, async (root) => {
      await fsExtra.remove(path.join(root, 'packages'));
      await fsExtra.outputJson(path.join(root, 'package.json'), {
        name: 'browser-app',
        scripts: { lint: 'eslint', dev: 'next dev' },
      });
    });
    const request = { projectPath: sourcePath, view: 'route' as const };
    const route = await buildAgentTaskContext({
      ...request,
      task: 'Verify the quizzical zephyr in the browser',
    });
    expect(route).toMatchObject({
      graph: { status: 'no-matches' },
      actions: [
        { id: 'source.search', cwd: '.' },
        {
          id: 'lifecycle.review',
          validation: {
            behavior: {
              kind: 'ui-observation',
              when: 'relevant-to-task',
              source: 'package.json',
              hostAvailability: 'not-observed',
              preview: {
                cwd: '.',
                manifest: 'package.json',
                argvSequence: [{ executable: 'npm', args: ['run', 'dev'] }],
              },
            },
          },
        },
      ],
    });
    const incidental = await buildAgentTaskContext({
      ...request,
      task: 'Describe the browser policy for quizzical zephyr',
      hints: { browser: false },
    });
    expect(JSON.stringify(incidental)).not.toContain('start-local-process');
  });

  it('uses explicit browser intent and declared checks independently of the prompt language', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-localized-preview-'));
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'browser-app',
      scripts: { lint: 'eslint', dev: 'next dev', accessibility: 'node scripts/verify.cjs' },
    });
    for (const task of [
      // Persian mobile width before verification.
      '\u0631\u0648\u06cc \u0646\u0633\u062e\u0647\u0654 \u0641\u0627\u0631\u0633\u06cc \u062f\u0631 \u0639\u0631\u0636 \u0645\u0648\u0628\u0627\u06cc\u0644 \u0628\u0631\u0631\u0633\u06cc \u06a9\u0646.',
      // Arabic viewport before verification.
      '\u0641\u064a \u0639\u0631\u0636 \u0634\u0627\u0634\u0629 \u0627\u0644\u0647\u0627\u062a\u0641 \u062a\u062d\u0642\u0642 \u0645\u0646 \u0638\u0647\u0648\u0631 \u0627\u0644\u0646\u0645\u0648\u0630\u062c.',
      // Japanese browser request, with no Latin trigger words.
      '\u30d6\u30e9\u30a6\u30b6\u3067\u52d5\u4f5c\u3092\u78ba\u8a8d\u3057\u3066\u304f\u3060\u3055\u3044\u3002',
      'Bitte die Darstellung auf kleinen Bildschirmen kontrollieren.',
    ] as const) {
      const request = { projectPath, task, view: 'route' as const };
      const route = await buildAgentTaskContext({
        ...request,
        hints: { browser: true, checks: ['accessibility'] },
      });
      if (!('actions' in route)) throw new Error('Expected a task route');
      expect(
        route.actions.find((action) => action.id === 'lifecycle.review')?.validation
      ).toMatchObject({
        checks: [{ cwd: '.', manifest: 'package.json', command: 'npm run accessibility' }],
        behavior: {
          kind: 'ui-observation',
          when: 'requested',
          source: 'package.json',
          hostAvailability: 'not-observed',
          preview: {
            cwd: '.',
            manifest: 'package.json',
            argvSequence: [{ executable: 'npm', args: ['run', 'dev'] }],
          },
        },
      });
      const unclassified = await buildAgentTaskContext(request);
      if (!('actions' in unclassified)) throw new Error('Expected a task route');
      expect(
        unclassified.actions.find((action) => action.id === 'lifecycle.review')?.validation
          ?.behavior
      ).toMatchObject({ when: 'relevant-to-task' });
    }
    const args = [
      path.resolve('dist/index.js'),
      'agent',
      'context',
      '--task',
      '\u691c\u8a3c',
      '--view',
      'route',
    ];
    const cliResult = await execa(
      process.execPath,
      [...args, '--hints', '{"browser":false,"checks":["accessibility"]}'],
      { cwd: projectPath }
    );
    expect(JSON.parse(cliResult.stdout).actions[1]).toMatchObject({
      id: 'lifecycle.review',
      validation: { checks: [{ command: 'npm run accessibility' }] },
    });
    expect(cliResult.stdout).not.toContain('start-local-process');

    const invalid = await execa(
      process.execPath,
      [...args, '--hints', '{"executable":"private-input"}'],
      { cwd: projectPath, reject: false }
    );
    expect(invalid.exitCode).toBe(2);
    expect(JSON.parse(invalid.stdout).error.code).toBe('agent.task-context.invalid-input');
    expect(invalid.stdout).not.toContain('private-input');
  });

  it('uses the owning package preview for a fresh Graph match across agent hosts', async () => {
    const target = 'packages/ui/src/preview-panel.tsx';
    const { workspacePath, sourcePath } = await managedProject('linked', false, async (root) => {
      await fsExtra.outputJson(path.join(root, 'packages/ui/package.json'), {
        name: 'ui',
        scripts: { lint: 'eslint src', dev: 'vite --port 49152' },
      });
      await fsExtra.outputFile(
        path.join(root, target),
        'export function PreviewPanel() { return <button type="button">Preview</button>; }\n'
      );
    });
    const task =
      '\u4fee\u590d\u952e\u76d8\u7126\u70b9\u5e76\u5728\u6d4f\u89c8\u5668\u4e2d\u9a8c\u8bc1\u3002';
    const request = {
      projectPath: sourcePath,
      task,
      hints: { query: 'PreviewPanel', browser: true },
      view: 'route' as const,
    };
    const generic = await buildAgentTaskContext({ ...request, forAgent: 'generic' });
    if (!('actions' in generic)) throw new Error('Expected a task route');
    expect(generic).toMatchObject({
      graph: { status: 'candidates' },
      host: { availability: 'not-observed', permission: 'not-observed', execution: 'not-observed' },
      actions: [
        { id: 'source.inspect', files: [expect.objectContaining({ path: target })] },
        {
          id: 'lifecycle.review',
          manifest: 'packages/ui/package.json',
          validation: {
            checks: [
              {
                kind: 'lint',
                cwd: 'packages/ui',
                manifest: 'packages/ui/package.json',
                argvSequence: [{ executable: 'npm', args: ['run', 'lint'] }],
              },
            ],
            behavior: {
              kind: 'ui-observation',
              when: 'requested',
              source: target,
              hostAvailability: 'not-observed',
              preview: {
                cwd: 'packages/ui',
                manifest: 'packages/ui/package.json',
                effect: 'start-local-process',
                workspaceOwner: { root: '.', manifest: 'package.json' },
                argvSequence: [{ executable: 'npm', args: ['run', 'dev'] }],
              },
            },
          },
        },
      ],
    });
    for (const host of ['codex', 'copilot']) {
      const route = await buildAgentTaskContext({ ...request, forAgent: host });
      expect(route).toMatchObject({ scope: generic.scope, actions: generic.actions });
    }
    const wire = JSON.stringify(generic);
    expect(generic.budget.usedBytes).toBe(Buffer.byteLength(`${wire}\n`));
    expect(generic.budget.usedBytes).toBeLessThanOrEqual(generic.budget.maxBytes);
    expect(wire).not.toContain(JSON.stringify(sourcePath).slice(1, -1));
    expect(wire).not.toContain(JSON.stringify(workspacePath).slice(1, -1));
    expect(wire).not.toContain(task);
    expect(wire).not.toContain('--port 49152');

    await fsExtra.outputFile(
      path.join(sourcePath, target),
      'export function PreviewPanel() { return <button type="button">Changed</button>; }\n'
    );
    const stale = await buildAgentTaskContext(request);
    expect(stale).toMatchObject({
      graph: { status: 'unavailable' },
      actions: [
        { id: 'source.search' },
        { id: 'lifecycle.select', args: expect.arrayContaining(['--observe', 'browser']) },
      ],
    });
    expect(JSON.stringify(stale)).not.toContain('start-local-process');
  });

  it('requests a source path when fresh Graph matches belong to different packages', async () => {
    const members = ['packages/ui', 'packages/console'];
    const targets = members.map((member) => `${member}/src/toggle-panel.tsx`);
    const { sourcePath } = await managedProject('linked', false, async (root) => {
      for (const [index, member] of members.entries()) {
        await fsExtra.outputJson(path.join(root, member, 'package.json'), {
          name: path.basename(member),
          scripts: { dev: 'vite', lint: 'eslint src' },
        });
        await fsExtra.outputFile(
          path.join(root, targets[index]),
          'export function TogglePanel() { return <button type="button">Toggle</button>; }\n'
        );
      }
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Improve keyboard handling in TogglePanel and verify it in the browser',
      view: 'route',
    });
    expect(route).toMatchObject({
      graph: { status: 'candidates' },
      actions: [
        {
          id: 'source.inspect',
          files: expect.arrayContaining(
            targets.map((target) => expect.objectContaining({ path: target }))
          ),
        },
        {
          id: 'lifecycle.select',
          when: 'source-path-known',
          args: expect.arrayContaining(['--path', '<verified-source-path>']),
        },
      ],
    });
    expect(JSON.stringify(route)).not.toContain('start-local-process');
  });

  it('routes a fresh backend source match to its Go module in a polyglot project', async () => {
    const module = 'services/scheduler';
    const target = `${module}/dispatch.go`;
    const { sourcePath } = await managedProject('linked', false, async (root) => {
      await fsExtra.outputFile(
        path.join(root, module, 'go.mod'),
        'module example.invalid/scheduler\n\ngo 1.24\n'
      );
      await fsExtra.outputFile(
        path.join(root, target),
        'package scheduler\n\nfunc DispatchQueue() bool { return true }\n'
      );
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Fix DispatchQueue retries and verify the backend module',
      view: 'route',
    });
    expect(route).toMatchObject({
      graph: { status: 'candidates' },
      actions: [
        {
          id: 'source.inspect',
          files: expect.arrayContaining([expect.objectContaining({ path: target })]),
        },
        {
          id: 'lifecycle.test',
          cwd: module,
          manifest: `${module}/go.mod`,
          command: 'go test ./...',
          provenance: 'manifest-derived',
          preflight: 'executable-and-inputs',
        },
      ],
    });
    expect(JSON.stringify(route)).not.toContain('start-local-process');
  });

  it('selects a deeply nested scripts-only runtime unit and its declared package manager', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-task-validation-deep-'));
    const member = 'apps/customer/regions/sandbox/locale/dashboard';
    const target = `${member}/src/format.ts`;
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'owner',
      workspaces: [member],
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'node --test' },
    });
    await fsExtra.outputJson(path.join(projectPath, member, 'package.json'), {
      name: 'dashboard',
      scripts: { lint: 'eslint src' },
    });
    await fsExtra.outputFile(path.join(projectPath, target), 'export const format = String;');
    const beforeSource = await buildAgentTaskContext({
      projectPath,
      task: 'Fix formatting',
      view: 'route',
    });
    expect(beforeSource).toMatchObject({
      actions: expect.arrayContaining([expect.objectContaining({ id: 'lifecycle.select' })]),
    });
    const route = await buildAgentTaskContext({
      projectPath,
      task: 'Fix formatting',
      path: target,
      view: 'route',
    });
    expect(route).toMatchObject({
      actions: expect.arrayContaining([
        {
          id: 'lifecycle.review',
          scope: 'project',
          effect: 'read',
          when: 'after-source-change',
          reason: 'no-suggested-test',
          manifest: `${member}/package.json`,
          stack: { runtime: 'node', ecosystem: 'npm', packageManager: 'pnpm' },
          validation: {
            checks: [
              expect.objectContaining({
                cwd: member,
                manifest: `${member}/package.json`,
                argvSequence: [{ executable: 'pnpm', args: ['run', 'lint'] }],
                workspaceOwner: { root: '.', manifest: 'package.json' },
              }),
            ],
          },
        },
      ]),
    });
    expect(JSON.stringify(route)).not.toContain('node --test');
    if (!('actions' in route)) throw new Error('Expected a task route');
    const action = route.actions.find((candidate) => candidate.id === 'lifecycle.review');
    expect(action?.validation?.behavior).toBeUndefined();
  });

  it('keeps build-only non-Node validation in its own manifest boundary', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-task-validation-dotnet-'));
    await fsExtra.outputFile(
      path.join(projectPath, 'service/Service.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk" />'
    );
    await fsExtra.outputFile(path.join(projectPath, 'service/Widget.cs'), 'public class Widget {}');
    await fsExtra.outputJson(path.join(projectPath, 'other/package.json'), {
      name: 'other',
      scripts: { test: 'node --test' },
    });
    const route = await buildAgentTaskContext({
      projectPath,
      task: 'Change the widget',
      path: 'service/Widget.cs',
      view: 'route',
    });
    expect(route).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.review',
          validation: {
            checks: [
              expect.objectContaining({
                kind: 'build',
                manifest: 'service/Service.csproj',
                cwd: 'service',
                command: 'dotnet build Service.csproj',
                provenance: 'manifest-derived',
              }),
            ],
          },
        }),
      ]),
    });
  });

  it('uses only literal known Make targets for a project outside the runtime catalog', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-task-validation-native-'));
    await fsExtra.outputFile(path.join(projectPath, 'src/custom.lang'), 'hello');
    await fsExtra.outputFile(
      path.join(projectPath, 'Makefile'),
      [
        'define example',
        'test: fake-example',
        'endef',
        'ifdef OPTIONAL',
        'lint: conditional-lint',
        'endif',
        'check:',
        '\t@echo check',
      ].join('\n')
    );
    const route = await buildAgentTaskContext({
      projectPath,
      task: 'Check the source',
      path: 'src/custom.lang',
      view: 'route',
    });
    expect(route).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.review',
          validation: {
            checks: [
              expect.objectContaining({
                kind: 'check',
                manifest: 'Makefile',
                cwd: '.',
                provenance: 'declared-target',
                argvSequence: [{ executable: 'make', args: ['-f', 'Makefile', 'check'] }],
              }),
            ],
          },
        }),
      ]),
    });

    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'orchestrated-project',
      scripts: { test: 'node --test' },
    });
    const declared = await buildAgentTaskContext({
      projectPath,
      task: 'Validate the authored Make targets',
      path: 'Makefile',
      view: 'route',
    });
    expect(declared).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.review',
          validation: { checks: [expect.objectContaining({ command: 'make -f Makefile check' })] },
        }),
      ]),
    });
    expect(JSON.stringify(declared)).not.toContain('lifecycle.test');
  });

  it('routes denied Graph reads without changing the selected binding', async () => {
    const { workspacePath, sourcePath } = await managedProject();
    const before = await readCanonicalGraphArtifacts(workspacePath);
    vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot').mockResolvedValue({
      status: 'miss',
      reason: 'permission-denied',
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Fix retryDelay',
      view: 'route',
      refreshIfStale: true,
    });
    expect(route).toMatchObject({
      status: 'partial',
      graph: { status: 'unavailable' },
      actions: expect.arrayContaining([
        {
          id: 'graph.access',
          scope: 'project',
          effect: 'read',
          when: 'graph-needed',
          approval: 'host-read',
          retry: 'same-command',
        },
      ]),
    });
    expect(JSON.stringify(route)).not.toContain('--workspace-default');
    expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(before);
  });

  it('refreshes only opted-in selected-project drift and reuses fresh evidence without writes', async () => {
    const { workspacePath, sourcePath } = await managedProject();
    const before = await readCanonicalGraphArtifacts(workspacePath);
    const request = { projectPath: sourcePath, view: 'route' as const };
    expect(
      await buildAgentTaskContext({ ...request, task: 'Inspect retryDelay', refreshIfStale: true })
    ).toMatchObject({ graph: { status: 'candidates' } });
    expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(before);

    const sourceFile = path.join(sourcePath, 'src/index.ts');
    const updatedSource =
      'export function revisedRetryDelay(attempt: number) { return attempt * 250; }\n';
    await writeFile(sourceFile, updatedSource);
    const task = 'Inspect revisedRetryDelay';
    const stale = await buildAgentTaskContext({
      ...request,
      canonicalWorkspacePath: workspacePath,
      task,
    });
    expect(stale).toMatchObject({
      scope: { project: 'api', workspace: 'lab', workspaceResolution: { source: 'explicit' } },
      graph: {
        status: 'unavailable',
        recovery: {
          code: 'live-input-mismatch',
          fallback: 'inspect-live-source',
          retry: {
            scope: 'project',
            when: 'graph-required',
            authorization: 'required',
            effect: 'write-workspace-metadata',
            strategy: 'repeat-original-invocation',
            appendArgs: ['--refresh-if-stale'],
          },
        },
      },
      actions: expect.arrayContaining([expect.objectContaining({ id: 'source.search' })]),
    });
    expect(JSON.stringify(stale)).not.toContain(workspacePath);
    expect(JSON.stringify(stale)).not.toContain(task);
    expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(before);

    // End the fixture writer before handing its journal to a separate CLI process.
    // The production CLI releases these sessions when it exits.
    await graphRuntime.disposeResidentSessions();
    const refreshed = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--project',
        sourcePath,
        '--workspace',
        workspacePath,
        '--task',
        task,
        '--view',
        'route',
        '--refresh-if-stale',
      ],
      { cwd: sourcePath }
    );
    expect(JSON.parse(refreshed.stdout)).toMatchObject({
      scope: { project: 'api', workspace: 'lab' },
      graph: { status: 'candidates' },
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'source.inspect',
          files: expect.arrayContaining([
            expect.objectContaining({ path: 'src/index.ts', evidenceId: expect.any(String) }),
          ]),
        }),
      ]),
    });
    expect(await graphSnapshot.readWorkspaceKnowledgeGraphSnapshot(workspacePath)).toMatchObject({
      status: 'hit',
    });
    expect(await readFile(sourceFile, 'utf8')).toBe(updatedSource);
    const after = await readCanonicalGraphArtifacts(workspacePath);
    expect(after[0].contents).not.toBe(before[0].contents);
    expect(after[1].contents).not.toBe(before[1].contents);
    expect(await buildAgentTaskContext({ ...request, task, refreshIfStale: true })).toMatchObject({
      graph: { status: 'candidates' },
    });
    expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(after);
  });

  it.each(['before', 'after'] as const)(
    'does not publish a Graph when the source changes %s its build',
    async (timing) => {
      const { workspacePath, sourcePath } = await managedProject();
      const before = await readCanonicalGraphArtifacts(workspacePath);
      const sourceFile = path.join(sourcePath, 'src/index.ts');
      await writeFile(sourceFile, 'export const revised = true;\n');
      const changeSource = () => writeFile(sourceFile, 'export const newer = true;\n');

      const buildGraph = graphConsumer.resolveWorkspaceKnowledgeGraphForConsumer;
      const build = vi
        .spyOn(graphConsumer, 'resolveWorkspaceKnowledgeGraphForConsumer')
        .mockImplementation(async (request) => {
          if (timing === 'before') await changeSource();
          const graph = await buildGraph(request);
          if (timing === 'after') await changeSource();
          return graph;
        });
      const route = await buildAgentTaskContext({
        projectPath: sourcePath,
        task: 'Inspect the revised source',
        view: 'route',
        refreshIfStale: true,
      });
      expect(build).toHaveBeenCalledTimes(1);
      expect(route).toMatchObject({
        graph: { status: 'unavailable', reason: expect.stringContaining('requested refresh') },
      });
      expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(before);
    }
  );

  it('keeps peer-project drift read-only even when refresh is enabled for the selected project', async () => {
    const { workspacePath, sourcePath } = await managedProject();
    const before = await readCanonicalGraphArtifacts(workspacePath);
    await writeFile(
      path.resolve(sourcePath, '../worker/src/index.ts'),
      'export const workerChanged = true;\n'
    );
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
      view: 'route',
      refreshIfStale: true,
    });
    expect(route).toMatchObject({
      scope: { project: 'api', workspace: 'lab' },
      graph: {
        status: 'candidates',
        coverage: 'project-source-only',
      },
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'source.inspect',
          files: expect.arrayContaining([expect.objectContaining({ path: 'src/index.ts' })]),
        }),
      ]),
    });
    expect(route).not.toHaveProperty('graph.evidence');
    expect(route).not.toHaveProperty('graph.recovery');
    expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(before);
  });

  it('preserves source and validation actions when the opted-in graph refresh cannot write', async () => {
    const { workspacePath, sourcePath } = await managedProject();
    const before = await readCanonicalGraphArtifacts(workspacePath);
    await writeFile(path.join(sourcePath, 'src/index.ts'), 'export const revised = true;\n');
    const lock = vi
      .spyOn(workspaceArtifacts, 'withWorkspaceArtifactLock')
      .mockRejectedValue(
        Object.assign(new Error(`Write denied at ${workspacePath}`), { code: 'EROFS' })
      );

    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      path: 'src/index.ts',
      task: 'Inspect the revised source',
      view: 'route',
      refreshIfStale: true,
    });
    expect(lock).toHaveBeenCalledTimes(1);
    expect(route).toMatchObject({
      scope: { project: 'api', workspace: 'lab' },
      graph: {
        status: 'unavailable',
        reason: expect.stringContaining(
          'The requested refresh was denied by filesystem permissions.'
        ),
        recovery: { code: 'live-input-mismatch', fallback: 'inspect-live-source' },
      },
      actions: [{ id: 'source.inspect' }, { id: 'lifecycle.test' }],
    });
    expect(JSON.stringify(route)).not.toContain('Write denied at');
    expect(JSON.stringify(route)).not.toContain('repeat-original-invocation');
    expect(JSON.stringify(route)).not.toContain('--refresh-if-stale');
    expect(JSON.stringify(route)).not.toContain('write-workspace-metadata');
    expect(await readCanonicalGraphArtifacts(workspacePath)).toEqual(before);
  });

  it('finds the homepage FAQ from a task description without a source path', async () => {
    const target = 'components/home-sections.tsx';
    const { sourcePath } = await managedProject('parent', false, async (root) => {
      await fsExtra.outputFile(
        path.join(root, target),
        [
          'export function HomeSections(copy: { faq: string; questions: string[] }) {',
          '  const { faq, questions } = copy;',
          '  return <section id="faq">{faq}{questions.length}</section>;',
          '}',
        ].join('\n')
      );
      await fsExtra.outputFile(
        path.join(root, 'app/guides/page.tsx'),
        'export const otherPublishedLocales = ["fa"];\n'
      );
      await fsExtra.outputFile(path.join(root, 'lib/database.ts'), 'export function open() {}\n');
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'On the homepage, opening a FAQ answer should close any other open answer. Keep toggle-to-close and keyboard access. Verify on the Persian mobile page.',
      view: 'route',
    });
    expect(route).toMatchObject({
      scope: { project: 'api', workspace: 'lab' },
      graph: { status: 'candidates' },
    });
    if (!('actions' in route)) throw new Error('Expected a task route');
    const inspection = route.actions.find((action) => action.id === 'source.inspect');
    expect(inspection?.files[0]).toMatchObject({
      path: target,
      line: 2,
      evidenceId: expect.any(String),
    });
    expect(route.budget.usedBytes).toBeLessThanOrEqual(route.budget.maxBytes);
  });

  it('reuses an exact authored Node script for a known regression file', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-route-node-focused-'));
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'app',
      scripts: {
        test: 'npm run test:format && npm run test:other',
        'test:format': 'tsx --test src/size.test.ts',
        'test:other': 'node --test src/other.test.js',
      },
    });
    await fsExtra.outputFile(path.join(projectPath, 'src/size.test.ts'), 'export {};\n');
    const route = await buildAgentTaskContext({
      projectPath,
      task: 'Verify size formatting',
      path: 'src/size.test.ts',
      view: 'route',
    });
    expect(route).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.test',
          focus: 'src/size.test.ts',
          command: 'npm run test:format',
          argvSequence: [{ executable: 'npm', args: ['run', 'test:format'] }],
        }),
      ]),
    });
  });

  it('prioritizes an explicitly invoked project command over incidental Graph matches', async () => {
    const { sourcePath } = await managedProject('linked', false, async (root) => {
      await fsExtra.outputFile(
        path.join(root, 'src/affected.py'),
        'def resolve_seed(query):\n    return query\n'
      );
      await fsExtra.outputFile(
        path.join(root, 'src/analyze.py'),
        'def report_no_match_for_empty_query(query):\n    return query\n'
      );
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Make api affected report no match for an empty or whitespace-only query',
      view: 'route',
    });
    expect(route).toMatchObject({
      actions: [
        expect.objectContaining({
          id: 'source.inspect',
          files: expect.arrayContaining([expect.objectContaining({ path: 'src/affected.py' })]),
        }),
        expect.anything(),
      ],
    });
    if (!('actions' in route) || route.actions[0]?.id !== 'source.inspect')
      throw new Error('Expected source discovery');
    expect(route.actions[0].files[0].path).toBe('src/affected.py');
    await writeFile(
      path.resolve(sourcePath, '../worker/src/index.ts'),
      'export const workerChanged = true;\n'
    );
    const pinned = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Make api affected report no match for an empty or whitespace-only query',
      path: 'src/analyze.py',
      view: 'route',
    });
    expect(pinned).toMatchObject({
      graph: { coverage: 'project-source-only' },
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'source.inspect',
          files: [expect.objectContaining({ path: 'src/analyze.py' })],
        }),
      ]),
    });
  });

  it.skipIf(process.platform === 'win32')(
    'uses a failure-only test script as guidance for a verified native launcher',
    async () => {
      projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-route-test-entry-'));
      await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
        name: 'editor',
        scripts: {
          test: 'node -e "console.error(\'Use ./scripts/test.sh --run <file>.\'); process.exit(1)"',
        },
      });
      await fsExtra.outputFile(path.join(projectPath, 'scripts/test.sh'), '#!/bin/sh\n', {
        mode: 0o755,
      });
      const source = 'src/date.test.ts';
      await fsExtra.outputFile(path.join(projectPath, source), 'export {};\n');
      const request = { projectPath, task: 'Check the date boundaries', view: 'route' as const };
      const focused = await buildAgentTaskContext({ ...request, path: source });
      expect(focused).toMatchObject({
        actions: expect.arrayContaining([
          expect.objectContaining({
            id: 'lifecycle.test',
            manifest: 'package.json',
            cwd: '.',
            focus: source,
            argvSequence: [{ executable: './scripts/test.sh', args: ['--run', source] }],
          }),
        ]),
      });
      const unfocused = await buildAgentTaskContext(request);
      if (!('actions' in unfocused)) throw new Error('Expected a task route');
      expect(unfocused.actions.every(({ id }) => id !== 'lifecycle.test')).toBe(true);
    }
  );

  it('uses shared import evidence only after the direct source matches', async () => {
    const sources = {
      'components/account.tsx': 'active',
      'components/home-request-starter.tsx': 'brief',
      'components/request-flow.tsx': 'brief',
    };
    const shared = 'components/ui/button.tsx';
    const { sourcePath } = await managedProject('parent', false, async (root) => {
      await fsExtra.outputFile(
        path.join(root, shared),
        'export function Button() { return null; }\n'
      );
      for (const [file, name] of Object.entries(sources)) {
        await fsExtra.outputFile(
          path.join(root, file),
          `import { Button } from './ui/button';\nexport const ${name} = <Button />;\n`
        );
      }
    });
    const task =
      'In the homepage project brief, selecting the active example again should clear it if its text is unchanged. Preserve anything the visitor has typed or edited. Verify both cases on the Persian homepage at a mobile width.';
    const full = await buildAgentTaskContext({ projectPath: sourcePath, task, view: 'route' });
    if (!('actions' in full)) throw new Error('Expected a task route');
    const direct = full.actions.find((action) => action.id === 'source.inspect')?.files;
    expect(direct?.map((file) => file.path).sort()).toEqual(Object.keys(sources).sort());

    const spare = await buildAgentTaskContext({
      projectPath: sourcePath,
      task,
      view: 'route',
      limit: 2,
    });
    if (!('actions' in spare)) throw new Error('Expected a task route');
    const expanded = spare.actions.find((action) => action.id === 'source.inspect')?.files;
    expect(expanded).toHaveLength(3);
    expect(expanded?.[2]).toMatchObject({ path: shared, relation: { kind: 'imports' } });
  });

  it('preserves direct matches when callers of the same helper match different task terms', async () => {
    const target = 'components/home-request-starter.tsx';
    const { sourcePath } = await managedProject('parent', false, async (root) => {
      await fsExtra.outputFile(
        path.join(root, 'lib/catalog.ts'),
        'export function serviceName(id: string) { return id; }\n'
      );
      for (const [file, name] of [
        ['components/account.tsx', 'active'],
        ['components/request-flow.tsx', 'brief'],
      ]) {
        await fsExtra.outputFile(
          path.join(root, file),
          `import { serviceName } from '../lib/catalog';\nexport const ${name} = serviceName('web');\n`
        );
      }
      await fsExtra.outputFile(path.join(root, target), 'export const brief = "";\n');
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'In the homepage project brief, selecting the active example again should clear it if its text is unchanged. Preserve anything the visitor has typed or edited. Verify both cases on the Persian homepage at a mobile width.',
      view: 'route',
    });
    if (!('actions' in route)) throw new Error('Expected a task route');
    const paths = route.actions.find((action) => action.id === 'source.inspect')?.files;
    expect(paths?.map((file) => file.path).sort()).toEqual([
      'components/account.tsx',
      target,
      'components/request-flow.tsx',
    ]);
  });

  it('finds a source file when different definitions in that file match the task', async () => {
    const target = 'components/home-request-starter.tsx';
    const { sourcePath } = await managedProject('parent', false, async (root) => {
      await fsExtra.outputFile(
        path.join(root, target),
        'export const brief = "";\nexport const canUseExample = true;\nexport const text = "";\n'
      );
      await fsExtra.outputFile(
        path.join(root, 'components/request-flow.tsx'),
        'export const brief = "";\n'
      );
      await fsExtra.outputFile(path.join(root, 'lib/examples.ts'), 'export const examples = [];\n');
    });
    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'On the homepage, if I paste a project brief that exactly matches one of the examples, choosing a different example should preserve my text. I should still be able to clear an untouched example by selecting it again. Please verify both behaviors on the Persian homepage at a mobile width.',
      view: 'route',
    });
    expect(route).toMatchObject({ graph: { status: 'candidates' } });
    if (!('actions' in route)) throw new Error('Expected a task route');
    const files = route.actions.find((action) => action.id === 'source.inspect')?.files;
    expect(files?.[0]).toMatchObject({ path: target, evidenceId: expect.any(String) });
    expect(route.budget.usedBytes).toBeLessThanOrEqual(route.budget.maxBytes);
  });

  it.each(process.platform === 'win32' ? [false] : [false, true])(
    'routes to a shared dependency corroborated by two file anchors with local compiler aliases (aliased root: %s)',
    async (aliasedRoot) => {
      const { sourcePath } = await managedProject('linked', aliasedRoot, async (source) => {
        await fsExtra.outputFile(
          path.join(source, 'tsconfig.json'),
          '{ /* authored paths */ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }'
        );
        for (const file of ['storage-settings', 'storage-browser']) {
          await fsExtra.outputFile(
            path.join(source, `src/${file}.ts`),
            "import { commonUi } from '@/shared/ui';\nimport { present } from '@/shared/size';\nexport const storage = present(8);\n"
          );
        }
        await fsExtra.outputFile(
          path.join(source, 'src/storage-preview.ts'),
          "import { commonUi } from '@/shared/ui';\nexport const storage = 8;\n"
        );
        await fsExtra.outputFile(
          path.join(source, 'src/shared/size.ts'),
          'export function present(value: number) { return `${value} B`; }\n'
        );
        await fsExtra.outputFile(
          path.join(source, 'src/shared/ui.ts'),
          'export const commonUi = 1;\n'
        );
      });
      const route = await buildAgentTaskContext({
        projectPath: sourcePath,
        task: 'Fix storage display',
        view: 'route',
        limit: 12,
      });
      expect(route).toMatchObject({
        actions: expect.arrayContaining([
          {
            id: 'source.inspect',
            scope: 'project',
            effect: 'read',
            files: expect.arrayContaining([
              expect.objectContaining({
                path: 'src/shared/size.ts',
                relation: expect.objectContaining({ kind: 'calls' }),
              }),
            ]),
          },
        ]),
      });
    }
  );

  it('binds strict follow-up and returns a root-owned uv check for member source', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-route-uv-workspace-'));
    const source = path.join(projectPath, 'repo');
    const target = 'packages/reader/reader/read.py';
    await fsExtra.outputFile(path.join(source, target), 'def parse(): pass\n');
    await fsExtra.outputFile(
      path.join(source, 'packages/reader/pyproject.toml'),
      '[project]\nname = "reader"\nversion = "1.0.0"\n'
    );
    await fsExtra.outputFile(
      path.join(source, 'pyproject.toml'),
      '[project]\nname = "bundle"\nversion = "1.0.0"\n[tool.uv.workspace]\nmembers = ["packages/**"]\nexclude = ["packages/ignored"]\n[dependency-groups]\ndev = ["pytest>=8", "poethepoet"]\n[tool.poe.tasks]\ntest_unit = "pytest tests/unit"\n'
    );
    await fsExtra.outputFile(path.join(source, 'uv.lock'), 'version = 1\n');
    await fsExtra.outputFile(
      path.join(source, 'tests/unit/test_reader.py'),
      'def test_read(): pass\n'
    );
    await fsExtra.outputFile(
      path.join(source, 'packages/ignored/pyproject.toml'),
      '[project]\nname = "ignored"\nversion = "1.0.0"\n'
    );
    const excludedPath = 'packages/ignored/ignored/read.py';
    await fsExtra.outputFile(path.join(source, excludedPath), 'def parse(): pass\n');
    const request = { projectPath: source, task: 'Check the reader', view: 'route' as const };
    const route = await buildAgentTaskContext(request);
    if (!('actions' in route)) throw new Error('Expected a project route');
    expect(route.execution.projectRoot).toEqual({
      anchor: 'request-project-root',
      relativePath: '.',
    });
    const select = route.actions.find((action) => action.id === 'lifecycle.select');
    if (!select) throw new Error('Expected a scoped follow-up');
    const cliPath = path.resolve('dist/index.js');
    const wrongRoot = await execa(
      process.execPath,
      [
        cliPath,
        ...select.args.map((arg) =>
          arg === '<verified-source-root>' ? '.' : arg === '<verified-source-path>' ? target : arg
        ),
      ],
      { cwd: projectPath, reject: false }
    );
    expect(wrongRoot.exitCode).toBe(2);
    expect(JSON.parse(wrongRoot.stdout).status).toBe('path-not-mapped');
    const plan = await execa(
      process.execPath,
      [
        cliPath,
        ...select.args.map((arg) =>
          arg === '<verified-source-root>'
            ? source
            : arg === '<verified-source-path>'
              ? target
              : arg
        ),
      ],
      { cwd: projectPath }
    );
    expect(JSON.parse(plan.stdout)).toMatchObject({
      units: [
        {
          root: 'packages/reader',
          stages: expect.arrayContaining([
            {
              stage: 'test',
              command: 'uv run --no-sync poe test_unit',
              cwd: '.',
              ownerManifest: 'pyproject.toml',
              confidence: 'high',
              preflight: 'executable-and-inputs',
              argvSequence: [{ executable: 'uv', args: ['run', '--no-sync', 'poe', 'test_unit'] }],
              setup: { executable: 'uv', args: ['sync', '--locked', '--all-packages'] },
            },
          ]),
        },
      ],
    });
    const selected = await buildAgentTaskContext({ ...request, path: target });
    expect(selected).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.test',
          cwd: '.',
          manifest: 'pyproject.toml',
          sourceManifest: 'packages/reader/pyproject.toml',
          runner: 'inspect-once',
        }),
      ]),
    });
    const focused = await buildAgentTaskContext({ ...request, path: 'tests/unit/test_reader.py' });
    expect(focused).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.test',
          cwd: '.',
          focus: 'tests/unit/test_reader.py',
          argvSequence: [
            {
              executable: 'uv',
              args: ['run', '--no-sync', 'pytest', './tests/unit/test_reader.py'],
            },
          ],
        }),
      ]),
    });
    const excluded = await buildAgentTaskContext({ ...request, path: excludedPath });
    expect(excluded).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.review',
          manifest: 'packages/ignored/pyproject.toml',
        }),
      ]),
    });
  });

  it('uses the affected source runtime to distinguish manifests at the same root', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-task-route-polyglot-'));
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'route-js',
      scripts: { test: 'node --test' },
    });
    await fsExtra.outputJson(path.join(projectPath, 'composer.json'), {
      name: 'workspai/route-php',
    });
    await fsExtra.outputFile(path.join(projectPath, 'widget.mjs'), 'export const widget = true;\n');
    await fsExtra.outputFile(path.join(projectPath, 'notes.md'), 'Project notes.\n');
    const request = { projectPath, view: 'route' as const, task: 'Check the widget' };
    const source = await buildAgentTaskContext({ ...request, path: 'widget.mjs' });
    expect(source).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          id: 'lifecycle.test',
          manifest: 'package.json',
          selectedBy: 'source-runtime',
        }),
      ]),
    });
    const ambiguous = await buildAgentTaskContext({ ...request, path: 'notes.md' });
    expect(ambiguous).toMatchObject({
      actions: expect.arrayContaining([expect.objectContaining({ id: 'lifecycle.review' })]),
    });
  });

  it('uses one aggregate byte budget and returns an exact, valid one-retry recovery without dropping evidence', async () => {
    const { sourcePath } = await managedProject();
    const request = {
      projectPath: sourcePath,
      task: 'Fix retryDelay calculation; \u0628\u0631\u0631\u0633\u06cc \u062a\u0633\u062a',
      path: 'src/index.ts',
    };
    const full = await buildAgentTaskContext({ ...request, maxBytes: 131072 });
    expect(full.status).toBe('ready');
    if (full.status !== 'ready' && full.status !== 'partial')
      throw new Error('Unexpected budget refusal');
    expect(full.budget.usedBytes).toBeGreaterThan(8192);
    const refusal = await buildAgentTaskContext({ ...request, maxBytes: 8192 });
    expect(refusal.status).toBe('insufficient-budget');
    if (refusal.status !== 'insufficient-budget')
      throw new Error('Expected a complete-packet refusal');
    expect(refusal.budget.requiredBytes).toBeGreaterThan(8192);
    expect(agentTaskContextByteBudget(refusal.budget.requiredBytes)).toBe(
      refusal.budget.requiredBytes
    );
    expect(refusal.nextActions.join('\n')).toContain(`--max-bytes ${refusal.budget.requiredBytes}`);
    const command = refusal.recovery[0].command!;
    expect(command).toMatchObject({ cwd: '.', cwdBase: 'request-project-directory' });
    const replay = await execa(process.execPath, [path.resolve('dist/index.js'), ...command.args], {
      cwd: sourcePath,
    });
    expect(JSON.parse(replay.stdout)).toMatchObject({
      status: 'ready',
      task: { text: request.task },
      scope: { project: 'api' },
      lifecycle: { selection: { path: 'src/index.ts' } },
    });
    const retry = await buildAgentTaskContext({
      ...request,
      maxBytes: refusal.budget.requiredBytes,
    });
    expect(retry.status).toBe('ready');
    if (retry.status !== 'ready' && retry.status !== 'partial')
      throw new Error('One retry must suffice');
    expect(retry.budget.usedBytes).toBe(refusal.budget.requiredBytes);
    expect(retry.graph).toEqual(full.graph);
    expect(retry.lifecycle).toEqual(full.lifecycle);
    const oneLess = await buildAgentTaskContext({
      ...request,
      maxBytes: refusal.budget.requiredBytes - 1,
    });
    expect(oneLess.status).toBe('insufficient-budget');
    expect(oneLess.budget).toHaveProperty('requiredBytes', refusal.budget.requiredBytes);
  });

  it('recovers an oversized Graph with a valid match count while preserving task, host and project selection', async () => {
    const { sourcePath } = await managedProject();
    const buildView = vi.spyOn(graphView, 'buildWorkspaceGraphSearchView').mockReturnValueOnce({
      schemaVersion: 'workspace-graph-search-view.v1',
      status: 'insufficient-budget',
      requestHash: 'a'.repeat(64),
      graphHash: 'b'.repeat(64),
      budget: { maxBytes: 131072, requiredBytes: 140000, accounting: 'utf8-json-with-newline' },
      message: 'Oversized Graph evidence',
      nextActions: ['Narrow Graph matches'],
    });
    const task = 'Fix "widget"; $(do-not-execute)';
    const result = await buildAgentTaskContext({
      projectPath: path.join(sourcePath, 'packages/ui'),
      task,
      forAgent: 'copilot',
      path: 'packages/ui/src/widget.ts',
      limit: 8,
      maxBytes: 131072,
    });
    expect(result.status).toBe('insufficient-budget');
    if (result.status !== 'insufficient-budget') throw new Error('Expected budget refusal');
    expect(result.nextActions[0]).toContain('--limit 1');
    expect(result.nextActions[0]).not.toContain('--max-bytes 140000');
    expect(result.recovery[0].command?.args).toEqual([
      'agent',
      'context',
      '--project',
      '../..',
      '--task',
      task,
      '--for-agent',
      'copilot',
      '--limit',
      '1',
      '--max-bytes',
      '131072',
      '--path',
      'packages/ui/src/widget.ts',
    ]);
    buildView.mockRestore();
    const replay = await execa(
      process.execPath,
      [path.resolve('dist/index.js'), ...result.recovery[0].command!.args],
      { cwd: path.join(sourcePath, 'packages/ui') }
    );
    expect(JSON.parse(replay.stdout)).toMatchObject({ status: 'ready', scope: { project: 'api' } });
  });

  it('uses the canonical project boundary for lifecycle selection when started in a nested package', async () => {
    const { sourcePath } = await managedProject();
    const result = await buildAgentTaskContext({
      projectPath: path.join(sourcePath, 'packages/ui'),
      task: 'Inspect the widget',
      path: 'packages/ui/src/widget.ts',
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Unexpected budget refusal');
    expect(result.scope.project).toBe('api');
    expect(result.lifecycle).toMatchObject({
      status: 'ready',
      units: [{ root: 'packages/ui', manifest: 'packages/ui/package.json' }],
    });
  });

  it('discloses stale source evidence without making workspace-wide repair a prerequisite for native work', async () => {
    const { sourcePath } = await managedProject();
    await fsExtra.writeFile(
      path.join(sourcePath, 'src/index.ts'),
      'export const changed = true;\n'
    );
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect the changed source',
    });
    expect(result.status).toBe('partial');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Unexpected budget refusal');
    expect(result.graph.status).toBe('unavailable');
    expect(result.nextActions.join('\n')).toContain('native');
    expect(result.nextActions.join('\n')).not.toMatch(
      /workspai workspace (repair|intelligence run)/u
    );
    expect(result.operatingRules.join('\n')).toContain('does not block native work');

    const route = await buildAgentTaskContext({
      projectPath: sourcePath,
      path: 'src/index.ts',
      task: 'Inspect the changed source',
      view: 'route',
    });
    expect(route).toMatchObject({
      status: 'partial',
      scope: { project: 'api', workspace: 'lab' },
      graph: {
        status: 'unavailable',
        reason: expect.stringContaining('--refresh-if-stale'),
        recovery: {
          code: 'live-input-mismatch',
          fallback: 'inspect-live-source',
          retry: { scope: 'project', when: 'graph-required', authorization: 'required' },
          inputs: {
            findings: expect.arrayContaining([
              { scope: 'selected-project', reason: 'content-changed' },
            ]),
          },
        },
      },
      actions: [
        { id: 'source.inspect', scope: 'project', effect: 'read' },
        { id: 'lifecycle.test', scope: 'project', effect: 'execute-project-check' },
      ],
    });
    expect(JSON.stringify(route)).not.toContain('actualHash');
    expect(JSON.stringify(route)).not.toContain(sourcePath);
    expect(route).not.toHaveProperty('graph.recovery.refresh');
  });

  it('finds the closest Cargo workspace member without changing default workspace execution planning', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-agent-context-cargo-'));
    await fsExtra.outputFile(
      path.join(projectPath, 'Cargo.toml'),
      '[workspace]\nmembers = ["crates/*"]\n'
    );
    await fsExtra.outputFile(
      path.join(projectPath, 'crates/sdk/Cargo.toml'),
      '[package]\nname = "sdk"\nversion = "0.1.0"\nedition = "2021"\n'
    );
    await fsExtra.outputFile(
      path.join(projectPath, 'crates/sdk/src/lib.rs'),
      'pub fn retry_delay() -> u32 { 1 }\n'
    );
    expect(
      buildPolyglotLifecyclePlan(projectPath).units.some((unit) => unit.root === 'crates/sdk')
    ).toBe(false);
    const result = await buildAgentTaskContext({
      projectPath,
      task: 'Fix retry_delay',
      path: 'crates/sdk/src/lib.rs',
    });
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Unexpected budget refusal');
    expect(result.lifecycle).toMatchObject({
      status: 'ready',
      units: [{ runtime: 'rust', root: 'crates/sdk', manifest: 'crates/sdk/Cargo.toml' }],
    });
  });

  it('accepts an integrity-bound legacy v1 entry without rewriting it or relaxing its mutation policy', async () => {
    const { sourcePath } = await managedProject();
    const entryPath = path.join(sourcePath, '.workspai/agent-entry.v1.json');
    const manifest = await fsExtra.readJson(entryPath);
    const contextPath = path.join(sourcePath, '.workspai/reports/project-context-agent.json');
    const legacyContext = await fsExtra.readJson(contextPath);
    legacyContext.agentRouting.mandatoryPreflight = {
      command: 'workspai agent bootstrap --for-agent generic --strict --json',
      successCondition: 'ready',
    };
    const { integrity: contextIntegrity, ...contextPayload } = legacyContext;
    legacyContext.integrity = {
      ...contextIntegrity,
      payloadHash: createHash('sha256').update(JSON.stringify(contextPayload)).digest('hex'),
    };
    await fsExtra.writeJson(contextPath, legacyContext);
    delete manifest.protocol.taskContextCommand;
    delete manifest.protocol.taskReadOrder;
    manifest.protocol.sourcePolicy.sourceMutation = 'governed-only';
    const { integrity, ...unsigned } = manifest;
    manifest.integrity = {
      ...integrity,
      projectContextHash: legacyContext.integrity.payloadHash,
      payloadHash: hashCanonicalJson(unsigned),
    };
    await fsExtra.writeJson(entryPath, manifest);
    const before = await fsExtra.readFile(entryPath, 'utf8');
    const contextBefore = await fsExtra.readFile(contextPath, 'utf8');
    const result = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready' && result.status !== 'partial')
      throw new Error('Unexpected budget refusal');
    expect(result.grounding).toMatchObject({
      status: 'ready',
      claims: { sourceMutation: 'governed-cli-transaction-only' },
    });
    expect(await fsExtra.readFile(entryPath, 'utf8')).toBe(before);
    expect(await fsExtra.readFile(contextPath, 'utf8')).toBe(contextBefore);
    manifest.protocol.sourcePolicy.sourceMutation = 'risk-and-project-policy-based';
    await fsExtra.writeJson(entryPath, manifest);
    const tampered = await buildAgentTaskContext({
      projectPath: sourcePath,
      task: 'Inspect retryDelay',
    });
    expect(tampered.status).toBe('partial');
    if (tampered.status !== 'ready' && tampered.status !== 'partial')
      throw new Error('Unexpected budget refusal');
    expect(tampered.grounding.status).toBe('unavailable');
    expect(tampered.graph.status).toBe('unavailable');
  });

  it('does not turn an oversized component into partial context or recommend an ineffective packet retry', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-agent-context-large-'));
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'large-workspace',
      private: true,
    });
    await Promise.all(
      Array.from({ length: 160 }, (_, index) =>
        fsExtra.outputJson(path.join(projectPath!, `packages/package-${index}/package.json`), {
          name: `package-${index}`,
          scripts: { test: 'node --test', build: 'tsc', start: 'node index.js' },
        })
      )
    );
    const result = await buildAgentTaskContext({
      projectPath,
      task: 'Inspect project checks',
      maxBytes: 131072,
    });
    expect(result.status).toBe('insufficient-budget');
    if (result.status !== 'insufficient-budget')
      throw new Error('Expected component-limit refusal');
    expect(result.message).toContain('component');
    expect(result.recovery.some((action) => action.kind === 'retry')).toBe(false);
    expect(result.nextActions.join('\n')).toContain('native evidence');
    expect(result.recovery).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'select-path', requiredOption: '--path' }),
      ])
    );
  });

  it('returns useful native project checks when Workspai membership is absent', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-agent-context-'));
    await writeFile(
      path.join(projectPath, 'package.json'),
      JSON.stringify({
        name: 'sample-api',
        scripts: { test: 'vitest run', build: 'tsc -b' },
      })
    );
    await writeFile(path.join(projectPath, 'index.ts'), 'export const value = 1;\n');
    const before = (await readdir(projectPath)).sort();

    const result = await buildAgentTaskContext({
      projectPath,
      task: 'Add a test for the exported value',
      path: 'index.ts',
    });

    expect(result.status).toBe('partial');
    if (result.status !== 'partial') throw new Error('Expected native packet');
    expect(result.scope).toMatchObject({
      project: path.basename(projectPath),
      projectPath: '.',
      workspace: null,
      binding: 'not-workspai-managed',
    });
    expect(result.execution.workspaceLocator).toBeNull();
    expect(result.operatingRules.join(' ')).not.toContain('A workspace: locator belongs');
    expect(result.grounding).toMatchObject({ status: 'unavailable' });
    expect(result.graph).toMatchObject({ status: 'unavailable' });
    expect(result.nextActions).toEqual(
      expect.arrayContaining([
        expect.stringContaining('repository instructions'),
        expect.stringContaining('native source search and tests'),
      ])
    );
    expect(result.lifecycle).toMatchObject({
      status: 'ready',
      selection: { path: 'index.ts', mode: 'closest-unit' },
      units: [{ runtime: 'node', ecosystem: 'npm' }],
    });
    expect(JSON.stringify(result)).not.toContain(projectPath);
    expect((await readdir(projectPath)).sort()).toEqual(before);
    expect(result.budget.usedBytes).toBe(Buffer.byteLength(`${JSON.stringify(result)}\n`, 'utf8'));
    const { integrity, ...payload } = result;
    expect(integrity.payloadHash).toBe(
      createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    );
  });

  it('rejects unsafe task paths and invalid byte budgets', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-agent-context-'));
    await expect(
      buildAgentTaskContext({ projectPath, task: 'Inspect source', path: '../outside.ts' })
    ).rejects.toThrow(/remain inside the selected project/i);
    await expect(
      buildAgentTaskContext({ projectPath, task: 'Inspect source', path: 'src\u0000/main.ts' })
    ).rejects.toThrow(/project-relative path/i);
    expect(() => agentTaskContextByteBudget(1024)).toThrow(/between 8192 and/i);
    expect(() => agentTaskContextByteBudget('32kb')).toThrow(/integer/i);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a task path that escapes through a symlink',
    async () => {
      projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-agent-context-link-'));
      const project = path.join(projectPath, 'app');
      const outside = path.join(projectPath, 'outside');
      await mkdir(project);
      await mkdir(outside);
      await symlink(outside, path.join(project, 'linked'), 'dir');

      await expect(
        buildAgentTaskContext({
          projectPath: project,
          task: 'Inspect a manifest',
          path: 'linked/package.json',
        })
      ).rejects.toThrow(/symbolic link/i);
    }
  );

  it('refuses invalid project Graph scopes without broadening the CLI query', async () => {
    const { sourcePath } = await managedProject('linked');
    const cli = path.resolve('dist/index.js');
    for (const { args, code } of [
      { args: ['search', 'index', '--scope', 'project:'], code: 'invalid' },
      {
        args: ['search', 'index', '--view', 'agent', '--scope', 'project:other-workspace-project'],
        code: 'unknown-project',
      },
      { args: ['entities', '--scope', 'api'], code: 'invalid' },
      { args: ['emit', '--scope', 'project:api'], code: 'unsupported' },
    ]) {
      const result = await execa(process.execPath, [cli, 'workspace', 'graph', ...args, '--json'], {
        cwd: sourcePath,
        reject: false,
      });
      expect(result.exitCode, result.stdout).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: 'error',
        error: { code: `workspace.graph.scope.${code}` },
      });
    }
  });

  it('exposes the bounded packet through the installed CLI command without requiring adoption', async () => {
    projectPath = await mkdtemp(path.join(tmpdir(), 'workspai-agent-context-cli-'));
    await writeFile(
      path.join(projectPath, 'package.json'),
      JSON.stringify({ name: 'unmanaged-api', scripts: { test: 'vitest run' } })
    );
    await writeFile(path.join(projectPath, 'index.ts'), 'export const value = 1;\n');

    const result = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--task',
        'Add a focused test for the exported value',
        '--project',
        projectPath,
        '--path',
        'index.ts',
        '--max-bytes',
        '8192',
      ],
      { reject: false }
    );

    expect(result.exitCode).toBe(0);
    const packet = JSON.parse(result.stdout);
    expect(packet.status).toBe('partial');
    expect(packet.budget.usedBytes).toBeLessThanOrEqual(8192);
    expect(packet).toMatchObject({
      schemaVersion: 'workspai.agent-task-context.v1',
      status: 'partial',
      scope: { binding: 'not-workspai-managed', projectPath: '.', workspace: null },
      grounding: { status: 'unavailable' },
      graph: { status: 'unavailable' },
      lifecycle: { status: 'ready', selection: { path: 'index.ts', mode: 'closest-unit' } },
    });
    expect(result.stdout).not.toContain(projectPath);
  });

  it('supports a user-approved managed-default Graph read through the installed CLI without relinking', async () => {
    const { sourcePath, homeDir } = await managedProject('managed-default');
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', homeDir);
    const linkPath = path.join(sourcePath, '.workspai/workspace-link.local.json');
    await fsExtra.remove(linkPath);

    const result = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--task',
        'Explain the retry implementation',
        '--project',
        sourcePath,
        '--path',
        'src/index.ts',
        '--workspace-default',
      ],
      { reject: false }
    );

    expect(result.exitCode).toBe(0);
    const packet = JSON.parse(result.stdout);
    expect(packet).toMatchObject({
      status: 'ready',
      scope: {
        binding: 'canonical-project-member',
        workspaceResolution: { status: 'resolved', source: 'explicit', managedDefault: true },
      },
      graph: { status: 'results' },
    });
    expect(result.stdout).not.toContain(homeDir);
    expect(await fsExtra.pathExists(linkPath)).toBe(false);
  });

  it('supports an exact user-approved non-default workspace root through the installed CLI', async () => {
    const { sourcePath, workspacePath } = await managedProject('linked');
    const linkPath = path.join(sourcePath, '.workspai/workspace-link.local.json');
    const originalLink = await readFile(linkPath, 'utf8');

    const result = await execa(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'agent',
        'context',
        '--task',
        'Explain the retry implementation',
        '--project',
        sourcePath,
        '--path',
        'src/index.ts',
        '--workspace',
        workspacePath,
      ],
      { reject: false }
    );

    expect(result.exitCode).toBe(0);
    const packet = JSON.parse(result.stdout);
    expect(packet).toMatchObject({
      status: 'ready',
      scope: {
        binding: 'canonical-project-member',
        workspaceResolution: { status: 'resolved', source: 'explicit', managedDefault: false },
      },
      graph: { status: 'results' },
    });
    expect(result.stdout).not.toContain(workspacePath);
    expect(await readFile(linkPath, 'utf8')).toBe(originalLink);
  });
});
