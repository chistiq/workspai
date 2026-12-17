import os from 'node:os';
import path from 'node:path';

import fsExtra from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import {
  planVerifiedGoal,
  readVerifiedGoal,
  VERIFIED_GOAL_LAST_RUN_REPORT_PATH,
  verifyVerifiedGoal,
} from '../verified-goal.js';
import { normalizeRegistryPath } from '../utils/registry-path.js';

const roots: string[] = [];

async function workspaceFixture(): Promise<string> {
  const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-goal-'));
  roots.push(workspacePath);
  await fsExtra.writeJson(path.join(workspacePath, '.workspai-workspace'), {
    name: path.basename(workspacePath),
    profile: 'polyglot',
  });
  await fsExtra.ensureDir(path.join(workspacePath, '.workspai', 'reports'));
  return workspacePath;
}

async function registerProject(
  workspacePath: string,
  input: { name: string; relativePath: string; runtime?: string; framework?: string }
): Promise<void> {
  await fsExtra.ensureDir(path.join(workspacePath, input.relativePath));
  await fsExtra.writeJson(path.join(workspacePath, '.workspai', 'workspace.contract.json'), {
    schemaVersion: 1,
    kind: 'rapidkit.workspace.contract',
    generatedAt: '2026-07-30T00:00:00.000Z',
    workspace: { name: path.basename(workspacePath), profile: 'polyglot' },
    projects: [
      {
        slug: input.name,
        relativePath: input.relativePath,
        runtime: input.runtime ?? 'node',
        framework: input.framework ?? 'node',
        kit: input.framework ?? 'node',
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
  });
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fsExtra.remove(root)));
});

