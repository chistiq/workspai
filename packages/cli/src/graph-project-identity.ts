import type { BuildWorkspaceKnowledgeGraphOptions } from './workspace-knowledge-graph.js';
import type { WorkspaceDependencyGraph } from './contracts/workspace-dependency-graph-contract.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import { hashCanonicalJson } from './workspace-model-hash.js';
import { executeWorkspaceAlgorithm } from './graph-package-workspace-algorithms.js';

type GraphProject = BuildWorkspaceKnowledgeGraphOptions['projects'][number] & {
  readonly displayName?: string;
  readonly duplicateName?: boolean;
};

/** Display names are aliases; a path or stable scope ID disambiguates duplicate names. */
export function resolveGraphProjectScopeId(
  graph: WorkspaceKnowledgeGraph,
  requested: string,
  projectPath?: string
): string {
  if (projectPath !== undefined) {
    const portable = (value: string) => value.replace(/\\/gu, '/').replace(/\/$/u, '');
    const paths = (graph.projectTopology?.nodes ?? []).filter(
      (node) => portable(node.path) === portable(projectPath)
    );
    if (paths.length > 1) throw new Error(`GRAPH_PROJECT_PATH_AMBIGUOUS: ${projectPath}`);
    const match = paths[0];
    if (paths.length === 1 && match) return match.id;
  }
  if (
    graph.entities.some((entity) => entity.projectId === requested) ||
    graph.projectTopology?.nodes.some((node) => node.id === requested)
  )
    return requested;
  const ids = new Set(
    graph.entities
      .filter((entity) => entity.kind === 'project' && entity.label === requested)
      .flatMap((entity) => (entity.projectId ? [entity.projectId] : []))
  );
  if (ids.size > 1) throw new Error(`GRAPH_PROJECT_NAME_AMBIGUOUS: ${requested}`);
  return ids.values().next().value ?? requested;
}

export function assignStableGraphProjectIdentities<T extends { id: string; path: string }>(
  projects: readonly T[]
): (T & { displayName: string; duplicateName: boolean })[] {
  const counts = new Map<string, number>();
  for (const project of projects) counts.set(project.id, (counts.get(project.id) ?? 0) + 1);
  const duplicateNames = new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id));
  const normalized = projects.map((project) => {
    const duplicateName = duplicateNames.has(project.id);
    return {
      ...project,
      displayName: project.id,
      duplicateName,
      ...(duplicateName
        ? {
            id: `${project.id}#${hashCanonicalJson({ name: project.id, path: project.path }).slice(0, 12)}`,
          }
        : {}),
    };
  });
  if (new Set(normalized.map((project) => project.id)).size !== normalized.length)
    throw new Error(
      'GRAPH_PACKAGE_PRIMARY_PROJECT_IDS: project paths do not identify unique roots.'
    );
  return normalized;
}

export function normalizeGraphProjects<
  T extends BuildWorkspaceKnowledgeGraphOptions['projects'][number],
>(
  projects: readonly T[],
  topology: WorkspaceDependencyGraph
): { projects: (T & GraphProject)[]; topology: WorkspaceDependencyGraph } {
  const normalized = assignStableGraphProjectIdentities(projects);
  const duplicateNames = new Set(
    normalized.filter((project) => project.duplicateName).map((project) => project.displayName)
  );
  if (duplicateNames.size === 0) return { projects: normalized, topology };

  const originalNodes = new Map(topology.nodes.map((node) => [node.id, node]));
  const nodes = normalized.map((project) => ({
    ...(originalNodes.get(project.displayName ?? project.id) ?? {}),
    id: project.id,
    path: project.path,
    ...(project.runtime ? { runtime: project.runtime } : {}),
    ...(project.framework ? { framework: project.framework } : {}),
    ...(project.kind ? { kind: project.kind } : {}),
    // The old topology's centrality was calculated against merged names and
    // edges that are now excluded, so it is invalid for this projection.
    operationalProfile: undefined,
  }));
  // A name-addressed topology cannot safely map edges involving duplicates to
  // a path. Preserve unambiguous edges and report the omitted relationships.
  const edges = topology.edges.filter(
    (edge) => !duplicateNames.has(edge.from) && !duplicateNames.has(edge.to)
  );
  const ids = new Set(nodes.map((node) => node.id));
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to))
      throw new Error('GRAPH_PACKAGE_PRIMARY_TOPOLOGY_ENDPOINT: unknown project.');
  }
  return {
    projects: normalized,
    topology: executeWorkspaceAlgorithm({
      operation: 'workspace-dependency-finalize',
      generatedAt: topology.generatedAt,
      nodes,
      candidates: edges,
      scanDiagnostics: [
        ...(topology.diagnostics ?? []),
        {
          code: 'graph.package.ambiguous_project_ids',
          severity: 'warning',
          message:
            'Duplicate project names were disambiguated by repository-relative path; legacy topology edges touching those names were omitted because their endpoints were ambiguous.',
          recommendation:
            'Use stable unique project identifiers in the workspace contract to preserve inter-project topology for these projects.',
          nodeIds: normalized
            .filter((project) => project.duplicateName === true)
            .map((project) => project.id),
        },
      ],
    }) as WorkspaceDependencyGraph,
  };
}
