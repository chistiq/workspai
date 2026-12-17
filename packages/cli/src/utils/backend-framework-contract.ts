import fs from 'fs';
import path from 'path';
import { parse as parseToml } from 'smol-toml';
import { isPythonVirtualEnvironmentDirectory } from './workspace-scan-policy.js';

import { detectFrontendFrameworkFromProject } from './frontend-framework-contract.js';
import { bunMarkers, detectNodeRuntime, hasBunMarkers } from './node-package-manager.js';
import {
  findNodeWorkspaceOwner,
  nodeWorkspaceBoundaries,
} from './manifest-workspace-boundaries.js';
import { hasProjectBoundaryMarker } from './scoped-project-path.js';

export type BackendConfidence = 'high' | 'medium' | 'low';
export type BackendSupportTier = 'first-class' | 'extended' | 'observed';
export type BackendRuntimeFamily =
  | 'python'
  | 'node'
  | 'go'
  | 'java'
  | 'php'
  | 'ruby'
  | 'dotnet'
  | 'rust'
  | 'elixir'
  | 'clojure'
  | 'scala'
  | 'kotlin'
  | 'deno'
  | 'bun'
  | 'c'
  | 'cpp'
  | 'unknown';

export type BackendPlatformKey =
  | 'microsoft-agent-framework'
  | 'openai-agents'
  | 'google-adk'
  | 'openrouter'
  | 'fastapi'
  | 'django'
  | 'flask'
  | 'python'
  | 'nestjs'
  | 'nextjs'
  | 'remix'
  | 'nuxt'
  | 'react'
  | 'vite'
  | 'vue'
  | 'sveltekit'
  | 'svelte'
  | 'angular'
  | 'astro'
  | 'solid'
  | 'express'
  | 'fastify'
  | 'koa'
  | 'node'
  | 'gofiber'
  | 'gogin'
  | 'echo'
  | 'go'
  | 'springboot'
  | 'java'
  | 'laravel'
  | 'symfony'
  | 'php'
  | 'rails'
  | 'sinatra'
  | 'ruby'
  | 'dotnet'
  | 'actix'
  | 'axum'
  | 'rocket'
  | 'rust'
  | 'phoenix'
  | 'elixir'
  | 'clojure'
  | 'scala'
  | 'kotlin'
  | 'deno'
  | 'bun'
  | 'tauri'
  | 'electron'
  | 'vscode-extension'
  | 'c'
  | 'cpp'
  | 'unknown';

export type BackendImportStack =
  | 'fastapi'
  | 'django'
  | 'flask'
  | 'nestjs'
  | 'nextjs'
  | 'remix'
  | 'nuxt'
  | 'react'
  | 'vite'
  | 'vue'
  | 'sveltekit'
  | 'svelte'
  | 'angular'
  | 'astro'
  | 'solid'
  | 'express'
  | 'koa'
  | 'go'
  | 'springboot'
  | 'rails'
  | 'dotnet'
  | 'unknown';

export interface BackendFrameworkContract {
  key: BackendPlatformKey;
  runtime: BackendRuntimeFamily;
  displayName: string;
  supportTier: BackendSupportTier;
  importStack: BackendImportStack;
}

export interface BackendFrameworkDetection extends BackendFrameworkContract {
  confidence: BackendConfidence;
  source: 'kit' | 'framework' | 'runtime' | 'manifest' | 'marker' | 'unknown';
}

type BackendContractDescriptor = BackendFrameworkContract & {
  aliases: string[];
  kitPrefixes?: string[];
};

