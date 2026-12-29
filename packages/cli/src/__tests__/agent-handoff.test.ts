import { afterEach, describe, expect, it } from 'vitest';
import { execa } from 'execa';
import fs from 'fs-extra';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAgentHandoff } from '../agent-handoff.js';
import { manageAgentEnforcementAdapters, runAgentToolGate } from '../agent-enforcement.js';
import { buildWorkspaceModel, writeWorkspaceModel } from '../workspace-model.js';
import { readWorkspaceKnowledgeGraphSnapshot } from '../workspace-knowledge-graph-snapshot.js';
import { syncProjectIntelligenceLens } from '../project-intelligence-lens.js';
import { MAX_AGENT_TASK_BYTES } from '../agent-task-input.js';

const fixtures: string[] = [];
const task = 'When I go back to service selection, keep the brief. Verify in the browser.';
const cli = path.resolve('dist/index.js');

async function invokeHandoff(root: string, args: string[], input: string | Buffer) {
  const eventFile = path.join(root, 'event.json');
  await fs.writeFile(eventFile, input);
  const descriptor = await open(eventFile, 'r');
  try {
    return await execa(process.execPath, [cli, 'agent', 'handoff', ...args], {
      cwd: root,
      stdin: descriptor.fd,
    });
  } finally {
    await descriptor.close();
  }
}

async function workspaceFixture() {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'workspai-agent-handoff-'));
  fixtures.push(root);
  const workspace = path.join(root, 'workspace');
  const web = path.join(workspace, 'web');
  const worker = path.join(workspace, 'worker');
  await fs.outputFile(path.join(workspace, '.workspai-workspace'), 'lab\n');
  await fs.outputJson(path.join(workspace, '.workspai/workspace.json'), {
    workspace_name: 'lab',
    profile: 'polyglot',
  });
  await fs.outputJson(path.join(workspace, '.workspai/workspace.contract.json'), {
    schemaVersion: 1,
    kind: 'rapidkit.workspace.contract',
    generatedAt: '2026-01-01T00:00:00.000Z',
    workspace: { name: 'lab', profile: 'polyglot' },
    projects: [
      { slug: 'web', relativePath: 'web', runtime: 'node' },
      { slug: 'worker', relativePath: 'worker', runtime: 'go' },
    ].map((entry) => ({
      ...entry,
      modules: [],
      ports: [],
      contracts: { owns: [], apis: [], publishes: [], consumes: [], dependsOn: [], env: [] },
    })),
  });
  for (const [directory, name, runtime] of [
    [web, 'web', 'node'],
    [worker, 'worker', 'go'],
  ]) {
    await fs.outputJson(path.join(directory, '.workspai/project.json'), {
      schema_version: '1.0',
      name,
      runtime,
    });
  }
  await fs.outputJson(path.join(web, 'package.json'), {
    name: 'web',
    scripts: {
      lint: 'node record-check.cjs',
      dev: 'next dev',
    },
  });
  await fs.outputFile(
    path.join(web, 'record-check.cjs'),
    'require("node:fs").writeFileSync("executed-check.json", JSON.stringify({ cwd: process.cwd() }));\n'
  );
  await fs.outputFile(
    path.join(web, 'src/request-form.tsx'),
    'export function RequestForm({ brief }: { brief: string }) { return <form>{brief}</form>; }\n'
  );
  await fs.outputFile(path.join(worker, 'go.mod'), 'module example.net/serviceworker\n');
  await fs.outputFile(path.join(worker, 'worker.go'), 'package worker\nfunc Worker() {}\n');
  await syncProjectIntelligenceLens({
    workspacePath: workspace,
    projectPath: web,
    projectName: 'web',
    relationship: 'managed',
    mode: 'managed',
  });
  return { root, workspace, web, worker };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((root) => fs.remove(root)));
});

