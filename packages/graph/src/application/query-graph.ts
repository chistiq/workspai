import type { WisContractReference, WisEvidenceReference } from '@workspai/shared/contracts';

import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { validateGraphBindingProfile, validateGraphQuery } from '../conformance/query.js';
import {
  GRAPH_EXECUTABLE_QUERY_STRATEGIES,
  GRAPH_QUERY_CONTRACT,
  GRAPH_QUERY_RESULT_CONTRACT,
  GRAPH_RETRIEVAL_PLAN_CONTRACT,
  type GraphBindingProfile,
  type GraphCanonicalGraph,
  type GraphDiagnostic,
  type GraphEdge,
  type GraphEntityReference,
  type GraphExecutableQueryStrategy,
  type GraphNormalizedQuery,
  type GraphOperationalRiskResult,
  type GraphPath,
  type GraphProofState,
  type GraphQuery,
  type GraphQueryBudget,
  type GraphQueryExecutionResult,
  type GraphQueryKind,
  type GraphQueryResult,
  type GraphRetrievalCandidate,
} from '../contracts/index.js';
import type { GraphDigestPort } from '../ports/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { traverseQueryNative, traverseQueryNativeResident } from './query-graph-native.js';
import { nativeQuerySnapshotForGraph } from './native-query-graph-binding.js';
import {
  lookupGraphQueryCache,
  publishGraphQueryCache,
  type GraphQueryCacheLookup,
  type GraphQueryCacheRequest,
} from './query-cache.js';

export interface GraphQueryOptions {
  readonly bindingProfiles?: readonly GraphBindingProfile[];
  readonly cache?: GraphQueryCacheRequest;
  /** Required for uncached, unbound queries. Product traversal is Rust-owned. */
  readonly native?: GraphNativePort;
  /** @deprecated Rust traversal is required for every uncached query. */
  readonly requireNativeTraversal?: boolean;
}

const DEFAULT_BUDGET: GraphQueryBudget = Object.freeze({
  maxDepth: 4,
  maxNodes: 500,
  maxEdges: 1_000,
  maxEvidence: 200,
});
const MAX_BUDGET: GraphQueryBudget = Object.freeze({
  maxDepth: 64,
  maxNodes: 100_000,
  maxEdges: 500_000,
  maxEvidence: 100_000,
});
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1_000;
const QUERY_PROFILE: WisContractReference = Object.freeze({
  id: 'workspai.graph.query.standard',
  version: '0.1.0-candidate',
});
const UTILITY_PROFILE: WisContractReference = Object.freeze({
  id: 'workspai.graph.retrieval-utility.declared-baseline',
  version: '0.1.0-candidate',
});

const PROOF_RANK: Readonly<Record<GraphProofState, number>> = Object.freeze({
  unresolved: 0,
  insufficient: 0,
  disputed: 0,
  supported: 1,
  corroborated: 2,
  verified: 3,
});

const DEFAULT_RELATIONS: Readonly<Record<GraphQueryKind, readonly string[]>> = Object.freeze({
  dependencies: Object.freeze(['depends-on', 'imports', 'requires']),
  owners: Object.freeze(['owned-by', 'reviewed-by']),
  impact: Object.freeze([
    'calls',
    'consumes',
    'depends-on',
    'imports',
    'invalidates',
    'produces',
    'requires',
    'routes-to',
  ]),
  'entry-points': Object.freeze([]),
  related: Object.freeze([]),
  cycles: Object.freeze(['calls', 'depends-on', 'imports', 'requires']),
  evidence: Object.freeze([]),
  path: Object.freeze([]),
  bindings: Object.freeze([]),
  'operational-risk': Object.freeze([
    'blocks',
    'calls',
    'depends-on',
    'invalidates',
    'requires',
    'routes-to',
  ]),
  'contract-topology': Object.freeze([
    'declares',
    'depends-on',
    'exposes',
    'implements',
    'requires',
    'verified-by',
  ]),
  'architecture-conformance': Object.freeze([
    'blocks',
    'constrained-by',
    'contains',
    'depends-on',
    'imports',
    'requires',
  ]),
});

function failure(
  code: 'invalid-query' | 'resource-limit' | 'unsupported',
  issueCode: string,
  path: string,
  message: string
): GraphQueryExecutionResult<never> {
  return { accepted: false, code, issues: [{ code: issueCode, path, message }] };
}