const BACKEND_CONTRACTS: Record<BackendPlatformKey, BackendContractDescriptor> = {
  'microsoft-agent-framework': {
    key: 'microsoft-agent-framework',
    // The authored runtime hint overrides this default because Microsoft
    // Agent Framework has equally governed Python and .NET adapters.
    runtime: 'python',
    displayName: 'Microsoft Agent Framework',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['microsoft-agent-framework', 'microsoft agent framework'],
    kitPrefixes: ['agent.microsoft'],
  },
  'openai-agents': {
    key: 'openai-agents',
    runtime: 'python',
    displayName: 'OpenAI Agents SDK',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['openai-agents', 'openai agents', 'openai agents sdk'],
    kitPrefixes: ['agent.openai'],
  },
  'google-adk': {
    key: 'google-adk',
    runtime: 'python',
    displayName: 'Google Agent Development Kit',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['google-adk', 'google adk', 'google agent development kit', 'adk'],
    kitPrefixes: ['agent.google-adk', 'agent.google.'],
  },
  openrouter: {
    key: 'openrouter',
    runtime: 'node',
    displayName: 'OpenRouter',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['openrouter'],
    kitPrefixes: ['gateway.openrouter'],
  },
  fastapi: {
    key: 'fastapi',
    runtime: 'python',
    displayName: 'FastAPI',
    supportTier: 'first-class',
    importStack: 'fastapi',
    aliases: ['fastapi'],
    kitPrefixes: ['fastapi'],
  },
  django: {
    key: 'django',
    runtime: 'python',
    displayName: 'Django',
    supportTier: 'extended',
    importStack: 'django',
    aliases: ['django'],
  },
  flask: {
    key: 'flask',
    runtime: 'python',
    displayName: 'Flask',
    supportTier: 'extended',
    importStack: 'flask',
    aliases: ['flask'],
  },
  python: {
    key: 'python',
    runtime: 'python',
    displayName: 'Python',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['python'],
  },
  nestjs: {
    key: 'nestjs',
    runtime: 'node',
    displayName: 'NestJS',
    supportTier: 'first-class',
    importStack: 'nestjs',
    aliases: ['nestjs', 'nest'],
    kitPrefixes: ['nestjs'],
  },
  nextjs: {
    key: 'nextjs',
    runtime: 'node',
    displayName: 'Next.js',
    supportTier: 'extended',
    importStack: 'nextjs',
    aliases: ['nextjs', 'next.js', 'next'],
  },
  remix: {
    key: 'remix',
    runtime: 'node',
    displayName: 'Remix',
    supportTier: 'extended',
    importStack: 'remix',
    aliases: ['remix'],
  },
  nuxt: {
    key: 'nuxt',
    runtime: 'node',
    displayName: 'Nuxt',
    supportTier: 'extended',
    importStack: 'nuxt',
    aliases: ['nuxt', 'nuxtjs', 'nuxt.js'],
  },
  react: {
    key: 'react',
    runtime: 'node',
    displayName: 'React',
    supportTier: 'extended',
    importStack: 'react',
    aliases: ['react'],
  },
  vite: {
    key: 'vite',
    runtime: 'node',
    displayName: 'Vite',
    supportTier: 'extended',
    importStack: 'vite',
    aliases: ['vite'],
  },
  vue: {
    key: 'vue',
    runtime: 'node',
    displayName: 'Vue',
    supportTier: 'extended',
    importStack: 'vue',
    aliases: ['vue', 'vuejs', 'vue.js'],
  },
  sveltekit: {
    key: 'sveltekit',
    runtime: 'node',
    displayName: 'SvelteKit',
    supportTier: 'extended',
    importStack: 'sveltekit',
    aliases: ['sveltekit', 'svelte-kit'],
  },
  svelte: {
    key: 'svelte',
    runtime: 'node',
    displayName: 'Svelte',
    supportTier: 'extended',
    importStack: 'svelte',
    aliases: ['svelte'],
  },
  angular: {
    key: 'angular',
    runtime: 'node',
    displayName: 'Angular',
    supportTier: 'extended',
    importStack: 'angular',
    aliases: ['angular', '@angular/core'],
  },
  astro: {
    key: 'astro',
    runtime: 'node',
    displayName: 'Astro',
    supportTier: 'extended',
    importStack: 'astro',
    aliases: ['astro'],
  },
  solid: {
    key: 'solid',
    runtime: 'node',
    displayName: 'Solid',
    supportTier: 'extended',
    importStack: 'solid',
    aliases: ['solid', 'solidjs', 'solid-js'],
  },
  express: {
    key: 'express',
    runtime: 'node',
    displayName: 'Express',
    supportTier: 'extended',
    importStack: 'express',
    aliases: ['express'],
  },
  fastify: {
    key: 'fastify',
    runtime: 'node',
    displayName: 'Fastify',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['fastify'],
  },
  koa: {
    key: 'koa',
    runtime: 'node',
    displayName: 'Koa',
    supportTier: 'extended',
    importStack: 'koa',
    aliases: ['koa'],
  },
  node: {
    key: 'node',
    runtime: 'node',
    displayName: 'Node.js',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['node', 'nodejs', 'typescript', 'javascript'],
  },
  gofiber: {
    key: 'gofiber',
    runtime: 'go',
    displayName: 'Go/Fiber',
    supportTier: 'extended',
    importStack: 'go',
    aliases: ['gofiber', 'fiber', 'go-fiber', 'go/fiber'],
    kitPrefixes: ['gofiber'],
  },
  gogin: {
    key: 'gogin',
    runtime: 'go',
    displayName: 'Go/Gin',
    supportTier: 'extended',
    importStack: 'go',
    aliases: ['gogin', 'gin', 'go-gin', 'go/gin'],
    kitPrefixes: ['gogin'],
  },
  echo: {
    key: 'echo',
    runtime: 'go',
    displayName: 'Echo',
    supportTier: 'extended',
    importStack: 'go',
    aliases: ['echo'],
  },
  go: {
    key: 'go',
    runtime: 'go',
    displayName: 'Go',
    supportTier: 'observed',
    importStack: 'go',
    aliases: ['go', 'golang'],
    kitPrefixes: ['go'],
  },
  springboot: {
    key: 'springboot',
    runtime: 'java',
    displayName: 'Spring Boot',
    supportTier: 'extended',
    importStack: 'springboot',
    aliases: ['springboot', 'spring', 'spring-boot'],
    kitPrefixes: ['springboot'],
  },
  java: {
    key: 'java',
    runtime: 'java',
    displayName: 'Java',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['java'],
  },
  laravel: {
    key: 'laravel',
    runtime: 'php',
    displayName: 'Laravel',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['laravel'],
  },
  symfony: {
    key: 'symfony',
    runtime: 'php',
    displayName: 'Symfony',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['symfony'],
  },
  php: {
    key: 'php',
    runtime: 'php',
    displayName: 'PHP',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['php'],
  },
  rails: {
    key: 'rails',
    runtime: 'ruby',
    displayName: 'Ruby on Rails',
    supportTier: 'extended',
    importStack: 'rails',
    aliases: ['rails', 'ruby-on-rails', 'ruby on rails'],
  },
  sinatra: {
    key: 'sinatra',
    runtime: 'ruby',
    displayName: 'Sinatra',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['sinatra'],
  },
  ruby: {
    key: 'ruby',
    runtime: 'ruby',
    displayName: 'Ruby',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['ruby'],
  },
  dotnet: {
    key: 'dotnet',
    runtime: 'dotnet',
    displayName: 'ASP.NET Core',
    supportTier: 'extended',
    importStack: 'dotnet',
    aliases: ['dotnet', 'asp.net', 'aspnet', 'asp.net core', 'csharp', 'c#'],
    kitPrefixes: ['dotnet', 'aspnet', 'aspnetcore'],
  },
  actix: {
    key: 'actix',
    runtime: 'rust',
    displayName: 'Actix-web',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['actix', 'actix-web'],
  },
  axum: {
    key: 'axum',
    runtime: 'rust',
    displayName: 'Axum',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['axum'],
  },
  rocket: {
    key: 'rocket',
    runtime: 'rust',
    displayName: 'Rocket',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['rocket'],
  },
  rust: {
    key: 'rust',
    runtime: 'rust',
    displayName: 'Rust',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['rust'],
  },
  phoenix: {
    key: 'phoenix',
    runtime: 'elixir',
    displayName: 'Phoenix',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['phoenix'],
  },
  elixir: {
    key: 'elixir',
    runtime: 'elixir',
    displayName: 'Elixir',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['elixir'],
  },
  clojure: {
    key: 'clojure',
    runtime: 'clojure',
    displayName: 'Clojure',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['clojure'],
  },
  scala: {
    key: 'scala',
    runtime: 'scala',
    displayName: 'Scala',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['scala'],
  },
  kotlin: {
    key: 'kotlin',
    runtime: 'kotlin',
    displayName: 'Kotlin',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['kotlin'],
  },
  deno: {
    key: 'deno',
    runtime: 'deno',
    displayName: 'Deno',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['deno'],
  },
  bun: {
    key: 'bun',
    runtime: 'bun',
    displayName: 'Bun',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['bun'],
  },
  tauri: {
    key: 'tauri',
    runtime: 'node',
    displayName: 'Tauri',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['tauri', 'tauri-app'],
    kitPrefixes: ['desktop.tauri'],
  },
  electron: {
    key: 'electron',
    runtime: 'node',
    displayName: 'Electron',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['electron', 'electron-forge'],
    kitPrefixes: ['desktop.electron'],
  },
  'vscode-extension': {
    key: 'vscode-extension',
    runtime: 'node',
    displayName: 'VS Code Extension',
    supportTier: 'extended',
    importStack: 'unknown',
    aliases: ['vscode-extension', 'visual-studio-code-extension'],
    kitPrefixes: ['extension.vscode'],
  },
  c: {
    key: 'c',
    runtime: 'c',
    displayName: 'C',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['c', 'clang', 'gcc'],
  },
  cpp: {
    key: 'cpp',
    runtime: 'cpp',
    displayName: 'C++',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['cpp', 'c++', 'cplusplus', 'cc', 'clang++', 'g++'],
  },
  unknown: {
    key: 'unknown',
    runtime: 'unknown',
    displayName: 'Unknown',
    supportTier: 'observed',
    importStack: 'unknown',
    aliases: ['unknown'],
  },
};

