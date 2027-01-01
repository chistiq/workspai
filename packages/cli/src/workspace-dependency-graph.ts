import {
  createNodeRustWasmGraphNativePort,
  openEcmascriptImportSession,
  scanEcmascriptImportsNative,
  type GraphNativePort,
} from './graph-package-runtime.js';
import path from 'path';
import fsExtra from 'fs-extra';

import {
  type WorkspaceDependencyGraph,
  type WorkspaceDependencyGraphDiagnostic,
  type WorkspaceGraphConfidence,
  type WorkspaceGraphEdge,
  type WorkspaceGraphEdgeKind,
  type WorkspaceGraphEdgeSource,
  type WorkspaceGraphEvidence,
  type WorkspaceGraphNode,
} from './contracts/workspace-dependency-graph-contract.js';
import { executeWorkspaceAlgorithm } from './graph-package-workspace-algorithms.js';
import { resolveWorkspaceProjectFilesystemPath } from './utils/workspace-project-paths.js';
import { computeInputsHash } from './contracts/freshness-metadata-contract.js';
import { WORKSPACE_CONTRACT_PATH, type WorkspaceContract } from './utils/workspace-contract.js';
import { isPythonVirtualEnvironmentDirectory } from './utils/workspace-scan-policy.js';

/**
 * Deterministic, multi-source dependency-graph inference engine.
 *
 * This is the reasoning-engine foundation (roadmap 1.7): it derives the typed
 * inter-project edges that `impact`/`verify`/`run`/risk consume, instead of the
 * edges being hand-authored only and the traversal being locked inside
 * `workspace run`. Every edge is auditable (carries `evidence`) and provenance-
 * ranked: `manual` overrides `contract` overrides `inferred` for the same
 * `(from, to, kind)` triple. Ordering and hashing are stable so the graph can be
 * embedded in the versioned workspace model without breaking deterministic hashing (1.8).
 */

/** Optional manual-override file: authoritative edges that win over inference. */
export const WORKSPACE_GRAPH_OVERRIDES_PATH = '.workspai/workspace-graph.overrides.json';

const SCANNABLE_IMPORT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

const IMPORT_SCAN_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.workspai',
  '.rapidkit',
  '.venv',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'htmlcov',
  '.next',
  '.turbo',
  '.cache',
]);

const DEFAULT_MAX_IMPORT_FILES_PER_PROJECT = 600;
const MAX_IMPORT_FILE_BYTES = 256 * 1024;

export type InferWorkspaceDependencyGraphOptions = {
  workspacePath: string;
  model: WorkspaceDependencyGraphModel;
  contract?: WorkspaceContract | null;
  now?: Date;
  /** Bound the per-project source scan so inference stays predictable on monorepos. */
  maxImportFilesPerProject?: number;
};

/**
 * Smallest model projection required by graph inference. Keeping this boundary
 * explicit lets contract inspection and future standalone graph consumers use
 * the canonical inference engine without manufacturing a complete Workspace
 * Model or coupling the engine to model-only policy/evidence fields.
 */
export type WorkspaceDependencyGraphModelProject = {
  name: string;
  path: string;
  absolutePath?: string;
  runtime?: string;
  framework?: string;
  kind?: string;
};

export type WorkspaceDependencyGraphModel = {
  projects: WorkspaceDependencyGraphModelProject[];
};

type CandidateEdge = {
  from: string;
  to: string;
  kind: WorkspaceGraphEdgeKind;
  source: WorkspaceGraphEdgeSource;
  confidence: WorkspaceGraphConfidence;
  evidence: WorkspaceGraphEvidence[];
};

type ProjectIndex = {
  /** Project id (model name) → absolute project directory. */
  idToDir: Map<string, string>;
};

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function relativeFromWorkspace(workspacePath: string, target: string): string {
  return toPosix(path.relative(workspacePath, target) || '.');
}

function buildProjectIndex(
  workspacePath: string,
  model: WorkspaceDependencyGraphModel
): ProjectIndex {
  const idToDir = new Map<string, string>();
  for (const project of model.projects) {
    if (idToDir.has(project.name)) {
      continue;
    }
    const dir = resolveWorkspaceProjectFilesystemPath(workspacePath, project.path, {
      ...(project.absolutePath ? { absolutePath: project.absolutePath } : {}),
    });
    idToDir.set(project.name, dir);
  }
  return { idToDir };
}

