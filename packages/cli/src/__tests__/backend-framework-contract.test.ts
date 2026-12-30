import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  detectBackendFrameworkFromHints,
  detectBackendFrameworkFromProject,
  detectNestedRuntimeCandidatesFromProject,
  detectRuntimeCandidatesFromProject,
  getBackendFrameworkContract,
  normalizeBackendPlatformKey,
  normalizeBackendFrameworkLabel,
  normalizeBackendRuntimeFamily,
} from '../utils/backend-framework-contract';

const tempDirs: string[] = [];

async function createTempProject(name: string): Promise<string> {
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), `rk-backend-contract-${name}-`));
  tempDirs.push(projectPath);
  return projectPath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const target = tempDirs.pop();
    if (target) {
      await fs.remove(target);
    }
  }
});

describe('backend-framework-contract', () => {
  it('normalizes canonical hints from kit, framework, and runtime aliases', () => {
    expect(normalizeBackendFrameworkLabel('gin')).toBe('gogin');
    expect(normalizeBackendFrameworkLabel('Spring Boot')).toBe('springboot');
    expect(normalizeBackendRuntimeFamily('nodejs')).toBe('node');
    expect(normalizeBackendRuntimeFamily('csharp')).toBe('dotnet');
    expect(normalizeBackendRuntimeFamily('c++')).toBe('cpp');
    expect(normalizeBackendRuntimeFamily('clang')).toBe('c');

    expect(detectBackendFrameworkFromHints({ kitName: 'gogin.standard' })).toMatchObject({
      key: 'gogin',
      runtime: 'go',
      importStack: 'go',
      confidence: 'high',
      source: 'kit',
    });

    expect(detectBackendFrameworkFromHints({ framework: 'Spring Boot' })).toMatchObject({
      key: 'springboot',
      runtime: 'java',
      importStack: 'springboot',
      confidence: 'high',
      source: 'framework',
    });

    expect(detectBackendFrameworkFromHints({ runtime: 'csharp' })).toMatchObject({
      key: 'dotnet',
      runtime: 'dotnet',
      importStack: 'dotnet',
      confidence: 'medium',
      source: 'runtime',
    });

    expect(detectBackendFrameworkFromHints({ runtime: 'java' })).toMatchObject({
      key: 'java',
      runtime: 'java',
      importStack: 'unknown',
      confidence: 'medium',
      source: 'runtime',
    });

    expect(detectBackendFrameworkFromHints({ runtime: 'ruby' })).toMatchObject({
      key: 'ruby',
      runtime: 'ruby',
      importStack: 'unknown',
      confidence: 'medium',
      source: 'runtime',
    });

    expect(detectBackendFrameworkFromHints({ runtime: 'rust' })).toMatchObject({
      key: 'rust',
      runtime: 'rust',
      importStack: 'unknown',
      confidence: 'medium',
      source: 'runtime',
    });

    expect(detectBackendFrameworkFromHints({ kitName: 'agent.openai.python' })).toMatchObject({
      key: 'openai-agents',
      runtime: 'python',
      confidence: 'high',
      source: 'kit',
    });
    expect(
      detectBackendFrameworkFromHints({
        kitName: 'agent.openai.typescript',
        runtime: 'node',
      })
    ).toMatchObject({
      key: 'openai-agents',
      runtime: 'node',
      confidence: 'high',
      source: 'kit',
    });
    expect(detectBackendFrameworkFromHints({ kitName: 'agent.google-adk.python' })).toMatchObject({
      key: 'google-adk',
      runtime: 'python',
      confidence: 'high',
      source: 'kit',
    });
    expect(
      detectBackendFrameworkFromHints({
        kitName: 'agent.google-adk.typescript',
        runtime: 'node',
      })
    ).toMatchObject({
      key: 'google-adk',
      runtime: 'node',
      confidence: 'high',
      source: 'kit',
    });
    expect(
      detectBackendFrameworkFromHints({
        kitName: 'gateway.openrouter.typescript',
        runtime: 'node',
        framework: 'openrouter',
      })
    ).toMatchObject({
      key: 'openrouter',
      displayName: 'OpenRouter',
      runtime: 'node',
      confidence: 'high',
      source: 'kit',
    });
    expect(
      detectBackendFrameworkFromHints({
        kitName: 'gateway.openrouter.python',
        runtime: 'python',
      })
    ).toMatchObject({
      key: 'openrouter',
      runtime: 'python',
      confidence: 'high',
      source: 'kit',
    });
  });

  it('detects backend frameworks from project manifests and markers', async () => {
    const gofiberProject = await createTempProject('gofiber');
    await fs.writeFile(
      path.join(gofiberProject, 'go.mod'),
      'module example\n\nrequire github.com/gofiber/fiber/v2 v2.52.4\n'
    );

    const springProject = await createTempProject('springboot');
    await fs.writeFile(
      path.join(springProject, 'pom.xml'),
      '<dependency><groupId>org.springframework.boot</groupId></dependency>'
    );

    const railsProject = await createTempProject('rails');
    await fs.writeFile(path.join(railsProject, 'Gemfile'), 'gem "rails", "~> 7.1.0"\n');

    const dotnetProject = await createTempProject('dotnet');
    await fs.writeFile(
      path.join(dotnetProject, 'Api.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="Microsoft.AspNetCore.OpenApi" /></ItemGroup></Project>'
    );
    const rustProject = await createTempProject('rust');
    await fs.writeFile(path.join(rustProject, 'Cargo.toml'), '[dependencies]\naxum = "0.7"\n');
    const cppProject = await createTempProject('cpp');
    await fs.ensureDir(path.join(cppProject, 'src'));
    await fs.writeFile(path.join(cppProject, 'CMakeLists.txt'), 'project(native_api CXX)\n');
    await fs.writeFile(path.join(cppProject, 'src', 'main.cpp'), 'int main() { return 0; }\n');

    expect(detectBackendFrameworkFromProject(gofiberProject)).toMatchObject({
      key: 'gofiber',
      runtime: 'go',
      importStack: 'go',
      confidence: 'high',
    });
    expect(detectBackendFrameworkFromProject(springProject)).toMatchObject({
      key: 'springboot',
      runtime: 'java',
      importStack: 'springboot',
      confidence: 'high',
    });
    expect(detectBackendFrameworkFromProject(railsProject)).toMatchObject({
      key: 'rails',
      runtime: 'ruby',
      importStack: 'rails',
      confidence: 'high',
    });
    expect(detectBackendFrameworkFromProject(dotnetProject)).toMatchObject({
      key: 'dotnet',
      runtime: 'dotnet',
      importStack: 'dotnet',
      confidence: 'high',
    });
    expect(detectBackendFrameworkFromProject(rustProject)).toMatchObject({
      key: 'axum',
      runtime: 'rust',
      importStack: 'unknown',
      confidence: 'high',
    });
    expect(detectBackendFrameworkFromProject(cppProject)).toMatchObject({
      key: 'cpp',
      runtime: 'cpp',
      importStack: 'unknown',
      confidence: 'high',
      source: 'manifest',
    });
  });

  it('keeps a root C++ build primary when the repository also ships language bindings', async () => {
    const nativePolyglotProject = await createTempProject('native-polyglot');
    await fs.outputFile(
      path.join(nativePolyglotProject, 'CMakeLists.txt'),
      'project(native_polyglot C CXX)\n'
    );
    await fs.outputFile(
      path.join(nativePolyglotProject, 'src', 'core', 'server.cc'),
      'int serve() { return 0; }\n'
    );
    await fs.outputFile(
      path.join(nativePolyglotProject, 'pyproject.toml'),
      '[project]\nname = "native-binding"\n'
    );
    await fs.outputJson(path.join(nativePolyglotProject, 'bindings', 'node', 'package.json'), {
      name: 'native-binding',
    });

    expect(detectBackendFrameworkFromProject(nativePolyglotProject)).toMatchObject({
      key: 'cpp',
      runtime: 'cpp',
      confidence: 'high',
      source: 'manifest',
    });
    expect(detectRuntimeCandidatesFromProject(nativePolyglotProject)).toEqual(['python', 'cpp']);
  });

  it('refreshes managed adoption detection and keeps a root backend stronger than frontend tooling', async () => {
    const managedApplication = await createTempProject('managed-rails-vue');
    await fs.outputFile(
      path.join(managedApplication, 'Gemfile'),
      "source 'https://rubygems.org'\ngem 'rails'\n"
    );
    await fs.outputJson(path.join(managedApplication, 'package.json'), {
      name: 'asset-pipeline',
      dependencies: { vue: '^3.0.0' },
    });

    expect(
      detectBackendFrameworkFromProject(managedApplication, {
        runtime: 'node',
        framework: 'vue',
        kit_name: 'adopted.vue',
        adoption: { managed_by: 'workspai', mode: 'linked' },
      })
    ).toMatchObject({
      key: 'rails',
      runtime: 'ruby',
      confidence: 'high',
      source: 'manifest',
    });
  });

  it('keeps a multi-component native workspace primary over root-level Python tooling', async () => {
    const nativeWorkspace = await createTempProject('native-workspace');
    await fs.outputFile(
      path.join(nativeWorkspace, 'pyproject.toml'),
      '[project]\nname = "repository-tooling"\n'
    );
    for (const component of ['compiler', 'linker', 'runtime']) {
      await fs.outputFile(
        path.join(nativeWorkspace, component, 'CMakeLists.txt'),
        `project(${component} CXX)\n`
      );
      await fs.outputFile(
        path.join(nativeWorkspace, component, 'lib', `${component}.cpp`),
        `int ${component}_entry() { return 0; }\n`
      );
    }

    expect(detectBackendFrameworkFromProject(nativeWorkspace)).toMatchObject({
      key: 'cpp',
      runtime: 'cpp',
      confidence: 'high',
      source: 'manifest',
    });
  });

  it('keeps an explicit Cargo default workspace primary over Node binding tooling', async () => {
    const rustWorkspace = await createTempProject('rust-workspace-bindings');
    await fs.outputFile(
      path.join(rustWorkspace, 'Cargo.toml'),
      '[workspace]\nmembers = ["crates/core"]\ndefault-members = ["crates/core"]\n'
    );
    await fs.outputFile(
      path.join(rustWorkspace, 'crates', 'core', 'Cargo.toml'),
      '[package]\nname = "core"\nversion = "1.0.0"\n'
    );
    await fs.outputJson(path.join(rustWorkspace, 'package.json'), {
      name: 'binding-tooling',
      private: true,
      scripts: { typecheck: 'tsc --noEmit' },
    });

    expect(detectBackendFrameworkFromProject(rustWorkspace)).toMatchObject({
      key: 'rust',
      runtime: 'rust',
      confidence: 'high',
      source: 'manifest',
    });
    expect(detectRuntimeCandidatesFromProject(rustWorkspace)).toEqual(['rust', 'node']);
  });

  it('keeps runtime candidate detection broad for polyglot backends', async () => {
    const polyglotProject = await createTempProject('polyglot');
    await fs.writeFile(
      path.join(polyglotProject, 'package.json'),
      '{"dependencies":{"express":"^4.0.0"}}'
    );
    await fs.writeFile(path.join(polyglotProject, 'go.mod'), 'module example\n');
    await fs.writeFile(path.join(polyglotProject, 'pom.xml'), '<project></project>');
    await fs.writeFile(path.join(polyglotProject, 'Cargo.toml'), '[package]\nname = "core"\n');

    expect(detectRuntimeCandidatesFromProject(polyglotProject)).toEqual([
      'go',
      'rust',
      'java',
      'node',
    ]);
  });

  it('does not classify a private workspace root from fixture-only framework devDependencies', async () => {
    const workspace = await createTempProject('node-workspace-tooling');
    await fs.writeJson(path.join(workspace, 'package.json'), {
      name: 'framework-monorepo',
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { express: '^5.0.0', next: 'latest' },
      scripts: { build: 'turbo build' },
    });

    expect(detectBackendFrameworkFromProject(workspace)).toMatchObject({
      key: 'node',
      runtime: 'node',
      confidence: 'medium',
      source: 'marker',
    });
  });

  it('reports both Node and Rust runtime surfaces for a Tauri project', async () => {
    const tauriProject = await createTempProject('tauri-runtimes');
    await fs.writeJson(path.join(tauriProject, 'package.json'), {
      dependencies: { '@tauri-apps/api': 'latest' },
    });
    await fs.ensureDir(path.join(tauriProject, 'src-tauri'));
    await fs.writeFile(
      path.join(tauriProject, 'src-tauri', 'Cargo.toml'),
      '[package]\nname = "desktop"\n'
    );

    expect(detectRuntimeCandidatesFromProject(tauriProject)).toEqual(['rust', 'node']);
  });

  it('discovers bounded nested runtime manifests in an adopted polyglot repository', async () => {
    const monorepo = await createTempProject('nested-polyglot');
    await fs.outputFile(path.join(monorepo, 'services', 'checkout', 'go.mod'), 'module checkout\n');
    await fs.outputJson(path.join(monorepo, 'services', 'frontend', 'package.json'), {
      name: 'frontend',
    });
    await fs.outputFile(
      path.join(monorepo, 'services', 'recommendation', 'requirements.txt'),
      'flask\n'
    );
    await fs.outputFile(
      path.join(monorepo, 'services', 'cart', 'cart.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n'
    );
    await fs.outputFile(
      path.join(monorepo, 'node_modules', 'ignored', 'Cargo.toml'),
      '[package]\nname = "ignored"\n'
    );
    await fs.outputFile(
      path.join(monorepo, 'tests', 'fixtures', 'bun-project', 'bun.lock'),
      '{"lockfileVersion": 1}\n'
    );
    await fs.outputJson(path.join(monorepo, 'tests', 'specs', 'node-project', 'package.json'), {
      name: 'fixture-only',
    });

    expect(detectNestedRuntimeCandidatesFromProject(monorepo)).toEqual([
      'go',
      'dotnet',
      'node',
      'python',
    ]);
  });

  it('promotes a homogeneous manifest-free monorepo to its nested runtime', async () => {
    const monorepo = await createTempProject('nested-python-monorepo');
    await fs.outputFile(
      path.join(monorepo, 'libs', 'core', 'pyproject.toml'),
      '[project]\nname = "core"\n'
    );
    await fs.outputFile(
      path.join(monorepo, 'libs', 'plugins', 'pyproject.toml'),
      '[project]\nname = "plugins"\n'
    );

    expect(detectRuntimeCandidatesFromProject(monorepo)).toEqual([]);
    expect(detectNestedRuntimeCandidatesFromProject(monorepo)).toEqual(['python']);
    expect(detectBackendFrameworkFromProject(monorepo)).toMatchObject({
      key: 'python',
      runtime: 'python',
      importStack: 'unknown',
      confidence: 'medium',
      source: 'runtime',
    });
  });

  it('keeps a supplemental Bun tool runner distinct from the Node project runtime', async () => {
    const monorepo = await createTempProject('node-bun-tool-runner');
    await fs.outputJson(path.join(monorepo, 'package.json'), {
      name: 'node-bun-tool-runner',
      packageManager: 'pnpm@10.33.0',
    });
    await fs.outputFile(path.join(monorepo, '.bunfig.toml'), '[install.lockfile]\nsave = false\n');

    expect(detectRuntimeCandidatesFromProject(monorepo)).toEqual(['node', 'bun']);
    expect(detectNestedRuntimeCandidatesFromProject(monorepo)).toEqual(['node', 'bun']);
  });

  it('uses the Bun workspace declaration for its members and omits separately managed projects', async () => {
    const root = await createTempProject('bun-workspace-declared-manager');
    await fs.outputJson(path.join(root, 'package.json'), {
      name: 'workspace',
      packageManager: 'bun@1.2.0',
      workspaces: ['apps/*'],
    });
    await fs.outputJson(path.join(root, 'apps/site/package.json'), {
      name: 'site',
      scripts: { test: 'bun test' },
    });
    await fs.outputJson(path.join(root, 'apps/other/.workspai/project.json'), {
      name: 'other',
    });
    await fs.outputFile(path.join(root, 'apps/other/go.mod'), 'module example.net/other');
    expect(detectNestedRuntimeCandidatesFromProject(root)).toEqual(['bun']);
    expect(detectBackendFrameworkFromProject(root)).toMatchObject({ runtime: 'bun' });
  });

  it('pins unknown normalization and returns immutable public descriptors', () => {
    expect(normalizeBackendPlatformKey(undefined)).toBe('unknown');
    expect(normalizeBackendPlatformKey('  Vue.JS  ')).toBe('vue');
    expect(normalizeBackendRuntimeFamily('not-a-runtime')).toBe('unknown');
    expect(getBackendFrameworkContract('fastapi')).toEqual({
      key: 'fastapi',
      runtime: 'python',
      displayName: 'FastAPI',
      supportTier: 'first-class',
      importStack: 'fastapi',
    });
    expect(getBackendFrameworkContract('invalid' as never).key).toBe('unknown');
    expect(detectBackendFrameworkFromHints({})).toMatchObject({
      key: 'unknown',
      confidence: 'low',
      source: 'unknown',
    });
  });

  it.each([
    ['nestjs', 'package.json', '{"dependencies":{"@nestjs/core":"latest"}}', 'nestjs'],
    ['nestjs-script', 'package.json', '{"scripts":{"dev":"nest start --watch"}}', 'nestjs'],
    ['express', 'package.json', '{"dependencies":{"express":"latest"}}', 'express'],
    ['fastify', 'package.json', '{"dependencies":{"fastify":"latest"}}', 'fastify'],
    ['koa', 'package.json', '{"dependencies":{"koa":"latest"}}', 'koa'],
    [
      'tauri',
      'package.json',
      '{"dependencies":{"@tauri-apps/api":"latest"},"devDependencies":{"@tauri-apps/cli":"latest"}}',
      'tauri',
    ],
    [
      'electron',
      'package.json',
      '{"devDependencies":{"electron":"latest","@electron-forge/cli":"latest"}}',
      'electron',
    ],
    [
      'vscode-extension',
      'package.json',
      '{"engines":{"vscode":"^1.90.0"},"activationEvents":[],"contributes":{"commands":[]}}',
      'vscode-extension',
    ],
    ['node-generic', 'package.json', '{"name":"node-app"}', 'node'],
    ['fastapi', 'requirements.txt', 'fastapi==1.0', 'fastapi'],
    ['django', 'pyproject.toml', '[project]\ndependencies = ["django"]', 'django'],
    ['flask', 'requirements.in', 'Flask', 'flask'],
    ['python-generic', 'requirements.txt', 'requests', 'python'],
    ['gogin', 'go.mod', 'require github.com/gin-gonic/gin v1', 'gogin'],
    ['echo', 'go.mod', 'require github.com/labstack/echo/v4 v4', 'echo'],
    ['go-generic', 'go.mod', 'module example', 'go'],
    ['java-generic', 'build.gradle', 'plugins { id "java" }', 'java'],
    ['laravel', 'composer.json', '{"require":{"laravel/framework":"*"}}', 'laravel'],
    ['symfony', 'composer.json', '{"require":{"symfony/console":"*"}}', 'symfony'],
    ['php-generic', 'composer.json', '{"require":{}}', 'php'],
    ['sinatra', 'Gemfile', "gem 'sinatra'", 'sinatra'],
    ['ruby-generic', 'Gemfile', "gem 'rake'", 'ruby'],
    ['actix', 'Cargo.toml', '[dependencies]\nactix-web = "4"', 'actix'],
    ['rocket', 'Cargo.toml', '[dependencies]\nrocket = "0.5"', 'rocket'],
    ['rust-generic', 'Cargo.toml', '[package]\nname="x"', 'rust'],
    ['phoenix', 'mix.exs', '{:phoenix, "~> 1.7"}', 'phoenix'],
    ['elixir-generic', 'mix.exs', 'defmodule App.MixProject', 'elixir'],
  ])('detects %s from %s content', async (name, fileName, content, expectedKey) => {
    const project = await createTempProject(name);
    await fs.writeFile(path.join(project, fileName), content);
    expect(detectBackendFrameworkFromProject(project).key).toBe(expectedKey);
  });

  it('does not infer Python frameworks from prose or comments in dependency manifests', async () => {
    const project = await createTempProject('python-comment-only-framework');
    await fs.writeFile(
      path.join(project, 'pyproject.toml'),
      [
        '[project]',
        'name = "crewai-workspace"',
        'dependencies = ["crewai"]',
        '',
        '# FastAPI is used transitively by another package.',
        '[tool.ruff]',
        'extend-exclude = ["fastapi_examples"]',
        '',
      ].join('\n')
    );
    await fs.writeFile(
      path.join(project, 'requirements.txt'),
      '# fastapi is present only as a transitive dependency\ncrewai>=1.0\n'
    );

    expect(detectBackendFrameworkFromProject(project)).toMatchObject({
      key: 'python',
      runtime: 'python',
      source: 'marker',
    });
  });

  it.each([
    ['pyproject', 'pyproject.toml', '[project]\ndependencies = ["FastAPI[standard]>=0.1"]\n'],
    [
      'poetry',
      'pyproject.toml',
      '[tool.poetry.dependencies]\npython = "^3.11"\nfastapi = { version = "^0.1" }\n',
    ],
    ['requirements', 'requirements.txt', 'FastAPI[standard]>=0.1; python_version >= "3.11"\n'],
  ])('detects a declared FastAPI dependency in %s', async (_name, fileName, content) => {
    const project = await createTempProject(`python-fastapi-${_name}`);
    await fs.writeFile(path.join(project, fileName), content);

    expect(detectBackendFrameworkFromProject(project)).toMatchObject({
      key: 'fastapi',
      runtime: 'python',
      confidence: 'high',
      source: 'manifest',
    });
  });

  it.each([
    ['[workspace]\nmembers = ["crates/*"]\n[workspace.dependencies]\naxum = "0.8"', 'rust'],
    [
      '[package]\nname = "axum-helper"\n# rocket and actix-web are examples\n[dev-dependencies]\naxum = "0.8"',
      'rust',
    ],
    ['[build-dependencies]\nrocket = "0.5"', 'rust'],
    ['[dependencies]\naxum = { workspace = true }', 'axum'],
    ['[dependencies]\nhttp = { package = "axum", version = "0.8" }', 'axum'],
    ['[dependencies]\naxum = { package = "hyper", version = "1" }', 'rust'],
    ['[dependencies.axum]\npackage = "hyper"\nversion = "1"', 'rust'],
    ['[dependencies]\nhttp = "1" # package = "axum"', 'rust'],
    ['[target.\'cfg(unix)\'.dependencies]\nrocket = "0.5"', 'rocket'],
    ['[dependencies.http]\npackage = "actix-web"\nversion = "4"', 'actix'],
  ])('separates Cargo dependency usage from catalogs and tooling: %s', async (manifest, key) => {
    const project = await createTempProject('cargo-scope');
    await fs.writeFile(path.join(project, 'Cargo.toml'), manifest);
    expect(detectBackendFrameworkFromProject(project).key).toBe(key);
  });

  it('treats an authored Go module as authoritative runtime evidence', async () => {
    const project = await createTempProject('go-module-confidence');
    await fs.writeFile(path.join(project, 'go.mod'), 'module example.com/service\n\ngo 1.24\n');

    expect(detectBackendFrameworkFromProject(project)).toMatchObject({
      key: 'go',
      runtime: 'go',
      confidence: 'high',
      source: 'manifest',
    });
  });

  it('detects a gemspec-only Ruby library boundary', async () => {
    const project = await createTempProject('ruby-gem');
    await fs.writeFile(
      path.join(project, 'example.gemspec'),
      'Gem::Specification.new { |spec| spec.name = "example" }\n'
    );

    expect(detectRuntimeCandidatesFromProject(project)).toEqual(['ruby']);
    expect(detectBackendFrameworkFromProject(project)).toMatchObject({
      key: 'ruby',
      runtime: 'ruby',
      confidence: 'medium',
      source: 'marker',
    });
  });

  it.each([
    ['clojure', 'deps.edn', '{}'],
    ['scala', 'build.sbt', 'scalaVersion := "3"'],
    ['deno', 'deno.json', '{}'],
    ['bun', 'bun.lock', 'lockfileVersion = 1'],
    ['c', 'main.c', 'int main(void) { return 0; }'],
  ])('detects marker-only %s projects', async (expectedKey, fileName, content) => {
    const project = await createTempProject(expectedKey);
    await fs.writeFile(path.join(project, fileName), content);
    expect(detectBackendFrameworkFromProject(project).key).toBe(expectedKey);
  });

  it('detects Kotlin source and generic .NET projects through recursive suffix discovery', async () => {
    const kotlin = await createTempProject('kotlin');
    await fs.ensureDir(path.join(kotlin, 'src', 'main'));
    await fs.writeFile(path.join(kotlin, 'src', 'main', 'App.kt'), 'fun main() {}');
    expect(detectBackendFrameworkFromProject(kotlin).key).toBe('kotlin');

    const dotnet = await createTempProject('dotnet-generic');
    await fs.ensureDir(path.join(dotnet, 'src'));
    await fs.writeFile(
      path.join(dotnet, 'src', 'Api.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk" />'
    );
    expect(detectBackendFrameworkFromProject(dotnet)).toMatchObject({
      key: 'dotnet',
      confidence: 'medium',
    });
  });

  it('prefers specific compatible runtimes over their host runtime markers', async () => {
    const bun = await createTempProject('bun-with-package');
    await fs.writeFile(path.join(bun, 'package.json'), '{"name":"bun-app"}');
    await fs.writeFile(path.join(bun, 'bun.lock'), 'lockfileVersion = 1');
    expect(detectBackendFrameworkFromProject(bun)).toMatchObject({
      key: 'bun',
      runtime: 'bun',
    });

    const kotlin = await createTempProject('kotlin-with-gradle');
    await fs.ensureDir(path.join(kotlin, 'src', 'main', 'kotlin'));
    await fs.writeFile(
      path.join(kotlin, 'build.gradle.kts'),
      'plugins { kotlin("jvm") version "2.0.21" }'
    );
    await fs.writeFile(path.join(kotlin, 'src', 'main', 'kotlin', 'Main.kt'), 'fun main() {}');
    expect(detectBackendFrameworkFromProject(kotlin)).toMatchObject({
      key: 'kotlin',
      runtime: 'kotlin',
    });
  });

  it('does not classify a pure C build contract as C++', async () => {
    const c = await createTempProject('pure-c');
    await fs.ensureDir(path.join(c, 'src'));
    await fs.writeFile(path.join(c, 'CMakeLists.txt'), 'project(native_api C)');
    await fs.writeFile(path.join(c, 'src', 'main.c'), 'int main(void) { return 0; }');
    expect(detectBackendFrameworkFromProject(c)).toMatchObject({
      key: 'c',
      runtime: 'c',
    });
  });

  it('prefers explicit project metadata over conflicting on-disk signals', async () => {
    const project = await createTempProject('hint-priority');
    await fs.writeFile(path.join(project, 'package.json'), '{"dependencies":{"express":"*"}}');
    expect(
      detectBackendFrameworkFromProject(project, { kit_name: 'fastapi.standard' })
    ).toMatchObject({
      key: 'fastapi',
      source: 'kit',
      confidence: 'high',
    });
    expect(detectBackendFrameworkFromProject(project, { framework: 'django' })).toMatchObject({
      key: 'django',
      source: 'framework',
    });
  });

  it('returns unknown for empty and unreadable project roots', async () => {
    const empty = await createTempProject('empty');
    expect(detectRuntimeCandidatesFromProject(path.join(empty, 'missing'))).toEqual([]);
    expect(detectBackendFrameworkFromProject(empty).key).toBe('unknown');
  });
});
