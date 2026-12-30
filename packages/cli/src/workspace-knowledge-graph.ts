import path from 'path';
import { isFilesystemReadDenied } from './utils/filesystem-read-errors.js';
import { createHash } from 'crypto';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsExtra from 'fs-extra';
import { isPythonVirtualEnvironmentDirectory } from './utils/workspace-scan-policy.js';
import type { WorkspaceContract } from './utils/workspace-contract.js';
import type { ProjectGovernanceProfile } from './utils/project-governance.js';
import type { WorkspaceDependencyGraph } from './contracts/workspace-dependency-graph-contract.js';
import { WORKSPACE_INTELLIGENCE_ARTIFACTS } from './contracts/workspace-intelligence-runtime-registry.js';
import {
  type WorkspaceKnowledgeEntityKind,
  type WorkspaceKnowledgeGraph,
  type WorkspaceKnowledgeGraphInputFingerprint,
} from './contracts/workspace-knowledge-graph-contract.js';
import { hashCanonicalJson } from './workspace-model-hash.js';
import { resolveWorkspaceProjectFilesystemPath } from './utils/workspace-project-paths.js';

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
   * Compatibility input for older callers. The independent engine manages
   * reuse itself; the previous JavaScript graph is not a compute fallback.
   */
  previousGraph?: WorkspaceKnowledgeGraph | null;
};

export { assertWorkspaceKnowledgeGraphSourceBinding } from './workspace-knowledge-graph-binding.js';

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