function directoryContains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fsExtra.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

// Rust owns static topology inference. TypeScript supplies only the filesystem
// observations required by the engine and keeps filesystem policy at the host
// boundary. Each manifest is read once per graph build.
async function inferStaticTopology(
  workspacePath: string,
  model: WorkspaceDependencyGraphModel,
  index: ProjectIndex,
  contract: WorkspaceContract | null | undefined
): Promise<{ nodes: WorkspaceGraphNode[]; candidates: CandidateEdge[] }> {
  const projects: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();

  for (const project of model.projects) {
    if (seenIds.has(project.name)) continue;
    seenIds.add(project.name);
    const directory = index.idToDir.get(project.name);
    if (!directory) continue;

    projects.push({
      id: project.name,
      path: project.path,
      directory: toPosix(directory),
      ...(project.runtime ? { runtime: project.runtime } : {}),
      ...(project.framework ? { framework: project.framework } : {}),
      ...(project.kind ? { kind: project.kind } : {}),
      packageJson: await readText(path.join(directory, 'package.json')),
      pyproject: await readText(path.join(directory, 'pyproject.toml')),
      goMod: await readText(path.join(directory, 'go.mod')),
    });
  }

  const manualOverridesJson = await readText(
    path.join(workspacePath, WORKSPACE_GRAPH_OVERRIDES_PATH)
  );
  return executeWorkspaceAlgorithm({
    operation: 'workspace-dependency-static-candidates',
    workspaceRoot: toPosix(workspacePath),
    contractFile: WORKSPACE_CONTRACT_PATH,
    overrideFile: WORKSPACE_GRAPH_OVERRIDES_PATH,
    projects,
    contract: contract ?? null,
    manualOverridesJson,
  }) as { nodes: WorkspaceGraphNode[]; candidates: CandidateEdge[] };
}

// --- Source 2: cross-boundary source imports -----------------------------------

async function collectSourceFiles(
  dir: string,
  max: number,
  excludedProjectDirectories: ReadonlySet<string> = new Set(),
  onOmission: (reason: string) => void = () => undefined
): Promise<string[]> {
  const files: string[] = [];
  const queue: string[] = [dir];
  while (queue.length > 0 && files.length < max) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    let entries: Array<{ isDirectory: () => boolean; isFile: () => boolean; name: string }> = [];
    try {
      entries = await fsExtra.readdir(current, { withFileTypes: true });
    } catch {
      onOmission('unreadable-directory');
      continue;
    }
    const dirs: string[] = [];
    const localFiles: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const childDirectory = path.resolve(current, entry.name);
        if (
          excludedProjectDirectories.has(childDirectory) ||
          IMPORT_SCAN_SKIP_DIRS.has(entry.name) ||
          isPythonVirtualEnvironmentDirectory(entry.name) ||
          entry.name.startsWith('.')
        ) {
          continue;
        }
        dirs.push(path.join(current, entry.name));
      } else if (entry.isFile() && SCANNABLE_IMPORT_EXTENSIONS.has(path.extname(entry.name))) {
        localFiles.push(path.join(current, entry.name));
      }
    }
    // Stable ordering: process files then nested dirs alphabetically.
    localFiles.sort((a, b) => a.localeCompare(b));
    dirs.sort((a, b) => a.localeCompare(b));
    for (const file of localFiles) {
      if (files.length >= max) {
        onOmission('file-budget');
        break;
      }
      files.push(file);
    }
    queue.push(...dirs);
  }
  if (queue.length > 0) onOmission('file-budget');
  return files;
}

let topologyNativePort: Promise<GraphNativePort> | undefined;
function getTopologyNativePort(): Promise<GraphNativePort> {
  if (!topologyNativePort) {
    const pending = createNodeRustWasmGraphNativePort().catch((error) => {
      if (topologyNativePort === pending) topologyNativePort = undefined;
      throw error;
    });
    topologyNativePort = pending;
  }
  return topologyNativePort;
}