function canonical(value: unknown): string {
  const normalized = canonicalizeGraphValue(value);
  if (!normalized.accepted) throw new Error('Query value is not canonically serializable.');
  return normalized.value;
}

function isExecutableQueryStrategy(strategy: string): strategy is GraphExecutableQueryStrategy {
  return (GRAPH_EXECUTABLE_QUERY_STRATEGIES as readonly string[]).includes(strategy);
}

function selectedStrategy(query: GraphQuery): GraphExecutableQueryStrategy {
  if (query.strategy && isExecutableQueryStrategy(query.strategy)) return query.strategy;
  if (['evidence', 'owners', 'entry-points'].includes(query.kind)) return 'direct';
  if (['operational-risk', 'bindings', 'architecture-conformance'].includes(query.kind))
    return 'hybrid';
  return 'graph';
}

export function normalizeGraphQuery(query: GraphQuery): GraphNormalizedQuery {
  const strategy = selectedStrategy(query);
  const requestedDepth = query.budget?.maxDepth ?? DEFAULT_BUDGET.maxDepth;
  const budget: GraphQueryBudget = {
    maxDepth: strategy === 'direct' ? 1 : requestedDepth,
    maxNodes: query.budget?.maxNodes ?? DEFAULT_BUDGET.maxNodes,
    maxEdges: query.budget?.maxEdges ?? DEFAULT_BUDGET.maxEdges,
    maxEvidence: query.budget?.maxEvidence ?? DEFAULT_BUDGET.maxEvidence,
  };
  return Object.freeze({
    ...query,
    direction: query.direction ?? (query.kind === 'impact' ? 'incoming' : 'outgoing'),
    relations: Object.freeze(
      [...new Set(query.relations ?? DEFAULT_RELATIONS[query.kind])].sort((a, b) =>
        a.localeCompare(b)
      )
    ),
    minimumProof: query.minimumProof ?? 'supported',
    includeDisputed: query.includeDisputed ?? false,
    strategy,
    budget: Object.freeze(budget),
    page: Object.freeze({
      ...(query.page?.cursor ? { cursor: query.page.cursor } : {}),
      size: query.page?.size ?? DEFAULT_PAGE_SIZE,
    }),
  });
}

function validateNormalizedQuery(
  query: GraphNormalizedQuery
): GraphQueryExecutionResult<never> | null {
  if (
    query.contract.id !== GRAPH_QUERY_CONTRACT.id ||
    query.contract.version !== GRAPH_QUERY_CONTRACT.version
  )
    return failure(
      'invalid-query',
      'GRAPH_QUERY_CONTRACT_UNSUPPORTED',
      '/contract',
      'Query contract is unsupported.'
    );
  if (
    !query.subject &&
    !['entry-points', 'cycles', 'contract-topology', 'architecture-conformance'].includes(
      query.kind
    )
  )
    return failure(
      'invalid-query',
      'GRAPH_QUERY_SUBJECT_REQUIRED',
      '/subject',
      'This query kind requires a subject.'
    );
  if (query.kind === 'path' && !query.target)
    return failure(
      'invalid-query',
      'GRAPH_QUERY_TARGET_REQUIRED',
      '/target',
      'Path queries require a target.'
    );
  for (const [key, maximum] of Object.entries(MAX_BUDGET) as [keyof GraphQueryBudget, number][]) {
    const value = query.budget[key];
    if (!Number.isInteger(value) || value < 1 || value > maximum)
      return failure(
        'resource-limit',
        'GRAPH_QUERY_BUDGET_INVALID',
        `/budget/${key}`,
        `Query ${key} exceeds its fixed safety bound.`
      );
  }
  if (!Number.isInteger(query.page.size) || query.page.size < 1 || query.page.size > MAX_PAGE_SIZE)
    return failure(
      'resource-limit',
      'GRAPH_QUERY_PAGE_SIZE_INVALID',
      '/page/size',
      'Page size exceeds its fixed safety bound.'
    );
  if (query.page.cursor !== undefined && !/^offset:\d+$/u.test(query.page.cursor))
    return failure(
      'invalid-query',
      'GRAPH_QUERY_CURSOR_INVALID',
      '/page/cursor',
      'Cursor is not a canonical Graph offset cursor.'
    );
  if (
    query.page.cursor !== undefined &&
    (!Number.isSafeInteger(Number(query.page.cursor.slice('offset:'.length))) ||
      Number(query.page.cursor.slice('offset:'.length)) > 0xffff_ffff)
  )
    return failure(
      'resource-limit',
      'GRAPH_QUERY_CURSOR_LIMIT',
      '/page/cursor',
      'Query cursor exceeds the supported offset range.'
    );
  return null;
}

