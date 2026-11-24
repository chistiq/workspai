import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isOwnedImmutableGraph } from './graph-owned-immutability.js';
import {
  executeWorkspaceAlgorithm,
  openWorkspaceSearchIndex,
  openWorkspaceQueryIndex,
} from './graph-package-workspace-algorithms.js';
import type {
  WorkspaceKnowledgeEntity,
  WorkspaceKnowledgeGraph,
  WorkspaceKnowledgeProof,
  WorkspaceKnowledgeRelation,
} from './contracts/workspace-knowledge-graph-contract.js';
import { resolveGraphProjectScopeId } from './graph-project-identity.js';

export const WORKSPACE_KNOWLEDGE_SEARCH_SCHEMA_VERSION = 'workspace-knowledge-search.v1' as const;

export type WorkspaceKnowledgeResolvedTarget =
  | { found: true; targetType: 'entity'; entity: WorkspaceKnowledgeEntity }
  | { found: true; targetType: 'relation'; relation: WorkspaceKnowledgeRelation }
  | { found: false; query: string; candidates: string[] };

function normalized(value: string): string {
  return value.normalize('NFC').trim().toLowerCase();
}

type WorkspaceKnowledgeQueryIndex = {
  request: Record<string, unknown>;
  handles: Map<string, number>;
  proofsById: Map<string, WorkspaceKnowledgeProof>;
  projectRoots: Array<{ id: string; path: string }>;
};

function entityLanguage(entity: WorkspaceKnowledgeEntity): string | null {
  const language = entity.attributes.language;
  return typeof language === 'string' ? normalized(language) : null;
}

/** Query indexes are scoped to an immutable graph object and discarded automatically. */
const QUERY_INDEX_CACHE = new WeakMap<WorkspaceKnowledgeGraph, WorkspaceKnowledgeQueryIndex>();
type SearchIndexOwnerState = {
  ownerKey: string;
  eligibleEntities?: WorkspaceKnowledgeEntity[];
  eligiblePositions?: number[];
};
const SEARCH_INDEX_KEY_BY_GRAPH = new WeakMap<
  WorkspaceKnowledgeGraph,
  Map<string, SearchIndexOwnerState>
>();
const MAX_SEARCH_INDEX_CONTEXT_KEYS = 8;

function searchIndexOwnerState(
  graph: WorkspaceKnowledgeGraph,
  cacheable: boolean,
  projectId: string | undefined,
  kind: string | undefined
): SearchIndexOwnerState {
  const contextKey = JSON.stringify([projectId ?? null, kind ?? null]);
  if (cacheable) {
    const keys = SEARCH_INDEX_KEY_BY_GRAPH.get(graph);
    const cached = keys?.get(contextKey);
    if (cached && keys) {
      // Keep host ordinal bindings aligned with the bounded native LRU.
      keys.delete(contextKey);
      keys.set(contextKey, cached);
      return cached;
    }
  }
  const state: SearchIndexOwnerState = {
    ownerKey: randomUUID(),
  };
  if (cacheable) {
    const keys = SEARCH_INDEX_KEY_BY_GRAPH.get(graph) ?? new Map<string, SearchIndexOwnerState>();
    if (keys.size >= MAX_SEARCH_INDEX_CONTEXT_KEYS) {
      const oldest = keys.keys().next().value;
      if (oldest !== undefined) keys.delete(oldest);
    }
    keys.set(contextKey, state);
    SEARCH_INDEX_KEY_BY_GRAPH.set(graph, keys);
  }
  return state;
}