async function inferCodeImportEdges(
  workspacePath: string,
  index: ProjectIndex,
  maxFilesPerProject: number,
  onlyFrom?: ReadonlySet<string>,
  diagnostics: WorkspaceDependencyGraphDiagnostic[] = []
): Promise<CandidateEdge[]> {
  const resolvedImports: Array<{
    from: string;
    targetPath: string;
    evidenceFile: string;
    specifier: string;
  }> = [];

  const native = await getTopologyNativePort();
  const handle = openEcmascriptImportSession(native, []);
  try {
    for (const [fromId, dir] of index.idToDir.entries()) {
      // Graph-aware incremental (1.16): only re-scan the source of changed projects;
      // the caller retains the unchanged projects' cached code-import edges.
      if (onlyFrom && !onlyFrom.has(fromId)) {
        continue;
      }
      const nestedProjectDirectories = new Set(
        [...index.idToDir.entries()]
          .filter(([candidateId, candidateDirectory]) => {
            return candidateId !== fromId && directoryContains(dir, candidateDirectory);
          })
          .map(([, candidateDirectory]) => path.resolve(candidateDirectory))
      );
      const omitted = new Set<string>();
      const reportOmission = (reason: string) => {
        if (omitted.has(reason)) return;
        omitted.add(reason);
        diagnostics.push({
          code: `graph.import_scan.${reason}`,
          severity: 'warning',
          message: `Project ${fromId} import coverage is bounded (${reason}).`,
          nodeIds: [fromId],
        });
      };
      const files = await collectSourceFiles(
        dir,
        maxFilesPerProject,
        nestedProjectDirectories,
        reportOmission
      );
      for (const file of files) {
        const stat = await fsExtra.stat(file).catch(() => null);
        if (!stat || stat.size > MAX_IMPORT_FILE_BYTES) {
          reportOmission(stat ? 'file-size-limit' : 'unreadable-file');
          continue;
        }
        const content = await readText(file);
        if (content === null) {
          reportOmission('unreadable-file');
          continue;
        }
        let specifiers: readonly string[];
        try {
          specifiers = scanEcmascriptImportsNative(native, handle, content).specifiers;
        } catch {
          reportOmission('native-scan-rejected');
          continue;
        }
        for (const spec of specifiers.filter((item) => item.startsWith('.'))) {
          const resolved = path.resolve(path.dirname(file), spec);
          const candidates = [
            resolved,
            ...[
              '.ts',
              '.tsx',
              '.js',
              '.jsx',
              '.mts',
              '.mjs',
              '.cts',
              '.cjs',
              '.vue',
              '.svelte',
            ].map((ext) => resolved + ext),
            ...['index.ts', 'index.tsx', 'index.js', 'index.jsx'].map((file) =>
              path.join(resolved, file)
            ),
          ];
          let target: string | undefined;
          for (const candidate of candidates) {
            if ((await fsExtra.stat(candidate).catch(() => null))?.isFile()) {
              target = candidate;
              break;
            }
          }
          if (!target) continue;
          resolvedImports.push({
            from: fromId,
            targetPath: toPosix(path.resolve(target)),
            evidenceFile: relativeFromWorkspace(workspacePath, file),
            specifier: spec,
          });
        }
      }
    }
  } finally {
    native.releaseSourcePipelineSession!(handle);
  }

  const result = executeWorkspaceAlgorithm({
    operation: 'workspace-dependency-import-candidates',
    projects: [...index.idToDir.entries()].map(([id, directory]) => ({
      id,
      directory: toPosix(directory),
    })),
    imports: resolvedImports,
  }) as { candidates: CandidateEdge[] };
  return result.candidates;
}

// --- Finalize in the native workspace engine -------------------------------

/** Detect any directed cycle (integrity signal for the 1.13 gate). */
export function graphHasCycle(nodes: WorkspaceGraphNode[], edges: WorkspaceGraphEdge[]): boolean {
  const result = executeWorkspaceAlgorithm({
    operation: 'workspace-dependency-cycle',
    nodes,
    edges,
  }) as { hasCycle: boolean };
  return result.hasCycle;
}

/** Stable hash of the graph's structural content (excludes `generatedAt`). */
export function hashDependencyGraph(graph: WorkspaceDependencyGraph): string {
  return computeInputsHash({ nodes: graph.nodes, edges: graph.edges, stats: graph.stats });
}

