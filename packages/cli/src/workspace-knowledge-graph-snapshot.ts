import { freezeOwnedGraph } from './graph-owned-immutability.js';
import { recordGraphConsumerExecution } from './graph-consumer-execution.js';
import { workspaceKnowledgeGraphGenerationIsCurrent } from './workspace-knowledge-graph-generation.js';
import { readNodeWorkspaceSnapshot } from './graph-package-runtime.js';
import { assignStableGraphProjectIdentities } from './graph-project-identity.js';
import { isAdmissibleWorkspaceKnowledgeGraph } from './workspace-knowledge-graph-admission.js';
import fsExtra from 'fs-extra';
import path from 'node:path';
import { realpathSync } from 'node:fs';

import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS,
} from './contracts/workspace-intelligence-runtime-registry.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import type { WorkspaceModel } from './workspace-model.js';
import { hashWorkspaceModel } from './workspace-model-hash.js';
import {
  assertWorkspaceKnowledgeGraphSourceBinding,
  inspectWorkspaceKnowledgeGraphInputs,
} from './workspace-knowledge-graph.js';
import type { WorkspaceGraphInputValidation } from './workspace-knowledge-graph.js';
import { firstExistingWorkspaceArtifactPath } from './utils/artifact-path-compat.js';
import { isFilesystemReadDenied } from './utils/filesystem-read-errors.js';
import { resolveWorkspaceProjectFilesystemPath } from './utils/workspace-project-paths.js';

type WorkspaceKnowledgeGraphSnapshot = {
  model: WorkspaceModel;
  graph: WorkspaceKnowledgeGraph;
  modelPath: string;
  graphPath: string;
  graphFileDigest?: string;
};

type SnapshotReadOptions = {
  includeInputDiagnostics?: boolean;
  /** Expose a source-bound predecessor for incremental rebuild or scoped source discovery. */
  includeRefreshBase?: boolean;
  /** Capture the exact predecessor for the write-side compare-and-swap. */
  includeFileDigest?: boolean;
};

export type WorkspaceKnowledgeGraphSnapshotResult =
  | ({
      status: 'hit';
      integrityAuthority: 'rust';
      liveInputsVerified: boolean;
    } & WorkspaceKnowledgeGraphSnapshot)
  | {
      status: 'miss';
      reason:
        | 'permission-denied'
        | 'missing-model'
        | 'missing-graph'
        | 'invalid-model'
        | 'invalid-graph'
        | 'missing-input-fingerprint'
        | 'invalid-input-fingerprint'
        | 'live-input-mismatch'
        | 'input-scan-failed'
        | 'stale-proof'
        | 'source-mismatch'
        | 'integrity-mismatch'
        | 'incompatible-generation';
      inputValidation?: WorkspaceGraphInputValidation;
      refreshBase?: WorkspaceKnowledgeGraphSnapshot;
    };

type CompatibleWorkspaceGraphSnapshot = Extract<
  WorkspaceKnowledgeGraphSnapshotResult,
  { status: 'hit' }
>;

type WorkspaceKnowledgeGraphSnapshotOptions = SnapshotReadOptions & {
  expectedModel?: WorkspaceModel;
  validateLiveInputs?: boolean;
  onCompatibleSnapshot?: (snapshot: CompatibleWorkspaceGraphSnapshot) => void;
};
/** Use the incremental path for input changes belonging wholly to the selected project. */
export function isAgentTaskGraphRefreshEligible(
  snapshot: WorkspaceKnowledgeGraphSnapshotResult,
  project: string
): boolean {
  if (snapshot.status !== 'miss' || snapshot.reason !== 'live-input-mismatch') return false;
  const validation = snapshot.inputValidation;
  return (
    validation !== undefined &&
    validation.omittedFindings === 0 &&
    validation.findings.length > 0 &&
    validation.findings.every(
      ({ scope, reason }) =>
        scope.kind === 'project' &&
        scope.id === project &&
        (reason === 'content-changed' || reason === 'inventory-changed')
    )
  );
}

