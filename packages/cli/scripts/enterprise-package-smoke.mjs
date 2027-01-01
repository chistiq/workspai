#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const repoRoot = process.cwd();
const cliPath = path.join(repoRoot, 'dist', 'index.js');
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'workspai-enterprise-home-'));
let releaseAdmittedAdapterIds = new Set();

process.on('exit', () => {
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

function fail(message) {
  console.error(`[enterprise-package-smoke] ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`[enterprise-package-smoke] ${message}`);
}

function cliEnv(extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    ...extraEnv,
  };
  delete env.NODE_ENV;
  delete env.NODE_OPTIONS;
  for (const key of Object.keys(env)) {
    if (key.startsWith('VITEST')) {
      delete env[key];
    }
  }
  return env;
}

function commandExists(command, args = ['--version']) {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  return result.status === 0;
}

function resolveNpmInvocation() {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && fs.existsSync(npmExecPath)) {
    return { command: process.execPath, prefixArgs: [npmExecPath] };
  }

  if (commandExists('corepack')) {
    return { command: 'corepack', prefixArgs: ['npm'] };
  }

  if (commandExists('npm')) {
    return { command: 'npm', prefixArgs: [] };
  }

  fail('could not resolve npm. Install npm or enable corepack before packaging.');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
    env: cliEnv(options.env),
  });
  if (result.status !== 0) {
    fail(
      `command failed (${result.status}): ${command} ${args.join(' ')}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
  }
  return result.stdout ?? '';
}

function runToFile(command, args, options = {}) {
  const outputPath = path.join(
    os.tmpdir(),
    `rapidkit-enterprise-command-${process.pid}-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}.out`
  );
  const fd = fs.openSync(outputPath, 'w');
  try {
    const result = spawnSync(command, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', fd, 'pipe'],
      ...options,
      env: cliEnv(options.env),
    });
    if (result.status !== 0) {
      fail(
        `command failed (${result.status}): ${command} ${args.join(' ')}\n${result.stderr ?? ''}`
      );
    }
  } finally {
    fs.closeSync(fd);
  }

  try {
    return fs.readFileSync(outputPath, 'utf8');
  } finally {
    fs.rmSync(outputPath, { force: true });
  }
}

function runNpm(args) {
  const npm = resolveNpmInvocation();
  const isolatedCache = path.join(os.tmpdir(), `rapidkit-enterprise-npm-cache-${process.pid}`);
  fs.mkdirSync(isolatedCache, { recursive: true });
  return runToFile(npm.command, [...npm.prefixArgs, ...args], {
    env: {
      ...cliEnv(),
      npm_config_user_agent: process.env.npm_config_user_agent || 'npm/10 rapidkit-smoke',
      npm_config_cache: isolatedCache,
    },
  });
}

function runCli(args) {
  const outputPath = path.join(
    os.tmpdir(),
    `rapidkit-enterprise-cli-${process.pid}-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}.out`
  );
  const fd = fs.openSync(outputPath, 'w');
  try {
    const result = spawnSync(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: cliEnv(),
      stdio: ['ignore', fd, 'pipe'],
    });
    if (result.status !== 0) {
      fail(
        `CLI command failed (${result.status}): node dist/index.js ${args.join(' ')}\n${
          result.stderr ?? ''
        }`
      );
    }
  } finally {
    fs.closeSync(fd);
  }

  try {
    return fs.readFileSync(outputPath, 'utf8');
  } finally {
    fs.rmSync(outputPath, { force: true });
  }
}

function assertFile(relativePath) {
  const absolutePath = path.join(repoRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    fail(`missing required file: ${relativePath}`);
  }
}

function assertNodeExecutable(relativePath) {
  run(process.execPath, [path.join(repoRoot, relativePath)]);
}

function parseTrailingJson(stdout) {
  const trimmed = stdout.trim();
  const start = trimmed.lastIndexOf('\n{');
  const jsonText = start >= 0 ? trimmed.slice(start + 1) : trimmed;
  try {
    return JSON.parse(jsonText);
  } catch (error) {
    fail(`failed to parse CLI JSON output: ${error instanceof Error ? error.message : error}`);
  }
}