describe('verified engineering goals', () => {
  it('records each task criterion, deduplicates declared checks, and leaves observations unverified', async () => {
    const workspacePath = await workspaceFixture();
    await registerProject(workspacePath, { name: 'web', relativePath: 'web' });
    const projectPath = path.join(workspacePath, 'web');
    await fsExtra.ensureDir(path.join(projectPath, '.workspai'));
    await fsExtra.writeFile(
      path.join(projectPath, 'verify.cjs'),
      "require('node:fs').appendFileSync('.workspai/executions', 'x');\n"
    );
    await fsExtra.writeJson(path.join(projectPath, 'workspai.checks.json'), {
      schemaVersion: 'workspai.project-checks.v1',
      checks: {
        'check:mobile': { executable: 'node', args: ['verify.cjs'], inputs: ['verify.cjs'] },
      },
    });
    const verification = { kind: 'project-check' as const, project: 'web', name: 'check:mobile' };
    const planned = await planVerifiedGoal({
      workspacePath,
      kind: 'task',
      scope: 'project:web',
      task: {
        summary: '\u0628\u0631\u0631\u0633\u06cc',
        requirements: [
          { id: 'empty-state', expected: 'The empty result is visible.', verification },
          { id: 'fallback', expected: 'The fallback stays available.', verification },
          {
            id: 'screen-reader',
            expected: 'Screen reader announces the new result.',
            verification: { kind: 'observation' },
          },
          {
            id: 'build',
            expected: 'The site builds.',
            verification: { ...verification, name: 'missing-build' },
          },
        ],
      },
    });
    expect(planned.status.checks.map((check) => check.status)).toEqual(Array(4).fill('missing'));
    const status = await verifyVerifiedGoal({ workspacePath, goalId: planned.goal.id });
    expect(status.state).toBe('blocked');
    expect(status.progress).toMatchObject({ value: 2, target: 4 });
    expect(status.checks).toMatchObject([
      {
        id: 'empty-state',
        status: 'passed',
        receipt: { project: 'web', exitCode: 0, cwd: '.', manifest: 'workspai.checks.json' },
      },
      { id: 'fallback', status: 'passed', receipt: { exitCode: 0 } },
      { id: 'screen-reader', status: 'missing' },
      { id: 'build', status: 'missing', actual: expect.stringContaining('not-declared') },
    ]);
    expect(await fsExtra.readFile(path.join(projectPath, '.workspai', 'executions'), 'utf8')).toBe(
      'x'
    );
    expect((await readVerifiedGoal(workspacePath, planned.goal.id)).status).toEqual(status);

    const review = await verifyVerifiedGoal({ workspacePath, goalId: planned.goal.id, run: false });
    expect(review.attempt).toBe(status.attempt);
    expect(review.checks.slice(0, 2).map((check) => check.status)).toEqual(['passed', 'passed']);
    await fsExtra.writeFile(
      path.join(projectPath, 'new-source.cjs'),
      '// edited after the check\n'
    );
    const expired = await verifyVerifiedGoal({
      workspacePath,
      goalId: planned.goal.id,
      run: false,
    });
    expect(expired.checks[0]).toMatchObject({
      status: 'missing',
      actual: expect.stringContaining('no longer matches'),
    });
    expect((await readVerifiedGoal(workspacePath, planned.goal.id)).status).toEqual(status);
    expect(await fsExtra.readFile(path.join(projectPath, '.workspai', 'executions'), 'utf8')).toBe(
      'x'
    );

    const retry = await verifyVerifiedGoal({
      workspacePath,
      goalId: planned.goal.id,
      criterion: 'fallback',
    });
    expect(retry.checks.map((check) => check.status)).toEqual([
      'missing',
      'passed',
      'missing',
      'missing',
    ]);
    expect(await fsExtra.readFile(path.join(projectPath, '.workspai', 'executions'), 'utf8')).toBe(
      'xx'
    );

    await fsExtra.writeFile(
      path.join(projectPath, 'verify.cjs'),
      "require('node:fs').writeFileSync('verify.cjs', '// changed');\n"
    );
    const stale = await verifyVerifiedGoal({ workspacePath, goalId: planned.goal.id });
    expect(stale.checks[0]).toMatchObject({
      status: 'blocked',
      actual: expect.stringContaining('source snapshot changed'),
    });
    expect(stale.checks[0].receipt?.sourceBefore).not.toBe(stale.checks[0].receipt?.sourceAfter);
  });

  it('rejects duplicate criteria, out-of-scope checks and executable input', async () => {
    const workspacePath = await workspaceFixture();
    await registerProject(workspacePath, { name: 'web', relativePath: 'web' });
    const observation = {
      id: 'behavior',
      expected: 'The behavior matches the requirement.',
      verification: { kind: 'observation' as const },
    };
    const plan = (
      requirements: (typeof observation)[] | import('../goals/task-acceptance.js').TaskCriterion[]
    ) =>
      planVerifiedGoal({
        workspacePath,
        kind: 'task',
        scope: 'project:web',
        task: { summary: 'Check the outcome', requirements },
      });
    await expect(plan([observation, observation])).rejects.toThrow('Duplicate task criterion');
    await expect(
      plan([
        {
          ...observation,
          verification: { kind: 'project-check', project: 'worker', name: 'test' },
        },
      ])
    ).rejects.toThrow('outside the selected scope');
    const executable = {
      kind: 'project-check',
      project: 'web',
      name: 'test',
      command: 'node anything.js',
    } as const;
    await expect(plan([{ ...observation, verification: executable }])).rejects.toThrow('command');
  });

  it('preserves the marker-defined workspace identity in durable goal evidence', async () => {
    const workspacePath = await workspaceFixture();
    await fsExtra.writeJson(path.join(workspacePath, '.workspai-workspace'), {
      signature: 'RAPIDKIT_WORKSPACE',
      name: 'logical-enterprise-workspace',
    });

    const result = await planVerifiedGoal({
      workspacePath,
      kind: 'release-readiness',
    });

    expect(result.goal.workspace.name).toBe('logical-enterprise-workspace');
    expect((await fsExtra.readJson(result.goal.artifactPaths.goal)).workspace.name).toBe(
      'logical-enterprise-workspace'
    );
  });

  it('plans and deterministically resumes the same release goal', async () => {
    const workspacePath = await workspaceFixture();
    const first = await planVerifiedGoal({
      workspacePath,
      kind: 'release-readiness',
    });
    const second = await planVerifiedGoal({
      workspacePath,
      kind: 'release-readiness',
    });

    expect(first.goal.id).toBe(second.goal.id);
    expect(first.resumed).toBe(false);
    expect(second.resumed).toBe(true);
    expect(first.status.state).toBe('planned');
    expect(await fsExtra.pathExists(first.goal.artifactPaths.goal)).toBe(true);
    expect(
      await fsExtra.pathExists(path.join(workspacePath, VERIFIED_GOAL_LAST_RUN_REPORT_PATH))
    ).toBe(true);
  });

  it('keeps safe dependency constraints in the durable contract', async () => {
    const workspacePath = await workspaceFixture();
    await fsExtra.writeJson(
      path.join(workspacePath, '.workspai', 'reports', 'doctor-last-run.json'),
      {
        schemaVersion: 'doctor-workspace-evidence-v1',
        generatedAt: new Date().toISOString(),
        projects: [
          {
            name: 'api',
            path: path.join(workspacePath, 'api'),
            dependencyAudit: {
              generatedAt: new Date().toISOString(),
              status: 'vulnerable',
              blockingFindingCount: 3,
              findingCount: 3,
            },
          },
        ],
      }
    );

    const result = await planVerifiedGoal({
      workspacePath,
      kind: 'dependency-security',
    });

    expect(result.goal.constraints).toMatchObject({
      allowBreakingChanges: false,
      allowForce: false,
      requireBuild: true,
      requireTests: true,
    });
    expect(result.goal.baseline).toMatchObject({
      value: 3,
      target: 0,
      status: 'unsatisfied',
    });
  });

  it('captures nested monorepo manifests while excluding generated dependency trees', async () => {
    const workspacePath = await workspaceFixture();
    await registerProject(workspacePath, { name: 'platform', relativePath: 'platform' });
    await fsExtra.outputJson(path.join(workspacePath, 'platform', 'package.json'), {
      name: 'platform',
      private: true,
    });
    await fsExtra.outputJson(path.join(workspacePath, 'platform', 'apps', 'web', 'package.json'), {
      name: 'web',
      dependencies: { react: '^19.0.0' },
    });
    await fsExtra.outputJson(
      path.join(workspacePath, 'platform', 'node_modules', 'ignored', 'package.json'),
      { name: 'ignored' }
    );

    const result = await planVerifiedGoal({
      workspacePath,
      kind: 'dependency-security',
    });
    const paths = result.goal.dependencySafetyBaseline?.manifests.map((entry) => entry.path);

    expect(paths).toEqual(['platform/apps/web/package.json', 'platform/package.json']);
  });

  it('rejects a durable goal whose safety constraints were weakened after planning', async () => {
    const workspacePath = await workspaceFixture();
    const planned = await planVerifiedGoal({
      workspacePath,
      kind: 'dependency-security',
    });
    const tampered = structuredClone(planned.goal);
    tampered.constraints.allowForce = true;
    await fsExtra.writeJson(planned.goal.artifactPaths.goal, tampered, { spaces: 2 });

    await expect(readVerifiedGoal(workspacePath, planned.goal.id)).rejects.toThrow(
      'Verified goal artifacts are inconsistent'
    );
  });

  it('does not claim verification when execution evidence is disabled', async () => {
    const workspacePath = await workspaceFixture();
    const planned = await planVerifiedGoal({
      workspacePath,
      kind: 'dependency-security',
    });
    const status = await verifyVerifiedGoal({
      workspacePath,
      goalId: planned.goal.id,
      run: false,
    });
    const persisted = await readVerifiedGoal(workspacePath, planned.goal.id);

    expect(status.state).toBe('blocked');
    expect(status.blockingReasons.length).toBeGreaterThan(0);
    expect(persisted.status).toEqual(status);
  });

  it('supports a workspace-wide coverage goal without hiding missing projects', async () => {
    const workspacePath = await workspaceFixture();
    const planned = await planVerifiedGoal({
      workspacePath,
      kind: 'test-coverage',
      target: 75,
    });

    expect(planned.goal.scope).toEqual({ kind: 'workspace' });
    expect(planned.goal.baseline).toMatchObject({
      value: null,
      target: 75,
      status: 'unavailable',
    });
    expect(planned.goal.baseline.message).toContain('does not contain a registered project');
  });

  it('binds a verified goal to an explicit canonical project set', async () => {
    const workspacePath = await workspaceFixture();
    await fsExtra.writeJson(path.join(workspacePath, '.workspai', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      generatedAt: '2026-07-30T00:00:00.000Z',
      workspace: { name: path.basename(workspacePath), profile: 'polyglot' },
      projects: ['api', 'worker'].map((name) => ({
        slug: name,
        relativePath: name,
        runtime: name === 'api' ? 'node' : 'python',
        framework: name === 'api' ? 'nestjs' : 'fastapi',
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
      })),
    });
    await Promise.all(
      ['api', 'worker'].map((name) => fsExtra.ensureDir(path.join(workspacePath, name)))
    );

    const planned = await planVerifiedGoal({
      workspacePath,
      kind: 'test-coverage',
      scope: 'projects:api,worker',
      runtime: 'python',
      target: 75,
    });

    expect(planned.goal.scope).toEqual({
      kind: 'project-set',
      projects: [
        { projectName: 'api', projectPath: normalizeRegistryPath(path.join(workspacePath, 'api')) },
        {
          projectName: 'worker',
          projectPath: normalizeRegistryPath(path.join(workspacePath, 'worker')),
        },
      ],
    });
    expect(planned.goal.summary).toContain('api, worker');
  });
});