/** Retain only directly extracted local source when an unrelated member has changed. */
export function projectSourceGraphAfterPeerDrift(
  snapshot: WorkspaceKnowledgeGraphSnapshotResult,
  project: string,
  projectPath: string,
  workspacePath: string
): WorkspaceKnowledgeGraph | undefined {
  if (snapshot.status !== 'miss' || snapshot.reason !== 'live-input-mismatch') return;
  const validation = snapshot.inputValidation;
  const bound = snapshot.refreshBase;
  if (
    !bound ||
    !validation ||
    validation.omittedFindings ||
    !validation.findings.length ||
    !validation.findings.every(
      ({ scope, reason }) =>
        scope.kind === 'project' &&
        scope.id !== project &&
        (reason === 'content-changed' || reason === 'inventory-changed')
    )
  )
    return;

  const members = bound.model.projects.filter(({ name }) => name === project);
  if (members.length !== 1) return;
  const [member] = members;
  const sourceProvider = project + ':workspai.graph.package';
  const graph = bound.graph;
  const inputs = graph.source.inputs?.scopes.find(
    ({ kind, id }) => kind === 'project' && id === project
  );
  if (!member || !inputs || inputs.truncated) return;
  try {
    const root = realpathSync(
      resolveWorkspaceProjectFilesystemPath(workspacePath, member.path, {
        absolutePath: member.absolutePath,
      })
    );
    if (path.relative(root, realpathSync(projectPath))) return;
  } catch {
    return;
  }
  const prefix = member.path.replace(/\\/gu, '/').replace(/^\.\/|\/$/gu, '');
  if (!prefix || prefix === '.' || prefix.split('/').some((part) => part === '..')) return;
  const proofs = new Map(
    graph.proofs
      .filter(
        ({ artifact, provider, freshness, contentHash }) =>
          provider === sourceProvider &&
          freshness === 'fresh' &&
          Boolean(contentHash) &&
          artifact.startsWith(`${prefix}/`) &&
          path.posix.normalize(artifact) === artifact
      )
      .map((proof) => [proof.id, proof])
  );
  const retainedProofs = new Set<string>();
  const entities = graph.entities.flatMap((entity) => {
    if (entity.projectId !== project || (entity.kind !== 'file' && entity.kind !== 'symbol'))
      return [];
    const proofIds = entity.proofIds.filter((id) => proofs.has(id));
    proofIds.forEach((id) => retainedProofs.add(id));
    return proofIds.length ? [{ ...entity, proofIds }] : [];
  });
  if (!entities.length) return;
  return freezeOwnedGraph({
    ...graph,
    entities,
    relations: [],
    proofs: graph.proofs.filter(({ id }) => retainedProofs.has(id)),
    providers: graph.providers.filter(({ id }) => id === sourceProvider),
    diagnostics: [],
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isWorkspaceModel(value: unknown): value is WorkspaceModel {
  const candidate = record(value);
  return Boolean(
    candidate &&
    candidate.schemaVersion === WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS.model &&
    record(candidate.workspace) &&
    typeof record(candidate.workspace)!.name === 'string' &&
    Array.isArray(candidate.projects) &&
    candidate.projects.length <= 100_000 &&
    candidate.projects.every((project) => {
      const entry = record(project);
      return (
        entry &&
        typeof entry.name === 'string' &&
        entry.name.length > 0 &&
        typeof entry.path === 'string' &&
        entry.path.length > 0 &&
        (entry.absolutePath === undefined || typeof entry.absolutePath === 'string')
      );
    }) &&
    (record(candidate.projectTopology) || record(candidate.graph))
  );
}

async function readJson(path: string): Promise<unknown> {
  try {
    const stat = await fsExtra.stat(path);
    if (!stat.isFile() || stat.size > 256 * 1024 * 1024) return null;
    const bytes = await fsExtra.readFile(path);
    if (bytes.length > 256 * 1024 * 1024) return null;
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (isFilesystemReadDenied(error)) throw error;
    return null;
  }
}

/**
 * Load the canonical persisted graph only when it is structurally valid and is
 * cryptographically bound to the persisted canonical model. This is a
 * read-only fast path for agent retrieval; graph emit/intelligence remain the
 * authoritative refresh operations.
 */
export async function readWorkspaceKnowledgeGraphSnapshot(
  workspacePath: string,
  options: WorkspaceKnowledgeGraphSnapshotOptions = {}
): Promise<WorkspaceKnowledgeGraphSnapshotResult> {
  try {
    return await readSnapshot(workspacePath, options);
  } catch (error) {
    if (isFilesystemReadDenied(error)) return { status: 'miss', reason: 'permission-denied' };
    throw error;
  }
}

async function readSnapshot(
  workspacePath: string,
  options: WorkspaceKnowledgeGraphSnapshotOptions
): Promise<WorkspaceKnowledgeGraphSnapshotResult> {
  const [modelPath, graphPath] = await Promise.all([
    firstExistingWorkspaceArtifactPath(workspacePath, WORKSPACE_INTELLIGENCE_ARTIFACTS.model, {
      preserveReadErrors: true,
    }),
    firstExistingWorkspaceArtifactPath(
      workspacePath,
      WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph,
      { preserveReadErrors: true }
    ),
  ]);
  if (!graphPath) return { status: 'miss', reason: 'missing-graph' };
  if (!modelPath) return { status: 'miss', reason: 'missing-model' };

  // A denied model read can finish while Rust is still streaming the graph.
  // Wait for both file handles to close before returning to a caller that
  // may immediately replace or remove the reports directory.
  const [modelRead, graphRead] = await Promise.allSettled([
    readJson(modelPath),
    readNodeWorkspaceSnapshot(graphPath, { includeFileDigest: options.includeFileDigest }),
  ]);
  if (modelRead.status === 'rejected') throw modelRead.reason;
  if (graphRead.status === 'rejected') throw graphRead.reason;
  const modelCandidate = modelRead.value;
  const graphDocument = graphRead.value;
  const graphCandidate = graphDocument?.value;
  if (!isWorkspaceModel(modelCandidate)) return { status: 'miss', reason: 'invalid-model' };
  if (!isAdmissibleWorkspaceKnowledgeGraph(graphCandidate)) {
    return { status: 'miss', reason: 'invalid-graph' };
  }
  if (!workspaceKnowledgeGraphGenerationIsCurrent(graphCandidate.generation))
    return { status: 'miss', reason: 'incompatible-generation' };
  if (
    !graphDocument ||
    graphCandidate.integrity?.algorithm !== 'sha256' ||
    !/^[a-f0-9]{64}$/u.test(graphCandidate.integrity.graphDigest) ||
    graphDocument.bodyDigest !== graphCandidate.integrity.graphDigest
  )
    return { status: 'miss', reason: 'integrity-mismatch' };
  if (graphCandidate.proofs.some((proof) => proof.freshness === 'stale')) {
    return { status: 'miss', reason: 'stale-proof' };
  }
  try {
    assertWorkspaceKnowledgeGraphSourceBinding(graphCandidate, modelCandidate);
  } catch {
    return { status: 'miss', reason: 'source-mismatch' };
  }
  if (options.expectedModel) {
    try {
      if (graphCandidate.source.hash !== hashWorkspaceModel(options.expectedModel)) {
        return { status: 'miss', reason: 'source-mismatch' };
      }
    } catch {
      return { status: 'miss', reason: 'source-mismatch' };
    }
  }
  const inputs = graphCandidate.source.inputs;
  if (!inputs) return { status: 'miss', reason: 'missing-input-fingerprint' };
  const workspaceScopes = inputs.scopes.filter((scope) => scope.kind === 'workspace');
  const projectScopes = inputs.scopes.filter((scope) => scope.kind === 'project');
  const projects = assignStableGraphProjectIdentities(
    modelCandidate.projects.map((project) => ({
      id: project.name,
      path: project.path,
      ...(project.absolutePath ? { absolutePath: project.absolutePath } : {}),
    }))
  );
  const expectedProjectIds = projects.map((project) => project.id).sort();
  const observedProjectIds = projectScopes.map((scope) => scope.id).sort();
  const projectFileLimits = new Set(projectScopes.map((scope) => scope.fileLimit));
  if (
    inputs.schemaVersion !== 'workspace-knowledge-graph-inputs.v1' ||
    inputs.strategy !== 'hybrid-git-content-v2' ||
    inputs.hashAlgorithm !== 'sha256' ||
    workspaceScopes.length !== 1 ||
    projectFileLimits.size > 1 ||
    JSON.stringify(expectedProjectIds) !== JSON.stringify(observedProjectIds)
  ) {
    return { status: 'miss', reason: 'invalid-input-fingerprint' };
  }
  const liveInputsVerified = options.validateLiveInputs !== false;
  const compatibleSnapshot: CompatibleWorkspaceGraphSnapshot = {
    status: 'hit',
    integrityAuthority: 'rust',
    liveInputsVerified: false,
    model: modelCandidate,
    graph: freezeOwnedGraph(graphCandidate),
    modelPath,
    graphPath,
  };
  options.onCompatibleSnapshot?.(compatibleSnapshot);
  if (liveInputsVerified) {
    let inputValidation: WorkspaceGraphInputValidation;
    try {
      inputValidation = await inspectWorkspaceKnowledgeGraphInputs({
        workspacePath,
        projects,
        expected: inputs,
        preserveReadErrors: true,
      });
    } catch (error) {
      if (isFilesystemReadDenied(error)) throw error;
      return { status: 'miss', reason: 'input-scan-failed' };
    }
    if (!inputValidation.matches) {
      const scanFailed = inputValidation.findings.some(
        (finding) => finding.reason === 'scan-failed'
      );
      return {
        status: 'miss',
        reason: scanFailed ? 'input-scan-failed' : 'live-input-mismatch',
        ...(options.includeRefreshBase && !scanFailed
          ? {
              refreshBase: {
                model: modelCandidate,
                graph: compatibleSnapshot.graph,
                modelPath,
                graphPath,
                ...(graphDocument.fileDigest ? { graphFileDigest: graphDocument.fileDigest } : {}),
              },
            }
          : {}),
        ...(options.includeInputDiagnostics ? { inputValidation } : {}),
      };
    }
  }
  recordGraphConsumerExecution({
    boundary: 'canonical-snapshot',
    operation: 'read-admitted-workspace-snapshot',
    digest: graphDocument.bodyDigest,
  });
  return { ...compatibleSnapshot, liveInputsVerified };
}