function parseTrailingJsonArray(stdout) {
  const trimmed = stdout.trim();
  const start = trimmed.lastIndexOf('\n[');
  const jsonText = start >= 0 ? trimmed.slice(start + 1) : trimmed;
  try {
    return JSON.parse(jsonText);
  } catch (error) {
    fail(`failed to parse npm JSON output: ${error instanceof Error ? error.message : error}`);
  }
}

const REQUIRED_PACKAGE_FILES = [
  'dist/index.js',
  'dist/internal/graph-package-shadow-bridge.js',
  'dist/internal/graph-reference-worker-entry.js',
  'contracts/runtime-command-surface.v1.json',
  'contracts/workspace-archive-capabilities.v1.json',
  'contracts/workspace-archive-manifest.v1.json',
  'contracts/workspace-archive-operation-result.v1.json',
  'contracts/create-planner-capabilities.v1.json',
  'contracts/project-entry-capability.v1.json',
  'contracts/workspace-intelligence-architecture.v1.json',
  'contracts/workspace-intelligence-chain.v1.json',
  'contracts/studio-card-repair-capabilities.v1.json',
  'contracts/workspace-repair-capabilities.v1.json',
  'contracts/workspace-intelligence/workspace-repair-proposal.v1.json',
  'contracts/workspace-intelligence/workspace-repair-transaction.v1.json',
  'contracts/workspace-intelligence/project-agent-entry.v1.json',
  'contracts/workspace-intelligence/agent-bootstrap-receipt.v1.json',
  'contracts/workspace-intelligence/agent-framework-change-plan.v1.json',
  'contracts/workspace-intelligence/agent-framework-ownership-receipt.v1.json',
  'contracts/extension-cli-compatibility.v1.json',
  'data/modules-embeddings.json',
  'templates/kits/fastapi-standard/README.md.j2',
  'templates/kits/fastapi-ddd/README.md.j2',
  'templates/kits/nestjs-standard/package.json.j2',
  'workspai.config.example.cjs',
  'rapidkit.config.example.cjs',
  'scripts/enforce-package-manager.cjs',
];

const FORBIDDEN_PACKAGE_FILES = [
  'workspai.config.example.js',
  'rapidkit.config.example.js',
  'scripts/check-cli-resolution.cjs',
  'scripts/prepare-husky.mjs',
];

function isPublishedByFilesPolicy(packageJson, assetPath) {
  const files = packageJson.files ?? [];
  return files.some(
    (entry) => entry === assetPath || assetPath.startsWith(`${entry.replace(/\/$/, '')}/`)
  );
}

function assertPackageFilesPolicy(requiredFiles) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  if (packageJson.name !== 'workspai') {
    fail(`package.json#name must be workspai, got ${packageJson.name}`);
  }
  if (packageJson.bin?.workspai !== 'dist/index.js') {
    fail('package.json#bin.workspai must point to dist/index.js');
  }
  if ('rapidkit' in (packageJson.bin ?? {})) {
    fail('package.json#bin.rapidkit must stay in the legacy rapidkit package, not workspai');
  }
  const consumerLifecycleScripts = ['preinstall', 'install', 'postinstall', 'prepare'].filter(
    (scriptName) => typeof packageJson.scripts?.[scriptName] === 'string'
  );
  if (consumerLifecycleScripts.length > 0) {
    fail(
      `package.json must not require consumer install-script authorization: ${consumerLifecycleScripts.join(', ')}`
    );
  }
  for (const required of requiredFiles) {
    if (!isPublishedByFilesPolicy(packageJson, required)) {
      fail(`package.json#files does not publish ${required}`);
    }
    assertFile(required);
  }
  for (const forbidden of FORBIDDEN_PACKAGE_FILES) {
    if (
      isPublishedByFilesPolicy(packageJson, forbidden) ||
      fs.existsSync(path.join(repoRoot, forbidden))
    ) {
      fail(`forbidden legacy package file is still present or published: ${forbidden}`);
    }
  }
  assertNodeExecutable('workspai.config.example.cjs');
  assertNodeExecutable('rapidkit.config.example.cjs');
}

