import os from 'os';
import path from 'path';
import fs from 'fs';
import { setTimeout as sleep } from 'node:timers/promises';

import fsExtra from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('execa', () => {
  return {
    execa: vi.fn(),
  };
});

import { execa } from 'execa';
import * as graphSnapshot from '../workspace-knowledge-graph-snapshot.js';
import { resolveWorkspaceRunStageTimeoutMs, runWorkspaceStage } from '../workspace-run';
import { assignStableGraphProjectIdentities } from '../graph-project-identity.js';

async function createProject(workspacePath: string, relPath: string) {
  const projectPath = path.join(workspacePath, relPath);
  await fsExtra.ensureDir(path.join(projectPath, '.rapidkit'));
  await fsExtra.writeJSON(path.join(projectPath, '.rapidkit', 'context.json'), {
    name: relPath,
    runtime: 'node',
  });
  await fsExtra.writeJSON(path.join(projectPath, 'package.json'), {
    scripts: {
      install: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
      build: 'node -e "process.exit(0)"',
      start: 'node -e "process.exit(0)"',
      dev: 'node -e "process.exit(0)"',
    },
  });
  return projectPath;
}

async function createProjectWithoutContext(
  workspacePath: string,
  relPath: string
): Promise<string> {
  const projectPath = path.join(workspacePath, relPath);
  await fsExtra.ensureDir(projectPath);
  return projectPath;
}

function noGateMock(extraArgs?: Record<string, { exitCode: number; stdout: string }>) {
  const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
  execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
    if (extraArgs) {
      for (const [key, val] of Object.entries(extraArgs)) {
        if (args.includes(key)) {
          return { exitCode: val.exitCode, stdout: val.stdout, stderr: '' };
        }
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  });
  return execaMock;
}

