// CLI 0.86.3 producer oracle. Test-only; never a runtime fallback.
import path from 'path';
import { isFilesystemReadDenied } from '../../utils/filesystem-read-errors.js';
import { createProjectImportAliasResolver } from '../../utils/project-import-aliases.js';
import { createHash } from 'crypto';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsExtra from 'fs-extra';
import { isPythonVirtualEnvironmentDirectory } from '../../utils/workspace-scan-policy.js';
import { parseAllDocuments } from 'yaml';

import type { WorkspaceContract } from '../../utils/workspace-contract.js';
import type { ProjectGovernanceProfile } from '../../utils/project-governance.js';
import type { WorkspaceDependencyGraph } from '../../contracts/workspace-dependency-graph-contract.js';
import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_SUPPLEMENTAL_ARTIFACTS,
} from '../../contracts/workspace-intelligence-runtime-registry.js';
import {
  WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION,
  type WorkspaceKnowledgeAttribute,
  type WorkspaceKnowledgeConfidence,
  type WorkspaceKnowledgeDerivation,
  type WorkspaceKnowledgeDiagnostic,
  type WorkspaceKnowledgeEntity,
  type WorkspaceKnowledgeEntityKind,
  type WorkspaceKnowledgeGraph,
  type WorkspaceKnowledgeGraphInputFingerprint,
  type WorkspaceKnowledgeProof,
  type WorkspaceKnowledgeProviderInputCoverage,
  type WorkspaceKnowledgeProviderRun,
  type WorkspaceKnowledgeRelation,
  type WorkspaceKnowledgeRelationKind,
  type WorkspaceKnowledgeTrust,
} from '../../contracts/workspace-knowledge-graph-contract.js';
import { hashCanonicalJson, hashWorkspaceModel } from '../../workspace-model-hash.js';
import { resolveWorkspaceProjectFilesystemPath } from '../../utils/workspace-project-paths.js';
import { workspaceModelProjectTopology, type WorkspaceModel } from '../../workspace-model.js';
import { buildPolyglotLifecyclePlan } from '../../polyglot-lifecycle-plan.js';
import {
  calculateWorkspaceKnowledgeBindingCoverage,
  countWorkspaceKnowledgeUnknowns,
} from '../../workspace-knowledge-graph-quality.js';

export const WORKSPACE_KNOWLEDGE_GRAPH_REPORT_PATH =
  WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph;

export type WorkspaceKnowledgeProjectInput = {
  id: string;
  path: string;
  absolutePath?: string;
  runtime?: string;
  runtimeCandidates?: string[];
  framework?: string;
  kit?: string;
  kind?: string;
  category?: string;
  governance?: ProjectGovernanceProfile;
};

export type BuildWorkspaceKnowledgeGraphOptions = {
  workspacePath: string;
  workspace: { name: string; profile?: string };
  projects: WorkspaceKnowledgeProjectInput[];
  projectTopology: WorkspaceDependencyGraph;
  contract?: WorkspaceContract | null;
  now?: Date;
  /** Adaptive deep-provider budget override. This is not the inventory limit. */
  maxFilesPerProject?: number;
  /** Emergency safety boundary for a complete per-project path inventory. */
  inventoryFileLimitPerProject?: number;
  /** Adaptive semantic-provider budget override. */
  semanticFilesPerProject?: number;
  /** Adaptive source extraction budget override. */
  sourceFilesPerProject?: number;
  source: Omit<WorkspaceKnowledgeGraph['source'], 'inputs'>;
  /**
   * Optional last valid artifact used only as a project-scope cache. Reuse is
   * authorized by matching live input fingerprints, never by timestamps.
   */
  previousGraph?: WorkspaceKnowledgeGraph | null;
};

export function assertWorkspaceKnowledgeGraphSourceBinding(
  graph: WorkspaceKnowledgeGraph,
  model: WorkspaceModel
): void {
  if (graph.source.kind !== 'workspace-model') {
    throw new Error(
      `Workspace knowledge graph is not bound to the canonical workspace model (source: ${graph.source.kind}).`
    );
  }
  if (graph.source.artifact !== WORKSPACE_INTELLIGENCE_ARTIFACTS.model) {
    throw new Error(
      `Workspace knowledge graph source artifact is ${graph.source.artifact}; expected ${WORKSPACE_INTELLIGENCE_ARTIFACTS.model}.`
    );
  }
  if (graph.source.hashAlgorithm !== 'sha256') {
    throw new Error(
      `Workspace knowledge graph source hash algorithm is ${graph.source.hashAlgorithm}; expected sha256.`
    );
  }
  const expectedHash = hashWorkspaceModel(model);
  if (graph.source.hash !== expectedHash) {
    throw new Error(
      'Workspace knowledge graph is stale: its source hash does not match the canonical workspace model.'
    );
  }
  if (
    graph.workspace.name !== model.workspace.name ||
    (graph.workspace.profile ?? undefined) !== (model.workspace.profile ?? undefined)
  ) {
    throw new Error(
      'Workspace knowledge graph identity does not match the canonical workspace model.'
    );
  }
  const modelProjectTopology = workspaceModelProjectTopology(model);
  if (!modelProjectTopology) {
    throw new Error(
      'Canonical workspace model has no project topology for the workspace knowledge graph.'
    );
  }
  const normalizeTopology = (topology: WorkspaceDependencyGraph) => ({
    ...topology,
    generatedAt: '<ignored>',
  });
  if (
    hashCanonicalJson(normalizeTopology(graph.projectTopology)) !==
    hashCanonicalJson(normalizeTopology(modelProjectTopology))
  ) {
    throw new Error(
      'Workspace knowledge graph project topology does not match the canonical workspace model.'
    );
  }
}

type JsonRecord = Record<string, unknown>;
type ProviderContext = {
  workspacePath: string;
  projects: ResolvedProject[];
  /** Complete eligible path inventory, subject only to the emergency bound. */
  filesByProject: ReadonlyMap<string, readonly string[]>;
  /** Fair, component/language-balanced input for content-heavy providers. */
  deepFilesByProject: ReadonlyMap<string, readonly string[]>;
  /** Larger balanced input for semantic providers. */
  semanticFilesByProject: ReadonlyMap<string, readonly string[]>;
  inventoryByProject: ReadonlyMap<string, ProjectFileInventory>;
  scanBudgetsByProject: ReadonlyMap<string, ProjectGraphScanBudget>;
  workspaceFiles: readonly string[];
  now: Date;
  contract: WorkspaceContract | null;
  state: KnowledgeGraphState;
};
type ResolvedProject = WorkspaceKnowledgeProjectInput & { root: string; artifactPrefix: string };

function projectFoundationAttributes(
  project: WorkspaceKnowledgeProjectInput
): Record<string, WorkspaceKnowledgeAttribute> {
  return {
    path: project.path,
    ...(project.runtime !== undefined ? { runtime: project.runtime } : {}),
    ...(project.runtimeCandidates !== undefined
      ? { runtimeCandidates: project.runtimeCandidates }
      : {}),
    ...(project.framework !== undefined ? { framework: project.framework } : {}),
    ...(project.kit !== undefined ? { kit: project.kit } : {}),
    ...(project.kind !== undefined ? { kind: project.kind } : {}),
    ...(project.category !== undefined ? { category: project.category } : {}),
    ...(project.governance
      ? {
          governanceCiStatus: project.governance.ci.status,
          governanceReleaseStatus: project.governance.release.status,
          governanceOwnershipStatus: project.governance.ownership.status,
          governanceProviders: [
            project.governance.ci.provider,
            project.governance.release.provider,
            project.governance.ownership.provider,
          ].filter((value): value is string => Boolean(value)),
        }
      : {}),
  };
}
type Provider = {
  id: string;
  version: string;
  scanTier?: 'complete-inventory' | 'adaptive-semantic' | 'adaptive-deep' | 'derived';
  /**
   * Applicability is deliberately separate from execution success. A provider
   * that has no matching source surface is skipped; a provider that has a
   * matching source but emits nothing is partial and contributes an explicit
   * unknown.
   */
  applicable?(context: ProviderContext): boolean | Promise<boolean>;
  run(context: ProviderContext): Promise<void>;
};

type ProjectFileInventory = {
  files: string[];
  eligibleFileCount: number;
  eligibleFileCountExact: boolean;
  truncated: boolean;
  fileLimit: number;
  strategy: 'git-index-worktree-v1' | 'filesystem-bfs-v1';
};

type ProjectGraphScanBudget = {
  semanticFileBudget: number;
  deepFileBudget: number;
  sourceExtractionFileBudget: number;
};

const DEFAULT_GRAPH_INVENTORY_EMERGENCY_LIMIT = 500_000;
const MAX_GRAPH_INVENTORY_EMERGENCY_LIMIT = 2_000_000;

function positiveGraphBudgetOverride(
  value: number | undefined,
  environmentName: string
): number | undefined {
  if (value !== undefined && Number.isFinite(value) && value > 0) return Math.floor(value);
  const raw = process.env[environmentName];
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.workspai',
  '.rapidkit',
  '.venv',
  'venv',
  'vendor',
  'node_modules',
  'dist',
  'build',
  'target',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '.vscode-test',
  'graphify-out',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.gradle',
  'fixture',
  'fixtures',
  '__fixtures__',
  'testdata',
]);

/**
 * Workspai writes these portable agent entry projections after Graph creation.
 * They are consumers of canonical evidence, never inputs to that evidence. If
 * they participate in inventory or Git diff hashing, a successful intelligence
 * run invalidates its own Graph as soon as agent synchronization completes.
 *
 * Match at every project boundary because a workspace may contain nested
 * projects. Repository-authored instructions remain available directly to the
 * agent; excluding adapter projections from Graph evidence also prevents the
 * Graph from citing its own generated guidance as source architecture.
 */
const GENERATED_AGENT_PROJECTION_BASENAMES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'QWEN.md',
]);

/**
 * Runtime-owned workspace metadata changes as IDE and CLI activity is
 * observed. It is an operational control surface, not repository
 * architecture. Including it in the Graph input fingerprint would let
 * telemetry emitted after Goal creation invalidate the Goal/PCC lease before
 * the first approved effect can run.
 */
const WORKSPAI_OPERATIONAL_PROJECTION_BASENAMES = new Set(['.workspai-workspace']);

const GENERATED_AGENT_PROJECTION_PATTERNS = [
  /(?:^|\/)\.agents\/skills\/workspai-[^/]+\//u,
  /(?:^|\/)\.amazonq\/rules\/workspai-[^/]+\.md$/u,
  /(?:^|\/)\.claude\/(?:rules|skills)\/(?:workspai-|rapidkit-)[^/]+(?:\/|$)/u,
  /(?:^|\/)\.cursor\/(?:rules|skills)\/(?:workspai-|rapidkit-)[^/]+(?:\/|$)/u,
  /(?:^|\/)\.grok\/(?:rules|skills)\/workspai-[^/]+(?:\/|$)/u,
  /(?:^|\/)\.github\/agents\/workspai-[^/]+\.agent\.md$/u,
  /(?:^|\/)\.github\/(?:instructions|prompts|skills)\/(?:workspai-|rapidkit-)[^/]+(?:\/|$)/u,
  /(?:^|\/)\.github\/copilot-instructions\.md$/u,
  /(?:^|\/)\.windsurf\/rules\/workspai-[^/]+\.md$/u,
  /(?:^|\/)\.windsurfrules$/u,
  /(?:^|\/)\.vscode\/(?:workspai|rapidkit)-agent-hooks\.json$/u,
];

function isManagedArchitectureProjection(root: string, candidate: string): boolean {
  const relative = toPosix(path.relative(root, candidate));
  return (
    GENERATED_AGENT_PROJECTION_BASENAMES.has(path.posix.basename(relative)) ||
    WORKSPAI_OPERATIONAL_PROJECTION_BASENAMES.has(path.posix.basename(relative)) ||
    GENERATED_AGENT_PROJECTION_PATTERNS.some((pattern) => pattern.test(relative))
  );
}

const TEST_OR_FIXTURE_DIRECTORIES = new Set([
  'test',
  'tests',
  'spec',
  'specs',
  'e2e',
  'integration',
  'integration-tests',
  'integration_tests',
  '__tests__',
  'fixture',
  'fixtures',
  '__fixtures__',
  'testdata',
]);

const EXAMPLE_DIRECTORIES = new Set(['examples', 'samples', 'worked']);

function isTestOrFixtureArtifact(root: string, filePath: string): boolean {
  const segments = path
    .relative(root, filePath)
    .split(path.sep)
    .map((segment) => segment.toLowerCase());
  const base = path.basename(filePath).toLowerCase();
  return (
    segments.some((segment) => TEST_OR_FIXTURE_DIRECTORIES.has(segment)) ||
    /(?:\.test|\.spec|_test)\.[a-z0-9]+$/i.test(base) ||
    /^test_.+\.[a-z0-9]+$/i.test(base) ||
    /^(?:tests?|specs?)\.[a-z0-9]+$/i.test(base) ||
    /(?:tests?|specs?)\.(?:cs|fs|vb|java|kt|kts)$/i.test(base)
  );
}

function isExampleArtifact(root: string, filePath: string): boolean {
  return path
    .relative(root, filePath)
    .split(path.sep)
    .map((segment) => segment.toLowerCase())
    .some((segment) => EXAMPLE_DIRECTORIES.has(segment));
}

function isNonProductionArtifact(root: string, filePath: string): boolean {
  return isTestOrFixtureArtifact(root, filePath) || isExampleArtifact(root, filePath);
}

function isTestSourceArtifact(root: string, filePath: string): boolean {
  const segments = toPosix(path.relative(root, filePath)).toLowerCase().split('/');
  return (
    SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) &&
    isTestOrFixtureArtifact(root, filePath) &&
    !segments.some((segment) =>
      ['fixture', 'fixtures', '__fixtures__', 'testdata'].includes(segment)
    ) &&
    !isExampleArtifact(root, filePath)
  );
}

function isGeneratedArtifact(root: string, filePath: string): boolean {
  return path
    .relative(root, filePath)
    .split(path.sep)
    .some((segment) => segment.toLowerCase() === 'generated');
}

const MANIFEST_NAMES = new Set([
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'Pipfile',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
  'mix.exs',
  'pubspec.yaml',
  'Package.swift',
  'CMakeLists.txt',
  'deno.json',
  'deno.jsonc',
  'project.clj',
  'deps.edn',
  'build.sbt',
  'BUILD',
  'BUILD.bazel',
  'WORKSPACE.bazel',
]);

const ARCHITECTURE_CONTROL_NAMES = new Set([...MANIFEST_NAMES, 'go.work', 'go.work.sum']);

/** Directory evidence, not an inferred primary framework for the whole repo. */
function packageManifestLocator(project: ResolvedProject, files: readonly string[]) {
  const manifestsByDirectory = new Map<string, string[]>();
  for (const file of files) {
    if (!MANIFEST_NAMES.has(path.basename(file)) || isNonProductionArtifact(project.root, file))
      continue;
    const directory = path.dirname(file);
    const manifests = manifestsByDirectory.get(directory) ?? [];
    manifests.push(
      safeArtifact(
        path.posix.join(project.artifactPrefix, toPosix(path.relative(project.root, file)))
      )
    );
    manifestsByDirectory.set(directory, manifests);
  }
  return (file: string): string[] => {
    let directory = path.dirname(file);
    while (true) {
      const manifests = manifestsByDirectory.get(directory);
      if (manifests) return [...manifests].sort();
      if (directory === project.root) return [];
      const parent = path.dirname(directory);
      const relative = path.relative(project.root, parent);
      if (
        parent === directory ||
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        return [];
      directory = parent;
    }
  };
}

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const SOURCE_EXTENSIONS = new Set([
  '.c',
  '.cc',
  '.cpp',
  '.cs',
  '.dart',
  '.ex',
  '.exs',
  '.go',
  '.h',
  '.hpp',
  '.java',
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.kt',
  '.kts',
  '.mjs',
  '.mts',
  '.php',
  '.py',
  '.r',
  '.rb',
  '.rs',
  '.scala',
  '.svelte',
  '.swift',
  '.ts',
  '.tsx',
  '.vue',
  '.clj',
  '.cljs',
  '.fs',
  '.fsx',
  '.lua',
  '.vb',
]);

// Language inventory is intentionally broader than source-structure parsing.
// DSLs and systems languages still define architecture even when Workspai has
// no safe import/symbol extractor for their grammar yet.
const LANGUAGE_INVENTORY_EXTENSIONS = new Set([
  ...SOURCE_EXTENSIONS,
  '.adb',
  '.ads',
  '.asm',
  '.bash',
  '.bat',
  '.cl',
  '.cob',
  '.cu',
  '.cuh',
  '.erl',
  '.f',
  '.f03',
  '.f08',
  '.f77',
  '.f90',
  '.f95',
  '.fish',
  '.for',
  '.gql',
  '.graphql',
  '.groovy',
  '.hip',
  '.hrl',
  '.hs',
  '.hlsl',
  '.jl',
  '.ll',
  '.m',
  '.metal',
  '.mir',
  '.mlir',
  '.mm',
  '.nim',
  '.pas',
  '.pl',
  '.pm',
  '.proto',
  '.ps1',
  '.s',
  '.sh',
  '.sol',
  '.sql',
  '.sv',
  '.td',
  '.thrift',
  '.v',
  '.vhd',
  '.vhdl',
  '.zig',
  '.zsh',
]);

type SourceFinding = { name: string; line: number; detail: string };

function sourceLanguage(filePath: string, primaryRuntime?: string): string {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.h' && primaryRuntime === 'cpp') return 'cpp';
  const languages: Record<string, string> = {
    '.c': 'c',
    '.adb': 'ada',
    '.ads': 'ada',
    '.asm': 'assembly',
    '.bash': 'shell',
    '.bat': 'batch',
    '.cc': 'cpp',
    '.cl': 'opencl',
    '.cob': 'cobol',
    '.cpp': 'cpp',
    '.cs': 'csharp',
    '.cu': 'cuda',
    '.cuh': 'cuda',
    '.dart': 'dart',
    '.erl': 'erlang',
    '.ex': 'elixir',
    '.exs': 'elixir',
    '.f': 'fortran',
    '.f03': 'fortran',
    '.f08': 'fortran',
    '.f77': 'fortran',
    '.f90': 'fortran',
    '.f95': 'fortran',
    '.fish': 'shell',
    '.for': 'fortran',
    '.gql': 'graphql',
    '.go': 'go',
    '.graphql': 'graphql',
    '.groovy': 'groovy',
    '.h': 'c',
    '.hip': 'hip',
    '.hpp': 'cpp',
    '.hrl': 'erlang',
    '.hs': 'haskell',
    '.hlsl': 'hlsl',
    '.java': 'java',
    '.jl': 'julia',
    '.cjs': 'javascript',
    '.cts': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.kt': 'kotlin',
    '.kts': 'kotlin',
    '.mjs': 'javascript',
    '.mts': 'typescript',
    '.php': 'php',
    '.py': 'python',
    '.r': 'r',
    '.rb': 'ruby',
    '.rs': 'rust',
    '.scala': 'scala',
    '.svelte': 'svelte',
    '.swift': 'swift',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.vue': 'vue',
    '.clj': 'clojure',
    '.cljs': 'clojure',
    '.fs': 'fsharp',
    '.fsx': 'fsharp',
    '.lua': 'lua',
    '.ll': 'llvm-ir',
    '.m': 'objective-c',
    '.metal': 'metal',
    '.mir': 'llvm-mir',
    '.mlir': 'mlir',
    '.mm': 'objective-cpp',
    '.nim': 'nim',
    '.pas': 'pascal',
    '.pl': 'perl',
    '.pm': 'perl',
    '.proto': 'protobuf',
    '.ps1': 'powershell',
    '.s': 'assembly',
    '.sh': 'shell',
    '.sol': 'solidity',
    '.sql': 'sql',
    '.sv': 'systemverilog',
    '.td': 'tablegen',
    '.thrift': 'thrift',
    '.v': 'verilog',
    '.vb': 'visual-basic',
    '.vhd': 'vhdl',
    '.vhdl': 'vhdl',
    '.zig': 'zig',
    '.zsh': 'shell',
  };
  return languages[extension] ?? extension.slice(1);
}

const LOWER_PRIORITY_SOURCE_SEGMENTS = new Set([
  'external',
  'third_party',
  'third-party',
  'vendor',
  'vendors',
  'vendored',
]);

const CANONICAL_SOURCE_SEGMENTS = new Set([
  'app',
  'apps',
  'cli',
  'cmd',
  'core',
  'extensions',
  'internal',
  'lib',
  'packages',
  'services',
  'src',
]);

function sourceSelectionPriority(file: string, projectRoot: string): number {
  const relative = toPosix(path.relative(projectRoot, file));
  const segments = relative.split('/').filter(Boolean);
  const topLevel = segments[0]?.toLowerCase() ?? '';
  const containsLowerPrioritySegment = segments.some((segment) =>
    LOWER_PRIORITY_SOURCE_SEGMENTS.has(segment.toLowerCase())
  );

  // Prefer the repository's authored source surfaces over vendored or mirrored
  // trees. The latter remain eligible and language balancing can still select
  // representatives from them; they simply cannot consume the entire bounded
  // extraction window before canonical source is observed.
  return (
    (containsLowerPrioritySegment ? 1_000 : 0) +
    (CANONICAL_SOURCE_SEGMENTS.has(topLevel) ? -100 : 0) +
    Math.min(segments.length, 20)
  );
}

function balancedSourceSelection(
  files: readonly string[],
  limit: number,
  projectRoot: string
): string[] {
  if (files.length <= limit) return [...files];
  const prioritized = [...files].sort(
    (left, right) =>
      sourceSelectionPriority(left, projectRoot) - sourceSelectionPriority(right, projectRoot) ||
      left.localeCompare(right)
  );
  const byLanguage = new Map<string, string[]>();
  for (const file of prioritized) {
    const language = sourceLanguage(file);
    const languageFiles = byLanguage.get(language) ?? [];
    languageFiles.push(file);
    byLanguage.set(language, languageFiles);
  }
  const selected = new Set<string>();
  const floor = Math.max(1, Math.min(25, Math.floor(limit / Math.max(byLanguage.size, 1))));
  for (const languageFiles of [...byLanguage.values()]) {
    for (const file of languageFiles.slice(0, floor)) selected.add(file);
  }
  for (const file of prioritized) {
    if (selected.size >= limit) break;
    selected.add(file);
  }
  return [...selected].sort((left, right) => left.localeCompare(right));
}

function projectComponentKey(file: string, projectRoot: string): string {
  const segments = toPosix(path.relative(projectRoot, file)).split('/').filter(Boolean);
  if (segments.length === 0) return '<root>';
  const first = segments[0].toLowerCase();
  if (
    [
      'app',
      'apps',
      'cmd',
      'components',
      'crates',
      'modules',
      'packages',
      'plugins',
      'services',
    ].includes(first) &&
    segments[1]
  ) {
    return `${first}/${segments[1].toLowerCase()}`;
  }
  return first;
}

/**
 * Deterministic stratified selection for large repositories. Architecture
 * contracts are retained first, then files are round-robined across component
 * and language buckets. A large package or alphabetically early tree can no
 * longer starve the rest of a polyglot monorepo.
 */
function balancedProjectFileSelection(
  files: readonly string[],
  limit: number,
  projectRoot: string
): string[] {
  const unique = [...new Set(files)].sort((left, right) => left.localeCompare(right));
  if (unique.length <= limit) return unique;

  const selected = new Set<string>();
  const mandatory = unique
    .filter((file) => ARCHITECTURE_CONTROL_NAMES.has(path.basename(file)))
    .sort(
      (left, right) =>
        toPosix(path.relative(projectRoot, left)).split('/').length -
          toPosix(path.relative(projectRoot, right)).split('/').length || left.localeCompare(right)
    );
  for (const file of mandatory) {
    if (selected.size >= limit) break;
    selected.add(file);
  }

  const buckets = new Map<string, string[]>();
  for (const file of unique) {
    if (selected.has(file)) continue;
    const bucket = `${projectComponentKey(file, projectRoot)}\0${sourceLanguage(file)}`;
    const values = buckets.get(bucket) ?? [];
    values.push(file);
    buckets.set(bucket, values);
  }
  const orderedBuckets = [...buckets.entries()].sort(([left], [right]) =>
    left.localeCompare(right)
  );
  let offset = 0;
  while (selected.size < limit) {
    let added = false;
    for (const [, values] of orderedBuckets) {
      const file = values[offset];
      if (!file) continue;
      selected.add(file);
      added = true;
      if (selected.size >= limit) break;
    }
    if (!added) break;
    offset += 1;
  }
  return [...selected].sort((left, right) => left.localeCompare(right));
}

function adaptiveGraphScanBudget(input: {
  eligibleFiles: number;
  deepOverride?: number;
  semanticOverride?: number;
  sourceOverride?: number;
}): ProjectGraphScanBudget {
  const eligible = Math.max(0, input.eligibleFiles);
  const deepDefault = Math.min(25_000, Math.max(5_000, Math.ceil(eligible * 0.2)));
  const deepFileBudget = Math.max(
    100,
    Math.min(input.deepOverride ?? deepDefault, Math.max(eligible, 100), 100_000)
  );
  const semanticDefault = Math.min(
    100_000,
    Math.max(25_000, deepFileBudget * 4, Math.ceil(eligible * 0.6))
  );
  const semanticFileBudget = Math.max(
    deepFileBudget,
    Math.min(input.semanticOverride ?? semanticDefault, Math.max(eligible, deepFileBudget), 250_000)
  );
  const sourceDefault = Math.min(
    20_000,
    Math.max(2_000, Math.ceil(Math.min(eligible, deepFileBudget) * 0.25))
  );
  const sourceExtractionFileBudget = Math.max(
    100,
    Math.min(input.sourceOverride ?? sourceDefault, deepFileBudget, 50_000)
  );
  return { semanticFileBudget, deepFileBudget, sourceExtractionFileBudget };
}

function captureSourceFindings(
  contents: string,
  patterns: readonly { pattern: RegExp; detail: string }[],
  limit: number,
  acceptLine?: (line: string) => boolean
): SourceFinding[] {
  const findings: SourceFinding[] = [];
  const lines = contents.split(/\r?\n/);
  for (let index = 0; index < lines.length && findings.length < limit; index += 1) {
    if (acceptLine && !acceptLine(lines[index])) continue;
    for (const candidate of patterns) {
      const match = lines[index].match(candidate.pattern);
      const name = match?.[1]?.trim();
      if (!name) continue;
      findings.push({ name, line: index + 1, detail: candidate.detail });
      break;
    }
  }
  return findings;
}

const SYMBOL_PATTERNS = [
  {
    pattern: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
    detail: 'function',
  },
  {
    pattern: /^\s*(?:export\s+)?(?:abstract\s+)?(?:class|interface|enum|type)\s+([A-Za-z_$][\w$]*)/,
    detail: 'type',
  },
  {
    pattern: /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
    detail: 'value',
  },
  { pattern: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, detail: 'function' },
  { pattern: /^\s*class\s+([A-Za-z_]\w*)/, detail: 'type' },
  { pattern: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, detail: 'function' },
  { pattern: /^\s*type\s+([A-Za-z_]\w*)\s+/, detail: 'type' },
  {
    pattern:
      /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|abstract\s+|final\s+)*(?:class|interface|record|enum)\s+([A-Za-z_]\w*)/,
    detail: 'type',
  },
  {
    pattern:
      /^\s*(?:public|protected|internal)\s+(?:(?:static|virtual|override|abstract|async|sealed|final|synchronized|native|unsafe|partial|extern|new)\s+)*(?:<[^>]+>\s*)?[A-Za-z_$][\w$<>,.?\[\]: ]*\s+([A-Za-z_$][\w$]*)\s*\(/,
    detail: 'method',
  },
  {
    pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
    detail: 'function',
  },
  {
    pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|trait|enum|type)\s+([A-Za-z_]\w*)/,
    detail: 'type',
  },
  {
    pattern: /^\s*(?:public\s+|private\s+|protected\s+)?function\s+([A-Za-z_]\w*)/,
    detail: 'function',
  },
  { pattern: /^\s*(?:class|module|struct|protocol|mixin)\s+([A-Za-z_]\w*)/, detail: 'type' },
] as const;

const JAVASCRIPT_IMPORT_PATTERNS = [
  { pattern: /^\s*import(?:.+?from\s*)?["']([^"']+)["']/, detail: 'import' },
  { pattern: /require\(["']([^"']+)["']\)/, detail: 'require' },
] as const;

function captureSourceSymbols(file: string, contents: string, limit: number): SourceFinding[] {
  if (path.extname(file).toLowerCase() === '.py') {
    // Preserve module-level bindings throughout the file before indexing
    // members of dense classes.
    const topLevel = (line: string) => /^[^\s]/u.test(line);
    const moduleSymbols = captureSourceFindings(contents, SYMBOL_PATTERNS, limit, topLevel);
    return [
      ...moduleSymbols,
      ...captureSourceFindings(
        contents,
        SYMBOL_PATTERNS,
        limit - moduleSymbols.length,
        (line) => !topLevel(line)
      ),
    ];
  }
  const symbols = captureSourceFindings(contents, SYMBOL_PATTERNS, limit);
  if (ECMASCRIPT_SOURCE_EXTENSION.test(file)) {
    symbols.push(...captureJavaScriptObjectBindings(contents, limit - symbols.length));
  }
  return symbols;
}

const PYTHON_IMPORT_PATTERNS = [
  { pattern: /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+/, detail: 'import' },
  { pattern: /^\s*import\s+([A-Za-z0-9_.]+)(?:\s|$)/, detail: 'import' },
] as const;

