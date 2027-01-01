// Frozen pre-migration query oracle. Test-only.
import type {
  WorkspaceKnowledgeEntity,
  WorkspaceKnowledgeGraph,
  WorkspaceKnowledgeProof,
  WorkspaceKnowledgeRelation,
} from '../../contracts/workspace-knowledge-graph-contract.js';
import { resolveGraphProjectScopeId } from '../../graph-project-identity.js';

export const WORKSPACE_KNOWLEDGE_SEARCH_SCHEMA_VERSION = 'workspace-knowledge-search.v1' as const;

export type WorkspaceKnowledgeResolvedTarget =
  | { found: true; targetType: 'entity'; entity: WorkspaceKnowledgeEntity }
  | { found: true; targetType: 'relation'; relation: WorkspaceKnowledgeRelation }
  | { found: false; query: string; candidates: string[] };

function normalized(value: string): string {
  return value.trim().toLowerCase();
}

type WorkspaceKnowledgeQueryIndex = {
  entitiesById: Map<string, WorkspaceKnowledgeEntity>;
  relationsById: Map<string, WorkspaceKnowledgeRelation>;
  entitiesByAlias: Map<string, WorkspaceKnowledgeEntity[]>;
  proofsById: Map<string, WorkspaceKnowledgeProof>;
  adjacency: Map<string, WorkspaceKnowledgePathHop[]>;
};

/** Query indexes are scoped to an immutable graph object and discarded automatically. */
const QUERY_INDEX_CACHE = new WeakMap<WorkspaceKnowledgeGraph, WorkspaceKnowledgeQueryIndex>();

function queryIndex(graph: WorkspaceKnowledgeGraph): WorkspaceKnowledgeQueryIndex {
  const cached = QUERY_INDEX_CACHE.get(graph);
  if (cached) return cached;
  const relationsById = new Map(graph.relations.map((relation) => [relation.id, relation]));
  const entitiesById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const proofsById = new Map(graph.proofs.map((proof) => [proof.id, proof]));
  const entitiesByAlias = new Map<string, WorkspaceKnowledgeEntity[]>();
  const adjacency = new Map<string, WorkspaceKnowledgePathHop[]>();
  const appendHop = (id: string, hop: WorkspaceKnowledgePathHop): void => {
    const list = adjacency.get(id) ?? [];
    list.push(hop);
    adjacency.set(id, list);
  };
  for (const entity of graph.entities) {
    const aliases = [
      entity.id,
      entity.label,
      entity.identity.key,
      ...(entity.kind === 'project' && entity.projectId ? [entity.projectId] : []),
      ...entity.identity.aliases,
    ];
    for (const alias of new Set(aliases.map(normalized))) {
      const matches = entitiesByAlias.get(alias) ?? [];
      matches.push(entity);
      entitiesByAlias.set(alias, matches);
    }
  }
  for (const relation of graph.relations) {
    appendHop(relation.from, {
      from: relation.from,
      to: relation.to,
      relationId: relation.id,
      kind: relation.kind,
      direction: 'forward',
      proofIds: relation.proofIds,
    });
    appendHop(relation.to, {
      from: relation.to,
      to: relation.from,
      relationId: relation.id,
      kind: relation.kind,
      direction: 'reverse',
      proofIds: relation.proofIds,
    });
  }
  for (const matches of entitiesByAlias.values()) matches.sort((a, b) => a.id.localeCompare(b.id));
  for (const hops of adjacency.values()) {
    hops.sort((a, b) => a.to.localeCompare(b.to) || a.relationId.localeCompare(b.relationId));
  }
  const index = { entitiesById, relationsById, entitiesByAlias, proofsById, adjacency };
  // Public callers may supply mutable graphs. Cache only a recursively frozen
  // object; otherwise mutation must be reflected by the next query.
  const pending: unknown[] = [graph];
  const seen = new Set<object>();
  let immutable = true;
  while (pending.length && immutable) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (!Object.isFrozen(value)) {
      immutable = false;
      break;
    }
    for (const child of Object.values(value)) pending.push(child);
  }
  if (immutable) QUERY_INDEX_CACHE.set(graph, index);
  return index;
}