/** Packs opaque identifiers and host presentation order; Rust owns the indexes. */
function queryIndex(graph: WorkspaceKnowledgeGraph): WorkspaceKnowledgeQueryIndex {
  const cached = QUERY_INDEX_CACHE.get(graph);
  if (cached) return cached;
  const strings: string[] = [];
  const handles = new Map<string, number>();
  const intern = (value: string): number => {
    const prior = handles.get(value);
    if (prior !== undefined) return prior;
    const handle = strings.length;
    handles.set(value, handle);
    strings.push(value);
    return handle;
  };
  const entities = graph.entities.map((entity) => ({
    id: intern(entity.id),
    aliases: [
      entity.id,
      entity.label,
      entity.identity.key,
      ...(entity.kind === 'file' && typeof entity.attributes.artifact === 'string'
        ? [entity.attributes.artifact]
        : []),
      ...(entity.kind === 'project' && entity.projectId ? [entity.projectId] : []),
      ...entity.identity.aliases,
    ].map((alias) => intern(normalized(alias))),
    ...(entity.kind === 'project'
      ? {
          scopes: [entity.label, ...(entity.projectId === undefined ? [] : [entity.projectId])].map(
            intern
          ),
        }
      : {}),
  }));
  const relations = graph.relations.map(({ from, to }) => [intern(from), intern(to)]);
  const entityProjects = graph.entities.map((entity) =>
    entity.projectId === undefined ? null : intern(entity.projectId)
  );
  const entityKinds = graph.entities.map((entity) => intern(entity.kind));
  const relationIds = graph.relations.map((relation) => intern(relation.id));
  const entityProofs = graph.entities.map((entity) => entity.proofIds.map(intern));
  const relationProofs = graph.relations.map((relation) => relation.proofIds.map(intern));
  const proofIds = graph.proofs.map((proof) => intern(proof.id));
  const entityOrder: number[] = [];
  const displayEntities = graph.entities
    .map((entity, position) => ({ entity, position }))
    .sort(
      (a, b) =>
        a.entity.kind.localeCompare(b.entity.kind) || a.entity.label.localeCompare(b.entity.label)
    );
  let displayRank = 0;
  let previousEntity: WorkspaceKnowledgeEntity | undefined;
  for (const row of displayEntities) {
    if (
      previousEntity &&
      (previousEntity.kind.localeCompare(row.entity.kind) ||
        previousEntity.label.localeCompare(row.entity.label))
    )
      displayRank += 1;
    entityOrder[row.position] = displayRank;
    previousEntity = row.entity;
  }
  // ICU ordering is a host presentation contract. Send ordinal ranks once,
  // rather than returning and re-packing the complete adjacency on every path.
  const ordered = strings
    .map((text, handle) => ({ text, handle }))
    .sort((a, b) => a.text.localeCompare(b.text));
  const order: number[] = [];
  let rank = 0;
  let previousText: string | undefined;
  for (const row of ordered) {
    if (previousText !== undefined && previousText.localeCompare(row.text) !== 0) rank += 1;
    order[row.handle] = rank;
    previousText = row.text;
  }
  const index: WorkspaceKnowledgeQueryIndex = {
    request: {
      operation: 'workspace-query-index',
      ownerKey: randomUUID(),
      entities,
      relations,
      entityProjects,
      entityKinds,
      relationIds,
      entityProofs,
      relationProofs,
      proofIds,
      entityOrder,
      order,
      stringCount: strings.length,
    },
    handles,
    proofsById: new Map(graph.proofs.map((proof) => [proof.id, proof])),
    projectRoots: graph.entities
      .flatMap((entity) =>
        entity.kind === 'project' && entity.projectId && typeof entity.attributes.path === 'string'
          ? [
              {
                id: entity.projectId,
                path: path.posix
                  .normalize(entity.attributes.path.replace(/\\/gu, '/'))
                  .replace(/\/$/u, ''),
              },
            ]
          : []
      )
      .sort((a, b) => b.path.length - a.path.length),
  };
  const result = openWorkspaceQueryIndex(index.request) as { ready?: unknown };
  if (result.ready !== true) throw new Error('GRAPH_QUERY_INDEX_OPEN_RESPONSE');
  const pending: unknown[] = isOwnedImmutableGraph(graph) ? [] : [graph];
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

// Missing scope/kind handles must remain distinct from an unscoped query.
const UNKNOWN_QUERY_HANDLE = Number.MAX_SAFE_INTEGER;
function optionalHandle(
  index: WorkspaceKnowledgeQueryIndex,
  value: string | undefined
): number | null {
  return value === undefined ? null : (index.handles.get(value) ?? UNKNOWN_QUERY_HANDLE);
}
function selectNative(
  index: WorkspaceKnowledgeQueryIndex,
  request: Record<string, unknown>
): Record<string, unknown> {
  const control = {
    operation: 'workspace-query-select',
    ownerKey: index.request.ownerKey,
    ...request,
  };
  let result = executeWorkspaceAlgorithm(control) as Record<string, unknown>;
  if (result.ready === false) {
    const opened = openWorkspaceQueryIndex(index.request) as { ready?: unknown };
    if (opened.ready !== true) throw new Error('GRAPH_QUERY_INDEX_OPEN_RESPONSE');
    result = executeWorkspaceAlgorithm(control) as Record<string, unknown>;
  }
  if (result.ready !== true) throw new Error('GRAPH_QUERY_INDEX_SELECT_RESPONSE');
  return result;
}
function decodePositions<T>(positions: unknown, rows: readonly T[]): T[] {
  if (!Array.isArray(positions)) throw new Error('GRAPH_QUERY_INDEX_POSITIONS');
  return positions.map((position: unknown) => {
    if (
      !Number.isSafeInteger(position) ||
      (position as number) < 0 ||
      (position as number) >= rows.length
    )
      throw new Error('GRAPH_QUERY_INDEX_POSITION');
    return rows[position as number] as T;
  });
}
function selectedEntityPositions(
  index: WorkspaceKnowledgeQueryIndex,
  projectId?: string,
  kind?: string
): number[] {
  const result = selectNative(index, {
    query: 'entities',
    project: optionalHandle(index, projectId),
    kind: optionalHandle(index, kind),
  });
  if (!Array.isArray(result.positions)) throw new Error('GRAPH_QUERY_INDEX_POSITIONS');
  return result.positions as number[];
}
function resolveKnowledgeTargetWithIndex(
  graph: WorkspaceKnowledgeGraph,
  query: string,
  projectId: string | undefined,
  index: WorkspaceKnowledgeQueryIndex
): WorkspaceKnowledgeResolvedTarget {
  const result = selectNative(index, {
    query: 'resolve',
    project: optionalHandle(index, projectId),
    exact: index.handles.get(query) ?? null,
    alias: index.handles.get(normalized(query)) ?? null,
  });
  if (result.found === false)
    return {
      found: false,
      query,
      candidates: decodePositions(result.positions, graph.entities)
        .map((entity) => entity.id)
        .sort(),
    };
  if (result.found !== true) throw new Error('GRAPH_QUERY_INDEX_RESOLVE_RESPONSE');
  if (result.targetType === 'entity')
    return {
      found: true,
      targetType: 'entity',
      entity: decodePositions([result.position], graph.entities)[0],
    };
  if (result.targetType === 'relation')
    return {
      found: true,
      targetType: 'relation',
      relation: decodePositions([result.position], graph.relations)[0],
    };
  throw new Error('GRAPH_QUERY_INDEX_RESOLVE_RESPONSE');
}

export function entityMatchesProjectScope(
  graph: WorkspaceKnowledgeGraph,
  entity: WorkspaceKnowledgeEntity,
  projectId?: string
): boolean {
  if (!projectId) return true;
  projectId = resolveGraphProjectScopeId(graph, projectId);
  const index = queryIndex(graph);
  const result = selectNative(index, {
    query: 'scope',
    project: optionalHandle(index, projectId),
    id: index.handles.get(entity.id) ?? null,
    entityProject: optionalHandle(index, entity.projectId),
  });
  if (typeof result.matches !== 'boolean') throw new Error('GRAPH_QUERY_INDEX_SCOPE_RESPONSE');
  return result.matches;
}

/** Workspace-level evidence is shared; another project's source proof is not. */
export function knowledgeProofMatchesProjectScope(
  graph: WorkspaceKnowledgeGraph,
  proof: WorkspaceKnowledgeProof,
  projectId?: string
): boolean {
  if (!projectId) return true;
  if (typeof proof.artifact !== 'string') return false;
  const artifact = path.posix.normalize(proof.artifact.replace(/\\/gu, '/'));
  if (
    artifact === '..' ||
    artifact.startsWith('../') ||
    path.posix.isAbsolute(artifact) ||
    /^[A-Za-z]:/u.test(artifact)
  )
    return false;
  const owner = queryIndex(graph).projectRoots.find(
    (root) => root.path === '.' || artifact === root.path || artifact.startsWith(`${root.path}/`)
  );
  return owner === undefined || owner.id === projectId;
}

export function resolveKnowledgeTarget(
  graph: WorkspaceKnowledgeGraph,
  query: string,
  projectId?: string
): WorkspaceKnowledgeResolvedTarget {
  if (projectId) projectId = resolveGraphProjectScopeId(graph, projectId);
  const index = queryIndex(graph);
  return resolveKnowledgeTargetWithIndex(graph, query, projectId, index);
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
  const resolved = resolveKnowledgeTargetWithIndex(graph, query, projectId, index);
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
      .filter((proof) => knowledgeProofMatchesProjectScope(graph, proof, projectId))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export type ProjectRouteRelationHint = {
  entityId: string;
  proof: WorkspaceKnowledgeProof;
  relationId: string;
  kind: 'imports' | 'calls' | 'tests';
};

/** Use one hop of already indexed evidence, never an unbounded search or a foreign path. */
export function projectRouteRelationHint(
  graph: WorkspaceKnowledgeGraph,
  project: string,
  seeds: Array<{ id: string; artifact: string }>
): ProjectRouteRelationHint | undefined {
  project = resolveGraphProjectScopeId(graph, project);
  const index = queryIndex(graph);
  const seedPaths = new Set(seeds.map((seed) => seed.artifact));
  const candidates = new Map<
    string,
    ProjectRouteRelationHint & { sources: Set<string>; call: boolean }
  >();
  for (const seed of seeds.slice(0, 4)) {
    const aliasResult = selectNative(index, {
      query: 'resolve',
      project: optionalHandle(index, project),
      exact: null,
      alias: index.handles.get(normalized(seed.artifact)) ?? null,
    });
    const files = decodePositions(
      aliasResult.found === true ? [aliasResult.position] : aliasResult.positions,
      graph.entities
    ).filter(
      (entity) =>
        entity.projectId === project &&
        entity.kind === 'file' &&
        entity.attributes.artifact === seed.artifact
    );
    const seedTarget =
      files.length === 1
        ? undefined
        : resolveKnowledgeTargetWithIndex(graph, seed.id, project, index);
    const anchor =
      files.length === 1
        ? files[0]
        : seedTarget?.found && seedTarget.targetType === 'entity'
          ? seedTarget.entity
          : undefined;
    if (anchor?.projectId !== project) continue;
    const incident = selectNative(index, {
      query: 'incident',
      project: optionalHandle(index, project),
      id: index.handles.get(anchor.id) ?? null,
    });
    const relations = decodePositions(incident.relations, graph.relations);
    const neighbors = decodePositions(incident.neighbors, graph.entities);
    if (neighbors.length !== relations.length || relations.length > 96)
      throw new Error('GRAPH_ROUTE_RELATION_RESPONSE');
    for (const [position, relation] of relations.entries()) {
      const { kind } = relation;
      if (kind !== 'imports' && kind !== 'calls' && kind !== 'tests') continue;
      if (kind !== 'tests' && relation.from !== anchor.id) continue;
      if (
        relation.confidence === 'low' ||
        relation.trust === 'ambiguous' ||
        relation.derivation === 'inferred'
      )
        continue;
      const proofOfEdge = relation.proofIds.some((id) => {
        const proof = index.proofsById.get(id);
        return (
          proof?.freshness === 'fresh' && knowledgeProofMatchesProjectScope(graph, proof, project)
        );
      });
      if (!proofOfEdge) continue;
      const other = neighbors[position];
      if (other?.projectId !== project || !['file', 'symbol', 'test-suite'].includes(other.kind))
        continue;
      const proof = other.proofIds
        .map((id) => index.proofsById.get(id))
        .find(
          (entry) =>
            entry?.freshness === 'fresh' && knowledgeProofMatchesProjectScope(graph, entry, project)
        );
      if (!proof || seedPaths.has(proof.artifact)) continue;
      const previous = candidates.get(proof.artifact);
      const sources = previous?.sources ?? new Set<string>();
      sources.add(seed.artifact);
      if (!previous || kind === 'calls' || kind === 'tests') {
        candidates.set(proof.artifact, {
          entityId: other.id,
          proof,
          relationId: relation.id,
          kind,
          sources,
          call: kind === 'calls' || previous?.call === true,
        });
      }
    }
  }
  // Two independent anchors or direct test evidence can displace a lexical
  // result. A lone import is common infrastructure and supplies weak ranking.
  return [...candidates.values()]
    .filter((candidate) => candidate.sources.size >= 2 || candidate.kind === 'tests')
    .sort(
      (a, b) =>
        b.sources.size - a.sources.size ||
        Number(b.call) - Number(a.call) ||
        a.proof.artifact.localeCompare(b.proof.artifact)
    )[0];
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
  const result = selectNative(index, {
    query: 'path',
    project: optionalHandle(index, projectId),
    from: [index.handles.get(fromQuery) ?? null, index.handles.get(normalized(fromQuery)) ?? null],
    to: [index.handles.get(toQuery) ?? null, index.handles.get(normalized(toQuery)) ?? null],
  });
  const source =
    result.source === null ? null : decodePositions([result.source], graph.entities)[0];
  const target =
    result.target === null ? null : decodePositions([result.target], graph.entities)[0];
  if (
    typeof result.found !== 'boolean' ||
    !Array.isArray(result.hops) ||
    result.hops.length > graph.entities.length ||
    (!result.found && result.hops.length !== 0)
  )
    throw new Error('GRAPH_NATIVE_QUERY_PATH_RESPONSE');
  const hops: WorkspaceKnowledgePathHop[] = result.hops.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[1] !== 'boolean')
      throw new Error('GRAPH_NATIVE_QUERY_HOP_HANDLE');
    const relation = decodePositions([row[0]], graph.relations)[0];
    return {
      from: row[1] ? relation.to : relation.from,
      to: row[1] ? relation.from : relation.to,
      relationId: relation.id,
      kind: relation.kind,
      direction: row[1] ? 'reverse' : 'forward',
      proofIds: relation.proofIds,
    };
  });
  if (!result.found)
    return {
      from: fromQuery,
      to: toQuery,
      found: false,
      resolvedFrom: source?.id ?? null,
      resolvedTo: target?.id ?? null,
      entityPath: [],
      hops: [],
      proofs: [],
    };
  if (!source || !target) throw new Error('GRAPH_NATIVE_QUERY_PATH_RESPONSE');
  const proofIds = new Set(hops.flatMap((hop) => hop.proofIds));
  return {
    from: fromQuery,
    to: toQuery,
    found: true,
    resolvedFrom: source.id,
    resolvedTo: target.id,
    entityPath: [source.id, ...hops.map((hop) => hop.to)],
    hops,
    proofs: [...proofIds]
      .map((id) => index.proofsById.get(id))
      .filter((proof): proof is WorkspaceKnowledgeProof => Boolean(proof))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function queryKnowledgeEntities(
  graph: WorkspaceKnowledgeGraph,
  kind?: string,
  projectId?: string
): WorkspaceKnowledgeEntity[] {
  if (projectId) projectId = resolveGraphProjectScopeId(graph, projectId);
  const index = queryIndex(graph);
  return decodePositions(selectedEntityPositions(index, projectId, kind), graph.entities).sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label)
  );
}

