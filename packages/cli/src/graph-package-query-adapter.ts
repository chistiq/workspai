/**
 * Single CLI query boundary for the workspace-knowledge-graph.v1 compatibility
 * artifact. Rust owns resident query indexes, project scope predicates, target
 * resolution, shortest paths, search ranking and bounded result selection.
 * TypeScript packs transport handles, supplies ICU presentation ranks and
 * materializes the selected records and slices under the v1 output contract.
 */
export {
  WORKSPACE_KNOWLEDGE_SEARCH_SCHEMA_VERSION,
  entityMatchesProjectScope,
  knowledgeProofMatchesProjectScope,
  knowledgeSearchMatchTerms,
  projectRouteRelationHint,
  queryKnowledgeEntities,
  queryKnowledgeEvidence,
  queryKnowledgePath,
  resolveKnowledgeTarget,
  searchKnowledgeGraph,
} from './workspace-knowledge-graph-query.js';

export type {
  ProjectRouteRelationAnchor,
  WorkspaceKnowledgeEvidenceQuery,
  WorkspaceKnowledgePathHop,
  WorkspaceKnowledgePathQuery,
  WorkspaceKnowledgeResolvedTarget,
  WorkspaceKnowledgeSearchOptions,
  WorkspaceKnowledgeSearchResult,
} from './workspace-knowledge-graph-query.js';
