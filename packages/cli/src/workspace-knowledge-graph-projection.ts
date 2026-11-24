import { resolveWorkspaceProjectFilesystemPath } from './utils/workspace-project-paths.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import type { WorkspaceModelProject } from './workspace-model.js';
import { WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS } from './contracts/workspace-intelligence-runtime-registry.js';
import {
  executeWorkspaceAlgorithm,
  withWorkspaceKnowledgeGraphSession,
} from './graph-package-workspace-algorithms.js';

export const PROJECT_KNOWLEDGE_GRAPH_REFERENCE_SCHEMA_VERSION =
  WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS.projectKnowledgeGraphReference.schemaVersion;

export interface ProjectKnowledgeGraphReference {
  schemaVersion: typeof PROJECT_KNOWLEDGE_GRAPH_REFERENCE_SCHEMA_VERSION;
  generatedAt: string;
  project: { name: string };
  canonical: {
    graph: 'workspace:.workspai/reports/workspace-knowledge-graph.json';
    boundedQuery: string;
    sourceHash: string;
    projectionHash: string;
  };
  summary: {
    entityCount: number;
    relationCount: number;
    proofCount: number;
  };
  integrity: {
    algorithm: 'sha256';
    payloadHash: string;
    portable: true;
    absolutePathsEmitted: false;
  };
}

export type ProjectKnowledgeGraphReferenceRequest = {
  projectId: string;
  displayName?: string;
};

function unwrapNativeResult<T>(result: unknown): T {
  if (result && typeof result === 'object' && 'error' in result) {
    const message = (result as { error?: unknown }).error;
    if (typeof message === 'string') throw new Error(message);
  }
  return result as T;
}

/** Project-scoped graph derivation is executed by the Rust graph engine. */
export function projectWorkspaceKnowledgeGraph(
  graph: WorkspaceKnowledgeGraph,
  projectId: string
): WorkspaceKnowledgeGraph {
  return withWorkspaceKnowledgeGraphSession(graph, (handle) =>
    unwrapNativeResult<WorkspaceKnowledgeGraph>(
      executeWorkspaceAlgorithm({
        operation: 'workspace-project-graph-project',
        handle,
        projectId,
      })
    )
  );
}

/** Build all project references in one native request so graph input is encoded once. */
export function buildProjectKnowledgeGraphReferences(
  graph: WorkspaceKnowledgeGraph,
  projects: readonly ProjectKnowledgeGraphReferenceRequest[]
): ProjectKnowledgeGraphReference[] {
  if (projects.length === 0) return [];
  return withWorkspaceKnowledgeGraphSession(graph, (handle) => {
    const result = unwrapNativeResult<{ references: ProjectKnowledgeGraphReference[] }>(
      executeWorkspaceAlgorithm({
        operation: 'workspace-project-graph-references',
        handle,
        schemaVersion: PROJECT_KNOWLEDGE_GRAPH_REFERENCE_SCHEMA_VERSION,
        projects,
      })
    );
    if (
      !result ||
      !Array.isArray(result.references) ||
      result.references.length !== projects.length
    ) {
      throw new Error('GRAPH_PROJECT_REFERENCE_RESPONSE_INVALID');
    }
    return result.references;
  });
}

export function buildProjectKnowledgeGraphReference(
  graph: WorkspaceKnowledgeGraph,
  projectId: string,
  displayName?: string
): ProjectKnowledgeGraphReference {
  return buildProjectKnowledgeGraphReferences(graph, [
    { projectId, ...(displayName === undefined ? {} : { displayName }) },
  ])[0]!;
}

export function workspaceModelProjectRoot(
  workspacePath: string,
  project: Pick<WorkspaceModelProject, 'path' | 'absolutePath'>
): string {
  return resolveWorkspaceProjectFilesystemPath(workspacePath, project.path, {
    ...(project.absolutePath ? { absolutePath: project.absolutePath } : {}),
  });
}