export type WorkspaceKnowledgeSearchOptions = {
  query: string;
  kind?: string;
  projectId?: string;
  limit?: number;
  relationsPerEntity?: number;
  projection?: 'full' | 'agent';
  /** Internal deterministic relaxation for long goal statements. */
  minimumTermMatches?: number;
};

export type WorkspaceKnowledgeSearchBudget = {
  mode: 'agent';
  limits: {
    relations: number;
    relatedEntities: number;
    proofs: number;
    proofIdsPerItem: number;
    aliasesPerEntity: number;
    attributeArrayItems: number;
    attributeStringCharacters: number;
  };
  omitted: {
    entities: number;
    relations: number;
    relatedEntities: number;
    proofs: number;
    proofReferences: number;
    aliases: number;
    attributeValues: number;
  };
};

export type WorkspaceKnowledgeSearchResult = {
  schemaVersion: typeof WORKSPACE_KNOWLEDGE_SEARCH_SCHEMA_VERSION;
  /** Exact canonical Graph source revision for safe identity correlation. */
  graphSourceHash?: string;
  query: string;
  kind: string | null;
  projectId?: string;
  limit: number;
  totalMatches: number;
  truncated: boolean;
  entities: WorkspaceKnowledgeEntity[];
  relatedEntities: Array<Pick<WorkspaceKnowledgeEntity, 'id' | 'kind' | 'label' | 'projectId'>>;
  relations: WorkspaceKnowledgeRelation[];
  proofs: WorkspaceKnowledgeProof[];
  budget?: WorkspaceKnowledgeSearchBudget;
};