function stricterProof(left: GraphProofState, right: GraphProofState): GraphProofState {
  return PROOF_RANK[left] >= PROOF_RANK[right] ? left : right;
}

function validateCanonicalGraphForQuery(
  graph: GraphCanonicalGraph
): GraphQueryExecutionResult<never> | null {
  const nodeIds = new Set<string>();
  for (const [index, node] of graph.nodes.entries()) {
    if (nodeIds.has(node.id))
      return failure(
        'invalid-query',
        'GRAPH_QUERY_GRAPH_NODE_DUPLICATE',
        `/graph/nodes/${index}/id`,
        'The selected generation contains a duplicate node identity.'
      );
    nodeIds.add(node.id);
  }
  const edgeIds = new Set<string>();
  for (const [index, edge] of graph.edges.entries()) {
    if (edgeIds.has(edge.id))
      return failure(
        'invalid-query',
        'GRAPH_QUERY_GRAPH_EDGE_DUPLICATE',
        `/graph/edges/${index}/id`,
        'The selected generation contains a duplicate edge identity.'
      );
    edgeIds.add(edge.id);
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to))
      return failure(
        'invalid-query',
        'GRAPH_QUERY_GRAPH_EDGE_UNRESOLVED',
        `/graph/edges/${index}`,
        'The selected generation contains an edge with an unresolved endpoint.'
      );
  }
  return null;
}

function validateQueryReferencesAgainstGraph(
  graph: GraphCanonicalGraph,
  query: GraphNormalizedQuery
): GraphQueryExecutionResult<never> | null {
  const invalidGraph = validateCanonicalGraphForQuery(graph);
  if (invalidGraph) return invalidGraph;
  const subjectNode = query.subject
    ? graph.nodes.find((node) => node.id === query.subject)
    : undefined;
  if (query.subject && !subjectNode)
    return failure(
      'invalid-query',
      'GRAPH_QUERY_SUBJECT_UNKNOWN',
      '/subject',
      'Query subject is not present in the selected generation.'
    );
  if (query.target && !graph.nodes.some((node) => node.id === query.target))
    return failure(
      'invalid-query',
      'GRAPH_QUERY_TARGET_UNKNOWN',
      '/target',
      'Query target is not present in the selected generation.'
    );
  if (query.scope && query.subject && canonical(subjectNode?.scope) !== canonical(query.scope))
    return failure(
      'invalid-query',
      'GRAPH_QUERY_SUBJECT_OUTSIDE_SCOPE',
      '/subject',
      'Query subject is outside the declared scope.'
    );
  return null;
}

function toPathFromIndexes(
  graph: GraphCanonicalGraph,
  nodeIndexes: readonly number[],
  edgeIndexes: readonly number[],
  metadata: Pick<GraphPath, 'pathId' | 'semantics' | 'proofSummary'>
): GraphPath {
  const nodes = nodeIndexes.map((index) => graph.nodes[index]);
  const edges = edgeIndexes.map((index) => graph.edges[index]);
  if (nodes.some((node) => !node) || edges.some((edge) => !edge))
    throw new Error('query-native-materialization-index');
  return toPathFromEntities(graph, nodes as GraphEntityReference[], edges as GraphEdge[], metadata);
}

function toPathFromEntities(
  graph: GraphCanonicalGraph,
  nodes: readonly GraphEntityReference[],
  edges: readonly GraphEdge[],
  metadata: Pick<GraphPath, 'pathId' | 'semantics' | 'proofSummary'>
): GraphPath {
  return {
    pathId: metadata.pathId,
    nodes,
    hops: edges.map((edge, index) => ({
      edgeId: edge.id,
      from: nodes[index] as GraphEntityReference,
      to: nodes[index + 1] as GraphEntityReference,
      relation: edge.relation,
      semantics: edge.semantics,
      traversal: edge.from === nodes[index]?.id ? 'outgoing' : 'incoming',
      decision: edge.state,
      derivations: edge.derivations,
      proof: edge.proof,
      evidence: edge.proof.evidence,
      freshness: edge.freshness,
      confidence: edge.confidence,
    })),
    sourceGeneration: graph.generation.reference,
    semantics: metadata.semantics,
    proofSummary: metadata.proofSummary,
    unknownBoundaries: [],
  };
}