const ALIAS_TO_KEY = new Map<string, BackendPlatformKey>();
for (const descriptor of Object.values(BACKEND_CONTRACTS)) {
  for (const alias of descriptor.aliases) {
    ALIAS_TO_KEY.set(alias, descriptor.key);
  }
}

function buildDetection(
  key: BackendPlatformKey,
  confidence: BackendConfidence,
  source: BackendFrameworkDetection['source']
): BackendFrameworkDetection {
  const descriptor = BACKEND_CONTRACTS[key] ?? BACKEND_CONTRACTS.unknown;
  return {
    key: descriptor.key,
    runtime: descriptor.runtime,
    displayName: descriptor.displayName,
    supportTier: descriptor.supportTier,
    importStack: descriptor.importStack,
    confidence,
    source,
  };
}

function normalizeLabel(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-');
}

function readTextIfExists(filePath: string): string {
  try {
    if (!fs.existsSync(filePath)) {
      return '';
    }
    return fs.readFileSync(filePath, 'utf8').toLowerCase();
  } catch {
    return '';
  }
}

function readJsonIfExists(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const NESTED_RUNTIME_DISCOVERY_IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.workspai',
  '.rapidkit',
  '.venv',
  'venv',
  'node_modules',
  'vendor',
  'dist',
  'build',
  'target',
  'coverage',
  '.next',
  '.cache',
  'test',
  'tests',
  'spec',
  'specs',
  'testdata',
  'fixtures',
  '__fixtures__',
]);

function listFilesRecursive(dirPath: string, maxDepth: number): string[] {
  if (maxDepth < 0 || !fs.existsSync(dirPath)) {
    return [];
  }

  const results: string[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    const nextPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(nextPath, maxDepth - 1));
    } else {
      results.push(nextPath);
    }
  }

  return results;
}

function listNestedRuntimeFiles(dirPath: string, maxDepth: number): string[] {
  if (maxDepth < 0 || !fs.existsSync(dirPath)) {
    return [];
  }

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: string[] = [];
  for (const entry of entries) {
    const nextPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (
        NESTED_RUNTIME_DISCOVERY_IGNORED_DIRECTORIES.has(entry.name) ||
        isPythonVirtualEnvironmentDirectory(entry.name) ||
        hasProjectBoundaryMarker(nextPath)
      ) {
        continue;
      }
      results.push(...listNestedRuntimeFiles(nextPath, maxDepth - 1));
    } else if (entry.isFile()) {
      results.push(nextPath);
    }
  }
  return results;
}

function hasFileWithSuffix(projectPath: string, suffix: string, maxDepth = 2): boolean {
  return listFilesRecursive(projectPath, maxDepth).some((candidatePath) =>
    candidatePath.toLowerCase().endsWith(suffix.toLowerCase())
  );
}

/**
 * Detects a native monorepo whose project boundary is an aggregation of
 * independently buildable CMake/Meson components. Requiring three direct
 * component manifests keeps ordinary applications with one or two optional
 * native extensions from displacing their authored primary runtime.
 */
export function hasNativeWorkspaceTopology(projectPath: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectPath, { withFileTypes: true });
  } catch {
    return false;
  }

  let nativeComponents = 0;
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      NESTED_RUNTIME_DISCOVERY_IGNORED_DIRECTORIES.has(entry.name) ||
      isPythonVirtualEnvironmentDirectory(entry.name)
    ) {
      continue;
    }
    const componentRoot = path.join(projectPath, entry.name);
    if (
      fs.existsSync(path.join(componentRoot, 'CMakeLists.txt')) ||
      fs.existsSync(path.join(componentRoot, 'meson.build'))
    ) {
      nativeComponents += 1;
      if (nativeComponents >= 3) return true;
    }
  }
  return false;
}

function findFilesWithSuffix(projectPath: string, suffix: string, maxDepth = 2): string[] {
  return listFilesRecursive(projectPath, maxDepth).filter((candidatePath) =>
    candidatePath.toLowerCase().endsWith(suffix.toLowerCase())
  );
}

function findByKitName(kitName: string | undefined): BackendPlatformKey {
  const normalizedKit = normalizeLabel(kitName ?? '');
  if (!normalizedKit) {
    return 'unknown';
  }

  for (const descriptor of Object.values(BACKEND_CONTRACTS)) {
    if (descriptor.kitPrefixes?.some((prefix) => normalizedKit.startsWith(prefix))) {
      return descriptor.key;
    }
  }

  return 'unknown';
}

export function normalizeBackendPlatformKey(raw: string | undefined | null): BackendPlatformKey {
  if (!raw) {
    return 'unknown';
  }

  return ALIAS_TO_KEY.get(normalizeLabel(raw)) ?? 'unknown';
}

export function normalizeBackendFrameworkLabel(raw: string | undefined | null): BackendPlatformKey {
  return normalizeBackendPlatformKey(raw);
}

export function normalizeBackendRuntimeFamily(
  raw: string | undefined | null
): BackendRuntimeFamily {
  const key = normalizeBackendPlatformKey(raw);
  if (key !== 'unknown') {
    return BACKEND_CONTRACTS[key].runtime;
  }

  return 'unknown';
}