const AGENT_SEARCH_LIMITS = {
  relations: 12,
  relatedEntities: 12,
  proofs: 8,
  proofIdsPerItem: 4,
  aliasesPerEntity: 8,
  attributeArrayItems: 8,
  attributeStringCharacters: 256,
} as const;

function searchableEntityText(entity: WorkspaceKnowledgeEntity): string {
  const attributes = Object.values(entity.attributes).flatMap((value) =>
    Array.isArray(value) ? value : [value]
  );
  return [
    entity.id,
    entity.kind,
    entity.label,
    entity.projectId ?? '',
    entity.identity.key,
    ...entity.identity.aliases,
    ...attributes.map((value) => String(value ?? '')),
  ].join(' ');
}

const NATURAL_LANGUAGE_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'being',
  'by',
  'can',
  'check',
  'could',
  'did',
  'do',
  'does',
  'find',
  'for',
  'from',
  'give',
  'had',
  'has',
  'have',
  'how',
  'i',
  'in',
  'into',
  'is',
  'it',
  'its',
  'may',
  'might',
  'of',
  'on',
  'or',
  'our',
  'show',
  'should',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'tell',
  'to',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const SEARCH_TOKEN_CANONICAL_FORMS = new Map<string, string>([
  ['authenticate', 'auth'],
  ['authenticated', 'auth'],
  ['authentication', 'auth'],
  ['authorization', 'auth'],
  ['authorizing', 'auth'],
  ['built', 'build'],
  ['config', 'configuration'],
  ['configs', 'configuration'],
  ['dependencies', 'dependency'],
  ['connected', 'connect'],
  ['connecting', 'connect'],
  ['connection', 'connect'],
  ['connections', 'connect'],
  ['diagnostics', 'diagnostic'],
  ['defined', 'define'],
  ['definition', 'define'],
  ['definitions', 'define'],
  ['events', 'event'],
  ['messages', 'message'],
  ['parsed', 'parse'],
  ['parser', 'parse'],
  ['parsing', 'parse'],
  ['saved', 'save'],
  ['handled', 'handle'],
  ['handling', 'handle'],
  ['implemented', 'implement'],
  ['implementing', 'implement'],
  ['implementations', 'implementation'],
  ['implements', 'implement'],
  ['reliable', 'reliability'],
  ['tested', 'test'],
  ['testing', 'test'],
  ['tests', 'test'],
  ['tools', 'tool'],
  ['verification', 'verify'],
  ['verified', 'verify'],
  ['verifies', 'verify'],
  ['verifying', 'verify'],
]);

