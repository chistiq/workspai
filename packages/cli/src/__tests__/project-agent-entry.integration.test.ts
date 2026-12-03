import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import fsExtra from 'fs-extra';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';

import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_SUPPLEMENTAL_ARTIFACTS,
} from '../contracts/workspace-intelligence-runtime-registry.js';
import { buildAgentBootstrapReceipt } from '../project-agent-entry.js';
import { buildAgentBootstrapView } from '../agent-bootstrap-view.js';
import { syncProjectIntelligenceLens } from '../project-intelligence-lens.js';
import { writeProjectWorkspaceLink } from '../project-workspace-link.js';
import { planGoalPack } from '../goal-pack.js';
import { transitionGoalLifecycle } from '../goal-lifecycle.js';
import {
  buildWorkspaceAgentReportsIndex,
  AGENT_REPORTS_INDEX_PATH,
} from '../workspace-agent-sync.js';
import { buildWorkspaceAgentContext, writeWorkspaceAgentContext } from '../workspace-context.js';
import {
  buildWorkspaceOperationalSkills,
  writeWorkspaceOperationalSkills,
} from '../workspace-operational-skills.js';
import {
  buildWorkspaceModel,
  writeWorkspaceModel,
  type WorkspaceModel,
} from '../workspace-model.js';

