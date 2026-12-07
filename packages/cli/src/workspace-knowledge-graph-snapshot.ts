import fsExtra from 'fs-extra';
import path from 'node:path';
import { realpathSync } from 'node:fs';

import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS,
} from './contracts/workspace-intelligence-runtime-registry.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import type { WorkspaceModel } from './workspace-model.js';
import {
  assertWorkspaceKnowledgeGraphSourceBinding,
  inspectWorkspaceKnowledgeGraphInputs,
  workspaceKnowledgeGraphProvidersMatchRuntime,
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
};

type SnapshotReadOptions = {
  includeInputDiagnostics?: boolean;
  /** Expose a source-bound predecessor for incremental rebuild or scoped source discovery. */
  includeRefreshBase?: boolean;
};

export type WorkspaceKnowledgeGraphSnapshotResult =
  | ({ status: 'hit' } & WorkspaceKnowledgeGraphSnapshot)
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
        | 'provider-mismatch'
        | 'source-mismatch';
      inputValidation?: WorkspaceGraphInputValidation;
      refreshBase?: WorkspaceKnowledgeGraphSnapshot;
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

  const member = bound.model.projects.find(({ name }) => name === project);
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
          provider === 'source-structure' &&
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
  return {
    ...graph,
    entities,
    relations: [],
    proofs: graph.proofs.filter(({ id }) => retainedProofs.has(id)),
    providers: graph.providers.filter(({ id }) => id === 'source-structure'),
    diagnostics: [],
  };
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
    Array.isArray(candidate.projects) &&
    (record(candidate.projectTopology) || record(candidate.graph))
  );
}

function isWorkspaceKnowledgeGraph(value: unknown): value is WorkspaceKnowledgeGraph {
  const candidate = record(value);
  return Boolean(
    candidate &&
    candidate.schemaVersion === WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMAS.knowledgeGraph &&
    record(candidate.source) &&
    record(candidate.workspace) &&
    Array.isArray(candidate.entities) &&
    Array.isArray(candidate.relations) &&
    Array.isArray(candidate.proofs) &&
    Array.isArray(candidate.providers) &&
    record(candidate.quality)
  );
}

async function readJson(path: string): Promise<unknown> {
  try {
    return await fsExtra.readJson(path);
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
  options: SnapshotReadOptions = {}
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
  options: SnapshotReadOptions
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
  if (!modelPath) return { status: 'miss', reason: 'missing-model' };
  if (!graphPath) return { status: 'miss', reason: 'missing-graph' };

  const [modelCandidate, graphCandidate] = await Promise.all([
    readJson(modelPath),
    readJson(graphPath),
  ]);
  if (!isWorkspaceModel(modelCandidate)) return { status: 'miss', reason: 'invalid-model' };
  if (!isWorkspaceKnowledgeGraph(graphCandidate)) {
    return { status: 'miss', reason: 'invalid-graph' };
  }
  if (!workspaceKnowledgeGraphProvidersMatchRuntime(graphCandidate)) {
    return { status: 'miss', reason: 'provider-mismatch' };
  }
  if (graphCandidate.proofs.some((proof) => proof.freshness === 'stale')) {
    return { status: 'miss', reason: 'stale-proof' };
  }
  try {
    assertWorkspaceKnowledgeGraphSourceBinding(graphCandidate, modelCandidate);
  } catch {
    return { status: 'miss', reason: 'source-mismatch' };
  }
  const inputs = graphCandidate.source.inputs;
  if (!inputs) return { status: 'miss', reason: 'missing-input-fingerprint' };
  const workspaceScopes = inputs.scopes.filter((scope) => scope.kind === 'workspace');
  const projectScopes = inputs.scopes.filter((scope) => scope.kind === 'project');
  const expectedProjectIds = modelCandidate.projects.map((project) => project.name).sort();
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
  let inputValidation: WorkspaceGraphInputValidation;
  try {
    inputValidation = await inspectWorkspaceKnowledgeGraphInputs({
      workspacePath,
      projects: modelCandidate.projects.map((project) => ({
        id: project.name,
        path: project.path,
        ...(project.absolutePath ? { absolutePath: project.absolutePath } : {}),
      })),
      expected: inputs,
      preserveReadErrors: true,
    });
  } catch (error) {
    if (isFilesystemReadDenied(error)) throw error;
    return { status: 'miss', reason: 'input-scan-failed' };
  }
  if (!inputValidation.matches) {
    const scanFailed = inputValidation.findings.some((finding) => finding.reason === 'scan-failed');
    return {
      status: 'miss',
      reason: scanFailed ? 'input-scan-failed' : 'live-input-mismatch',
      ...(options.includeInputDiagnostics ? { inputValidation } : {}),
      ...(options.includeRefreshBase && !scanFailed
        ? { refreshBase: { model: modelCandidate, graph: graphCandidate, modelPath, graphPath } }
        : {}),
    };
  }
  return {
    status: 'hit',
    model: modelCandidate,
    graph: graphCandidate,
    modelPath,
    graphPath,
  };
}