function projectBoundEntityIds(graph: WorkspaceKnowledgeGraph, projectId: string): Set<string> {
  const projectEntityIds = new Set(
    graph.entities
      .filter(
        (entity) =>
          entity.kind === 'project' &&
          (entity.projectId === projectId || entity.label === projectId)
      )
      .map((entity) => entity.id)
  );
  const scoped = new Set<string>(projectEntityIds);
  for (const relation of graph.relations) {
    if (projectEntityIds.has(relation.from)) scoped.add(relation.to);
    if (projectEntityIds.has(relation.to)) scoped.add(relation.from);
  }
  return scoped;
}

function entityMatchesProjectScopeInSet(
  entity: WorkspaceKnowledgeEntity,
  projectId: string | undefined,
  scopedIds: ReadonlySet<string> | undefined
): boolean {
  if (!projectId) return true;
  if (entity.projectId === projectId) return true;
  if (entity.projectId !== undefined) return false;
  return scopedIds?.has(entity.id) ?? false;
}

export function entityMatchesProjectScope(
  graph: WorkspaceKnowledgeGraph,
  entity: WorkspaceKnowledgeEntity,
  projectId?: string
): boolean {
  if (!projectId) return true;
  projectId = resolveGraphProjectScopeId(graph, projectId);
  if (entity.projectId === projectId) return true;
  if (entity.projectId !== undefined) return false;
  return projectBoundEntityIds(graph, projectId).has(entity.id);
}

/** A scoped answer contains only endpoints and paths admitted to that scope. */
function relationMatchesProjectScope(
  relation: WorkspaceKnowledgeRelation,
  index: WorkspaceKnowledgeQueryIndex,
  projectId: string | undefined,
  scopedIds: ReadonlySet<string> | undefined
): boolean {
  if (!projectId) return true;
  const from = index.entitiesById.get(relation.from),
    to = index.entitiesById.get(relation.to);
  return Boolean(
    from &&
    to &&
    entityMatchesProjectScopeInSet(from, projectId, scopedIds) &&
    entityMatchesProjectScopeInSet(to, projectId, scopedIds)
  );
}

function resolveKnowledgeTargetWithIndex(
  query: string,
  projectId: string | undefined,
  index: WorkspaceKnowledgeQueryIndex,
  scopedIds: ReadonlySet<string> | undefined
): WorkspaceKnowledgeResolvedTarget {
  const exactRelation = index.relationsById.get(query);
  if (exactRelation && relationMatchesProjectScope(exactRelation, index, projectId, scopedIds))
    return { found: true, targetType: 'relation', relation: exactRelation };
  const needle = normalized(query);
  const matches = (index.entitiesByAlias.get(needle) ?? []).filter((entity) =>
    entityMatchesProjectScopeInSet(entity, projectId, scopedIds)
  );
  if (matches.length === 1) return { found: true, targetType: 'entity', entity: matches[0] };
  return { found: false, query, candidates: matches.map((entity) => entity.id).sort() };
}

export function resolveKnowledgeTarget(
  graph: WorkspaceKnowledgeGraph,
  query: string,
  projectId?: string
): WorkspaceKnowledgeResolvedTarget {
  if (projectId) projectId = resolveGraphProjectScopeId(graph, projectId);
  const index = queryIndex(graph);
  const scopedIds = projectId ? projectBoundEntityIds(graph, projectId) : undefined;
  return resolveKnowledgeTargetWithIndex(query, projectId, index, scopedIds);
}

export type WorkspaceKnowledgeEvidenceQuery = {
  query: string;
  found: boolean;
  target: WorkspaceKnowledgeEntity | WorkspaceKnowledgeRelation | null;
  proofs: WorkspaceKnowledgeProof[];
  candidates: string[];
};