function retrievalCandidates(
  query: GraphNormalizedQuery,
  edgeCount: number
): readonly GraphRetrievalCandidate[] {
  return GRAPH_EXECUTABLE_QUERY_STRATEGIES.map((strategy) => {
    const eligible = strategy !== 'direct' || query.budget.maxDepth === 1 || !query.target;
    return {
      strategy,
      eligible,
      estimatedEdgeVisits:
        strategy === 'direct'
          ? Math.min(edgeCount, query.budget.maxEdges)
          : Math.min(edgeCount * Math.min(query.budget.maxDepth, 4), query.budget.maxEdges),
      sufficiency: eligible
        ? query.target && strategy === 'direct'
          ? 'unknown'
          : 'sufficient'
        : 'insufficient',
      reasons: eligible ? [] : ['multi-hop-target-requires-graph'],
    };
  });
}

export async function queryGraph(
  graph: GraphCanonicalGraph,
  input: GraphQuery,
  digest: GraphDigestPort,
  options: GraphQueryOptions = {}
): Promise<
  GraphQueryExecutionResult<readonly GraphEntityReference[] | readonly GraphOperationalRiskResult[]>
> {
  const admittedQuery = validateGraphQuery(input);
  if (!admittedQuery.accepted)
    return { accepted: false, code: 'invalid-query', issues: admittedQuery.issues };
  let effectiveQuery = normalizeGraphQuery(input);
  const invalid = validateNormalizedQuery(effectiveQuery);
  if (invalid) return invalid;
  if (effectiveQuery.kind === 'bindings' && !effectiveQuery.bindingProfile)
    return failure(
      'invalid-query',
      'GRAPH_QUERY_BINDING_PROFILE_REQUIRED',
      '/bindingProfile',
      'Binding queries require an exact versioned binding profile.'
    );
  const bindingProfile = effectiveQuery.bindingProfile
    ? options.bindingProfiles?.find(
        (profile) =>
          profile.id === effectiveQuery.bindingProfile?.id &&
          profile.version === effectiveQuery.bindingProfile.version
      )
    : undefined;
  if (effectiveQuery.bindingProfile && !bindingProfile)
    return failure(
      'unsupported',
      'GRAPH_QUERY_BINDING_PROFILE_UNAVAILABLE',
      '/bindingProfile',
      'Requested binding profile is not available.'
    );
  if (bindingProfile) {
    const admittedProfile = validateGraphBindingProfile(bindingProfile);
    if (!admittedProfile.accepted)
      return { accepted: false, code: 'invalid-query', issues: admittedProfile.issues };
    effectiveQuery = Object.freeze({
      ...effectiveQuery,
      direction: 'both',
      minimumProof: stricterProof(effectiveQuery.minimumProof, bindingProfile.minimumProof),
      budget: Object.freeze({
        ...effectiveQuery.budget,
        maxDepth: Math.min(effectiveQuery.budget.maxDepth, bindingProfile.steps.length),
      }),
    });
  }
  const query = effectiveQuery;
  const boundNativeSnapshot = nativeQuerySnapshotForGraph(graph);
  const nativeTraversalEnabled = Boolean(options.native || boundNativeSnapshot);

  let cacheLookup: GraphQueryCacheLookup | undefined;
  if (options.cache) {
    cacheLookup = await lookupGraphQueryCache({
      graph,
      query,
      digest,
      cache: options.cache,
    });
    if (cacheLookup.status === 'hit') {
      const invalid = validateQueryReferencesAgainstGraph(graph, query);
      if (invalid) return invalid;
      return {
        accepted: true,
        value: cacheLookup.result as GraphQueryResult<
          readonly GraphEntityReference[] | readonly GraphOperationalRiskResult[]
        >,
        issues: [],
        cache: cacheLookup.observation,
      };
    }
  }
  if (!nativeTraversalEnabled)
    return failure(
      'unsupported',
      'GRAPH_QUERY_NATIVE_UNAVAILABLE',
      '/native',
      'Rust query traversal is required for an uncached query.'
    );
  // Materialization indexes are only useful after a cache miss. Avoid building
  // two O(nodes/edges) Maps for a cached query result.
  let eligibleEdgeCount = 0;
  let traversal: {
    readonly paths: readonly GraphPath[];
    readonly visitedNodes: number;
    readonly visitedEdges: number;
    readonly truncationReasons: ReadonlySet<'depth' | 'nodes' | 'edges'>;
  };
  let paths: GraphPath[];
  let totalPaths: number | undefined;
  let nativePageTruncated = false;
  let nativeHostOrderingRequired = false;
  let nativeEvidenceReferences:
    readonly { readonly edgeIndex: number; readonly evidenceIndex: number }[] | undefined;
  let nativeEvidenceTruncated: boolean | undefined;
  let nativeContractUnlinkedNodeIds: readonly string[] | undefined;
  let nativeResultNodeIndexes: readonly number[] | undefined;
  let nativeRelevantDisputeIndexes: readonly number[] = [];
  let nativeRelevantUnresolvedIndexes: readonly number[] = [];
  let nativePathEdgeIndexesById: ReadonlyMap<string, readonly number[]> | undefined;
  let nativeBindingEligibleNodeIds: readonly string[] | undefined;
  let nativeBindingCompleteNodeIds: readonly string[] | undefined;
  let nativeBindingIncompleteNodeIds: readonly string[] | undefined;
  let nativeQuerySummary:
    | {
        readonly confidence: number;
        readonly freshness: 'current' | 'stale' | 'unknown';
        readonly proofStates: GraphPath['proofSummary'];
      }
    | undefined;
  let nativeOperationalRiskByPathId:
    ReadonlyMap<string, Omit<GraphOperationalRiskResult, 'subject'>> | undefined;
  try {
    const nativeResult = boundNativeSnapshot
      ? await traverseQueryNativeResident(boundNativeSnapshot, graph, query, bindingProfile)
      : traverseQueryNative(options.native!, graph, query, bindingProfile);
    // Rust returns all paths for locale ordering when IDs are non-ASCII.
    // The host then selects the actual page, so only that rare compatibility
    // fallback must reduce metadata over the host-selected page.
    nativeQuerySummary = nativeResult.hostOrderingRequired ? undefined : nativeResult.summary;
    if (query.kind === 'operational-risk') {
      nativeOperationalRiskByPathId = new Map(
        nativeResult.paths.map((path) => {
          if (!path.operationalRisk) throw new Error('query-native-risk-missing');
          return [path.pathId, path.operationalRisk] as const;
        })
      );
    }
    paths = nativeResult.paths.map((path) =>
      toPathFromIndexes(graph, path.nodeIndexes, path.edgeIndexes, path)
    );
    nativePathEdgeIndexesById = new Map(
      nativeResult.paths.map((path) => [path.pathId, path.edgeIndexes] as const)
    );
    totalPaths = nativeResult.totalPaths;
    nativePageTruncated = nativeResult.pageTruncated;
    nativeHostOrderingRequired = nativeResult.hostOrderingRequired;
    nativeEvidenceReferences = nativeResult.evidenceReferences;
    nativeEvidenceTruncated = nativeResult.evidenceTruncated;
    nativeContractUnlinkedNodeIds = nativeResult.contractUnlinkedNodeIndexes.map(
      (index) => graph.nodes[index]!.id
    );
    nativeResultNodeIndexes = nativeResult.resultNodeIndexes;
    nativeRelevantDisputeIndexes = nativeResult.relevantDisputeIndexes;
    nativeRelevantUnresolvedIndexes = nativeResult.relevantUnresolvedIndexes;
    nativeBindingEligibleNodeIds = nativeResult.bindingEligibleNodeIndexes.map(
      (index) => graph.nodes[index]!.id
    );
    nativeBindingCompleteNodeIds = nativeResult.bindingCompleteNodeIndexes.map(
      (index) => graph.nodes[index]!.id
    );
    nativeBindingIncompleteNodeIds = nativeResult.bindingIncompleteNodeIndexes.map(
      (index) => graph.nodes[index]!.id
    );
    traversal = {
      paths,
      visitedNodes: nativeResult.visitedNodes,
      visitedEdges: nativeResult.visitedEdges,
      truncationReasons: new Set(nativeResult.truncationReasons),
    };
    eligibleEdgeCount = nativeResult.eligibleEdgeCount;
  } catch (error) {
    if (error instanceof Error) {
      const issuePaths: Readonly<Record<string, string>> = {
        GRAPH_QUERY_GRAPH_NODE_DUPLICATE: '/graph/nodes',
        GRAPH_QUERY_GRAPH_EDGE_DUPLICATE: '/graph/edges',
        GRAPH_QUERY_GRAPH_EDGE_UNRESOLVED: '/graph/edges',
        GRAPH_QUERY_SUBJECT_UNKNOWN: '/subject',
        GRAPH_QUERY_SUBJECT_OUTSIDE_SCOPE: '/subject',
        GRAPH_QUERY_TARGET_UNKNOWN: '/target',
      };
      const path = issuePaths[error.message];
      if (path)
        return failure(
          'invalid-query',
          error.message as keyof typeof issuePaths,
          path,
          'The graph or query reference is invalid for the selected generation.'
        );
    }
    return failure(
      'unsupported',
      'GRAPH_QUERY_NATIVE_FAILED',
      '/native',
      'Rust rejected or failed the bounded graph traversal; TypeScript did not rerun it.'
    );
  }

  if (nativeHostOrderingRequired)
    paths.sort((left, right) => left.pathId.localeCompare(right.pathId));
  const offset = Number(query.page.cursor?.slice('offset:'.length) ?? 0);
  const nativePageApplied = !nativeHostOrderingRequired;
  const pagePaths = nativePageApplied ? paths : paths.slice(offset, offset + query.page.size);
  const pageTruncated = nativePageApplied
    ? nativePageTruncated
    : offset + query.page.size < (totalPaths ?? paths.length);
  let evidence: readonly WisEvidenceReference[];
  let evidenceTruncated: boolean;
  if (nativeEvidenceReferences !== undefined && nativeEvidenceTruncated !== undefined) {
    evidence = nativeEvidenceReferences.map(
      ({ edgeIndex, evidenceIndex }) => graph.edges[edgeIndex]!.proof.evidence[evidenceIndex]!
    );
    evidenceTruncated = nativeEvidenceTruncated;
  } else {
    // Compatibility path for host ICU ordering or older native artifacts that
    // do not return page-local evidence selectors.
    const evidenceById = new Map<string, WisEvidenceReference>();
    for (const path of pagePaths)
      for (const hop of path.hops) for (const item of hop.evidence) evidenceById.set(item.id, item);
    const allEvidence = [...evidenceById.values()].sort((left, right) =>
      left.id.localeCompare(right.id)
    );
    evidenceTruncated = allEvidence.length > query.budget.maxEvidence;
    evidence = allEvidence.slice(0, query.budget.maxEvidence);
  }
  const nodeResults = nativeResultNodeIndexes
    ? nativeResultNodeIndexes.map((index) => graph.nodes[index]!)
    : [
        ...new Map(pagePaths.flatMap((path) => path.nodes).map((node) => [node.id, node])).values(),
      ].sort((left, right) => left.id.localeCompare(right.id));
  const result =
    query.kind === 'operational-risk'
      ? pagePaths.map((path) => {
          const nativeRisk = nativeOperationalRiskByPathId?.get(path.pathId);
          if (!nativeRisk || !path.nodes[0]) throw new Error('query-native-risk-missing');
          return { subject: path.nodes[0], ...nativeRisk };
        })
      : query.kind === 'entry-points'
        ? nativeResultNodeIndexes
          ? nodeResults
          : [
              ...new Map(
                pagePaths
                  .map((path) => path.nodes.at(-1))
                  .filter((node): node is GraphEntityReference => Boolean(node))
                  .map((node) => [node.id, node])
              ).values(),
            ].sort((left, right) => left.id.localeCompare(right.id))
        : nodeResults;
  let relevantDisputeIndexes = nativeRelevantDisputeIndexes;
  if (nativeHostOrderingRequired) {
    // ICU-compatible ordering selects the page in Node after Rust returns the
    // bounded exceptional path set. Recompute only that page's dispute index;
    // the normal ASCII path remains fully Rust-owned.
    const pageFactIds = new Set<string>();
    for (const path of pagePaths) {
      for (const edgeIndex of nativePathEdgeIndexesById?.get(path.pathId) ?? []) {
        const edge = graph.edges[edgeIndex];
        if (!edge) throw new Error('query-native-path-invalid');
        for (const factId of edge.facts) pageFactIds.add(factId);
      }
    }
    relevantDisputeIndexes = graph.disputes.flatMap((dispute, index) =>
      dispute.factIds.some((factId) => pageFactIds.has(factId)) ? [index] : []
    );
  }
  const disputes = relevantDisputeIndexes.map((index) => graph.disputes[index]!);
  const unknownBoundaries = [
    ...graph.diagnostics
      .filter((item) => item.severity !== 'info')
      .map((item) => ({ code: item.code, scope: item.path, reason: item.message })),
  ];
  let relevantUnresolvedIndexes = nativeRelevantUnresolvedIndexes;
  if (nativeHostOrderingRequired) {
    const relevantNodeIds = new Set(pagePaths.flatMap((path) => path.nodes.map((node) => node.id)));
    relevantUnresolvedIndexes = graph.unresolved.flatMap((unresolved, index) =>
      unresolved.candidates.some(
        (candidate) => relevantNodeIds.has(candidate) || candidate === query.subject
      )
        ? [index]
        : []
    );
  }
  for (const index of relevantUnresolvedIndexes) {
    const unresolved = graph.unresolved[index];
    if (!unresolved) throw new Error('query-native-response-invalid');
    unknownBoundaries.push({
      code: 'GRAPH_QUERY_IDENTITY_UNRESOLVED',
      scope: unresolved.id,
      reason: `Identity remains unresolved across ${unresolved.candidates.length} candidates.`,
    });
  }
  if (query.kind === 'contract-topology')
    for (const entityId of nativeContractUnlinkedNodeIds ?? [])
      unknownBoundaries.push({
        code: 'GRAPH_CONTRACT_BINDING_UNOBSERVED',
        scope: entityId,
        reason: 'No proof-carrying contract topology path was observed for this entity.',
      });
  const bindingCompleteness = bindingProfile
    ? (() => {
        const eligibleIds = nativeBindingEligibleNodeIds ?? [];
        const completeCount = nativeBindingCompleteNodeIds?.length ?? 0;
        const incompleteIds = nativeBindingIncompleteNodeIds ?? [];
        for (const subjectId of incompleteIds)
          unknownBoundaries.push({
            code: 'GRAPH_BINDING_INCOMPLETE',
            scope: subjectId,
            reason: `No complete path satisfied binding profile ${bindingProfile.id}@${bindingProfile.version}.`,
          });
        const ratio = eligibleIds.length > 0 ? completeCount / eligibleIds.length : undefined;
        return [
          {
            profile: { id: bindingProfile.id, version: bindingProfile.version },
            eligibleSubjects: eligibleIds.length,
            completeSubjects: completeCount,
            ...(ratio === undefined ? {} : { ratio }),
            status:
              eligibleIds.length === 0
                ? ('not-applicable' as const)
                : completeCount === eligibleIds.length
                  ? ('complete' as const)
                  : completeCount === 0
                    ? ('unknown' as const)
                    : ('partial' as const),
          },
        ];
      })()
    : [];
  if ((totalPaths ?? paths.length) === 0)
    unknownBoundaries.push({
      code: 'GRAPH_QUERY_NO_PROVEN_PATH',
      scope: query.subject ?? 'generation',
      reason: 'No path satisfying the declared relation and proof constraints was found.',
    });
  const reasons = [
    ...traversal.truncationReasons,
    ...(evidenceTruncated ? (['evidence'] as const) : []),
    ...(pageTruncated ? (['page'] as const) : []),
  ];
  const canonicalQuery = canonical(query);
  const queryDigest = {
    algorithm: digest.algorithm,
    value: await digest.digest(new TextEncoder().encode(canonicalQuery)),
    canonicalization: 'workspai.graph.canonical-json.v1',
  } as const;
  const candidates = retrievalCandidates(query, eligibleEdgeCount);
  const confidence =
    nativeQuerySummary?.confidence ??
    (pagePaths.length === 0
      ? 0
      : Math.min(
          ...pagePaths.flatMap((path) => path.hops.map((hop) => hop.confidence)).concat([1])
        ));
  const freshnessStatus =
    nativeQuerySummary?.freshness ??
    (() => {
      const stale = pagePaths.some((path) =>
        path.hops.some((hop) => hop.freshness.status === 'stale')
      );
      const unknownFreshness = pagePaths.some((path) =>
        path.hops.some((hop) => hop.freshness.status === 'unknown')
      );
      return stale ? 'stale' : unknownFreshness ? 'unknown' : 'current';
    })();
  const diagnostics: GraphDiagnostic[] = [];
  if (
    query.kind === 'architecture-conformance' &&
    pagePaths.some((path) => path.semantics === 'mixed')
  )
    diagnostics.push({
      code: 'GRAPH_ARCHITECTURE_MIXED_SEMANTICS_UNASSESSED',
      severity: 'warning',
      path: '/paths',
      message: 'Mixed structural and behavioral paths are unassessed for architecture conformance.',
    });
  const queryProofStates: Record<GraphProofState, number> = nativeQuerySummary?.proofStates ?? {
    supported: 0,
    corroborated: 0,
    verified: 0,
    disputed: 0,
    insufficient: 0,
    unresolved: 0,
  };
  if (!nativeQuerySummary) {
    const returnedEdges = new Map(
      pagePaths.flatMap((path) => path.hops.map((hop) => [hop.edgeId, hop] as const))
    );
    for (const hop of returnedEdges.values()) queryProofStates[hop.proof.state] += 1;
  }
  const analytical = query.kind === 'operational-risk' || query.kind === 'architecture-conformance';

  const value: GraphQueryResult<typeof result> = {
    contract: GRAPH_QUERY_RESULT_CONTRACT,
    query,
    queryDigest,
    generation: graph.generation.reference,
    result,
    paths: pagePaths,
    evidence,
    disputes,
    unknownBoundaries,
    freshness: {
      status: freshnessStatus,
      inputGenerations: [graph.generation.reference.id],
    },
    confidence,
    cost: {
      visitedNodes: traversal.visitedNodes,
      visitedEdges: traversal.visitedEdges,
      returnedPaths: pagePaths.length,
      returnedEvidence: evidence.length,
    },
    retrievalPlan: {
      contract: GRAPH_RETRIEVAL_PLAN_CONTRACT,
      profile: QUERY_PROFILE,
      candidates,
      selected: query.strategy,
      ...(input.strategy === 'auto' || input.strategy === undefined
        ? { fallbackReason: `deterministic-${query.kind}-preset` }
        : {}),
      budget: query.budget,
    },
    utility: {
      profile: input.utilityProfile ?? UTILITY_PROFILE,
      baseline: 'declared-path-completion',
      status: 'not-assessed',
      sufficient: pagePaths.length > 0 && !pageTruncated && !evidenceTruncated,
      drivers: pagePaths.length > 0 ? ['proof-constrained-path-returned'] : [],
      limitations: [
        'No empirical relevance claim is made until an admitted benchmark profile is supplied.',
      ],
    },
    quality: {
      proofStates: queryProofStates,
      bindingCompleteness,
    },
    analysis: {
      profile: { id: `workspai.graph.analysis.${query.kind}`, version: '0.1.0-candidate' },
      algorithm: {
        id: analytical
          ? 'workspai.graph.algorithm.bounded-proof-path-analysis'
          : 'workspai.graph.algorithm.deterministic-traversal',
        version: '0.1.0-candidate',
      },
      sourceGeneration: graph.generation.reference,
      proofThreshold: query.minimumProof,
      capability: pagePaths.length > 0 ? 'assessed' : 'unassessed',
      circularity: analytical ? 'graph-derived' : 'none',
      accuracyClaim: 'none',
      drivers: analytical ? ['canonical-proof-carrying-paths'] : ['deterministic-query-plan'],
      limitations: analytical
        ? ['Graph-derived scores are descriptive and excluded from empirical accuracy claims.']
        : [],
      validationEvidence: [],
    },
    truncation: {
      truncated: reasons.length > 0,
      reasons,
      ...(pageTruncated ? { nextCursor: `offset:${offset + query.page.size}` } : {}),
    },
    diagnostics,
  };
  const execution: GraphQueryExecutionResult<
    readonly GraphEntityReference[] | readonly GraphOperationalRiskResult[]
  > = { accepted: true, value, issues: [] };
  if (!cacheLookup || cacheLookup.status !== 'proceed') return execution;
  if (cacheLookup.key && cacheLookup.keyDigest && options.cache) {
    try {
      await publishGraphQueryCache({
        digest,
        cache: options.cache,
        key: cacheLookup.key,
        keyDigest: cacheLookup.keyDigest,
        result: value,
      });
    } catch {
      return {
        ...execution,
        cache: {
          ...cacheLookup.observation,
          reasons: Object.freeze([
            ...(cacheLookup.observation.reasons ?? []),
            'GRAPH_QUERY_CACHE_PUBLISH_UNAVAILABLE',
          ]),
        },
      };
    }
  }
  return { ...execution, cache: cacheLookup.observation };
}
