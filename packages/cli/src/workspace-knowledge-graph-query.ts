import type {
  WorkspaceKnowledgeEntity,
  WorkspaceKnowledgeEntityKind,
  WorkspaceKnowledgeGraph,
  WorkspaceKnowledgeProof,
  WorkspaceKnowledgeRelation,
} from './contracts/workspace-knowledge-graph-contract.js';
import path from 'node:path';

export const WORKSPACE_KNOWLEDGE_SEARCH_SCHEMA_VERSION = 'workspace-knowledge-search.v1' as const;

export type WorkspaceKnowledgeResolvedTarget =
  | { found: true; targetType: 'entity'; entity: WorkspaceKnowledgeEntity }
  | { found: true; targetType: 'relation'; relation: WorkspaceKnowledgeRelation }
  | { found: false; query: string; candidates: string[] };

function normalized(value: string): string {
  return value.normalize('NFC').trim().toLowerCase();
}

type WorkspaceKnowledgeQueryIndex = {
  entitiesById: Map<string, WorkspaceKnowledgeEntity>;
  relationsById: Map<string, WorkspaceKnowledgeRelation>;
  entitiesByAlias: Map<string, WorkspaceKnowledgeEntity[]>;
  proofsById: Map<string, WorkspaceKnowledgeProof>;
  adjacency: Map<string, WorkspaceKnowledgePathHop[]>;
  projectScopes: Map<string, Set<string>>;
  projectRoots: Array<{ id: string; path: string }>;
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
  const index = {
    entitiesById,
    relationsById,
    entitiesByAlias,
    proofsById,
    adjacency,
    projectScopes: new Map<string, Set<string>>(),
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
  QUERY_INDEX_CACHE.set(graph, index);
  return index;
}

function projectBoundEntityIds(graph: WorkspaceKnowledgeGraph, projectId: string): Set<string> {
  const index = queryIndex(graph);
  const cached = index.projectScopes.get(projectId);
  if (cached) return cached;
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
  index.projectScopes.set(projectId, scoped);
  return scoped;
}

export function entityMatchesProjectScope(
  graph: WorkspaceKnowledgeGraph,
  entity: WorkspaceKnowledgeEntity,
  projectId?: string
): boolean {
  if (!projectId) return true;
  if (entity.projectId === projectId) return true;
  if (entity.projectId !== undefined) return false;
  return projectBoundEntityIds(graph, projectId).has(entity.id);
}

/** Workspace-level evidence is shared; another project's source proof is not. */
export function knowledgeProofMatchesProjectScope(
  graph: WorkspaceKnowledgeGraph,
  proof: WorkspaceKnowledgeProof,
  projectId?: string
): boolean {
  if (!projectId) return true;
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
  const index = queryIndex(graph);
  const exactRelation = index.relationsById.get(query);
  if (
    exactRelation &&
    (!projectId ||
      [exactRelation.from, exactRelation.to].some((id) => {
        const entity = index.entitiesById.get(id);
        return entity && entityMatchesProjectScope(graph, entity, projectId);
      }))
  )
    return { found: true, targetType: 'relation', relation: exactRelation };
  const needle = normalized(query);
  const matches = (index.entitiesByAlias.get(needle) ?? []).filter((entity) =>
    entityMatchesProjectScope(graph, entity, projectId)
  );
  if (matches.length === 1) return { found: true, targetType: 'entity', entity: matches[0] };
  return {
    found: false,
    query,
    candidates: matches.map((entity) => entity.id).sort(),
  };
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
  const resolved = resolveKnowledgeTarget(graph, query, projectId);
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
      .map((id) => queryIndex(graph).proofsById.get(id))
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

export type ProjectRouteRelationAnchor = { id: string; artifact: string; terms: string[] };

/** Use one hop of already indexed evidence, never an unbounded search or a foreign path. */
export function projectRouteRelationHint(
  graph: WorkspaceKnowledgeGraph,
  project: string,
  seeds: ProjectRouteRelationAnchor[],
  options: { allowImportHint: boolean }
): ProjectRouteRelationHint | undefined {
  const index = queryIndex(graph);
  const seedPaths = new Set(seeds.map((seed) => seed.artifact));
  const candidates = new Map<
    string,
    ProjectRouteRelationHint & { sources: Set<string>; call: boolean }
  >();
  for (const seed of seeds.slice(0, 4)) {
    const file = index.entitiesByAlias
      .get(normalized(seed.artifact))
      ?.find(
        (entity) =>
          entity.projectId === project &&
          entity.kind === 'file' &&
          entity.attributes.artifact === seed.artifact
      );
    const anchor = file ?? index.entitiesById.get(seed.id);
    if (anchor?.projectId !== project) continue;
    const edges = index.adjacency.get(anchor.id) ?? [];
    const subjects = options.allowImportHint
      ? []
      : searchQualifiers(seed.terms).filter((term) => !TASK_WORKFLOW_TERMS.has(term));
    for (const edge of edges.slice(0, 96)) {
      const { kind } = edge;
      if (kind !== 'imports' && kind !== 'calls' && kind !== 'tests') continue;
      if (kind === 'imports' && !options.allowImportHint) continue;
      if (kind !== 'tests' && edge.direction !== 'forward') continue;
      const relation = index.relationsById.get(edge.relationId);
      if (
        !relation ||
        relation.confidence === 'low' ||
        relation.trust === 'ambiguous' ||
        relation.derivation === 'inferred'
      )
        continue;
      const proofOfEdge = edge.proofIds.some((id) => {
        const proof = index.proofsById.get(id);
        return (
          proof?.freshness === 'fresh' && knowledgeProofMatchesProjectScope(graph, proof, project)
        );
      });
      if (!proofOfEdge) continue;
      const other = index.entitiesById.get(edge.direction === 'forward' ? edge.to : edge.from);
      if (other?.projectId !== project || !['file', 'symbol', 'test-suite'].includes(other.kind))
        continue;
      const proof = other.proofIds
        .map((id) => index.proofsById.get(id))
        .find(
          (entry) =>
            entry?.freshness === 'fresh' && knowledgeProofMatchesProjectScope(graph, entry, project)
        );
      if (!proof || seedPaths.has(proof.artifact)) continue;
      // Displacing a direct match requires calls to the same target from
      // independently matched files that share a task subject.
      const keys =
        kind === 'calls' && !options.allowImportHint
          ? subjects.map((subject) => `${other.id}\0${subject}`)
          : [proof.artifact];
      for (const key of keys) {
        const previous = candidates.get(key);
        const sources = previous?.sources ?? new Set<string>();
        sources.add(seed.artifact);
        if (!previous || kind === 'tests' || (kind === 'calls' && previous.kind !== 'tests')) {
          candidates.set(key, {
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
  }
  // Shared imports fill spare slots. A full route can prioritize a corroborated
  // call or a direct test relation.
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
  const from = resolveKnowledgeTarget(graph, fromQuery, projectId);
  const to = resolveKnowledgeTarget(graph, toQuery, projectId);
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
  const index = queryIndex(graph);
  const queue = [from.entity.id];
  const previous = new Map<string, WorkspaceKnowledgePathHop>();
  const visited = new Set(queue);
  let head = 0;
  while (head < queue.length && !visited.has(to.entity.id)) {
    const current = queue[head++];
    for (const hop of index.adjacency.get(current) ?? []) {
      if (visited.has(hop.to)) continue;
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

export function queryKnowledgeEntities(
  graph: WorkspaceKnowledgeGraph,
  kind?: string,
  projectId?: string
): WorkspaceKnowledgeEntity[] {
  return graph.entities
    .filter(
      (entity) =>
        (!kind || entity.kind === (kind as WorkspaceKnowledgeEntityKind)) &&
        entityMatchesProjectScope(graph, entity, projectId)
    )
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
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
  /** Match source files using their indexed definitions within a scoped task route. */
  matchFileSymbols?: boolean;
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

function agentProofIds(items: Array<{ proofIds: string[] }>): string[] {
  const selected: string[] = [];
  const seen = new Set<string>();
  for (
    let offset = 0;
    offset < AGENT_SEARCH_LIMITS.proofIdsPerItem && selected.length < AGENT_SEARCH_LIMITS.proofs;
    offset += 1
  ) {
    for (const item of items) {
      const proofId = item.proofIds[offset];
      if (!proofId || seen.has(proofId)) continue;
      seen.add(proofId);
      selected.push(proofId);
      if (selected.length >= AGENT_SEARCH_LIMITS.proofs) break;
    }
  }
  return selected;
}

function projectAgentEntity(
  entity: WorkspaceKnowledgeEntity,
  includedProofIds: ReadonlySet<string>,
  omitted: WorkspaceKnowledgeSearchBudget['omitted'],
  queryTerms: string[]
): WorkspaceKnowledgeEntity {
  const aliases = entity.identity.aliases.slice(0, AGENT_SEARCH_LIMITS.aliasesPerEntity);
  omitted.aliases += entity.identity.aliases.length - aliases.length;
  const attributes = Object.fromEntries(
    Object.entries(entity.attributes).map(([key, value]) => {
      if (Array.isArray(value)) {
        const relevant =
          key === 'referencedIdentifiers'
            ? value.filter((identifier) => {
                const tokens = new Set(searchTokens(String(identifier)));
                return queryTerms.some((term) => containsTokenOrPrefix(tokens, term));
              })
            : value;
        const bounded = relevant.slice(0, AGENT_SEARCH_LIMITS.attributeArrayItems);
        omitted.attributeValues += value.length - bounded.length;
        return [key, bounded];
      }
      if (
        typeof value === 'string' &&
        value.length > AGENT_SEARCH_LIMITS.attributeStringCharacters
      ) {
        omitted.attributeValues += 1;
        return [key, value.slice(0, AGENT_SEARCH_LIMITS.attributeStringCharacters)];
      }
      return [key, value];
    })
  ) as WorkspaceKnowledgeEntity['attributes'];
  const proofIds = entity.proofIds
    .filter((proofId) => includedProofIds.has(proofId))
    .slice(0, AGENT_SEARCH_LIMITS.proofIdsPerItem);
  omitted.proofReferences += entity.proofIds.length - proofIds.length;
  return {
    ...entity,
    identity: { ...entity.identity, aliases },
    attributes,
    proofIds,
  };
}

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
  'any',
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
  'other',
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

type SearchDocument = {
  entity: WorkspaceKnowledgeEntity;
  label: string;
  identity: string;
  aliases: string[];
  haystack: string;
  labelTokens: Set<string>;
  identityTokens: Set<string>;
  aliasTokens: Set<string>;
  allTokens: Set<string>;
};

type FileSymbolEvidence = { graph: WorkspaceKnowledgeGraph; terms: string[] };

function searchDocument(
  entity: WorkspaceKnowledgeEntity,
  fileEvidence?: FileSymbolEvidence
): SearchDocument {
  const label = normalized(entity.label);
  const identity = normalized(entity.identity.key);
  const aliases = entity.identity.aliases.map(normalized);
  const sourceText = searchableEntityText(entity);
  const haystack = normalized(sourceText);
  const labelTokens = new Set(searchTokens(entity.label));
  const identityTokens = new Set(searchTokens(entity.identity.key));
  const aliasTokens = new Set(entity.identity.aliases.flatMap(searchTokens));
  if (
    fileEvidence &&
    fileEvidence.terms.length >= 2 &&
    entity.kind === 'file' &&
    entity.projectId &&
    typeof entity.attributes.artifact === 'string'
  ) {
    const index = queryIndex(fileEvidence.graph);
    const symbolTokens = new Set<string>();
    for (const edge of index.adjacency.get(entity.id) ?? []) {
      if (edge.direction !== 'forward' || edge.kind !== 'defines') continue;
      const symbol = index.entitiesById.get(edge.to);
      if (symbol?.kind !== 'symbol' || symbol.projectId !== entity.projectId) continue;
      if (
        !edge.proofIds.some((id) => {
          const proof = index.proofsById.get(id);
          return proof?.freshness === 'fresh' && proof.artifact === entity.attributes.artifact;
        })
      )
        continue;
      for (const token of searchTokens(symbol.label)) symbolTokens.add(token);
    }
    const fileTokens = new Set([
      ...labelTokens,
      ...identityTokens,
      ...aliasTokens,
      ...symbolTokens,
    ]);
    if (matchedSearchTerms(fileTokens, fileEvidence.terms) >= 2) {
      for (const token of symbolTokens) identityTokens.add(token);
    }
  }
  return {
    entity,
    label,
    identity,
    aliases,
    haystack,
    // Preserve the original casing until tokenization so identifiers such as
    // CopilotClient remain searchable as both "copilot" and "client".
    labelTokens,
    identityTokens,
    aliasTokens,
    allTokens: new Set([
      ...searchTokens(sourceText),
      ...labelTokens,
      ...identityTokens,
      ...aliasTokens,
    ]),
  };
}

function matchesSearchPrefix(token: string, term: string): boolean {
  // Short prefixes are too ambiguous for architecture retrieval (for example
  // `auth` versus `author`). Short canonical forms still match exact tokens.
  return term.length >= 5 && token.startsWith(term);
}

function containsTokenOrPrefix(tokens: ReadonlySet<string>, term: string): boolean {
  return tokens.has(term) || [...tokens].some((token) => matchesSearchPrefix(token, term));
}

function documentMatchesTerm(document: SearchDocument, term: string): boolean {
  return (
    containsTokenOrPrefix(document.labelTokens, term) ||
    containsTokenOrPrefix(document.identityTokens, term) ||
    containsTokenOrPrefix(document.aliasTokens, term) ||
    containsTokenOrPrefix(document.allTokens, term)
  );
}

/** Lexical explanation only; it is not a semantic implementation/test binding. */
export function knowledgeSearchMatchTerms(
  entity: WorkspaceKnowledgeEntity,
  query: string,
  fileGraph?: WorkspaceKnowledgeGraph
): string[] {
  let fileEvidence: FileSymbolEvidence | undefined;
  if (fileGraph && entity.kind === 'file') {
    const projectTerms = new Set(searchTokens(entity.projectId ?? ''));
    const subject = knowledgeSearchSubjectTerms(query).filter((term) => !projectTerms.has(term));
    fileEvidence = { graph: fileGraph, terms: searchQualifiers(subject, query) };
  }
  const document = searchDocument(entity, fileEvidence);
  return [...new Set(searchTokens(query))].filter(
    (term) => !NATURAL_LANGUAGE_STOPWORDS.has(term) && documentMatchesTerm(document, term)
  );
}

// Workflow words in a long end-user task should not outweigh its subject.
// Short queries still retain these words (for example "test runner").
const TASK_WORKFLOW_TERMS = new Set([
  'add',
  'check',
  'checks',
  'default',
  'enable',
  'enabled',
  'exclude',
  'excluding',
  'fix',
  'include',
  'maintain',
  'maintaining',
  'please',
  'preserve',
  'preserving',
  'regression',
  'run',
  'test',
  'verify',
]);

export function knowledgeSearchSubjectTerms(query: string): string[] {
  const terms = searchTokens(query).filter((term) => !NATURAL_LANGUAGE_STOPWORDS.has(term));
  const subject = terms.filter((term) => !TASK_WORKFLOW_TERMS.has(term));
  return terms.length >= 10 && subject.length >= 2 ? subject : terms;
}

function searchScore(
  document: SearchDocument,
  query: string,
  terms: string[],
  inverseDocumentFrequency: ReadonlyMap<string, number>
): number {
  const { label, identity, aliases, haystack } = document;
  let score = 0;
  // Exact canonical/alias resolution must remain stronger than every intent
  // boost combined; otherwise a broad entity kind can displace the entity the
  // caller named verbatim.
  if (label === query || identity === query || aliases.includes(query)) score += 10_000;
  if (label.startsWith(query) || identity.startsWith(query)) score += 250;
  if (haystack.includes(query)) score += 100;
  let matchedTerms = 0;
  for (const term of terms) {
    const weight = inverseDocumentFrequency.get(term) ?? 1;
    const labelMatch = containsTokenOrPrefix(document.labelTokens, term);
    const identityMatch = containsTokenOrPrefix(document.identityTokens, term);
    const aliasMatch = containsTokenOrPrefix(document.aliasTokens, term);
    const anyMatch = documentMatchesTerm(document, term);
    if (anyMatch) matchedTerms += 1;
    if (label === term) score += 80 * weight;
    else if (labelMatch) score += 36 * weight;
    if (identityMatch) score += 24 * weight;
    if (aliasMatch) score += 20 * weight;
    if (anyMatch) score += 10 * weight;
  }
  if (terms.length > 0) score += (matchedTerms / terms.length) * 120;
  return score;
}

function generatedOrVendoredPenalty(
  entity: WorkspaceKnowledgeEntity,
  terms: ReadonlySet<string>
): number {
  const explicitGeneratedIntent = [
    'build',
    'compiled',
    'dist',
    'generated',
    'fixture',
    'fixtures',
    'testdata',
    'target',
    'third',
    'vendor',
    'vendored',
  ].some((term) => terms.has(term));
  if (explicitGeneratedIntent) return 0;
  if (entity.attributes.generated === true) return 5_000;
  const artifact = typeof entity.attributes.artifact === 'string' ? entity.attributes.artifact : '';
  const location = `${entity.label}/${entity.identity.key}/${artifact}`.toLowerCase();
  return /(?:^|\/)(?:__fixtures__|__testfixtures__|build|compiled|dist|fixture|fixtures|generated|node_modules|target|testdata|third_party|vendor)(?:\/|$)/u.test(
    location
  )
    ? 5_000
    : 0;
}

function matchedSearchTerms(tokens: ReadonlySet<string>, terms: string[]): number {
  // Count distinct document concepts rather than query aliases that happen to
  // hit the same token. For example, camel-case expansion yields both
  // "typescript" and "type"; those must not satisfy a two-term threshold by
  // matching the single document token "typescript" twice.
  const matchedDocumentTokens = new Set<string>();
  for (const term of terms) {
    const exact = tokens.has(term) ? term : undefined;
    const prefix =
      exact === undefined && term.length >= 3
        ? [...tokens].find(
            (token) => matchesSearchPrefix(token, term) && !matchedDocumentTokens.has(token)
          )
        : undefined;
    const token = exact ?? prefix;
    if (token && !matchedDocumentTokens.has(token)) matchedDocumentTokens.add(token);
  }
  return matchedDocumentTokens.size;
}

function matchedIdentityTerms(document: SearchDocument, terms: string[]): number {
  const identityTokens = new Set([
    ...document.labelTokens,
    ...document.identityTokens,
    ...document.aliasTokens,
  ]);
  return matchedSearchTerms(identityTokens, terms);
}

const LANGUAGE_QUERY_TERMS = new Map<string, string>([
  ['c', 'c'],
  ['clojure', 'clojure'],
  ['cplusplus', 'cpp'],
  ['cpp', 'cpp'],
  ['typescript', 'typescript'],
  ['ts', 'typescript'],
  ['javascript', 'javascript'],
  ['js', 'javascript'],
  ['nodejs', 'javascript'],
  ['python', 'python'],
  ['py', 'python'],
  ['go', 'go'],
  ['golang', 'go'],
  ['csharp', 'csharp'],
  ['ada', 'ada'],
  ['assembly', 'assembly'],
  ['asm', 'assembly'],
  ['cuda', 'cuda'],
  ['dotnet', 'csharp'],
  ['dart', 'dart'],
  ['elixir', 'elixir'],
  ['fsharp', 'fsharp'],
  ['fortran', 'fortran'],
  ['java', 'java'],
  ['kotlin', 'kotlin'],
  ['hlsl', 'hlsl'],
  ['llvmir', 'llvm-ir'],
  ['mlir', 'mlir'],
  ['lua', 'lua'],
  ['php', 'php'],
  ['r', 'r'],
  ['ruby', 'ruby'],
  ['rust', 'rust'],
  ['tablegen', 'tablegen'],
  ['scala', 'scala'],
  ['svelte', 'svelte'],
  ['swift', 'swift'],
  ['vue', 'vue'],
]);

const AMBIGUOUS_LANGUAGE_TERMS = new Set([
  'ada',
  'assembly',
  'c',
  'dart',
  'go',
  'js',
  'py',
  'r',
  'rust',
  'swift',
  'ts',
]);

function namesLanguage(query: string, term: string): boolean {
  if (query.trim().toLowerCase() === term) return true;
  const context = new RegExp(
    `(?:\\b(?:in|using|written in)\\s+${term}\\b|\\b${term}\\s+(?:code|language|source|files?|tests?|modules?|packages?|compiler|runtime|sdk|implementation|api|router|parser|server|backend|bindings?)\\b|\\b\\w+\\.${term}\\b)`,
    'iu'
  );
  return context.test(query);
}

function requestedLanguages(terms: Set<string>): Set<string> {
  const languages = new Set(
    [...terms]
      .map((term) => LANGUAGE_QUERY_TERMS.get(term))
      .filter((language): language is string => Boolean(language))
  );
  // Node.js repositories commonly author their runtime source in TypeScript.
  // Treat an explicit Node.js/NodeJS phrase as a runtime family facet instead
  // of filtering the graph down to JavaScript-only entities. Requiring either
  // the compact `nodejs` token or the `node` + `js` pair avoids interpreting a
  // generic graph "node" query as a language constraint.
  const explicitNodeRuntime = terms.has('nodejs') || (terms.has('node') && terms.has('js'));
  if (explicitNodeRuntime) {
    languages.add('javascript');
    languages.add('typescript');
  }
  return languages;
}

function requestedLanguageTerms(terms: string[], query?: string): Set<string> {
  const languageTerms = new Set(
    terms.filter(
      (term) =>
        LANGUAGE_QUERY_TERMS.has(term) &&
        (!query || !AMBIGUOUS_LANGUAGE_TERMS.has(term) || namesLanguage(query, term))
    )
  );
  const explicitNodeRuntime =
    terms.includes('nodejs') || (terms.includes('node') && terms.includes('js'));
  if (explicitNodeRuntime) {
    languageTerms.add('node');
    languageTerms.add('js');
    languageTerms.add('nodejs');
  }
  return languageTerms;
}

function entityLanguage(entity: WorkspaceKnowledgeEntity): string | null {
  const language = entity.attributes.language;
  return typeof language === 'string' ? normalized(language) : null;
}

const LANGUAGE_AFFINITY_KINDS = new Set<WorkspaceKnowledgeEntityKind>([
  'api',
  'endpoint',
  'module',
  'package',
  'service',
]);

function inferredLanguageAffinity(
  document: SearchDocument,
  supportingIndex: Map<string | undefined, Map<string, SearchDocument[]>>,
  languages: ReadonlySet<string>
): number {
  if (languages.size === 0 || !LANGUAGE_AFFINITY_KINDS.has(document.entity.kind)) return 0;
  const subjectTerms = [...document.labelTokens].filter(
    (term) => term.length >= 2 && !isGenericQueryTerm(term)
  );
  if (subjectTerms.length === 0) return 0;
  const byTerm = supportingIndex.get(document.entity.projectId);
  const lists = subjectTerms.map((term) => byTerm?.get(term) ?? []);
  const smallest = lists.reduce((left, right) => (left.length <= right.length ? left : right));
  let count = 0;
  for (const candidate of smallest) {
    if (subjectTerms.every((term) => candidate.allTokens.has(term)) && ++count === 10) break;
  }
  return count > 0 ? 600 + count * 10 : 0;
}

function projectOverviewScore(entity: WorkspaceKnowledgeEntity): number {
  const priorities: Partial<Record<WorkspaceKnowledgeEntityKind, number>> = {
    project: 1_000,
    service: 900,
    api: 900,
    package: 850,
    endpoint: 800,
    container: 700,
    deployment: 700,
    environment: 650,
    pipeline: 600,
    'test-suite': 550,
    owner: 500,
    decision: 450,
    document: 400,
  };
  return priorities[entity.kind] ?? 0;
}

const ARCHITECTURE_INTENT_QUERY_TERMS = new Set([
  'language',
  'languages',
  'binding',
  'bindings',
  'bridge',
  'bridges',
  'build',
  'dependency',
  'dependencies',
  'depends',
  'core',
  'runtime',
  'owner',
  'owners',
  'ownership',
  'maintainer',
  'ci',
  'pipeline',
  'pipelines',
  'workflow',
  'deploy',
  'deployment',
  'infrastructure',
  'container',
  'doc',
  'docs',
  'document',
  'documentation',
  'service',
  'services',
  'api',
  'endpoint',
  'endpoints',
  'route',
  'routes',
  'rpc',
  'schema',
  'schemas',
  'message',
  'protobuf',
  'proto',
  'contract',
]);

// These words describe a relationship or a broad software surface rather than
// the named subject of a query. Keep them searchable, but do not let a result
// matching only these terms consume a bounded retrieval slot when the graph
// contains evidence for a distinguishing subject such as a product, subsystem,
// protocol, or domain name.
const GENERIC_RELATION_QUERY_TERMS = new Set([
  'app',
  'application',
  'applications',
  'call',
  'calls',
  'code',
  'communicate',
  'communication',
  'connect',
  'define',
  'defined',
  'expose',
  'exposed',
  'handle',
  'handled',
  'implement',
  'implementation',
  'integrate',
  'integration',
  'interact',
  'interaction',
  'project',
  'provide',
  'provided',
  'sdk',
  'system',
  'use',
  'used',
  'uses',
  'using',
]);

function isGenericQueryTerm(term: string): boolean {
  return ARCHITECTURE_INTENT_QUERY_TERMS.has(term) || GENERIC_RELATION_QUERY_TERMS.has(term);
}

function searchQualifiers(terms: string[], query?: string): string[] {
  const languages = requestedLanguageTerms(terms, query);
  return terms.filter((term) => !languages.has(term) && !isGenericQueryTerm(term));
}

function architectureIntentScore(
  entity: WorkspaceKnowledgeEntity,
  terms: ReadonlySet<string>
): number {
  const hasLanguageIntent = terms.has('language') || terms.has('languages');
  const hasBindingIntent =
    terms.has('binding') || terms.has('bindings') || terms.has('bridge') || terms.has('bridges');
  const hasDependencyIntent =
    terms.has('dependency') || terms.has('dependencies') || terms.has('depends');
  const hasCoreIntent = terms.has('core') || terms.has('runtime');
  const hasOwnershipIntent =
    terms.has('owner') || terms.has('owners') || terms.has('ownership') || terms.has('maintainer');
  const hasCiIntent =
    terms.has('ci') || terms.has('pipeline') || terms.has('pipelines') || terms.has('workflow');
  const hasDeploymentIntent =
    terms.has('deploy') ||
    terms.has('deployment') ||
    terms.has('infrastructure') ||
    terms.has('container');
  const hasDocumentationIntent =
    terms.has('doc') || terms.has('docs') || terms.has('document') || terms.has('documentation');
  const hasServiceIntent =
    terms.has('service') || terms.has('services') || terms.has('api') || terms.has('rpc');
  const hasEndpointIntent =
    terms.has('endpoint') || terms.has('endpoints') || terms.has('route') || terms.has('routes');
  const hasSchemaIntent =
    terms.has('schema') ||
    terms.has('schemas') ||
    terms.has('message') ||
    terms.has('protobuf') ||
    terms.has('proto') ||
    terms.has('contract');
  const hasBuildIntent = terms.has('build');
  const mechanism =
    typeof entity.attributes.mechanism === 'string' ? normalized(entity.attributes.mechanism) : '';
  const specification =
    typeof entity.attributes.specification === 'string'
      ? normalized(entity.attributes.specification)
      : '';
  const label = normalized(entity.label);
  let score = 0;
  if (hasLanguageIntent && entity.kind === 'language') {
    const fileCount =
      typeof entity.attributes.fileCount === 'number' ? entity.attributes.fileCount : 0;
    score += 900 + Math.min(fileCount, 10_000) / 10;
  }
  if (hasBindingIntent && entity.kind === 'protocol') score += 800;
  if (hasDependencyIntent && entity.kind === 'package') score += 650;
  if (hasCoreIntent && entity.kind === 'package' && /(?:^|[_-])core(?:$|[_-])/u.test(label)) {
    score += 700;
  }
  if (hasCoreIntent && entity.kind === 'protocol' && mechanism.includes('core')) score += 300;
  if (hasOwnershipIntent && entity.kind === 'owner') score += 850;
  if (hasCiIntent && entity.kind === 'pipeline') score += 800;
  if (hasDeploymentIntent && ['deployment', 'container', 'environment'].includes(entity.kind)) {
    score += 775;
  }
  if (hasDocumentationIntent && ['document', 'decision'].includes(entity.kind)) score += 725;
  if (hasServiceIntent && ['api', 'endpoint', 'service'].includes(entity.kind)) score += 700;
  if (hasEndpointIntent && entity.kind === 'endpoint') score += 1_000;
  if (hasBuildIntent) {
    const artifact =
      typeof entity.attributes.artifact === 'string' ? entity.attributes.artifact : entity.label;
    const buildSurface = path.basename(artifact).toLowerCase();
    const lifecycleStage =
      typeof entity.attributes.stage === 'string' ? normalized(entity.attributes.stage) : '';
    if (entity.kind === 'lifecycle-stage' && lifecycleStage === 'build') {
      score += 1_100;
    } else if (
      entity.kind === 'file' &&
      /^(?:cargo\.toml|composer\.json|dockerfile(?:\..+)?|go\.mod|makefile|package\.json|pom\.xml|pyproject\.toml|requirements[^/]*\.txt)$/u.test(
        buildSurface
      )
    ) {
      score += 950;
    } else if (entity.kind === 'package' || entity.kind === 'container') {
      score += 700;
    }
  }
  if (
    hasSchemaIntent &&
    (entity.kind === 'schema' ||
      ((entity.kind === 'api' || entity.kind === 'protocol') &&
        (specification.includes('protobuf') || mechanism.includes('protobuf'))))
  ) {
    score += 750;
  }
  return score;
}

function hasBroadArchitectureIntent(terms: ReadonlySet<string>): boolean {
  const dimensions = [
    terms.has('language') || terms.has('languages'),
    terms.has('binding') || terms.has('bindings') || terms.has('bridge') || terms.has('bridges'),
    terms.has('dependency') || terms.has('dependencies') || terms.has('depends'),
    terms.has('core') || terms.has('runtime'),
    terms.has('owner') || terms.has('ownership') || terms.has('maintainer'),
    terms.has('ci') || terms.has('pipeline') || terms.has('workflow'),
    terms.has('deploy') || terms.has('deployment') || terms.has('infrastructure'),
    terms.has('doc') || terms.has('docs') || terms.has('documentation'),
    terms.has('service') || terms.has('api') || terms.has('rpc'),
    terms.has('endpoint') || terms.has('endpoints') || terms.has('route') || terms.has('routes'),
    terms.has('schema') || terms.has('protobuf') || terms.has('proto') || terms.has('contract'),
    terms.has('build'),
  ];
  return dimensions.filter(Boolean).length >= 3;
}

/**
 * Produces a bounded, proof-carrying retrieval payload for agents and MCP
 * clients. This deliberately does not return the entire graph.
 */
export function searchKnowledgeGraph(
  graph: WorkspaceKnowledgeGraph,
  options: WorkspaceKnowledgeSearchOptions
): WorkspaceKnowledgeSearchResult {
  const query = normalized(options.query);
  const namedSymbols = new Set(
    (options.query.match(/[\p{ID_Start}_][\p{ID_Continue}]*/gu) ?? [])
      .filter((name) => /\p{Ll}\p{Lu}|\p{L}_\p{L}/u.test(name))
      .map(normalized)
  );
  const rawTerms = knowledgeSearchSubjectTerms(options.query);
  const commandTokens = options.matchFileSymbols ? (query.match(/[\p{L}\p{N}_-]+/gu) ?? []) : [];
  const invokedNames = new Set(
    commandTokens.flatMap((token, index) =>
      token === normalized(options.projectId ?? '') && commandTokens[index + 1]
        ? [commandTokens[index + 1]]
        : []
    )
  );
  const scopeTerms = new Set(searchTokens(options.projectId ?? ''));
  const contentTerms = options.projectId
    ? rawTerms.filter((term) => !scopeTerms.has(term))
    : rawTerms;
  const scopeOnlyQuery = Boolean(
    options.projectId && rawTerms.length > 0 && contentTerms.length === 0
  );
  const meaningfulTerms = contentTerms.filter((term) => !NATURAL_LANGUAGE_STOPWORDS.has(term));
  const terms = meaningfulTerms.length > 0 ? meaningfulTerms : contentTerms;
  const languages = requestedLanguages(requestedLanguageTerms(terms, options.query));
  // A single named language (or an explicit Node.js runtime family) is a
  // useful source constraint. Multiple language mentions commonly describe a
  // cross-language topic instead, so they rank matching evidence without
  // hiding an implementation written in another language.
  const explicitNodeRuntime =
    terms.includes('nodejs') || (terms.includes('node') && terms.includes('js'));
  const hardLanguageConstraint = languages.size === 1 || explicitNodeRuntime;
  const termSet = new Set(terms);
  // Runtime/language words constrain the result set; they are not the subject
  // of the question. Excluding them from qualifier evidence prevents every
  // file under `nodejs/`, `python/`, or a similar language directory from
  // satisfying a query whose actual subject is, for example, session events.
  const qualifierTerms = searchQualifiers(terms, options.query);
  const broadArchitectureIntent = hasBroadArchitectureIntent(termSet);
  // Coordinated questions commonly name complementary graph subjects rather
  // than synonyms on one entity (for example, "Axum router and health
  // handler"). Allow each bounded result to satisfy one distinguishing
  // subject so the result set can carry the answer as a small evidence bundle.
  // Non-compound queries retain the stricter multi-term relevance threshold.
  const compoundSubjectQuery = qualifierTerms.length >= 2 && /\b(?:and|or)\b/iu.test(options.query);
  const defaultMinimumTermMatches = compoundSubjectQuery
    ? 1
    : terms.length <= 1
      ? terms.length
      : Math.min(2, Math.ceil(terms.length / 3));
  const minimumTermMatches =
    options.minimumTermMatches === undefined
      ? defaultMinimumTermMatches
      : Math.min(defaultMinimumTermMatches, Math.max(1, Math.trunc(options.minimumTermMatches)));
  const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 12), 100));
  const relationsPerEntity = Math.max(0, Math.min(Math.trunc(options.relationsPerEntity ?? 4), 20));
  const fileEvidence =
    options.matchFileSymbols && options.projectId ? { graph, terms: qualifierTerms } : undefined;
  const documents = graph.entities
    .filter(
      (entity) =>
        (!options.kind || entity.kind === options.kind) &&
        entityMatchesProjectScope(graph, entity, options.projectId)
    )
    .map((entity) => searchDocument(entity, fileEvidence));
  const inverseDocumentFrequency = new Map(
    terms.map((term) => {
      const documentFrequency = documents.filter((document) =>
        documentMatchesTerm(document, term)
      ).length;
      return [term, Math.log((documents.length + 1) / (documentFrequency + 1)) + 1] as const;
    })
  );
  // Exact token postings preserve affinity semantics without rescanning every
  // document for each untyped package/service. Scope is kept in the index key.
  const supportingIndex = new Map<string | undefined, Map<string, SearchDocument[]>>();
  if (languages.size > 0) {
    for (const document of documents) {
      const language = entityLanguage(document.entity);
      if (language === null || !languages.has(language)) continue;
      const byTerm =
        supportingIndex.get(document.entity.projectId) ?? new Map<string, SearchDocument[]>();
      for (const term of document.allTokens) {
        const matches = byTerm.get(term) ?? [];
        matches.push(document);
        byTerm.set(term, matches);
      }
      supportingIndex.set(document.entity.projectId, byTerm);
    }
  }
  const taskFallback = options.matchFileSymbols && options.projectId && minimumTermMatches > 1;
  const fallbackTerms = taskFallback ? qualifierTerms.filter((term) => term.length >= 5) : [];
  const eligible = documents
    .map((document) => {
      const namedDefinition = document.entity.kind === 'symbol' && namedSymbols.has(document.label);
      const artifact = document.entity.attributes.artifact;
      const commandFile =
        document.entity.kind === 'file' &&
        typeof artifact === 'string' &&
        invokedNames.has(path.posix.parse(normalized(artifact)).name);
      const exactSourceAnchor = Boolean(
        options.matchFileSymbols && (namedDefinition || commandFile)
      );
      const matchedTerms = matchedSearchTerms(document.allTokens, terms);
      const matchedQualifiers = matchedSearchTerms(document.allTokens, qualifierTerms);
      const matchedIdentityQualifiers = matchedIdentityTerms(document, qualifierTerms);
      const language = entityLanguage(document.entity);
      const languageBoost = language && languages.has(language) ? 400 : 0;
      const languageAffinity =
        language === null ? inferredLanguageAffinity(document, supportingIndex, languages) : 0;
      const rawIntentScore = architectureIntentScore(document.entity, termSet);
      // Intent boosts identify the requested entity class, but a generic word
      // such as "schema" must not outrank an entity matching the caller's
      // distinguishing phrase (for example "telemetry schema").
      const intentScore =
        qualifierTerms.length === 0 ||
        qualifierTerms.some((term) => documentMatchesTerm(document, term))
          ? rawIntentScore
          : 0;
      return {
        entity: document.entity,
        exactSourceAnchor,
        strongFileMatch:
          document.entity.kind === 'file' &&
          fallbackTerms.some((term) => document.identityTokens.has(term)),
        matchedTerms,
        matchedQualifiers,
        intentScore,
        languageAffinity,
        score: scopeOnlyQuery
          ? projectOverviewScore(document.entity)
          : searchScore(document, query, terms, inverseDocumentFrequency) +
            // Attribute-heavy files must not win simply by collecting more
            // incidental task vocabulary than a directly named source symbol.
            Math.min(matchedQualifiers, 4) * 150 +
            matchedIdentityQualifiers * 400 +
            languageBoost +
            languageAffinity +
            intentScore -
            generatedOrVendoredPenalty(document.entity, termSet) +
            // A literal identifier inside a longer task carries stronger
            // discovery intent than shared words from nearby modules.
            (namedDefinition || commandFile ? 4_000 : 0),
      };
    })
    .filter((entry) => {
      const language = entityLanguage(entry.entity);
      const explicitLanguageAnchor =
        language !== null && languages.has(language) && entry.entity.kind === 'language';
      return (
        (languages.size === 0 ||
          !hardLanguageConstraint ||
          (language !== null && languages.has(language)) ||
          entry.languageAffinity > 0) &&
        (query.length === 0 ||
          (entry.score > 0 &&
            (qualifierTerms.length === 0 ||
              entry.matchedQualifiers > 0 ||
              explicitLanguageAnchor ||
              entry.exactSourceAnchor)))
      );
    });
  let ranked = eligible.filter(
    (entry) =>
      query.length === 0 ||
      scopeOnlyQuery ||
      entry.exactSourceAnchor ||
      entry.matchedTerms >= minimumTermMatches ||
      (entry.intentScore > 0 && (broadArchitectureIntent || terms.length <= 2))
  );
  // Relax one lexical threshold only for indexed files in a scoped task.
  // Reuse scores and keep explicit language constraints and proof requirements.
  if (!ranked.length && taskFallback) {
    const index = queryIndex(graph);
    ranked = eligible.filter(
      ({ entity, strongFileMatch }) =>
        strongFileMatch &&
        entity.projectId === options.projectId &&
        entity.proofIds.some((id) => index.proofsById.get(id)?.freshness === 'fresh')
    );
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.entity.kind.localeCompare(b.entity.kind) ||
      a.entity.label.localeCompare(b.entity.label)
  );
  const selectionPool = broadArchitectureIntent
    ? (() => {
        const selected: typeof ranked = [];
        const deferred: typeof ranked = [];
        const perKind = new Map<WorkspaceKnowledgeEntityKind, number>();
        const selectedLabels = new Set<string>();
        for (const entry of ranked) {
          const count = perKind.get(entry.entity.kind) ?? 0;
          const label = normalized(entry.entity.label);
          if (count < 2 && !selectedLabels.has(label)) {
            selected.push(entry);
            perKind.set(entry.entity.kind, count + 1);
            selectedLabels.add(label);
          } else {
            deferred.push(entry);
          }
        }
        return [...selected, ...deferred];
      })()
    : ranked;
  const matchedEntities = selectionPool.slice(0, limit).map((entry) => entry.entity);
  const selectedIds = new Set(matchedEntities.map((entity) => entity.id));
  const relationCounts = new Map<string, number>();
  const relationCandidates = graph.relations.filter((relation) => {
    const selected = selectedIds.has(relation.from) || selectedIds.has(relation.to);
    if (!selected) return false;
    const owner = selectedIds.has(relation.from) ? relation.from : relation.to;
    const count = relationCounts.get(owner) ?? 0;
    if (count >= relationsPerEntity) return false;
    relationCounts.set(owner, count + 1);
    return true;
  });
  const agentProjection = options.projection === 'agent';
  const relationSources = agentProjection
    ? relationCandidates.slice(0, AGENT_SEARCH_LIMITS.relations)
    : relationCandidates;
  const index = queryIndex(graph);
  const relatedIds = new Set(
    relationSources
      .flatMap((relation) => [relation.from, relation.to])
      .filter((id) => !selectedIds.has(id))
  );
  const allRelatedEntities = [...relatedIds]
    .map((id) => index.entitiesById.get(id))
    .filter((entity): entity is WorkspaceKnowledgeEntity => Boolean(entity))
    .map(({ id, kind, label, projectId }) => ({
      id,
      kind,
      label,
      ...(projectId ? { projectId } : {}),
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
  const relatedEntities = agentProjection
    ? allRelatedEntities.slice(0, AGENT_SEARCH_LIMITS.relatedEntities)
    : allRelatedEntities;
  const allProofIds = new Set([
    ...matchedEntities.flatMap((entity) => entity.proofIds),
    ...relationSources.flatMap((relation) => relation.proofIds),
  ]);
  const selectedAgentProofIds = agentProjection
    ? // Source/test paths must retain evidence even when high-ranked symbols or
      // import references consume most of the small proof budget.
      agentProofIds([
        ...matchedEntities.filter((entity) => entity.kind === 'file'),
        ...matchedEntities.filter((entity) => entity.kind !== 'file'),
        ...relationSources,
      ])
    : [...allProofIds];
  const includedProofIds = new Set(selectedAgentProofIds);
  const omitted: WorkspaceKnowledgeSearchBudget['omitted'] = {
    entities: ranked.length - matchedEntities.length,
    relations: relationCandidates.length - relationSources.length,
    relatedEntities: allRelatedEntities.length - relatedEntities.length,
    proofs: allProofIds.size - includedProofIds.size,
    proofReferences: 0,
    aliases: 0,
    attributeValues: 0,
  };
  const entities = agentProjection
    ? matchedEntities.map((entity) =>
        projectAgentEntity(entity, includedProofIds, omitted, qualifierTerms)
      )
    : matchedEntities;
  const relations = agentProjection
    ? relationSources.map((relation) => {
        const proofIds = relation.proofIds
          .filter((proofId) => includedProofIds.has(proofId))
          .slice(0, AGENT_SEARCH_LIMITS.proofIdsPerItem);
        omitted.proofReferences += relation.proofIds.length - proofIds.length;
        return { ...relation, proofIds };
      })
    : relationSources;
  const proofs = [...includedProofIds]
    .map((id) => index.proofsById.get(id))
    .filter((proof): proof is WorkspaceKnowledgeProof => Boolean(proof))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    schemaVersion: WORKSPACE_KNOWLEDGE_SEARCH_SCHEMA_VERSION,
    graphSourceHash: graph.source.hash,
    query: options.query,
    kind: options.kind ?? null,
    ...(options.projectId ? { projectId: options.projectId } : {}),
    limit,
    totalMatches: ranked.length,
    truncated:
      ranked.length > entities.length ||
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