const C_FAMILY_INCLUDE_PATTERNS = [
  { pattern: /^\s*#\s*include\s*["<]([^">]+)[">]/, detail: 'include' },
] as const;

const RUST_IMPORT_PATTERNS = [{ pattern: /^\s*use\s+([A-Za-z0-9_:*.-]+)/, detail: 'use' }] as const;

const JVM_IMPORT_PATTERNS = [
  { pattern: /^\s*import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;?/, detail: 'import' },
] as const;

const DOTNET_IMPORT_PATTERNS = [
  { pattern: /^\s*(?:global\s+)?using\s+([A-Za-z0-9_.]+)/, detail: 'using' },
] as const;

const GO_IMPORT_PATTERNS = [
  { pattern: /^\s*import\s+(?:[A-Za-z0-9_.]+\s+)?["']([^"']+)["']/, detail: 'import' },
] as const;

const RUBY_IMPORT_PATTERNS = [
  { pattern: /^\s*require(?:_relative)?\s+["']([^"']+)["']/, detail: 'require' },
] as const;

const PHP_IMPORT_PATTERNS = [{ pattern: /^\s*use\s+([A-Za-z0-9_\\]+)/, detail: 'use' }] as const;

const ELIXIR_IMPORT_PATTERNS = [
  { pattern: /^\s*(?:alias|import|require|use)\s+([A-Za-z0-9_.]+)/, detail: 'import' },
] as const;

const DART_IMPORT_PATTERNS = [
  { pattern: /^\s*import\s+["']([^"']+)["']/, detail: 'import' },
] as const;

const LUA_IMPORT_PATTERNS = [
  { pattern: /\brequire\s*\(?\s*["']([^"']+)["']/, detail: 'require' },
] as const;

const R_IMPORT_PATTERNS = [
  { pattern: /^\s*(?:library|require)\s*\(\s*["']?([^"')\s]+)["']?/, detail: 'import' },
] as const;

const GENERIC_IMPORT_PATTERNS = [
  ...JAVASCRIPT_IMPORT_PATTERNS,
  ...PYTHON_IMPORT_PATTERNS,
  { pattern: /^\s*(?:import|using|use)\s+([A-Za-z0-9_:.*\\/.-]+)/, detail: 'import' },
  ...RUBY_IMPORT_PATTERNS,
] as const;

function importPatternsForFile(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (
    ['.cjs', '.cts', '.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx', '.vue', '.svelte'].includes(
      extension
    )
  ) {
    return JAVASCRIPT_IMPORT_PATTERNS;
  }
  if (extension === '.py') return PYTHON_IMPORT_PATTERNS;
  if (['.c', '.cc', '.cpp', '.h', '.hpp'].includes(extension)) {
    return C_FAMILY_INCLUDE_PATTERNS;
  }
  if (extension === '.rs') return RUST_IMPORT_PATTERNS;
  if (['.java', '.kt', '.kts', '.scala'].includes(extension)) return JVM_IMPORT_PATTERNS;
  if (['.cs', '.fs', '.fsx', '.vb'].includes(extension)) return DOTNET_IMPORT_PATTERNS;
  if (extension === '.go') return GO_IMPORT_PATTERNS;
  if (extension === '.rb') return RUBY_IMPORT_PATTERNS;
  if (extension === '.php') return PHP_IMPORT_PATTERNS;
  if (['.ex', '.exs'].includes(extension)) return ELIXIR_IMPORT_PATTERNS;
  if (extension === '.dart') return DART_IMPORT_PATTERNS;
  if (extension === '.lua') return LUA_IMPORT_PATTERNS;
  if (extension === '.r') return R_IMPORT_PATTERNS;
  return GENERIC_IMPORT_PATTERNS;
}

function resolveLocalImportTarget(
  importerPath: string,
  specifier: string,
  candidateFiles: ReadonlySet<string>,
  projectRoot?: string,
  importKind?: string,
  aliasedBases: string[] = []
): string | null {
  const pythonImporter = path.extname(importerPath).toLowerCase() === '.py';
  const bases: string[] = [];
  if (pythonImporter) {
    const leadingDots = specifier.match(/^\.+/)?.[0].length ?? 0;
    let directory = leadingDots > 0 ? path.dirname(importerPath) : path.resolve(projectRoot ?? '');
    for (let level = 1; level < leadingDots; level += 1) directory = path.dirname(directory);
    const moduleName = specifier.slice(leadingDots).replace(/\./g, path.sep);
    bases.push(moduleName ? path.join(directory, moduleName) : directory);
  } else {
    if (specifier.startsWith('.')) {
      bases.push(path.resolve(path.dirname(importerPath), specifier));
    } else if (importKind === 'include') {
      bases.push(path.resolve(path.dirname(importerPath), specifier));
      if (projectRoot) bases.push(path.resolve(projectRoot, specifier));
    } else {
      bases.push(...aliasedBases);
    }
  }
  const candidates = new Set<string>();
  for (const base of bases) {
    candidates.add(base);
    const extension = path.extname(base).toLowerCase();
    const hasSourceExtension = SOURCE_EXTENSIONS.has(extension);
    if (pythonImporter) {
      candidates.add(`${base}.py`);
      candidates.add(path.join(base, '__init__.py'));
    }
    if (hasSourceExtension) {
      const withoutExtension = base.slice(0, -extension.length);
      if (['.js', '.jsx', '.mjs'].includes(extension)) {
        for (const replacement of ['.ts', '.tsx', '.js', '.jsx', '.mjs']) {
          candidates.add(`${withoutExtension}${replacement}`);
        }
      }
    } else {
      for (const sourceExtension of SOURCE_EXTENSIONS) {
        candidates.add(`${base}${sourceExtension}`);
        candidates.add(path.join(base, `index${sourceExtension}`));
      }
    }
  }
  return [...candidates].find((candidate) => candidateFiles.has(path.resolve(candidate))) ?? null;
}

function isCommentOnlyRouteMatch(filePath: string, line: string): boolean {
  const trimmed = line.trimStart();
  const extension = path.extname(filePath).toLowerCase();
  if (['.py', '.rb', '.sh', '.bash', '.zsh'].includes(extension)) return trimmed.startsWith('#');
  if (['.sql', '.lua', '.hs'].includes(extension)) return trimmed.startsWith('--');
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

function maskPythonCommentsAndDocstrings(filePath: string, contents: string): string {
  if (path.extname(filePath).toLowerCase() !== '.py') return contents;
  let quote: "'''" | '"""' | null = null;
  return contents
    .split(/\r?\n/)
    .map((line) => {
      let cursor = 0;
      let code = '';
      while (cursor < line.length) {
        if (quote) {
          const close = line.indexOf(quote, cursor);
          if (close < 0) return code;
          cursor = close + 3;
          quote = null;
          continue;
        }
        const single = line.indexOf("'''", cursor);
        const double = line.indexOf('"""', cursor);
        const comment = line.indexOf('#', cursor);
        const quoteAt = single < 0 ? double : double < 0 ? single : Math.min(single, double);
        if (comment >= 0 && (quoteAt < 0 || comment < quoteAt)) {
          code += line.slice(cursor, comment);
          break;
        }
        if (quoteAt < 0) {
          code += line.slice(cursor);
          break;
        }
        code += line.slice(cursor, quoteAt);
        quote = line.startsWith("'''", quoteAt) ? "'''" : '"""';
        cursor = quoteAt + 3;
      }
      return code;
    })
    .join('\n');
}

const ECMASCRIPT_SOURCE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/iu;

function maskJavaScriptCommentsAndTemplates(filePath: string, contents: string): string {
  if (!ECMASCRIPT_SOURCE_EXTENSION.test(filePath)) return contents;
  let blockComment = false;
  let template = false;
  let continuedQuote: "'" | '"' | null = null;
  return contents
    .split(/\r?\n/)
    .map((line) => {
      let output = '';
      let quote = continuedQuote;
      let maskContinuedString = quote !== null;
      continuedQuote = null;
      let escaped = false;
      for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        const next = line[index + 1];
        if (blockComment) {
          output += ' ';
          if (character === '*' && next === '/') {
            output += ' ';
            index += 1;
            blockComment = false;
          }
          continue;
        }
        if (template) {
          output += ' ';
          if (character === '`' && !escaped) template = false;
          escaped = character === '\\' && !escaped;
          if (character !== '\\') escaped = false;
          continue;
        }
        if (quote) {
          output += maskContinuedString ? ' ' : character;
          if (character === quote && !escaped) {
            quote = null;
            maskContinuedString = false;
          }
          escaped = character === '\\' && !escaped;
          if (character !== '\\') escaped = false;
          continue;
        }
        if (character === '/' && next === '/') {
          return output.padEnd(line.length, ' ');
        }
        if (character === '/' && next === '*') {
          output += '  ';
          index += 1;
          blockComment = true;
          continue;
        }
        if (character === '`') {
          output += ' ';
          template = true;
          escaped = false;
          continue;
        }
        if (character === "'" || character === '"') quote = character;
        output += character;
      }
      if (escaped) continuedQuote = quote;
      return output;
    })
    .join('\n');
}

function sourceCodeForExtraction(filePath: string, contents: string): string {
  return maskJavaScriptCommentsAndTemplates(
    filePath,
    maskPythonCommentsAndDocstrings(filePath, contents)
  );
}

const DESTRUCTURED_BINDING_KIND = 'destructured-binding';
const JAVASCRIPT_IDENTIFIER = String.raw`[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]{0,79}`;
const FLAT_OBJECT_BINDING = new RegExp(
  String.raw`^\s*(?:${JAVASCRIPT_IDENTIFIER}\s*:\s*|\.\.\.\s*)?(${JAVASCRIPT_IDENTIFIER})\s*$`,
  'u'
);

/** Index local names from flat declarations using the existing source symbol budget. */
function captureJavaScriptObjectBindings(contents: string, limit: number): SourceFinding[] {
  if (limit <= 0) return [];
  const bindings: SourceFinding[] = [];
  let line = 1;
  let lineOffset = 0;
  for (const match of contents.matchAll(
    /^[\t ]*(?:export[\t ]+)?(?:const|let|var)[\t ]+\{([^{}]{1,4096})\}\s*=(?!=|>)/gmu
  )) {
    const fields = match[1].split(',');
    if (fields.at(-1)?.trim() === '') fields.pop();
    const names = fields.map((field) => FLAT_OBJECT_BINDING.exec(field)?.[1]);
    // A partial split can turn text or identifiers inside a default expression
    // into apparent bindings. Accept a declaration only when every field matches.
    if (!names.every((name) => name !== undefined)) continue;
    let newline = contents.indexOf('\n', lineOffset);
    while (newline >= 0 && newline < match.index) {
      line += 1;
      lineOffset = newline + 1;
      newline = contents.indexOf('\n', lineOffset);
    }
    for (const name of names) {
      bindings.push({ name, line, detail: DESTRUCTURED_BINDING_KIND });
      if (bindings.length === limit) return bindings;
    }
  }
  return bindings;
}

function testReferenceIdentifiers(filePath: string, contents: string): string[] {
  const hashComments = ['.py', '.rb', '.sh', '.ex', '.exs', '.r', '.jl', '.pl', '.ps1'].includes(
    path.extname(filePath).toLowerCase()
  );
  const rust = path.extname(filePath).toLowerCase() === '.rs';
  let code = '';
  let cursor = 0;
  while (cursor < contents.length) {
    const rest = contents.slice(cursor);
    if (rest.startsWith('//') || (hashComments && rest.startsWith('#'))) {
      const end = contents.indexOf('\n', cursor);
      cursor = end < 0 ? contents.length : end;
      code += ' ';
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = contents.indexOf('*/', cursor + 2);
      cursor = end < 0 ? contents.length : end + 2;
      code += ' ';
      continue;
    }
    const raw = rust ? /^(?:br|r)(#{0,32})"/u.exec(rest) : null;
    if (raw) {
      const endMarker = `"${raw[1]}`;
      const end = contents.indexOf(endMarker, cursor + raw[0].length);
      cursor = end < 0 ? contents.length : end + endMarker.length;
      code += ' ';
      continue;
    }
    const character = contents[cursor];
    // Rust lifetime annotations are not character literals.
    const lifetime = rust && character === "'" ? /^'[A-Za-z_]\w*(?![\w'])/u.exec(rest) : null;
    if (lifetime && rest[lifetime[0].length] !== "'") {
      code += lifetime[0];
      cursor += lifetime[0].length;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      const triple = contents.startsWith(character.repeat(3), cursor);
      const delimiter = triple ? character.repeat(3) : character;
      cursor += delimiter.length;
      while (cursor < contents.length) {
        if (contents[cursor] === '\\') {
          cursor += 2;
          continue;
        }
        if (contents.startsWith(delimiter, cursor)) {
          cursor += delimiter.length;
          break;
        }
        cursor += 1;
      }
      code += ' ';
      continue;
    }
    code += character;
    cursor += 1;
  }
  const identifiers = new Set<string>();
  for (const match of code.matchAll(
    /\b([A-Za-z_]\w{2,79})\s*(?:\(|::|\.)|(?:[:*&]|->)\s*([A-Za-z_]\w{2,79})/gu
  )) {
    identifiers.add(match[1] ?? match[2]);
    if (identifiers.size >= 256) break;
  }
  return [...identifiers].sort();
}

const ROUTE_PATTERNS = [
  {
    pattern: /@(?:Get|Post|Put|Delete|Patch|Options|Head)\s*\(\s*["']([^"']*)["']/i,
    detail: 'decorated route',
  },
  {
    pattern:
      /\b(?:app|router|server|api|route|fastify|fiber)\.(?:get|post|put|delete|patch|options|head)\s*\(\s*["']([^"']+)["']/i,
    detail: 'router route',
  },
  {
    pattern:
      /@(?:GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\s*\([^"']*["']([^"']*)["']/,
    detail: 'mapped route',
  },
  {
    pattern: /\[Http(?:Get|Post|Put|Delete|Patch)\s*\(\s*["']([^"']*)["']/i,
    detail: 'HTTP route',
  },
  {
    pattern: /^\s*(?:get|post|put|delete|patch)\s+["']([^"']+)["']/i,
    detail: 'HTTP route',
  },
] as const;

const GO_ROUTE_PATTERNS = [
  {
    pattern: /@Router\s+([^\s]+)\s+\[(?:get|post|put|delete|patch|options|head)\]/i,
    detail: 'swagger route',
  },
  {
    pattern: /\b[A-Za-z_]\w*\.(?:GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD)\s*\(\s*["']([^"']+)["']/,
    detail: 'go router route',
  },
] as const;

const RUST_ROUTE_PATTERNS = [
  {
    pattern:
      /\.route\s*\(\s*["']([^"']+)["']\s*,\s*(?:routing::)?(?:get|post|put|delete|patch|options|head)\s*\(/i,
    detail: 'rust router route',
  },
] as const;

const DOTNET_ROUTE_PATTERNS = [
  {
    pattern: /\b[A-Za-z_]\w*\.Map(?:Get|Post|Put|Delete|Patch|Methods)\s*\(\s*["']([^"']+)["']/i,
    detail: 'dotnet route',
  },
  {
    pattern: /\b[A-Za-z_]\w*\.MapHealthChecks\s*\(\s*["']([^"']+)["']/i,
    detail: 'dotnet health route',
  },
] as const;

function routePatternsForFile(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.go') return [...ROUTE_PATTERNS, ...GO_ROUTE_PATTERNS];
  if (extension === '.rs') return [...ROUTE_PATTERNS, ...RUST_ROUTE_PATTERNS];
  if (extension === '.cs') return [...ROUTE_PATTERNS, ...DOTNET_ROUTE_PATTERNS];
  return ROUTE_PATTERNS;
}

function inferHttpMethod(routeLine: string, detail: string): string {
  if (detail === 'swagger route') {
    return (
      routeLine.match(/\[(get|post|put|delete|patch|options|head)\]/i)?.[1]?.toUpperCase() ?? 'HTTP'
    );
  }
  if (detail === 'rust router route') {
    return (
      routeLine
        .match(/,\s*(?:routing::)?(get|post|put|delete|patch|options|head)\s*\(/i)?.[1]
        ?.toUpperCase() ?? 'HTTP'
    );
  }
  if (detail === 'dotnet health route') return 'GET';
  if (detail === 'dotnet route') {
    return (
      routeLine.match(/\.Map(Get|Post|Put|Delete|Patch|Methods)\s*\(/i)?.[1]?.toUpperCase() ??
      'HTTP'
    );
  }
  return (
    routeLine
      .match(/(?:@|\.|\[|^\s*)(get|post|put|delete|patch|options|head)/i)?.[1]
      ?.toUpperCase() ?? 'HTTP'
  );
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableId(kind: string, key: string): string {
  return `wkg:${kind}:${hash(`${kind}\0${key}`).slice(0, 20)}`;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

function safeArtifact(value: string): string {
  const normalized = toPosix(value).replace(/^\.\//, '');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    return 'unknown';
  }
  return normalized;
}

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
      .sort();
  }
  const record = asRecord(value);
  return record
    ? Object.keys(record)
        .map((item) => item.trim())
        .filter(Boolean)
        .sort()
    : [];
}

function environmentKeys(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.split('=', 1)[0]?.trim() : ''))
      .filter((item): item is string => Boolean(item))
      .sort();
  }
  const record = asRecord(value);
  return record ? Object.keys(record).sort() : [];
}

function portableAttributes(
  attributes: Record<string, WorkspaceKnowledgeAttribute | undefined>
): Record<string, WorkspaceKnowledgeAttribute> {
  return Object.fromEntries(
    Object.entries(attributes)
      .filter((entry): entry is [string, WorkspaceKnowledgeAttribute] => entry[1] !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

async function listFiles(
  root: string,
  maxFiles: number,
  excludedRoots: readonly string[] = [],
  preserveReadErrors = false
): Promise<string[]> {
  const files: string[] = [];
  const queue = [root];
  const normalizedExcludedRoots = excludedRoots.map((candidate) => path.resolve(candidate));
  const isExcluded = (candidate: string): boolean => {
    const absolute = path.resolve(candidate);
    return normalizedExcludedRoots.some(
      (excluded) => absolute === excluded || absolute.startsWith(`${excluded}${path.sep}`)
    );
  };
  let head = 0;
  while (head < queue.length && files.length < maxFiles) {
    const current = queue[head++];
    let entries: fsExtra.Dirent[];
    try {
      entries = await fsExtra.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (preserveReadErrors && isFilesystemReadDenied(error)) throw error;
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const candidate = path.join(current, entry.name);
      if (isExcluded(candidate)) continue;
      if (entry.isDirectory()) {
        if (
          !IGNORED_DIRECTORIES.has(entry.name) &&
          !isPythonVirtualEnvironmentDirectory(entry.name)
        ) {
          queue.push(candidate);
        }
      } else if (entry.isFile()) {
        if (!isManagedArchitectureProjection(root, candidate)) files.push(candidate);
      }
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

type KnowledgeGraphFingerprintProject = {
  id: string;
  path: string;
  absolutePath?: string;
};

function resolveKnowledgeProjectRoot(
  workspacePath: string,
  project: { id?: string; path: string; absolutePath?: string },
  contract?: WorkspaceContract | null
): string {
  const contractProject = contract?.projects.find(
    (entry) =>
      entry.relativePath === project.path ||
      (project.id !== undefined &&
        (entry.slug === project.id || entry.relativePath === `external/${project.id}`))
  );
  return resolveWorkspaceProjectFilesystemPath(workspacePath, project.path, {
    ...(project.absolutePath || contractProject?.externalPath
      ? { absolutePath: project.absolutePath ?? contractProject?.externalPath }
      : {}),
  });
}

/** Resolve filesystem aliases before computing portable inventory-relative hashes. */
function canonicalFingerprintPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  try {
    return fsExtra.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function canonicalFingerprintFilePaths(rootInput: string, files: readonly string[]): string[] {
  const lexicalRoot = path.resolve(rootInput);
  const canonicalRoot = canonicalFingerprintPath(lexicalRoot);
  return files.map((file) => {
    const lexicalFile = path.resolve(file);
    const lexicalRelative = path.relative(lexicalRoot, lexicalFile);
    if (
      lexicalRelative === '' ||
      (lexicalRelative !== '..' &&
        !lexicalRelative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(lexicalRelative))
    ) {
      return path.resolve(canonicalRoot, lexicalRelative);
    }
    // Custom inventories can retain a different path spelling from the root.
    // Resolve those exceptional entries physically; normal filesystem scans
    // stay on the fast lexical path and avoid one realpath syscall per file.
    return canonicalFingerprintPath(lexicalFile);
  });
}

function resolveKnowledgeProjectFingerprintRoot(
  workspacePath: string,
  project: KnowledgeGraphFingerprintProject
): string {
  return canonicalFingerprintPath(resolveKnowledgeProjectRoot(workspacePath, project));
}

type KnowledgeGraphFingerprintInventories = {
  workspaceFiles?: readonly string[];
  projectFiles?: ReadonlyMap<string, readonly string[]>;
  workspaceInventory?: ProjectFileInventory;
  projectInventories?: ReadonlyMap<string, ProjectFileInventory>;
  scanBudgetsByProject?: ReadonlyMap<string, ProjectGraphScanBudget>;
};

async function contentHash(filePath: string, preserveReadErrors = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (preserveReadErrors && isFilesystemReadDenied(error)) {
        reject(error);
        return;
      }
      resolve(`unreadable:${error.code ?? 'unknown'}`);
    });
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

const execFileAsync = promisify(execFile);

async function gitOutput(cwd: string, args: string[]): Promise<Buffer> {
  const result = await execFileAsync('git', args, {
    cwd,
    encoding: 'buffer',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
}

function gitInventoryPathspecs(): string[] {
  return [
    '.',
    ...[...IGNORED_DIRECTORIES]
      .sort((left, right) => left.localeCompare(right))
      .map((directory) => `:(exclude,glob)**/${directory}/**`),
    ...[...GENERATED_AGENT_PROJECTION_BASENAMES]
      .sort((left, right) => left.localeCompare(right))
      .map((file) => `:(exclude,glob)**/${file}`),
    ...[...WORKSPAI_OPERATIONAL_PROJECTION_BASENAMES]
      .sort((left, right) => left.localeCompare(right))
      .map((file) => `:(exclude,glob)**/${file}`),
    ':(exclude,glob)**/.agents/skills/workspai-*/**',
    ':(exclude,glob)**/.amazonq/rules/workspai-*.md',
    ':(exclude,glob)**/.claude/rules/workspai-*.md',
    ':(exclude,glob)**/.claude/rules/rapidkit-*.md',
    ':(exclude,glob)**/.claude/skills/workspai-*/**',
    ':(exclude,glob)**/.cursor/rules/workspai-*.*',
    ':(exclude,glob)**/.cursor/rules/rapidkit-*.*',
    ':(exclude,glob)**/.cursor/skills/workspai-*/**',
    ':(exclude,glob)**/.grok/rules/workspai-*.md',
    ':(exclude,glob)**/.grok/skills/workspai-*/**',
    ':(exclude,glob)**/.github/agents/workspai-*.agent.md',
    ':(exclude,glob)**/.github/copilot-instructions.md',
    ':(exclude,glob)**/.github/instructions/workspai-*.md',
    ':(exclude,glob)**/.github/instructions/rapidkit-*.md',
    ':(exclude,glob)**/.github/prompts/workspai-*.md',
    ':(exclude,glob)**/.github/prompts/rapidkit-*.md',
    ':(exclude,glob)**/.github/skills/workspai-*/**',
    ':(exclude,glob)**/.github/skills/rapidkit-*/**',
    ':(exclude,glob)**/.windsurf/rules/workspai-*.md',
    ':(exclude,glob)**/.windsurfrules',
    ':(exclude,glob)**/.vscode/workspai-agent-hooks.json',
    ':(exclude,glob)**/.vscode/rapidkit-agent-hooks.json',
  ];
}

function parseNullSeparatedPaths(buffer: Buffer): string[] {
  return buffer
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((value) => value.replace(/\\/gu, '/'));
}

async function gitProjectFileInventory(
  root: string,
  fileLimit: number,
  excludedRoots: readonly string[] = []
): Promise<ProjectFileInventory | null> {
  try {
    await gitOutput(root, ['rev-parse', '--show-toplevel']);
    const pathspecs = gitInventoryPathspecs();
    const [staged, deleted, untracked] = await Promise.all([
      gitOutput(root, ['ls-files', '--stage', '-z', '--', ...pathspecs]),
      gitOutput(root, ['ls-files', '--deleted', '-z', '--', ...pathspecs]),
      gitOutput(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...pathspecs]),
    ]);
    const deletedPaths = new Set(parseNullSeparatedPaths(deleted));
    const trackedPaths = staged
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .flatMap((entry) => {
        const match = entry.match(/^(\d{6}) [0-9a-f]+ \d\t([\s\S]+)$/u);
        if (!match) return [];
        const [, mode, rawPath] = match;
        const relative = rawPath.replace(/\\/gu, '/');
        if (mode === '120000' || mode === '160000' || deletedPaths.has(relative)) return [];
        return [relative];
      });
    // The index mode alone is insufficient: a tracked regular file can be
    // replaced by an unstaged symlink. Validate the live worktree object so no
    // graph provider can follow a path outside the adopted project boundary.
    const safeWorktreePaths = await mapWithConcurrency(
      [...new Set([...trackedPaths, ...parseNullSeparatedPaths(untracked)])],
      64,
      async (relative) => {
        const normalizedRelative = path.normalize(relative);
        if (
          path.isAbsolute(normalizedRelative) ||
          normalizedRelative === '..' ||
          normalizedRelative.startsWith(`..${path.sep}`)
        )
          return null;
        const candidate = path.resolve(root, normalizedRelative);
        try {
          const stats = await fsExtra.lstat(candidate);
          return stats.isFile() && !stats.isSymbolicLink() ? relative : null;
        } catch {
          return null;
        }
      }
    );
    const verifiedPaths = safeWorktreePaths.filter(
      (relative): relative is string => relative !== null
    );
    const allFiles = verifiedPaths
      .map((relative) => path.resolve(root, ...relative.split('/').filter(Boolean)))
      .filter((candidate) => !isManagedArchitectureProjection(root, candidate))
      .filter(
        (candidate) =>
          !excludedRoots.some(
            (excludedRoot) =>
              candidate === path.resolve(excludedRoot) ||
              candidate.startsWith(`${path.resolve(excludedRoot)}${path.sep}`)
          )
      )
      .sort((left, right) => left.localeCompare(right));
    const truncated = allFiles.length > fileLimit;
    return {
      files: truncated ? balancedProjectFileSelection(allFiles, fileLimit, root) : allFiles,
      eligibleFileCount: allFiles.length,
      eligibleFileCountExact: true,
      truncated,
      fileLimit,
      strategy: 'git-index-worktree-v1',
    };
  } catch {
    return null;
  }
}

async function projectFileInventory(
  root: string,
  fileLimit: number,
  excludedRoots: readonly string[] = [],
  preserveReadErrors = false
): Promise<ProjectFileInventory> {
  const gitInventory = await gitProjectFileInventory(root, fileLimit, excludedRoots);
  if (gitInventory) return gitInventory;
  const observed = await listFiles(root, fileLimit + 1, excludedRoots, preserveReadErrors);
  const truncated = observed.length > fileLimit;
  return {
    files: truncated ? balancedProjectFileSelection(observed, fileLimit, root) : observed,
    eligibleFileCount: observed.length,
    eligibleFileCountExact: !truncated,
    truncated,
    fileLimit,
    strategy: 'filesystem-bfs-v1',
  };
}

async function gitFingerprintScope(input: {
  kind: 'workspace' | 'project';
  id: string;
  root: string;
  files: readonly string[];
  fileLimit: number;
  preserveReadErrors?: boolean;
}): Promise<WorkspaceKnowledgeGraphInputFingerprint['scopes'][number] | null> {
  try {
    // Ask Git for the repository-relative scope instead of comparing absolute
    // path strings. Windows may expose the same worktree through long and 8.3
    // names, macOS commonly aliases /var through /private/var, and junctions or
    // symlinks can create further equivalent spellings. Git already resolved
    // the cwd to its worktree, so --show-prefix is the authoritative boundary.
    const rawScopePrefix = (await gitOutput(input.root, ['rev-parse', '--show-prefix']))
      .toString('utf8')
      .trim()
      .replace(/\\/gu, '/');
    const scopePrefix = rawScopePrefix ? `${rawScopePrefix.replace(/^\/+|\/+$/gu, '')}/` : '';
    if (
      path.posix.isAbsolute(scopePrefix) ||
      scopePrefix === '../' ||
      scopePrefix.startsWith('../') ||
      scopePrefix.includes('/../')
    )
      return null;
    // The Git worktree fingerprint must cover the same bounded inventory as
    // graph providers. Managed `.workspai` outputs and other ignored trees can
    // be tracked by a repository, but refreshing those outputs must not make
    // the graph invalidate itself. Apply the inventory exclusions to every
    // Git probe instead of hashing the complete repository diff.
    const pathspecs = gitInventoryPathspecs();
    const [tree, diff, untracked, ignored, flags, gitLinks] = await Promise.all([
      gitOutput(input.root, ['ls-files', '--full-name', '-s', '--', ...pathspecs]),
      gitOutput(input.root, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--binary',
        'HEAD',
        '--',
        ...pathspecs,
      ]),
      gitOutput(input.root, [
        'ls-files',
        '--full-name',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...pathspecs,
      ]),
      gitOutput(input.root, [
        'ls-files',
        '--full-name',
        '--others',
        '--ignored',
        '--exclude-standard',
        '-z',
        '--',
        ...pathspecs,
      ]),
      gitOutput(input.root, ['ls-files', '-v', '--', ...pathspecs]),
      gitOutput(input.root, ['ls-files', '--full-name', '-s', '--', ...pathspecs]),
    ]);
    // Lowercase status marks assume-unchanged/skip-worktree files whose content
    // Git may intentionally hide from diff. Fall back to content hashing.
    if (
      flags
        .toString('utf8')
        .split(/\r?\n/u)
        .some((line) => /^[a-z] /u.test(line))
    )
      return null;
    const scannedFiles = input.files.map((file) => {
      const scopeRelative = toPosix(path.relative(input.root, file));
      return `${scopePrefix}${scopeRelative}`;
    });
    const initializedGitLinkIsScanned = gitLinks
      .toString('utf8')
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('160000 '))
      .map((line) => line.split('\t', 2)[1])
      .filter((value): value is string => Boolean(value))
      .map((value) => value.replace(/\\/gu, '/').replace(/\/$/u, ''))
      .some((gitLink) => scannedFiles.some((file) => file.startsWith(`${gitLink}/`)));
    // An initialized submodule has an independent worktree whose dirty content
    // is not fully represented by the parent diff. Fall back to content only
    // when graph inventory actually traverses that gitlink.
    if (initializedGitLinkIsScanned) return null;
    const inventory = new Set(scannedFiles);
    const extraPaths = Buffer.concat([untracked, ignored])
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((file) => file.replace(/\\/gu, '/'))
      .filter((file) => inventory.has(file));
    const extras = await mapWithConcurrency(
      [...new Set(extraPaths)].sort((left, right) => left.localeCompare(right)),
      16,
      async (repositoryRelativePath) => {
        const scopeRelativePath = scopePrefix
          ? repositoryRelativePath.slice(scopePrefix.length)
          : repositoryRelativePath;
        return {
          path: scopeRelativePath,
          hash: await contentHash(
            path.resolve(input.root, ...scopeRelativePath.split('/').filter(Boolean)),
            input.preserveReadErrors
          ),
        };
      }
    );
    const hash = createHash('sha256');
    hash.update(`git-worktree-v2\0${input.kind}\0${input.id}\0${input.fileLimit}\0`);
    hash.update(tree);
    hash.update(createHash('sha256').update(diff).digest());
    for (const entry of extras) hash.update(`${entry.path}\0${entry.hash}\0`);
    return {
      kind: input.kind,
      id: input.id,
      strategy: 'git-worktree-v2',
      hash: hash.digest('hex'),
      fileCount: input.files.length,
      fileLimit: input.fileLimit,
      truncated: input.files.length >= input.fileLimit,
    };
  } catch (error) {
    if (input.preserveReadErrors && isFilesystemReadDenied(error)) throw error;
    return null;
  }
}

async function persistedGitFingerprintHash(input: {
  kind: 'workspace' | 'project';
  id: string;
  root: string;
  fileLimit: number;
  preserveReadErrors?: boolean;
  excludedRoots?: readonly string[];
}): Promise<string | null> {
  try {
    const rawScopePrefix = (await gitOutput(input.root, ['rev-parse', '--show-prefix']))
      .toString('utf8')
      .trim()
      .replace(/\\/gu, '/');
    const scopePrefix = rawScopePrefix ? `${rawScopePrefix.replace(/^\/+|\/+$/gu, '')}/` : '';
    if (
      path.posix.isAbsolute(scopePrefix) ||
      scopePrefix === '../' ||
      scopePrefix.startsWith('../') ||
      scopePrefix.includes('/../')
    ) {
      return null;
    }

    const pathspecs = gitInventoryPathspecs();
    const [tree, diff, untracked, flags] = await Promise.all([
      gitOutput(input.root, ['ls-files', '--full-name', '-s', '--', ...pathspecs]),
      gitOutput(input.root, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--binary',
        'HEAD',
        '--',
        ...pathspecs,
      ]),
      gitOutput(input.root, [
        'ls-files',
        '--full-name',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...pathspecs,
      ]),
      gitOutput(input.root, ['ls-files', '-v', '--', ...pathspecs]),
    ]);
    if (
      flags
        .toString('utf8')
        .split(/\r?\n/u)
        .some((line) => /^[a-z] /u.test(line))
    ) {
      return null;
    }

    // A compatible persisted git-worktree-v2 scope already proves the tracked
    // inventory. Recompute its exact digest from Git's content-addressed index
    // and worktree diff, then hash only safe untracked regular files. This
    // avoids lstat-ing every tracked file for each read-only graph query while
    // preserving additions, deletions, mode changes, dirty content, and
    // untracked-content invalidation.
    const excludedRoots = (input.excludedRoots ?? []).map((root) => path.resolve(root));
    const extras = (
      await mapWithConcurrency(
        [...new Set(parseNullSeparatedPaths(untracked))].sort((left, right) =>
          left.localeCompare(right)
        ),
        16,
        async (repositoryRelativePath) => {
          if (scopePrefix && !repositoryRelativePath.startsWith(scopePrefix)) return null;
          const scopeRelativePath = scopePrefix
            ? repositoryRelativePath.slice(scopePrefix.length)
            : repositoryRelativePath;
          const normalizedRelative = path.normalize(scopeRelativePath);
          if (
            !scopeRelativePath ||
            path.isAbsolute(normalizedRelative) ||
            normalizedRelative === '..' ||
            normalizedRelative.startsWith(`..${path.sep}`)
          ) {
            return null;
          }
          const absolutePath = path.resolve(input.root, normalizedRelative);
          if (
            excludedRoots.some(
              (root) => absolutePath === root || absolutePath.startsWith(`${root}${path.sep}`)
            ) ||
            isManagedArchitectureProjection(input.root, absolutePath)
          ) {
            return null;
          }
          try {
            const stats = await fsExtra.lstat(absolutePath);
            if (!stats.isFile() || stats.isSymbolicLink()) return null;
          } catch (error) {
            if (input.preserveReadErrors && isFilesystemReadDenied(error)) throw error;
            return null;
          }
          return {
            path: scopeRelativePath,
            hash: await contentHash(absolutePath, input.preserveReadErrors),
          };
        }
      )
    ).filter((entry): entry is { path: string; hash: string } => entry !== null);

    const digest = createHash('sha256');
    digest.update(`git-worktree-v2\0${input.kind}\0${input.id}\0${input.fileLimit}\0`);
    digest.update(tree);
    digest.update(createHash('sha256').update(diff).digest());
    for (const entry of extras) digest.update(`${entry.path}\0${entry.hash}\0`);
    return digest.digest('hex');
  } catch (error) {
    if (input.preserveReadErrors && isFilesystemReadDenied(error)) throw error;
    return null;
  }
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(values.length, 1)) },
    async () => {
      while (cursor < values.length) {
        const index = cursor++;
        results[index] = await operation(values[index]);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

async function fingerprintScope(input: {
  kind: 'workspace' | 'project';
  id: string;
  root: string;
  files: readonly string[];
  fileLimit: number;
  preserveReadErrors?: boolean;
  eligibleFileCount?: number;
  eligibleFileCountExact?: boolean;
  inventoryStrategy?: ProjectFileInventory['strategy'];
  selection?: WorkspaceKnowledgeGraphInputFingerprint['scopes'][number]['selection'];
}): Promise<WorkspaceKnowledgeGraphInputFingerprint['scopes'][number]> {
  const root = canonicalFingerprintPath(input.root);
  const inventory = [...new Set(canonicalFingerprintFilePaths(input.root, input.files))].sort(
    (left, right) => left.localeCompare(right)
  );
  const eligibleFileCount = input.eligibleFileCount ?? inventory.length;
  const truncated = eligibleFileCount > input.fileLimit || inventory.length > input.fileLimit;
  const boundedFiles = inventory.slice(0, input.fileLimit);
  const gitFingerprint = await gitFingerprintScope({ ...input, root, files: boundedFiles });
  const inventoryMetadata = {
    eligibleFileCount,
    eligibleFileCountExact: input.eligibleFileCountExact ?? !truncated,
    inventoryMode: truncated ? ('emergency-bounded' as const) : ('complete' as const),
    ...(input.inventoryStrategy ? { inventoryStrategy: input.inventoryStrategy } : {}),
    ...(input.selection ? { selection: input.selection } : {}),
  };
  if (gitFingerprint) {
    return { ...gitFingerprint, fileCount: boundedFiles.length, truncated, ...inventoryMetadata };
  }
  const entries = await mapWithConcurrency(boundedFiles, 16, async (filePath) => ({
    path: toPosix(path.relative(root, filePath)),
    hash: await contentHash(filePath, input.preserveReadErrors),
  }));
  entries.sort((left, right) => left.path.localeCompare(right.path));
  const hash = createHash('sha256');
  hash.update(`content-merkle-v1\0${input.kind}\0${input.id}\0${input.fileLimit}\0`);
  for (const entry of entries) hash.update(`${entry.path}\0${entry.hash}\0`);
  return {
    kind: input.kind,
    id: input.id,
    strategy: 'content-merkle-v1',
    hash: hash.digest('hex'),
    fileCount: entries.length,
    fileLimit: input.fileLimit,
    truncated,
    ...inventoryMetadata,
  };
}

/**
 * Hash the complete eligible file inventories consumed by integrated graph
 * providers. Only the explicit emergency bound may truncate a scope. Paths
 * are scoped and portable; contents, additions, deletions and renames all
 * change the resulting Merkle-style digest.
 */
export async function computeWorkspaceKnowledgeGraphInputFingerprint(input: {
  workspacePath: string;
  projects: readonly KnowledgeGraphFingerprintProject[];
  projectFileLimit: number;
  workspaceFileLimit: number;
  inventories?: KnowledgeGraphFingerprintInventories;
}): Promise<WorkspaceKnowledgeGraphInputFingerprint> {
  const workspacePath = canonicalFingerprintPath(input.workspacePath);
  const projects = [...input.projects].sort((left, right) => left.id.localeCompare(right.id));
  const projectRoots = projects.map((project) =>
    resolveKnowledgeProjectFingerprintRoot(workspacePath, project)
  );
  const workspaceInventory =
    input.inventories?.workspaceInventory ??
    (input.inventories?.workspaceFiles
      ? {
          files: [...input.inventories.workspaceFiles],
          eligibleFileCount: input.inventories.workspaceFiles.length,
          eligibleFileCountExact:
            input.inventories.workspaceFiles.length <= input.workspaceFileLimit,
          truncated: input.inventories.workspaceFiles.length > input.workspaceFileLimit,
          fileLimit: input.workspaceFileLimit,
          strategy: 'filesystem-bfs-v1' as const,
        }
      : await projectFileInventory(workspacePath, input.workspaceFileLimit, projectRoots));
  const scopedWorkspaceFiles = workspaceInventory.files.filter(
    (file) => !projectRoots.some((root) => file === root || file.startsWith(`${root}${path.sep}`))
  );
  const scopedWorkspaceInventory: ProjectFileInventory = {
    ...workspaceInventory,
    files: scopedWorkspaceFiles,
    eligibleFileCount:
      workspaceInventory.eligibleFileCountExact && !workspaceInventory.truncated
        ? scopedWorkspaceFiles.length
        : workspaceInventory.eligibleFileCount,
  };
  const scopes = await Promise.all([
    fingerprintScope({
      kind: 'workspace',
      id: 'workspace',
      root: workspacePath,
      files: scopedWorkspaceInventory.files,
      fileLimit: input.workspaceFileLimit,
      eligibleFileCount: scopedWorkspaceInventory.eligibleFileCount,
      eligibleFileCountExact: scopedWorkspaceInventory.eligibleFileCountExact,
      inventoryStrategy: scopedWorkspaceInventory.strategy,
    }),
    ...projects.map(async (project) => {
      const root = resolveKnowledgeProjectFingerprintRoot(workspacePath, project);
      const providedFiles = input.inventories?.projectFiles?.get(project.id);
      const inventory =
        input.inventories?.projectInventories?.get(project.id) ??
        (providedFiles
          ? {
              files: [...providedFiles],
              eligibleFileCount: providedFiles.length,
              eligibleFileCountExact: providedFiles.length <= input.projectFileLimit,
              truncated: providedFiles.length > input.projectFileLimit,
              fileLimit: input.projectFileLimit,
              strategy: 'filesystem-bfs-v1' as const,
            }
          : await projectFileInventory(root, input.projectFileLimit));
      const budget = input.inventories?.scanBudgetsByProject?.get(project.id);
      return fingerprintScope({
        kind: 'project',
        id: project.id,
        root,
        files: inventory.files,
        fileLimit: input.projectFileLimit,
        eligibleFileCount: inventory.eligibleFileCount,
        eligibleFileCountExact: inventory.eligibleFileCountExact,
        inventoryStrategy: inventory.strategy,
        ...(budget
          ? {
              selection: {
                strategy: 'component-language-round-robin-v1' as const,
                semanticFileCount: Math.min(inventory.files.length, budget.semanticFileBudget),
                semanticFileBudget: budget.semanticFileBudget,
                deepFileCount: Math.min(inventory.files.length, budget.deepFileBudget),
                deepFileBudget: budget.deepFileBudget,
                sourceExtractionFileBudget: budget.sourceExtractionFileBudget,
              },
            }
          : {}),
      });
    }),
  ]);
  scopes.sort(
    (left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id)
  );
  return workspaceKnowledgeGraphInputAggregate(scopes);
}

function workspaceKnowledgeGraphInputAggregate(
  inputScopes: readonly WorkspaceKnowledgeGraphInputFingerprint['scopes'][number][]
): WorkspaceKnowledgeGraphInputFingerprint {
  const scopes = [...inputScopes].sort(
    (left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id)
  );
  const hash = createHash('sha256');
  hash.update('workspace-knowledge-graph-inputs.v1\0hybrid-git-content-v2\0');
  for (const scope of scopes) {
    hash.update(
      `${scope.kind}\0${scope.id}\0${scope.hash}\0${scope.fileCount}\0${scope.fileLimit}\0${scope.truncated}\0${scope.eligibleFileCount ?? scope.fileCount}\0${scope.eligibleFileCountExact ?? !scope.truncated}\0${scope.inventoryMode ?? (scope.truncated ? 'emergency-bounded' : 'complete')}\0${scope.inventoryStrategy ?? 'unknown'}\0${scope.selection ? hashCanonicalJson(scope.selection) : ''}\0`
    );
  }
  return {
    schemaVersion: 'workspace-knowledge-graph-inputs.v1',
    strategy: 'hybrid-git-content-v2',
    hashAlgorithm: 'sha256',
    hash: hash.digest('hex'),
    scopes,
  };
}

/**
 * Verify a persisted graph fingerprint against live inputs. Git-backed scopes
 * use the exact git-worktree-v2 digest without walking every tracked file;
 * scopes that cannot prove that fast path fall back to the complete inventory.
 */
export type WorkspaceGraphInputFinding = {
  scope: { kind: 'workspace' | 'project'; id: string };
  reason:
    | 'aggregate-mismatch'
    | 'membership-mismatch'
    | 'content-changed'
    | 'inventory-changed'
    | 'scan-failed';
  expectedHash?: string;
  actualHash?: string;
};

export type WorkspaceGraphInputValidation = {
  matches: boolean;
  findings: WorkspaceGraphInputFinding[];
  omittedFindings: number;
};

/** Read-only diagnostics use logical scopes and hashes, never absolute paths or contents. */
export async function inspectWorkspaceKnowledgeGraphInputs(input: {
  workspacePath: string;
  projects: readonly KnowledgeGraphFingerprintProject[];
  expected: WorkspaceKnowledgeGraphInputFingerprint;
  preserveReadErrors?: boolean;
}): Promise<WorkspaceGraphInputValidation> {
  const findings: WorkspaceGraphInputFinding[] = [];
  let omittedFindings = 0;
  const add = (finding: WorkspaceGraphInputFinding): void => {
    if (findings.length < 8) findings.push(finding);
    else omittedFindings += 1;
  };
  const result = (): WorkspaceGraphInputValidation => ({
    matches: findings.length === 0 && omittedFindings === 0,
    findings,
    omittedFindings,
  });
  if (workspaceKnowledgeGraphInputAggregate(input.expected.scopes).hash !== input.expected.hash) {
    add({ scope: { kind: 'workspace', id: 'workspace' }, reason: 'aggregate-mismatch' });
    return result();
  }
  const workspacePath = canonicalFingerprintPath(input.workspacePath);
  const projects = [...input.projects].sort((left, right) => left.id.localeCompare(right.id));
  const projectRoots = projects.map((project) =>
    resolveKnowledgeProjectFingerprintRoot(workspacePath, project)
  );
  const projectById = new Map(projects.map((project) => [project.id, project] as const));
  const expectedIds = input.expected.scopes
    .filter((scope) => scope.kind === 'project')
    .map((scope) => scope.id)
    .sort();
  if (JSON.stringify(expectedIds) !== JSON.stringify(projects.map((project) => project.id))) {
    add({ scope: { kind: 'workspace', id: 'workspace' }, reason: 'membership-mismatch' });
  }

  for (const expectedScope of input.expected.scopes) {
    const scope = { kind: expectedScope.kind, id: expectedScope.id };
    try {
      const project =
        expectedScope.kind === 'project' ? projectById.get(expectedScope.id) : undefined;
      if (expectedScope.kind === 'project' && !project) {
        add({ scope, reason: 'membership-mismatch' });
        continue;
      }
      const root = project
        ? resolveKnowledgeProjectFingerprintRoot(workspacePath, project)
        : workspacePath;

      if (expectedScope.strategy === 'git-worktree-v2') {
        const actualHash = await persistedGitFingerprintHash({
          kind: expectedScope.kind,
          id: expectedScope.id,
          root,
          fileLimit: expectedScope.fileLimit,
          preserveReadErrors: input.preserveReadErrors,
          ...(expectedScope.kind === 'workspace' ? { excludedRoots: projectRoots } : {}),
        });
        if (actualHash !== null) {
          if (actualHash !== expectedScope.hash)
            add({ scope, reason: 'content-changed', expectedHash: expectedScope.hash, actualHash });
          continue;
        }
      }

      const rawInventory = await projectFileInventory(
        root,
        expectedScope.fileLimit,
        expectedScope.kind === 'workspace' ? projectRoots : [],
        input.preserveReadErrors
      );
      const files =
        expectedScope.kind === 'workspace'
          ? rawInventory.files.filter(
              (file) =>
                !projectRoots.some(
                  (projectRoot) =>
                    file === projectRoot || file.startsWith(`${projectRoot}${path.sep}`)
                )
            )
          : rawInventory.files;
      const inventory: ProjectFileInventory = {
        ...rawInventory,
        files,
        eligibleFileCount:
          rawInventory.eligibleFileCountExact && !rawInventory.truncated
            ? files.length
            : rawInventory.eligibleFileCount,
      };
      const selection = expectedScope.selection
        ? {
            strategy: 'component-language-round-robin-v1' as const,
            semanticFileCount: Math.min(
              inventory.files.length,
              expectedScope.selection.semanticFileBudget
            ),
            semanticFileBudget: expectedScope.selection.semanticFileBudget,
            deepFileCount: Math.min(inventory.files.length, expectedScope.selection.deepFileBudget),
            deepFileBudget: expectedScope.selection.deepFileBudget,
            sourceExtractionFileBudget: expectedScope.selection.sourceExtractionFileBudget,
          }
        : undefined;
      const actualScope = await fingerprintScope({
        kind: expectedScope.kind,
        id: expectedScope.id,
        root,
        files: inventory.files,
        fileLimit: expectedScope.fileLimit,
        preserveReadErrors: input.preserveReadErrors,
        eligibleFileCount: inventory.eligibleFileCount,
        eligibleFileCountExact: inventory.eligibleFileCountExact,
        inventoryStrategy: inventory.strategy,
        ...(selection ? { selection } : {}),
      });
      if (hashCanonicalJson(actualScope) !== hashCanonicalJson(expectedScope)) {
        add({
          scope,
          reason: actualScope.hash !== expectedScope.hash ? 'content-changed' : 'inventory-changed',
          expectedHash: expectedScope.hash,
          actualHash: actualScope.hash,
        });
      }
    } catch (error) {
      if (input.preserveReadErrors && isFilesystemReadDenied(error)) throw error;
      add({ scope, reason: 'scan-failed' });
    }
  }
  return result();
}

/** Compatibility predicate; diagnostic reads retain the same fingerprint checks. */
export async function workspaceKnowledgeGraphInputsMatchLiveState(input: {
  workspacePath: string;
  projects: readonly KnowledgeGraphFingerprintProject[];
  expected: WorkspaceKnowledgeGraphInputFingerprint;
}): Promise<boolean> {
  return (await inspectWorkspaceKnowledgeGraphInputs(input)).matches;
}

async function readStructuredDocuments(filePath: string): Promise<JsonRecord[]> {
  const contents = await fsExtra.readFile(filePath, 'utf8');
  if (filePath.toLowerCase().endsWith('.json')) {
    const parsed = JSON.parse(contents) as unknown;
    const record = asRecord(parsed);
    return record ? [record] : [];
  }
  return parseAllDocuments(contents, { logLevel: 'silent' })
    .map((document) => asRecord(document.toJSON()))
    .filter((document): document is JsonRecord => document !== null);
}

function uniqueInventoryFiles(context: ProviderContext): string[] {
  return [
    ...new Set([
      ...context.workspaceFiles,
      ...context.projects.flatMap((project) => context.filesByProject.get(project.id) ?? []),
    ]),
  ].sort((a, b) => a.localeCompare(b));
}

function isOpenApiCandidate(file: string): boolean {
  return /^(?:openapi|swagger)(?:\.[^.]+)?\.(?:json|ya?ml)$/i.test(path.basename(file));
}

function isInterfaceContractCandidate(file: string): boolean {
  const base = path.basename(file).toLowerCase();
  return (
    /\.(?:graphql|gql|proto)$/.test(base) || /^asyncapi(?:\.[^.]+)?\.(?:json|ya?ml)$/.test(base)
  );
}

function isInfrastructureCandidate(file: string): boolean {
  const base = path.basename(file);
  const normalized = toPosix(file);
  const isDevelopmentContainer = /(?:^|\/)\.devcontainer(?:\/|$)/i.test(normalized);
  return (
    (!isDevelopmentContainer && /^Dockerfile(?:\..+)?$/i.test(base)) ||
    /\.tf$/i.test(base) ||
    base === 'Chart.yaml'
  );
}

function isDocumentationCandidate(file: string): boolean {
  return /(?:^|[\\/])(?:README|ARCHITECTURE|CONTRIBUTING|SECURITY)\.md$/i.test(file);
}

function isCiWorkflowCandidate(root: string, file: string): boolean {
  const relative = toPosix(path.relative(root, file));
  return (
    /^\.github\/workflows\/.+\.ya?ml$/i.test(relative) ||
    /^(?:\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|Jenkinsfile|bitbucket-pipelines\.ya?ml|\.woodpecker\.ya?ml|\.drone\.ya?ml|\.travis\.ya?ml|appveyor\.ya?ml)$/i.test(
      relative
    ) ||
    /^\.circleci\/config\.ya?ml$/i.test(relative) ||
    /^\.buildkite\/pipeline\.ya?ml$/i.test(relative) ||
    /^\.tekton\/.+\.ya?ml$/i.test(relative) ||
    /^prow\/[^/]+\.(?:sh|py)$/i.test(relative)
  );
}

function isDecisionCandidate(root: string, file: string): boolean {
  const relative = toPosix(path.relative(root, file));
  return (
    /(?:^|\/)(?:adr|adrs|decisions)(?:\/).+\.md$/i.test(relative) ||
    /(?:^|\/)ADR[-_0-9].+\.md$/i.test(relative)
  );
}

async function composeCandidateFiles(context: ProviderContext): Promise<string[]> {
  const candidates = new Set<string>();
  for (const root of [context.workspacePath, ...context.projects.map((project) => project.root)]) {
    for (const name of [
      'compose.yml',
      'compose.yaml',
      'docker-compose.yml',
      'docker-compose.yaml',
    ]) {
      const candidate = path.join(root, name);
      if (await fsExtra.pathExists(candidate)) candidates.add(candidate);
    }
  }
  for (const file of uniqueInventoryFiles(context)) {
    if (/^(?:docker-)?compose(?:\.[a-z0-9_-]+)*\.ya?ml$/i.test(path.basename(file))) {
      candidates.add(file);
    }
  }
  return [...candidates].sort((a, b) => a.localeCompare(b));
}

async function ownershipCandidateFiles(context: ProviderContext): Promise<string[]> {
  const roots = [context.workspacePath, ...context.projects.map((project) => project.root)];
  const candidates = roots.flatMap((root) => [
    path.join(root, 'CODEOWNERS'),
    path.join(root, '.github', 'CODEOWNERS'),
    path.join(root, '.gitlab', 'CODEOWNERS'),
    path.join(root, 'docs', 'CODEOWNERS'),
  ]);
  for (const file of uniqueInventoryFiles(context)) {
    if (path.basename(file) === 'OWNERS') candidates.push(file);
  }
  const existing = await Promise.all(
    candidates.map(async (candidate) => ((await fsExtra.pathExists(candidate)) ? candidate : null))
  );
  return [...new Set(existing.filter((candidate): candidate is string => Boolean(candidate)))].sort(
    (a, b) => a.localeCompare(b)
  );
}

function ciCandidateFiles(context: ProviderContext): string[] {
  const inventories = [
    { root: context.workspacePath, files: context.workspaceFiles },
    ...context.projects.map((project) => ({
      root: project.root,
      files: context.filesByProject.get(project.id) ?? [],
    })),
  ];
  return [
    ...new Set(
      inventories.flatMap((inventory) =>
        inventory.files.filter((file) => isCiWorkflowCandidate(inventory.root, file))
      )
    ),
  ].sort((a, b) => a.localeCompare(b));
}

async function kubernetesCandidateFiles(context: ProviderContext): Promise<string[]> {
  const candidates: string[] = [];
  for (const file of uniqueInventoryFiles(context)) {
    if (!/\.ya?ml$/i.test(file)) continue;
    try {
      const documents = await readStructuredDocuments(file);
      if (
        documents.some((document) => {
          const metadata = asRecord(document.metadata);
          return Boolean(
            stringValue(document.apiVersion) &&
            stringValue(document.kind) &&
            stringValue(metadata?.name)
          );
        })
      ) {
        candidates.push(file);
      }
    } catch {
      // Parse failures are handled by the provider when a path-based manifest
      // candidate reaches execution.
    }
  }
  return candidates.sort((a, b) => a.localeCompare(b));
}

function projectForFile(projects: ResolvedProject[], filePath: string): ResolvedProject | null {
  const absolute = path.resolve(filePath);
  return (
    projects
      .filter(
        (project) => absolute === project.root || absolute.startsWith(`${project.root}${path.sep}`)
      )
      .sort((a, b) => b.root.length - a.root.length)[0] ?? null
  );
}

class KnowledgeGraphState {
  readonly entities = new Map<string, WorkspaceKnowledgeEntity>();
  readonly relations = new Map<string, WorkspaceKnowledgeRelation>();
  readonly proofs = new Map<string, WorkspaceKnowledgeProof>();
  readonly providers: WorkspaceKnowledgeProviderRun[] = [];
  readonly diagnostics: WorkspaceKnowledgeDiagnostic[] = [];
  private readonly contentHashes = new Map<string, string | null>();
  private readonly attributeConflicts = new Set<string>();
  private readonly emptyLabelDiagnostics = new Set<string>();

  constructor(
    readonly workspacePath: string,
    readonly now: Date,
    readonly workspaceName: string
  ) {}

  artifactPath(filePath: string, project?: ResolvedProject | null): string {
    if (project) {
      const relative = toPosix(path.relative(project.root, filePath));
      return safeArtifact(path.posix.join(project.artifactPrefix, relative));
    }
    return safeArtifact(path.relative(this.workspacePath, filePath));
  }

  async addProof(input: {
    provider: string;
    artifact: string;
    absolutePath?: string;
    pointer?: string;
    line?: number;
    column?: number;
    derivation?: WorkspaceKnowledgeDerivation;
    trust?: WorkspaceKnowledgeTrust;
    confidence?: WorkspaceKnowledgeConfidence;
    detail?: string;
  }): Promise<string> {
    let contentHash: string | undefined;
    if (input.absolutePath) {
      if (!this.contentHashes.has(input.absolutePath)) {
        try {
          this.contentHashes.set(
            input.absolutePath,
            hash(await fsExtra.readFile(input.absolutePath))
          );
        } catch {
          this.contentHashes.set(input.absolutePath, null);
        }
      }
      contentHash = this.contentHashes.get(input.absolutePath) ?? undefined;
    }
    const artifact = safeArtifact(input.artifact);
    const id = stableId(
      'proof',
      [input.provider, artifact, input.pointer ?? '', input.line ?? '', input.detail ?? ''].join(
        '\0'
      )
    );
    if (!this.proofs.has(id)) {
      this.proofs.set(id, {
        id,
        provider: input.provider,
        artifact,
        ...(input.pointer ? { pointer: input.pointer } : {}),
        ...(input.line ? { line: input.line } : {}),
        ...(input.column ? { column: input.column } : {}),
        ...(contentHash ? { contentHash } : {}),
        observedAt: this.now.toISOString(),
        derivation: input.derivation ?? 'extracted',
        trust: input.trust ?? 'observed',
        confidence: input.confidence ?? 'high',
        freshness: 'fresh',
        ...(input.detail ? { detail: input.detail } : {}),
      });
    }
    return id;
  }

  addEntity(input: {
    kind: WorkspaceKnowledgeEntityKind;
    key: string;
    label: string;
    projectId?: string;
    aliases?: string[];
    attributes?: Record<string, WorkspaceKnowledgeAttribute | undefined>;
    proofIds?: string[];
    mergeArrayAttributes?: string[];
  }): string {
    const id = stableId(input.kind, input.key);
    const attributes = portableAttributes(input.attributes ?? {});
    const existing = this.entities.get(id);
    const requestedLabel = input.label.trim();
    const label = requestedLabel || existing?.label || input.key.trim() || input.kind;
    if (!requestedLabel && !this.emptyLabelDiagnostics.has(id)) {
      this.emptyLabelDiagnostics.add(id);
      this.diagnostics.push({
        code: 'graph.knowledge.empty_label_normalized',
        severity: 'warning',
        message: `An empty ${input.kind} label was normalized to ${label}.`,
        entityIds: [id],
        recommendation:
          'Inspect the provider proof and preserve a non-empty source identifier before publishing the entity.',
      });
    }
    const mergedAttributes = { ...(existing?.attributes ?? {}) };
    for (const [attribute, value] of Object.entries(attributes)) {
      if (
        attribute in mergedAttributes &&
        JSON.stringify(mergedAttributes[attribute]) !== JSON.stringify(value)
      ) {
        if (
          input.mergeArrayAttributes?.includes(attribute) &&
          Array.isArray(mergedAttributes[attribute]) &&
          Array.isArray(value)
        ) {
          mergedAttributes[attribute] = value;
          continue;
        }
        const conflictKey = `${id}\0${attribute}`;
        if (!this.attributeConflicts.has(conflictKey)) {
          this.attributeConflicts.add(conflictKey);
          this.diagnostics.push({
            code: 'graph.knowledge.attribute_conflict',
            severity: 'warning',
            message: `Conflicting ${attribute} values were observed for ${input.kind} ${label}.`,
            entityIds: [id],
            recommendation:
              'Inspect the entity proof paths and make the authoritative source explicit.',
          });
        }
        continue;
      }
      mergedAttributes[attribute] = value;
    }
    const aliases = [
      ...new Set(
        [...(existing?.identity.aliases ?? []), ...(input.aliases ?? [])]
          .map((alias) => alias.trim())
          .filter(Boolean)
      ),
    ].sort();
    const proofIds = [
      ...new Set([...(existing?.proofIds ?? []), ...(input.proofIds ?? [])]),
    ].sort();
    this.entities.set(id, {
      id,
      kind: input.kind,
      label,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      identity: {
        key: input.key,
        scope: input.projectId ? 'project' : 'workspace',
        aliases,
        fingerprint: hash(
          JSON.stringify({ kind: input.kind, key: input.key, attributes: mergedAttributes })
        ),
      },
      attributes: mergedAttributes,
      proofIds,
    });
    return id;
  }

  addRelation(input: {
    from: string;
    to: string;
    kind: WorkspaceKnowledgeRelationKind;
    derivation?: WorkspaceKnowledgeDerivation;
    trust?: WorkspaceKnowledgeTrust;
    confidence?: WorkspaceKnowledgeConfidence;
    proofIds: string[];
  }): string {
    const id = stableId('relation', `${input.from}\0${input.kind}\0${input.to}`);
    const existing = this.relations.get(id);
    const proofIds = [...new Set([...(existing?.proofIds ?? []), ...input.proofIds])].sort();
    const providerCount = new Set(
      proofIds.map((proofId) => this.proofs.get(proofId)?.provider).filter(Boolean)
    ).size;
    const requestedTrust = input.trust ?? existing?.trust ?? 'observed';
    const trust =
      providerCount >= 2 && requestedTrust !== 'ambiguous' ? 'corroborated' : requestedTrust;
    this.relations.set(id, {
      id,
      from: input.from,
      to: input.to,
      kind: input.kind,
      derivation: input.derivation ?? existing?.derivation ?? 'extracted',
      trust,
      confidence:
        trust === 'corroborated' ? 'high' : (input.confidence ?? existing?.confidence ?? 'high'),
      proofIds,
    });
    return id;
  }
}

function tomlTableSections(contents: string): Array<{ name: string; body: string }> {
  const sections: Array<{ name: string; body: string }> = [];
  let current: { name: string; lines: string[] } | null = null;
  for (const line of contents.split(/\r?\n/)) {
    const header =
      line.match(/^\s*\[\[([^\]]+)\]\]\s*(?:#.*)?$/)?.[1]?.trim() ??
      line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/)?.[1]?.trim();
    if (header) {
      if (current) sections.push({ name: current.name, body: current.lines.join('\n') });
      current = { name: header, lines: [] };
      continue;
    }
    current?.lines.push(line);
  }
  if (current) sections.push({ name: current.name, body: current.lines.join('\n') });
  return sections;
}

function quotedTomlValues(value: string): string[] {
  return [...value.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
}

function extractTomlArrayAssignment(body: string, key: string): string[] {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assignment = new RegExp(`^\\s*${escapedKey}\\s*=\\s*\\[`, 'm').exec(body);
  if (!assignment) return [];
  const start = assignment.index + assignment[0].lastIndexOf('[');
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let index = start + 1; index < body.length; index += 1) {
    const character = body[index];
    if (quote) {
      if (character === quote && !escaped) quote = null;
      escaped = character === '\\' && !escaped;
      if (character !== '\\') escaped = false;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === ']') return quotedTomlValues(body.slice(start + 1, index));
  }
  return [];
}

function pythonRequirementName(requirement: string): string {
  return requirement.trim().match(/^([A-Za-z0-9][A-Za-z0-9_.-]*)/)?.[1] ?? '';
}

function cargoDependencyName(dependency: string): string {
  return dependency.replace(
    /\.(?:workspace|version|path|git|optional|features|default-features|package)$/,
    ''
  );
}

type CargoWorkspacePackageDefaults = {
  edition?: string;
  rustVersion?: string;
  version?: string;
};

function cargoWorkspacePackageDefaults(contents: string): CargoWorkspacePackageDefaults {
  const workspacePackage = tomlTableSections(contents).find(
    ({ name }) => name === 'workspace.package'
  )?.body;
  if (!workspacePackage) return {};
  const value = (key: string): string | undefined => {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return workspacePackage.match(
      new RegExp(`^\\s*${escapedKey}\\s*=\\s*["']([^"']+)["']`, 'm')
    )?.[1];
  };
  return {
    edition: value('edition'),
    rustVersion: value('rust-version'),
    version: value('version'),
  };
}

function cargoPackageValue(
  contents: string,
  key: string,
  workspaceDefault: string | undefined
): string | undefined {
  const packageBody = tomlTableSections(contents).find(({ name }) => name === 'package')?.body;
  if (!packageBody) return workspaceDefault;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const explicit = packageBody.match(
    new RegExp(`^\\s*${escapedKey}\\s*=\\s*["']([^"']+)["']`, 'm')
  )?.[1];
  if (explicit) return explicit;
  const inheritsWorkspace = new RegExp(
    `^\\s*${escapedKey}(?:\\.workspace\\s*=\\s*true|\\s*=\\s*\\{[^}]*\\bworkspace\\s*=\\s*true[^}]*\\})`,
    'm'
  ).test(packageBody);
  return inheritsWorkspace ? workspaceDefault : undefined;
}

function rustToolchainMetadata(contents: string): {
  channel?: string;
  profile?: string;
  components: string[];
  targets: string[];
} {
  const toolchain = tomlTableSections(contents).find(({ name }) => name === 'toolchain')?.body;
  if (!toolchain) return { components: [], targets: [] };
  const value = (key: string): string | undefined => {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return toolchain.match(new RegExp(`^\\s*${escapedKey}\\s*=\\s*["']([^"']+)["']`, 'm'))?.[1];
  };
  return {
    channel: value('channel'),
    profile: value('profile'),
    components: extractTomlArrayAssignment(toolchain, 'components').sort(),
    targets: extractTomlArrayAssignment(toolchain, 'targets').sort(),
  };
}

function parseManifestMetadata(
  filePath: string,
  contents: string,
  cargoWorkspaceDefaults: CargoWorkspacePackageDefaults = {}
): {
  ecosystem: string;
  name?: string;
  version?: string;
  dependencies: string[];
  metadata?: Record<string, WorkspaceKnowledgeAttribute>;
} {
  const name = path.basename(filePath);
  try {
    if (name === 'package.json' || name === 'composer.json') {
      const payload = JSON.parse(contents) as JsonRecord;
      return {
        ecosystem: name === 'package.json' ? 'npm' : 'composer',
        name: stringValue(payload.name),
        version: stringValue(payload.version),
        dependencies: [
          ...stringArray(payload.dependencies),
          ...stringArray(payload.devDependencies),
          ...stringArray(payload['require']),
          ...stringArray(payload['require-dev']),
        ]
          .filter((value, index, values) => values.indexOf(value) === index)
          .sort(),
        metadata:
          name === 'package.json'
            ? {
                entrypoints: [
                  stringValue(payload.main),
                  stringValue(payload.module),
                  stringValue(payload.types),
                ].filter((value): value is string => Boolean(value)),
                exports: asRecord(payload.exports)
                  ? Object.keys(asRecord(payload.exports) as JsonRecord).sort()
                  : stringValue(payload.exports)
                    ? ['.']
                    : [],
                executables: asRecord(payload.bin)
                  ? Object.keys(asRecord(payload.bin) as JsonRecord).sort()
                  : stringValue(payload.bin)
                    ? [stringValue(payload.name) ?? 'default']
                    : [],
                runtimeConstraints: Object.entries(asRecord(payload.engines) ?? {})
                  .map(([runtime, constraint]) => `${runtime}:${String(constraint)}`)
                  .sort(),
              }
            : undefined,
      };
    }
    if (name === 'deno.json' || name === 'deno.jsonc') {
      const payload = JSON.parse(
        contents.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
      ) as JsonRecord;
      return {
        ecosystem: 'deno',
        name: stringValue(payload.name),
        version: stringValue(payload.version),
        dependencies: stringArray(payload.imports),
      };
    }
  } catch {
    // Continue with portable text extraction.
  }
  const first = (pattern: RegExp): string | undefined => contents.match(pattern)?.[1]?.trim();
  if (name === 'pyproject.toml') {
    const dependencySections = tomlTableSections(contents).filter(
      ({ name: table }) =>
        table === 'project' ||
        table === 'project.optional-dependencies' ||
        table === 'dependency-groups' ||
        table === 'tool.poetry.dependencies' ||
        /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(table)
    );
    const requirementNames = dependencySections.flatMap(({ name: table, body }) => {
      if (table === 'project') {
        return extractTomlArrayAssignment(body, 'dependencies').map(pythonRequirementName);
      }
      if (table === 'project.optional-dependencies' || table === 'dependency-groups') {
        return [...body.matchAll(/^\s*(?:["']([^"']+)["']|([A-Za-z0-9_.-]+))\s*=\s*\[/gm)]
          .flatMap((match) => extractTomlArrayAssignment(body, match[1] ?? match[2]))
          .map(pythonRequirementName);
      }
      return [...body.matchAll(/^\s*(?:["']([^"']+)["']|([A-Za-z0-9_.-]+))\s*=/gm)]
        .map((match) => match[1] ?? match[2])
        .filter((dependency) => dependency !== 'python');
    });
    return {
      ecosystem: 'python',
      name: first(/^(?:name)\s*=\s*["']([^"']+)["']/m),
      version: first(/^(?:version)\s*=\s*["']([^"']+)["']/m),
      dependencies: requirementNames
        .filter(Boolean)
        .filter((dependency, index, values) => values.indexOf(dependency) === index)
        .sort(),
      metadata: {
        requiresPython: first(/^requires-python\s*=\s*["']([^"']+)["']/m) ?? 'unknown',
      },
    };
  }
  if (name === 'go.mod') {
    return {
      ecosystem: 'go',
      name: first(/^module\s+(\S+)/m),
      dependencies: [...contents.matchAll(/^\s*([A-Za-z0-9_.~/-]+)\s+v\d+/gm)]
        .map((match) => match[1])
        .sort(),
      metadata: { goVersion: first(/^go\s+(\S+)/m) ?? 'unknown' },
    };
  }
  if (name === 'Cargo.toml') {
    const dependencyBlocks = tomlTableSections(contents)
      .filter(({ name: table }) => /(?:^|\.)(?:dev-|build-)?dependencies$/.test(table))
      .map(({ body }) => body)
      .join('\n');
    return {
      ecosystem: 'cargo',
      name: cargoPackageValue(contents, 'name', undefined),
      version: cargoPackageValue(contents, 'version', cargoWorkspaceDefaults.version),
      dependencies: [
        ...dependencyBlocks.matchAll(/^\s*(?:["']([^"']+)["']|([A-Za-z0-9_.-]+))\s*=/gm),
      ]
        .map((match) => match[1] ?? match[2])
        .map(cargoDependencyName)
        .filter((dependency, index, values) => values.indexOf(dependency) === index)
        .sort(),
      metadata: {
        edition:
          cargoPackageValue(contents, 'edition', cargoWorkspaceDefaults.edition) ?? 'unknown',
        rustVersion:
          cargoPackageValue(contents, 'rust-version', cargoWorkspaceDefaults.rustVersion) ??
          'unknown',
        features:
          tomlTableSections(contents)
            .find(({ name: table }) => table === 'features')
            ?.body.match(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)
            ?.map((line) => line.split('=', 1)[0].trim())
            .sort() ?? [],
      },
    };
  }
  if (name === 'pom.xml') {
    const dependencyCoordinates = [...contents.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)]
      .map((match) => {
        const group = match[1].match(/<groupId>([^<]+)<\/groupId>/)?.[1]?.trim();
        const artifact = match[1].match(/<artifactId>([^<]+)<\/artifactId>/)?.[1]?.trim();
        return group && artifact ? `${group}:${artifact}` : artifact;
      })
      .filter((dependency): dependency is string => Boolean(dependency));
    return {
      ecosystem: 'maven',
      name: first(/<artifactId>([^<]+)<\/artifactId>/),
      version: first(/<version>([^<]+)<\/version>/),
      dependencies: dependencyCoordinates
        .filter((dependency, index, values) => values.indexOf(dependency) === index)
        .sort(),
      metadata: {
        groupId: first(/<groupId>([^<]+)<\/groupId>/) ?? 'unknown',
        packaging: first(/<packaging>([^<]+)<\/packaging>/) ?? 'jar',
      },
    };
  }
  if (/\.(?:cs|fs|vb)proj$/i.test(name)) {
    return {
      ecosystem: 'nuget',
      name: first(/<AssemblyName>([^<]+)<\/AssemblyName>/) ?? name.replace(/\.[^.]+$/, ''),
      version: first(/<Version>([^<]+)<\/Version>/),
      dependencies: [...contents.matchAll(/<PackageReference\s+Include=["']([^"']+)["']/g)]
        .map((match) => match[1])
        .sort(),
      metadata: {
        targetFrameworks: (
          first(/<TargetFrameworks?>([^<]+)<\/TargetFrameworks?>/) ?? 'unknown'
        ).split(';'),
        rootNamespace: first(/<RootNamespace>([^<]+)<\/RootNamespace>/) ?? 'unknown',
      },
    };
  }
  const ecosystems: Record<string, string> = {
    'requirements.txt': 'python',
    Pipfile: 'python',
    'build.gradle': 'gradle',
    'build.gradle.kts': 'gradle',
    Gemfile: 'ruby',
    'mix.exs': 'elixir',
    'pubspec.yaml': 'dart',
    'Package.swift': 'swift',
    'CMakeLists.txt': 'cmake',
    'deno.json': 'deno',
    'deno.jsonc': 'deno',
    'project.clj': 'clojure',
    'deps.edn': 'clojure',
    'build.sbt': 'scala',
    BUILD: 'bazel',
    'BUILD.bazel': 'bazel',
    'WORKSPACE.bazel': 'bazel',
  };
  const lineDependencies =
    name === 'requirements.txt'
      ? contents.split(/\r?\n/).map((line) => line.trim().match(/^([A-Za-z0-9_.-]+)/)?.[1])
      : name.startsWith('build.gradle')
        ? [
            ...contents.matchAll(
              /(?:implementation|api|compileOnly|runtimeOnly|testImplementation)\s*\(?["']([^:"']+):([^:"']+)/g
            ),
          ].map((match) => `${match[1]}:${match[2]}`)
        : name === 'Gemfile'
          ? [...contents.matchAll(/^\s*gem\s+["']([^"']+)["']/gm)].map((match) => match[1])
          : name === 'mix.exs'
            ? [...contents.matchAll(/\{:\s*([A-Za-z0-9_]+)\s*,/g)].map((match) => match[1])
            : name === 'pubspec.yaml'
              ? [...contents.matchAll(/^\s{2}([A-Za-z0-9_]+):\s+/gm)].map((match) => match[1])
              : name === 'Package.swift'
                ? [...contents.matchAll(/\.package\s*\(\s*url:\s*["']([^"']+)["']/g)].map(
                    (match) => match[1]
                  )
                : name === 'CMakeLists.txt'
                  ? [...contents.matchAll(/find_package\s*\(\s*([A-Za-z0-9_.+-]+)/gi)].map(
                      (match) => match[1]
                    )
                  : name === 'project.clj' || name === 'deps.edn'
                    ? [...contents.matchAll(/\[?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+/g)].map(
                        (match) => match[1]
                      )
                    : name === 'build.sbt'
                      ? [...contents.matchAll(/["']([^"']+)["']\s*%%?\s*["']([^"']+)["']/g)].map(
                          (match) => `${match[1]}:${match[2]}`
                        )
                      : [];
  return {
    ecosystem: ecosystems[name] ?? 'unknown',
    dependencies: lineDependencies
      .filter((dependency): dependency is string => Boolean(dependency))
      .filter((dependency, index, values) => values.indexOf(dependency) === index)
      .sort(),
  };
}

function parseGoWorkspaceMembers(contents: string): string[] {
  const members = new Set<string>();
  const add = (value: string): void => {
    const member = value
      .replace(/\/\/.*$/u, '')
      .trim()
      .replace(/^["']|["']$/gu, '')
      .replace(/\\/gu, '/');
    if (member && member !== '(' && member !== ')') members.add(member);
  };
  for (const block of contents.matchAll(/^\s*use\s*\(([\s\S]*?)^\s*\)/gmu)) {
    for (const line of (block[1] ?? '').split(/\r?\n/u)) add(line);
  }
  for (const match of contents.matchAll(/^\s*use\s+([^\s(][^\r\n]*)$/gmu)) {
    add(match[1] ?? '');
  }
  return [...members].sort((left, right) => left.localeCompare(right));
}

function normalizedPackageCoordinate(ecosystem: string, value: string): string {
  const normalized = ecosystem === 'cargo' ? cargoDependencyName(value) : value;
  return ecosystem === 'cargo'
    ? normalized.toLowerCase().replace(/[-_]/g, '')
    : normalized.toLowerCase();
}

/** Replace external-looking manifest edges with direct package-to-package
 * edges whenever the dependency is satisfied inside the same adopted project. */
function resolveLocalPackageDependencies(state: KnowledgeGraphState, projectId: string): void {
  const packages = [...state.entities.values()].filter(
    (entity) => entity.kind === 'package' && entity.projectId === projectId
  );
  const byCoordinate = new Map<string, WorkspaceKnowledgeEntity[]>();
  for (const candidate of packages) {
    const ecosystem = String(candidate.attributes.ecosystem ?? 'unknown');
    for (const alias of new Set([candidate.label, ...candidate.identity.aliases])) {
      const key = `${ecosystem}\0${normalizedPackageCoordinate(ecosystem, alias)}`;
      const matches = byCoordinate.get(key) ?? [];
      matches.push(candidate);
      byCoordinate.set(key, matches);
    }
  }
  for (const source of packages) {
    const ecosystem = String(source.attributes.ecosystem ?? 'unknown');
    const dependencies = Array.isArray(source.attributes.dependencies)
      ? source.attributes.dependencies.filter(
          (dependency): dependency is string => typeof dependency === 'string'
        )
      : [];
    for (const dependency of dependencies) {
      const key = `${ecosystem}\0${normalizedPackageCoordinate(ecosystem, dependency)}`;
      const targets = (byCoordinate.get(key) ?? []).filter(
        (candidate) => candidate.id !== source.id
      );
      if (targets.length !== 1) continue;
      const target = targets[0];
      state.addRelation({
        from: source.id,
        to: target.id,
        kind: 'depends-on',
        trust: 'authoritative',
        derivation: 'authored',
        confidence: 'high',
        proofIds: source.proofIds,
      });
      const externalModuleId = stableId(
        'module',
        `dependency:${ecosystem}:${cargoDependencyName(dependency)}`
      );
      state.relations.delete(stableId('relation', `${source.id}\0depends-on\0${externalModuleId}`));
    }
  }
  for (const entity of [...state.entities.values()]) {
    if (entity.kind !== 'module' || entity.projectId) continue;
    const referenced = [...state.relations.values()].some(
      (relation) => relation.from === entity.id || relation.to === entity.id
    );
    if (!referenced) state.entities.delete(entity.id);
  }
}

const foundationProvider: Provider = {
  id: 'workspace-foundation',
  version: '1.0.0',
  scanTier: 'complete-inventory',
  async run(context) {
    const { state } = context;
    const workspaceProof = await state.addProof({
      provider: this.id,
      artifact: WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract,
      absolutePath: path.join(context.workspacePath, '.workspai', 'workspace.contract.json'),
      trust: 'authoritative',
      derivation: 'authored',
      detail: 'Workspace identity and project registry boundary',
    });
    const workspaceEntity = state.addEntity({
      kind: 'workspace',
      key: `workspace:${state.workspaceName}`,
      label: state.workspaceName,
      aliases: [state.workspaceName],
      proofIds: [workspaceProof],
    });

    for (const project of context.projects) {
      const files = context.filesByProject.get(project.id) ?? [];
      const metadata = files.find((file) =>
        /[\\/]\.(?:workspai|rapidkit)[\\/](?:project|context)\.json$/.test(file)
      );
      const fallback = files.find((file) => MANIFEST_NAMES.has(path.basename(file)));
      const proofPath = metadata ?? fallback;
      const projectProof = await state.addProof({
        provider: this.id,
        artifact: proofPath
          ? state.artifactPath(proofPath, project)
          : safeArtifact(path.posix.join(project.artifactPrefix, '.workspai/project.json')),
        ...(proofPath ? { absolutePath: proofPath } : {}),
        trust: metadata ? 'authoritative' : 'observed',
        derivation: metadata ? 'authored' : 'inferred',
        detail: `Project ${project.id}`,
      });
      const projectEntity = state.addEntity({
        kind: 'project',
        key: `project:${project.id}`,
        label: project.id,
        projectId: project.id,
        aliases: [project.id, project.path],
        attributes: projectFoundationAttributes(project),
        proofIds: [projectProof],
      });
      state.addRelation({
        from: workspaceEntity,
        to: projectEntity,
        kind: 'contains',
        trust: 'authoritative',
        derivation: 'authored',
        proofIds: [projectProof],
      });

      const envKeys = new Set<string>();
      const testFiles: string[] = [];
      const goWorkspacePath = files.find(
        (file) => path.resolve(file) === path.resolve(project.root, 'go.work')
      );
      let goWorkspace: { entityId: string; members: string[]; proofId: string } | undefined;
      if (goWorkspacePath) {
        try {
          const contents = await fsExtra.readFile(goWorkspacePath, 'utf8');
          const members = parseGoWorkspaceMembers(contents);
          const artifact = state.artifactPath(goWorkspacePath, project);
          const proofId = await state.addProof({
            provider: this.id,
            artifact,
            absolutePath: goWorkspacePath,
            pointer: '/use',
            trust: 'authoritative',
            derivation: 'authored',
            confidence: 'high',
            detail: `Go workspace with ${members.length} member(s)`,
          });
          const entityId = state.addEntity({
            kind: 'module',
            key: `go-workspace:${project.id}:${artifact}`,
            label: `${project.id} Go workspace`,
            projectId: project.id,
            aliases: ['go.work'],
            attributes: {
              ecosystem: 'go',
              manifest: artifact,
              members,
            },
            proofIds: [proofId],
          });
          state.addRelation({
            from: projectEntity,
            to: entityId,
            kind: 'contains',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [proofId],
          });
          goWorkspace = { entityId, members, proofId };
        } catch {
          // An unreadable go.work must not suppress package extraction.
        }
      }
      let cargoDefaults: CargoWorkspacePackageDefaults = {};
      const rootCargoManifest = files.find(
        (file) => path.resolve(file) === path.resolve(project.root, 'Cargo.toml')
      );
      if (rootCargoManifest) {
        try {
          cargoDefaults = cargoWorkspacePackageDefaults(
            await fsExtra.readFile(rootCargoManifest, 'utf8')
          );
        } catch {
          // An unreadable root manifest must not suppress other package evidence.
        }
      }
      for (const file of files) {
        const base = path.basename(file);
        if (/^(?:\.env\.example|\.env\.sample|\.env\.template)$/i.test(base)) {
          try {
            const contents = await fsExtra.readFile(file, 'utf8');
            for (const line of contents.split(/\r?\n/)) {
              const key = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
              if (key) envKeys.add(key);
            }
          } catch {
            // Unreadable templates do not stop other providers.
          }
        }
        const testOrFixture = isTestOrFixtureArtifact(project.root, file);
        if (testOrFixture) {
          testFiles.push(file);
        }
        // Test fixtures often contain intentionally fake manifests, imports, and
        // routes. They contribute to test-suite coverage but never to the
        // production package or architecture surfaces.
        if (testOrFixture || isExampleArtifact(project.root, file)) continue;
        if (!MANIFEST_NAMES.has(base) && !/\.(?:cs|fs|vb)proj$/i.test(base)) continue;
        try {
          const contents = await fsExtra.readFile(file, 'utf8');
          const manifest = parseManifestMetadata(file, contents, cargoDefaults);
          const manifestArtifact = state.artifactPath(file, project);
          const proof = await state.addProof({
            provider: this.id,
            artifact: manifestArtifact,
            absolutePath: file,
            pointer: '/',
            confidence: manifest.name ? 'high' : 'medium',
            detail: `${manifest.ecosystem} manifest`,
          });
          const packageEntity = state.addEntity({
            kind: 'package',
            // A package name is not unique inside a monorepo. Root tooling,
            // editor extensions, bindings, and the published runtime package
            // can intentionally share it. The portable manifest boundary keeps
            // those authored units distinct while external dependencies remain
            // deduplicated by ecosystem and canonical dependency name.
            key: `package:${project.id}:${manifest.ecosystem}:${manifest.name ?? 'anonymous'}:${manifestArtifact}`,
            label: manifest.name ?? `${project.id}/${toPosix(path.relative(project.root, file))}`,
            projectId: project.id,
            aliases: [base, ...(manifest.name ? [manifest.name] : [])],
            attributes: {
              ecosystem: manifest.ecosystem,
              version: manifest.version,
              manifest: manifestArtifact,
              dependencies: manifest.dependencies,
              ...(manifest.metadata ?? {}),
            },
            proofIds: [proof],
          });
          state.addRelation({
            from: projectEntity,
            to: packageEntity,
            kind: 'contains',
            proofIds: [proof],
          });
          for (const dependency of manifest.dependencies.slice(0, 500)) {
            const dependencyEntity = state.addEntity({
              kind: 'module',
              key: `dependency:${manifest.ecosystem}:${dependency}`,
              label: dependency,
              aliases: [dependency],
              attributes: { ecosystem: manifest.ecosystem, external: true },
              proofIds: [proof],
            });
            state.addRelation({
              from: packageEntity,
              to: dependencyEntity,
              kind: 'depends-on',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
        } catch {
          // Malformed manifests are reported by the dependency provider diagnostics.
        }
      }
      if (goWorkspace) {
        const packages = [...state.entities.values()].filter(
          (entity) => entity.kind === 'package' && entity.projectId === project.id
        );
        for (const member of goWorkspace.members) {
          const memberManifest = state.artifactPath(
            path.join(project.root, member, 'go.mod'),
            project
          );
          const memberPackage = packages.find(
            (candidate) => candidate.attributes.manifest === memberManifest
          );
          if (!memberPackage) continue;
          state.addRelation({
            from: goWorkspace.entityId,
            to: memberPackage.id,
            kind: 'contains',
            trust: 'authoritative',
            derivation: 'authored',
            confidence: 'high',
            proofIds: [...new Set([goWorkspace.proofId, ...memberPackage.proofIds])],
          });
        }
      }
      resolveLocalPackageDependencies(state, project.id);
      if (envKeys.size > 0) {
        const envFile = files.find((file) =>
          /^\.env\.(?:example|sample|template)$/i.test(path.basename(file))
        );
        if (envFile) {
          const proof = await state.addProof({
            provider: this.id,
            artifact: state.artifactPath(envFile, project),
            absolutePath: envFile,
            detail: 'Public environment template keys only; values are intentionally excluded',
          });
          const environment = state.addEntity({
            kind: 'environment',
            key: `environment:${project.id}:template`,
            label: `${project.id} environment contract`,
            projectId: project.id,
            attributes: { keys: [...envKeys].sort(), valuesEmitted: false },
            proofIds: [proof],
          });
          state.addRelation({
            from: projectEntity,
            to: environment,
            kind: 'configured-by',
            proofIds: [proof],
          });
        }
      }
      if (testFiles.length > 0) {
        const proof = await state.addProof({
          provider: this.id,
          artifact: state.artifactPath(testFiles[0], project),
          absolutePath: testFiles[0],
          detail: `${testFiles.length} test file(s) discovered`,
        });
        const tests = state.addEntity({
          kind: 'test-suite',
          key: `tests:${project.id}`,
          label: `${project.id} tests`,
          projectId: project.id,
          attributes: { fileCount: testFiles.length },
          proofIds: [proof],
        });
        state.addRelation({ from: tests, to: projectEntity, kind: 'tests', proofIds: [proof] });
        const testsByLanguage = new Map<string, string[]>();
        for (const file of testFiles) {
          if (!SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
          const language = sourceLanguage(file, project.runtime);
          const languageFiles = testsByLanguage.get(language) ?? [];
          languageFiles.push(file);
          testsByLanguage.set(language, languageFiles);
        }
        for (const [language, languageFiles] of [...testsByLanguage].sort(([left], [right]) =>
          left.localeCompare(right)
        )) {
          const languageProof = await state.addProof({
            provider: this.id,
            artifact: state.artifactPath(languageFiles[0], project),
            absolutePath: languageFiles[0],
            detail: `${languageFiles.length} ${language} test source file(s) discovered`,
          });
          const languageTests = state.addEntity({
            kind: 'test-suite',
            key: `tests:${project.id}:${language}`,
            label: `${project.id} ${language} tests`,
            projectId: project.id,
            attributes: { fileCount: languageFiles.length, language },
            proofIds: [languageProof],
          });
          state.addRelation({
            from: languageTests,
            to: projectEntity,
            kind: 'tests',
            proofIds: [languageProof],
          });
        }
      }
    }
  },
};

function jsonPointerSegment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

function contributionCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  const record = asRecord(value);
  return record ? Object.keys(record).length : 0;
}

const vscodeExtensionManifestProvider: Provider = {
  id: 'vscode-extension-manifest',
  version: '1.2.0',
  scanTier: 'complete-inventory',
  async applicable(context) {
    for (const project of context.projects) {
      const manifests = (context.filesByProject.get(project.id) ?? []).filter(
        (file) => path.basename(file).toLowerCase() === 'package.json'
      );
      for (const manifestPath of manifests) {
        try {
          const manifest = asRecord(await fsExtra.readJson(manifestPath));
          if (stringValue(asRecord(manifest?.engines)?.vscode) || asRecord(manifest?.contributes)) {
            return true;
          }
        } catch {
          // Missing or malformed manifests are not VS Code extension evidence.
        }
      }
    }
    return false;
  },
  async run(context) {
    for (const project of context.projects) {
      const manifestPaths = (context.filesByProject.get(project.id) ?? [])
        .filter((file) => path.basename(file).toLowerCase() === 'package.json')
        .sort((left, right) => left.localeCompare(right));
      for (const manifestPath of manifestPaths) {
        let manifest: JsonRecord | null = null;
        try {
          manifest = asRecord(await fsExtra.readJson(manifestPath));
        } catch {
          continue;
        }
        const contributes = asRecord(manifest?.contributes);
        const vscodeEngine = stringValue(asRecord(manifest?.engines)?.vscode);
        if (!vscodeEngine && !contributes) continue;

        const manifestDirectory = path.dirname(manifestPath);
        const isProjectManifest = path.resolve(manifestDirectory) === path.resolve(project.root);
        const extensionPath = path
          .relative(project.root, manifestDirectory)
          .split(path.sep)
          .join('/');
        const extensionId =
          stringValue(manifest?.name) ??
          (extensionPath && extensionPath !== '.' ? extensionPath : project.id);

        const artifact = context.state.artifactPath(manifestPath, project);
        const manifestProof = await context.state.addProof({
          provider: this.id,
          artifact,
          absolutePath: manifestPath,
          pointer: '/',
          trust: 'authoritative',
          derivation: 'authored',
          confidence: 'high',
          detail: `VS Code extension manifest for ${extensionId}`,
        });
        const projectEntity = context.state.addEntity({
          kind: 'project',
          key: `project:${project.id}`,
          label: project.id,
          projectId: project.id,
        });
        const extensionEntity = isProjectManifest
          ? context.state.addEntity({
              kind: 'project',
              key: `project:${project.id}`,
              label: project.id,
              projectId: project.id,
              attributes: {
                vscodeExtension: true,
                vscodeEngine,
                extensionEntry: stringValue(manifest?.main) ?? stringValue(manifest?.browser),
                extensionKind: stringArray(manifest?.extensionKind),
                activationEvents: stringArray(manifest?.activationEvents),
                contributionCounts: Object.entries(contributes ?? {})
                  .map(([name, value]) => `${name}:${contributionCount(value)}`)
                  .sort(),
              },
              proofIds: [manifestProof],
            })
          : context.state.addEntity({
              kind: 'package',
              key: `vscode-extension:${project.id}:${extensionPath}`,
              label: extensionId,
              projectId: project.id,
              attributes: {
                surface: 'vscode-extension',
                extensionPath,
                manifest: artifact,
                vscodeEngine,
                extensionEntry: stringValue(manifest?.main) ?? stringValue(manifest?.browser),
                extensionKind: stringArray(manifest?.extensionKind),
                activationEvents: stringArray(manifest?.activationEvents),
                contributionCounts: Object.entries(contributes ?? {})
                  .map(([name, value]) => `${name}:${contributionCount(value)}`)
                  .sort(),
              },
              proofIds: [manifestProof],
            });
        if (!isProjectManifest) {
          context.state.addRelation({
            from: projectEntity,
            to: extensionEntity,
            kind: 'contains',
            trust: 'authoritative',
            derivation: 'authored',
            confidence: 'high',
            proofIds: [manifestProof],
          });
        }

        const commands = Array.isArray(contributes?.commands) ? contributes.commands : [];
        const menus = asRecord(contributes?.menus);
        const menuItems = Object.values(menus ?? {}).flatMap((value) =>
          Array.isArray(value) ? value : []
        );
        const keybindings = Array.isArray(contributes?.keybindings) ? contributes.keybindings : [];
        for (const [index, rawCommand] of commands.entries()) {
          const command = asRecord(rawCommand);
          const commandId = stringValue(command?.command);
          if (!commandId) continue;
          const pointer = `/contributes/commands/${index}`;
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: manifestPath,
            pointer,
            trust: 'authoritative',
            derivation: 'authored',
            confidence: 'high',
            detail: `VS Code command ${commandId}`,
          });
          const menuCount = menuItems.filter(
            (item) => stringValue(asRecord(item)?.command) === commandId
          ).length;
          const keybindingCount = keybindings.filter(
            (item) => stringValue(asRecord(item)?.command) === commandId
          ).length;
          const commandEntity = context.state.addEntity({
            kind: 'api',
            key: `vscode-command:${project.id}:${commandId}`,
            label: commandId,
            projectId: project.id,
            aliases: [stringValue(command?.title), stringValue(command?.shortTitle)].filter(
              (value): value is string => Boolean(value)
            ),
            attributes: {
              surface: 'vscode-command',
              runtimeRegistrationRequired: false,
              title: stringValue(command?.title),
              shortTitle: stringValue(command?.shortTitle),
              category: stringValue(command?.category),
              enablement: stringValue(command?.enablement),
              icon: stringValue(command?.icon),
              menuCount,
              keybindingCount,
              manifest: artifact,
              pointer,
            },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: extensionEntity,
            to: commandEntity,
            kind: 'exposes',
            trust: 'authoritative',
            derivation: 'authored',
            confidence: 'high',
            proofIds: [proof],
          });
        }

        const viewContainers = asRecord(contributes?.viewsContainers);
        const containerEntities = new Map<string, string>();
        for (const [location, rawContainers] of Object.entries(viewContainers ?? {})) {
          if (!Array.isArray(rawContainers)) continue;
          for (const [index, rawContainer] of rawContainers.entries()) {
            const container = asRecord(rawContainer);
            const containerId = stringValue(container?.id);
            if (!containerId) continue;
            const pointer = `/contributes/viewsContainers/${jsonPointerSegment(location)}/${index}`;
            const proof = await context.state.addProof({
              provider: this.id,
              artifact,
              absolutePath: manifestPath,
              pointer,
              trust: 'authoritative',
              derivation: 'authored',
              detail: `VS Code view container ${containerId}`,
            });
            const entity = context.state.addEntity({
              kind: 'service',
              key: `vscode-view-container:${project.id}:${containerId}`,
              label: containerId,
              projectId: project.id,
              aliases: [stringValue(container?.title)].filter((value): value is string =>
                Boolean(value)
              ),
              attributes: {
                surface: 'vscode-view-container',
                title: stringValue(container?.title),
                location,
                icon: stringValue(container?.icon),
                manifest: artifact,
                pointer,
              },
              proofIds: [proof],
            });
            containerEntities.set(containerId, entity);
            context.state.addRelation({
              from: extensionEntity,
              to: entity,
              kind: 'contains',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
        }

        const views = asRecord(contributes?.views);
        for (const [containerId, rawViews] of Object.entries(views ?? {})) {
          if (!Array.isArray(rawViews)) continue;
          for (const [index, rawView] of rawViews.entries()) {
            const view = asRecord(rawView);
            const viewId = stringValue(view?.id);
            if (!viewId) continue;
            const pointer = `/contributes/views/${jsonPointerSegment(containerId)}/${index}`;
            const proof = await context.state.addProof({
              provider: this.id,
              artifact,
              absolutePath: manifestPath,
              pointer,
              trust: 'authoritative',
              derivation: 'authored',
              detail: `VS Code view ${viewId}`,
            });
            const entity = context.state.addEntity({
              kind: 'service',
              key: `vscode-view:${project.id}:${viewId}`,
              label: viewId,
              projectId: project.id,
              aliases: [stringValue(view?.name), stringValue(view?.contextualTitle)].filter(
                (value): value is string => Boolean(value)
              ),
              attributes: {
                surface: view?.type === 'webview' ? 'vscode-webview' : 'vscode-view',
                name: stringValue(view?.name),
                contextualTitle: stringValue(view?.contextualTitle),
                containerId,
                viewType: stringValue(view?.type) ?? 'tree',
                manifest: artifact,
                pointer,
              },
              proofIds: [proof],
            });
            context.state.addRelation({
              from: containerEntities.get(containerId) ?? extensionEntity,
              to: entity,
              kind: 'contains',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
        }

        const configurations = Array.isArray(contributes?.configuration)
          ? contributes.configuration
          : contributes?.configuration
            ? [contributes.configuration]
            : [];
        for (const [configurationIndex, rawConfiguration] of configurations.entries()) {
          const configuration = asRecord(rawConfiguration);
          const properties = asRecord(configuration?.properties);
          for (const [setting, rawDefinition] of Object.entries(properties ?? {})) {
            const definition = asRecord(rawDefinition);
            const configurationPointer = Array.isArray(contributes?.configuration)
              ? `/contributes/configuration/${configurationIndex}`
              : '/contributes/configuration';
            const pointer = `${configurationPointer}/properties/${jsonPointerSegment(setting)}`;
            const proof = await context.state.addProof({
              provider: this.id,
              artifact,
              absolutePath: manifestPath,
              pointer,
              trust: 'authoritative',
              derivation: 'authored',
              detail: `VS Code configuration ${setting}`,
            });
            const entity = context.state.addEntity({
              kind: 'schema',
              key: `vscode-configuration:${project.id}:${setting}`,
              label: setting,
              projectId: project.id,
              attributes: {
                surface: 'vscode-configuration',
                title: stringValue(configuration?.title),
                type: stringValue(definition?.type),
                scope: stringValue(definition?.scope),
                description:
                  stringValue(definition?.description) ??
                  stringValue(definition?.markdownDescription),
                manifest: artifact,
                pointer,
              },
              proofIds: [proof],
            });
            context.state.addRelation({
              from: extensionEntity,
              to: entity,
              kind: 'configured-by',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
        }

        const chatParticipants = Array.isArray(contributes?.chatParticipants)
          ? contributes.chatParticipants
          : [];
        for (const [index, rawParticipant] of chatParticipants.entries()) {
          const participant = asRecord(rawParticipant);
          const participantId = stringValue(participant?.id);
          if (!participantId) continue;
          const pointer = `/contributes/chatParticipants/${index}`;
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: manifestPath,
            pointer,
            trust: 'authoritative',
            derivation: 'authored',
            detail: `VS Code chat participant ${participantId}`,
          });
          const entity = context.state.addEntity({
            kind: 'api',
            key: `vscode-chat-participant:${project.id}:${participantId}`,
            label: participantId,
            projectId: project.id,
            aliases: [stringValue(participant?.name), stringValue(participant?.fullName)].filter(
              (value): value is string => Boolean(value)
            ),
            attributes: {
              surface: 'vscode-chat-participant',
              runtimeRegistrationRequired: false,
              name: stringValue(participant?.name),
              fullName: stringValue(participant?.fullName),
              description: stringValue(participant?.description),
              manifest: artifact,
              pointer,
            },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: extensionEntity,
            to: entity,
            kind: 'exposes',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [proof],
          });
        }
      }
    }
  },
};

function parseTomlStringTable(contents: string, table: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  let active = false;
  for (const line of contents.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/)?.[1]?.trim();
    if (header) {
      active = header === table;
      continue;
    }
    if (!active || /^\s*(?:#|$)/.test(line)) continue;
    const match = line.match(
      /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*["']([^"']+)["']/
    );
    const key = match?.[1] ?? match?.[2] ?? match?.[3];
    const value = match?.[4];
    if (key && value) entries.push([key, value]);
  }
  return entries;
}

const pythonProjectManifestProvider: Provider = {
  id: 'python-project-manifest',
  version: '1.1.0',
  scanTier: 'complete-inventory',
  async applicable(context) {
    for (const project of context.projects) {
      const manifestPath = (context.filesByProject.get(project.id) ?? []).find(
        (file) =>
          path.dirname(file) === project.root &&
          path.basename(file).toLowerCase() === 'pyproject.toml'
      );
      if (!manifestPath) continue;
      try {
        if (
          parseTomlStringTable(await fsExtra.readFile(manifestPath, 'utf8'), 'project.scripts')
            .length > 0
        )
          return true;
      } catch {
        // An unreadable manifest is not an applicable semantic input.
      }
    }
    return false;
  },
  async run(context) {
    for (const project of context.projects) {
      const manifestPath = (context.filesByProject.get(project.id) ?? []).find(
        (file) =>
          path.dirname(file) === project.root &&
          path.basename(file).toLowerCase() === 'pyproject.toml'
      );
      if (!manifestPath) continue;
      const contents = await fsExtra.readFile(manifestPath, 'utf8');
      const scripts = parseTomlStringTable(contents, 'project.scripts');
      const artifact = context.state.artifactPath(manifestPath, project);
      const manifestProof = await context.state.addProof({
        provider: this.id,
        artifact,
        absolutePath: manifestPath,
        pointer: '/project',
        trust: 'authoritative',
        derivation: 'authored',
        detail: 'Python project manifest',
      });
      const projectEntity = context.state.addEntity({
        kind: 'project',
        key: `project:${project.id}`,
        label: project.id,
        projectId: project.id,
        attributes: {
          pythonProject: true,
          requiresPython: contents.match(/^requires-python\s*=\s*["']([^"']+)["']/m)?.[1],
          buildBackend: contents.match(/^build-backend\s*=\s*["']([^"']+)["']/m)?.[1],
          consoleScriptCount: scripts.length,
        },
        proofIds: [manifestProof],
      });
      for (const [script, entrypoint] of scripts) {
        const pointer = `/project/scripts/${script}`;
        const proof = await context.state.addProof({
          provider: this.id,
          artifact,
          absolutePath: manifestPath,
          pointer,
          trust: 'authoritative',
          derivation: 'authored',
          detail: `Python console script ${script}`,
        });
        const api = context.state.addEntity({
          kind: 'api',
          key: `python-console-script:${project.id}:${script}`,
          label: script,
          projectId: project.id,
          aliases: [entrypoint],
          attributes: {
            surface: 'python-console-script',
            runtimeRegistrationRequired: false,
            entrypoint,
            manifest: artifact,
            pointer,
          },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: projectEntity,
          to: api,
          kind: 'exposes',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
      }
    }
  },
};

const sourceLanguageProvider: Provider = {
  id: 'source-language-inventory',
  version: '1.2.1',
  scanTier: 'complete-inventory',
  applicable(context) {
    return context.projects.some((project) =>
      (context.filesByProject.get(project.id) ?? []).some((file) =>
        LANGUAGE_INVENTORY_EXTENSIONS.has(path.extname(file).toLowerCase())
      )
    );
  },
  async run(context) {
    for (const project of context.projects) {
      const inventory = context.filesByProject.get(project.id) ?? [];
      const inventoryState = context.inventoryByProject.get(project.id);
      const rustToolchainPath = (context.filesByProject.get(project.id) ?? []).find((file) =>
        /^rust-toolchain(?:\.toml)?$/i.test(path.basename(file))
      );
      let rustToolchain: ReturnType<typeof rustToolchainMetadata> | undefined;
      let rustToolchainProof: string | undefined;
      if (rustToolchainPath) {
        try {
          rustToolchain = rustToolchainMetadata(await fsExtra.readFile(rustToolchainPath, 'utf8'));
          rustToolchainProof = await context.state.addProof({
            provider: this.id,
            artifact: context.state.artifactPath(rustToolchainPath, project),
            absolutePath: rustToolchainPath,
            pointer: '/toolchain',
            derivation: 'authored',
            trust: 'authoritative',
            confidence: 'high',
            detail: 'Rust toolchain contract',
          });
        } catch {
          // Source-language inventory remains usable when the toolchain file is unreadable.
        }
      }
      const sourceFiles = inventory.filter((file) =>
        LANGUAGE_INVENTORY_EXTENSIONS.has(path.extname(file).toLowerCase())
      );
      const languages = new Map<
        string,
        {
          files: string[];
          production: string[];
          tests: string[];
          examples: string[];
          generated: string[];
          extensions: Set<string>;
        }
      >();
      for (const file of sourceFiles) {
        const language = sourceLanguage(file, project.runtime);
        const entry = languages.get(language) ?? {
          files: [],
          production: [],
          tests: [],
          examples: [],
          generated: [],
          extensions: new Set<string>(),
        };
        entry.files.push(file);
        entry.extensions.add(path.extname(file).toLowerCase());
        if (isGeneratedArtifact(project.root, file)) entry.generated.push(file);
        if (isTestOrFixtureArtifact(project.root, file)) entry.tests.push(file);
        else if (isExampleArtifact(project.root, file)) entry.examples.push(file);
        else entry.production.push(file);
        languages.set(language, entry);
      }
      const projectEntity = stableId('project', `project:${project.id}`);
      for (const [language, entry] of [...languages].sort(([left], [right]) =>
        left.localeCompare(right)
      )) {
        const representatives = [
          entry.production[0],
          entry.tests[0],
          entry.examples[0],
          entry.generated[0],
          entry.files[0],
        ].filter(
          (file, index, values): file is string => Boolean(file) && values.indexOf(file) === index
        );
        const proofIds = await Promise.all(
          representatives.map((file) =>
            context.state.addProof({
              provider: this.id,
              artifact: context.state.artifactPath(file, project),
              absolutePath: file,
              derivation: 'extracted',
              trust: 'observed',
              confidence: 'high',
              detail: `${language} source-language inventory evidence`,
            })
          )
        );
        const roles = [
          ...(entry.production.length > 0 ? ['production'] : []),
          ...(entry.tests.length > 0 ? ['test'] : []),
          ...(entry.examples.length > 0 ? ['example'] : []),
          ...(entry.generated.length > 0 ? ['generated'] : []),
        ];
        const languageProofIds =
          language === 'rust' && rustToolchainProof ? [...proofIds, rustToolchainProof] : proofIds;
        const languageEntity = context.state.addEntity({
          kind: 'language',
          key: `language:${project.id}:${language}`,
          label: `${project.id} programming language: ${language}`,
          projectId: project.id,
          aliases: [
            language,
            `${language} source`,
            `${language} programming language`,
            'programming languages actually used',
          ],
          attributes: {
            language,
            usage: 'source-build-test',
            roles,
            fileCount: entry.files.length,
            productionFileCount: entry.production.length,
            testFileCount: entry.tests.length,
            exampleFileCount: entry.examples.length,
            generatedFileCount: entry.generated.length,
            extensions: [...entry.extensions].sort(),
            inventoryTruncated: inventoryState?.truncated ?? false,
            ...(language === 'rust' && rustToolchain
              ? {
                  toolchainChannel: rustToolchain.channel,
                  toolchainProfile: rustToolchain.profile,
                  toolchainComponents: rustToolchain.components,
                  toolchainTargets: rustToolchain.targets,
                }
              : {}),
          },
          proofIds: languageProofIds,
        });
        context.state.addRelation({
          from: projectEntity,
          to: languageEntity,
          kind: 'uses-language',
          derivation: 'extracted',
          trust: 'observed',
          confidence: inventoryState?.truncated ? 'medium' : 'high',
          proofIds: languageProofIds,
        });
      }
      if (inventoryState?.truncated) {
        context.state.diagnostics.push({
          code: 'graph.provider.source_language_inventory.limit_reached',
          severity: 'warning',
          message: `Language inventory for ${project.id} reached the ${inventoryState.fileLimit}-file emergency bound. Counts are lower bounds.`,
          entityIds: [stableId('project', `project:${project.id}`)],
          recommendation:
            'Increase inventoryFileLimitPerProject or split the repository into explicit project boundaries before treating language counts as complete.',
        });
      }
    }
  },
};

/** Test source is discovery evidence, never production API or execution proof. */
const testSourceProvider: Provider = {
  id: 'test-source-evidence',
  version: '1.0.1',
  scanTier: 'adaptive-deep',
  applicable(context) {
    return context.projects.some((project) =>
      (context.filesByProject.get(project.id) ?? []).some((file) =>
        isTestSourceArtifact(project.root, file)
      )
    );
  },
  async run(context) {
    for (const project of context.projects) {
      const packageManifestsFor = packageManifestLocator(
        project,
        context.filesByProject.get(project.id) ?? []
      );
      const candidates = (context.filesByProject.get(project.id) ?? []).filter((file) =>
        isTestSourceArtifact(project.root, file)
      );
      const limit =
        context.scanBudgetsByProject.get(project.id)?.sourceExtractionFileBudget ?? 2_000;
      const files = balancedSourceSelection(candidates, limit, project.root);
      let indexed = 0;
      for (const file of files) {
        try {
          const stats = await fsExtra.stat(file);
          if (stats.size > 2 * 1024 * 1024) continue;
          const contents = await fsExtra.readFile(file, 'utf8');
          // Bounded lexical references make test discovery possible without
          // publishing test literals or asserting semantic coverage/call edges.
          const identifiers = testReferenceIdentifiers(file, contents);
          const artifact = context.state.artifactPath(file, project);
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            derivation: 'extracted',
            trust: 'observed',
            confidence: 'high',
            detail: 'Test source discovery only; references are lexical, not executed coverage',
          });
          const entity = context.state.addEntity({
            kind: 'file',
            key: `file:${project.id}:${artifact}`,
            label: artifact,
            projectId: project.id,
            aliases: [path.basename(file)],
            attributes: {
              artifact,
              language: sourceLanguage(file, project.runtime),
              role: 'test',
              packageManifests: packageManifestsFor(file),
              referencedIdentifiers: identifiers,
              referenceSemantics: 'lexical-only',
            },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: stableId('project', `project:${project.id}`),
            to: entity,
            kind: 'contains',
            proofIds: [proof],
          });
          indexed += 1;
        } catch {
          // Unreadable source cannot establish discovery or test coverage.
        }
      }
      if (indexed < candidates.length) {
        context.state.diagnostics.push({
          code: 'graph.provider.test_source_evidence.incomplete',
          severity: 'info',
          message: `Test source discovery for ${project.id} indexed ${indexed}/${candidates.length} candidate files.`,
          entityIds: [stableId('project', `project:${project.id}`)],
          recommendation:
            'Use scoped native search for missing tests; increase graphSourceBudget when appropriate. No executed test coverage is claimed.',
        });
      }
    }
  },
};

const sourceStructureProvider: Provider = {
  id: 'source-structure',
  version: '1.5.5',
  scanTier: 'adaptive-deep',
  applicable(context) {
    return context.projects.some((project) =>
      (context.filesByProject.get(project.id) ?? []).some(
        (file) =>
          SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()) &&
          !isNonProductionArtifact(project.root, file)
      )
    );
  },
  async run(context) {
    for (const project of context.projects) {
      const projectInventory = (context.deepFilesByProject.get(project.id) ?? []).filter(
        (file) => !isNonProductionArtifact(project.root, file)
      );
      const resolutionInventory = context.filesByProject.get(project.id) ?? projectInventory;
      const packageManifestsFor = packageManifestLocator(project, resolutionInventory);
      const extractionLimit =
        context.scanBudgetsByProject.get(project.id)?.sourceExtractionFileBudget ?? 2_000;
      // Keep symbol and binding work proportional to the explicit source
      // extraction budget. A fixed 10k ceiling silently penalized symbol-dense
      // repositories even when callers deliberately raised the file budget.
      const symbolBudget = Math.min(100_000, Math.max(10_000, extractionLimit * 10));
      const fullSourceCandidates = resolutionInventory.filter(
        (file) =>
          SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()) &&
          !isNonProductionArtifact(project.root, file)
      );
      const files = balancedSourceSelection(fullSourceCandidates, extractionLimit, project.root);
      if (!files.length) continue;
      const resolveAliases = createProjectImportAliasResolver(project.root);
      // Extraction stays deliberately bounded, but local import resolution
      // must see the complete fingerprint inventory. Otherwise imports from a
      // sampled file to a valid file outside the extraction window become
      // false unresolved modules in large repositories.
      const usableFiles = new Set<string>(
        resolutionInventory
          .filter((file) => !isNonProductionArtifact(project.root, file))
          .map((file) => path.resolve(file))
      );
      const usableFileSizes = new Map<string, number>();
      await Promise.all(
        projectInventory.map(async (file) => {
          try {
            const stats = await fsExtra.stat(file);
            if (stats.isFile() && stats.size <= 2 * 1024 * 1024) {
              const absolute = path.resolve(file);
              usableFiles.add(absolute);
              usableFileSizes.set(absolute, stats.size);
            }
          } catch {
            // Unreadable files are excluded from local import resolution.
          }
        })
      );
      let symbolCount = 0;
      let symbolCoverageBounded = false;
      let unresolvedLocalImports = 0;
      // Reserve a baseline for every sampled file before allowing dense files
      // to use the remaining budget. A dense subtree cannot starve the rest
      // of the project merely because it sorts first.
      const symbolsReservedPerFile = Math.min(8, Math.floor(symbolBudget / files.length));
      for (const [index, file] of files.entries()) {
        let contents: string;
        try {
          const stats = await fsExtra.stat(file);
          if (stats.size > 2 * 1024 * 1024) continue;
          contents = await fsExtra.readFile(file, 'utf8');
        } catch {
          continue;
        }
        const sourceContents = sourceCodeForExtraction(file, contents);
        // Generated provenance is a source property, even when the optional
        // polyglot provider is inapplicable or its deep scan is bounded.
        const generated =
          isGeneratedArtifact(project.root, file) || generatedReference(contents) !== null;
        const artifact = context.state.artifactPath(file, project);
        const fileProof = await context.state.addProof({
          provider: this.id,
          artifact,
          absolutePath: file,
          derivation: 'extracted',
          trust: 'observed',
          confidence: 'high',
          detail: `${sourceLanguage(file, project.runtime)} source file`,
        });
        const fileEntity = context.state.addEntity({
          kind: 'file',
          key: `file:${project.id}:${artifact}`,
          label: artifact,
          projectId: project.id,
          aliases: [path.basename(file)],
          attributes: {
            artifact,
            language: sourceLanguage(file, project.runtime),
            bytes: Buffer.byteLength(contents),
            packageManifests: packageManifestsFor(file),
            ...(generated ? { generated: true } : {}),
          },
          proofIds: [fileProof],
        });
        context.state.addRelation({
          from: stableId('project', `project:${project.id}`),
          to: fileEntity,
          kind: 'contains',
          proofIds: [fileProof],
        });

        const imports = captureSourceFindings(sourceContents, importPatternsForFile(file), 250);
        for (const imported of imports) {
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            line: imported.line,
            derivation: 'extracted',
            trust: 'observed',
            confidence: 'medium',
            detail: `${imported.detail}: ${imported.name}`,
          });
          const localTarget = resolveLocalImportTarget(
            file,
            imported.name,
            usableFiles,
            project.root,
            imported.detail,
            resolveAliases(file, imported.name)
          );
          if (localTarget) {
            const targetArtifact = context.state.artifactPath(localTarget, project);
            const targetEntityId = stableId('file', `file:${project.id}:${targetArtifact}`);
            if (!context.state.entities.has(targetEntityId)) {
              const targetStats = await fsExtra.stat(localTarget).catch(() => null);
              const targetProof = await context.state.addProof({
                provider: this.id,
                artifact: targetArtifact,
                ...(targetStats?.isFile() && targetStats.size <= 2 * 1024 * 1024
                  ? { absolutePath: localTarget }
                  : {}),
                derivation: 'extracted',
                trust: 'observed',
                confidence: 'high',
                detail: 'Locally imported artifact resolved from the project inventory',
              });
              const targetFileEntity = context.state.addEntity({
                kind: 'file',
                key: `file:${project.id}:${targetArtifact}`,
                label: targetArtifact,
                projectId: project.id,
                aliases: [path.basename(localTarget)],
                attributes: {
                  artifact: targetArtifact,
                  language: sourceLanguage(localTarget, project.runtime),
                  bytes:
                    usableFileSizes.get(path.resolve(localTarget)) ??
                    (targetStats?.isFile() ? targetStats.size : undefined),
                },
                proofIds: [targetProof],
              });
              context.state.addRelation({
                from: stableId('project', `project:${project.id}`),
                to: targetFileEntity,
                kind: 'contains',
                proofIds: [targetProof],
              });
            }
            context.state.addRelation({
              from: fileEntity,
              to: targetEntityId,
              kind: 'imports',
              confidence: 'high',
              proofIds: [proof],
            });
          } else {
            const unresolvedLocal = imported.name.startsWith('.');
            if (unresolvedLocal) unresolvedLocalImports += 1;
            const language = sourceLanguage(file, project.runtime);
            const npmDependencyName =
              !unresolvedLocal && (language === 'javascript' || language === 'typescript')
                ? imported.name.startsWith('@')
                  ? imported.name.split('/').slice(0, 2).join('/')
                  : imported.name.split('/')[0]
                : null;
            const declaredDependencyId = npmDependencyName
              ? stableId('module', `dependency:npm:${npmDependencyName}`)
              : null;
            const declaredDependency = declaredDependencyId
              ? context.state.entities.get(declaredDependencyId)
              : undefined;
            const module = declaredDependency
              ? context.state.addEntity({
                  kind: 'module',
                  key: declaredDependency.identity.key,
                  label: declaredDependency.label,
                  aliases: [...declaredDependency.identity.aliases, imported.name],
                  attributes: declaredDependency.attributes,
                  proofIds: [...declaredDependency.proofIds, proof],
                })
              : context.state.addEntity({
                  kind: 'module',
                  key: `module:${project.id}:${imported.name}`,
                  label: imported.name,
                  projectId: project.id,
                  aliases: [imported.name],
                  attributes: {
                    specifier: imported.name,
                    resolution: unresolvedLocal ? 'unresolved-local' : 'external',
                  },
                  proofIds: [proof],
                });
            context.state.addRelation({
              from: fileEntity,
              to: module,
              kind: 'imports',
              confidence: unresolvedLocal ? 'low' : 'medium',
              proofIds: [proof],
            });
          }
        }

        const remainingReserve = (files.length - index - 1) * symbolsReservedPerFile;
        const limit = Math.min(100, symbolBudget - symbolCount - remainingReserve);
        const symbols = captureSourceSymbols(file, sourceContents, limit + 1);
        if (symbols.length > limit) {
          symbolCoverageBounded = true;
          symbols.length = limit;
        }
        symbolCount += symbols.length;
        for (const symbol of symbols) {
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            line: symbol.line,
            derivation: 'extracted',
            trust: 'observed',
            confidence: 'medium',
            detail: `${symbol.detail}: ${symbol.name}`,
          });
          const entity = context.state.addEntity({
            kind: 'symbol',
            key: `symbol:${project.id}:${artifact}:${symbol.detail}:${symbol.name}`,
            label: symbol.name,
            projectId: project.id,
            attributes: {
              symbolKind: symbol.detail,
              language: sourceLanguage(file, project.runtime),
              ...(generated ? { generated: true } : {}),
            },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: fileEntity,
            to: entity,
            kind: 'defines',
            confidence: 'medium',
            proofIds: [proof],
          });
        }

        const extractsHttpRoutes =
          project.framework !== 'vscode-extension' && project.kind !== 'extension';
        for (const route of extractsHttpRoutes
          ? captureSourceFindings(sourceContents, routePatternsForFile(file), 100)
          : []) {
          const routeLine = contents.split(/\r?\n/)[route.line - 1] ?? '';
          if (route.detail !== 'swagger route' && isCommentOnlyRouteMatch(file, routeLine))
            continue;
          const method = inferHttpMethod(routeLine, route.detail);
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            line: route.line,
            derivation: 'extracted',
            trust: 'observed',
            confidence: 'medium',
            detail: `${method} ${route.name}`,
          });
          const endpoint = context.state.addEntity({
            kind: 'endpoint',
            key: `source-endpoint:${project.id}:${artifact}:${method}:${route.name}`,
            label: `${method} ${route.name || '/'}`,
            projectId: project.id,
            attributes: { method, path: route.name || '/', source: artifact },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: fileEntity,
            to: endpoint,
            kind: 'defines',
            confidence: 'medium',
            proofIds: [proof],
          });
        }
      }
      if (files.length < fullSourceCandidates.length) {
        context.state.diagnostics.push({
          code: 'graph.provider.source_structure.limit_reached',
          severity: 'info',
          entityIds: [stableId('project', `project:${project.id}`)],
          message: `Source extraction for ${project.id} sampled ${files.length} file(s) from ${fullSourceCandidates.length} complete-inventory source candidate(s).`,
          recommendation:
            'Use bounded graph search, evidence, and path queries for proof-backed retrieval; do not treat the sampled symbol inventory as exhaustive.',
        });
      }
      if (symbolCoverageBounded) {
        context.state.diagnostics.push({
          code: 'graph.provider.source_structure.symbol_limit_reached',
          severity: 'info',
          entityIds: [stableId('project', `project:${project.id}`)],
          message: `Symbol extraction for ${project.id} was bounded by its per-file or adaptive ${symbolBudget}-symbol budget across ${files.length} selected source file(s).`,
          recommendation:
            'Increase graphSourceBudget when a more exhaustive symbol inventory is worth the additional graph size and extraction cost.',
        });
      }
      if (unresolvedLocalImports > 0) {
        context.state.diagnostics.push({
          code: 'graph.provider.source_structure.unresolved_local_imports',
          severity: 'warning',
          entityIds: [stableId('project', `project:${project.id}`)],
          message: `${unresolvedLocalImports} local import(s) in ${project.id} could not be resolved to an indexed source file.`,
          recommendation:
            'Check path aliases, generated sources, extension mapping, or provider limits before treating the import graph as complete.',
        });
      }
    }
  },
};

function isSourceCallTarget(entity: WorkspaceKnowledgeEntity): boolean {
  return entity.kind === 'symbol' && entity.attributes.symbolKind !== DESTRUCTURED_BINDING_KIND;
}

/**
 * Binds executable call sites only across relationships already proven by the
 * source-structure provider. This is deliberately stricter than a repository-
 * wide name search: a target must be uniquely defined in the same file or in a
 * locally imported file. Ambiguous names remain unknown for a compiler/LSP
 * adapter to resolve rather than becoming confident but false topology.
 */
const sourceSymbolBindingProvider: Provider = {
  id: 'source-symbol-binding',
  version: '1.1.0',
  scanTier: 'derived',
  applicable(context) {
    return [...context.state.entities.values()].some(isSourceCallTarget);
  },
  async run(context) {
    for (const project of context.projects) {
      let ambiguousBindings = 0;
      const sourceFileBudget =
        context.scanBudgetsByProject.get(project.id)?.sourceExtractionFileBudget ?? 2_000;
      const maxBindings = Math.min(100_000, Math.max(10_000, sourceFileBudget * 10));
      let emittedBindings = 0;
      const entities = [...context.state.entities.values()].filter(
        (entity) => entity.projectId === project.id
      );
      const fileEntities = entities.filter(
        (entity) => entity.kind === 'file' && entity.attributes.role !== 'test'
      );
      const symbols = new Map(
        entities.filter(isSourceCallTarget).map((entity) => [entity.id, entity])
      );
      const symbolsByFile = new Map<string, WorkspaceKnowledgeEntity[]>();
      const importedFilesByFile = new Map<string, Set<string>>();
      for (const relation of context.state.relations.values()) {
        if (relation.kind === 'defines' && symbols.has(relation.to)) {
          const values = symbolsByFile.get(relation.from) ?? [];
          values.push(symbols.get(relation.to) as WorkspaceKnowledgeEntity);
          symbolsByFile.set(relation.from, values);
        }
        if (relation.kind === 'imports') {
          const target = context.state.entities.get(relation.to);
          if (target?.kind !== 'file' || target.projectId !== project.id) continue;
          const values = importedFilesByFile.get(relation.from) ?? new Set<string>();
          values.add(relation.to);
          importedFilesByFile.set(relation.from, values);
        }
      }
      for (const fileEntity of fileEntities) {
        if (emittedBindings >= maxBindings) break;
        const artifact = stringValue(fileEntity.attributes.artifact);
        if (!artifact) continue;
        const projectRelative = artifact.startsWith(`${project.artifactPrefix}/`)
          ? artifact.slice(project.artifactPrefix.length + 1)
          : artifact;
        const absolutePath = path.resolve(project.root, ...projectRelative.split('/'));
        let contents: string;
        try {
          const stat = await fsExtra.stat(absolutePath);
          if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
          contents = sourceCodeForExtraction(
            absolutePath,
            await fsExtra.readFile(absolutePath, 'utf8')
          );
        } catch {
          continue;
        }
        const candidateSymbols = [
          ...(symbolsByFile.get(fileEntity.id) ?? []),
          ...[...(importedFilesByFile.get(fileEntity.id) ?? [])].flatMap(
            (targetFile) => symbolsByFile.get(targetFile) ?? []
          ),
        ];
        const byName = new Map<string, WorkspaceKnowledgeEntity[]>();
        for (const symbol of candidateSymbols) {
          if (symbol.label.length < 3) continue;
          const values = byName.get(symbol.label) ?? [];
          if (!values.some((value) => value.id === symbol.id)) values.push(symbol);
          byName.set(symbol.label, values);
        }
        for (const [name, targets] of byName) {
          const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const callPattern = new RegExp(`\\b${escapedName}\\s*\\(`, 'g');
          const matches = [...contents.matchAll(callPattern)];
          if (matches.length === 0) continue;
          if (targets.length !== 1) {
            ambiguousBindings += matches.length;
            continue;
          }
          const target = targets[0];
          for (const match of matches.slice(0, 20)) {
            if (emittedBindings >= maxBindings) break;
            const line = contents.slice(0, match.index ?? 0).split(/\r?\n/).length;
            // The declaration itself has the same lexical shape in several
            // languages. Never turn its proven definition line into a call.
            if (target.proofIds.some((proofId) => context.state.proofs.get(proofId)?.line === line))
              continue;
            const proof = await context.state.addProof({
              provider: this.id,
              artifact,
              absolutePath,
              line,
              derivation: 'extracted',
              trust: 'observed',
              confidence: 'medium',
              detail: `Unambiguous local call to ${name}`,
            });
            context.state.addRelation({
              from: fileEntity.id,
              to: target.id,
              kind: 'calls',
              derivation: 'extracted',
              trust: 'observed',
              confidence: 'medium',
              proofIds: [proof],
            });
            emittedBindings += 1;
          }
        }
      }
      if (emittedBindings >= maxBindings) {
        context.state.diagnostics.push({
          code: 'graph.provider.source_symbol_binding.limit_reached',
          severity: 'info',
          entityIds: [stableId('project', `project:${project.id}`)],
          message: `Source call binding for ${project.id} reached its adaptive ${maxBindings}-relation budget.`,
          recommendation:
            'Increase graphSourceBudget or use compiler/language-server semantic evidence when more exhaustive call topology is required.',
        });
      }
      if (ambiguousBindings > 0) {
        context.state.diagnostics.push({
          code: 'graph.provider.source_symbol_binding.ambiguous_calls',
          severity: 'info',
          entityIds: [stableId('project', `project:${project.id}`)],
          message: `${ambiguousBindings} call site(s) in ${project.id} were left unbound because more than one proven local symbol matched.`,
          recommendation:
            'Provide compiler or language-server semantic evidence when exact overload or dynamic dispatch resolution is required.',
        });
      }
    }
  },
};

function generatedReference(contents: string): string | null {
  const header = contents.slice(0, 12_000);
  const reference = header.match(
    /^[\t ]*(?:\/\/|#|\/\*+|\*|<!--|--)[\t ]*(?:code generated by|generated from:|this file is autogenerated from:|@generated by)\s*(?:(?:\/\/|#|\*|--)[\t ]*)?[`"']?([^`"'\s;*,]+)/im
  )?.[1];
  const normalized = reference?.replace(/^\.\//, '').replace(/[.,:]+$/, '') ?? '';
  if (!normalized || !path.posix.basename(normalized.replace(/\\/g, '/'))) return null;
  return normalized;
}

type RustExtensionDeclaration = {
  name: string;
  line: number;
  operations: string[];
  scripts: string[];
};

function balancedMacroBody(contents: string, openIndex: number): string | null {
  let depth = 0;
  let quote: '"' | null = null;
  let escaped = false;
  for (let index = openIndex; index < contents.length; index += 1) {
    const character = contents[index];
    if (quote) {
      if (character === quote && !escaped) quote = null;
      escaped = character === '\\' && !escaped;
      if (character !== '\\') escaped = false;
      continue;
    }
    if (character === '"') {
      quote = character;
      continue;
    }
    if (character === '(') depth += 1;
    if (character === ')') {
      depth -= 1;
      if (depth === 0) return contents.slice(openIndex + 1, index);
    }
  }
  return null;
}

function rustExtensionDeclarations(contents: string): RustExtensionDeclaration[] {
  const declarations: RustExtensionDeclaration[] = [];
  // `extension!` is a specific Deno Core macro. A suffix match inside macros
  // such as `register_extension!` would make unrelated Rust repositories look
  // like runtime bridges and leave this provider spuriously partial.
  const pattern = /(?<![A-Za-z0-9_:])(?:deno_core::)?extension!\s*\(/g;
  for (const match of contents.matchAll(pattern)) {
    const openIndex = (match.index ?? 0) + match[0].lastIndexOf('(');
    const body = balancedMacroBody(contents, openIndex);
    if (!body) continue;
    const name = body.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*,/)?.[1];
    if (!name) continue;
    const operations = [
      ...new Set(
        [...body.matchAll(/\bops\s*=\s*\[([\s\S]*?)\]/g)].flatMap((section) =>
          [...section[1].matchAll(/\b(op_[A-Za-z0-9_]+)\b/g)].map((operation) => operation[1])
        )
      ),
    ].sort();
    const scripts = [
      ...new Set(
        [
          ...body.matchAll(/\b(?:esm|js|lazy_loaded_esm|lazy_loaded_js)\s*=\s*\[([\s\S]*?)\]/g),
        ].flatMap((section) =>
          [...section[1].matchAll(/["']([^"']+\.(?:[cm]?[jt]s|tsx?|jsx?))["']/g)].map(
            (script) => script[1]
          )
        )
      ),
    ].sort();
    declarations.push({
      name,
      line: contents.slice(0, match.index ?? 0).split(/\r?\n/).length,
      operations,
      scripts,
    });
  }
  return declarations;
}

function lineOfToken(contents: string, token: string): number | undefined {
  const index = contents.indexOf(token);
  return index < 0 ? undefined : contents.slice(0, index).split(/\r?\n/).length;
}

/** Evidence-backed Rust ↔ JavaScript/TypeScript runtime bridges. The first
 * profile recognizes Deno Core extension macros and op2 operations without
 * claiming unsupported FFI mechanisms in other ecosystems. */
const runtimeBridgeSemanticProvider: Provider = {
  id: 'runtime-bridge-semantics',
  version: '1.0.0',
  scanTier: 'adaptive-semantic',
  async applicable(context) {
    for (const project of context.projects) {
      for (const file of context.semanticFilesByProject.get(project.id) ?? []) {
        if (
          path.extname(file).toLowerCase() !== '.rs' ||
          isNonProductionArtifact(project.root, file)
        ) {
          continue;
        }
        try {
          const contents = await fsExtra.readFile(file, 'utf8');
          if (/(?<![A-Za-z0-9_:])(?:deno_core::)?extension!\s*\(/.test(contents)) return true;
        } catch {
          // Unreadable candidates do not make the provider applicable.
        }
      }
    }
    return false;
  },
  async run(context) {
    for (const project of context.projects) {
      const projectFiles = context.semanticFilesByProject.get(project.id) ?? [];
      const rustFiles = projectFiles.filter(
        (file) =>
          path.extname(file).toLowerCase() === '.rs' && !isNonProductionArtifact(project.root, file)
      );
      for (const rustFile of rustFiles) {
        let contents = '';
        try {
          const stats = await fsExtra.stat(rustFile);
          if (stats.size > 2 * 1024 * 1024) continue;
          contents = await fsExtra.readFile(rustFile, 'utf8');
        } catch {
          continue;
        }
        const declarations = rustExtensionDeclarations(contents);
        if (declarations.length === 0) continue;
        const rustArtifact = context.state.artifactPath(rustFile, project);
        const rustProof = await context.state.addProof({
          provider: this.id,
          artifact: rustArtifact,
          absolutePath: rustFile,
          derivation: 'extracted',
          trust: 'observed',
          confidence: 'high',
          detail: 'Deno Core Rust extension declaration',
        });
        const rustFileEntity = context.state.addEntity({
          kind: 'file',
          key: `file:${project.id}:${rustArtifact}`,
          label: rustArtifact,
          projectId: project.id,
          aliases: [path.basename(rustFile)],
          attributes: { artifact: rustArtifact, language: 'rust', runtimeBridge: 'deno-core' },
          proofIds: [rustProof],
        });
        context.state.addRelation({
          from: stableId('project', `project:${project.id}`),
          to: rustFileEntity,
          kind: 'contains',
          proofIds: [rustProof],
        });
        for (const declaration of declarations) {
          const declarationProof = await context.state.addProof({
            provider: this.id,
            artifact: rustArtifact,
            absolutePath: rustFile,
            line: declaration.line,
            derivation: 'extracted',
            trust: 'observed',
            confidence: 'high',
            detail: `Deno Core extension ${declaration.name}`,
          });
          const protocol = context.state.addEntity({
            kind: 'protocol',
            key: `runtime-bridge:${project.id}:deno-core:${rustArtifact}:${declaration.name}`,
            label: `${declaration.name} Rust JavaScript runtime bridge`,
            projectId: project.id,
            aliases: [
              declaration.name,
              `${declaration.name} cross-language bridge`,
              'Rust JavaScript TypeScript bridge',
            ],
            attributes: {
              mechanism: 'deno_core::extension!',
              languages: ['javascript', 'rust', 'typescript'],
            },
            proofIds: [declarationProof],
          });
          context.state.addRelation({
            from: stableId('project', `project:${project.id}`),
            to: protocol,
            kind: 'contains',
            proofIds: [declarationProof],
          });
          context.state.addRelation({
            from: rustFileEntity,
            to: protocol,
            kind: 'implements-protocol',
            proofIds: [declarationProof],
          });
          for (const language of ['rust', 'javascript', 'typescript']) {
            const languageEntity = stableId('language', `language:${project.id}:${language}`);
            if (context.state.entities.has(languageEntity)) {
              context.state.addRelation({
                from: protocol,
                to: languageEntity,
                kind: 'uses-language',
                proofIds: [declarationProof],
              });
            }
          }
          const operations = new Map<string, string>();
          for (const operation of declaration.operations) {
            const operationLine = lineOfToken(contents, operation);
            const operationProof = await context.state.addProof({
              provider: this.id,
              artifact: rustArtifact,
              absolutePath: rustFile,
              ...(operationLine ? { line: operationLine } : {}),
              derivation: 'extracted',
              trust: 'observed',
              confidence: 'high',
              detail: `Rust op2 bridge operation ${operation}`,
            });
            const operationEntity = context.state.addEntity({
              kind: 'symbol',
              key: `symbol:${project.id}:${rustArtifact}:function:${operation}`,
              label: operation,
              projectId: project.id,
              aliases: [`rust:${operation}`, `javascript:${operation}`],
              attributes: {
                symbolKind: 'function',
                language: 'rust',
                bridgeMechanism: 'op2',
              },
              proofIds: [operationProof],
            });
            operations.set(operation, operationEntity);
            context.state.addRelation({
              from: rustFileEntity,
              to: operationEntity,
              kind: 'defines',
              proofIds: [operationProof],
            });
            context.state.addRelation({
              from: operationEntity,
              to: protocol,
              kind: 'implements-protocol',
              proofIds: [operationProof, declarationProof],
            });
          }
          for (const scriptReference of declaration.scripts) {
            const scriptFile = path.resolve(path.dirname(rustFile), scriptReference);
            if (!(await fsExtra.pathExists(scriptFile))) continue;
            let scriptContents = '';
            try {
              scriptContents = await fsExtra.readFile(scriptFile, 'utf8');
            } catch {
              continue;
            }
            const scriptArtifact = context.state.artifactPath(scriptFile, project);
            const scriptProof = await context.state.addProof({
              provider: this.id,
              artifact: scriptArtifact,
              absolutePath: scriptFile,
              derivation: 'extracted',
              trust: 'observed',
              confidence: 'high',
              detail: `${declaration.name} JavaScript/TypeScript extension source`,
            });
            const scriptEntity = context.state.addEntity({
              kind: 'file',
              key: `file:${project.id}:${scriptArtifact}`,
              label: scriptArtifact,
              projectId: project.id,
              aliases: [path.basename(scriptFile)],
              attributes: {
                artifact: scriptArtifact,
                language: sourceLanguage(scriptFile, project.runtime),
                runtimeBridge: 'deno-core',
              },
              proofIds: [scriptProof],
            });
            context.state.addRelation({
              from: rustFileEntity,
              to: scriptEntity,
              kind: 'references',
              confidence: 'high',
              proofIds: [declarationProof, scriptProof],
            });
            context.state.addRelation({
              from: scriptEntity,
              to: protocol,
              kind: 'implements-protocol',
              proofIds: [scriptProof, declarationProof],
            });
            for (const [operation, operationEntity] of operations) {
              const callLine = lineOfToken(scriptContents, operation);
              if (!callLine) continue;
              const callProof = await context.state.addProof({
                provider: this.id,
                artifact: scriptArtifact,
                absolutePath: scriptFile,
                line: callLine,
                derivation: 'extracted',
                trust: 'observed',
                confidence: 'high',
                detail: `JavaScript/TypeScript call to Rust operation ${operation}`,
              });
              context.state.addRelation({
                from: scriptEntity,
                to: operationEntity,
                kind: 'calls',
                confidence: 'high',
                proofIds: [callProof, declarationProof],
              });
            }
          }
        }
      }
    }
  },
};

const SEMANTIC_PROTOCOL_NAME = /^[A-Z][A-Za-z0-9_]{3,}$/;
const SEMANTIC_PROTOCOL_STOP_NAMES = new Set([
  'Client',
  'Config',
  'Context',
  'Data',
  'Error',
  'Event',
  'Message',
  'Options',
  'Request',
  'Response',
  'Result',
  'Schema',
  'Type',
  'Value',
]);

/**
 * Connects generated implementations across languages and emits an executable,
 * manifest-backed lifecycle plan for every runtime root in a polyglot project.
 */
const polyglotSemanticProvider: Provider = {
  id: 'polyglot-semantics',
  version: '1.1.0',
  scanTier: 'adaptive-deep',
  applicable(context) {
    return context.projects.some((project) => {
      const concreteRuntimeCandidates = new Set(
        (project.runtimeCandidates ?? []).filter(
          (runtime) => runtime && runtime !== 'unknown' && runtime !== 'generic'
        )
      );
      return (
        concreteRuntimeCandidates.size > 1 || buildPolyglotLifecyclePlan(project.root).polyglot
      );
    });
  },
  async run(context) {
    for (const project of context.projects) {
      const projectEntity = stableId('project', `project:${project.id}`);
      const projectFiles = context.deepFilesByProject.get(project.id) ?? [];
      const lifecyclePlan = buildPolyglotLifecyclePlan(project.root);

      const packages = [...context.state.entities.values()].filter(
        (entity) => entity.kind === 'package' && entity.projectId === project.id
      );
      for (const plannedUnit of lifecyclePlan.units) {
        const runtime = plannedUnit.runtime;
        const manifestFile = path.resolve(project.root, plannedUnit.manifest);
        const manifestArtifact = context.state.artifactPath(manifestFile, project);
        const packageEntity = packages.find(
          (candidate) => candidate.attributes.manifest === manifestArtifact
        );
        const proofIds = packageEntity?.proofIds ?? [
          await context.state.addProof({
            provider: this.id,
            artifact: manifestArtifact,
            absolutePath: manifestFile,
            derivation: 'extracted',
            trust: 'observed',
            confidence: 'high',
            detail: `${runtime} runtime-unit manifest`,
          }),
        ];
        const root = context.state.artifactPath(path.dirname(manifestFile), project);
        const commands = Object.fromEntries(
          plannedUnit.stages.map((candidate) => [candidate.stage, candidate.command])
        );
        const unit = context.state.addEntity({
          kind: 'runtime-unit',
          key: `runtime-unit:${project.id}:${runtime}:${manifestArtifact}`,
          label: `${runtime}:${root}:${path.basename(manifestFile)}`,
          projectId: project.id,
          aliases: [runtime, root],
          attributes: {
            runtime,
            root,
            ecosystem: plannedUnit.ecosystem,
            role: plannedUnit.role,
            manifest: manifestArtifact,
            stages: Object.keys(commands).sort(),
            orchestrationMode: 'native-manifest',
          },
          proofIds,
        });
        context.state.addRelation({
          from: projectEntity,
          to: unit,
          kind: 'contains',
          confidence: 'high',
          proofIds,
        });
        if (packageEntity) {
          context.state.addRelation({
            from: unit,
            to: packageEntity.id,
            kind: 'configured-by',
            confidence: 'high',
            proofIds,
          });
        }
        for (const plannedStage of plannedUnit.stages) {
          const { stage, command } = plannedStage;
          const lifecycleStage = context.state.addEntity({
            kind: 'lifecycle-stage',
            key: `lifecycle-stage:${project.id}:${runtime}:${manifestArtifact}:${stage}`,
            label: `${stage} · ${runtime}:${root}:${path.basename(manifestFile)}`,
            projectId: project.id,
            aliases: [`${runtime}:${stage}`, stage],
            attributes: {
              stage,
              command,
              runtime,
              workingDirectory: root,
              commandConfidence: plannedStage.confidence,
              preflight: plannedStage.preflight,
            },
            proofIds,
          });
          context.state.addRelation({
            from: unit,
            to: lifecycleStage,
            kind: 'contains',
            confidence: 'high',
            proofIds,
          });
        }
      }

      for (const file of projectFiles.filter((candidate) =>
        SOURCE_EXTENSIONS.has(path.extname(candidate).toLowerCase())
      )) {
        let contents = '';
        try {
          contents = await fsExtra.readFile(file, 'utf8');
        } catch {
          continue;
        }
        const reference = generatedReference(contents);
        if (!reference) continue;
        const artifact = context.state.artifactPath(file, project);
        const fileEntity = stableId('file', `file:${project.id}:${artifact}`);
        if (!context.state.entities.has(fileEntity)) continue;
        const proof = await context.state.addProof({
          provider: this.id,
          artifact,
          absolutePath: file,
          line: 1,
          derivation: 'extracted',
          trust: 'observed',
          confidence: 'high',
          detail: `Generated from ${reference}`,
        });
        const existingFile = context.state.entities.get(fileEntity);
        if (existingFile) {
          context.state.addEntity({
            kind: 'file',
            key: existingFile.identity.key,
            label: existingFile.label,
            projectId: project.id,
            aliases: existingFile.identity.aliases,
            attributes: { ...existingFile.attributes, generated: true },
            proofIds: [...existingFile.proofIds, proof],
          });
        }
        const definedSymbols = [...context.state.relations.values()]
          .filter((relation) => relation.kind === 'defines' && relation.from === fileEntity)
          .map((relation) => context.state.entities.get(relation.to))
          .filter((entity): entity is WorkspaceKnowledgeEntity => entity?.kind === 'symbol');
        for (const symbol of definedSymbols) {
          context.state.addEntity({
            kind: 'symbol',
            key: symbol.identity.key,
            label: symbol.label,
            projectId: project.id,
            aliases: symbol.identity.aliases,
            attributes: { ...symbol.attributes, generated: true },
            proofIds: [...symbol.proofIds, proof],
          });
        }
        const normalizedReference = reference.replace(/^\.\//, '').replace(/[.,:]$/, '');
        const generatorCandidates = [
          path.resolve(project.root, normalizedReference),
          path.resolve(path.dirname(file), normalizedReference),
        ];
        const generatorFile = generatorCandidates.find((candidate) =>
          projectFiles.includes(candidate)
        );
        if (generatorFile) {
          const generatorArtifact = context.state.artifactPath(generatorFile, project);
          const generatorEntity = stableId('file', `file:${project.id}:${generatorArtifact}`);
          if (context.state.entities.has(generatorEntity)) {
            context.state.addRelation({
              from: fileEntity,
              to: generatorEntity,
              kind: 'generated-by',
              derivation: 'extracted',
              trust: 'observed',
              confidence: 'high',
              proofIds: [proof],
            });
            continue;
          }
        }
        const schema = context.state.addEntity({
          kind: 'schema',
          key: `generation-source:${project.id}:${normalizedReference}`,
          label: path.posix.basename(normalizedReference),
          projectId: project.id,
          aliases: [normalizedReference],
          attributes: { sourceReference: normalizedReference, discoveredFromGeneratedHeader: true },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: fileEntity,
          to: schema,
          kind: 'generated-from',
          derivation: 'extracted',
          trust: 'observed',
          confidence: 'medium',
          proofIds: [proof],
        });
      }

      const generatedTypes = [...context.state.entities.values()].filter(
        (entity) =>
          entity.projectId === project.id &&
          entity.kind === 'symbol' &&
          entity.attributes.generated === true &&
          entity.attributes.symbolKind === 'type' &&
          typeof entity.attributes.language === 'string' &&
          SEMANTIC_PROTOCOL_NAME.test(entity.label) &&
          !SEMANTIC_PROTOCOL_STOP_NAMES.has(entity.label)
      );
      const groups = new Map<string, WorkspaceKnowledgeEntity[]>();
      for (const entity of generatedTypes) {
        const group = groups.get(entity.label) ?? [];
        group.push(entity);
        groups.set(entity.label, group);
      }
      for (const [name, implementations] of [...groups.entries()]
        .filter(
          ([, entities]) => new Set(entities.map((entity) => entity.attributes.language)).size > 1
        )
        .sort(([left], [right]) => left.localeCompare(right))
        .slice(0, 1_000)) {
        const ordered = implementations.sort(
          (left, right) =>
            String(left.attributes.language).localeCompare(String(right.attributes.language)) ||
            left.id.localeCompare(right.id)
        );
        const languages = [...new Set(ordered.map((entity) => String(entity.attributes.language)))];
        const proofIds = [...new Set(ordered.flatMap((entity) => entity.proofIds))];
        const protocol = context.state.addEntity({
          kind: 'protocol',
          key: `protocol:${project.id}:${name}`,
          label: name,
          projectId: project.id,
          aliases: languages.map((language) => `${language}:${name}`),
          attributes: { languages, implementationCount: ordered.length, source: 'generated-types' },
          proofIds,
        });
        for (const implementation of ordered) {
          context.state.addRelation({
            from: implementation.id,
            to: protocol,
            kind: 'implements-protocol',
            derivation: 'inferred',
            trust: 'corroborated',
            confidence: 'high',
            proofIds: implementation.proofIds,
          });
        }
        const canonical = ordered[0];
        for (const equivalent of ordered.slice(1)) {
          context.state.addRelation({
            from: equivalent.id,
            to: canonical.id,
            kind: 'equivalent-to',
            derivation: 'inferred',
            trust: 'corroborated',
            confidence: 'high',
            proofIds: [...canonical.proofIds, ...equivalent.proofIds],
          });
        }
      }
    }
  },
};

const serviceContractProvider: Provider = {
  id: 'workspace-service-contract',
  version: '1.1.0',
  scanTier: 'derived',
  applicable(context) {
    return Boolean(
      context.contract?.projects.some(
        (project) =>
          project.ports.length > 0 ||
          project.contracts.owns.length > 0 ||
          project.contracts.apis.length > 0 ||
          project.contracts.publishes.length > 0 ||
          project.contracts.consumes.length > 0 ||
          project.contracts.env.length > 0
      )
    );
  },
  async run(context) {
    if (!context.contract) return;
    const events = new Map<string, string>();
    for (const project of [...context.contract.projects].sort((a, b) =>
      a.slug.localeCompare(b.slug)
    )) {
      const contract = project.contracts;
      if (
        project.ports.length === 0 &&
        contract.owns.length === 0 &&
        contract.apis.length === 0 &&
        contract.publishes.length === 0 &&
        contract.consumes.length === 0 &&
        contract.env.length === 0
      ) {
        continue;
      }
      const proof = await context.state.addProof({
        provider: this.id,
        artifact: WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract,
        absolutePath: path.join(context.workspacePath, '.workspai', 'workspace.contract.json'),
        pointer: `/projects/${project.slug}/contracts`,
        trust: 'authoritative',
        derivation: 'authored',
        detail: `Service contract for ${project.slug}`,
      });
      const projectEntity = stableId('project', `project:${project.slug}`);
      const service = context.state.addEntity({
        kind: 'service',
        key: `contract-service:${project.slug}`,
        label: project.slug,
        projectId: project.slug,
        attributes: {
          ports: project.ports.map((port) => `${port.protocol}:${port.port}`),
          owns: [...contract.owns].sort(),
          environmentKeys: [...contract.env].sort(),
        },
        proofIds: [proof],
      });
      context.state.addRelation({
        from: projectEntity,
        to: service,
        kind: 'implements',
        trust: 'authoritative',
        derivation: 'authored',
        proofIds: [proof],
      });
      for (const api of [...contract.apis].sort((a, b) => a.name.localeCompare(b.name))) {
        const apiEntity = context.state.addEntity({
          kind: 'api',
          key: `contract-api:${project.slug}:${api.name}:${api.basePath}`,
          label: api.name,
          projectId: project.slug,
          attributes: { basePath: api.basePath, runtimeRegistrationRequired: true },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: service,
          to: apiEntity,
          kind: 'exposes',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
      }
      for (const event of [...contract.publishes, ...contract.consumes].sort()) {
        if (!events.has(event)) {
          events.set(
            event,
            context.state.addEntity({
              kind: 'queue',
              key: `event:${event}`,
              label: event,
              attributes: { protocol: 'workspace-event' },
              proofIds: [proof],
            })
          );
        }
      }
      for (const event of [...contract.publishes].sort()) {
        const eventEntity = events.get(event);
        if (!eventEntity) continue;
        context.state.addRelation({
          from: service,
          to: eventEntity,
          kind: 'publishes',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
      }
      for (const event of [...contract.consumes].sort()) {
        const eventEntity = events.get(event);
        if (!eventEntity) continue;
        context.state.addRelation({
          from: service,
          to: eventEntity,
          kind: 'consumes',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
      }
    }
  },
};

const openApiProvider: Provider = {
  id: 'openapi',
  version: '1.1.1',
  scanTier: 'complete-inventory',
  applicable(context) {
    return context.projects.some((project) =>
      (context.filesByProject.get(project.id) ?? []).some(isOpenApiCandidate)
    );
  },
  async run(context) {
    for (const project of context.projects) {
      const files = (context.filesByProject.get(project.id) ?? []).filter(isOpenApiCandidate);
      for (const file of files) {
        let documents: JsonRecord[];
        try {
          documents = await readStructuredDocuments(file);
        } catch (error) {
          context.state.diagnostics.push({
            code: 'graph.provider.openapi.parse_failed',
            severity: 'warning',
            message: `Could not parse ${context.state.artifactPath(file, project)}: ${error instanceof Error ? error.message : String(error)}`,
            entityIds: [stableId('project', `project:${project.id}`)],
          });
          continue;
        }
        for (const document of documents) {
          if (!('openapi' in document) && !('swagger' in document)) continue;
          const info = asRecord(document.info);
          const title = stringValue(info?.title) ?? `${project.id} API`;
          const apiProof = await context.state.addProof({
            provider: this.id,
            artifact: context.state.artifactPath(file, project),
            absolutePath: file,
            pointer: '/info',
            trust: 'authoritative',
            detail: 'Authored OpenAPI contract',
          });
          const projectEntity = stableId('project', `project:${project.id}`);
          const apiEntity = context.state.addEntity({
            kind: 'api',
            key: `api:${project.id}:${title}`,
            label: title,
            projectId: project.id,
            attributes: {
              version: stringValue(info?.version),
              specification: stringValue(document.openapi) ?? stringValue(document.swagger),
              runtimeRegistrationRequired: true,
            },
            proofIds: [apiProof],
          });
          context.state.addRelation({
            from: projectEntity,
            to: apiEntity,
            kind: 'exposes',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [apiProof],
          });
          const schemas =
            asRecord(asRecord(document.components)?.schemas) ?? asRecord(document.definitions);
          const schemaIds = new Map<string, string>();
          for (const schemaName of Object.keys(schemas ?? {}).sort()) {
            const proof = await context.state.addProof({
              provider: this.id,
              artifact: context.state.artifactPath(file, project),
              absolutePath: file,
              pointer: `/components/schemas/${schemaName}`,
              trust: 'authoritative',
              detail: `OpenAPI schema ${schemaName}`,
            });
            const entity = context.state.addEntity({
              kind: 'schema',
              key: `schema:${project.id}:${title}:${schemaName}`,
              label: schemaName,
              projectId: project.id,
              proofIds: [proof],
            });
            schemaIds.set(schemaName, entity);
            context.state.addRelation({
              from: apiEntity,
              to: entity,
              kind: 'contains',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
          const paths = asRecord(document.paths);
          for (const route of Object.keys(paths ?? {}).sort()) {
            const operations = asRecord(paths?.[route]);
            for (const method of Object.keys(operations ?? {})
              .filter((key) => HTTP_METHODS.has(key.toLowerCase()))
              .sort()) {
              const operation = asRecord(operations?.[method]);
              const pointer = `/paths/${route.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}`;
              const proof = await context.state.addProof({
                provider: this.id,
                artifact: context.state.artifactPath(file, project),
                absolutePath: file,
                pointer,
                trust: 'authoritative',
                detail: `${method.toUpperCase()} ${route}`,
              });
              const endpoint = context.state.addEntity({
                kind: 'endpoint',
                key: `endpoint:${project.id}:${title}:${method.toUpperCase()}:${route}`,
                label: `${method.toUpperCase()} ${route}`,
                projectId: project.id,
                aliases: stringArray(operation?.tags),
                attributes: {
                  method: method.toUpperCase(),
                  path: route,
                  operationId: stringValue(operation?.operationId),
                  deprecated:
                    typeof operation?.deprecated === 'boolean' ? operation.deprecated : undefined,
                  tags: stringArray(operation?.tags),
                },
                proofIds: [proof],
              });
              context.state.addRelation({
                from: apiEntity,
                to: endpoint,
                kind: 'contains',
                trust: 'authoritative',
                derivation: 'authored',
                proofIds: [proof],
              });
              const serialized = JSON.stringify(operation ?? {});
              for (const [schemaName, schemaId] of schemaIds) {
                if (!serialized.includes(`/${schemaName}`)) continue;
                context.state.addRelation({
                  from: endpoint,
                  to: schemaId,
                  kind: 'references',
                  trust: 'authoritative',
                  derivation: 'authored',
                  proofIds: [proof],
                });
              }
            }
          }
        }
      }
    }
  },
};

const API_IMPLEMENTATION_SCAN_LIMIT = 5_000;

function apiImplementationCandidateScore(root: string, file: string): number {
  const artifact = toPosix(path.relative(root, file)).toLowerCase();
  let score = 0;
  if (/(^|\/)(routes?|handlers?|controllers?|server|httpapi)(\/|$)/.test(artifact)) score += 100;
  if (/(?:^|\/)(?:api|routes?|handlers?|controllers?|server)(?:\.[a-z0-9]+)$/.test(artifact)) {
    score += 80;
  }
  if (/(^|\/)(src|app|lib)(\/|$)/.test(artifact)) score += 20;
  if (/(^|\/)(protocol|sdk|client)(\/|$)/.test(artifact)) score -= 30;
  return score;
}

function quotedOperationIdOffset(contents: string, operationId: string): number {
  for (const quote of ['"', "'", '`']) {
    const offset = contents.indexOf(`${quote}${operationId}${quote}`);
    if (offset >= 0) return offset;
  }
  return -1;
}

/**
 * Binds authored OpenAPI operations to the production source file that names
 * the same stable operation identifier. Framework route extraction remains the
 * stronger method/path proof; this provider covers router libraries and custom
 * HTTP abstractions without treating tests, generated clients, docs, or
 * filename guesses as implementation evidence.
 */
const authoredApiImplementationProvider: Provider = {
  id: 'authored-api-implementation-binding',
  version: '1.0.0',
  scanTier: 'adaptive-semantic',
  applicable(context) {
    return [...context.state.entities.values()].some(
      (entity) => entity.kind === 'endpoint' && typeof entity.attributes.operationId === 'string'
    );
  },
  async run(context) {
    for (const project of context.projects) {
      const endpointsByOperationId = new Map<string, WorkspaceKnowledgeEntity[]>();
      for (const endpoint of context.state.entities.values()) {
        const operationId = endpoint.attributes.operationId;
        if (
          endpoint.kind !== 'endpoint' ||
          endpoint.projectId !== project.id ||
          typeof operationId !== 'string' ||
          operationId.trim().length === 0
        ) {
          continue;
        }
        const endpoints = endpointsByOperationId.get(operationId) ?? [];
        endpoints.push(endpoint);
        endpointsByOperationId.set(operationId, endpoints);
      }
      if (endpointsByOperationId.size === 0) continue;

      const candidates = (context.semanticFilesByProject.get(project.id) ?? [])
        .filter(
          (file) =>
            SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()) &&
            !isNonProductionArtifact(project.root, file) &&
            !isGeneratedArtifact(project.root, file)
        )
        .sort(
          (left, right) =>
            apiImplementationCandidateScore(project.root, right) -
              apiImplementationCandidateScore(project.root, left) || left.localeCompare(right)
        )
        .slice(0, API_IMPLEMENTATION_SCAN_LIMIT);

      const bestMatches = new Map<
        string,
        { file: string; contents: string; offset: number; score: number }
      >();
      for (const file of candidates) {
        let contents: string;
        try {
          const stats = await fsExtra.stat(file);
          if (!stats.isFile() || stats.size > 2 * 1024 * 1024) continue;
          contents = await fsExtra.readFile(file, 'utf8');
        } catch {
          continue;
        }
        const score = apiImplementationCandidateScore(project.root, file);
        // An operation identifier in a protocol declaration or client surface
        // proves contract reuse, not server implementation. Only handler-like
        // production locations may satisfy implementation coverage.
        if (score < 50) continue;
        for (const operationId of endpointsByOperationId.keys()) {
          const offset = quotedOperationIdOffset(contents, operationId);
          if (offset < 0) continue;
          const current = bestMatches.get(operationId);
          if (
            current &&
            (current.score > score ||
              (current.score === score && current.file.localeCompare(file) <= 0))
          ) {
            continue;
          }
          bestMatches.set(operationId, { file, contents, offset, score });
        }
      }

      for (const [operationId, match] of bestMatches) {
        const artifact = context.state.artifactPath(match.file, project);
        const line = match.contents.slice(0, match.offset).split(/\r?\n/).length;
        const proof = await context.state.addProof({
          provider: this.id,
          artifact,
          absolutePath: match.file,
          line,
          derivation: 'extracted',
          trust: 'observed',
          confidence: 'high',
          detail: `Production handler binds OpenAPI operation ${operationId}`,
        });
        const fileEntity = context.state.addEntity({
          kind: 'file',
          key: `file:${project.id}:${artifact}`,
          label: artifact,
          projectId: project.id,
          aliases: [path.basename(match.file)],
          attributes: {
            artifact,
            language: sourceLanguage(match.file, project.runtime),
            bytes: Buffer.byteLength(match.contents),
          },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: stableId('project', `project:${project.id}`),
          to: fileEntity,
          kind: 'contains',
          derivation: 'extracted',
          trust: 'observed',
          proofIds: [proof],
        });
        for (const endpoint of endpointsByOperationId.get(operationId) ?? []) {
          context.state.addRelation({
            from: fileEntity,
            to: endpoint.id,
            kind: 'implements',
            derivation: 'extracted',
            trust: 'corroborated',
            confidence: 'high',
            proofIds: [...endpoint.proofIds, proof],
          });
        }
      }
    }
  },
};

const DYNAMIC_API_REGISTRATION_MAX_PER_API = 8;

const CONFIG_DRIVEN_ROUTE_PATTERN =
  /(?:^|[,{\n]\s*)["']?(?:routes?|upstreams?|virtualHosts?|pathPrefix)["']?\s*[:=]/im;

function dynamicApiRegistrationOffset(file: string, contents: string): number {
  const extension = path.extname(file).toLowerCase();
  if (/\.(?:json|ya?ml|toml)$/i.test(file)) {
    if (!/(?:route|routing|gateway|proxy|ingress|server)/i.test(path.basename(file))) return -1;
    const match = CONFIG_DRIVEN_ROUTE_PATTERN.exec(contents);
    return match?.index ?? -1;
  }
  const patterns: readonly RegExp[] =
    extension === '.py'
      ? [/\b(?:include_router|add_api_route|mount)\s*\(/]
      : ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(extension)
        ? [
            /\b(?:router|app)\.(?:use|route|register)\s*\(/,
            /\b(?:registerRoutes?|configureRoutes?)\s*\(/i,
            /\b(?:routeModule|routeMatcher|routesManifest|appPathsManifest)\b/,
          ]
        : extension === '.go'
          ? [
              /\.\s*InstallAPIGroups?\s*\(/,
              /\.\s*registerResourceHandlers\s*\(/,
              /\b(?:registerRoutes?|configureRoutes?)\s*\(/i,
            ]
          : ['.java', '.kt', '.kts', '.scala', '.cs', '.fs', '.fsx', '.vb'].includes(extension)
            ? [
                /\b(?:RouterFunction|RequestMappingHandlerMapping|MapControllers|MapGroup)\s*[<(]/,
                /\b(?:registerRoutes?|configureRoutes?)\s*\(/i,
                /\bregister(?:Rest)?(?:Action|Handler)\s*\(/,
              ]
            : extension === '.rb'
              ? [
                  /\broutes\.draw\s+do\b/,
                  /\bmount\s+(?:[A-Z][\w:]*|["'])/,
                  /\b(?:resources?|namespace|scope)\s+[:"']/,
                  /\b(?:get|post|put|patch|delete|match)\s+["']/,
                ]
              : [/\b(?:registerRoutes?|configureRoutes?)\s*\(/i];
  for (const pattern of patterns) {
    const match = pattern.exec(contents);
    if (match) return match.index;
  }
  return -1;
}

/**
 * Represents runtime- and configuration-generated routing without pretending
 * that every authored endpoint has a statically provable handler. The graph
 * binds a proof-carrying registration unit to the API; endpoint-level coverage
 * remains unknown until a method/path or operation-id implementation is found.
 */
const dynamicApiRegistrationProvider: Provider = {
  id: 'dynamic-api-registration-binding',
  version: '1.1.0',
  scanTier: 'adaptive-semantic',
  applicable(context) {
    if (![...context.state.entities.values()].some((entity) => entity.kind === 'api')) return false;
    return context.projects.some((project) =>
      (context.semanticFilesByProject.get(project.id) ?? [])
        .filter(
          (file) =>
            (SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()) ||
              /\.(?:json|ya?ml|toml)$/i.test(file)) &&
            (apiImplementationCandidateScore(project.root, file) >= 20 ||
              /\.(?:json|ya?ml|toml)$/i.test(file)) &&
            !isNonProductionArtifact(project.root, file) &&
            !isGeneratedArtifact(project.root, file) &&
            !isOpenApiCandidate(file)
        )
        .slice(0, API_IMPLEMENTATION_SCAN_LIMIT)
        .some((file) => {
          try {
            const stat = fsExtra.statSync(file);
            return (
              stat.isFile() &&
              stat.size <= 2 * 1024 * 1024 &&
              dynamicApiRegistrationOffset(file, fsExtra.readFileSync(file, 'utf8')) >= 0
            );
          } catch {
            return false;
          }
        })
    );
  },
  async run(context) {
    for (const project of context.projects) {
      const apis = [...context.state.entities.values()].filter(
        (entity) =>
          entity.kind === 'api' &&
          entity.projectId === project.id &&
          entity.attributes.runtimeRegistrationRequired === true
      );
      if (apis.length === 0) continue;
      const candidates = (context.semanticFilesByProject.get(project.id) ?? [])
        .filter(
          (file) =>
            (SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()) ||
              /\.(?:json|ya?ml|toml)$/i.test(file)) &&
            !isNonProductionArtifact(project.root, file) &&
            !isGeneratedArtifact(project.root, file) &&
            !isOpenApiCandidate(file) &&
            (apiImplementationCandidateScore(project.root, file) >= 20 ||
              /\.(?:json|ya?ml|toml)$/i.test(file))
        )
        .sort(
          (left, right) =>
            apiImplementationCandidateScore(project.root, right) -
              apiImplementationCandidateScore(project.root, left) || left.localeCompare(right)
        )
        .slice(0, API_IMPLEMENTATION_SCAN_LIMIT);
      let emittedRegistrations = 0;
      const registrationLimit = Math.max(1, apis.length * DYNAMIC_API_REGISTRATION_MAX_PER_API);
      for (const file of candidates) {
        if (emittedRegistrations >= registrationLimit) break;
        let contents: string;
        try {
          const stat = await fsExtra.stat(file);
          if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
          contents = await fsExtra.readFile(file, 'utf8');
        } catch {
          continue;
        }
        const offset = dynamicApiRegistrationOffset(file, contents);
        if (offset < 0) continue;
        const targetApis =
          apis.length === 1
            ? apis
            : apis.filter((api) =>
                api.label
                  .toLowerCase()
                  .split(/[^a-z0-9]+/)
                  .filter((token) => token.length >= 4)
                  .some((token) => contents.toLowerCase().includes(token))
              );
        if (targetApis.length === 0) continue;
        const artifact = context.state.artifactPath(file, project);
        const proof = await context.state.addProof({
          provider: this.id,
          artifact,
          absolutePath: file,
          line: contents.slice(0, offset).split(/\r?\n/).length,
          derivation: 'extracted',
          trust: 'observed',
          confidence: 'high',
          detail: /\.(?:json|ya?ml|toml)$/i.test(file)
            ? 'Configuration-driven API topology registration'
            : 'Runtime-generated API topology registration',
        });
        const fileEntity = context.state.addEntity({
          kind: 'file',
          key: `file:${project.id}:${artifact}`,
          label: artifact,
          projectId: project.id,
          aliases: [path.basename(file)],
          attributes: { artifact, language: sourceLanguage(file, project.runtime) },
          proofIds: [proof],
        });
        const registration = context.state.addEntity({
          kind: 'runtime-unit',
          key: `dynamic-api-registration:${project.id}:${artifact}`,
          label: `${path.basename(file)} API registration`,
          projectId: project.id,
          attributes: {
            mechanism: /\.(?:json|ya?ml|toml)$/i.test(file)
              ? 'configuration-driven-routing'
              : 'runtime-generated-routing',
          },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: stableId('project', `project:${project.id}`),
          to: registration,
          kind: 'contains',
          derivation: 'extracted',
          trust: 'observed',
          proofIds: [proof],
        });
        context.state.addRelation({
          from: registration,
          to: fileEntity,
          kind: 'configured-by',
          derivation: 'extracted',
          trust: 'observed',
          proofIds: [proof],
        });
        for (const api of targetApis) {
          context.state.addRelation({
            from: registration,
            to: api.id,
            kind: 'implements',
            derivation: 'extracted',
            trust: 'corroborated',
            confidence: 'high',
            proofIds: [...api.proofIds, proof],
          });
        }
        emittedRegistrations += 1;
      }
    }
  },
};

type GraphqlTopLevelDefinition = {
  kind:
    | 'schema'
    | 'scalar'
    | 'type'
    | 'interface'
    | 'union'
    | 'enum'
    | 'input'
    | 'directive'
    | 'query'
    | 'mutation'
    | 'subscription'
    | 'fragment';
  name: string;
  line: number;
  extended: boolean;
};

/**
 * Tokenize enough of GraphQL to classify top-level SDL and executable
 * definitions without mistaking selection fields such as `type` for schema
 * declarations. This intentionally avoids a heavyweight parser dependency,
 * while honoring comments, quoted strings, block strings and brace depth.
 */
function graphqlTopLevelDefinitions(contents: string): GraphqlTopLevelDefinition[] {
  const tokens: Array<{ value: string; line: number }> = [];
  let line = 1;
  for (let index = 0; index < contents.length;) {
    const character = contents[index];
    if (character === '\n') {
      line += 1;
      index += 1;
      continue;
    }
    if (/\s|,/.test(character)) {
      index += 1;
      continue;
    }
    if (character === '#') {
      while (index < contents.length && contents[index] !== '\n') index += 1;
      continue;
    }
    if (contents.startsWith('"""', index)) {
      index += 3;
      while (index < contents.length && !contents.startsWith('"""', index)) {
        if (contents[index] === '\n') line += 1;
        index += 1;
      }
      index = Math.min(contents.length, index + 3);
      continue;
    }
    if (character === '"') {
      index += 1;
      let escaped = false;
      while (index < contents.length) {
        const current = contents[index];
        if (current === '\n') line += 1;
        if (current === '"' && !escaped) {
          index += 1;
          break;
        }
        escaped = current === '\\' && !escaped;
        if (current !== '\\') escaped = false;
        index += 1;
      }
      continue;
    }
    const name = contents.slice(index).match(/^[_A-Za-z][_0-9A-Za-z]*/)?.[0];
    if (name) {
      tokens.push({ value: name, line });
      index += name.length;
      continue;
    }
    tokens.push({ value: character, line });
    index += 1;
  }

  const schemaKinds = new Set<GraphqlTopLevelDefinition['kind']>([
    'schema',
    'scalar',
    'type',
    'interface',
    'union',
    'enum',
    'input',
    'directive',
  ]);
  const executableKinds = new Set<GraphqlTopLevelDefinition['kind']>([
    'query',
    'mutation',
    'subscription',
    'fragment',
  ]);
  const definitions: GraphqlTopLevelDefinition[] = [];
  if (tokens[0]?.value === '{') {
    definitions.push({
      kind: 'query',
      name: `anonymous-${tokens[0].line}`,
      line: tokens[0].line,
      extended: false,
    });
  }
  let braceDepth = 0;
  let extended = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.value === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth === 0 && token.value === 'extend') {
      extended = true;
      continue;
    }
    if (braceDepth === 0) {
      const kind = token.value as GraphqlTopLevelDefinition['kind'];
      if (schemaKinds.has(kind)) {
        const name =
          kind === 'schema'
            ? 'schema'
            : kind === 'directive'
              ? tokens[index + 1]?.value === '@'
                ? tokens[index + 2]?.value
                : undefined
              : tokens[index + 1]?.value;
        if (name && /^[_A-Za-z][_0-9A-Za-z]*$/.test(name)) {
          definitions.push({ kind, name, line: token.line, extended });
        }
        extended = false;
      } else if (executableKinds.has(kind)) {
        const candidate = tokens[index + 1]?.value;
        const name =
          candidate && /^[_A-Za-z][_0-9A-Za-z]*$/.test(candidate)
            ? candidate
            : `anonymous-${token.line}`;
        definitions.push({ kind, name, line: token.line, extended: false });
        extended = false;
      } else if (!['@', '&', '|'].includes(token.value)) {
        extended = false;
      }
    }
    if (token.value === '{') braceDepth += 1;
  }
  return definitions;
}

const interfaceContractProvider: Provider = {
  id: 'interface-contracts',
  version: '1.1.0',
  scanTier: 'complete-inventory',
  applicable(context) {
    return context.projects.some((project) =>
      (context.filesByProject.get(project.id) ?? []).some(isInterfaceContractCandidate)
    );
  },
  async run(context) {
    for (const project of context.projects) {
      const files = (context.filesByProject.get(project.id) ?? []).filter(
        isInterfaceContractCandidate
      );
      for (const file of files) {
        const artifact = context.state.artifactPath(file, project);
        const extension = path.extname(file).toLowerCase();
        if (extension === '.graphql' || extension === '.gql') {
          const contents = await fsExtra.readFile(file, 'utf8');
          const definitions = graphqlTopLevelDefinitions(contents);
          const schemaDefinitions = definitions.filter((definition) =>
            [
              'schema',
              'scalar',
              'type',
              'interface',
              'union',
              'enum',
              'input',
              'directive',
            ].includes(definition.kind)
          );
          const executableDefinitions = definitions.filter((definition) =>
            ['query', 'mutation', 'subscription', 'fragment'].includes(definition.kind)
          );
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            trust: 'authoritative',
            derivation: 'authored',
            detail:
              schemaDefinitions.length > 0
                ? 'GraphQL schema contract'
                : 'GraphQL executable document',
          });
          const fileEntity = context.state.addEntity({
            kind: 'file',
            key: `file:${project.id}:${artifact}`,
            label: artifact,
            projectId: project.id,
            aliases: [path.basename(file)],
            attributes: {
              artifact,
              language: 'graphql',
              bytes: Buffer.byteLength(contents),
              graphqlDocumentKind:
                schemaDefinitions.length > 0 && executableDefinitions.length > 0
                  ? 'mixed'
                  : schemaDefinitions.length > 0
                    ? 'schema'
                    : 'executable',
            },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: stableId('project', `project:${project.id}`),
            to: fileEntity,
            kind: 'contains',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [proof],
          });
          const protocol = context.state.addEntity({
            kind: 'protocol',
            key: 'protocol:graphql',
            label: 'GraphQL',
            aliases: ['graphql'],
            attributes: { specification: 'GraphQL' },
            proofIds: [proof],
          });
          const exposesRuntimeApi = schemaDefinitions.some(
            (definition) =>
              !definition.extended &&
              (definition.kind === 'schema' ||
                (definition.kind === 'type' &&
                  ['Query', 'Mutation', 'Subscription'].includes(definition.name)))
          );
          const api = exposesRuntimeApi
            ? context.state.addEntity({
                kind: 'api',
                key: `graphql-api:${project.id}`,
                label: `${project.id} GraphQL API`,
                projectId: project.id,
                attributes: {
                  specification: 'graphql',
                  surface: 'graphql-schema',
                  runtimeRegistrationRequired: true,
                },
                proofIds: [proof],
              })
            : null;
          if (api) {
            context.state.addRelation({
              from: stableId('project', `project:${project.id}`),
              to: api,
              kind: 'exposes',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
            context.state.addRelation({
              from: api,
              to: protocol,
              kind: 'implements-protocol',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
          for (const definition of schemaDefinitions) {
            const schema = context.state.addEntity({
              kind: 'schema',
              key: `graphql-schema:${project.id}:${artifact}:${definition.kind}:${definition.name}`,
              label: definition.name,
              projectId: project.id,
              attributes: {
                specification: 'graphql',
                definitionKind: definition.kind,
                extended: definition.extended,
                line: definition.line,
              },
              proofIds: [proof],
            });
            context.state.addRelation({
              from: fileEntity,
              to: schema,
              kind: 'defines',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
            if (api) {
              context.state.addRelation({
                from: api,
                to: schema,
                kind: 'contains',
                trust: 'authoritative',
                derivation: 'authored',
                proofIds: [proof],
              });
            }
          }
          for (const definition of executableDefinitions) {
            const operation = context.state.addEntity({
              kind: 'symbol',
              key: `graphql-operation:${project.id}:${artifact}:${definition.kind}:${definition.name}`,
              label: definition.name,
              projectId: project.id,
              attributes: {
                language: 'graphql',
                symbolKind: definition.kind === 'fragment' ? 'fragment' : 'operation',
                operationKind: definition.kind,
                artifact,
                line: definition.line,
              },
              proofIds: [proof],
            });
            context.state.addRelation({
              from: fileEntity,
              to: operation,
              kind: 'defines',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
            context.state.addRelation({
              from: operation,
              to: protocol,
              kind: 'consumes',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
          continue;
        }
        if (extension === '.proto') {
          const contents = await fsExtra.readFile(file, 'utf8');
          const contractFingerprint = hash(contents.replace(/\r\n/g, '\n').trim());
          const packageName = contents.match(/^\s*package\s+([A-Za-z_][\w.]*)\s*;/m)?.[1];
          const identityNamespace = packageName || 'unscoped';
          const definitionVariant = contractFingerprint.slice(0, 16);
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            trust: 'authoritative',
            derivation: 'authored',
            detail: 'Protocol Buffers contract',
          });
          for (const serviceMatch of contents.matchAll(/^\s*service\s+([A-Za-z_]\w*)/gm)) {
            const api = context.state.addEntity({
              kind: 'api',
              key: `protobuf-service:${identityNamespace}:${serviceMatch[1]}:${definitionVariant}`,
              label: serviceMatch[1],
              aliases: [
                ...(packageName ? [`${packageName}.${serviceMatch[1]}`] : []),
                serviceMatch[1],
              ],
              attributes: {
                specification: 'protobuf',
                package: packageName,
                definitionHash: contractFingerprint,
              },
              proofIds: [proof],
            });
            context.state.addRelation({
              from: stableId('project', `project:${project.id}`),
              to: api,
              kind: 'exposes',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
          for (const messageMatch of contents.matchAll(/^\s*message\s+([A-Za-z_]\w*)/gm)) {
            const schema = context.state.addEntity({
              kind: 'schema',
              key: `protobuf-message:${identityNamespace}:${messageMatch[1]}:${definitionVariant}`,
              label: messageMatch[1],
              aliases: [
                ...(packageName ? [`${packageName}.${messageMatch[1]}`] : []),
                messageMatch[1],
              ],
              attributes: {
                specification: 'protobuf',
                package: packageName,
                definitionHash: contractFingerprint,
              },
              proofIds: [proof],
            });
            context.state.addRelation({
              from: stableId('project', `project:${project.id}`),
              to: schema,
              kind: 'contains',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
          continue;
        }
        try {
          const document = (await readStructuredDocuments(file))[0];
          if (!document || !('asyncapi' in document)) continue;
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            trust: 'authoritative',
            derivation: 'authored',
            detail: 'AsyncAPI contract',
          });
          const api = context.state.addEntity({
            kind: 'api',
            key: `asyncapi:${project.id}:${artifact}`,
            label: stringValue(asRecord(document.info)?.title) ?? `${project.id} AsyncAPI`,
            projectId: project.id,
            attributes: {
              specification: `asyncapi ${String(document.asyncapi)}`,
              artifact,
              runtimeRegistrationRequired: true,
            },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: stableId('project', `project:${project.id}`),
            to: api,
            kind: 'exposes',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [proof],
          });
          for (const channel of Object.keys(asRecord(document.channels) ?? {}).sort()) {
            const queue = context.state.addEntity({
              kind: 'queue',
              key: `asyncapi-channel:${project.id}:${channel}`,
              label: channel,
              projectId: project.id,
              attributes: { protocol: 'asyncapi' },
              proofIds: [proof],
            });
            context.state.addRelation({
              from: api,
              to: queue,
              kind: 'publishes',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
        } catch {
          // A malformed contract remains isolated to this provider.
        }
      }
    }
  },
};

const infrastructureProvider: Provider = {
  id: 'infrastructure-as-code',
  version: '1.0.0',
  scanTier: 'complete-inventory',
  applicable(context) {
    return uniqueInventoryFiles(context).some(isInfrastructureCandidate);
  },
  async run(context) {
    const files = uniqueInventoryFiles(context).filter(isInfrastructureCandidate);
    for (const file of files) {
      const project = projectForFile(context.projects, file);
      const scopeId = project?.id ?? context.state.workspaceName;
      const subject = project
        ? stableId('project', `project:${project.id}`)
        : stableId('workspace', `workspace:${context.state.workspaceName}`);
      const artifact = context.state.artifactPath(file, project);
      const contents = await fsExtra.readFile(file, 'utf8');
      const proof = await context.state.addProof({
        provider: this.id,
        artifact,
        absolutePath: file,
        trust: 'authoritative',
        derivation: 'authored',
        detail: 'Infrastructure definition',
      });
      if (/^Dockerfile/i.test(path.basename(file))) {
        const images = [...contents.matchAll(/^\s*FROM\s+([^\s]+)(?:\s+AS\s+([^\s]+))?/gim)];
        const container = context.state.addEntity({
          kind: 'container',
          key: `dockerfile:${scopeId}:${artifact}`,
          label: `${scopeId} container image`,
          ...(project ? { projectId: project.id } : {}),
          attributes: { artifact, baseImages: images.map((match) => match[1]) },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: subject,
          to: container,
          kind: 'deploys',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
        continue;
      }
      if (/\.tf$/i.test(file)) {
        for (const resource of contents.matchAll(
          /^\s*resource\s+["']([^"']+)["']\s+["']([^"']+)["']/gm
        )) {
          const resourceType = resource[1];
          const kind: WorkspaceKnowledgeEntityKind = /(?:db|sql|rds|database)/i.test(resourceType)
            ? 'database'
            : /(?:queue|kafka|sqs|pubsub|servicebus)/i.test(resourceType)
              ? 'queue'
              : 'deployment';
          const entity = context.state.addEntity({
            kind,
            key: `terraform:${scopeId}:${resourceType}:${resource[2]}`,
            label: `${resourceType}.${resource[2]}`,
            ...(project ? { projectId: project.id } : {}),
            attributes: { resourceType, artifact },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: subject,
            to: entity,
            kind: 'deploys',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [proof],
          });
        }
        continue;
      }
      const chart = context.state.addEntity({
        kind: 'deployment',
        key: `helm:${scopeId}:${artifact}`,
        label: `${scopeId} Helm chart`,
        ...(project ? { projectId: project.id } : {}),
        attributes: { artifact, format: 'helm' },
        proofIds: [proof],
      });
      context.state.addRelation({
        from: subject,
        to: chart,
        kind: 'deploys',
        trust: 'authoritative',
        derivation: 'authored',
        proofIds: [proof],
      });
    }
  },
};

function classifyImage(image: string): WorkspaceKnowledgeEntityKind {
  const normalized = image.toLowerCase();
  if (/(?:postgres|mysql|mariadb|mongo|cassandra|cockroach|mssql|oracle)/.test(normalized))
    return 'database';
  if (/(?:rabbitmq|kafka|nats|pulsar|activemq|redis)/.test(normalized)) return 'queue';
  return 'container';
}

function legacyComposeServices(document: JsonRecord | undefined): JsonRecord | undefined {
  if (!document) return undefined;
  const reserved = new Set([
    'version',
    'name',
    'services',
    'networks',
    'volumes',
    'configs',
    'secrets',
  ]);
  const serviceMarkers = new Set([
    'image',
    'build',
    'command',
    'entrypoint',
    'ports',
    'links',
    'environment',
    'volumes',
    'depends_on',
    'external_links',
  ]);
  const entries = Object.entries(document).filter(([name, value]) => {
    if (reserved.has(name.toLowerCase())) return false;
    const candidate = asRecord(value);
    return candidate ? Object.keys(candidate).some((key) => serviceMarkers.has(key)) : false;
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const composeProvider: Provider = {
  id: 'compose',
  version: '1.2.0',
  scanTier: 'complete-inventory',
  async applicable(context) {
    return (await composeCandidateFiles(context)).length > 0;
  },
  async run(context) {
    const pendingDependencies: Array<{
      from: string;
      to: string;
      proofId: string;
    }> = [];
    for (const file of await composeCandidateFiles(context)) {
      let document: JsonRecord | undefined;
      try {
        document = (await readStructuredDocuments(file))[0];
      } catch (error) {
        context.state.diagnostics.push({
          code: 'graph.provider.compose.parse_failed',
          severity: 'warning',
          message: `Could not parse ${context.state.artifactPath(file)}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      // Compose v1 placed service definitions at the document root. It still
      // appears in long-lived enterprise repositories, so preserve that
      // authored topology without misclassifying modern top-level resources.
      const services = asRecord(document?.services) ?? legacyComposeServices(document);
      if (!services) continue;
      const ownerProject = projectForFile(context.projects, file);
      const artifact = context.state.artifactPath(file, ownerProject);
      const composeFamily = path.basename(file).toLowerCase().startsWith('docker-compose')
        ? 'docker-compose'
        : 'compose';
      const stackScope = `${ownerProject?.id ?? 'workspace'}:${path.posix.dirname(artifact)}:${composeFamily}`;
      const serviceKey = (serviceName: string) => `compose-service:${stackScope}:${serviceName}`;
      for (const serviceName of Object.keys(services).sort()) {
        const service = asRecord(services[serviceName]);
        const build = service?.build;
        const buildContext = stringValue(build) ?? stringValue(asRecord(build)?.context);
        const serviceProject = buildContext
          ? projectForFile(context.projects, path.resolve(path.dirname(file), buildContext))
          : (context.projects.find(
              (project) =>
                project.id.toLowerCase() === serviceName.toLowerCase() ||
                path.basename(project.path).toLowerCase() === serviceName.toLowerCase()
            ) ?? ownerProject);
        const proof = await context.state.addProof({
          provider: this.id,
          artifact,
          absolutePath: file,
          pointer: `/services/${serviceName}`,
          trust: 'authoritative',
          derivation: 'authored',
          detail: `Compose service ${serviceName}`,
        });
        const image = stringValue(service?.image);
        const key = serviceKey(serviceName);
        const existing = context.state.entities.get(stableId('service', key));
        const existingPorts = Array.isArray(existing?.attributes.ports)
          ? existing.attributes.ports.filter((value): value is string => typeof value === 'string')
          : [];
        const existingNetworks = Array.isArray(existing?.attributes.networks)
          ? existing.attributes.networks.filter(
              (value): value is string => typeof value === 'string'
            )
          : [];
        const existingEnvironmentKeys = Array.isArray(existing?.attributes.environmentKeys)
          ? existing.attributes.environmentKeys.filter(
              (value): value is string => typeof value === 'string'
            )
          : [];
        const serviceEntity = context.state.addEntity({
          kind: 'service',
          key,
          label: serviceName,
          ...(serviceProject?.id || existing?.projectId
            ? { projectId: serviceProject?.id ?? existing?.projectId }
            : {}),
          attributes: {
            image: image ?? existing?.attributes.image,
            ports: [
              ...new Set([...existingPorts, ...stringArray(service?.ports).map(String)]),
            ].sort((left, right) => left.localeCompare(right)),
            networks: [...new Set([...existingNetworks, ...stringArray(service?.networks)])].sort(
              (left, right) => left.localeCompare(right)
            ),
            environmentKeys: [
              ...new Set([...existingEnvironmentKeys, ...environmentKeys(service?.environment)]),
            ].sort((left, right) => left.localeCompare(right)),
          },
          proofIds: [...(existing?.proofIds ?? []), proof],
          mergeArrayAttributes: ['ports', 'networks', 'environmentKeys'],
        });
        if (serviceProject) {
          context.state.addRelation({
            from: stableId('project', `project:${serviceProject.id}`),
            to: serviceEntity,
            kind: 'contains',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [proof],
          });
        }
        if (image) {
          const runtimeEntity = context.state.addEntity({
            kind: classifyImage(image),
            key: `image:${image}`,
            label: image,
            ...(serviceProject ? { projectId: serviceProject.id } : {}),
            attributes: { image },
            proofIds: [proof],
          });
          context.state.addRelation({
            from: serviceEntity,
            to: runtimeEntity,
            kind: classifyImage(image) === 'container' ? 'runs-on' : 'depends-on',
            trust: 'authoritative',
            derivation: 'authored',
            proofIds: [proof],
          });
        }
      }
      for (const serviceName of Object.keys(services).sort()) {
        const service = asRecord(services[serviceName]);
        for (const dependency of stringArray(service?.depends_on)) {
          const proof = await context.state.addProof({
            provider: this.id,
            artifact,
            absolutePath: file,
            pointer: `/services/${serviceName}/depends_on/${dependency}`,
            trust: 'authoritative',
            derivation: 'authored',
            detail: `${serviceName} depends on ${dependency}`,
          });
          pendingDependencies.push({
            from: stableId('service', serviceKey(serviceName)),
            to: stableId('service', serviceKey(dependency)),
            proofId: proof,
          });
        }
      }
    }
    for (const dependency of pendingDependencies) {
      if (
        !context.state.entities.has(dependency.from) ||
        !context.state.entities.has(dependency.to)
      ) {
        // `depends_on` can name a service that is absent from the authored
        // Compose stack. Do not retain a proof that cannot back an entity or
        // relation in the published graph.
        context.state.proofs.delete(dependency.proofId);
        continue;
      }
      context.state.addRelation({
        from: dependency.from,
        to: dependency.to,
        kind: 'depends-on',
        trust: 'authoritative',
        derivation: 'authored',
        proofIds: [dependency.proofId],
      });
    }
  },
};

const documentationProvider: Provider = {
  id: 'documentation',
  version: '1.0.0',
  scanTier: 'complete-inventory',
  applicable(context) {
    return uniqueInventoryFiles(context).some(isDocumentationCandidate);
  },
  async run(context) {
    const seen = new Set<string>();
    const inventories = [
      context.workspaceFiles,
      ...context.projects.map((project) => context.filesByProject.get(project.id) ?? []),
    ];
    for (const inventory of inventories) {
      const files = inventory.filter(
        (file) =>
          isDocumentationCandidate(file) &&
          !context.projects.some(
            (project) =>
              file.startsWith(`${project.root}${path.sep}`) &&
              isNonProductionArtifact(project.root, file)
          )
      );
      for (const file of files) {
        if (seen.has(file)) continue;
        seen.add(file);
        const project = projectForFile(context.projects, file);
        const contents = await fsExtra.readFile(file, 'utf8');
        const title = contents.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? path.basename(file);
        const proof = await context.state.addProof({
          provider: this.id,
          artifact: context.state.artifactPath(file, project),
          absolutePath: file,
          line: 1,
          trust: 'authoritative',
          derivation: 'authored',
          detail: `Documentation: ${title}`,
        });
        const document = context.state.addEntity({
          kind: 'document',
          key: `document:${context.state.artifactPath(file, project)}`,
          label: title,
          ...(project ? { projectId: project.id } : {}),
          attributes: { artifact: context.state.artifactPath(file, project) },
          proofIds: [proof],
        });
        const subject = project
          ? stableId('project', `project:${project.id}`)
          : stableId('workspace', `workspace:${context.state.workspaceName}`);
        context.state.addRelation({
          from: document,
          to: subject,
          kind: 'documents',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
      }
    }
  },
};

const kubernetesProvider: Provider = {
  id: 'kubernetes',
  version: '1.0.0',
  scanTier: 'complete-inventory',
  async applicable(context) {
    return (await kubernetesCandidateFiles(context)).length > 0;
  },
  async run(context) {
    for (const file of await kubernetesCandidateFiles(context)) {
      const project = projectForFile(context.projects, file);
      const subject = project
        ? stableId('project', `project:${project.id}`)
        : stableId('workspace', `workspace:${context.state.workspaceName}`);
      const documents = await readStructuredDocuments(file);
      for (let index = 0; index < documents.length; index += 1) {
        const document = documents[index];
        const kind = stringValue(document.kind);
        const metadata = asRecord(document.metadata);
        const name = stringValue(metadata?.name);
        if (!kind || !name) continue;
        const namespace = stringValue(metadata?.namespace) ?? 'default';
        const entityKind: WorkspaceKnowledgeEntityKind = /Deployment|StatefulSet|DaemonSet/i.test(
          kind
        )
          ? 'deployment'
          : /Service|Ingress/i.test(kind)
            ? 'service'
            : /ConfigMap|Secret/i.test(kind)
              ? 'environment'
              : 'deployment';
        const proof = await context.state.addProof({
          provider: this.id,
          artifact: context.state.artifactPath(file, project),
          absolutePath: file,
          pointer: `/documents/${index}`,
          trust: 'authoritative',
          derivation: 'authored',
          detail: `${kind} ${namespace}/${name}`,
        });
        const entity = context.state.addEntity({
          kind: entityKind,
          key: `kubernetes:${kind}:${namespace}:${name}`,
          label: `${kind}/${name}`,
          ...(project ? { projectId: project.id } : {}),
          attributes: {
            resourceKind: kind,
            namespace,
            secret: kind === 'Secret',
            keys:
              kind === 'Secret' || kind === 'ConfigMap'
                ? Object.keys(asRecord(document.data) ?? {}).sort()
                : undefined,
          },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: subject,
          to: entity,
          kind: entityKind === 'deployment' ? 'deploys' : 'contains',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
        const environment = context.state.addEntity({
          kind: 'environment',
          key: `kubernetes-namespace:${namespace}`,
          label: `Kubernetes namespace ${namespace}`,
          attributes: { namespace },
          proofIds: [proof],
        });
        context.state.addRelation({
          from: entity,
          to: environment,
          kind: 'runs-on',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
      }
    }
  },
};

const ciProvider: Provider = {
  id: 'ci-workflow',
  version: '1.0.0',
  scanTier: 'complete-inventory',
  applicable(context) {
    return ciCandidateFiles(context).length > 0;
  },
  async run(context) {
    const files = ciCandidateFiles(context);
    for (const file of files) {
      const project = projectForFile(context.projects, file);
      const artifact = context.state.artifactPath(file, project);
      const isJenkins = path.basename(file) === 'Jenkinsfile';
      const relative = toPosix(path.relative(project?.root ?? context.workspacePath, file));
      const isExternalCiScript = /^prow\/[^/]+\.(?:sh|py)$/i.test(relative);
      let label = path.basename(file);
      let jobs: string[] = [];
      let triggers: string[] = [];
      if (isJenkins || isExternalCiScript) {
        const contents = await fsExtra.readFile(file, 'utf8');
        if (isJenkins) {
          jobs = [...contents.matchAll(/\bstage\s*\(\s*["']([^"']+)["']/g)].map(
            (match) => match[1]
          );
        } else {
          label = `${path.basename(file)} · Prow`;
          jobs = [path.basename(file).replace(/\.(?:sh|py)$/i, '')];
          triggers = ['external-provider'];
        }
      } else {
        let document: JsonRecord | undefined;
        try {
          document = (await readStructuredDocuments(file))[0];
        } catch {
          continue;
        }
        if (!document) continue;
        label = stringValue(document.name) ?? label;
        if (/^\.gitlab-ci\./i.test(relative)) {
          const reserved = new Set([
            'stages',
            'variables',
            'workflow',
            'include',
            'default',
            'image',
            'services',
            'cache',
            'before_script',
            'after_script',
          ]);
          jobs = Object.keys(document)
            .filter((key) => !key.startsWith('.') && !reserved.has(key))
            .sort();
        } else {
          jobs = [
            ...new Set([
              ...Object.keys(asRecord(document.jobs) ?? {}),
              ...Object.keys(asRecord(asRecord(document.workflows)?.jobs) ?? {}),
              ...stringArray(document.stages),
            ]),
          ].sort();
        }
        triggers = stringArray(document.on);
      }
      if (jobs.length === 0) jobs = ['pipeline'];
      const proof = await context.state.addProof({
        provider: this.id,
        artifact,
        absolutePath: file,
        ...(!isJenkins && !isExternalCiScript ? { pointer: '/jobs' } : {}),
        trust: 'authoritative',
        derivation: 'authored',
        detail: 'CI/CD workflow',
      });
      const pipeline = context.state.addEntity({
        kind: 'pipeline',
        key: `pipeline:${artifact}`,
        label,
        ...(project ? { projectId: project.id } : {}),
        attributes: { jobs, triggers, artifact },
        proofIds: [proof],
      });
      context.state.addRelation({
        from: project
          ? stableId('project', `project:${project.id}`)
          : stableId('workspace', `workspace:${context.state.workspaceName}`),
        to: pipeline,
        kind: 'contains',
        trust: 'authoritative',
        derivation: 'authored',
        proofIds: [proof],
      });
    }
  },
};

const ownershipProvider: Provider = {
  id: 'codeowners',
  version: '1.2.0',
  scanTier: 'complete-inventory',
  async applicable(context) {
    return (await ownershipCandidateFiles(context)).length > 0;
  },
  async run(context) {
    for (const file of await ownershipCandidateFiles(context)) {
      const owningProject = projectForFile(context.projects, file);
      if (path.basename(file) === 'OWNERS') {
        const documents = await readStructuredDocuments(file);
        for (const document of documents) {
          for (const role of ['approvers', 'reviewers'] as const) {
            const owners = Array.isArray(document[role]) ? document[role] : [];
            for (let index = 0; index < owners.length; index += 1) {
              const rawOwner = stringValue(owners[index]);
              if (!rawOwner) continue;
              const owner = rawOwner.startsWith('@') ? rawOwner : `@${rawOwner}`;
              const proof = await context.state.addProof({
                provider: this.id,
                artifact: context.state.artifactPath(file, owningProject),
                absolutePath: file,
                pointer: `/${role}/${index}`,
                trust: 'authoritative',
                derivation: 'authored',
                detail: `${role}: ${owner}`,
              });
              const ownerEntity = context.state.addEntity({
                kind: 'owner',
                key: `owner:${owner.toLowerCase()}`,
                label: owner,
                aliases: [rawOwner, owner],
                proofIds: [proof],
              });
              context.state.addRelation({
                from: ownerEntity,
                to: owningProject
                  ? stableId('project', `project:${owningProject.id}`)
                  : stableId('workspace', `workspace:${context.state.workspaceName}`),
                kind: 'owns',
                trust: 'authoritative',
                derivation: 'authored',
                proofIds: [proof],
              });
            }
          }
        }
        continue;
      }
      const contents = await fsExtra.readFile(file, 'utf8');
      const lines = contents.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index].trim();
        if (!line || line.startsWith('#')) continue;
        const [pattern, ...owners] = line.split(/\s+/);
        for (const owner of owners.filter((value) => value.startsWith('@'))) {
          const proof = await context.state.addProof({
            provider: this.id,
            artifact: context.state.artifactPath(file, owningProject),
            absolutePath: file,
            line: index + 1,
            trust: 'authoritative',
            derivation: 'authored',
            detail: `${pattern} ${owner}`,
          });
          const ownerEntity = context.state.addEntity({
            kind: 'owner',
            key: `owner:${owner.toLowerCase()}`,
            label: owner,
            aliases: [owner],
            proofIds: [proof],
          });
          const matchedProjects = context.projects.filter((project) => {
            const normalizedPattern = pattern.replace(/^\//, '').replace(/\*.*$/, '');
            const codeownersDirectory = path.dirname(file);
            const codeownersRoot = ['.github', 'docs'].includes(path.basename(codeownersDirectory))
              ? path.dirname(codeownersDirectory)
              : codeownersDirectory;
            const relativeProjectPath = toPosix(path.relative(codeownersRoot, project.root));
            return (
              normalizedPattern &&
              (relativeProjectPath === '.' ||
                relativeProjectPath.startsWith(normalizedPattern.replace(/\/$/, '')) ||
                project.path.startsWith(normalizedPattern.replace(/\/$/, '')))
            );
          });
          const targets =
            matchedProjects.length > 0
              ? matchedProjects.map((project) => stableId('project', `project:${project.id}`))
              : owningProject
                ? [stableId('project', `project:${owningProject.id}`)]
                : [stableId('workspace', `workspace:${context.state.workspaceName}`)];
          for (const target of targets) {
            context.state.addRelation({
              from: ownerEntity,
              to: target,
              kind: 'owns',
              trust: 'authoritative',
              derivation: 'authored',
              proofIds: [proof],
            });
          }
        }
      }
    }
  },
};

const decisionProvider: Provider = {
  id: 'architecture-decisions',
  version: '1.0.0',
  scanTier: 'complete-inventory',
  applicable(context) {
    return [
      { root: context.workspacePath, files: context.workspaceFiles },
      ...context.projects.map((project) => ({
        root: project.root,
        files: context.filesByProject.get(project.id) ?? [],
      })),
    ].some((inventory) =>
      inventory.files.some((file) => isDecisionCandidate(inventory.root, file))
    );
  },
  async run(context) {
    const seen = new Set<string>();
    const inventories = [
      { root: context.workspacePath, files: context.workspaceFiles },
      ...context.projects.map((project) => ({
        root: project.root,
        files: context.filesByProject.get(project.id) ?? [],
      })),
    ];
    for (const inventory of inventories) {
      const files = inventory.files.filter((file) => isDecisionCandidate(inventory.root, file));
      for (const file of files) {
        if (seen.has(file)) continue;
        seen.add(file);
        const project = projectForFile(context.projects, file);
        const contents = await fsExtra.readFile(file, 'utf8');
        const title = contents.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? path.basename(file, '.md');
        const status = contents.match(/^status\s*:\s*(.+)$/im)?.[1]?.trim();
        const proof = await context.state.addProof({
          provider: this.id,
          artifact: context.state.artifactPath(file, project),
          absolutePath: file,
          line: 1,
          trust: 'authoritative',
          derivation: 'authored',
          detail: `Architecture decision: ${title}`,
        });
        const decision = context.state.addEntity({
          kind: 'decision',
          key: `decision:${context.state.artifactPath(file, project)}`,
          label: title,
          ...(project ? { projectId: project.id } : {}),
          attributes: { status, artifact: context.state.artifactPath(file, project) },
          proofIds: [proof],
        });
        const target = project
          ? stableId('project', `project:${project.id}`)
          : stableId('workspace', `workspace:${context.state.workspaceName}`);
        context.state.addRelation({
          from: target,
          to: decision,
          kind: 'decided-by',
          trust: 'authoritative',
          derivation: 'authored',
          proofIds: [proof],
        });
      }
    }
  },
};

const PROVIDERS: Provider[] = [
  foundationProvider,
  vscodeExtensionManifestProvider,
  pythonProjectManifestProvider,
  sourceLanguageProvider,
  testSourceProvider,
  sourceStructureProvider,
  sourceSymbolBindingProvider,
  runtimeBridgeSemanticProvider,
  polyglotSemanticProvider,
  serviceContractProvider,
  openApiProvider,
  interfaceContractProvider,
  authoredApiImplementationProvider,
  dynamicApiRegistrationProvider,
  composeProvider,
  infrastructureProvider,
  kubernetesProvider,
  ciProvider,
  ownershipProvider,
  documentationProvider,
  decisionProvider,
];

/** A live source fingerprint alone cannot qualify an older extractor's output. */
export function workspaceKnowledgeGraphProvidersMatchRuntime(
  graph: WorkspaceKnowledgeGraph
): boolean {
  const versions = new Map<string, string>();
  for (const provider of graph.providers) {
    if (
      !provider ||
      typeof provider.id !== 'string' ||
      typeof provider.version !== 'string' ||
      versions.has(provider.id)
    )
      return false;
    versions.set(provider.id, provider.version);
  }
  return PROVIDERS.every((provider) => versions.get(provider.id) === provider.version);
}

function providerInputCoverage(
  provider: Provider,
  context: ProviderContext,
  status: WorkspaceKnowledgeProviderRun['status']
): WorkspaceKnowledgeProviderInputCoverage[] | undefined {
  const tier = provider.scanTier;
  if (!tier) return undefined;
  const projects = context.projects;
  if (projects.length === 0) {
    return [
      {
        scope: 'workspace',
        scopeId: 'workspace',
        tier,
        status: status === 'skipped' ? 'not-applicable' : 'complete',
        eligibleFiles: context.workspaceFiles.length,
        suppliedFiles: tier === 'derived' ? 0 : context.workspaceFiles.length,
        ...(tier === 'derived' ? {} : { fileBudget: Math.max(context.workspaceFiles.length, 1) }),
        selectionStrategy: tier === 'derived' ? 'derived' : 'complete',
      },
    ];
  }
  return projects.map((project) => {
    const inventory = context.inventoryByProject.get(project.id);
    const budget = context.scanBudgetsByProject.get(project.id);
    const eligibleFiles = inventory?.eligibleFileCount ?? 0;
    if (status === 'skipped') {
      return {
        scope: 'project' as const,
        scopeId: project.id,
        tier,
        status: 'not-applicable' as const,
        eligibleFiles,
        suppliedFiles: 0,
        selectionStrategy: tier === 'derived' ? ('derived' as const) : ('complete' as const),
      };
    }
    if (provider.id === 'test-source-evidence') {
      const candidates = (context.filesByProject.get(project.id) ?? []).filter((file) =>
        isTestSourceArtifact(project.root, file)
      );
      const fileBudget = budget?.sourceExtractionFileBudget ?? 2_000;
      const suppliedFiles = Math.min(candidates.length, fileBudget);
      return {
        scope: 'project' as const,
        scopeId: project.id,
        tier,
        status:
          inventory?.truncated || suppliedFiles < candidates.length
            ? ('bounded' as const)
            : ('complete' as const),
        eligibleFiles: candidates.length,
        suppliedFiles,
        fileBudget,
        selectionStrategy: 'component-language-round-robin-v1' as const,
      };
    }
    if (tier === 'derived') {
      return {
        scope: 'project' as const,
        scopeId: project.id,
        tier,
        status: 'complete' as const,
        eligibleFiles: 0,
        suppliedFiles: 0,
        selectionStrategy: 'derived' as const,
      };
    }
    const suppliedFiles =
      tier === 'complete-inventory'
        ? (context.filesByProject.get(project.id)?.length ?? 0)
        : tier === 'adaptive-semantic'
          ? (context.semanticFilesByProject.get(project.id)?.length ?? 0)
          : (context.deepFilesByProject.get(project.id)?.length ?? 0);
    const fileBudget =
      tier === 'complete-inventory'
        ? (inventory?.fileLimit ?? Math.max(suppliedFiles, 1))
        : tier === 'adaptive-semantic'
          ? (budget?.semanticFileBudget ?? Math.max(suppliedFiles, 1))
          : (budget?.deepFileBudget ?? Math.max(suppliedFiles, 1));
    const bounded = Boolean(inventory?.truncated) || suppliedFiles < eligibleFiles;
    return {
      scope: 'project' as const,
      scopeId: project.id,
      tier,
      status: bounded ? ('bounded' as const) : ('complete' as const),
      eligibleFiles,
      suppliedFiles,
      fileBudget: Math.max(fileBudget, 1),
      selectionStrategy:
        tier === 'complete-inventory'
          ? ('complete' as const)
          : ('component-language-round-robin-v1' as const),
    };
  });
}

async function addProjectTopology(
  state: KnowledgeGraphState,
  topology: WorkspaceDependencyGraph
): Promise<void> {
  for (const edge of topology.edges) {
    const proofIds: string[] = [];
    for (const evidence of edge.evidence) {
      const artifact = safeArtifact(evidence.file);
      proofIds.push(
        await state.addProof({
          provider: 'project-topology',
          artifact,
          absolutePath: path.resolve(state.workspacePath, artifact),
          derivation: edge.source === 'inferred' ? 'inferred' : 'authored',
          trust: edge.source === 'inferred' ? 'observed' : 'authoritative',
          confidence: edge.confidence,
          detail: evidence.detail ?? `${edge.kind} relationship`,
        })
      );
    }
    if (proofIds.length === 0) {
      proofIds.push(
        await state.addProof({
          provider: 'project-topology',
          artifact: WORKSPACE_INTELLIGENCE_ARTIFACTS.model,
          derivation: 'inferred',
          trust: 'ambiguous',
          confidence: edge.confidence,
          detail: `${edge.kind} relationship without source locator`,
        })
      );
    }
    state.addRelation({
      from: stableId('project', `project:${edge.from}`),
      to: stableId('project', `project:${edge.to}`),
      kind: edge.kind === 'event-pub-sub' ? 'consumes' : 'depends-on',
      derivation: edge.source === 'inferred' ? 'inferred' : 'authored',
      trust: edge.source === 'inferred' ? 'observed' : 'authoritative',
      confidence: edge.confidence,
      proofIds,
    });
  }
}

function reconcileCrossProviderEvidence(state: KnowledgeGraphState): void {
  const endpoints = [...state.entities.values()].filter((entity) => entity.kind === 'endpoint');
  const groups = new Map<string, WorkspaceKnowledgeEntity[]>();
  for (const endpoint of endpoints) {
    const method = String(endpoint.attributes.method ?? '').toUpperCase();
    const route = String(endpoint.attributes.path ?? '');
    if (!endpoint.projectId || !method || !route) continue;
    const key = `${endpoint.projectId}\0${method}\0${route}`;
    const group = groups.get(key) ?? [];
    group.push(endpoint);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const authored = group.find((entity) =>
      entity.proofIds.some((proofId) => state.proofs.get(proofId)?.trust === 'authoritative')
    );
    if (!authored) continue;
    for (const observed of group.filter((entity) => entity.id !== authored.id)) {
      state.addRelation({
        from: observed.id,
        to: authored.id,
        kind: 'implements',
        derivation: 'extracted',
        trust: 'corroborated',
        confidence: 'high',
        proofIds: [...observed.proofIds, ...authored.proofIds],
      });
    }
  }
}

export async function buildWorkspaceKnowledgeGraph(
  options: BuildWorkspaceKnowledgeGraphOptions
): Promise<WorkspaceKnowledgeGraph> {
  const workspacePath = path.resolve(options.workspacePath);
  const now = options.now ?? new Date();
  const projects: ResolvedProject[] = options.projects
    .map((project) => {
      const root = project.absolutePath
        ? path.resolve(project.absolutePath)
        : resolveKnowledgeProjectRoot(workspacePath, project, options.contract);
      const workspaceRelative = path.relative(workspacePath, root);
      const outsideWorkspace =
        workspaceRelative.startsWith(`..${path.sep}`) ||
        workspaceRelative === '..' ||
        path.isAbsolute(workspaceRelative);
      return {
        ...project,
        root,
        artifactPrefix: outsideWorkspace ? `external/${project.id}` : toPosix(workspaceRelative),
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const state = new KnowledgeGraphState(workspacePath, now, options.workspace.name);
  const requestedInventoryLimit = positiveGraphBudgetOverride(
    options.inventoryFileLimitPerProject,
    'WORKSPAI_GRAPH_INVENTORY_LIMIT'
  );
  const requestedDeepBudget = positiveGraphBudgetOverride(
    options.maxFilesPerProject,
    'WORKSPAI_GRAPH_DEEP_BUDGET'
  );
  const requestedSemanticBudget = positiveGraphBudgetOverride(
    options.semanticFilesPerProject,
    'WORKSPAI_GRAPH_SEMANTIC_BUDGET'
  );
  const requestedSourceBudget = positiveGraphBudgetOverride(
    options.sourceFilesPerProject,
    'WORKSPAI_GRAPH_SOURCE_BUDGET'
  );
  const inventoryFileLimit = Math.max(
    100,
    Math.min(
      requestedInventoryLimit ?? DEFAULT_GRAPH_INVENTORY_EMERGENCY_LIMIT,
      MAX_GRAPH_INVENTORY_EMERGENCY_LIMIT
    )
  );
  const inventoryByProject = new Map(
    await Promise.all(
      projects.map(
        async (project) =>
          [project.id, await projectFileInventory(project.root, inventoryFileLimit)] as const
      )
    )
  );
  const filesByProject = new Map(
    projects.map(
      (project) => [project.id, inventoryByProject.get(project.id)?.files ?? []] as const
    )
  );
  const scanBudgetsByProject = new Map(
    projects.map((project) => {
      const inventory = inventoryByProject.get(project.id);
      return [
        project.id,
        adaptiveGraphScanBudget({
          eligibleFiles: inventory?.files.length ?? 0,
          ...(requestedDeepBudget !== undefined ? { deepOverride: requestedDeepBudget } : {}),
          ...(requestedSemanticBudget !== undefined
            ? { semanticOverride: requestedSemanticBudget }
            : {}),
          ...(requestedSourceBudget !== undefined ? { sourceOverride: requestedSourceBudget } : {}),
        }),
      ] as const;
    })
  );
  const deepFilesByProject = new Map(
    projects.map((project) => {
      const inventory = inventoryByProject.get(project.id)?.files ?? [];
      const budget = scanBudgetsByProject.get(project.id)?.deepFileBudget ?? inventory.length;
      return [project.id, balancedProjectFileSelection(inventory, budget, project.root)] as const;
    })
  );
  const semanticFilesByProject = new Map(
    projects.map((project) => {
      const inventory = inventoryByProject.get(project.id)?.files ?? [];
      const budget = scanBudgetsByProject.get(project.id)?.semanticFileBudget ?? inventory.length;
      return [project.id, balancedProjectFileSelection(inventory, budget, project.root)] as const;
    })
  );
  const rawWorkspaceInventory = await projectFileInventory(
    workspacePath,
    inventoryFileLimit,
    projects.map((project) => project.root)
  );
  const workspaceFiles = rawWorkspaceInventory.files.filter(
    (file) =>
      !projects.some(
        (project) => file === project.root || file.startsWith(`${project.root}${path.sep}`)
      )
  );
  const workspaceInventory: ProjectFileInventory = {
    ...rawWorkspaceInventory,
    files: workspaceFiles,
    eligibleFileCount:
      rawWorkspaceInventory.eligibleFileCountExact && !rawWorkspaceInventory.truncated
        ? workspaceFiles.length
        : rawWorkspaceInventory.eligibleFileCount,
    truncated: rawWorkspaceInventory.truncated,
  };
  const inputFingerprint = await computeWorkspaceKnowledgeGraphInputFingerprint({
    workspacePath,
    projects,
    projectFileLimit: inventoryFileLimit,
    workspaceFileLimit: inventoryFileLimit,
    inventories: {
      workspaceInventory,
      projectInventories: inventoryByProject,
      scanBudgetsByProject,
    },
  });
  for (const scope of inputFingerprint.scopes.filter((candidate) => candidate.truncated)) {
    state.diagnostics.push({
      code: `graph.input.${scope.kind}_file_limit_reached`,
      severity: 'warning',
      message: `${scope.kind === 'project' ? `Project ${scope.id}` : 'Workspace'} graph inventory reached the ${scope.fileLimit}-file emergency bound. The persisted graph remains usable, but completeness claims must be bounded.`,
      recommendation:
        'Increase inventoryFileLimitPerProject for this scope or split the repository into explicit project boundaries before claiming complete source coverage.',
    });
  }
  const currentProjectScopes = new Map(
    inputFingerprint.scopes
      .filter((scope) => scope.kind === 'project')
      .map((scope) => [scope.id, scope.hash] as const)
  );
  const previousProjectScopes = new Map(
    (options.previousGraph?.source.inputs?.scopes ?? [])
      .filter((scope) => scope.kind === 'project')
      .map((scope) => [scope.id, scope.hash] as const)
  );
  const incrementalCacheProtocolVersion = '1.4.0';
  const previousProviderVersions = new Map(
    (options.previousGraph?.providers ?? [])
      .filter((provider) => provider.id !== 'incremental-project-cache')
      .map((provider) => [provider.id, provider.version] as const)
  );
  const previousProviderRuns = new Map(
    (options.previousGraph?.providers ?? []).map((provider) => [provider.id, provider] as const)
  );
  const projectRoots = projects.map((project) => path.resolve(project.root));
  const hasOverlappingProjectRoots = projectRoots.some((root, index) =>
    projectRoots.some(
      (candidate, candidateIndex) =>
        candidateIndex !== index &&
        (candidate === root || candidate.startsWith(`${root}${path.sep}`))
    )
  );
  const providerSetIsCompatible =
    PROVIDERS.every((provider) => previousProviderVersions.get(provider.id) === provider.version) &&
    previousProviderRuns.get('incremental-project-cache')?.version ===
      incrementalCacheProtocolVersion;
  const canReusePrevious =
    !hasOverlappingProjectRoots &&
    options.previousGraph?.workspace.name === options.workspace.name &&
    providerSetIsCompatible &&
    currentProjectScopes.size > 0 &&
    currentProjectScopes.size === previousProjectScopes.size &&
    [...currentProjectScopes.keys()].every((id) => previousProjectScopes.has(id));
  const previousProjectEntities = new Map(
    (options.previousGraph?.entities ?? [])
      .filter((entity) => entity.kind === 'project' && entity.projectId)
      .map((entity) => [entity.projectId as string, entity] as const)
  );
  const currentProjectsById = new Map(projects.map((project) => [project.id, project] as const));
  const projectSemanticsMatch = (project: ResolvedProject): boolean => {
    const previousEntity = previousProjectEntities.get(project.id);
    if (!previousEntity) return false;
    const expected = projectFoundationAttributes(project);
    const previousComparable = Object.fromEntries(
      Object.keys(expected).map((key) => [key, previousEntity.attributes[key]])
    );
    return hashCanonicalJson(previousComparable) === hashCanonicalJson(expected);
  };
  const reusableProjectIds = new Set(
    canReusePrevious
      ? [...currentProjectScopes]
          .filter(
            ([id, fingerprint]) =>
              previousProjectScopes.get(id) === fingerprint &&
              currentProjectsById.has(id) &&
              projectSemanticsMatch(currentProjectsById.get(id) as ResolvedProject)
          )
          .map(([id]) => id)
      : []
  );
  const incrementalProjectProviderIds = new Set([
    'vscode-extension-manifest',
    'python-project-manifest',
    'source-language-inventory',
    'test-source-evidence',
    'source-structure',
    'source-symbol-binding',
    'runtime-bridge-semantics',
    'polyglot-semantics',
    'workspace-service-contract',
    'openapi',
    'authored-api-implementation-binding',
    'dynamic-api-registration-binding',
    'interface-contracts',
    'compose',
    'infrastructure-as-code',
    'kubernetes',
    'ci-workflow',
    'codeowners',
  ]);
  const projectsToScan = projects.filter((project) => !reusableProjectIds.has(project.id));
  let pendingReusableSharedRelations: WorkspaceKnowledgeRelation[] = [];
  if (options.previousGraph && reusableProjectIds.size > 0) {
    const reusableProjectEntities = options.previousGraph.entities.filter(
      (entity) => entity.projectId && reusableProjectIds.has(entity.projectId)
    );
    const reusableProjectEntityIds = new Set(reusableProjectEntities.map((entity) => entity.id));
    const previousEntitiesById = new Map(
      options.previousGraph.entities.map((entity) => [entity.id, entity] as const)
    );
    const previousProofsById = new Map(
      options.previousGraph.proofs.map((proof) => [proof.id, proof] as const)
    );
    const reusableScopeEntityIds = new Set(reusableProjectEntityIds);
    let expandedReusableScope = true;
    while (expandedReusableScope) {
      expandedReusableScope = false;
      for (const relation of options.previousGraph.relations) {
        const fromReusable = reusableScopeEntityIds.has(relation.from);
        const toReusable = reusableScopeEntityIds.has(relation.to);
        if (fromReusable === toReusable) continue;
        const sharedId = fromReusable ? relation.to : relation.from;
        const sharedEntity = previousEntitiesById.get(sharedId);
        if (!sharedEntity || sharedEntity.projectId !== undefined) continue;
        const proofIds = [...sharedEntity.proofIds, ...relation.proofIds];
        if (
          proofIds.some((proofId) => {
            const provider = previousProofsById.get(proofId)?.provider;
            return provider !== undefined && incrementalProjectProviderIds.has(provider);
          })
        ) {
          reusableScopeEntityIds.add(sharedId);
          expandedReusableScope = true;
        }
      }
    }
    if (projectsToScan.length === 0) {
      for (const entity of options.previousGraph.entities) {
        if (entity.projectId !== undefined) continue;
        if (
          entity.proofIds.some((proofId) => {
            const provider = previousProofsById.get(proofId)?.provider;
            return provider !== undefined && incrementalProjectProviderIds.has(provider);
          })
        ) {
          reusableScopeEntityIds.add(entity.id);
        }
      }
    }
    const reusableSharedEntityIds = new Set(
      [...reusableScopeEntityIds].filter((id) => !reusableProjectEntityIds.has(id))
    );
    const reusableEntities = [
      ...reusableProjectEntities,
      ...options.previousGraph.entities.filter((entity) => reusableSharedEntityIds.has(entity.id)),
    ];
    const reusableEntityIds = new Set(reusableEntities.map((entity) => entity.id));
    const reusableRelations = options.previousGraph.relations.filter(
      (relation) => reusableEntityIds.has(relation.from) && reusableEntityIds.has(relation.to)
    );
    pendingReusableSharedRelations = options.previousGraph.relations.filter((relation) => {
      const fromReusable = reusableEntityIds.has(relation.from);
      const toReusable = reusableEntityIds.has(relation.to);
      if (fromReusable === toReusable) return false;
      const sharedEntity = previousEntitiesById.get(fromReusable ? relation.to : relation.from);
      return sharedEntity?.projectId === undefined;
    });
    const reusableProofIds = new Set(
      [...reusableEntities, ...reusableRelations].flatMap((entry) => entry.proofIds)
    );
    for (const proof of options.previousGraph.proofs) {
      if (reusableProofIds.has(proof.id)) state.proofs.set(proof.id, proof);
    }
    for (const entity of reusableEntities) state.entities.set(entity.id, entity);
    for (const relation of reusableRelations) state.relations.set(relation.id, relation);
    state.providers.push({
      id: 'incremental-project-cache',
      version: incrementalCacheProtocolVersion,
      status: 'passed',
      permission: 'filesystem-read',
      discoveredEntities: reusableEntities.length,
      discoveredRelations: reusableRelations.length,
      proofCount: reusableProofIds.size,
      diagnostics: [
        `Reused ${reusableProjectIds.size} unchanged project scope(s); rescanning ${projectsToScan.length}.`,
      ],
    });
  } else {
    state.providers.push({
      id: 'incremental-project-cache',
      version: incrementalCacheProtocolVersion,
      status: 'skipped',
      permission: 'filesystem-read',
      discoveredEntities: 0,
      discoveredRelations: 0,
      proofCount: 0,
      diagnostics: [
        hasOverlappingProjectRoots
          ? `Overlapping project boundaries require a full scan to preserve deterministic artifact ownership; scanning ${projectsToScan.length}.`
          : `No compatible unchanged project scope was reused; scanning ${projectsToScan.length}.`,
      ],
    });
  }
  const context: ProviderContext = {
    workspacePath,
    projects,
    filesByProject,
    deepFilesByProject,
    semanticFilesByProject,
    inventoryByProject,
    scanBudgetsByProject,
    workspaceFiles,
    now,
    contract: options.contract ?? null,
    state,
  };

  const incrementalContext: ProviderContext = { ...context, projects: projectsToScan };

  for (const provider of PROVIDERS) {
    if (
      reusableProjectIds.size > 0 &&
      projectsToScan.length === 0 &&
      incrementalProjectProviderIds.has(provider.id)
    ) {
      const previousRun = previousProviderRuns.get(provider.id);
      if (previousRun) {
        for (const diagnosticText of previousRun.diagnostics) {
          const previousDiagnostic = options.previousGraph?.diagnostics.find(
            (diagnostic) => `${diagnostic.code}: ${diagnostic.message}` === diagnosticText
          );
          if (
            previousDiagnostic &&
            !state.diagnostics.some(
              (diagnostic) =>
                diagnostic.code === previousDiagnostic.code &&
                diagnostic.message === previousDiagnostic.message
            )
          ) {
            state.diagnostics.push(previousDiagnostic);
          }
        }
        state.providers.push({
          ...previousRun,
          diagnostics: [
            ...new Set([
              ...previousRun.diagnostics,
              'Provider evidence reused from unchanged project scopes.',
            ]),
          ],
        });
        continue;
      }
    }
    const before = {
      entities: state.entities.size,
      relations: state.relations.size,
      proofs: state.proofs.size,
      diagnostics: state.diagnostics.length,
    };
    let status: WorkspaceKnowledgeProviderRun['status'] = 'passed';
    let executionError: string | null = null;
    try {
      const providerContext =
        reusableProjectIds.size > 0 && incrementalProjectProviderIds.has(provider.id)
          ? incrementalContext
          : context;
      const applicable = provider.applicable ? await provider.applicable(providerContext) : true;
      if (!applicable) {
        status = 'skipped';
      } else {
        await provider.run(providerContext);
        const discoveredEntities = state.entities.size - before.entities;
        const discoveredRelations = state.relations.size - before.relations;
        const discoveredProofs = state.proofs.size - before.proofs;
        if (discoveredEntities === 0 && discoveredRelations === 0 && discoveredProofs === 0) {
          status = 'partial';
          state.diagnostics.push({
            code: `graph.provider.${provider.id}.empty_result`,
            severity: 'warning',
            message: `${provider.id} found an applicable source surface but produced no graph evidence.`,
            recommendation:
              'Inspect the matching source format or extend the provider before treating this graph dimension as complete.',
          });
        } else if (state.diagnostics.length > before.diagnostics) {
          status = 'partial';
        }
      }
    } catch (error) {
      status = 'failed';
      const message = error instanceof Error ? error.message : String(error);
      executionError = message;
      state.diagnostics.push({
        code: `graph.provider.${provider.id}.failed`,
        severity: 'warning',
        message: `${provider.id} provider failed: ${message}`,
        recommendation: 'Repair the referenced source artifact and rerun workspace graph emit.',
      });
    }
    const providerDiagnostics = state.diagnostics
      .slice(before.diagnostics)
      .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`);
    if (executionError && providerDiagnostics.length === 0) {
      providerDiagnostics.push(executionError);
    }
    const inputCoverage = providerInputCoverage(provider, context, status);
    if (status === 'passed' && inputCoverage?.some((coverage) => coverage.status === 'bounded')) {
      status = 'partial';
    }
    state.providers.push({
      id: provider.id,
      version: provider.version,
      status,
      permission: 'filesystem-read',
      discoveredEntities: state.entities.size - before.entities,
      discoveredRelations: state.relations.size - before.relations,
      proofCount: state.proofs.size - before.proofs,
      diagnostics: providerDiagnostics,
      ...(inputCoverage ? { inputCoverage } : {}),
    });
  }
  if (options.previousGraph && pendingReusableSharedRelations.length > 0) {
    const previousProofsById = new Map(
      options.previousGraph.proofs.map((proof) => [proof.id, proof] as const)
    );
    let restoredRelations = 0;
    let restoredProofs = 0;
    for (const relation of pendingReusableSharedRelations) {
      if (!state.entities.has(relation.from) || !state.entities.has(relation.to)) continue;
      if (!state.relations.has(relation.id)) {
        state.relations.set(relation.id, relation);
        restoredRelations += 1;
      }
      for (const proofId of relation.proofIds) {
        const proof = previousProofsById.get(proofId);
        if (proof && !state.proofs.has(proofId)) {
          state.proofs.set(proofId, proof);
          restoredProofs += 1;
        }
      }
    }
    const cacheRun = state.providers.find(
      (provider) => provider.id === 'incremental-project-cache'
    );
    if (cacheRun) {
      cacheRun.discoveredRelations += restoredRelations;
      cacheRun.proofCount += restoredProofs;
      cacheRun.diagnostics.push(
        `Restored ${restoredRelations} reusable project-to-workspace relation(s) with ${restoredProofs} additional proof(s).`
      );
    }
  }
  reconcileCrossProviderEvidence(state);
  await addProjectTopology(state, options.projectTopology);

  const entities = [...state.entities.values()].sort((a, b) => a.id.localeCompare(b.id));
  const relations = [...state.relations.values()].sort((a, b) => a.id.localeCompare(b.id));
  const proofs = [...state.proofs.values()].sort((a, b) => a.id.localeCompare(b.id));
  const entityProofed = entities.filter((entity) => entity.proofIds.length > 0).length;
  const relationProofed = relations.filter((relation) => relation.proofIds.length > 0).length;
  // This is deliberately an execution-success ratio, not a completeness
  // score. Skipped means not applicable; partial and explicit unknowns are
  // represented separately in provider status and quality.unknownCount.
  const successfulProviders = state.providers.filter(
    (provider) => provider.status !== 'failed'
  ).length;
  const orphanIds =
    options.projectTopology.diagnostics
      ?.filter((diagnostic) => diagnostic.code === 'graph.edges.missing')
      .flatMap((diagnostic) => diagnostic.nodeIds ?? []) ?? [];
  if (orphanIds.length > 0) {
    state.diagnostics.push({
      code: 'graph.knowledge.project_relationships_unknown',
      severity: 'warning',
      message: `${orphanIds.length} project(s) have no proven inter-project relationship. This is unknown topology, not proof of independence.`,
      entityIds: orphanIds.map((id) => stableId('project', `project:${id}`)),
      recommendation:
        'Author service contracts or add OpenAPI, Compose, Kubernetes, package or import evidence.',
    });
  }
  const bindingCoverage = calculateWorkspaceKnowledgeBindingCoverage(entities, relations);
  const completeInventoryScopes = inputFingerprint.scopes.filter(
    (scope) => !scope.truncated
  ).length;
  const boundedInventoryScopes = inputFingerprint.scopes.length - completeInventoryScopes;
  const providerCompleteness = state.providers.reduce(
    (summary, provider) => {
      if (provider.status === 'failed') summary.failed += 1;
      else if (
        provider.status === 'skipped' ||
        provider.inputCoverage?.every((coverage) => coverage.status === 'not-applicable')
      ) {
        summary.notApplicable += 1;
      } else if (
        provider.status === 'partial' ||
        provider.inputCoverage?.some((coverage) => coverage.status === 'bounded')
      ) {
        summary.bounded += 1;
      } else {
        summary.complete += 1;
      }
      return summary;
    },
    { complete: 0, bounded: 0, notApplicable: 0, failed: 0 }
  );
  const completenessStatus =
    boundedInventoryScopes > 0 ||
    providerCompleteness.bounded > 0 ||
    providerCompleteness.failed > 0
      ? ('bounded' as const)
      : ('complete' as const);

  return {
    schemaVersion: WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    source: { ...options.source, inputs: inputFingerprint },
    workspace: options.workspace,
    projectTopology: options.projectTopology,
    entities,
    relations,
    proofs,
    providers: [...state.providers].sort((a, b) => a.id.localeCompare(b.id)),
    quality: {
      entityCount: entities.length,
      relationCount: relations.length,
      proofCount: proofs.length,
      entityProofCoverageRatio: entities.length === 0 ? 1 : entityProofed / entities.length,
      relationProofCoverageRatio: relations.length === 0 ? 1 : relationProofed / relations.length,
      providerSuccessRatio:
        state.providers.length === 0 ? 1 : successfulProviders / state.providers.length,
      conflictCount: state.diagnostics.filter((diagnostic) => diagnostic.code.includes('conflict'))
        .length,
      unknownCount: countWorkspaceKnowledgeUnknowns(state.diagnostics, bindingCoverage),
      bindingCoverage,
      completeness: {
        status: completenessStatus,
        inventory: {
          scopeCount: inputFingerprint.scopes.length,
          completeScopes: completeInventoryScopes,
          boundedScopes: boundedInventoryScopes,
          eligibleFiles: inputFingerprint.scopes.reduce(
            (count, scope) => count + (scope.eligibleFileCount ?? scope.fileCount),
            0
          ),
          indexedFiles: inputFingerprint.scopes.reduce(
            (count, scope) => count + scope.fileCount,
            0
          ),
          eligibleFileCountExact: inputFingerprint.scopes.every(
            (scope) => scope.eligibleFileCountExact !== false
          ),
        },
        providers: providerCompleteness,
      },
      portable: true,
      secretValuesEmitted: false,
    },
    diagnostics: [...state.diagnostics].sort(
      (a, b) => a.code.localeCompare(b.code) || a.message.localeCompare(b.message)
    ),
  };
}

export function knowledgeEntityId(kind: WorkspaceKnowledgeEntityKind, key: string): string {
  return stableId(kind, key);
}