function assertPackContents() {
  if (process.env.RAPIDKIT_ENTERPRISE_PREPACK === '1') {
    assertPackageFilesPolicy(REQUIRED_PACKAGE_FILES);
    log('verified package.json#files payload policy for prepack lifecycle');
    return;
  }

  const output = runNpm(['pack', '--dry-run', '--json', '--ignore-scripts']);
  const packuments = parseTrailingJsonArray(output);

  const files = new Set(
    (packuments?.[0]?.files ?? [])
      .map((entry) => entry?.path)
      .filter((entry) => typeof entry === 'string')
  );

  const missingRequired = REQUIRED_PACKAGE_FILES.filter((required) => !files.has(required));
  const forbiddenPresent = FORBIDDEN_PACKAGE_FILES.filter((forbidden) => files.has(forbidden));
  if (forbiddenPresent.length > 0) {
    fail(`npm pack includes forbidden legacy config example(s): ${forbiddenPresent.join(', ')}`);
  }
  if (missingRequired.length > 0) {
    assertPackageFilesPolicy(missingRequired);
    log(
      `npm pack dry-run omitted ${missingRequired.length} ignored generated asset(s); verified package.json#files policy and on-disk assets`
    );
  }

  for (const forbiddenPrefix of [
    'node_modules/',
    '.rapidkit/',
    '.venv/',
    'coverage/',
    'test-results/',
    'src/',
  ]) {
    const leaked = [...files].find((entry) => entry.startsWith(forbiddenPrefix));
    if (leaked) {
      fail(`npm pack payload leaks dev/local artifact: ${leaked}`);
    }
  }

  log(`verified npm pack payload (${files.size} files)`);
}

function assertCliContracts() {
  const version = parseTrailingJson(runCli(['--version', '--json']));
  if (version.schemaVersion !== 'rapidkit-version-v1') {
    fail(`unexpected version schema: ${version.schemaVersion}`);
  }
  if (!version.contracts?.runtimeCommandSurface) {
    fail('version contract does not advertise runtimeCommandSurface');
  }

  const commands = parseTrailingJson(runCli(['commands', '--json']));
  if (commands.schemaVersion !== 'rapidkit-command-capabilities-v1') {
    fail(`unexpected commands schema: ${commands.schemaVersion}`);
  }
  for (const topLevel of ['create', 'workspace', 'doctor', 'bootstrap']) {
    if (!commands.commandMap?.[topLevel]) {
      fail(`commands surface is missing top-level command: ${topLevel}`);
    }
  }
  for (const subcommand of [
    'model',
    'snapshot',
    'diff',
    'impact',
    'verify',
    'context',
    'explain',
  ]) {
    if (!commands.workspace?.intelligenceSubcommands?.includes(subcommand)) {
      fail(`workspace intelligence surface is missing subcommand: ${subcommand}`);
    }
  }

  const frameworks = parseTrailingJson(runCli(['agent', 'framework', 'list', '--json']));
  if (frameworks.schemaVersion !== 'workspai.agent-framework-list.v1') {
    fail(`unexpected agent framework list schema: ${frameworks.schemaVersion}`);
  }
  const adapters = Array.isArray(frameworks.adapters) ? frameworks.adapters : [];
  const admittedIds = adapters
    .filter((adapter) => adapter.status === 'admitted')
    .map((adapter) => adapter.id)
    .sort();
  const expectedAdapterIds = [
    'google-adk-python',
    'google-adk-typescript',
    'microsoft-agent-framework-dotnet',
    'microsoft-agent-framework-python',
    'openai-agents-python',
    'openai-agents-typescript',
  ];
  if (
    admittedIds.length !== 0 &&
    JSON.stringify(admittedIds) !== JSON.stringify(expectedAdapterIds)
  ) {
    fail(
      `published CLI does not expose the exact release-admitted framework adapters (admitted: ${
        admittedIds.join(', ') || 'none'
      })`
    );
  }
  releaseAdmittedAdapterIds = new Set(admittedIds);
  for (const openaiId of ['openai-agents-python', 'openai-agents-typescript']) {
    const openai = adapters.find((adapter) => adapter.id === openaiId);
    if (!openai) {
      fail(`published CLI is missing implemented OpenAI adapter ${openaiId}`);
    }
    if (openai.stability !== 'stable') {
      fail(
        `${openaiId} must be labeled stable after the digest-changing promotion (observed: ${
          openai.stability ?? 'missing'
        })`
      );
    }
  }
  for (const googleId of ['google-adk-python', 'google-adk-typescript']) {
    const google = adapters.find((adapter) => adapter.id === googleId);
    if (!google) {
      fail(`published CLI is missing implemented Google ADK adapter ${googleId}`);
    }
    if (google.stability !== 'preview') {
      fail(
        `${googleId} must retain its preview stability label after release admission (observed: ${
          google.stability ?? 'missing'
        })`
      );
    }
  }

  log(`verified CLI contract surfaces for v${version.version}`);
}