export function getBackendFrameworkContract(key: BackendPlatformKey): BackendFrameworkContract {
  const descriptor = BACKEND_CONTRACTS[key] ?? BACKEND_CONTRACTS.unknown;
  return {
    key: descriptor.key,
    runtime: descriptor.runtime,
    displayName: descriptor.displayName,
    supportTier: descriptor.supportTier,
    importStack: descriptor.importStack,
  };
}

export function isAgentFrameworkPlatformKey(key: BackendPlatformKey): boolean {
  return key === 'microsoft-agent-framework' || key === 'openai-agents' || key === 'google-adk';
}

function preservesAuthoredRuntime(key: BackendPlatformKey): boolean {
  return isAgentFrameworkPlatformKey(key) || key === 'openrouter';
}

export function detectBackendFrameworkFromHints(input: {
  framework?: string;
  runtime?: string;
  kitName?: string;
}): BackendFrameworkDetection {
  const byKit = findByKitName(input.kitName);
  if (byKit !== 'unknown') {
    const detected = buildDetection(byKit, 'high', 'kit');
    return preservesAuthoredRuntime(byKit) && input.runtime
      ? { ...detected, runtime: normalizeBackendRuntimeFamily(input.runtime) }
      : detected;
  }

  const byFramework = normalizeBackendPlatformKey(input.framework);
  if (byFramework !== 'unknown') {
    const detected = buildDetection(byFramework, 'high', 'framework');
    return preservesAuthoredRuntime(byFramework) && input.runtime
      ? { ...detected, runtime: normalizeBackendRuntimeFamily(input.runtime) }
      : detected;
  }

  const byRuntime = normalizeBackendPlatformKey(input.runtime);
  if (byRuntime !== 'unknown') {
    return buildDetection(byRuntime, 'medium', 'runtime');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

/**
 * Linked-adoption metadata is an observation emitted by Workspai, not an
 * authored stack declaration. Treating it as an everlasting hint pins every
 * later consumer to the first adoption guess and prevents source changes (or
 * improved detectors) from correcting the model.
 */
export function isWorkspaiManagedLinkedProjectMetadata(
  projectJsonData: Record<string, unknown> | null | undefined
): boolean {
  const adoption = projectJsonData?.adoption;
  if (adoption && typeof adoption === 'object' && !Array.isArray(adoption)) {
    const value = adoption as Record<string, unknown>;
    if (value.managed_by === 'workspai' && value.mode === 'linked') return true;
  }

  const imported = projectJsonData?.import;
  return (
    imported !== null &&
    typeof imported === 'object' &&
    !Array.isArray(imported) &&
    (imported as Record<string, unknown>).managed_by === 'workspai'
  );
}

function detectNodeBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const packageJson = readJsonIfExists(path.join(projectPath, 'package.json'));
  if (!packageJson) {
    return buildDetection('unknown', 'low', 'unknown');
  }

  const declaredDependencies =
    (packageJson.dependencies as Record<string, unknown> | undefined) ?? {};
  const developmentDependencies =
    (packageJson.devDependencies as Record<string, unknown> | undefined) ?? {};
  const isPrivateWorkspaceRoot =
    packageJson.private === true &&
    (Array.isArray(packageJson.workspaces) ||
      (packageJson.workspaces !== null && typeof packageJson.workspaces === 'object') ||
      fs.existsSync(path.join(projectPath, 'pnpm-workspace.yaml')));
  // Private workspace roots commonly install application frameworks only to
  // build fixtures, examples, or the framework itself. A devDependency there
  // is tooling evidence, not proof that the monorepo root is that application
  // framework. Production dependencies and explicit lifecycle scripts remain
  // valid ownership signals.
  const dependencies = isPrivateWorkspaceRoot
    ? declaredDependencies
    : { ...declaredDependencies, ...developmentDependencies };
  const scripts = ((packageJson.scripts as Record<string, unknown> | undefined) ?? {}) as Record<
    string,
    unknown
  >;
  const scriptText = Object.values(scripts)
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();

  if (dependencies['@nestjs/core'] || scriptText.includes('nest start')) {
    return buildDetection('nestjs', 'high', 'manifest');
  }
  if (dependencies.express) {
    return buildDetection('express', 'high', 'manifest');
  }
  if (dependencies.fastify) {
    return buildDetection('fastify', 'high', 'manifest');
  }
  if (dependencies.koa) {
    return buildDetection('koa', 'high', 'manifest');
  }

  return buildDetection('node', 'medium', 'marker');
}

function detectNodeApplicationFromProject(projectPath: string): BackendFrameworkDetection {
  const packageJson = readJsonIfExists(path.join(projectPath, 'package.json'));
  if (!packageJson) {
    return buildDetection('unknown', 'low', 'unknown');
  }
  const dependencies = {
    ...((packageJson.dependencies as Record<string, unknown> | undefined) ?? {}),
    ...((packageJson.devDependencies as Record<string, unknown> | undefined) ?? {}),
  };
  const engines = (packageJson.engines as Record<string, unknown> | undefined) ?? {};
  const scripts = (packageJson.scripts as Record<string, unknown> | undefined) ?? {};
  const scriptText = Object.values(scripts)
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();

  if (
    dependencies['@tauri-apps/api'] ||
    dependencies['@tauri-apps/cli'] ||
    fs.existsSync(path.join(projectPath, 'src-tauri', 'Cargo.toml'))
  ) {
    return buildDetection('tauri', 'high', 'manifest');
  }
  if (
    dependencies.electron ||
    dependencies['@electron-forge/cli'] ||
    scriptText.includes('electron-forge') ||
    scriptText.includes('electron ')
  ) {
    return buildDetection('electron', 'high', 'manifest');
  }
  if (
    typeof engines.vscode === 'string' &&
    (packageJson.activationEvents !== undefined || packageJson.contributes !== undefined)
  ) {
    return buildDetection('vscode-extension', 'high', 'manifest');
  }
  return buildDetection('unknown', 'low', 'unknown');
}

function detectPythonBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const pyproject = readTextIfExists(path.join(projectPath, 'pyproject.toml'));
  const requirements = [
    readTextIfExists(path.join(projectPath, 'requirements.txt')),
    readTextIfExists(path.join(projectPath, 'requirements.in')),
  ];
  const declaredDependencies = new Set<string>();
  const addRequirement = (value: unknown): void => {
    if (typeof value !== 'string' || value.length > 4096) return;
    const line = value.trim();
    if (!line || line.startsWith('#') || line.startsWith('-')) {
      const editable = /^-e\s+.*#egg=([A-Za-z0-9][A-Za-z0-9._-]*)/iu.exec(line);
      if (editable?.[1]) declaredDependencies.add(normalizePythonDistributionName(editable[1]));
      return;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]\r\n]*\])?(?=\s|[<>=!~@;]|$)/u.exec(line);
    if (match?.[1]) declaredDependencies.add(normalizePythonDistributionName(match[1]));
  };
  const addRequirementList = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(addRequirement);
  };
  const asTable = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;

  if (pyproject) {
    try {
      const document = asTable(parseToml(pyproject));
      const project = asTable(document?.project);
      addRequirementList(project?.dependencies);
      const optionalDependencies = asTable(project?.['optional-dependencies']);
      Object.values(optionalDependencies ?? {}).forEach(addRequirementList);

      const dependencyGroups = asTable(document?.['dependency-groups']);
      Object.values(dependencyGroups ?? {}).forEach(addRequirementList);

      const tool = asTable(document?.tool);
      const poetry = asTable(tool?.poetry);
      const poetryDependencies = asTable(poetry?.dependencies);
      Object.keys(poetryDependencies ?? {})
        .filter((name) => name.toLowerCase() !== 'python')
        .forEach(addRequirement);
      const poetryGroups = asTable(poetry?.group);
      for (const group of Object.values(poetryGroups ?? {})) {
        const groupDependencies = asTable(asTable(group)?.dependencies);
        Object.keys(groupDependencies ?? {}).forEach(addRequirement);
      }

      const pdm = asTable(tool?.pdm);
      const pdmGroups = asTable(pdm?.['dev-dependencies']);
      Object.values(pdmGroups ?? {}).forEach(addRequirementList);
      addRequirementList(pdm?.['dev-dependencies']);

      const uv = asTable(tool?.uv);
      addRequirementList(uv?.['dev-dependencies']);
    } catch {
      // Invalid TOML cannot provide dependency evidence. Keep only the generic
      // Python marker below rather than guessing from comments or prose.
    }
  }
  for (const manifest of requirements) {
    for (const line of manifest.split(/\r?\n/u)) addRequirement(line);
  }

  if (declaredDependencies.has('fastapi')) {
    return buildDetection('fastapi', 'high', 'manifest');
  }
  if (declaredDependencies.has('django')) {
    return buildDetection('django', 'high', 'manifest');
  }
  if (declaredDependencies.has('flask')) {
    return buildDetection('flask', 'high', 'manifest');
  }
  if (pyproject.trim() || requirements.some((manifest) => manifest.trim())) {
    return buildDetection('python', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

function normalizePythonDistributionName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, '-');
}

function detectGoBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const goModule = readTextIfExists(path.join(projectPath, 'go.mod'));
  const mainSource = readTextIfExists(path.join(projectPath, 'main.go'));
  const merged = [goModule, mainSource].join('\n');

  if (merged.includes('github.com/gofiber/fiber')) {
    return buildDetection('gofiber', 'high', 'manifest');
  }
  if (merged.includes('github.com/gin-gonic/gin')) {
    return buildDetection('gogin', 'high', 'manifest');
  }
  if (merged.includes('github.com/labstack/echo')) {
    return buildDetection('echo', 'high', 'manifest');
  }
  if (goModule.trim()) {
    return buildDetection('go', 'high', 'manifest');
  }
  if (mainSource.trim()) {
    return buildDetection('go', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

function detectJavaBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const merged = [
    readTextIfExists(path.join(projectPath, 'pom.xml')),
    readTextIfExists(path.join(projectPath, 'build.gradle')),
    readTextIfExists(path.join(projectPath, 'build.gradle.kts')),
  ].join('\n');

  if (merged.includes('spring-boot') || merged.includes('org.springframework')) {
    return buildDetection('springboot', 'high', 'manifest');
  }
  if (merged.trim()) {
    return buildDetection('java', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

function detectPhpBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const composerJson = readTextIfExists(path.join(projectPath, 'composer.json'));
  if (composerJson.includes('laravel/framework')) {
    return buildDetection('laravel', 'high', 'manifest');
  }
  if (composerJson.includes('symfony/')) {
    return buildDetection('symfony', 'high', 'manifest');
  }
  if (composerJson.trim()) {
    return buildDetection('php', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

function detectRubyBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const gemfile = readTextIfExists(path.join(projectPath, 'Gemfile'));
  const gemspec = findFilesWithSuffix(projectPath, '.gemspec', 0)
    .map((filePath) => readTextIfExists(filePath))
    .join('\n');
  if (gemfile.includes("gem 'rails'") || gemfile.includes('gem "rails"')) {
    return buildDetection('rails', 'high', 'manifest');
  }
  if (gemfile.includes("gem 'sinatra'") || gemfile.includes('gem "sinatra"')) {
    return buildDetection('sinatra', 'high', 'manifest');
  }
  if (gemfile.trim() || gemspec.trim()) {
    return buildDetection('ruby', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

function detectDotnetBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const candidates = [
    ...findFilesWithSuffix(projectPath, '.csproj', 3),
    ...findFilesWithSuffix(projectPath, '.sln', 2),
  ];
  const merged = candidates.map((filePath) => readTextIfExists(filePath)).join('\n');

  if (
    merged.includes('microsoft.net.sdk.web') ||
    merged.includes('microsoft.aspnetcore') ||
    merged.includes('swashbuckle.aspnetcore')
  ) {
    return buildDetection('dotnet', 'high', 'manifest');
  }
  if (merged.trim()) {
    return buildDetection('dotnet', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

function detectRustBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const cargoToml = readTextIfExists(path.join(projectPath, 'Cargo.toml'));
  // Workspace catalogs, dev/build dependencies and comments do not establish
  // an application's framework. A member may explicitly opt into a shared
  // dependency with `workspace = true`; the catalog by itself is not usage.
  const dependencies = new Map<string, string>();
  let table = '';
  for (const line of cargoToml.split(/\r?\n/u)) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/u.exec(line);
    if (header) {
      table = header[1];
      continue;
    }
    const entry = /^\s*["']?([a-z0-9_-]+)["']?\s*=\s*(.*)/u.exec(line);
    if (!entry || table.startsWith('workspace.')) continue;
    if (/^(?:target\..+\.)?dependencies$/u.test(table)) {
      const renamed = /(?:^|[,{])\s*package\s*=\s*["']([^"']+)["']/u.exec(entry[2]);
      dependencies.set(entry[1], renamed?.[1] ?? entry[1]);
    } else {
      const dependencyTable = /^(?:target\..+\.)?dependencies\.["']?([a-z0-9_-]+)["']?$/u.exec(
        table
      );
      if (dependencyTable) {
        if (!dependencies.has(dependencyTable[1]))
          dependencies.set(dependencyTable[1], dependencyTable[1]);
        if (entry[1] === 'package') {
          const renamed = /^["']([^"']+)["']/u.exec(entry[2]);
          if (renamed) dependencies.set(dependencyTable[1], renamed[1]);
        }
      }
    }
  }
  const packages = new Set(dependencies.values());
  if (packages.has('actix-web')) {
    return buildDetection('actix', 'high', 'manifest');
  }
  if (packages.has('axum')) {
    return buildDetection('axum', 'high', 'manifest');
  }
  if (packages.has('rocket')) {
    return buildDetection('rocket', 'high', 'manifest');
  }
  if (cargoToml.trim()) {
    return buildDetection('rust', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

function detectElixirBackendFromProject(projectPath: string): BackendFrameworkDetection {
  const mixExs = readTextIfExists(path.join(projectPath, 'mix.exs'));
  if (mixExs.includes('phoenix')) {
    return buildDetection('phoenix', 'high', 'manifest');
  }
  if (mixExs.trim()) {
    return buildDetection('elixir', 'medium', 'marker');
  }

  return buildDetection('unknown', 'low', 'unknown');
}

const packageFrameworkDetectors: Partial<
  Record<BackendRuntimeFamily, (root: string) => BackendFrameworkDetection>
> = {
  python: detectPythonBackendFromProject,
  go: detectGoBackendFromProject,
  java: detectJavaBackendFromProject,
  kotlin: detectJavaBackendFromProject,
  php: detectPhpBackendFromProject,
  ruby: detectRubyBackendFromProject,
  rust: detectRustBackendFromProject,
  elixir: detectElixirBackendFromProject,
};

/** Reuse framework probes for a known package owner without selecting a new runtime. */
export function detectPackageFramework(projectPath: string, runtime: BackendRuntimeFamily) {
  let detection: BackendFrameworkDetection | undefined;
  if (runtime === 'node' || runtime === 'bun') {
    detection = detectNodeApplicationFromProject(projectPath);
    if (detection.key === 'unknown') detection = detectNodeBackendFromProject(projectPath);
    if (detection.key === 'node' || detection.key === 'unknown') {
      detection = detectFrontendFrameworkFromProject(projectPath);
    }
  } else {
    detection = packageFrameworkDetectors[runtime]?.(projectPath);
  }
  if (!detection || detection.key === 'unknown' || detection.key === detection.runtime) {
    return undefined;
  }
  return {
    key: detection.key,
    confidence: detection.confidence,
    source: detection.source,
  };
}

export function detectRuntimeCandidatesFromProject(projectPath: string): BackendRuntimeFamily[] {
  const candidates: BackendRuntimeFamily[] = [];

  const push = (runtime: BackendRuntimeFamily) => {
    if (!candidates.includes(runtime)) {
      candidates.push(runtime);
    }
  };

  if (fs.existsSync(path.join(projectPath, 'go.mod'))) push('go');
  if (
    fs.existsSync(path.join(projectPath, 'Cargo.toml')) ||
    fs.existsSync(path.join(projectPath, 'src-tauri', 'Cargo.toml'))
  ) {
    push('rust');
  }
  if (
    fs.existsSync(path.join(projectPath, 'pom.xml')) ||
    fs.existsSync(path.join(projectPath, 'build.gradle')) ||
    fs.existsSync(path.join(projectPath, 'build.gradle.kts'))
  ) {
    push('java');
  }
  if (fs.existsSync(path.join(projectPath, 'mix.exs'))) push('elixir');
  if (fs.existsSync(path.join(projectPath, 'composer.json'))) push('php');
  if (hasFileWithSuffix(projectPath, '.csproj') || hasFileWithSuffix(projectPath, '.sln')) {
    push('dotnet');
  }
  const nodeRuntime = detectNodeRuntime(projectPath);
  if (nodeRuntime === 'node' && fs.existsSync(path.join(projectPath, 'package.json'))) push('node');
  if (
    fs.existsSync(path.join(projectPath, 'Gemfile')) ||
    hasFileWithSuffix(projectPath, '.gemspec', 0)
  )
    push('ruby');
  if (
    fs.existsSync(path.join(projectPath, 'pyproject.toml')) ||
    fs.existsSync(path.join(projectPath, 'setup.py')) ||
    fs.existsSync(path.join(projectPath, 'requirements.txt')) ||
    fs.existsSync(path.join(projectPath, 'requirements.in'))
  ) {
    push('python');
  }
  if (
    fs.existsSync(path.join(projectPath, 'deps.edn')) ||
    fs.existsSync(path.join(projectPath, 'project.clj'))
  ) {
    push('clojure');
  }
  if (fs.existsSync(path.join(projectPath, 'build.sbt'))) push('scala');
  if (
    fs.existsSync(path.join(projectPath, 'deno.json')) ||
    fs.existsSync(path.join(projectPath, 'deno.jsonc'))
  ) {
    push('deno');
  }
  if (nodeRuntime === 'bun' || hasBunMarkers(projectPath)) push('bun');
  if (
    fs.existsSync(path.join(projectPath, 'CMakeLists.txt')) ||
    fs.existsSync(path.join(projectPath, 'meson.build')) ||
    hasFileWithSuffix(projectPath, '.cpp', 3) ||
    hasFileWithSuffix(projectPath, '.cc', 3) ||
    hasFileWithSuffix(projectPath, '.cxx', 3) ||
    hasFileWithSuffix(projectPath, '.hpp', 3) ||
    hasFileWithSuffix(projectPath, '.hh', 3) ||
    hasFileWithSuffix(projectPath, '.hxx', 3)
  ) {
    push('cpp');
  }
  if (hasFileWithSuffix(projectPath, '.c', 3) || hasFileWithSuffix(projectPath, '.h', 3)) {
    push('c');
  }
  if (
    fs.existsSync(path.join(projectPath, 'settings.gradle.kts')) ||
    hasFileWithSuffix(path.join(projectPath, 'src'), '.kt', 3) ||
    readTextIfExists(path.join(projectPath, 'build.gradle.kts')).includes('kotlin')
  ) {
    push('kotlin');
  }

  return candidates;
}

/**
 * Discovers runtime manifests below one already-authorized external project
 * boundary. This must not decide project roots: doing so would turn a monorepo
 * container such as `apps/` into a project and hide its child projects.
 */
export function detectNestedRuntimeCandidatesFromProject(
  projectPath: string,
  maxDepth = 4
): BackendRuntimeFamily[] {
  const files = listNestedRuntimeFiles(projectPath, Math.max(0, Math.min(12, maxDepth)));
  const names = new Set(files.map((filePath) => path.basename(filePath)));
  const lowerFiles = files.map((filePath) => filePath.toLowerCase());
  const candidates: BackendRuntimeFamily[] = [];
  const push = (runtime: BackendRuntimeFamily): void => {
    if (!candidates.includes(runtime)) candidates.push(runtime);
  };
  const hasName = (...fileNames: string[]): boolean =>
    fileNames.some((fileName) => names.has(fileName));
  const hasSuffix = (...suffixes: string[]): boolean =>
    lowerFiles.some((filePath) => suffixes.some((suffix) => filePath.endsWith(suffix)));

  if (hasName('go.mod')) push('go');
  if (hasName('Cargo.toml')) push('rust');
  if (hasName('pom.xml', 'build.gradle', 'build.gradle.kts')) push('java');
  if (hasName('mix.exs')) push('elixir');
  if (hasName('composer.json')) push('php');
  if (hasSuffix('.csproj', '.sln')) push('dotnet');
  const packageManifests = files.filter((file) => path.basename(file) === 'package.json');
  const boundaries = nodeWorkspaceBoundaries(packageManifests);
  const jsRuntimes = new Set(
    packageManifests.map((manifest) => {
      const directory = path.dirname(manifest);
      return detectNodeRuntime(findNodeWorkspaceOwner(boundaries, directory)?.root ?? directory);
    })
  );
  if (jsRuntimes.has('node')) push('node');
  if (hasName('Gemfile') || hasSuffix('.gemspec')) push('ruby');
  if (hasName('pyproject.toml', 'setup.py', 'requirements.txt', 'requirements.in')) push('python');
  if (hasName('deps.edn', 'project.clj')) push('clojure');
  if (hasName('build.sbt')) push('scala');
  if (hasName('deno.json', 'deno.jsonc')) push('deno');
  if (jsRuntimes.has('bun') || hasName(...bunMarkers)) push('bun');
  if (
    hasName('CMakeLists.txt', 'meson.build') ||
    hasSuffix('.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx')
  ) {
    push('cpp');
  }
  if (hasSuffix('.c', '.h')) push('c');
  if (
    hasName('settings.gradle.kts') ||
    hasSuffix('.kt') ||
    files.some(
      (filePath) =>
        path.basename(filePath) === 'build.gradle.kts' &&
        readTextIfExists(filePath).includes('kotlin')
    )
  ) {
    push('kotlin');
  }

  return candidates;
}

export function detectBackendFrameworkFromProject(
  projectPath: string,
  projectJsonData?: Record<string, unknown> | null
): BackendFrameworkDetection {
  const managedLinkedMetadata = isWorkspaiManagedLinkedProjectMetadata(projectJsonData);
  const rootEntries = (() => {
    try {
      return fs.readdirSync(projectPath, { withFileTypes: true });
    } catch {
      return [];
    }
  })();
  const directManifestNames = new Set([
    'package.json',
    'Gemfile',
    'go.mod',
    'Cargo.toml',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'mix.exs',
    'composer.json',
    'pyproject.toml',
    'setup.py',
    'requirements.txt',
    'requirements.in',
    'deps.edn',
    'project.clj',
    'build.sbt',
    'deno.json',
    'deno.jsonc',
    'CMakeLists.txt',
    'meson.build',
  ]);
  const hasRootRuntimeOwner = rootEntries.some(
    (entry) =>
      entry.isFile() &&
      (directManifestNames.has(entry.name) || /\.(?:csproj|slnx?|gemspec)$/iu.test(entry.name))
  );
  // A manifest-free composite container has no source-backed way to choose one
  // nested runtime as primary. Preserve the previous managed observation only
  // while that runtime is still present; otherwise force fresh detection.
  const managedCompositeFallback =
    managedLinkedMetadata && !hasRootRuntimeOwner
      ? detectBackendFrameworkFromHints({
          framework:
            typeof projectJsonData?.framework === 'string'
              ? (projectJsonData.framework as string)
              : undefined,
          runtime:
            typeof projectJsonData?.runtime === 'string'
              ? (projectJsonData.runtime as string)
              : undefined,
          kitName:
            typeof projectJsonData?.kit_name === 'string'
              ? (projectJsonData.kit_name as string)
              : typeof projectJsonData?.kit === 'string'
                ? (projectJsonData.kit as string)
                : undefined,
        })
      : null;
  if (
    managedCompositeFallback?.runtime &&
    managedCompositeFallback.runtime !== 'unknown' &&
    detectNestedRuntimeCandidatesFromProject(projectPath).includes(managedCompositeFallback.runtime)
  ) {
    return managedCompositeFallback;
  }
  const detectionHints = managedLinkedMetadata ? null : projectJsonData;
  const hinted = detectBackendFrameworkFromHints({
    framework:
      typeof detectionHints?.framework === 'string'
        ? (detectionHints.framework as string)
        : undefined,
    runtime:
      typeof detectionHints?.runtime === 'string' ? (detectionHints.runtime as string) : undefined,
    kitName:
      typeof detectionHints?.kit_name === 'string'
        ? (detectionHints.kit_name as string)
        : typeof detectionHints?.kit === 'string'
          ? (detectionHints.kit as string)
          : undefined,
  });
  if (hinted.key !== 'unknown') {
    return hinted;
  }

  const runtimeCandidates = detectRuntimeCandidatesFromProject(projectPath);
  const nestedRuntimeCandidates = detectNestedRuntimeCandidatesFromProject(projectPath);
  // A manifest-free monorepo root can still have an unambiguous runtime owner
  // when every bounded child manifest belongs to the same runtime family.
  // Preserve `unknown` for genuinely polyglot containers; do not erase a
  // homogeneous Python/Go/etc. workspace merely because its manifests live in
  // packages below the repository root.
  if (runtimeCandidates.length === 0 && nestedRuntimeCandidates.length === 1) {
    return buildDetection(
      normalizeBackendPlatformKey(nestedRuntimeCandidates[0]),
      'medium',
      'runtime'
    );
  }
  const rootCmake = readTextIfExists(path.join(projectPath, 'CMakeLists.txt'));
  const rootMeson = readTextIfExists(path.join(projectPath, 'meson.build'));
  const rootCargo = readTextIfExists(path.join(projectPath, 'Cargo.toml'));
  const hasRootNativeBuild = rootCmake.trim().length > 0 || rootMeson.trim().length > 0;
  const hasNativeWorkspace = hasNativeWorkspaceTopology(projectPath);
  const hasCppSource =
    hasFileWithSuffix(projectPath, '.cpp', 3) ||
    hasFileWithSuffix(projectPath, '.cc', 3) ||
    hasFileWithSuffix(projectPath, '.cxx', 3);
  const hasCSource = hasFileWithSuffix(projectPath, '.c', 3);
  const declaresCpp = /(?:\bcxx\b|\bcplusplus\b|\bc\+\+\b)/u.test(`${rootCmake}\n${rootMeson}`);
  // A root native build is a stronger primary-runtime signal than binding and
  // tooling manifests for Python, Node, Ruby, or .NET. Large native projects
  // such as gRPC intentionally ship those secondary language surfaces beside
  // their C/C++ core.
  if (
    (hasRootNativeBuild || hasNativeWorkspace) &&
    runtimeCandidates.includes('cpp') &&
    (hasCppSource || declaresCpp)
  ) {
    return buildDetection('cpp', 'high', 'manifest');
  }
  if (
    hasRootNativeBuild &&
    runtimeCandidates.includes('c') &&
    hasCSource &&
    !hasCppSource &&
    !declaresCpp
  ) {
    return buildDetection('c', 'high', 'manifest');
  }
  // A Cargo workspace with explicit default members owns its root execution
  // surface. Private package.json files in these repositories commonly drive
  // bindings, documentation, or release tooling and must not silently replace
  // the Rust core as the primary runtime.
  if (
    runtimeCandidates.includes('rust') &&
    /\[workspace\]/u.test(rootCargo) &&
    /^default-members\s*=/mu.test(rootCargo)
  ) {
    return buildDetection('rust', 'high', 'manifest');
  }
  // Prefer runtime-specific control surfaces over their compatible host
  // runtimes. Bun projects also carry package.json and Kotlin projects often
  // carry Gradle markers; resolving Node/Java first would erase the more
  // precise runtime contract.
  if (runtimeCandidates.includes('bun') && detectNodeRuntime(projectPath) === 'bun') {
    return buildDetection('bun', 'high', 'marker');
  }
  if (runtimeCandidates.includes('deno')) {
    return buildDetection('deno', 'high', 'marker');
  }
  if (runtimeCandidates.includes('kotlin')) {
    return buildDetection('kotlin', 'medium', 'marker');
  }
  if (runtimeCandidates.includes('node')) {
    const applicationDetection = detectNodeApplicationFromProject(projectPath);
    if (applicationDetection.key !== 'unknown') {
      return applicationDetection;
    }
    const detection = detectNodeBackendFromProject(projectPath);
    // A concrete Node server framework owns the application boundary. Generic
    // Node tooling does not: keep looking for a root backend framework before
    // allowing a frontend dependency to classify a polyglot application.
    if (detection.key !== 'unknown' && detection.key !== 'node') {
      return detection;
    }
  }
  // Root backend frameworks are stronger ownership evidence than asset-pipeline
  // dependencies in package.json. This keeps Rails/Django/etc. applications
  // with Vue/React build surfaces from becoming standalone frontend projects.
  const explicitBackendDetections = [
    runtimeCandidates.includes('python') ? detectPythonBackendFromProject(projectPath) : null,
    runtimeCandidates.includes('go') ? detectGoBackendFromProject(projectPath) : null,
    runtimeCandidates.includes('java') ? detectJavaBackendFromProject(projectPath) : null,
    runtimeCandidates.includes('php') ? detectPhpBackendFromProject(projectPath) : null,
    runtimeCandidates.includes('ruby') ? detectRubyBackendFromProject(projectPath) : null,
    runtimeCandidates.includes('rust') ? detectRustBackendFromProject(projectPath) : null,
    runtimeCandidates.includes('elixir') ? detectElixirBackendFromProject(projectPath) : null,
    runtimeCandidates.includes('dotnet') ? detectDotnetBackendFromProject(projectPath) : null,
  ].filter((detection): detection is BackendFrameworkDetection => detection !== null);
  const explicitBackend = explicitBackendDetections.find(
    (detection) => detection.key !== 'unknown' && detection.key !== detection.runtime
  );
  if (explicitBackend) return explicitBackend;
  if (runtimeCandidates.includes('node')) {
    const frontendDetection = detectFrontendFrameworkFromProject(projectPath, detectionHints);
    if (frontendDetection.key !== 'unknown') {
      return frontendDetection;
    }
    const detection = detectNodeBackendFromProject(projectPath);
    if (detection.key !== 'unknown') return detection;
  }
  if (runtimeCandidates.includes('python')) {
    const detection = detectPythonBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('go')) {
    const detection = detectGoBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('java')) {
    const detection = detectJavaBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('php')) {
    const detection = detectPhpBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('ruby')) {
    const detection = detectRubyBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('rust')) {
    const detection = detectRustBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('elixir')) {
    const detection = detectElixirBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('dotnet')) {
    const detection = detectDotnetBackendFromProject(projectPath);
    if (detection.key !== 'unknown') {
      return detection;
    }
  }
  if (runtimeCandidates.includes('clojure')) {
    return buildDetection('clojure', 'medium', 'marker');
  }
  if (runtimeCandidates.includes('scala')) {
    return buildDetection('scala', 'medium', 'marker');
  }
  if (runtimeCandidates.includes('c') && hasCSource && !hasCppSource) {
    return buildDetection('c', 'medium', 'marker');
  }
  if (runtimeCandidates.includes('cpp')) {
    return buildDetection('cpp', 'medium', 'marker');
  }
  if (runtimeCandidates.includes('c')) {
    return buildDetection('c', 'medium', 'marker');
  }
  if (runtimeCandidates.length > 0) {
    return buildDetection(normalizeBackendPlatformKey(runtimeCandidates[0]), 'medium', 'runtime');
  }

  return buildDetection('unknown', 'low', 'unknown');
}