describe('workspace-run', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('selects a stable duplicate scope ID and its external root without selecting its namesake', async () => {
    const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-run-duplicate-'));
    const external = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'workspai-run-external-'));
    try {
      const a = await createProject(root, 'a');
      const b = await createProject(external, 'b');
      for (const project of [a, b])
        await fsExtra.outputJson(path.join(project, '.rapidkit/context.json'), {
          name: 'shared',
          runtime: 'node',
        });
      const projects = [
        { name: 'shared', path: 'a' },
        { name: 'shared', path: 'external/b', absolutePath: b },
      ];
      const identities = assignStableGraphProjectIdentities(
        projects.map((project) => ({ ...project, id: project.name }))
      );
      await fsExtra.outputJson(path.join(root, '.workspai/reports/workspace-model.json'), {
        projects,
      });
      noGateMock();
      const report = await runWorkspaceStage({
        workspacePath: root,
        stage: 'test',
        scope: `project:${identities[1]!.id}`,
        planOnly: true,
        json: true,
      });
      expect(report.summary.selectedCount).toBe(1);
      expect(report.projects.find((project) => project.selected)?.path).toBe(b);
      await expect(
        runWorkspaceStage({
          workspacePath: root,
          stage: 'test',
          scope: 'project:shared',
          planOnly: true,
          json: true,
        })
      ).rejects.toThrow('scope is ambiguous');
    } finally {
      await Promise.all([fsExtra.remove(root), fsExtra.remove(external)]);
    }
  });

  it('gates a scoped run using only its project Doctor, without workspace release gates', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'scoped-gates-'));
    try {
      const selected = await createProject(workspacePath, 'services/api');
      await createProject(workspacePath, 'services/unrelated');
      const mock = noGateMock();
      mock.mockImplementation(async (_cmd: string, args: string[], options: { cwd: string }) => {
        if (args.includes('readiness') || (args.includes('doctor') && args.includes('workspace'))) {
          throw new Error('Unrelated workspace release checks must not run');
        }
        if (args.includes('doctor')) {
          expect(options.cwd).toBe(selected);
          expect(args).toContain('project');
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              scope: 'project',
              project: { path: selected },
              healthScore: { errors: 0 },
            }),
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: '{}', stderr: '' };
      });
      const report = await runWorkspaceStage({
        workspacePath,
        stage: 'test',
        scope: 'project:api',
        enforceGates: true,
        json: true,
      });
      expect(report.gates.blocked).toBe(false);
      expect(report.summary).toMatchObject({ selectedCount: 1, passed: 1, skipped: 1 });
      expect(report.gates.results).toContainEqual(
        expect.objectContaining({ gate: 'doctor-project', scope: 'project', status: 'pass' })
      );
    } finally {
      await fsExtra.remove(workspacePath);
    }
  });

  it.each([
    { healthScore: { errors: 1 } },
    {},
    { healthScore: { errors: 'invalid' } },
    { healthScore: { errors: 0, warnings: 'invalid' } },
    { healthScore: { errors: 0, verdict: 'blocked' } },
    { scope: 'project', project: { path: '/wrong/project' }, healthScore: { errors: 0 } },
  ])('blocks a scoped run with failing or malformed project evidence: %j', async (payload) => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'scoped-gates-'));
    try {
      const selected = await createProject(workspacePath, 'services/api');
      noGateMock({
        doctor: {
          exitCode: 0,
          stdout: JSON.stringify({ scope: 'project', project: { path: selected }, ...payload }),
        },
      });
      const report = await runWorkspaceStage({
        workspacePath,
        stage: 'test',
        scope: 'project:api',
        enforceGates: true,
        json: true,
      });
      expect(report.gates.blocked).toBe(true);
      expect(report.summary).toMatchObject({ passed: 0, blocked: 1, exitCode: 1 });
    } finally {
      await fsExtra.remove(workspacePath);
    }
  });

  it('rejects ambiguous project aliases before gates or execution', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'scoped-gates-'));
    try {
      await createProject(workspacePath, 'services/api');
      await createProject(workspacePath, 'tools/api');
      const mock = noGateMock();
      mock.mockClear();
      await expect(
        runWorkspaceStage({ workspacePath, stage: 'test', scope: 'project:api', json: true })
      ).rejects.toThrow('ambiguous');
      expect(mock).not.toHaveBeenCalled();
    } finally {
      await fsExtra.remove(workspacePath);
    }
  });

  it.each([false, true])('preserves scoped Doctor warnings under strict=%s', async (strict) => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'scoped-warning-'));
    try {
      const selected = await createProject(workspacePath, 'api');
      noGateMock({
        doctor: {
          exitCode: 0,
          stdout: JSON.stringify({
            scope: 'project',
            project: { path: selected },
            healthScore: { errors: 0, warnings: 1 },
          }),
        },
      });
      const report = await runWorkspaceStage({
        workspacePath,
        stage: 'test',
        scope: 'project:api',
        enforceGates: true,
        json: true,
        strict,
      });
      expect(report.gates.results[0].status).toBe('warn');
      expect(report.gates.blocked).toBe(false);
      expect(report.summary).toMatchObject({ passed: 1, exitCode: strict ? 1 : 0 });
    } finally {
      await fsExtra.remove(workspacePath);
    }
  });

  it.each(['project:', ''])(
    'rejects an empty explicit scope instead of executing the fleet: %j',
    async (scope) => {
      const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'scoped-gates-'));
      try {
        await createProject(workspacePath, 'api');
        await expect(
          runWorkspaceStage({ workspacePath, stage: 'test', scope, json: true })
        ).rejects.toThrow('non-empty project scope');
      } finally {
        await fsExtra.remove(workspacePath);
      }
    }
  );

  // ─── existing tests ────────────────────────────────────────────────────────

  it('uses runtime-aware cold-init budgets while preserving an explicit override', () => {
    expect(resolveWorkspaceRunStageTimeoutMs('init', 'python')).toBe(600_000);
    expect(resolveWorkspaceRunStageTimeoutMs('init', 'dotnet')).toBe(600_000);
    expect(resolveWorkspaceRunStageTimeoutMs('init', 'node')).toBe(300_000);
    expect(resolveWorkspaceRunStageTimeoutMs('test', 'python')).toBe(90_000);

    process.env.RAPIDKIT_WORKSPACE_RUN_STAGE_TIMEOUT_MS = '4567';
    try {
      expect(resolveWorkspaceRunStageTimeoutMs('init', 'python')).toBe(4567);
    } finally {
      delete process.env.RAPIDKIT_WORKSPACE_RUN_STAGE_TIMEOUT_MS;
    }
  });

  it('runs only affected projects when --affected is enabled', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'services/api-a');
    await createProject(workspacePath, 'services/api-b');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('diff')) {
        return { exitCode: 0, stdout: 'services/api-a/src/users.ts\n', stderr: '' };
      }
      if (args.includes('test')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      affected: true,
      since: 'HEAD~1',
      enforceGates: false,
      json: true,
    });

    expect(report.summary.selectedCount).toBe(1);
    expect(report.summary.passed).toBe(1);
    expect(report.summary.failed).toBe(0);
    expect(
      report.projects.filter((item) => item.selected).map((item) => item.relativePath)
    ).toEqual(['services/api-a']);

    const reportPath = path.join(workspacePath, '.workspai', 'reports', 'workspace-run-last.json');
    expect(await fsExtra.pathExists(reportPath)).toBe(true);
    const aggregate = await fsExtra.readJson(reportPath);
    expect(aggregate.schemaVersion).toBe('workspace-run-v1');
    expect(aggregate.stages.test?.summary?.passed).toBe(1);
    expect(report.enterpriseControls).toEqual({
      jsonReady: true,
      evidencePath: '.workspai/reports/workspace-run-last.json',
    });

    await fsExtra.remove(workspacePath);
  });

  it('writes enterprise evidence metadata for empty workspace runs', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-empty-'));
    await fsExtra.ensureDir(path.join(workspacePath, '.rapidkit'));

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      json: true,
      enforceGates: false,
    });

    expect(report.summary.projectCount).toBe(0);
    expect(report.summary.selectedCount).toBe(0);
    expect(report.enterpriseControls?.evidencePath).toBe(
      '.workspai/reports/workspace-run-last.json'
    );

    await fsExtra.remove(workspacePath);
  });

  it('plans every runtime unit for a linked polyglot project from the canonical model', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-model-'));
    const projectPath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-polyglot-linked-'));
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'linked-sdk',
      runtime: 'node',
    });
    await fsExtra.outputJson(path.join(projectPath, 'node', 'package.json'), {
      scripts: { test: 'node --test', build: 'tsc' },
    });
    await fsExtra.outputFile(path.join(projectPath, 'go', 'go.mod'), 'module example.test/sdk\n');
    await fsExtra.outputJson(
      path.join(workspacePath, '.workspai', 'reports', 'workspace-model.json'),
      {
        projects: [{ name: 'linked-sdk', path: path.relative(workspacePath, projectPath) }],
      }
    );
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockClear();

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      scope: 'project:linked-sdk',
      planOnly: true,
      json: true,
    });

    expect(report.summary.selectedCount).toBe(1);
    expect(report.options).toMatchObject({ planOnly: true, runtime: null });
    expect(report.projects[0]?.projectName).toBe('linked-sdk');
    expect(report.projects[0]?.runtimeExecutions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          unitId: 'go:go:go.mod',
          runtime: 'go',
          command: 'go test ./...',
          status: 'planned',
        }),
        expect.objectContaining({
          unitId: 'node:node:package.json',
          runtime: 'node',
          command: 'npm run test',
          status: 'planned',
        }),
      ])
    );
    expect(execaMock).not.toHaveBeenCalled();

    await fsExtra.remove(workspacePath);
    await fsExtra.remove(projectPath);
  });

  it('resolves a portable adopted identity from the canonical model without scanning workspace/external', async () => {
    const workspacePath = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'rk-workspace-run-portable-')
    );
    const projectPath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-polyglot-portable-'));
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'linked-sdk',
      runtime: 'node',
    });
    await fsExtra.outputJson(path.join(projectPath, 'node', 'package.json'), {
      scripts: { test: 'node --test', build: 'tsc' },
    });
    await fsExtra.outputFile(path.join(projectPath, 'go', 'go.mod'), 'module example.test/sdk\n');
    await fsExtra.outputJson(path.join(workspacePath, '.workspai', 'workspace.contract.json'), {
      kind: 'rapidkit.workspace.contract',
      schemaVersion: 1,
      workspace: { name: 'probe' },
      projects: [
        {
          slug: 'linked-sdk',
          relativePath: 'external/linked-sdk',
          externalPath: projectPath,
        },
      ],
    });
    await fsExtra.outputJson(
      path.join(workspacePath, '.workspai', 'reports', 'workspace-model.json'),
      {
        projects: [{ name: 'linked-sdk', path: 'external/linked-sdk' }],
      }
    );
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockClear();

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      scope: 'project:external/linked-sdk',
      planOnly: true,
      json: true,
    });

    expect(report.summary.selectedCount).toBe(1);
    expect(report.projects[0]?.projectName).toBe('linked-sdk');
    expect(fs.existsSync(path.join(workspacePath, 'external', 'linked-sdk'))).toBe(false);

    await fsExtra.remove(workspacePath);
    await fsExtra.remove(projectPath);
  });

  it('reports the wrapper command that a single-runtime plan will actually execute', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-plan-'));
    const projectPath = await createProjectWithoutContext(workspacePath, 'go-api');
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'go-api',
      runtime: 'go',
      framework: 'gogin',
    });
    await fsExtra.outputFile(path.join(projectPath, 'go.mod'), 'module example.test/go-api\n');

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      scope: 'project:go-api',
      planOnly: true,
      json: true,
    });

    expect(report.projects.find((item) => item.selected)?.runtimeExecutions?.[0]).toMatchObject({
      runtime: 'go',
      command: 'rapidkit test',
      status: 'planned',
    });

    await fsExtra.remove(workspacePath);
  });

  it('lets the Go runtime adapter resolve start from source without requiring a stale app binary', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-go-start-'));
    const projectPath = await createProjectWithoutContext(workspacePath, 'go-api');
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'go-api',
      runtime: 'go',
      framework: 'gogin',
    });
    await fsExtra.outputFile(path.join(projectPath, 'go.mod'), 'module example.test/go-api\n');
    await fsExtra.outputFile(
      path.join(projectPath, 'cmd', 'server', 'main.go'),
      'package main\nfunc main() {}\n'
    );
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    let settleStart:
      ((value: { exitCode: number; stdout: string; stderr: string }) => void) | null = null;
    const startProcess = new Promise<{ exitCode: number; stdout: string; stderr: string }>(
      (resolve) => {
        settleStart = resolve;
      }
    ) as Promise<{ exitCode: number; stdout: string; stderr: string }> & {
      kill: ReturnType<typeof vi.fn>;
    };
    startProcess.kill = vi.fn(() => {
      settleStart?.({ exitCode: 143, stdout: 'listening', stderr: '' });
      return true;
    });
    execaMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'which')
        return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/go', stderr: '' });
      if (args.includes('start')) return startProcess;
      return Promise.resolve({ exitCode: 0, stdout: '{}', stderr: '' });
    });
    process.env.WORKSPAI_WORKSPACE_RUN_STARTUP_GRACE_MS = '10';

    try {
      const report = await runWorkspaceStage({
        workspacePath,
        stage: 'start',
        scope: 'project:go-api',
        enforceGates: false,
        json: true,
      });

      expect(report.summary).toMatchObject({ passed: 1, failed: 0, exitCode: 0 });
      expect(report.projects.find((item) => item.selected)).toMatchObject({
        executionCommand: 'rapidkit start',
        status: 'passed',
      });
      expect(startProcess.kill).toHaveBeenCalledTimes(1);
      expect(execaMock).not.toHaveBeenCalledWith('which', ['./app'], expect.anything());
    } finally {
      delete process.env.WORKSPAI_WORKSPACE_RUN_STARTUP_GRACE_MS;
      await fsExtra.remove(workspacePath);
    }
  });

  it('assigns nested runtime units to the most specific selected project boundary', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-overlap-run-model-'));
    const rootProject = path.join(workspacePath, 'repo');
    const childProject = path.join(rootProject, 'services', 'api');
    await fsExtra.outputJson(path.join(rootProject, '.workspai', 'project.json'), {
      name: 'repo',
      runtime: 'node',
    });
    await fsExtra.outputJson(path.join(rootProject, 'package.json'), {
      scripts: { build: 'node root.js' },
    });
    await fsExtra.outputJson(path.join(childProject, '.workspai', 'project.json'), {
      name: 'api',
      runtime: 'node',
    });
    await fsExtra.outputJson(path.join(childProject, 'package.json'), {
      scripts: { build: 'node api.js' },
    });
    await fsExtra.outputJson(
      path.join(workspacePath, '.workspai', 'reports', 'workspace-model.json'),
      {
        projects: [
          { name: 'repo', path: 'repo' },
          { name: 'api', path: 'repo/services/api' },
        ],
      }
    );

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      planOnly: true,
      json: true,
    });
    const rootResult = report.projects.find((project) => project.projectName === 'repo');
    const childResult = report.projects.find((project) => project.projectName === 'api');

    expect(rootResult?.runtimeExecutions?.map((execution) => execution.manifest)).toEqual([
      'package.json',
    ]);
    expect(childResult?.runtimeExecutions?.map((execution) => execution.manifest)).toEqual([
      'package.json',
    ]);

    await fsExtra.remove(workspacePath);
  });

  it('executes every manifest-backed runtime unit in a polyglot project', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-polyglot-run-'));
    const projectPath = path.join(workspacePath, 'sdk');
    await fsExtra.outputJson(path.join(projectPath, '.rapidkit', 'context.json'), {
      name: 'sdk',
      runtime: 'node',
    });
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      scripts: { build: 'node -e "process.exit(0)"' },
    });
    await fsExtra.outputFile(path.join(projectPath, 'go', 'go.mod'), 'module example.test/sdk\n');
    const execaMock = noGateMock();

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      enforceGates: false,
      json: true,
    });

    expect(report.summary).toMatchObject({ passed: 1, failed: 0, exitCode: 0 });
    expect(report.projects[0]?.runtimeExecutions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runtime: 'go', command: 'go build ./...', status: 'passed' }),
        expect.objectContaining({ runtime: 'node', command: 'npm run build', status: 'passed' }),
      ])
    );
    expect(execaMock.mock.calls).toEqual(
      expect.arrayContaining([
        expect.arrayContaining(['go', ['build', './...']]),
        expect.arrayContaining(['npm', ['run', 'build']]),
      ])
    );

    await fsExtra.remove(workspacePath);
  });

  it('keeps a single nested runtime unit at its owning directory', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-nested-agent-run-'));
    const projectPath = path.join(workspacePath, 'agent-app');
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'agent-app',
      runtime: 'python',
      framework: 'microsoft-agent-framework',
    });
    await fsExtra.outputFile(
      path.join(projectPath, 'agents', 'primary', 'pyproject.toml'),
      '[project]\nname = "primary"\nversion = "0.1.0"\n'
    );
    await fsExtra.outputFile(
      path.join(projectPath, 'agents', 'primary', 'main.py'),
      'print("ok")\n'
    );

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      planOnly: true,
      enforceGates: false,
      json: true,
    });

    expect(report.projects[0]?.runtimeExecutions).toEqual([
      expect.objectContaining({
        root: 'agents/primary',
        command: `${process.platform === 'win32' ? '../../.venv/Scripts/python.exe' : '../../.venv/bin/python'} -m compileall .`,
      }),
    ]);
    await fsExtra.remove(workspacePath);
  });

  it('fails a Python unittest run when every required test was skipped', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-python-skip-fail-'));
    const projectPath = path.join(workspacePath, 'agent-app');
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'agent-app',
      runtime: 'python',
      framework: 'openai-agents',
    });
    await fsExtra.outputFile(
      path.join(projectPath, 'agents', 'primary', 'pyproject.toml'),
      '# Generated and managed by Workspai\n\n[project]\nname = "primary"\nversion = "0.1.0"\n'
    );
    await fsExtra.outputFile(
      path.join(projectPath, 'agents', 'primary', 'tests', 'test_context.py'),
      'import unittest\n'
    );
    const projectPython =
      process.platform === 'win32'
        ? path.join(projectPath, '.venv', 'Scripts', 'python.exe')
        : path.join(projectPath, '.venv', 'bin', 'python');
    await fsExtra.outputFile(projectPython, '#!/usr/bin/env python3\n', { mode: 0o755 });

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async () => {
      return {
        exitCode: 0,
        stdout: 'Ran 1 test in 0.001s\n\nOK (skipped=1)\n',
        stderr: '',
      };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      enforceGates: false,
      json: true,
    });

    expect(report.summary.failed).toBe(1);
    expect(report.summary.exitCode).toBe(1);
    expect(report.projects[0]?.status).toBe('failed');
    expect(report.projects[0]?.runtimeExecutions?.[0]?.testCounts).toEqual({
      ran: 1,
      skipped: 1,
      failed: 0,
    });

    await fsExtra.remove(workspacePath);
  });

  it('preflights uv before creating a managed Python environment', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-python-uv-preflight-'));
    const projectPath = path.join(workspacePath, 'agent-app');
    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'agent-app',
      runtime: 'python',
      framework: 'openai-agents',
    });
    await fsExtra.outputFile(
      path.join(projectPath, 'agents', 'primary', 'pyproject.toml'),
      '# Generated and managed by Workspai\n\n[project]\nname = "primary"\nversion = "0.1.0"\n\n[tool.workspai]\nlifecycle-lock-tool = "uv"\n'
    );

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (command: string, args: string[]) => ({
      exitCode:
        command === (process.platform === 'win32' ? 'where' : 'which') && args[0] === 'uv' ? 1 : 0,
      stdout: '',
      stderr: '',
    }));

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      enforceGates: false,
      json: true,
    });

    expect(report.summary.exitCode).toBe(1);
    expect(report.projects[0]?.reason).toContain('Missing admitted lock tool `uv`');
    expect(await fsExtra.pathExists(path.join(projectPath, '.venv'))).toBe(false);
    expect(
      execaMock.mock.calls.some(
        ([command, args]) => command === 'python3' && Array.isArray(args) && args.includes('venv')
      )
    ).toBe(false);
    await fsExtra.remove(workspacePath);
  });

  it('propagates a runtime-unit timeout category to the project result', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-polyglot-timeout-'));
    const projectPath = path.join(workspacePath, 'sdk');
    await fsExtra.outputJson(path.join(projectPath, 'package.json'), {
      scripts: { build: 'node -e "process.exit(0)"' },
    });
    await fsExtra.outputFile(path.join(projectPath, 'go', 'go.mod'), 'module example.test/sdk\n');
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (cmd: string, args: string[]) => {
      if ((cmd === 'go' && args.includes('build')) || cmd.includes('go build')) {
        return { exitCode: null, timedOut: true, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      enforceGates: false,
      json: true,
    });
    const failedUnit = report.projects[0]?.runtimeExecutions?.find(
      (execution) => execution.status === 'failed'
    );

    expect(failedUnit?.errorCategory).toBe('timeout');
    expect(failedUnit?.failureDiagnostic).toMatchObject({ timedOut: true, category: 'timeout' });
    expect(report.projects[0]?.errorCategory).toBe('timeout');
    expect(report.projects[0]?.failureDiagnostic).toMatchObject({
      timedOut: true,
      category: 'timeout',
    });

    await fsExtra.remove(workspacePath);
  });

  it('reports an empty Go test module as skipped instead of a product failure', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-go-tools-test-'));
    const projectPath = path.join(workspacePath, 'tools');
    await fsExtra.outputFile(path.join(projectPath, 'go.mod'), 'module example.test/tools\n');
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'go' && args[0] === 'test') {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'go: warning: "./..." matched no packages\nno packages to test',
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      runtime: 'go',
      enforceGates: false,
      json: true,
    });

    expect(report.projects[0]?.runtimeExecutions?.[0]).toMatchObject({
      runtime: 'go',
      status: 'skipped',
      exitCode: 0,
    });
    expect(report.projects[0]).toMatchObject({ status: 'skipped', exitCode: 0 });
    expect(report.summary).toMatchObject({ passed: 0, failed: 0, skipped: 1, exitCode: 0 });

    await fsExtra.remove(workspacePath);
  });

  it('separates a tool-reported network timeout from the Workspai process timeout', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-wrapper-timeout-'));
    const projectPath = path.join(workspacePath, 'service');
    await fsExtra.outputFile(path.join(projectPath, 'build.gradle'), 'plugins { id "java" }\n');
    await fsExtra.outputFile(path.join(projectPath, 'gradlew'), '#!/bin/sh\n');
    await fsExtra.chmod(path.join(projectPath, 'gradlew'), 0o755);
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === './gradlew' && args[0] === 'test') {
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            'Downloading distribution failed: java.net.SocketTimeoutException: Read timed out',
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      runtime: 'java',
      enforceGates: false,
      json: true,
    });

    expect(report.projects[0]?.failureDiagnostic).toMatchObject({
      category: 'timeout',
      timedOut: false,
    });

    await fsExtra.remove(workspacePath);
  });

  it('reuses a previously passed project result without executing the stage again', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-reuse-'));
    await createProject(workspacePath, 'apps/api');
    const execaMock = noGateMock({ build: { exitCode: 0, stdout: 'built' } });

    const initial = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      enforceGates: false,
      json: true,
    });
    expect(initial.summary.passed).toBe(1);

    execaMock.mockClear();
    const reused = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      reusePassed: true,
      enforceGates: false,
      json: true,
    });

    expect(reused.projects[0]).toMatchObject({
      status: 'passed',
      exitCode: 0,
      reason: 'reused passed result from workspace-run-last.json',
    });
    expect(execaMock).not.toHaveBeenCalled();

    await fsExtra.remove(workspacePath);
  });

  it('stops sequential execution after the first project failure', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-stop-'));
    await createProject(workspacePath, 'apps/a');
    await createProject(workspacePath, 'apps/b');
    const execaMock = noGateMock({ build: { exitCode: 1, stdout: 'build failed' } });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      enforceGates: false,
      json: true,
    });

    expect(
      report.projects.map(({ relativePath, status, reason }) => ({
        relativePath,
        status,
        reason,
      }))
    ).toEqual([
      expect.objectContaining({ relativePath: 'apps/a', status: 'failed' }),
      { relativePath: 'apps/b', status: 'skipped', reason: 'stopped after failure' },
    ]);
    // One preflight probe and one stage execution; the second project never
    // reaches either path.
    expect(execaMock).toHaveBeenCalledTimes(2);

    await fsExtra.remove(workspacePath);
  });

  it('does not fail strict empty workspace runs when gates are skipped', async () => {
    const workspacePath = await fsExtra.mkdtemp(
      path.join(os.tmpdir(), 'rk-workspace-run-strict-empty-')
    );
    await fsExtra.ensureDir(path.join(workspacePath, '.rapidkit'));

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      json: true,
      strict: true,
      enforceGates: false,
      affected: true,
      since: 'HEAD~1',
    });

    expect(report.summary.projectCount).toBe(0);
    expect(report.summary.selectedCount).toBe(0);
    expect(report.summary.exitCode).toBe(0);

    await fsExtra.remove(workspacePath);
  });

  it('fails selected projects when the requested workspace stage is unsupported', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = path.join(workspacePath, 'web');
    await fsExtra.ensureDir(path.join(projectPath, '.workspai'));
    await fsExtra.writeJSON(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'web',
      runtime: 'node',
      framework: 'nextjs',
    });
    await fsExtra.writeJSON(path.join(projectPath, 'package.json'), {
      scripts: {
        build: 'next build',
      },
      dependencies: {
        next: '^16.0.0',
      },
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      scope: 'project:web',
      enforceGates: false,
      json: true,
    });

    const projectReport = report.projects.find((item) => item.relativePath === 'web');
    expect(projectReport?.selected).toBe(true);
    expect(projectReport?.status).toBe('failed');
    expect(projectReport?.exitCode).toBe(127);
    expect(projectReport?.reason).toContain('No test script was found');
    expect(report.summary.failed).toBe(1);
    expect(report.summary.exitCode).toBe(1);

    await fsExtra.remove(workspacePath);
  });

  it('blocks project execution when readiness gate fails', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'services/api-a');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('doctor')) {
        return { exitCode: 0, stdout: JSON.stringify({ healthScore: { errors: 0 } }), stderr: '' };
      }
      if (args.includes('readiness')) {
        return { exitCode: 0, stdout: JSON.stringify({ overallStatus: 'fail' }), stderr: '' };
      }
      if (args.includes('build')) {
        throw new Error('build should not execute when gate fails');
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      json: true,
      strict: true,
    });

    expect(report.gates.blocked).toBe(true);
    expect(report.summary.passed).toBe(0);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.blocked).toBe(1);
    expect(report.projects[0]?.status).toBe('blocked');
    expect(report.summary.exitCode).toBe(1);

    await fsExtra.remove(workspacePath);
  });

  it('returns a non-zero process exit when a blocking gate skips selected projects without --strict', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'services/api-a');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('doctor')) {
        return { exitCode: 0, stdout: JSON.stringify({ healthScore: { errors: 0 } }), stderr: '' };
      }
      if (args.includes('readiness')) {
        return { exitCode: 0, stdout: JSON.stringify({ overallStatus: 'fail' }), stderr: '' };
      }
      if (args.includes('build')) {
        throw new Error('build should not execute when gate fails');
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      json: true,
      strict: false,
    });

    expect(report.gates.blocked).toBe(true);
    expect(report.summary.passed).toBe(0);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.blocked).toBe(1);
    expect(report.projects[0]?.status).toBe('blocked');
    expect(report.summary.exitCode).toBe(1);

    await fsExtra.remove(workspacePath);
  });

  it('does not block init stage on readiness gate failure', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'services/api-a');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('init')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      if (args.includes('doctor')) {
        return { exitCode: 0, stdout: JSON.stringify({ healthScore: { errors: 0 } }), stderr: '' };
      }
      if (args.includes('readiness')) {
        return { exitCode: 0, stdout: JSON.stringify({ overallStatus: 'fail' }), stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      json: true,
    });

    expect(report.gates.enforced).toBe(false);
    expect(report.gates.blocked).toBe(false);
    expect(report.summary.passed).toBe(1);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.exitCode).toBe(0);

    await fsExtra.remove(workspacePath);
  });

  it('respects workspace policy override to disable gates', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'services/api-a');
    await fsExtra.ensureDir(path.join(workspacePath, '.rapidkit'));
    await fs.promises.writeFile(
      path.join(workspacePath, '.rapidkit', 'policies.yml'),
      'mode: warn\nrules.enforce_workspace_run_gates: false\n',
      'utf-8'
    );

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('start')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      if (args.includes('doctor') || args.includes('readiness')) {
        throw new Error('gates should be skipped by policy override');
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'start',
      json: true,
    });

    expect(report.gates.enforced).toBe(false);
    expect(report.summary.passed).toBe(1);
    expect(report.summary.exitCode).toBe(0);

    await fsExtra.remove(workspacePath);
  });

  it('treats a long-lived start command as a bounded startup smoke and terminates it', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'services/api-a');
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    let settleStart:
      ((value: { exitCode: number; stdout: string; stderr: string }) => void) | null = null;
    const startProcess = new Promise<{ exitCode: number; stdout: string; stderr: string }>(
      (resolve) => {
        settleStart = resolve;
      }
    ) as Promise<{ exitCode: number; stdout: string; stderr: string }> & {
      kill: ReturnType<typeof vi.fn>;
    };
    startProcess.kill = vi.fn(() => {
      settleStart?.({ exitCode: 143, stdout: 'listening', stderr: '' });
      return true;
    });
    execaMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('start')) {
        return startProcess;
      }
      return Promise.resolve({ exitCode: 0, stdout: '{}', stderr: '' });
    });
    process.env.WORKSPAI_WORKSPACE_RUN_STARTUP_GRACE_MS = '10';

    try {
      const report = await runWorkspaceStage({
        workspacePath,
        stage: 'start',
        enforceGates: false,
        json: true,
      });

      expect(report.summary).toMatchObject({ passed: 1, failed: 0, exitCode: 0 });
      expect(report.projects[0]?.healthStatus).toEqual(
        expect.objectContaining({
          healthy: true,
          reason: expect.stringContaining('bounded startup smoke'),
        })
      );
      expect(startProcess.kill).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.WORKSPAI_WORKSPACE_RUN_STARTUP_GRACE_MS;
      await fsExtra.remove(workspacePath);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'stops a startup descendant even when its launcher exits first and it ignores SIGTERM',
    async () => {
      const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
      const projectPath = await createProject(workspacePath, 'services/api-a');
      const heartbeat = path.join(projectPath, 'heartbeat');
      const pidFile = path.join(projectPath, 'writer.pid');
      const childScript = `
        const { appendFileSync } = require('node:fs');
        process.on('SIGTERM', () => {});
        setInterval(() => appendFileSync('heartbeat', '.'), 20);
      `;
      const launcherScript = `
        const { spawn } = require('node:child_process');
        const { writeFileSync } = require('node:fs');
        const writer = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });
        writeFileSync('writer.pid', String(writer.pid));
      `;
      const { execa: actualExeca } = await vi.importActual<typeof import('execa')>('execa');
      const mock = noGateMock();
      mock.mockImplementation(
        (_cmd: string, args: string[], options: Parameters<typeof actualExeca>[2]) =>
          args.includes('start')
            ? actualExeca(process.execPath, ['-e', launcherScript], options)
            : Promise.resolve({ exitCode: 0, stdout: '{}', stderr: '' })
      );
      vi.stubEnv('WORKSPAI_WORKSPACE_RUN_STARTUP_GRACE_MS', '1000');

      try {
        const report = await runWorkspaceStage({
          workspacePath,
          stage: 'start',
          enforceGates: false,
          json: true,
        });
        expect(report.summary).toMatchObject({ selectedCount: 1, passed: 1 });
        const stoppedHeartbeat = await fs.promises.readFile(heartbeat, 'utf8');
        await sleep(150);
        expect(await fs.promises.readFile(heartbeat, 'utf8')).toBe(stoppedHeartbeat);
      } finally {
        vi.unstubAllEnvs();
        const writerPid = Number(await fs.promises.readFile(pidFile, 'utf8').catch(() => ''));
        if (writerPid > 0) {
          try {
            process.kill(writerPid, 'SIGKILL');
          } catch {
            // The process group may already have been terminated by workspace run.
          }
        }
        await fsExtra.remove(workspacePath);
      }
    }
  );

  it.each(['independent', 'legacy-file-only', 'stale'] as const)(
    'uses canonical graph authority for blast radius (%s)',
    async (mode) => {
      const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
      await createProject(workspacePath, 'apps/api-a');
      await createProject(workspacePath, 'apps/api-b');
      await fsExtra.ensureDir(path.join(workspacePath, '.rapidkit'));
      await fsExtra.writeJSON(
        path.join(workspacePath, '.rapidkit', 'workspace-dependency-graph.json'),
        {
          projects: [
            { path: 'apps/api-a', dependsOn: [] },
            { path: 'apps/api-b', dependsOn: ['apps/api-a'] },
          ],
        }
      );

      if (mode === 'stale') {
        await fsExtra.outputJson(path.join(workspacePath, '.rapidkit/workspace.contract.json'), {
          projects: [
            { slug: 'a', relativePath: 'apps/api-a', contracts: { dependsOn: [] } },
            { slug: 'b', relativePath: 'apps/api-b', contracts: { dependsOn: ['a'] } },
          ],
        });
      }

      const snapshot =
        mode === 'independent'
          ? {
              status: 'hit',
              model: {
                projects: [
                  { name: 'api-a', path: 'apps/api-a' },
                  { name: 'api-b', path: 'apps/api-b' },
                ],
              },
              graph: {
                projectTopology: { edges: [] },
                entities: [
                  { id: 'a', projectId: 'api-a' },
                  { id: 'b', projectId: 'api-b' },
                ],
                relations: [{ from: 'b', to: 'a', kind: 'imports' }],
              },
            }
          : { status: 'miss', reason: mode === 'stale' ? 'live-input-mismatch' : 'missing-graph' };
      vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot').mockResolvedValue(
        snapshot as Awaited<ReturnType<typeof graphSnapshot.readWorkspaceKnowledgeGraphSnapshot>>
      );
      const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
      execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
        if (args.includes('diff')) {
          return { exitCode: 0, stdout: 'apps/api-a/src/users.ts\n', stderr: '' };
        }
        if (args.includes('test')) {
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        return { exitCode: 0, stdout: '{}', stderr: '' };
      });

      const report = await runWorkspaceStage({
        workspacePath,
        stage: 'test',
        affected: true,
        blastRadius: true,
        enforceGates: false,
        json: true,
      });

      expect(
        report.projects.filter((item) => item.selected).map((item) => item.relativePath)
      ).toEqual(mode === 'independent' ? ['apps/api-a', 'apps/api-b'] : ['apps/api-a']);
      expect(report.summary.selectedCount).toBe(mode === 'independent' ? 2 : 1);
      expect(report.summary.passed).toBe(mode === 'independent' ? 2 : 1);

      await fsExtra.remove(workspacePath);
    }
  );

  it('expands affected set with workspace contract dependencies and events', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/orders');
    await createProject(workspacePath, 'apps/billing');
    await createProject(workspacePath, 'apps/notifications');
    await fsExtra.ensureDir(path.join(workspacePath, '.rapidkit'));
    await fsExtra.writeJSON(path.join(workspacePath, '.rapidkit', 'workspace.contract.json'), {
      schemaVersion: 1,
      kind: 'rapidkit.workspace.contract',
      workspace: { name: 'contract-ws' },
      projects: [
        {
          slug: 'orders',
          relativePath: 'apps/orders',
          modules: [],
          ports: [],
          contracts: {
            owns: ['Order'],
            apis: [],
            publishes: ['OrderCreated'],
            consumes: [],
            dependsOn: [],
            env: [],
          },
        },
        {
          slug: 'billing',
          relativePath: 'apps/billing',
          modules: [],
          ports: [],
          contracts: {
            owns: ['Invoice'],
            apis: [],
            publishes: [],
            consumes: [],
            dependsOn: ['orders'],
            env: [],
          },
        },
        {
          slug: 'notifications',
          relativePath: 'apps/notifications',
          modules: [],
          ports: [],
          contracts: {
            owns: [],
            apis: [],
            publishes: [],
            consumes: ['OrderCreated'],
            dependsOn: [],
            env: [],
          },
        },
      ],
    });

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('diff')) {
        return { exitCode: 0, stdout: 'apps/orders/src/orders.ts\n', stderr: '' };
      }
      if (args.includes('test')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      affected: true,
      blastRadius: true,
      enforceGates: false,
      json: true,
    });

    expect(report.selection.graphStatus).toBe('loaded');
    expect(
      report.projects
        .filter((item) => item.selected)
        .map((item) => item.relativePath)
        .sort()
    ).toEqual(['apps/billing', 'apps/notifications', 'apps/orders']);
    expect(report.summary.selectedCount).toBe(3);

    await fsExtra.remove(workspacePath);
  });

  // ─── selection provenance tests ────────────────────────────────────────────

  it('selection provenance: mode=all when affected is not set', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');
    noGateMock({ build: { exitCode: 0, stdout: 'ok' } });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      enforceGates: false,
      json: true,
    });

    expect(report.selection.mode).toBe('all');
    expect(report.selection.since).toBeNull();
    expect(report.selection.graphStatus).toBe('not-applicable');
    expect(report.selection.expansionDepth).toBe(0);

    await fsExtra.remove(workspacePath);
  });

  it('runs only the explicit project scope when --scope project:<name> is set', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');
    await createProject(workspacePath, 'apps/api-b');
    noGateMock({ test: { exitCode: 0, stdout: 'ok' } });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      scope: 'project:api-a',
      enforceGates: false,
      json: true,
    });

    expect(report.options.scope).toBe('api-a');
    expect(report.selection.scope).toBe('api-a');
    expect(report.summary.selectedCount).toBe(1);
    expect(report.projects.find((item) => item.relativePath === 'apps/api-a')).toMatchObject({
      selected: true,
      status: 'passed',
    });
    expect(report.projects.find((item) => item.relativePath === 'apps/api-b')).toMatchObject({
      selected: false,
      status: 'skipped',
      reason: 'outside scope',
    });

    await fsExtra.remove(workspacePath);
  });

  it('rejects a workspace run project scope that matches no project', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');

    await expect(
      runWorkspaceStage({
        workspacePath,
        stage: 'test',
        scope: 'project:missing-api',
        enforceGates: false,
        json: true,
      })
    ).rejects.toThrow('Workspace run scope did not match any project: project:missing-api');

    await fsExtra.remove(workspacePath);
  });

  it('selection provenance: mode=affected when --affected without blast-radius', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('diff')) {
        return { exitCode: 0, stdout: 'apps/api-a/readme.md\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      affected: true,
      since: 'origin/main',
      enforceGates: false,
      json: true,
    });

    expect(report.selection.mode).toBe('affected');
    expect(report.selection.since).toBe('origin/main');
    expect(report.selection.graphStatus).toBe('not-applicable');

    await fsExtra.remove(workspacePath);
  });

  it('selection provenance: mode=affected+blast-radius and graphStatus=loaded', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');
    await createProject(workspacePath, 'apps/api-b');
    await fsExtra.ensureDir(path.join(workspacePath, '.rapidkit'));
    await fsExtra.writeJSON(
      path.join(workspacePath, '.rapidkit', 'workspace-dependency-graph.json'),
      {
        projects: [
          { path: 'apps/api-a', dependsOn: [] },
          { path: 'apps/api-b', dependsOn: ['apps/api-a'] },
        ],
      }
    );

    vi.spyOn(graphSnapshot, 'readWorkspaceKnowledgeGraphSnapshot').mockResolvedValue({
      status: 'hit',
      model: {
        projects: [
          { name: 'a', path: 'apps/api-a' },
          { name: 'b', path: 'apps/api-b' },
        ],
      },
      graph: {
        projectTopology: { edges: [{ from: 'b', to: 'a' }] },
        entities: [],
        relations: [],
      },
    } as unknown as Awaited<ReturnType<typeof graphSnapshot.readWorkspaceKnowledgeGraphSnapshot>>);

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('diff')) {
        return { exitCode: 0, stdout: 'apps/api-a/src/x.ts\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      affected: true,
      blastRadius: true,
      enforceGates: false,
      json: true,
    });

    expect(report.selection.mode).toBe('affected+blast-radius');
    expect(report.selection.graphStatus).toBe('loaded');
    expect(report.selection.expansionDepth).toBeGreaterThan(0);

    await fsExtra.remove(workspacePath);
  });

  // ─── blast-radius graph fallback observability tests ──────────────────────

  it('blast-radius graph missing: falls back to direct affected set with graphStatus=missing', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');
    await createProject(workspacePath, 'apps/api-b');
    // No dependency graph file written

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('diff')) {
        return { exitCode: 0, stdout: 'apps/api-a/src/x.ts\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      affected: true,
      blastRadius: true,
      enforceGates: false,
      json: true,
    });

    expect(report.selection.graphStatus).toBe('missing');
    // Only api-a affected; api-b should NOT be expanded (no graph)
    expect(report.projects.filter((p) => p.selected).map((p) => p.relativePath)).toEqual([
      'apps/api-a',
    ]);

    await fsExtra.remove(workspacePath);
  });

  it('ignores an invalid obsolete dependency graph file when canonical graph is missing', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');
    await fsExtra.ensureDir(path.join(workspacePath, '.rapidkit'));
    await fs.promises.writeFile(
      path.join(workspacePath, '.rapidkit', 'workspace-dependency-graph.json'),
      'NOT VALID JSON }{',
      'utf-8'
    );

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('diff')) {
        return { exitCode: 0, stdout: 'apps/api-a/src/x.ts\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      affected: true,
      blastRadius: true,
      enforceGates: false,
      json: true,
    });

    expect(report.selection.graphStatus).toBe('missing');

    await fsExtra.remove(workspacePath);
  });

  // ─── gate strict/warn matrix tests ────────────────────────────────────────

  it('strict mode: readiness gate=warn causes non-zero exit', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('doctor')) {
        return { exitCode: 0, stdout: JSON.stringify({ healthScore: { errors: 0 } }), stderr: '' };
      }
      if (args.includes('readiness')) {
        return { exitCode: 0, stdout: JSON.stringify({ overallStatus: 'warn' }), stderr: '' };
      }
      if (args.includes('build')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      strict: true,
      json: true,
    });

    // gates not blocked (warn != fail), stage runs, but strict => non-zero exit
    expect(report.gates.blocked).toBe(false);
    expect(report.summary.passed).toBe(1);
    expect(report.summary.exitCode).toBe(1);

    await fsExtra.remove(workspacePath);
  });

  it('warn mode: readiness gate=warn causes zero exit when no stage fails', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('doctor')) {
        return { exitCode: 0, stdout: JSON.stringify({ healthScore: { errors: 0 } }), stderr: '' };
      }
      if (args.includes('readiness')) {
        return { exitCode: 0, stdout: JSON.stringify({ overallStatus: 'warn' }), stderr: '' };
      }
      if (args.includes('build')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      strict: false,
      json: true,
    });

    expect(report.gates.blocked).toBe(false);
    expect(report.summary.passed).toBe(1);
    expect(report.summary.exitCode).toBe(0);

    await fsExtra.remove(workspacePath);
  });

  // ─── report mandatory field presence tests ────────────────────────────────

  it('report contains all mandatory contract fields', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');
    noGateMock({ build: { exitCode: 0, stdout: 'ok' } });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      enforceGates: false,
      json: true,
    });

    // top-level mandatory fields
    expect(report.schemaVersion).toBe('1.0');
    expect(typeof report.generatedAt).toBe('string');
    expect(typeof report.workspacePath).toBe('string');
    expect(typeof report.stage).toBe('string');
    expect(typeof report.durationMs).toBe('number');

    // options block
    expect(typeof report.options.affected).toBe('boolean');
    expect(typeof report.options.blastRadius).toBe('boolean');
    expect(typeof report.options.parallel).toBe('boolean');
    expect(typeof report.options.strict).toBe('boolean');
    expect(typeof report.options.enforceGates).toBe('boolean');

    // selection provenance block
    expect(['all', 'affected', 'affected+blast-radius']).toContain(report.selection.mode);
    expect(typeof report.selection.graphStatus).toBe('string');
    expect(typeof report.selection.expansionDepth).toBe('number');

    // gates block
    expect(typeof report.gates.enforced).toBe('boolean');
    expect(typeof report.gates.blocked).toBe('boolean');
    expect(Array.isArray(report.gates.results)).toBe(true);

    // summary block
    expect(typeof report.summary.projectCount).toBe('number');
    expect(typeof report.summary.selectedCount).toBe('number');
    expect(typeof report.summary.passed).toBe('number');
    expect(typeof report.summary.failed).toBe('number');
    expect(typeof report.summary.skipped).toBe('number');
    expect(typeof report.summary.blocked).toBe('number');
    expect(typeof report.summary.exitCode).toBe('number');

    // projects array
    expect(Array.isArray(report.projects)).toBe(true);
    for (const project of report.projects) {
      expect(typeof project.path).toBe('string');
      expect(typeof project.relativePath).toBe('string');
      expect(typeof project.selected).toBe('boolean');
      expect(typeof project.status).toBe('string');
      expect(typeof project.durationMs).toBe('number');
    }

    await fsExtra.remove(workspacePath);
  });

  it('detects rails from manifests but skips init when fleet capabilities do not support observed runtimes', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = await createProjectWithoutContext(workspacePath, 'apps/rails-api');
    await fsExtra.writeFile(path.join(projectPath, 'Gemfile'), 'gem "rails", "~> 7.1.0"\n');
    await fsExtra.ensureDir(path.join(projectPath, 'config'));
    await fsExtra.writeFile(
      path.join(projectPath, 'config', 'application.rb'),
      'require "rails/all"\n'
    );

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'bundle install && rails db:prepare') {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      enforceGates: false,
      json: true,
    });

    const projectReport = report.projects.find((item) => item.relativePath === 'apps/rails-api');
    expect(projectReport?.framework).toBe('rails');
    expect(projectReport?.runtimeDetected).toBe('ruby');
    expect(projectReport?.status).toBe('skipped');
    expect(projectReport?.reason).toMatch(/init/i);
    expect(projectReport?.executionCommand).toBeUndefined();

    await fsExtra.remove(workspacePath);
  });

  it('reports canonical framework labels from manifest detection when context metadata is missing', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = await createProjectWithoutContext(workspacePath, 'apps/gin-api');
    await fsExtra.writeFile(
      path.join(projectPath, 'go.mod'),
      'module example\n\nrequire github.com/gin-gonic/gin v1.9.1\n'
    );

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('test')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      enforceGates: false,
      json: true,
    });

    const projectReport = report.projects.find((item) => item.relativePath === 'apps/gin-api');
    expect(projectReport?.framework).toBe('gogin');
    expect(projectReport?.runtimeDetected).toBe('go');
    expect(projectReport?.executionCommand).toBe('rapidkit test');
    expect(projectReport?.status).toBe('passed');

    await fsExtra.remove(workspacePath);
  });

  it('prints actionable failure details when a workspace project runtime is missing', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = await createProjectWithoutContext(workspacePath, 'dotnet-api');
    await fsExtra.ensureDir(path.join(projectPath, '.rapidkit'));
    await fsExtra.writeJSON(path.join(projectPath, '.rapidkit', 'context.json'), {
      name: 'dotnet-api',
      runtime: 'dotnet',
      framework: 'dotnet',
    });
    await fsExtra.writeFile(path.join(projectPath, 'dotnet-api.csproj'), '<Project />\n');

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (cmd: string, args: string[]) => {
      if ((cmd === 'which' || cmd === 'where') && args[0] === 'dotnet') {
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      enforceGates: false,
      json: false,
    });

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain("Reason: Command 'dotnet' not found or not executable");
    expect(output).toContain('Command: rapidkit init');
    expect(output).toContain('Hint: Install .NET 8+ SDK');

    const projectReport = report.projects[0];
    expect(projectReport?.relativePath).toBe('dotnet-api');
    expect(projectReport?.status).toBe('failed');
    expect(projectReport?.errorCategory).toBe('setup');

    await fsExtra.remove(workspacePath);
  });

  it('preserves the actionable root cause of a noisy build failure', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'web');
    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('build')) {
        return {
          exitCode: 1,
          stdout: [
            'Creating an optimized production build ...',
            'Turbopack build encountered 2 warnings:',
            'Warning: Error while requesting resource',
            'Build error occurred',
            'Error: Turbopack build failed with 2 errors:',
            'Failed to fetch Geist from Google Fonts.',
            '12 verbose cwd /workspace/web',
            '13 verbose os Linux',
            '14 verbose node v24.0.0',
            '15 verbose npm v11.0.0',
            '16 verbose exit 1',
            '17 verbose code 1',
          ].join('\n'),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'build',
      enforceGates: false,
      json: true,
    });

    expect(report.projects[0]?.errorCategory).toBe('dependency');
    expect(report.projects[0]?.reason).toContain('Failed to fetch Geist');
    expect(report.projects[0]?.failureDiagnostic?.outputExcerpt).toContain(
      'Failed to fetch Geist from Google Fonts.'
    );
    await fsExtra.remove(workspacePath);
  });

  it('runs python wrapper test when pytest exists only in the project venv', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = path.join(workspacePath, 'atlas-api');
    await fsExtra.ensureDir(path.join(projectPath, '.rapidkit'));
    await fsExtra.writeFile(
      path.join(projectPath, '.rapidkit', 'cli.py'),
      '#!/usr/bin/env python3\n'
    );
    await fsExtra.writeJSON(path.join(projectPath, '.rapidkit', 'context.json'), {
      name: 'atlas-api',
      runtime: 'python',
      framework: 'fastapi',
    });
    await fsExtra.writeFile(
      path.join(projectPath, 'pyproject.toml'),
      '[project]\nname = "atlas-api"\n'
    );

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (cmd: string, args: string[]) => {
      if ((cmd === 'which' || cmd === 'where') && args[0] === 'pytest') {
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      if (args.includes('test')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      enforceGates: false,
      json: true,
    });

    const projectReport = report.projects.find((item) => item.relativePath === 'atlas-api');
    expect(projectReport?.runtimeDetected).toBe('python');
    expect(projectReport?.executionCommand).toBe('rapidkit test');
    expect(projectReport?.status).toBe('passed');

    await fsExtra.remove(workspacePath);
  });

  it('continues init across a mixed workspace when an extended runtime setup is missing', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const dotnetPath = await createProjectWithoutContext(workspacePath, 'dotnet-api');
    const nodePath = await createProject(workspacePath, 'node-api');

    await fsExtra.ensureDir(path.join(dotnetPath, '.rapidkit'));
    await fsExtra.writeJSON(path.join(dotnetPath, '.rapidkit', 'context.json'), {
      name: 'dotnet-api',
      runtime: 'dotnet',
      framework: 'dotnet',
    });
    await fsExtra.writeFile(path.join(dotnetPath, 'dotnet-api.csproj'), '<Project />\n');
    await fsExtra.writeJSON(path.join(nodePath, 'package.json'), {
      scripts: {
        install: 'node -e "process.exit(0)"',
      },
    });

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (cmd: string, args: string[]) => {
      if ((cmd === 'which' || cmd === 'where') && args[0] === 'dotnet') {
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      if (cmd === 'npm' && args.includes('install')) {
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      enforceGates: false,
      json: true,
    });

    const dotnetReport = report.projects.find((item) => item.relativePath === 'dotnet-api');
    const nodeReport = report.projects.find((item) => item.relativePath === 'node-api');

    expect(dotnetReport?.status).toBe('failed');
    expect(nodeReport?.status).toBe('passed');
    expect(dotnetReport?.runtimeExecutions?.[0]).toMatchObject({
      command: 'rapidkit init',
      status: 'failed',
      exitCode: 127,
    });
    expect(nodeReport?.runtimeExecutions?.[0]).toMatchObject({
      command: 'rapidkit init',
      status: 'passed',
      exitCode: 0,
    });
    expect(report.summary.failed).toBe(1);
    expect(report.summary.passed).toBe(1);
    expect(report.summary.skipped).toBe(0);
    expect(report.summary.exitCode).toBe(1);

    await fsExtra.remove(workspacePath);
  });

  it('does not require a framework init stage to have passed before running init itself', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = await createProjectWithoutContext(workspacePath, 'fiber-api');
    await fsExtra.ensureDir(path.join(projectPath, '.workspai'));
    await fsExtra.writeJSON(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'fiber-api',
      runtime: 'go',
      framework: 'gofiber',
    });
    // This test owns the stage-dependency boundary, not the full interactive
    // init bootstrap. Use a deterministic project command so a cold dynamic
    // import of the complete CLI cannot turn suite contention into a timeout.
    await fsExtra.writeJSON(path.join(projectPath, '.workspai', 'context.json'), {
      name: 'fiber-api',
      runtime: 'go',
      framework: 'gofiber',
      commands: {
        init: 'go mod download',
      },
    });
    await fsExtra.writeFile(
      path.join(projectPath, 'go.mod'),
      'module example.test/fiber-api\n\nrequire github.com/gofiber/fiber/v2 v2.52.5\n'
    );
    await fsExtra.outputJSON(
      path.join(workspacePath, '.workspai', 'reports', 'workspace-run-last.json'),
      {
        schemaVersion: 'workspace-run-v1',
        generatedAt: new Date().toISOString(),
        workspacePath,
        latestStage: 'test',
        stages: {},
        enterpriseControls: {
          jsonReady: true,
          evidencePath: '.workspai/reports/workspace-run-last.json',
        },
      }
    );
    noGateMock();

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      enforceGates: false,
      json: true,
    });

    expect(report.projects[0]).toMatchObject({
      relativePath: 'fiber-api',
      selected: true,
    });
    expect(report.projects[0].status).not.toBe('skipped');
    expect(report.projects[0].reason?.includes('dependency stage') ?? false).toBe(false);

    await fsExtra.remove(workspacePath);
  });

  // ─── invalid stage validation ─────────────────────────────────────────────

  it('throws for invalid stage name', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    await createProject(workspacePath, 'apps/api-a');
    noGateMock();

    await expect(
      runWorkspaceStage({
        workspacePath,
        stage: 'dev' as never,
        enforceGates: false,
        json: true,
      })
    ).rejects.toThrow('Unsupported workspace run stage: dev');

    await fsExtra.remove(workspacePath);
  });

  it('classifies missing python test dependency from wrapper output as setup', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = path.join(workspacePath, 'ledger-api');
    await fsExtra.ensureDir(path.join(projectPath, '.rapidkit'));
    await fsExtra.writeFile(
      path.join(projectPath, '.rapidkit', 'cli.py'),
      '#!/usr/bin/env python3\n'
    );
    await fsExtra.writeJSON(path.join(projectPath, '.rapidkit', 'context.json'), {
      name: 'ledger-api',
      runtime: 'python',
      framework: 'fastapi',
    });
    await fsExtra.writeFile(
      path.join(projectPath, 'pyproject.toml'),
      '[project]\nname = "ledger-api"\n'
    );

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    execaMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('test')) {
        return {
          exitCode: 1,
          stdout:
            '⚠️  Release readiness is warn. Command continues in warn mode.\n' +
            '/workspace/ledger-api/.venv/bin/python: No module named pytest',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const report = await runWorkspaceStage({
      workspacePath,
      stage: 'test',
      enforceGates: false,
      json: true,
    });

    const projectReport = report.projects[0];
    expect(projectReport?.status).toBe('failed');
    expect(projectReport?.errorCategory).toBe('setup');
    expect(projectReport?.failureDiagnostic?.category).toBe('setup');
    expect(projectReport?.failureDiagnostic?.outputExcerpt).toContain('No module named pytest');
    expect(projectReport?.reason).toContain('No module named pytest');

    await fsExtra.remove(workspacePath);
  });

  it('keeps bounded package-manager diagnostics when npm leaves stdout and stderr empty', async () => {
    const workspacePath = await fsExtra.mkdtemp(path.join(os.tmpdir(), 'rk-workspace-run-'));
    const projectPath = await createProjectWithoutContext(workspacePath, 'node-api');
    await fsExtra.writeJSON(path.join(projectPath, 'package.json'), {
      name: 'node-api',
      private: true,
      dependencies: { 'fixture-dep': '1.0.0' },
    });
    await fsExtra.ensureDir(path.join(projectPath, '.workspai'));
    await fsExtra.writeJSON(path.join(projectPath, '.workspai', 'context.json'), {
      name: 'node-api',
      runtime: 'node',
      kind: 'gateway',
      category: 'gateway',
    });
    await fsExtra.writeJSON(path.join(projectPath, '.workspai', 'project.json'), {
      name: 'node-api',
      runtime: 'node',
      kind: 'gateway',
      category: 'gateway',
    });

    const execaMock = execa as unknown as ReturnType<typeof vi.fn>;
    const npmInstallResult = {
      exitCode: 1,
      stdout: '',
      stderr: '',
      shortMessage: 'Command failed with exit code 1: npm install',
      message:
        'Command failed with exit code 1: npm install\nnpm error code ENOTFOUND\ngetaddrinfo ENOTFOUND registry.npmjs.org',
    };
    execaMock.mockImplementation(async (cmd: string, args: string[] = []) => {
      if (args.includes('install') || String(cmd).includes('install')) {
        return npmInstallResult;
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const harvested = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      enforceGates: false,
      json: true,
    });
    expect(harvested.projects[0]?.status).toBe('failed');
    expect(harvested.projects[0]?.errorCategory).toBe('dependency');
    expect(harvested.projects[0]?.executionCommand).toMatch(/npm install/);
    expect(harvested.projects[0]?.failureDiagnostic?.outputExcerpt).toContain(
      'ENOTFOUND registry.npmjs.org'
    );
    expect(harvested.projects[0]?.reason).toContain('ENOTFOUND');

    execaMock.mockImplementation(async (cmd: string, args: string[] = []) => {
      if (args.includes('install') || String(cmd).includes('install')) {
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    });

    const sparse = await runWorkspaceStage({
      workspacePath,
      stage: 'init',
      enforceGates: false,
      json: true,
    });
    expect(sparse.projects[0]?.errorCategory).toBe('unknown');
    expect(sparse.projects[0]?.reason).toBe('Stage failed with exit code 1');
    expect(sparse.projects[0]?.failureDiagnostic).toMatchObject({
      category: 'unknown',
      exitCode: 1,
      outputExcerpt: 'Stage failed with exit code 1',
    });
    expect(sparse.projects[0]?.failureDiagnostic?.command).toContain('npm install');

    await fsExtra.remove(workspacePath);
  });
});