/** Host inventory policy shared by fingerprints and the independent producer. */
export function workspaceKnowledgeGraphIncludesInput(root: string, locator: string): boolean {
  const candidate = path.resolve(root, locator);
  const relative = toPosix(path.relative(root, candidate));
  return (
    !relative
      .split('/')
      .some(
        (segment) =>
          IGNORED_DIRECTORIES.has(segment) || isPythonVirtualEnvironmentDirectory(segment)
      ) && !isManagedArchitectureProjection(root, candidate)
  );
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

/** Local manifest filenames recognized by the workspace inventory. */
export function isWorkspaceGraphManifest(locator: string): boolean {
  return MANIFEST_NAMES.has(path.posix.basename(locator));
}

const ARCHITECTURE_CONTROL_NAMES = new Set([...MANIFEST_NAMES, 'go.work', 'go.work.sum']);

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

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableId(kind: string, key: string): string {
  return `wkg:${kind}:${hash(`${kind}\0${key}`).slice(0, 20)}`;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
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

type GraphInventoryScope = { root: string; excludedRoots: string[] };

/** Assign each physical subtree to its nearest registered project, including linked roots. */
export function resolveWorkspaceGraphScopes(
  workspacePath: string,
  projects: readonly KnowledgeGraphFingerprintProject[]
): { workspace: GraphInventoryScope; projects: Map<string, GraphInventoryScope> } {
  const workspace: GraphInventoryScope = {
    root: canonicalFingerprintPath(workspacePath),
    excludedRoots: [],
  };
  const byRoot = new Map<string, GraphInventoryScope>();
  const byId = new Map<string, GraphInventoryScope>();
  for (const project of projects) {
    const root = canonicalFingerprintPath(resolveKnowledgeProjectRoot(workspace.root, project));
    if (byRoot.has(root) || byId.has(project.id)) {
      throw new Error('Graph projects must have distinct physical roots and scope identities.');
    }
    const scope: GraphInventoryScope = { root, excludedRoots: [] };
    byRoot.set(root, scope);
    byId.set(project.id, scope);
  }
  // A project may own the workspace root itself. In that case the workspace
  // inventory is empty and nested projects belong to that project's tree.
  if (byRoot.has(workspace.root)) workspace.excludedRoots.push(workspace.root);
  for (const root of byRoot.keys()) {
    let parent = path.dirname(root);
    while (parent !== root) {
      const owner = byRoot.get(parent) ?? (parent === workspace.root ? workspace : undefined);
      if (owner) {
        owner.excludedRoots.push(root);
        break;
      }
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  return { workspace, projects: byId };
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

function gitInventoryPathspecs(root: string, excludedRoots: readonly string[]): string[] {
  return [
    '.',
    // Git interprets wildcards in ordinary pathspecs. A project directory
    // containing brackets or asterisks must exclude only that directory.
    ...excludedRoots.map((child) => `:(exclude,literal)${toPosix(path.relative(root, child))}`),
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
    const pathspecs = gitInventoryPathspecs(root, excludedRoots);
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
  if (excludedRoots.includes(root)) {
    return {
      files: [],
      eligibleFileCount: 0,
      eligibleFileCountExact: true,
      truncated: false,
      fileLimit,
      strategy: 'filesystem-bfs-v1',
    };
  }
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

/** Apply ownership before budgeting even when a caller supplies its own inventory. */
async function scopedInventory(
  scope: GraphInventoryScope,
  fileLimit: number,
  provided?: ProjectFileInventory,
  files?: readonly string[]
): Promise<ProjectFileInventory> {
  if (!provided && !files) return projectFileInventory(scope.root, fileLimit, scope.excludedRoots);
  const owned = canonicalFingerprintFilePaths(scope.root, provided?.files ?? files ?? []).filter(
    (file) =>
      !scope.excludedRoots.some((root) => file === root || file.startsWith(`${root}${path.sep}`))
  );
  const complete = !provided || (provided.eligibleFileCountExact && !provided.truncated);
  return {
    files: owned,
    eligibleFileCount: complete ? owned.length : (provided?.eligibleFileCount ?? owned.length),
    eligibleFileCountExact: complete,
    truncated: !complete || owned.length > fileLimit,
    fileLimit,
    strategy: provided?.strategy ?? 'filesystem-bfs-v1',
  };
}

async function gitFingerprintScope(input: {
  kind: 'workspace' | 'project';
  id: string;
  root: string;
  files: readonly string[];
  fileLimit: number;
  excludedRoots: readonly string[];
  preserveReadErrors?: boolean;
}): Promise<WorkspaceKnowledgeGraphInputFingerprint['scopes'][number] | null> {
  if (input.excludedRoots.includes(input.root)) return null;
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
    const pathspecs = gitInventoryPathspecs(input.root, input.excludedRoots);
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
  excludedRoots: readonly string[];
}): Promise<string | null> {
  if (input.excludedRoots.includes(input.root)) return null;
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

    const pathspecs = gitInventoryPathspecs(input.root, input.excludedRoots);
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
    const excludedRoots = input.excludedRoots;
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
  excludedRoots: readonly string[];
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
  const boundaries = resolveWorkspaceGraphScopes(input.workspacePath, input.projects);
  const workspaceInventory = await scopedInventory(
    boundaries.workspace,
    input.workspaceFileLimit,
    input.inventories?.workspaceInventory,
    input.inventories?.workspaceFiles
  );
  const scopes = await Promise.all([
    fingerprintScope({
      kind: 'workspace',
      id: 'workspace',
      ...boundaries.workspace,
      files: workspaceInventory.files,
      fileLimit: input.workspaceFileLimit,
      eligibleFileCount: workspaceInventory.eligibleFileCount,
      eligibleFileCountExact: workspaceInventory.eligibleFileCountExact,
      inventoryStrategy: workspaceInventory.strategy,
    }),
    ...[...boundaries.projects].map(async ([id, boundary]) => {
      const inventory = await scopedInventory(
        boundary,
        input.projectFileLimit,
        input.inventories?.projectInventories?.get(id),
        input.inventories?.projectFiles?.get(id)
      );
      const budget = input.inventories?.scanBudgetsByProject?.get(id);
      return fingerprintScope({
        kind: 'project',
        id,
        ...boundary,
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
  const boundaries = resolveWorkspaceGraphScopes(input.workspacePath, input.projects);
  const expectedIds = input.expected.scopes
    .filter((scope) => scope.kind === 'project')
    .map((scope) => scope.id)
    .sort();
  if (JSON.stringify(expectedIds) !== JSON.stringify([...boundaries.projects.keys()].sort())) {
    add({ scope: { kind: 'workspace', id: 'workspace' }, reason: 'membership-mismatch' });
  }

  for (const expectedScope of input.expected.scopes) {
    const scope = { kind: expectedScope.kind, id: expectedScope.id };
    try {
      const boundary =
        expectedScope.kind === 'project'
          ? boundaries.projects.get(expectedScope.id)
          : boundaries.workspace;
      if (!boundary) {
        add({ scope, reason: 'membership-mismatch' });
        continue;
      }
      const { root, excludedRoots } = boundary;

      if (expectedScope.strategy === 'git-worktree-v2') {
        const actualHash = await persistedGitFingerprintHash({
          kind: expectedScope.kind,
          id: expectedScope.id,
          root,
          fileLimit: expectedScope.fileLimit,
          preserveReadErrors: input.preserveReadErrors,
          excludedRoots,
        });
        if (actualHash !== null) {
          if (actualHash !== expectedScope.hash)
            add({ scope, reason: 'content-changed', expectedHash: expectedScope.hash, actualHash });
          continue;
        }
      }

      const inventory = await projectFileInventory(
        root,
        expectedScope.fileLimit,
        excludedRoots,
        input.preserveReadErrors
      );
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
        ...boundary,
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

export function knowledgeEntityId(kind: WorkspaceKnowledgeEntityKind, key: string): string {
  return stableId(kind, key);
}

// Every CLI producer goes through one control-plane boundary. The independent
// graph package remains the sole producer behind that boundary; this legacy
// module only preserves the established CLI API shape.
export { resolveWorkspaceKnowledgeGraphForConsumer as buildWorkspaceKnowledgeGraph } from './graph-package-consumer-adapter.js';