export function queryKnowledgeEvidence(
  graph: WorkspaceKnowledgeGraph,
  query: string,
  projectId?: string
): WorkspaceKnowledgeEvidenceQuery {
  if (projectId) projectId = resolveGraphProjectScopeId(graph, projectId);
  const index = queryIndex(graph);
  const scopedIds = projectId ? projectBoundEntityIds(graph, projectId) : undefined;
  const resolved = resolveKnowledgeTargetWithIndex(query, projectId, index, scopedIds);
  if (!resolved.found)
    return { query, found: false, target: null, proofs: [], candidates: resolved.candidates };
  const target = resolved.targetType === 'entity' ? resolved.entity : resolved.relation;
  const proofIds = new Set(target.proofIds);
  return {
    query,
    found: true,
    target,
    candidates: [],
    proofs: [...proofIds]
      .map((id) => index.proofsById.get(id))
      .filter((proof): proof is WorkspaceKnowledgeProof => Boolean(proof))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export type WorkspaceKnowledgePathHop = {
  from: string;
  to: string;
  relationId: string;
  kind: WorkspaceKnowledgeRelation['kind'];
  direction: 'forward' | 'reverse';
  proofIds: string[];
};

export type WorkspaceKnowledgePathQuery = {
  from: string;
  to: string;
  found: boolean;
  resolvedFrom: string | null;
  resolvedTo: string | null;
  entityPath: string[];
  hops: WorkspaceKnowledgePathHop[];
  proofs: WorkspaceKnowledgeProof[];
};

export function queryKnowledgePath(
  graph: WorkspaceKnowledgeGraph,
  fromQuery: string,
  toQuery: string,
  projectId?: string
): WorkspaceKnowledgePathQuery {
  if (projectId) projectId = resolveGraphProjectScopeId(graph, projectId);
  const index = queryIndex(graph);
  const scopedIds = projectId ? projectBoundEntityIds(graph, projectId) : undefined;
  const from = resolveKnowledgeTargetWithIndex(fromQuery, projectId, index, scopedIds);
  const to = resolveKnowledgeTargetWithIndex(toQuery, projectId, index, scopedIds);
  if (!from.found || from.targetType !== 'entity' || !to.found || to.targetType !== 'entity') {
    return {
      from: fromQuery,
      to: toQuery,
      found: false,
      resolvedFrom: from.found && from.targetType === 'entity' ? from.entity.id : null,
      resolvedTo: to.found && to.targetType === 'entity' ? to.entity.id : null,
      entityPath: [],
      hops: [],
      proofs: [],
    };
  }
  const queue = [from.entity.id];
  const previous = new Map<string, WorkspaceKnowledgePathHop>();
  const visited = new Set(queue);
  let head = 0;
  while (head < queue.length && !visited.has(to.entity.id)) {
    const current = queue[head++];
    for (const hop of index.adjacency.get(current) ?? []) {
      const endpoint = index.entitiesById.get(hop.to);
      if (
        visited.has(hop.to) ||
        !endpoint ||
        !entityMatchesProjectScopeInSet(endpoint, projectId, scopedIds)
      )
        continue;
      visited.add(hop.to);
      previous.set(hop.to, hop);
      queue.push(hop.to);
    }
  }
  if (!visited.has(to.entity.id)) {
    return {
      from: fromQuery,
      to: toQuery,
      found: false,
      resolvedFrom: from.entity.id,
      resolvedTo: to.entity.id,
      entityPath: [],
      hops: [],
      proofs: [],
    };
  }
  const hops: WorkspaceKnowledgePathHop[] = [];
  let current = to.entity.id;
  while (current !== from.entity.id) {
    const hop = previous.get(current);
    if (!hop) break;
    hops.push(hop);
    current = hop.from;
  }
  hops.reverse();
  const proofIds = new Set(hops.flatMap((hop) => hop.proofIds));
  return {
    from: fromQuery,
    to: toQuery,
    found: true,
    resolvedFrom: from.entity.id,
    resolvedTo: to.entity.id,
    entityPath: [from.entity.id, ...hops.map((hop) => hop.to)],
    hops,
    proofs: [...proofIds]
      .map((id) => index.proofsById.get(id))
      .filter((proof): proof is WorkspaceKnowledgeProof => Boolean(proof))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}