describe('agent host handoff', () => {
  it('offers bounded local project choices from a workspace root without binding from task text', async () => {
    const { workspace, root, worker } = await workspaceFixture();
    const contractPath = path.join(workspace, '.workspai/workspace.contract.json');
    const contract = await fs.readJson(contractPath);
    const stale = { ...contract.projects[0], slug: 'stale', relativePath: 'stale' };
    await fs.outputJson(path.join(root, 'outside', '.workspai/project.json'), { name: 'outside' });
    await fs.ensureSymlink(path.join(root, 'outside'), path.join(workspace, 'escape'), 'junction');
    contract.projects.push(
      stale,
      { ...stale, slug: 'escape', relativePath: 'escape' },
      { ...stale, slug: 'outside', relativePath: '../outside' },
      { ...stale, slug: 'alias', relativePath: 'worker', externalPath: worker }
    );
    await fs.writeJson(contractPath, contract);

    const prompt =
      '\u062f\u0631 worker \u0648 stale\u060c \u0628\u0631\u0631\u0633\u06cc \u06a9\u0646.';
    const expected = [
      { project: 'worker', rootFromSessionCwd: 'worker' },
      { project: 'web', rootFromSessionCwd: 'web' },
    ];
    const result = await runAgentHandoff({
      host: 'generic',
      payload: { cwd: workspace, task: prompt },
    });
    expect(result).toEqual({
      schemaVersion: 'workspai.agent-handoff.v1',
      status: 'project-selection-required',
      reason: 'workspace-root',
      candidates: expected,
    });
    const native = await runAgentHandoff({
      host: 'codex',
      payload: { cwd: workspace, prompt, hook_event_name: 'UserPromptSubmit' },
    });
    expect(native).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining(JSON.stringify({ candidates: expected })),
      },
    });
    expect(JSON.stringify(native)).not.toContain(prompt);
    expect(JSON.stringify(native)).not.toContain(root);

    await expect(
      runAgentHandoff({
        host: 'generic',
        explicitProject: workspace,
        payload: { cwd: workspace, task: prompt },
      })
    ).resolves.toMatchObject({
      status: 'project-selection-required',
      reason: 'workspace-root',
      candidates: expected,
    });
  });

  it('preserves bounded named checks when the host has not selected a source file', async () => {
    const { workspace, web } = await workspaceFixture();
    // A new runtime invalidates the snapshot and leaves multiple units
    // without an identified source path.
    await fs.outputJson(path.join(web, 'packages/secondary/composer.json'), {
      name: 'testing/secondary',
      scripts: { test: 'php test.php' },
    });
    const prompt =
      'Fix the form. Run pnpm run check-types and `make unit-test`, then run `lint:src`.';
    const route = await runAgentHandoff({
      host: 'generic',
      explicitProject: web,
      payload: { cwd: workspace, task: prompt },
    });
    expect(route).toMatchObject({
      status: 'prepared',
      route: {
        actions: expect.arrayContaining([
          expect.objectContaining({
            id: 'lifecycle.select',
            args: [
              'project',
              'lifecycle',
              'plan',
              '--project',
              '<verified-source-root>',
              '--path',
              '<verified-source-path>',
              '--strict',
              '--json',
              '--check',
              'package-script/check-types',
              '--check',
              'make/unit-test',
              '--check',
              'lint:src',
            ],
          }),
        ]),
      },
    });
    const native = await invokeHandoff(
      workspace,
      ['--for-agent', 'codex', '--project', web],
      JSON.stringify({ cwd: workspace, prompt, hook_event_name: 'UserPromptSubmit' })
    );
    expect(JSON.stringify(JSON.parse(native.stdout))).toContain('package-script/check-types');
  });

  it('keeps named checks and framework evidence in the route prepared for a selected project', async () => {
    const { workspace, web, worker } = await workspaceFixture();
    await fs.outputJson(path.join(web, 'package.json'), {
      name: 'web',
      packageManager: 'pnpm@10.0.0',
      dependencies: { next: '16.0.0' },
      scripts: { test: 'vitest run', 'audit:catalog': 'node catalog.cjs' },
    });
    await fs.outputFile(path.join(worker, 'Makefile'), 'audit-catalog:\n\tgo test ./...\n');
    const result = await runAgentHandoff({
      host: 'generic',
      explicitProject: fs.realpathSync(web),
      payload: {
        cwd: workspace,
        task: '\u30d5\u30a9\u30fc\u30e0\u3092\u66f4\u65b0\u3057\u3001\u691c\u8a3c\u3059\u308b\u3002',
        hints: { checks: ['audit:catalog'] },
        path: 'src/request-form.tsx',
      },
    });
    expect(result).toMatchObject({
      status: 'prepared',
      route: {
        scope: { project: 'web' },
        actions: expect.arrayContaining([
          expect.objectContaining({
            id: 'lifecycle.review',
            scope: 'project',
            effect: 'read',
            reason: 'requested-checks',
            manifest: 'package.json',
            stack: {
              runtime: 'node',
              ecosystem: 'npm',
              packageManager: 'pnpm',
              framework: { key: 'nextjs', confidence: 'high', source: 'manifest' },
            },
            validation: expect.objectContaining({
              checks: [
                expect.objectContaining({
                  argvSequence: [{ executable: 'pnpm', args: ['run', 'audit:catalog'] }],
                  cwd: '.',
                  manifest: 'package.json',
                  provenance: 'declared-script',
                }),
              ],
              requestedChecks: [
                { name: 'audit:catalog', status: 'found', manifest: 'package.json' },
              ],
            }),
          }),
        ]),
      },
    });
    await expect(
      runAgentHandoff({
        host: 'generic',
        explicitProject: fs.realpathSync(web),
        payload: { cwd: workspace, task, path: '../worker/worker.go' },
      })
    ).resolves.toMatchObject({ status: 'skipped', reason: 'invalid-input' });
    await expect(
      runAgentHandoff({
        host: 'generic',
        explicitProject: fs.realpathSync(web),
        payload: { cwd: workspace, task, hints: { checks: ['npm run audit:catalog'] } },
      })
    ).resolves.toMatchObject({ status: 'skipped', reason: 'invalid-input' });
  });

  it('uses the trusted project selection across three launch roots without guessing from prompt text', async () => {
    const { root, workspace, web } = await workspaceFixture();
    const canonicalWeb = fs.realpathSync(web);
    const sessionId = 'private-session-id';
    const requestId = 'private-request-id';
    for (const cwd of [root, workspace, web]) {
      const { stdout } = await invokeHandoff(
        root,
        cwd === web ? [] : ['--project', web],
        JSON.stringify({ cwd, task, sessionId, requestId })
      );
      const response = JSON.parse(stdout);
      expect(response.status, JSON.stringify(response)).toBe('prepared');
      expect(response).toMatchObject({
        schemaVersion: 'workspai.agent-handoff.v1',
        status: 'prepared',
        projectRoot: canonicalWeb,
        receipt: {
          host: 'generic',
          routeHash: response.route.integrity.payloadHash,
          hostDelivery: 'not-observed',
          firstToolCwd: 'not-observed',
        },
        route: {
          scope: { project: 'web', workspace: 'lab', workspaceResolution: { source: 'parent' } },
          actions: expect.arrayContaining([
            expect.objectContaining({
              id: 'lifecycle.review',
              validation: {
                checks: [expect.objectContaining({ command: 'npm run lint', cwd: '.' })],
                behavior: expect.objectContaining({
                  preview: expect.objectContaining({ command: 'npm run dev', cwd: '.' }),
                }),
              },
            }),
          ]),
        },
      });
      expect(path.resolve(fs.realpathSync(cwd), response.rootFromSessionCwd)).toBe(canonicalWeb);
      expect(stdout).not.toContain(task);
      expect(stdout).not.toContain(sessionId);
      expect(stdout).not.toContain(requestId);
      if (cwd === root) {
        const lint = response.route.actions.find(
          (action: { id: string }) => action.id === 'lifecycle.review'
        ).validation.checks[0];
        const [step] = lint.argvSequence;
        await execa(step.executable, step.args, {
          cwd: path.resolve(response.projectRoot, lint.cwd),
        });
        const check = await fs.readJson(path.join(web, 'executed-check.json'));
        expect(fs.realpathSync(check.cwd)).toBe(canonicalWeb);
      }
    }

    await expect(
      runAgentHandoff({
        host: 'generic',
        payload: { cwd: workspace, task, project: web },
      })
    ).resolves.toMatchObject({ status: 'project-selection-required', reason: 'workspace-root' });
    await expect(
      runAgentHandoff({
        host: 'generic',
        payload: { cwd: root, task: `Fix ${web}`, project: web },
      })
    ).resolves.toMatchObject({ status: 'skipped', reason: 'unmanaged-directory' });
    const nested = path.join(web, 'another-repo');
    await fs.ensureDir(path.join(nested, '.git'));
    await expect(
      runAgentHandoff({
        host: 'generic',
        payload: { cwd: nested, task },
      })
    ).resolves.toMatchObject({
      status: 'project-selection-required',
      reason: 'project-binding-unverified',
    });
  });

  it('returns the scoped graph candidate without refreshing or writing host files', async () => {
    const { workspace, web } = await workspaceFixture();
    const model = await buildWorkspaceModel({ workspacePath: workspace, includeEvidence: true });
    const modelFile = await writeWorkspaceModel(model, workspace);
    const graphFile = path.join(workspace, '.workspai/reports/workspace-knowledge-graph.json');
    const evidence = await Promise.all([fs.readFile(modelFile), fs.readFile(graphFile)]);
    const snapshot = await readWorkspaceKnowledgeGraphSnapshot(workspace, {
      includeInputDiagnostics: true,
    });
    expect(snapshot.status, snapshot.status === 'miss' ? snapshot.reason : '').toBe('hit');
    const result = await runAgentHandoff({
      host: 'generic',
      payload: { cwd: path.join(web, 'src'), task: 'Inspect RequestForm and the brief field' },
    });
    expect(result).toMatchObject({
      status: 'prepared',
      rootFromSessionCwd: '..',
      route: {
        scope: { project: 'web' },
        graph: { status: 'candidates' },
        actions: expect.arrayContaining([
          expect.objectContaining({
            id: 'source.inspect',
            files: [expect.objectContaining({ path: 'src/request-form.tsx' })],
          }),
        ]),
      },
    });
    await fs.appendFile(path.join(web, 'src/request-form.tsx'), '\nexport const later = true;\n');
    await expect(
      runAgentHandoff({
        host: 'generic',
        payload: { cwd: web, task: 'Verify RequestForm in the browser' },
      })
    ).resolves.toMatchObject({
      status: 'prepared',
      route: { graph: { status: 'unavailable' } },
    });
    expect(await Promise.all([fs.readFile(modelFile), fs.readFile(graphFile)])).toEqual(evidence);
  });

  it.each([
    ['codex', 'UserPromptSubmit'],
    ['claude', 'UserPromptSubmit'],
    ['gemini', 'BeforeAgent'],
  ] as const)('returns %s native context for the accepted event only', async (host, event) => {
    const { web } = await workspaceFixture();
    const payload = { cwd: web, prompt: task, hook_event_name: event };
    const result = await runAgentHandoff({ host, payload });
    const wire = JSON.stringify(result);
    expect(result).toMatchObject({
      hookSpecificOutput: {
        ...(host !== 'gemini' ? { hookEventName: event } : {}),
        additionalContext: expect.stringContaining('workspai.agent-task-route.v1'),
      },
    });
    expect(wire).not.toContain(web.replaceAll('\\', '\\\\'));
    expect(wire).not.toContain(task);
    await expect(
      runAgentHandoff({ host, payload: { ...payload, hook_event_name: 'PreToolUse' } })
    ).resolves.toEqual({});
  });

  it('preserves Copilot model-facing prompt and uses the transformed event output shape', async () => {
    const { web } = await workspaceFixture();
    const transformedPrompt = 'Attached host instructions\n\n' + task;
    const result = await runAgentHandoff({
      host: 'copilot',
      payload: { cwd: web, prompt: task, transformedPrompt },
    });
    expect(result).toEqual({
      modifiedTransformedPrompt: expect.stringContaining(
        `${transformedPrompt}\n\nWorkspai prepared`
      ),
    });
    await expect(
      runAgentHandoff({
        host: 'copilot',
        payload: { cwd: web, prompt: task },
      })
    ).resolves.toEqual({});
  });

  it('keeps malformed hook envelopes a no-op when no valid event can be identified', async () => {
    const { root } = await workspaceFixture();
    for (const input of ['{', Buffer.from([0xc3, 0x28]), ' '.repeat(128 * 1024 + 1)]) {
      const { stdout, exitCode } = await invokeHandoff(root, ['--for-agent', 'codex'], input);
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toEqual({});
    }
  });

  it('reports a recognized host preflight failure without echoing oversized task text', async () => {
    const { workspace, web } = await workspaceFixture();
    const oversizedTask = 'x'.repeat(MAX_AGENT_TASK_BYTES + 1);
    const result = await runAgentHandoff({
      host: 'codex',
      payload: {
        cwd: workspace,
        prompt: oversizedTask,
        hook_event_name: 'UserPromptSubmit',
      },
    });

    expect(result).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringContaining(
          'Workspai preflight was not prepared (invalid-input)'
        ),
      },
    });
    expect(JSON.stringify(result)).not.toContain(oversizedTask);
    expect(JSON.stringify(result)).not.toContain(web);
  });

  it('gates native tools on the current session route and denies after a failed new request', async () => {
    const { workspace, web, root } = await workspaceFixture();
    const previousStateDirectory = process.env.WORKSPAI_AGENT_GATE_STATE_DIR;
    process.env.WORKSPAI_AGENT_GATE_STATE_DIR = path.join(root, 'private-gate-state');
    const sessionId = 'isolated-gate-session';
    const event = {
      cwd: web,
      session_id: sessionId,
      hook_event_name: 'PreToolUse',
      tool_name: 'shell',
    };

    try {
      const prepared = await runAgentHandoff({
        host: 'codex',
        payload: {
          cwd: web,
          prompt: task,
          session_id: sessionId,
          hook_event_name: 'UserPromptSubmit',
        },
      });
      expect(JSON.stringify(prepared)).toContain('short-lived local route receipt was persisted');
      await expect(runAgentToolGate({ host: 'codex', payload: event })).resolves.toMatchObject({
        allowed: true,
        response: {},
      });
      await expect(
        runAgentToolGate({ host: 'codex', payload: { ...event, cwd: workspace } })
      ).resolves.toMatchObject({ allowed: false });

      await runAgentHandoff({
        host: 'codex',
        payload: {
          cwd: web,
          prompt: ' ',
          session_id: sessionId,
          hook_event_name: 'UserPromptSubmit',
        },
      });
      await expect(runAgentToolGate({ host: 'codex', payload: event })).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('No current Workspai route'),
      });
    } finally {
      if (previousStateDirectory === undefined) {
        delete process.env.WORKSPAI_AGENT_GATE_STATE_DIR;
      } else {
        process.env.WORKSPAI_AGENT_GATE_STATE_DIR = previousStateDirectory;
      }
    }
  });

  it.each(['.git', '.workspai/project.json', 'redirect'])(
    'denies a previously prepared directory after a new boundary or redirect (%s)',
    async (marker) => {
      const { web, root } = await workspaceFixture();
      const cwd = path.join(web, 'src', 'nested');
      await fs.ensureDir(cwd);
      const previous = process.env.WORKSPAI_AGENT_GATE_STATE_DIR;
      process.env.WORKSPAI_AGENT_GATE_STATE_DIR = path.join(root, 'gate-state');
      const session = { cwd, session_id: 'changed-boundary' };
      const check = () =>
        runAgentToolGate({
          host: 'codex',
          payload: { ...session, hook_event_name: 'PreToolUse', tool_name: 'Read' },
        });
      try {
        await runAgentHandoff({
          host: 'codex',
          payload: { ...session, hook_event_name: 'UserPromptSubmit', prompt: task },
        });
        await expect(check()).resolves.toMatchObject({ allowed: true });
        if (marker === 'redirect') {
          const other = path.join(web, 'redirected');
          await fs.rename(cwd, other);
          await fs.symlink(other, cwd, process.platform === 'win32' ? 'junction' : 'dir');
        } else {
          await fs.outputFile(path.join(cwd, marker), '{}');
        }
        await expect(check()).resolves.toMatchObject({ allowed: false });
      } finally {
        if (previous === undefined) delete process.env.WORKSPAI_AGENT_GATE_STATE_DIR;
        else process.env.WORKSPAI_AGENT_GATE_STATE_DIR = previous;
      }
    }
  );

  it('merges enforcement hooks idempotently and removes only Workspai-owned entries', async () => {
    const { web } = await workspaceFixture();
    const configPath = path.join(web, '.codex/hooks.json');
    await fs.outputJson(configPath, {
      theme: 'user-setting',
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'user-prompt-hook' }] }],
        PreToolUse: [{ hooks: [{ type: 'command', command: 'user-tool-hook' }] }],
      },
    });

    const installed = await manageAgentEnforcementAdapters({
      operation: 'install',
      projectPath: web,
      hosts: ['codex'],
    });
    expect(installed.adapters[0]).toMatchObject({
      preflight: 'installed',
      preToolGate: 'installed',
      hostActivation: 'not-observed',
    });
    await manageAgentEnforcementAdapters({
      operation: 'install',
      projectPath: web,
      hosts: ['codex'],
    });
    const configured = await fs.readJson(configPath);
    expect(configured.theme).toBe('user-setting');
    expect(JSON.stringify(configured)).toContain('user-prompt-hook');
    expect(JSON.stringify(configured)).toContain('user-tool-hook');
    expect(
      JSON.stringify(configured).match(/workspai agent handoff --for-agent codex/g)
    ).toHaveLength(1);
    expect(JSON.stringify(configured).match(/workspai agent gate --for-agent codex/g)).toHaveLength(
      1
    );

    await manageAgentEnforcementAdapters({
      operation: 'uninstall',
      projectPath: web,
      hosts: ['codex'],
    });
    const removed = await fs.readJson(configPath);
    expect(removed.theme).toBe('user-setting');
    expect(JSON.stringify(removed)).toContain('user-prompt-hook');
    expect(JSON.stringify(removed)).toContain('user-tool-hook');
    expect(JSON.stringify(removed)).not.toContain('workspai agent handoff --for-agent codex');
    expect(JSON.stringify(removed)).not.toContain('workspai agent gate --for-agent codex');
  });
});
