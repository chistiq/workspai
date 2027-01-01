import { workspaceKnowledgeGraphGenerationIsCurrent } from './workspace-knowledge-graph-generation.js';
import { normalizeGraphProjects } from './graph-project-identity.js';
import { GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION } from './graph-package-compatibility-renderer.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import type { WorkspaceDependencyGraph } from './contracts/workspace-dependency-graph-contract.js';
import { WORKSPACE_INTELLIGENCE_ARTIFACTS } from './contracts/workspace-intelligence-runtime-registry.js';
import type { WorkspaceModel } from './workspace-model.js';
import { hashCanonicalJson, hashWorkspaceModel } from './workspace-model-hash.js';

export function assertWorkspaceKnowledgeGraphSourceBinding(
  graph: WorkspaceKnowledgeGraph,
  model: WorkspaceModel
): void {
  if (!workspaceKnowledgeGraphGenerationIsCurrent(graph.generation)) {
    throw new Error('Workspace knowledge graph semantic generation is missing or incompatible.');
  }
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
  const modelProjectTopology = model.projectTopology ?? model.graph;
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
    hashCanonicalJson(
      normalizeTopology(
        normalizeGraphProjects(
          model.projects.map((project) => ({
            id: project.name,
            path: project.path,
            runtime: project.runtime,
            framework: project.framework,
            kind: project.kind,
          })),
          modelProjectTopology
        ).topology
      )
    )
  ) {
    throw new Error(
      'Workspace knowledge graph project topology does not match the canonical workspace model.'
    );
  }
  // Persisted v1 files share a schema with the previous producer. A matching
  // model hash alone must not keep a populated legacy provider result alive
  // after the cutover. An empty provider set has no legacy provider result.
  if (
    graph.providers.some((provider) => {
      const packageProvider =
        provider.id === 'workspai.graph.package' || provider.id.endsWith(':workspai.graph.package');
      const independent =
        packageProvider && provider.version === GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION;
      // A declared external project may be temporarily absent (for example,
      // removed between workspace syncs). The independent producer records
      // this explicitly instead of fabricating an empty successful result.
      // Keep that bounded failure admissible while rejecting all unknown or
      // legacy provider implementations.
      const missingRoot =
        packageProvider &&
        provider.version === 'unavailable' &&
        provider.status === 'failed' &&
        provider.diagnostics.includes('graph.package.project_root_missing');
      return !independent && !missingRoot;
    })
  ) {
    throw new Error(
      'Workspace knowledge graph was produced by the previous engine; refresh it with the independent graph package.'
    );
  }
}