function finalizeDependencyGraph(
  nodes: WorkspaceGraphNode[],
  candidates: CandidateEdge[],
  now: Date | undefined,
  scanDiagnostics: WorkspaceDependencyGraphDiagnostic[]
): WorkspaceDependencyGraph {
  return executeWorkspaceAlgorithm({
    operation: 'workspace-dependency-finalize',
    generatedAt: (now ?? new Date()).toISOString(),
    nodes,
    candidates,
    scanDiagnostics,
  }) as WorkspaceDependencyGraph;
}

export async function inferWorkspaceDependencyGraph(
  options: InferWorkspaceDependencyGraphOptions
): Promise<WorkspaceDependencyGraph> {
  const workspacePath = path.resolve(options.workspacePath);
  const maxFiles = options.maxImportFilesPerProject ?? DEFAULT_MAX_IMPORT_FILES_PER_PROJECT;
  const index = buildProjectIndex(workspacePath, options.model);
  const staticGraph = await inferStaticTopology(
    workspacePath,
    options.model,
    index,
    options.contract
  );
  const nodes = staticGraph.nodes;

  const scanDiagnostics: WorkspaceDependencyGraphDiagnostic[] = [];
  const candidates: CandidateEdge[] = [...staticGraph.candidates];
  candidates.push(
    ...(await inferCodeImportEdges(workspacePath, index, maxFiles, undefined, scanDiagnostics))
  );

  return finalizeDependencyGraph(nodes, candidates, options.now, scanDiagnostics);
}

export type IncrementalDependencyGraphOptions = InferWorkspaceDependencyGraphOptions & {
  /** The previously inferred graph whose unchanged edges are reused. */
  previousGraph: WorkspaceDependencyGraph;
  /** Project ids whose source content changed (their outgoing code-import edges are re-scanned). */
  changedProjectIds: ReadonlySet<string>;
  /**
   * When the node set changed (project added/removed) the code-import scan cannot
   * be safely scoped, so the caller sets this to force a full re-scan.
   */
  structuralChange: boolean;
};

/**
 * Graph-aware incremental inference (roadmap 1.16). Re-derives only the edges
 * incident to changed projects:
 * - cheap sources (package-dep, contract, manual) are always recomputed fully;
 * - the expensive code-import scan is restricted to `changedProjectIds`, and the
 *   previous graph's code-import edges from unchanged projects are retained.
 *
 * When `structuralChange` is true (a project was added or removed) the node set
 * differs, so the code-import scan runs fully to stay correct.
 */
export async function inferWorkspaceDependencyGraphIncremental(
  options: IncrementalDependencyGraphOptions
): Promise<WorkspaceDependencyGraph> {
  const workspacePath = path.resolve(options.workspacePath);
  const maxFiles = options.maxImportFilesPerProject ?? DEFAULT_MAX_IMPORT_FILES_PER_PROJECT;
  const index = buildProjectIndex(workspacePath, options.model);
  const staticGraph = await inferStaticTopology(
    workspacePath,
    options.model,
    index,
    options.contract
  );
  const nodes = staticGraph.nodes;
  const nodeIds = new Set(nodes.map((node) => node.id));

  const scanDiagnostics: WorkspaceDependencyGraphDiagnostic[] = [];
  const candidates: CandidateEdge[] = [...staticGraph.candidates];

  if (options.structuralChange) {
    candidates.push(
      ...(await inferCodeImportEdges(workspacePath, index, maxFiles, undefined, scanDiagnostics))
    );
  } else {
    // Re-scan only changed projects' outgoing imports; retain unchanged ones.
    candidates.push(
      ...(await inferCodeImportEdges(
        workspacePath,
        index,
        maxFiles,
        options.changedProjectIds,
        scanDiagnostics
      ))
    );
    for (const edge of options.previousGraph.edges) {
      if (
        edge.kind === 'code-import' &&
        edge.source === 'inferred' &&
        !options.changedProjectIds.has(edge.from) &&
        nodeIds.has(edge.from) &&
        nodeIds.has(edge.to)
      ) {
        candidates.push({
          from: edge.from,
          to: edge.to,
          kind: 'code-import',
          source: 'inferred',
          confidence: edge.confidence,
          evidence: edge.evidence,
        });
      }
    }
  }

  return finalizeDependencyGraph(nodes, candidates, options.now, scanDiagnostics);
}