function searchTokens(value: string): string[] {
  const tokenize = (candidate: string): string[] =>
    normalized(candidate)
      .replace(/\bc\+\+/gu, ' cplusplus ')
      .replace(/\bc#/gu, ' csharp ')
      .split(/[^\p{L}\p{M}\p{N}]+/u)
      .filter(
        (term) =>
          term.length > 1 ||
          term === 'c' ||
          term === 'r' ||
          (/^\p{L}$/u.test(term) && !/^[a-z]$/u.test(term))
      )
      .map((term) => SEARCH_TOKEN_CANONICAL_FORMS.get(term) ?? term);
  return [
    ...new Set([
      ...tokenize(value),
      ...tokenize(value.replace(/([\p{Ll}\p{Nd}])([\p{Lu}])/gu, '$1 $2')),
    ]),
  ];
}

/** Lexical explanation for a returned entity. Ranking and limits are owned by the engine. */
export function knowledgeSearchMatchTerms(
  entity: WorkspaceKnowledgeEntity,
  query: string
): string[] {
  const tokens = new Set(searchTokens(searchableEntityText(entity)));
  return searchTokens(query).filter(
    (term) =>
      !NATURAL_LANGUAGE_STOPWORDS.has(term) &&
      (tokens.has(term) ||
        (term.length >= 5 && [...tokens].some((token) => token.startsWith(term))))
  );
}

type NativeAgentEntityPlan = {
  aliasCount: number;
  attributes: Array<{ key: string; limit: number }>;
};

/** Materializes bounded slices selected by Rust without reapplying policy. */
function projectAgentEntity(
  entity: WorkspaceKnowledgeEntity,
  proofPositions: unknown,
  plan: NativeAgentEntityPlan
): WorkspaceKnowledgeEntity {
  if (
    !plan ||
    !Number.isSafeInteger(plan.aliasCount) ||
    plan.aliasCount < 0 ||
    plan.aliasCount > 8 ||
    !Array.isArray(plan.attributes)
  )
    throw new Error('GRAPH_SEARCH_PROJECTION_PLAN_INVALID');
  const attributes = { ...entity.attributes };
  for (const { key, limit } of plan.attributes) {
    const value = attributes[key];
    if (
      !Object.hasOwn(attributes, key) ||
      !(Array.isArray(value) ? limit === 8 : typeof value === 'string' && limit === 256)
    )
      throw new Error('GRAPH_SEARCH_PROJECTION_PLAN_INVALID');
    if (Array.isArray(value)) attributes[key] = value.slice(0, limit);
    else if (typeof value === 'string') attributes[key] = value.slice(0, limit);
    else throw new Error('GRAPH_SEARCH_PROJECTION_PLAN_INVALID');
  }
  return {
    ...entity,
    identity: { ...entity.identity, aliases: entity.identity.aliases.slice(0, plan.aliasCount) },
    attributes,
    proofIds: decodePositions(proofPositions, entity.proofIds),
  };
}

/**
 * Produces a bounded, proof-carrying retrieval payload for agents and MCP
 * clients. This deliberately does not return the entire graph.
 */
export function searchKnowledgeGraph(
  graph: WorkspaceKnowledgeGraph,
  options: WorkspaceKnowledgeSearchOptions
): WorkspaceKnowledgeSearchResult {
  if (options.projectId)
    options = { ...options, projectId: resolveGraphProjectScopeId(graph, options.projectId) };
  const index = queryIndex(graph);
  const cacheable = QUERY_INDEX_CACHE.get(graph) === index;
  const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 12), 100));
  const relationsPerEntity = Math.max(0, Math.min(Math.trunc(options.relationsPerEntity ?? 4), 20));
  const searchState = searchIndexOwnerState(graph, cacheable, options.projectId, options.kind);
  const requestedMinimumTermMatches =
    options.minimumTermMatches === undefined
      ? null
      : Number.isNaN(options.minimumTermMatches)
        ? 'invalid'
        : Math.max(1, Math.trunc(options.minimumTermMatches));
  const scoreRequest = {
    operation: 'workspace-search-index-score',
    ownerKey: searchState.ownerKey,
    rawQuery: options.query,
    projectId: options.projectId ?? null,
    minimumTermMatches: requestedMinimumTermMatches,
    limit,
  };
  let scored = executeWorkspaceAlgorithm(scoreRequest) as {
    ready: boolean;
    broadArchitectureIntent: boolean;
    totalMatches: number;
    positions: number[];
  };
  let eligibleEntities = searchState.eligibleEntities;
  let eligiblePositions = searchState.eligiblePositions;
  if (!scored.ready) {
    eligiblePositions = selectedEntityPositions(index, options.projectId, options.kind);
    eligibleEntities = decodePositions(eligiblePositions, graph.entities);
    const documents = function* () {
      for (const entity of eligibleEntities ?? [])
        yield {
          id: entity.id,
          kind: entity.kind,
          projectId: entity.projectId ?? '',
          language: entityLanguage(entity),
          attributes: Object.entries(entity.attributes),
          label: entity.label,
          identity: entity.identity.key,
          aliases: entity.identity.aliases,
        };
    };
    const opened = openWorkspaceSearchIndex(
      searchState.ownerKey,
      eligibleEntities.length,
      documents()
    ) as { ready: boolean; documentCount: number };
    if (!opened.ready || opened.documentCount !== eligibleEntities.length)
      throw new Error('GRAPH_SEARCH_INDEX_OPEN_RESPONSE');
    if (cacheable) {
      searchState.eligibleEntities = eligibleEntities;
      searchState.eligiblePositions = eligiblePositions;
    }
    scored = executeWorkspaceAlgorithm(scoreRequest) as {
      ready: boolean;
      broadArchitectureIntent: boolean;
      totalMatches: number;
      positions: number[];
    };
  }
  if (!scored.ready) throw new Error('GRAPH_SEARCH_INDEX_STALE');
  if (typeof scored.broadArchitectureIntent !== 'boolean')
    throw new Error('GRAPH_SEARCH_SCORE_INTENT_INVALID');
  if (
    !Number.isInteger(scored.totalMatches) ||
    scored.totalMatches < 0 ||
    !Array.isArray(scored.positions) ||
    scored.positions.length > limit ||
    !eligibleEntities ||
    !eligiblePositions
  )
    throw new Error('GRAPH_SEARCH_SCORE_RESULT_INVALID');
  const searchEntities = eligibleEntities;
  const searchPositions = eligiblePositions;
  const seenPositions = new Set<number>();
  const matchedEntities = scored.positions.map((position) => {
    if (
      !Number.isInteger(position) ||
      position < 0 ||
      position >= searchEntities.length ||
      seenPositions.has(position)
    )
      throw new Error('GRAPH_SEARCH_SCORE_POSITION_INVALID');
    seenPositions.add(position);
    return searchEntities[position];
  });
  const agentProjection = options.projection === 'agent';
  const relationPlan = selectNative(index, {
    query: 'relations',
    project: optionalHandle(index, options.projectId),
    selected: scored.positions.map((position) => searchPositions[position]),
    perOwner: relationsPerEntity,
    agent: agentProjection,
    fileKind: index.handles.get('file') ?? null,
    ...(agentProjection
      ? {
          projectionInputs: matchedEntities.map((entity) => ({
            aliasCount: entity.identity.aliases.length,
            attributes: Object.entries(entity.attributes),
          })),
        }
      : {}),
  });
  const relationSources = decodePositions(relationPlan.positions, graph.relations);
  const relatedEntities = decodePositions(relationPlan.relatedPositions, graph.entities).map(
    ({ id, kind, label, projectId }) => ({ id, kind, label, ...(projectId ? { projectId } : {}) })
  );
  const proofs = decodePositions(relationPlan.proofPositions, graph.proofs);
  const nativeOmitted = relationPlan.omitted as Omit<
    WorkspaceKnowledgeSearchBudget['omitted'],
    'entities'
  >;
  if (
    !nativeOmitted ||
    Object.values(nativeOmitted).some((count) => !Number.isSafeInteger(count) || count < 0)
  )
    throw new Error('GRAPH_SEARCH_PROJECTION_PLAN_INVALID');
  const omitted: WorkspaceKnowledgeSearchBudget['omitted'] = {
    entities: scored.totalMatches - matchedEntities.length,
    ...nativeOmitted,
  };
  const entityPlans = relationPlan.entityPlans as NativeAgentEntityPlan[];
  const entityProofs = relationPlan.entityProofPositions as unknown[];
  const relationProofs = relationPlan.relationProofPositions as unknown[];
  if (
    agentProjection &&
    (!Array.isArray(entityPlans) ||
      entityPlans.length !== matchedEntities.length ||
      !Array.isArray(entityProofs) ||
      entityProofs.length !== matchedEntities.length ||
      !Array.isArray(relationProofs) ||
      relationProofs.length !== relationSources.length)
  )
    throw new Error('GRAPH_SEARCH_PROJECTION_PLAN_INVALID');
  const entities = agentProjection
    ? matchedEntities.map((entity, position) =>
        projectAgentEntity(entity, entityProofs[position], entityPlans[position])
      )
    : matchedEntities;
  const relations = agentProjection
    ? relationSources.map((relation, position) => ({
        ...relation,
        proofIds: decodePositions(relationProofs[position], relation.proofIds),
      }))
    : relationSources;
  return {
    schemaVersion: WORKSPACE_KNOWLEDGE_SEARCH_SCHEMA_VERSION,
    graphSourceHash: graph.source.hash,
    query: options.query,
    kind: options.kind ?? null,
    ...(options.projectId ? { projectId: options.projectId } : {}),
    limit,
    totalMatches: scored.totalMatches,
    truncated:
      scored.totalMatches > entities.length ||
      (agentProjection && Object.values(omitted).some((count) => count > 0)),
    entities,
    relatedEntities,
    relations,
    proofs,
    ...(agentProjection
      ? {
          budget: {
            mode: 'agent' as const,
            limits: { ...AGENT_SEARCH_LIMITS },
            omitted,
          },
        }
      : {}),
  };
}
