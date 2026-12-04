import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildPolyglotLifecyclePlan } from '../polyglot-lifecycle-plan.js';
import { buildProjectLifecycleContext } from '../project-lifecycle-context.js';
import { assertJsonSchemaContract } from '../utils/json-schema-contract.js';

describe('polyglot lifecycle plan', () => {
  const tempDirs: string[] = [];

  it.each(['static', 'dynamic'])(
    'includes only a manifest-declared Python validation extra (%s)',
    async (mode) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'python-validation-extra-'));
      tempDirs.push(root);
      await fs.outputFile(
        path.join(root, 'pyproject.toml'),
        [
          '[project]',
          'name = "console-tool"',
          'version = "1.0.0"',
          mode === 'static'
            ? '[project.optional-dependencies]'
            : '[tool.setuptools.dynamic.optional-dependencies]',
          mode === 'static'
            ? 'test = ["pytest>=8"]'
            : 'dev = { file = "requirements/development.txt" }',
        ].join('\n') + '\n'
      );
      await fs.outputFile(path.join(root, 'requirements/development.txt'), 'pytest>=8\n');
      const init = buildPolyglotLifecyclePlan(root).units[0].stages.find(
        (item) => item.stage === 'init'
      )!;
      expect(init.argvSequence?.find((item) => item.args.includes('install'))?.args).toContain(
        mode === 'static' ? '.[test]' : '.[dev]'
      );
    }
  );

  it('does not invent validation extras from pytest configuration alone', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'python-validation-extra-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'pyproject.toml'),
      '[project]\nname = "tool"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n'
    );
    const init = buildPolyglotLifecyclePlan(root).units[0].stages.find(
      (item) => item.stage === 'init'
    )!;
    expect(init.argvSequence?.find((item) => item.args.includes('install'))?.args).toEqual([
      '-m',
      'pip',
      'install',
      '-e',
      '.',
    ]);
  });
  const nestedAgentPython =
    process.platform === 'win32' ? '../../.venv/Scripts/python.exe' : '../../.venv/bin/python';
  const siblingPython =
    process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python';

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((directory) => fs.remove(directory)));
  });

  it.each(['deno.json', 'deno.jsonc'])(
    'uses declared Deno tasks in %s with JSONC',
    async (manifest) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-deno-lifecycle-'));
      tempDirs.push(root);
      await fs.outputFile(
        path.join(root, manifest),
        '{\n// Tests need custom Deno flags.\n"tasks": {"test": "deno test --allow-read", "build": "deno bundle main.ts", "dev": "deno run main.ts",},\n}\n'
      );
      await fs.outputFile(path.join(root, 'main.ts'), 'export const version = 1;\n');

      const stages = [
        expect.objectContaining({ stage: 'test', command: 'deno task test' }),
        expect.objectContaining({ stage: 'build', command: 'deno task build' }),
        expect.objectContaining({ stage: 'start', command: 'deno task dev' }),
      ];
      expect(buildPolyglotLifecyclePlan(root).units).toMatchObject([{ manifest, stages }]);
      expect(
        buildProjectLifecycleContext(root, { path: 'main.ts', requireExistingPath: true })
      ).toMatchObject({ status: 'ready', units: [{ manifest, stages }] });
    }
  );

  it.each(['{"tasks":{"test":"partial"},', '{"__proto__":{"tasks":{"test":"inherited"}}}'])(
    'does not promote undeclared Deno tasks from invalid or inherited content (%s)',
    async (contents) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-deno-lifecycle-'));
      tempDirs.push(root);
      await fs.outputFile(path.join(root, 'deno.jsonc'), contents);
      expect(buildPolyglotLifecyclePlan(root).units).toMatchObject([
        { stages: [expect.objectContaining({ stage: 'test', command: 'deno test' })] },
      ]);
    }
  );

  it('models a root CMake C++ lifecycle and ignores vendored native builds', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-native-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(path.join(root, 'CMakeLists.txt'), 'project(native_core C CXX)\n');
    await fs.outputFile(
      path.join(root, 'third_party', 'dependency', 'CMakeLists.txt'),
      'project(vendored CXX)\n'
    );

    expect(buildPolyglotLifecyclePlan(root)).toEqual({
      schemaVersion: 'polyglot-lifecycle-plan.v1',
      projectRoot: '.',
      polyglot: false,
      runtimes: ['cpp'],
      units: [
        {
          id: 'cpp:.:CMakeLists.txt',
          runtime: 'cpp',
          ecosystem: 'cmake',
          role: 'production',
          root: '.',
          manifest: 'CMakeLists.txt',
          stages: [
            {
              stage: 'init',
              command: 'cmake -S . -B build',
              confidence: 'high',
              preflight: 'executable-and-inputs',
            },
            {
              stage: 'test',
              command: 'ctest --test-dir build --output-on-failure',
              confidence: 'medium',
              preflight: 'executable-and-inputs',
            },
            {
              stage: 'build',
              command: 'cmake --build build',
              confidence: 'high',
              preflight: 'executable-and-inputs',
            },
          ],
        },
      ],
    });
  });

  it('executes a CMake add_subdirectory tree once while preserving independent builds', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-cmake-tree-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'service', 'CMakeLists.txt'),
      'project(service C)\nadd_subdirectory("genproto")\n'
    );
    await fs.outputFile(
      path.join(root, 'service', 'genproto', 'CMakeLists.txt'),
      'add_library(proto proto.c)\n'
    );
    await fs.outputFile(path.join(root, 'standalone', 'CMakeLists.txt'), 'project(standalone C)\n');

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.units.map((unit) => unit.root)).toEqual(['service', 'standalone']);
  });

  it('models a Gradle multi-project build once at its root while preserving other runtimes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-gradle-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'settings.gradle'),
      "include ':server', ':plugins:alpha'\n"
    );
    await fs.outputFile(path.join(root, 'build.gradle'), 'plugins { id "java" }\n');
    await fs.outputFile(path.join(root, 'server', 'build.gradle'), 'plugins { id "java" }\n');
    await fs.outputFile(
      path.join(root, 'plugins', 'alpha', 'build.gradle'),
      'plugins { id "java" }\n'
    );
    await fs.outputFile(path.join(root, 'native', 'Cargo.toml'), '[package]\nname = "native"\n');
    await fs.outputFile(path.join(root, 'gradlew'), '#!/bin/sh\n');

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.polyglot).toBe(true);
    expect(plan.runtimes).toEqual(['java', 'rust']);
    expect(plan.units.map((unit) => `${unit.ecosystem}:${unit.root}`)).toEqual([
      'gradle:.',
      'cargo:native',
    ]);
    expect(plan.units.map((unit) => unit.id)).toEqual([
      'java:.:build.gradle',
      'rust:native:Cargo.toml',
    ]);
    expect(plan.units[0]?.stages[0]?.command).toBe('./gradlew dependencies');
  });

  it('keeps nested Gradle builds independent when no root settings boundary exists', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-gradle-independent-'));
    tempDirs.push(root);
    await fs.outputFile(path.join(root, 'service-a', 'build.gradle'), 'plugins { id "java" }\n');
    await fs.outputFile(path.join(root, 'service-b', 'build.gradle.kts'), 'plugins { java }\n');

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.units.map((unit) => unit.root)).toEqual(['service-a', 'service-b']);
  });

  it('runs Node workspace installation at the owning root without swallowing independent packages', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-node-workspace-lifecycle-'));
    tempDirs.push(root);
    await fs.outputJson(path.join(root, 'package.json'), {
      private: true,
      packageManager: 'pnpm@10.0.0',
      workspaces: ['packages/*'],
      scripts: { build: 'turbo build' },
    });
    await fs.outputFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    await fs.outputJson(path.join(root, 'packages', 'core', 'package.json'), {
      name: '@example/core',
      scripts: { build: 'tsc' },
    });
    await fs.outputJson(path.join(root, 'tools', 'release', 'package.json'), {
      name: '@example/release-tool',
      dependencies: { semver: '^7.0.0' },
    });

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.units.map((unit) => unit.root)).toEqual(['.', 'tools/release']);
    expect(plan.units[0]?.stages).toContainEqual(
      expect.objectContaining({ stage: 'init', command: 'pnpm install' })
    );
    expect(plan.units[1]?.stages[0]?.command).toBe('npm install');
  });

  it.each(['npm', 'pnpm', 'yarn', 'bun'])(
    'keeps targeted workspace members on their owning %s boundary without independent installs',
    async (manager) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-member-lifecycle-'));
      tempDirs.push(root);
      await fs.outputJson(path.join(root, 'package.json'), {
        private: true,
        packageManager: `${manager}@1.0.0`,
        workspaces: ['packages/*', '!packages/independent'],
        scripts: { test: 'root-test' },
      });
      await fs.outputJson(path.join(root, 'packages/member/package.json'), {
        name: 'member',
        scripts: { test: 'member-test' },
      });
      await fs.outputJson(path.join(root, 'packages/independent/package.json'), {
        name: 'independent',
        scripts: { test: 'independent-test' },
      });
      const result = buildProjectLifecycleContext(root, { path: 'packages/member/src/index.ts' });
      expect(result.status).toBe('ready');
      if (result.status !== 'ready') throw new Error('Expected member lifecycle');
      expect(result.units).toHaveLength(1);
      expect(result.units[0]).toMatchObject({
        root: 'packages/member',
        workspaceOwner: { root: '.', manifest: 'package.json', packageManager: manager },
        stages: [{ stage: 'test', command: `${manager} run test`, cwd: 'packages/member' }],
      });
      expect(result.units[0]?.stages).not.toContainEqual(
        expect.objectContaining({ stage: 'init' })
      );
      assertJsonSchemaContract(result, 'contracts/project-lifecycle-context.v1.json', 'Lifecycle');
      const independent = buildProjectLifecycleContext(root, {
        path: 'packages/independent/src/index.ts',
      });
      if (independent.status !== 'ready') throw new Error('Expected independent lifecycle');
      expect(independent.units[0]?.workspaceOwner).toBeUndefined();
      expect(independent.units[0]?.stages[0]?.command).toBe('npm install');
      // Default execution still installs once at the workspace root.
      expect(buildPolyglotLifecyclePlan(root).units.map((unit) => unit.root)).toEqual([
        '.',
        'packages/independent',
      ]);
    }
  );

  it('does not execute nested evaluation fixtures or metadata-only platform packages', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-fixture-lifecycle-'));
    tempDirs.push(root);
    await fs.outputJson(path.join(root, 'package.json'), {
      private: true,
      dependencies: { typescript: '^5.0.0' },
    });
    await fs.outputJson(path.join(root, 'evals', 'cases', 'migration', 'package.json'), {
      dependencies: { next: '^16.0.0' },
    });
    await fs.outputJson(path.join(root, 'native', 'npm', 'linux-x64', 'package.json'), {
      name: '@example/native-linux-x64',
      files: ['binding.node'],
      os: ['linux'],
      cpu: ['x64'],
    });
    await fs.outputFile(
      path.join(root, 'tests', 'fixtures', 'plugin', 'Cargo.toml'),
      '[package]\nname="fixture-plugin"\n'
    );

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.units.map((unit) => unit.root)).toEqual(['.']);
  });

  it('selects a targeted MSBuild test project with inherited test metadata but excludes fixtures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-dotnet-test-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'dotnet/tests/Directory.Build.props'),
      '<Project><PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup></Project>'
    );
    const owned = 'dotnet/tests/Retry.UnitTests/Retry UnitTests.csproj';
    const sibling = 'dotnet/tests/Retry.UnitTests/Http.UnitTests.csproj';
    const fixture = 'dotnet/tests/fixtures/Fixture/Fixture.csproj';
    const helper = 'dotnet/tests/Helpers/Helpers.csproj';
    for (const manifest of [owned, sibling, fixture]) {
      await fs.outputFile(path.join(root, manifest), '<Project Sdk="Microsoft.NET.Sdk" />');
    }
    await fs.outputFile(
      path.join(root, helper),
      '<Project><PropertyGroup><IsTestProject>false</IsTestProject></PropertyGroup></Project>'
    );

    expect(buildPolyglotLifecyclePlan(root).units).toEqual([]);
    expect(
      buildProjectLifecycleContext(root, {
        path: owned,
        requireExistingPath: true,
      })
    ).toMatchObject({
      status: 'ready',
      units: [
        {
          root: 'dotnet/tests/Retry.UnitTests',
          manifest: owned,
          role: 'test',
          stages: expect.arrayContaining([
            expect.objectContaining({
              stage: 'test',
              command: 'dotnet test "Retry UnitTests.csproj"',
              argvSequence: [{ executable: 'dotnet', args: ['test', 'Retry UnitTests.csproj'] }],
            }),
          ]),
        },
      ],
    });
    for (const manifest of [fixture, helper]) {
      expect(
        buildProjectLifecycleContext(root, {
          path: manifest,
          requireExistingPath: true,
        }).status
      ).toBe('path-not-mapped');
    }
  });

  it('honors pnpm workspace includes and exclusions', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-pnpm-workspace-lifecycle-'));
    tempDirs.push(root);
    await fs.outputJson(path.join(root, 'package.json'), { private: true });
    await fs.outputFile(
      path.join(root, 'pnpm-workspace.yaml'),
      "packages: ['apps/*', '!apps/standalone']\n"
    );
    await fs.outputJson(path.join(root, 'apps', 'web', 'package.json'), { name: 'web' });
    await fs.outputJson(path.join(root, 'apps', 'standalone', 'package.json'), {
      name: 'standalone',
      dependencies: { fastify: '^5.0.0' },
    });

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.units.map((unit) => unit.root)).toEqual(['.', 'apps/standalone']);
    expect(plan.units[0]?.stages[0]?.command).toBe('pnpm install');
  });

  it('runs Cargo workspace members through their owning workspace root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-cargo-workspace-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'Cargo.toml'),
      '[workspace]\ndefault-members = ["crates/standalone"]\nmembers = ["crates/*"]\nexclude = ["crates/standalone"]\n'
    );
    await fs.outputFile(
      path.join(root, 'crates', 'core', 'Cargo.toml'),
      '[package]\nname="core"\n'
    );
    await fs.outputFile(
      path.join(root, 'crates', 'standalone', 'Cargo.toml'),
      '[package]\nname="standalone"\n'
    );

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.units.map((unit) => unit.root)).toEqual(['.', 'crates/standalone']);
    expect(plan.units.every((unit) => unit.stages[0]?.command === 'cargo fetch')).toBe(true);
  });

  it('models observed runtime manifests instead of dropping them from polyglot execution', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-observed-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(path.join(root, 'Gemfile'), "gem 'rails'\ngem 'rspec-rails'\n");
    await fs.outputFile(path.join(root, 'bin', 'rails'), '#!/usr/bin/env ruby\n');
    await fs.outputFile(path.join(root, 'spec', 'models', 'user_spec.rb'), 'RSpec.describe User\n');
    await fs.outputJson(path.join(root, 'tools', 'composer.json'), {
      scripts: { test: 'phpunit' },
    });
    await fs.outputFile(
      path.join(root, 'services', 'events', 'mix.exs'),
      'def project, do: [app: :events]\n'
    );
    await fs.outputFile(
      path.join(root, 'services', 'rules', 'deps.edn'),
      '{:aliases {:test {}}}\n'
    );
    await fs.outputFile(
      path.join(root, 'services', 'analytics', 'build.sbt'),
      'scalaVersion := "3.3.3"\n'
    );
    await fs.outputJson(path.join(root, 'edge', 'deno.json'), { tasks: { test: 'deno test' } });

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.runtimes).toEqual(['clojure', 'deno', 'elixir', 'php', 'ruby', 'scala']);
    expect(plan.units.find((unit) => unit.runtime === 'ruby')).toMatchObject({
      ecosystem: 'bundler',
      manifest: 'Gemfile',
      stages: expect.arrayContaining([
        expect.objectContaining({ stage: 'test', command: 'bundle exec rspec' }),
        expect.objectContaining({ stage: 'start', command: 'bundle exec rails server' }),
      ]),
    });
    expect(plan.units.find((unit) => unit.runtime === 'php')?.stages).toContainEqual(
      expect.objectContaining({ stage: 'test', command: 'composer test' })
    );
  });

  it('classifies Bun and Kotlin ownership without duplicating their shared manifests', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-shared-manifest-lifecycle-'));
    tempDirs.push(root);
    await fs.outputJson(path.join(root, 'web', 'package.json'), {
      scripts: { test: 'bun test', build: 'bun build src.ts' },
    });
    await fs.outputFile(path.join(root, 'web', 'bun.lock'), '');
    await fs.outputFile(
      path.join(root, 'mobile', 'build.gradle.kts'),
      'plugins { kotlin("jvm") version "2.0.0" }\n'
    );

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.runtimes).toEqual(['bun', 'kotlin']);
    expect(plan.units.find((unit) => unit.runtime === 'bun')).toMatchObject({
      ecosystem: 'bun',
      stages: expect.arrayContaining([
        expect.objectContaining({ stage: 'init', command: 'bun install' }),
        expect.objectContaining({ stage: 'test', command: 'bun run test' }),
      ]),
    });
  });

  it('plans evidence-backed start commands and preserves the Python package manager', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-service-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(path.join(root, 'go-api', 'go.mod'), 'module example.test/go-api\n');
    await fs.outputFile(
      path.join(root, 'go-api', 'cmd', 'server', 'main.go'),
      'package main\nfunc main() {}\n'
    );
    await fs.outputFile(
      path.join(root, 'python-api', 'pyproject.toml'),
      [
        '[tool.poetry]',
        'name = "python-api"',
        '[tool.poetry.scripts]',
        'start = "src.cli:start"',
        '[build-system]',
        'requires = ["poetry-core"]',
        '[tool.pytest.ini_options]',
      ].join('\n')
    );
    await fs.outputFile(
      path.join(root, 'dotnet-api', 'service.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n'
    );

    const plan = buildPolyglotLifecyclePlan(root);

    expect(plan.units.find((unit) => unit.runtime === 'go')?.stages).toContainEqual(
      expect.objectContaining({ stage: 'start', command: 'go run ./cmd/server' })
    );
    expect(plan.units.find((unit) => unit.runtime === 'python')?.stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'init', command: 'poetry install' }),
        expect.objectContaining({ stage: 'test', command: 'poetry run pytest' }),
        expect.objectContaining({ stage: 'build', command: 'poetry build' }),
        expect.objectContaining({ stage: 'start', command: 'poetry run start' }),
      ])
    );
    expect(plan.units.find((unit) => unit.runtime === 'dotnet')?.stages).toContainEqual(
      expect.objectContaining({ stage: 'start', command: 'dotnet run --project service.csproj' })
    );
  });

  it('treats a manifest-backed Python main module as buildable and runnable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-python-agent-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'agents', 'primary', 'pyproject.toml'),
      '[project]\nname = "primary"\nversion = "0.1.0"\n'
    );
    await fs.outputFile(path.join(root, 'agents', 'primary', 'main.py'), 'print("ready")\n');

    expect(buildPolyglotLifecyclePlan(root).units[0]?.stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'init',
          command: expect.stringContaining('-m venv'),
        }),
        expect.objectContaining({
          stage: 'build',
          command: `${nestedAgentPython} -m compileall .`,
        }),
        expect.objectContaining({ stage: 'start', command: `${nestedAgentPython} main.py` }),
      ])
    );
    expect(
      buildPolyglotLifecyclePlan(root).units[0]?.stages.find((stage) => stage.stage === 'init')
        ?.command
    ).not.toMatch(/(?:^|&& )(?:python3|python) -m pip install -e \./);
  });

  it('compiles a Python agent with a build-system table instead of invoking python -m build', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-python-agent-build-system-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'agents', 'primary', 'pyproject.toml'),
      '[build-system]\nrequires = ["setuptools>=68"]\nbuild-backend = "setuptools.build_meta"\n\n[project]\nname = "primary"\nversion = "0.1.0"\n'
    );
    await fs.outputFile(path.join(root, 'agents', 'primary', 'main.py'), 'print("ready")\n');

    expect(buildPolyglotLifecyclePlan(root).units[0]?.stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'build',
          command: `${nestedAgentPython} -m compileall .`,
        }),
        expect.objectContaining({ stage: 'start', command: `${nestedAgentPython} main.py` }),
      ])
    );
    expect(buildPolyglotLifecyclePlan(root).units[0]?.stages).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: `${nestedAgentPython} -m build` }),
      ])
    );
  });

  it('keeps python -m build only for packaging projects without a main module', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-python-packaging-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'library', 'pyproject.toml'),
      '[build-system]\nrequires = ["setuptools>=68"]\nbuild-backend = "setuptools.build_meta"\n\n[project]\nname = "library"\nversion = "0.1.0"\n'
    );

    expect(buildPolyglotLifecyclePlan(root).units[0]?.stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'build', command: `${siblingPython} -m build` }),
      ])
    );
  });

  it('uses dependency-free unittest unless the Python project proves pytest ownership', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-python-test-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'stdlib', 'pyproject.toml'),
      '[project]\nname = "stdlib-tests"\nversion = "0.1.0"\n'
    );
    await fs.outputFile(path.join(root, 'stdlib', 'tests', 'test_context.py'), 'import unittest\n');
    await fs.outputFile(
      path.join(root, 'pytest-owned', 'pyproject.toml'),
      '[project]\nname = "pytest-owned"\ndependencies = ["pytest==9.1.1"]\n'
    );
    await fs.outputFile(
      path.join(root, 'pytest-owned', 'tests', 'test_context.py'),
      'def test_ok(): pass\n'
    );

    const plan = buildPolyglotLifecyclePlan(root);

    expect(
      plan.units
        .find((unit) => unit.root === 'stdlib')
        ?.stages.find((stage) => stage.stage === 'test')
    ).toMatchObject({ command: `${siblingPython} -m unittest discover -s tests` });
    expect(
      plan.units
        .find((unit) => unit.root === 'pytest-owned')
        ?.stages.find((stage) => stage.stage === 'test')
    ).toMatchObject({ command: `${siblingPython} -m pytest` });
  });

  it('treats a direct .NET test project as the only test execution boundary', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-dotnet-test-lifecycle-'));
    tempDirs.push(root);
    await fs.outputFile(
      path.join(root, 'agents', 'primary', 'Primary.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>\n'
    );
    await fs.outputFile(
      path.join(root, 'agents', 'primary', 'tests', 'Primary.Tests.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup></Project>\n'
    );

    const units = buildPolyglotLifecyclePlan(root).units;
    expect(units.find((unit) => unit.root === 'agents/primary')?.stages).not.toContainEqual(
      expect.objectContaining({ stage: 'test' })
    );
    expect(units.find((unit) => unit.root === 'agents/primary/tests')?.stages).toContainEqual(
      expect.objectContaining({ stage: 'test', command: 'dotnet test Primary.Tests.csproj' })
    );
  });

  it('ignores exact legacy agent-kit shell manifests without hiding authored root units', async () => {
    const pythonRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'workspai-legacy-python-agent-lifecycle-')
    );
    const dotnetRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'workspai-legacy-dotnet-agent-lifecycle-')
    );
    tempDirs.push(pythonRoot, dotnetRoot);

    await fs.outputJson(path.join(pythonRoot, '.workspai', 'project.json'), {
      name: 'apex-app',
      generated_by: 'workspai',
      kit: 'agent.microsoft.python',
    });
    await fs.outputFile(
      path.join(pythonRoot, 'pyproject.toml'),
      '[project]\nname = "apex-app"\nversion = "0.1.0"\nrequires-python = ">=3.10"\ndependencies = []\n\n[tool.uv]\npackage = false\n'
    );
    await fs.outputFile(
      path.join(pythonRoot, 'agents', 'primary', 'pyproject.toml'),
      '[project]\nname = "primary"\nversion = "0.1.0"\n'
    );

    await fs.outputJson(path.join(dotnetRoot, '.workspai', 'project.json'), {
      name: 'radar-app',
      generated_by: 'workspai',
      kit_name: 'agent.microsoft.dotnet',
    });
    await fs.outputFile(
      path.join(dotnetRoot, 'radar-app.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n'
    );
    await fs.outputFile(
      path.join(dotnetRoot, 'agents', 'primary', 'Primary.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>\n'
    );

    expect(buildPolyglotLifecyclePlan(pythonRoot).units.map((unit) => unit.root)).toEqual([
      'agents/primary',
    ]);
    expect(buildPolyglotLifecyclePlan(dotnetRoot).units.map((unit) => unit.root)).toEqual([
      'agents/primary',
    ]);

    await fs.appendFile(
      path.join(pythonRoot, 'pyproject.toml'),
      '\n[project.scripts]\napp = "app:main"\n'
    );
    expect(buildPolyglotLifecyclePlan(pythonRoot).units.map((unit) => unit.root)).toEqual([
      '.',
      'agents/primary',
    ]);
  });
});
