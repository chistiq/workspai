import { freezeOwnedGraph } from './graph-owned-immutability.js';
import { recordGraphConsumerExecution } from './graph-consumer-execution.js';
import { workspaceKnowledgeGraphGenerationIsCurrent } from './workspace-knowledge-graph-generation.js';
import { readNodeWorkspaceSnapshot } from './graph-package-runtime.js';
import { assignStableGraphProjectIdentities } from './graph-project-identity.js';
import { isAdmissibleWorkspaceKnowledgeGraph } from './workspace-knowledge-graph-admission.js';
import fsExtra from 'fs-extra';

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

export type WorkspaceKnowledgeGraphSnapshotResult =
  | {
      status: 'hit';
      integrityAuthority: 'rust';
      liveInputsVerified: boolean;
      model: WorkspaceModel;
      graph: WorkspaceKnowledgeGraph;
      modelPath: string;
      graphPath: string;
    }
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
    };

type CompatibleWorkspaceGraphSnapshot = Extract<
  WorkspaceKnowledgeGraphSnapshotResult,
  { status: 'hit' }
>;

type WorkspaceKnowledgeGraphSnapshotOptions = {
  expectedModel?: WorkspaceModel;
  validateLiveInputs?: boolean;
  includeInputDiagnostics?: boolean;
  onCompatibleSnapshot?: (snapshot: CompatibleWorkspaceGraphSnapshot) => void;
};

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

  const [modelCandidate, graphDocument] = await Promise.all([
    readJson(modelPath),
    readNodeWorkspaceSnapshot(graphPath),
  ]);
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
      return {
        status: 'miss',
        reason: inputValidation.findings.some((finding) => finding.reason === 'scan-failed')
          ? 'input-scan-failed'
          : 'live-input-mismatch',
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