describe('canonical-first project agent entry', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => fsExtra.remove(root)));
  });

  it.each([
    { args: ['--view', 'other', '--json'], message: '--view must be full or agent' },
    { args: ['--view', 'agent'], message: '--view agent requires --json' },
    { args: ['--max-bytes', '4096', '--json'], message: '--max-bytes requires --view agent' },
    {
      args: ['--view', 'agent', '--max-bytes', '1e4', '--json'],
      message: '--max-bytes must be an integer',
    },
  ])(
    'rejects invalid consumer output options before resolving project data: $message',
    async ({ args, message }) => {
      const result = await execa(
        process.execPath,
        [path.resolve('dist/index.js'), 'agent', 'bootstrap', ...args],
        { reject: false }
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(message);
      expect(result.stdout).not.toContain('workspai.agent-bootstrap-receipt.v1');
    }
  );

  it('issues a ready, portable receipt from generated Model and Graph evidence', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'workspai-agent-entry-'));
    roots.push(root);
    const workspacePath = path.join(root, 'workspace');
    const projectPath = path.join(root, 'projects', 'api');
    const unrelatedProjectPath = path.join(root, 'projects', 'worker');
    await fsExtra.outputFile(path.join(workspacePath, '.workspai-workspace'), 'workspace\n');
    await fsExtra.outputJson(path.join(workspacePath, '.rapidkit', 'workspace.json'), {
      workspace_name: 'agent-entry-lab',
      profile: 'polyglot',
    });
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      name: 'api',
      version: '1.0.0',
      scripts: { build: 'tsc', test: 'vitest run' },
      dependencies: { express: '^5.0.0' },
    });
    await fsExtra.outputFile(
      path.join(projectPath, 'src', 'index.ts'),
      'export const health = "ok";\n'
    );
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      schema_version: '1.0',
      name: 'api',
      runtime: 'node',
      framework: 'express',
      adoption: { managed_by: 'workspai', mode: 'linked' },
    });
    await fsExtra.outputJson(path.join(unrelatedProjectPath, 'package.json'), {
      name: 'worker',
      version: '1.0.0',
      scripts: { build: 'tsc', test: 'vitest run' },
    });
    await fsExtra.outputFile(
      path.join(unrelatedProjectPath, 'src', 'index.ts'),
      'export const processJob = () => "done";\n'
    );
    await fsExtra.outputJson(path.join(unrelatedProjectPath, '.workspai', 'project.json'), {
      schema_version: '1.0',
      name: 'worker',
      runtime: 'node',
      framework: 'generic',
      adoption: { managed_by: 'workspai', mode: 'linked' },
    });
    await fsExtra.outputJson(
      path.join(workspacePath, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract),
      {
        schemaVersion: 1,
        kind: 'rapidkit.workspace.contract',
        generatedAt: '2026-08-16T00:00:00.000Z',
        workspace: { name: 'agent-entry-lab', profile: 'polyglot' },
        projects: [
          {
            slug: 'api',
            relativePath: 'external/api',
            externalPath: projectPath,
            relationship: 'adopted',
            runtime: 'node',
            framework: 'express',
            modules: [],
            ports: [],
            contracts: {
              owns: [],
              apis: [],
              publishes: [],
              consumes: [],
              dependsOn: [],
              env: [],
            },
          },
          {
            slug: 'worker',
            relativePath: 'external/worker',
            externalPath: unrelatedProjectPath,
            relationship: 'adopted',
            runtime: 'node',
            framework: 'generic',
            modules: [],
            ports: [],
            contracts: {
              owns: [],
              apis: [],
              publishes: [],
              consumes: [],
              dependsOn: [],
              env: [],
            },
          },
        ],
      }
    );
    await writeProjectWorkspaceLink({
      workspacePath,
      projectPath,
      projectName: 'api',
      relationship: 'adopted',
      workspaceName: 'agent-entry-lab',
      relativePath: 'external/api',
      now: new Date('2026-08-16T00:00:00.000Z'),
    });
    await writeProjectWorkspaceLink({
      workspacePath,
      projectPath: unrelatedProjectPath,
      projectName: 'worker',
      relationship: 'adopted',
      workspaceName: 'agent-entry-lab',
      relativePath: 'external/worker',
      now: new Date('2026-08-16T00:00:00.000Z'),
    });

    // Adoption creates host entry surfaces before the canonical graph captures
    // the live source fingerprint.
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath,
      projectName: 'api',
      relationship: 'adopted',
      mode: 'managed',
      now: new Date('2026-08-16T00:00:00.000Z'),
    });
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath: unrelatedProjectPath,
      projectName: 'worker',
      relationship: 'adopted',
      mode: 'managed',
      now: new Date('2026-08-16T00:00:00.000Z'),
    });

    const model = await buildWorkspaceModel({
      workspacePath,
      includeEvidence: true,
      now: new Date('2026-08-16T00:01:00.000Z'),
    });
    expect(model.projects.map((project) => project.name)).toContain('api');
    await writeWorkspaceModel(model, workspacePath);
    const persistedModel = (await fsExtra.readJson(
      path.join(workspacePath, WORKSPACE_INTELLIGENCE_ARTIFACTS.model)
    )) as WorkspaceModel;
    const workspaceContext = await buildWorkspaceAgentContext({
      workspacePath,
      model: persistedModel,
      agent: 'codex',
      now: new Date('2026-08-16T00:02:00.000Z'),
    });
    await writeWorkspaceAgentContext(workspaceContext, workspacePath);
    const skills = buildWorkspaceOperationalSkills({
      workspacePath,
      model: persistedModel,
      context: workspaceContext,
    });
    await writeWorkspaceOperationalSkills({
      workspacePath,
      skills,
      generatedAt: new Date('2026-08-16T00:02:00.000Z').toISOString(),
      write: true,
    });
    const index = await buildWorkspaceAgentReportsIndex({
      workspacePath,
      now: new Date('2026-08-16T00:02:00.000Z'),
    });
    await fsExtra.outputJson(path.join(workspacePath, AGENT_REPORTS_INDEX_PATH), index);
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath,
      projectName: 'api',
      relationship: 'adopted',
      mode: 'managed',
      now: new Date('2026-08-16T00:03:00.000Z'),
    });
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath: unrelatedProjectPath,
      projectName: 'worker',
      relationship: 'adopted',
      mode: 'managed',
      now: new Date('2026-08-16T00:03:00.000Z'),
    });

    const receipt = await buildAgentBootstrapReceipt({
      startPath: projectPath,
      forAgent: 'codex',
      now: new Date('2026-08-16T00:04:00.000Z'),
    });

    expect(receipt.checks.filter((check) => check.status !== 'passed')).toEqual([]);
    expect(receipt).toMatchObject({
      status: 'ready',
      statusScope: 'agent-grounding',
      readiness: {
        agentGrounding: 'ready',
        architectureEvidence: 'ready',
        projectEnvironment: 'ready',
        release: 'not-verified',
      },
      resolvedHost: 'codex',
      project: { name: 'api', relativePath: 'external/api' },
      workspace: {
        name: 'agent-entry-lab',
        resolved: true,
        identityIsFilesystemPath: false,
        resolverCommand: 'workspai project workspace status --json',
        portableUriScheme: 'workspace:',
        resolvedPathPolicy: 'runtime-private-never-persist',
      },
      activeGoal: { present: false, appliesToProject: false, status: 'none' },
      canonicalEvidence: {
        projectContext: '.workspai/reports/project-context-agent.json',
        projectKnowledgeGraph: '.workspai/reports/project-knowledge-graph-reference.json',
        workspaceIndex: 'workspace:.workspai/reports/INDEX.json',
        workspaceContext: 'workspace:.workspai/reports/workspace-context-agent.json',
        workspaceModel: 'workspace:.workspai/reports/workspace-model.json',
        knowledgeGraph: 'workspace:.workspai/reports/workspace-knowledge-graph.json',
        workspaceSkillsIndex: 'workspace:.workspai/reports/workspace-skills-index.json',
        boundedGraphSearch:
          'command:workspai workspace graph search <task-query> --scope project:<project> --limit 12 --json',
        graphMatchesModel: true,
        liveInputsValidated: true,
        modelFreshness: 'fresh',
        graphFreshness: 'fresh',
      },
      claims: { architecture: 'allowed-with-citations' },
      integrity: { portable: true, absolutePathsEmitted: false },
    });
    expect(receipt.requiredReadOrder.slice(0, 4)).toEqual([
      '.workspai/agent-entry.v1.json',
      'command:workspai agent bootstrap --for-agent codex --strict --json',
      'command:workspai project workspace status --json',
      '.workspai/reports/project-context-agent.json',
    ]);
    expect(receipt.requiredReadOrder).not.toContain(
      'workspace:.workspai/reports/workspace-knowledge-graph.json'
    );
    expect(receipt.requiredReadOrder).not.toContain(
      'command:workspai workspace graph search <task-query> --scope project:<project> --limit 12 --json'
    );
    expect(receipt.canonicalEvidence.boundedGraphSearch).toBe(
      'command:workspai workspace graph search <task-query> --scope project:<project> --limit 12 --json'
    );
    expect(receipt.requiredReadOrder).toContain(
      'workspace:.workspai/reports/workspace-skills-index.json'
    );
    expect(JSON.stringify(receipt)).not.toContain(root);

    const view = buildAgentBootstrapView(receipt);
    expect(view.status).toBe('ready');
    if (view.status === 'insufficient-budget') throw new Error('Unexpected fixture budget failure');
    expect(view.claims).toEqual(receipt.claims);
    expect(view.canonicalEvidence).toEqual(receipt.canonicalEvidence);
    expect(view.sourceReceipt.integrity).toEqual(receipt.integrity);
    expect(view.requiredReadOrder).not.toContain(receipt.requiredReadOrder[1]);

    // Expired verification reports must not invalidate a freshly sealed source
    // graph. Structural expiry must still fail closed with the same live inputs.
    const modelPath = path.join(workspacePath, WORKSPACE_INTELLIGENCE_ARTIFACTS.model);
    for (const category of ['verification', 'structure'] as const) {
      const changedModel = structuredClone(persistedModel);
      const fact = changedModel.facts!.find((item) => item.freshness.category === category)!;
      expect(fact).toBeDefined();
      fact.freshness.status = 'stale';
      changedModel.factFreshness!.status = 'stale';
      await fsExtra.writeJson(modelPath, changedModel);
      await syncProjectIntelligenceLens({
        workspacePath,
        projectPath,
        projectName: 'api',
        relationship: 'adopted',
        mode: 'managed',
      });
      const ttlReceipt = await buildAgentBootstrapReceipt({
        startPath: projectPath,
        forAgent: 'codex',
      });
      expect(ttlReceipt.checks.find((check) => check.id === 'live-inputs')?.status).toBe('passed');
      expect(ttlReceipt.checks.find((check) => check.id === 'persisted-freshness')?.status).toBe(
        category === 'verification' ? 'passed' : 'failed'
      );
      expect(ttlReceipt.status).toBe(category === 'verification' ? 'degraded' : 'blocked');
      if (category === 'verification') {
        expect(ttlReceipt.readiness.architectureEvidence).toBe('ready');
        expect(ttlReceipt.checks).toContainEqual(
          expect.objectContaining({ id: 'verification-freshness', status: 'warning' })
        );
        expect((await fsExtra.readJson(modelPath)).factFreshness.status).toBe('stale');
      }
    }
    await fsExtra.writeJson(modelPath, persistedModel);
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath,
      projectName: 'api',
      relationship: 'adopted',
      mode: 'managed',
    });

    const cliArgs = [
      path.resolve('dist/index.js'),
      'agent',
      'bootstrap',
      '--project',
      projectPath,
      '--for-agent',
      'codex',
      '--strict',
      '--json',
      '--no-live-inputs',
    ];
    const fullRun = await execa(process.execPath, cliArgs, { reject: false });
    const compactRun = await execa(process.execPath, [...cliArgs, '--view', 'agent'], {
      reject: false,
    });
    expect(fullRun.exitCode).toBe(2);
    expect(compactRun.exitCode).toBe(2);
    const fullOutput = JSON.parse(fullRun.stdout);
    const compactOutput = JSON.parse(compactRun.stdout);
    expect(fullOutput.schemaVersion).toBe('workspai.agent-bootstrap-receipt.v1');
    expect(compactOutput.schemaVersion).toBe('workspai.agent-bootstrap-view.v1');
    expect(compactOutput.status).toBe(fullOutput.status);
    expect(compactOutput.claims).toEqual(fullOutput.claims);
    expect(compactOutput.canonicalEvidence).toEqual(fullOutput.canonicalEvidence);
    expect(compactOutput.checks.findings).toEqual(
      fullOutput.checks.filter((item: { status: string }) => item.status !== 'passed')
    );
    expect(Buffer.byteLength(compactRun.stdout + '\n')).toBe(compactOutput.budget.usedBytes);
    expect(Buffer.byteLength(compactRun.stdout)).toBeLessThan(Buffer.byteLength(fullRun.stdout));
    const smallRun = await execa(
      process.execPath,
      [...cliArgs, '--view', 'agent', '--max-bytes', '1024'],
      { reject: false }
    );
    expect(smallRun.exitCode).toBe(2);
    expect(JSON.parse(smallRun.stdout).status).toBe('insufficient-budget');
    expect(Buffer.byteLength(smallRun.stdout + '\n')).toBeLessThanOrEqual(1024);

    const projectContext = await fsExtra.readJson(
      path.join(projectPath, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.projectContextAgent)
    );
    const agentEntry = await fsExtra.readJson(
      path.join(projectPath, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.projectAgentEntry)
    );
    expect(projectContext.workspace).toMatchObject({
      projectKnowledgeGraph: '.workspai/reports/project-knowledge-graph-reference.json',
      model: 'workspace:.workspai/reports/workspace-model.json',
      knowledgeGraph: 'workspace:.workspai/reports/workspace-knowledge-graph.json',
    });
    expect(agentEntry.canonical).toMatchObject({
      projectKnowledgeGraph: '.workspai/reports/project-knowledge-graph-reference.json',
      workspaceModel: 'workspace:.workspai/reports/workspace-model.json',
      knowledgeGraph: 'workspace:.workspai/reports/workspace-knowledge-graph.json',
    });
    expect(agentEntry.protocol.taskReadOrder).toEqual([
      `command:${agentEntry.protocol.taskContextCommand}`,
      'continuation:actions',
      'source:targeted-live-files',
    ]);
    expect(agentEntry.protocol.taskContextCommand).toContain('--view route');
    expect(agentEntry.protocol.requiredReadOrder[1]).toBe(
      'command:workspai agent bootstrap --for-agent generic --strict --json'
    );
    expect(projectContext.agentRouting.mandatoryPreflight.command).toBe(
      agentEntry.protocol.taskContextCommand
    );
    expect(projectContext.agentRouting.requiredReadOrder.slice(1)).toEqual(
      agentEntry.protocol.taskReadOrder
    );

    const projectGraphPath = path.join(
      projectPath,
      WORKSPACE_SUPPLEMENTAL_ARTIFACTS.projectKnowledgeGraphReference
    );
    const mismatchedProjectGraph = await fsExtra.readJson(projectGraphPath);
    mismatchedProjectGraph.canonical.projectionHash = '0'.repeat(64);
    await fsExtra.outputJson(projectGraphPath, mismatchedProjectGraph);
    const mismatchedReceipt = await buildAgentBootstrapReceipt({
      startPath: projectPath,
      forAgent: 'codex',
      now: new Date('2026-08-16T00:04:30.000Z'),
    });
    expect(mismatchedReceipt).toMatchObject({
      status: 'blocked',
      claims: { architecture: 'prohibited' },
    });
    expect(mismatchedReceipt.checks).toContainEqual(
      expect.objectContaining({ id: 'project-knowledge-graph', status: 'failed' })
    );
    await writeWorkspaceModel(persistedModel, workspacePath);

    const plannedGoal = await planGoalPack({
      startPath: projectPath,
      intent: 'Map the health endpoint architecture',
      scope: 'project:api',
      consumer: 'generic',
    });
    expect(plannedGoal.goalPack.scope.projects).toEqual(['api']);
    expect(plannedGoal.goalPack.state).toBe('ready-to-plan');
    await transitionGoalLifecycle({
      workspacePath,
      goalId: plannedGoal.goalPack.id,
      action: 'activate',
    });

    await fsExtra.outputFile(
      path.join(projectPath, 'src', 'index.ts'),
      'export const health = "changed";\n'
    );
    const refreshedModel = await buildWorkspaceModel({
      workspacePath,
      includeEvidence: true,
      now: new Date('2026-08-16T00:05:00.000Z'),
    });
    await writeWorkspaceModel(refreshedModel, workspacePath);
    const refreshedContext = await buildWorkspaceAgentContext({
      workspacePath,
      model: refreshedModel,
      agent: 'generic',
      now: new Date('2026-08-16T00:05:30.000Z'),
    });
    await writeWorkspaceAgentContext(refreshedContext, workspacePath);
    const refreshedIndex = await buildWorkspaceAgentReportsIndex({
      workspacePath,
      now: new Date('2026-08-16T00:05:30.000Z'),
    });
    await fsExtra.outputJson(path.join(workspacePath, AGENT_REPORTS_INDEX_PATH), refreshedIndex);
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath,
      projectName: 'api',
      relationship: 'adopted',
      mode: 'managed',
      now: new Date('2026-08-16T00:06:00.000Z'),
    });
    await syncProjectIntelligenceLens({
      workspacePath,
      projectPath: unrelatedProjectPath,
      projectName: 'worker',
      relationship: 'adopted',
      mode: 'managed',
      now: new Date('2026-08-16T00:06:00.000Z'),
    });

    const staleGoalReceipt = await buildAgentBootstrapReceipt({
      startPath: projectPath,
      forAgent: 'codex',
      now: new Date('2026-08-16T00:07:00.000Z'),
    });
    expect(staleGoalReceipt).toMatchObject({
      status: 'blocked',
      activeGoal: {
        present: true,
        appliesToProject: true,
        status: 'stale',
        id: plannedGoal.goalPack.id,
        goalPack: `workspace:.workspai/goals/${plannedGoal.goalPack.id}/goal-pack.json`,
        agentHandoff: `workspace:.workspai/goals/${plannedGoal.goalPack.id}/agent-handoff.json`,
      },
      canonicalEvidence: { liveInputsValidated: true },
    });
    expect(staleGoalReceipt.checks).toContainEqual(
      expect.objectContaining({ id: 'active-goal', status: 'failed' })
    );
    expect(staleGoalReceipt.nextActions[0]).toBe(
      'workspai goal "Map the health endpoint architecture" --scope project:api --for-agent generic --refresh --json'
    );
    expect(JSON.stringify(staleGoalReceipt)).not.toContain(root);

    const unrelatedProjectReceipt = await buildAgentBootstrapReceipt({
      startPath: unrelatedProjectPath,
      forAgent: 'codex',
      now: new Date('2026-08-16T00:07:30.000Z'),
    });
    expect(unrelatedProjectReceipt).toMatchObject({
      status: 'degraded',
      readiness: {
        agentGrounding: 'degraded',
        architectureEvidence: 'ready',
      },
      activeGoal: {
        present: true,
        appliesToProject: false,
        status: 'stale',
        id: plannedGoal.goalPack.id,
      },
      claims: { architecture: 'allowed-with-citations' },
    });
    expect(unrelatedProjectReceipt.checks).toContainEqual(
      expect.objectContaining({ id: 'active-goal', status: 'warning' })
    );
    expect(unrelatedProjectReceipt.nextActions[0]).toBe(
      'workspai goal "Map the health endpoint architecture" --scope project:api --for-agent generic --refresh --json'
    );
    expect(JSON.stringify(unrelatedProjectReceipt)).not.toContain(root);

    await fsExtra.outputFile(
      path.join(projectPath, 'src', 'index.ts'),
      'export const health = "changed-again";\n'
    );
    const staleReceipt = await buildAgentBootstrapReceipt({
      startPath: projectPath,
      forAgent: 'codex',
      now: new Date('2026-08-16T00:08:00.000Z'),
    });
    expect(staleReceipt).toMatchObject({
      status: 'blocked',
      canonicalEvidence: { liveInputsValidated: false },
      claims: { architecture: 'prohibited' },
    });
    expect(staleReceipt.checks).toContainEqual(
      expect.objectContaining({ id: 'live-inputs', status: 'failed' })
    );
  });
});