function smokeCreateAgentFrameworkKits() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspai-agent-kit-smoke-'));
  const workspaceName = 'agent-kit-workspace';
  const workspacePath = path.join(tempDir, workspaceName);
  const createWorkspace = spawnSync(
    process.execPath,
    [
      cliPath,
      'create',
      'workspace',
      workspaceName,
      '--output',
      tempDir,
      '--profile',
      'minimal',
      '--skip-python-engine',
      '--skip-git',
      '--yes',
    ],
    { cwd: tempDir, encoding: 'utf8', env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] }
  );
  if (createWorkspace.status !== 0) {
    fail(
      `agent kit workspace creation failed with exit ${createWorkspace.status}\n${createWorkspace.stdout}\n${createWorkspace.stderr}`
    );
  }

  const scenarios = [
    {
      kit: 'agent.microsoft.python',
      name: 'python-agent',
      expectCreate: releaseAdmittedAdapterIds.has('microsoft-agent-framework-python'),
      expectedFiles: [
        'README.md',
        '.workspai/project.json',
        '.workspai/agent-frameworks/microsoft-agent-framework-python/primary.json',
        'agents/primary/main.py',
        'agents/primary/pyproject.toml',
        'agents/primary/tests/test_context.py',
        'agents/primary/.env.example',
        'agents/primary/README.md',
      ],
    },
    {
      kit: 'agent.microsoft.dotnet',
      name: 'dotnet-agent',
      expectCreate: releaseAdmittedAdapterIds.has('microsoft-agent-framework-dotnet'),
      expectedFiles: [
        'README.md',
        '.workspai/project.json',
        '.workspai/agent-frameworks/microsoft-agent-framework-dotnet/primary.json',
        'agents/primary/Program.cs',
        'agents/primary/WorkspaiContext.cs',
        'agents/primary/Primary.csproj',
        'agents/primary/tests/Primary.Tests.csproj',
        'agents/primary/tests/WorkspaiContextTests.cs',
        'agents/primary/.env.example',
        'agents/primary/README.md',
      ],
    },
    {
      kit: 'agent.openai.python',
      name: 'openai-python-agent',
      expectCreate: releaseAdmittedAdapterIds.has('openai-agents-python'),
      expectedFiles: [
        'README.md',
        '.workspai/project.json',
        '.workspai/agent-frameworks/openai-agents-python/primary.json',
        'agents/primary/main.py',
        'agents/primary/workspai_context.py',
        'agents/primary/agent.py',
        'agents/primary/pyproject.toml',
        'agents/primary/tests/test_context.py',
        'agents/primary/.env.example',
        'agents/primary/README.md',
      ],
    },
    {
      kit: 'agent.openai.typescript',
      name: 'openai-typescript-agent',
      expectCreate: releaseAdmittedAdapterIds.has('openai-agents-typescript'),
      expectedFiles: [
        'README.md',
        '.workspai/project.json',
        '.workspai/agent-frameworks/openai-agents-typescript/primary.json',
        'agents/primary/src/main.ts',
        'agents/primary/src/workspai-context.ts',
        'agents/primary/src/agent.ts',
        'agents/primary/package.json',
        'agents/primary/tsconfig.json',
        'agents/primary/tests/context.test.ts',
        'agents/primary/.env.example',
        'agents/primary/README.md',
      ],
    },
    {
      kit: 'agent.google-adk.python',
      name: 'google-python-agent',
      expectCreate: releaseAdmittedAdapterIds.has('google-adk-python'),
      expectedFiles: [
        'README.md',
        '.workspai/project.json',
        '.workspai/agent-frameworks/google-adk-python/primary.json',
        'agents/primary/main.py',
        'agents/primary/workspai_context.py',
        'agents/primary/agent.py',
        'agents/primary/pyproject.toml',
        'agents/primary/tests/test_context.py',
        'agents/primary/.env.example',
        'agents/primary/README.md',
      ],
    },
    {
      kit: 'agent.google-adk.typescript',
      name: 'google-typescript-agent',
      expectCreate: releaseAdmittedAdapterIds.has('google-adk-typescript'),
      expectedFiles: [
        'README.md',
        '.workspai/project.json',
        '.workspai/agent-frameworks/google-adk-typescript/primary.json',
        'agents/primary/src/main.ts',
        'agents/primary/src/workspai-context.ts',
        'agents/primary/src/agent.ts',
        'agents/primary/package.json',
        'agents/primary/tsconfig.json',
        'agents/primary/tests/context.test.ts',
        'agents/primary/.env.example',
        'agents/primary/README.md',
      ],
    },
  ];
  try {
    for (const scenario of scenarios) {
      const result = spawnSync(
        process.execPath,
        [cliPath, 'create', 'project', scenario.kit, scenario.name, '--skip-git', '--yes'],
        {
          cwd: workspacePath,
          encoding: 'utf8',
          env: cliEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      const combined = `${result.stdout}\n${result.stderr}`;
      if (scenario.expectCreate === false) {
        if (result.status === 0) {
          fail(`${scenario.kit} create succeeded before the stable digest was release-admitted`);
        }
        if (
          !/not release-admitted|adapter (?:manifest|implementation) changed after release admission/i.test(
            combined
          )
        ) {
          fail(
            `${scenario.kit} failed closed without an admission blocker\n${result.stdout}\n${result.stderr}`
          );
        }
        continue;
      }
      if (result.status !== 0) {
        fail(
          `${scenario.kit} governed create failed with exit ${result.status}\n${result.stdout}\n${result.stderr}`
        );
      }
      assertGeneratedProject(path.join(workspacePath, scenario.name), scenario.expectedFiles);
    }
    const admittedCreates = scenarios.filter((scenario) => scenario.expectCreate);
    const ownershipRoot = path.join(workspacePath, '.workspai', 'agent-frameworks', 'ownership');
    const recordedOwnership = fs.existsSync(ownershipRoot);
    if (admittedCreates.length === 0) {
      if (recordedOwnership) {
        fail('agent kit smoke recorded ownership receipts without a release-admitted create');
      }
    } else if (!recordedOwnership) {
      fail('agent kit smoke did not record ownership receipts');
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  log(`verified ${scenarios.length} governed agent framework create scenarios`);
}

function assertGeneratedProject(projectPath, expectedFiles) {
  for (const relativePath of expectedFiles) {
    const absolutePath = path.join(projectPath, relativePath);
    if (!fs.existsSync(absolutePath)) {
      fail(`generated project ${path.basename(projectPath)} is missing ${relativePath}`);
    }
  }
}

function smokeCreateNpmBackedKits() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rapidkit-enterprise-smoke-'));
  const scenarios = [
    {
      kit: 'gofiber.standard',
      name: 'enterprise-fiber',
      extraArgs: [],
      expectedFiles: ['go.mod', 'cmd/server/main.go', '.workspai/project.json', 'rapidkit'],
    },
    {
      kit: 'gogin.standard',
      name: 'enterprise-gin',
      extraArgs: [],
      expectedFiles: ['go.mod', 'cmd/server/main.go', '.workspai/project.json', 'rapidkit'],
    },
    {
      kit: 'springboot.standard',
      name: 'enterprise-spring',
      extraArgs: ['--java-version', '21'],
      expectedFiles: [
        'pom.xml',
        'src/main/resources/application.yml',
        '.workspai/project.json',
        'rapidkit',
      ],
    },
    {
      kit: 'dotnet.webapi.clean',
      name: 'enterprise-dotnet',
      extraArgs: ['--target-framework', 'net8.0'],
      expectedFiles: [
        'src/Program.cs',
        'src/enterprise-dotnet.csproj',
        '.workspai/project.json',
        'rapidkit',
      ],
    },
    {
      kit: 'rust.axum',
      name: 'enterprise-rust-axum',
      extraArgs: [],
      expectedFiles: ['Cargo.toml', 'src/main.rs', '.workspai/project.json', 'rapidkit'],
    },
  ];

  try {
    for (const scenario of scenarios) {
      const args = [
        cliPath,
        'create',
        'project',
        scenario.kit,
        scenario.name,
        '--output',
        tempDir,
        '--skip-git',
        '--skip-install',
        ...scenario.extraArgs,
      ];
      const result = spawnSync(process.execPath, args, {
        cwd: tempDir,
        encoding: 'utf8',
        env: cliEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (result.status !== 0) {
        fail(
          `${scenario.kit} smoke create failed with exit ${result.status}\n${result.stdout}\n${result.stderr}`
        );
      }
      assertGeneratedProject(path.join(tempDir, scenario.name), scenario.expectedFiles);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  log(`verified ${scenarios.length} npm-backed create scenarios`);
}

function smokeCreateOfflineFallbackKits() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rapidkit-enterprise-fallback-'));
  const scenarios = [
    {
      kit: 'fastapi.standard',
      name: 'enterprise-fastapi',
      expectedFiles: [
        'pyproject.toml',
        'src/main.py',
        'src/routing/health.py',
        'src/routing/examples.py',
        'tests/test_health.py',
        'tests/test_examples.py',
        '.env.example',
        '.workspai/project.json',
        'rapidkit',
      ],
    },
    {
      kit: 'nestjs.standard',
      name: 'enterprise-nestjs',
      expectedFiles: [
        'package.json',
        'src/main.ts',
        'src/examples/examples.module.ts',
        '.env.example',
        '.workspai/project.json',
        'rapidkit',
      ],
    },
  ];

  try {
    for (const scenario of scenarios) {
      const result = spawnSync(
        process.execPath,
        [
          cliPath,
          'create',
          'project',
          scenario.kit,
          scenario.name,
          '--output',
          tempDir,
          '--skip-git',
          '--skip-install',
        ],
        {
          cwd: tempDir,
          encoding: 'utf8',
          env: cliEnv({
            RAPIDKIT_FORCE_OFFLINE_CREATE_FALLBACK: '1',
          }),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      if (result.status !== 0) {
        fail(
          `${scenario.kit} offline fallback smoke failed with exit ${result.status}\n${result.stdout}\n${result.stderr}`
        );
      }
      assertGeneratedProject(path.join(tempDir, scenario.name), scenario.expectedFiles);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  log(`verified ${scenarios.length} offline fallback create scenarios`);
}

for (const relativePath of [
  'package.json',
  'dist/index.js',
  'contracts/runtime-command-surface.v1.json',
  'contracts/workspace-archive-capabilities.v1.json',
  'contracts/workspace-archive-manifest.v1.json',
  'contracts/workspace-archive-operation-result.v1.json',
  'contracts/create-planner-capabilities.v1.json',
  'contracts/project-entry-capability.v1.json',
  'contracts/workspace-intelligence-architecture.v1.json',
  'contracts/workspace-intelligence-chain.v1.json',
  'contracts/studio-card-repair-capabilities.v1.json',
  'contracts/workspace-repair-capabilities.v1.json',
  'contracts/workspace-intelligence/workspace-repair-proposal.v1.json',
  'contracts/workspace-intelligence/workspace-repair-transaction.v1.json',
  'contracts/workspace-intelligence/project-agent-entry.v1.json',
  'contracts/workspace-intelligence/agent-bootstrap-receipt.v1.json',
  'contracts/extension-cli-compatibility.v1.json',
  'data/modules-embeddings.json',
]) {
  assertFile(relativePath);
}

function smokeCreateOpenRouterGatewayKits() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspai-gateway-kit-smoke-'));
  const workspaceName = 'gateway-kit-workspace';
  const workspacePath = path.join(tempDir, workspaceName);
  const createWorkspace = spawnSync(
    process.execPath,
    [
      cliPath,
      'create',
      'workspace',
      workspaceName,
      '--output',
      tempDir,
      '--profile',
      'minimal',
      '--skip-python-engine',
      '--skip-git',
      '--yes',
    ],
    { cwd: tempDir, encoding: 'utf8', env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] }
  );
  if (createWorkspace.status !== 0) {
    fail(
      `gateway kit workspace creation failed with exit ${createWorkspace.status}\n${createWorkspace.stdout}\n${createWorkspace.stderr}`
    );
  }

  const scenarios = [
    {
      kit: 'gateway.openrouter.typescript',
      name: 'openrouter-ts-gateway',
      expectedFiles: [
        'README.md',
        '.env.example',
        '.gitignore',
        'gateway.policy.json',
        'package.json',
        'tsconfig.json',
        'src/port.ts',
        'src/config.ts',
        'src/openrouter-gateway.ts',
        'src/main.ts',
        'tests/gateway.test.ts',
        '.workspai/project.json',
      ],
    },
    {
      kit: 'gateway.openrouter.python',
      name: 'openrouter-py-gateway',
      expectedFiles: [
        'README.md',
        '.env.example',
        '.gitignore',
        'gateway.policy.json',
        'pyproject.toml',
        'main.py',
        'src/model_gateway/port.py',
        'src/model_gateway/config.py',
        'src/model_gateway/gateway.py',
        'src/model_gateway/main.py',
        'tests/test_gateway.py',
        'tests/test_config.py',
        '.workspai/project.json',
      ],
    },
  ];
  try {
    for (const scenario of scenarios) {
      const result = spawnSync(
        process.execPath,
        [cliPath, 'create', 'project', scenario.kit, scenario.name, '--skip-git', '--yes'],
        {
          cwd: workspacePath,
          encoding: 'utf8',
          env: cliEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      if (result.status !== 0) {
        fail(
          `${scenario.kit} create failed with exit ${result.status}\n${result.stdout}\n${result.stderr}`
        );
      }
      const combined = `${result.stdout}\n${result.stderr}`;
      if (/openrouter\.ai|chat\.completions|Authorization: Bearer/i.test(combined)) {
        fail(`${scenario.kit} create output looks like a live model call\n${combined}`);
      }
      assertGeneratedProject(path.join(workspacePath, scenario.name), scenario.expectedFiles);
      const envExample = fs.readFileSync(
        path.join(workspacePath, scenario.name, '.env.example'),
        'utf8'
      );
      if (/sk-or-[A-Za-z0-9]/.test(envExample) || /OPENROUTER_API_KEY=.+/.test(envExample)) {
        fail(`${scenario.kit} .env.example must not contain a credential value`);
      }
    }
    log(`verified ${scenarios.length} model gateway create scenarios`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

assertPackContents();
assertCliContracts();
smokeCreateNpmBackedKits();
smokeCreateAgentFrameworkKits();
smokeCreateOpenRouterGatewayKits();
smokeCreateOfflineFallbackKits();

log('enterprise package smoke passed');
