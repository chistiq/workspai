/** Rust owns scoped edge selection, proof filtering and bounded path enumeration. */
import type {
  GraphBindingProfile,
  GraphCanonicalGraph,
  GraphNormalizedQuery,
  GraphOperationalRiskResult,
  GraphPath,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import type { NativeGraphSnapshot } from './composition-types.js';
import { withResidentNativeQuerySession } from './native-query-session-pool.js';
import {
  executeImportCommand,
  packImportCommand,
  SOURCE_PIPELINE_MAX_BYTES,
} from '../ports/source-pipeline-wire.js';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_PATHS = 1_000_000;
const MAX_PATH_LENGTH = 65;
const MAX_PAGE_FACT_IDS = 100_000;
const MAX_QUERY_EVIDENCE_IDS = 1_000_000;
const MAX_QUERY_EVIDENCE_BYTES = 8 * 1024 * 1024;
const MAX_QUERY_DISPUTE_FACT_REFS = 1_000_000;
const MAX_QUERY_DISPUTE_FACT_BYTES = 8 * 1024 * 1024;
const MAX_QUERY_UNRESOLVED = 100_000;
const MAX_QUERY_UNRESOLVED_CANDIDATES = 1_000_000;
const MAX_QUERY_UNRESOLVED_BYTES = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const QUERY_WIRE_MAGIC = [0x47, 0x51, 0x33, 0]; // GQ3\0 carries per-edge fact + evidence IDs.

export interface NativeQueryTraversal {
  readonly paths: readonly {
    readonly pathId: string;
    readonly nodes: readonly string[];
    readonly edges: readonly string[];
    readonly nodeIndexes: readonly number[];
    readonly edgeIndexes: readonly number[];
    readonly semantics: GraphPath['semantics'];
    readonly proofSummary: GraphPath['proofSummary'];
    readonly operationalRisk?: Omit<GraphOperationalRiskResult, 'subject'>;
  }[];
  readonly eligibleEdgeCount: number;
  readonly totalPaths: number;
  readonly pageTruncated: boolean;
  /** Rust's page-local reduction; undefined when host ICU ordering is required. */
  readonly evidenceReferences:
    readonly { readonly edgeIndex: number; readonly evidenceIndex: number }[] | undefined;
  readonly evidenceTruncated: boolean | undefined;
  readonly hostOrderingRequired: boolean;
  readonly contractUnlinkedNodeIndexes: readonly number[];
  /** Rust's page-local entity reduction; absent only when host ICU ordering selects the page. */
  readonly resultNodeIndexes: readonly number[] | undefined;
  readonly relevantDisputeIndexes: readonly number[];
  readonly relevantUnresolvedIndexes: readonly number[];
  readonly bindingEligibleNodeIndexes: readonly number[];
  readonly bindingCompleteNodeIndexes: readonly number[];
  readonly bindingIncompleteNodeIndexes: readonly number[];
  readonly visitedNodes: number;
  readonly visitedEdges: number;
  readonly truncationReasons: ReadonlySet<'depth' | 'nodes' | 'edges'>;
  readonly summary: {
    readonly confidence: number;
    readonly freshness: 'current' | 'stale' | 'unknown';
    readonly proofStates: GraphPath['proofSummary'];
  };
}

function isBoundedCount(value: unknown, maximum: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
}

function utf8Length(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function nativeQueryControl(
  query: GraphNormalizedQuery,
  bindingProfile: GraphBindingProfile | undefined,
  disputes: GraphCanonicalGraph['disputes'],
  unresolved: GraphCanonicalGraph['unresolved']
): string {
  if (disputes.length > 100_000 || unresolved.length > MAX_QUERY_UNRESOLVED)
    throw new Error('query-native-request-limit');
  let disputeFactRefCount = 0;
  let disputeFactBytes = 0;
  let unresolvedCandidateCount = 0;
  let unresolvedCandidateBytes = 0;
  return JSON.stringify({
    kind: query.kind,
    ...(query.subject === undefined ? {} : { subject: query.subject }),
    ...(query.target === undefined ? {} : { target: query.target }),
    ...(query.scope === undefined ? {} : { scope: query.scope }),
    direction: query.direction,
    relations: query.relations,
    minimumProof: query.minimumProof,
    includeDisputed: query.includeDisputed,
    ...(bindingProfile === undefined
      ? {}
      : {
          bindingProfile: {
            sourceKinds: bindingProfile.sourceKinds,
            steps: bindingProfile.steps,
          },
        }),
    budget: {
      maxDepth: query.budget.maxDepth,
      maxNodes: query.budget.maxNodes,
      maxEdges: query.budget.maxEdges,
      maxEvidence: query.budget.maxEvidence,
    },
    page: {
      offset: Number(query.page.cursor?.slice('offset:'.length) ?? 0),
      size: query.page.size,
    },
    disputeFactIds: disputes.map(({ factIds }) => {
      if (!Array.isArray(factIds)) throw new Error('query-native-request-limit');
      disputeFactRefCount += factIds.length;
      if (disputeFactRefCount > MAX_QUERY_DISPUTE_FACT_REFS)
        throw new Error('query-native-request-limit');
      for (const factId of factIds) {
        if (typeof factId !== 'string' || factId.length === 0 || factId.length > 4096)
          throw new Error('query-native-request-limit');
        disputeFactBytes += utf8Length(factId);
        if (disputeFactBytes > MAX_QUERY_DISPUTE_FACT_BYTES)
          throw new Error('query-native-request-limit');
      }
      return factIds;
    }),
    unresolvedCandidateIds: unresolved.map(({ candidates }) => {
      if (!Array.isArray(candidates)) throw new Error('query-native-request-limit');
      unresolvedCandidateCount += candidates.length;
      if (unresolvedCandidateCount > MAX_QUERY_UNRESOLVED_CANDIDATES)
        throw new Error('query-native-request-limit');
      for (const candidate of candidates) {
        if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4096)
          throw new Error('query-native-request-limit');
        unresolvedCandidateBytes += utf8Length(candidate);
        if (unresolvedCandidateBytes > MAX_QUERY_UNRESOLVED_BYTES)
          throw new Error('query-native-request-limit');
      }
      return candidates;
    }),
  });
}

function encodeNativeQueryRequest(
  graph: GraphCanonicalGraph,
  query: GraphNormalizedQuery,
  bindingProfile?: GraphBindingProfile
): Uint8Array {
  if (graph.nodes.length === 0 || graph.nodes.length > 100_000 || graph.edges.length > 500_000)
    throw new Error('query-native-request-limit');
  const control = nativeQueryControl(query, bindingProfile, graph.disputes, graph.unresolved);
  let size = 16;
  const scopeIndexByJson = new Map<string, number>();
  const scopeIndexByObject = new WeakMap<object, number>();
  const scopeJsonByIndex: string[] = [];
  const addTextSize = (value: string): void => {
    size += 4 + utf8Length(value);
    if (!Number.isSafeInteger(size) || size > MAX_REQUEST_BYTES)
      throw new Error('query-native-request-limit');
  };
  for (let nodeIndex = 0; nodeIndex < graph.nodes.length; nodeIndex += 1) {
    const node = graph.nodes[nodeIndex]!;
    if (node.scope === undefined) continue;
    const cachedIndex = scopeIndexByObject.get(node.scope);
    if (cachedIndex !== undefined) {
      continue;
    }
    const json = JSON.stringify(node.scope);
    if (json === undefined) throw new Error('query-native-scope-encoding');
    let scopeIndex = scopeIndexByJson.get(json);
    if (scopeIndex === undefined) {
      scopeIndex = scopeJsonByIndex.length;
      scopeIndexByJson.set(json, scopeJsonByIndex.length);
      scopeJsonByIndex.push(json);
    }
    scopeIndexByObject.set(node.scope, scopeIndex);
  }
  for (const scopeJson of scopeJsonByIndex) addTextSize(scopeJson);
  for (const node of graph.nodes) {
    addTextSize(node.id);
    addTextSize(node.kind);
    size += 4;
  }
  let totalEvidenceIds = 0;
  let totalEvidenceBytes = 0;
  for (const edge of graph.edges) {
    addTextSize(edge.id);
    addTextSize(edge.from);
    addTextSize(edge.to);
    addTextSize(edge.relation);
    addTextSize(edge.semantics);
    addTextSize(edge.state);
    addTextSize(edge.proof.state);
    addTextSize(edge.freshness.status);
    size += 8;
    if (
      !Array.isArray(edge.facts) ||
      edge.facts.length > MAX_PAGE_FACT_IDS ||
      edge.facts.some(
        (factId) => typeof factId !== 'string' || factId.length === 0 || factId.length > 4096
      )
    )
      throw new Error('query-native-request-limit');
    size += 4;
    for (const factId of edge.facts) addTextSize(factId);
    if (!Array.isArray(edge.proof.evidence)) throw new Error('query-native-request-limit');
    totalEvidenceIds += edge.proof.evidence.length;
    if (totalEvidenceIds > MAX_QUERY_EVIDENCE_IDS) throw new Error('query-native-request-limit');
    size += 4;
    for (const item of edge.proof.evidence) {
      if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 4096)
        throw new Error('query-native-request-limit');
      const itemBytes = utf8Length(item.id);
      totalEvidenceBytes += itemBytes;
      if (totalEvidenceBytes > MAX_QUERY_EVIDENCE_BYTES)
        throw new Error('query-native-request-limit');
      addTextSize(item.id);
    }
  }
  addTextSize(control);
  if (size > Math.min(MAX_REQUEST_BYTES, SOURCE_PIPELINE_MAX_BYTES - 20))
    throw new Error('query-native-request-limit');

  const output = new Uint8Array(size);
  output.set(QUERY_WIRE_MAGIC, 0);
  const view = new DataView(output.buffer);
  view.setUint32(4, graph.nodes.length, true);
  view.setUint32(8, graph.edges.length, true);
  view.setUint32(12, scopeJsonByIndex.length, true);
  let at = 16;
  const writeText = (value: string): void => {
    const length = utf8Length(value);
    view.setUint32(at, length, true);
    at += 4;
    const destination = output.subarray(at, at + length);
    const result = encoder.encodeInto(value, destination);
    if (result.read !== value.length || result.written !== length)
      throw new Error('query-native-request-encoding');
    at += length;
  };
  for (const scopeJson of scopeJsonByIndex) writeText(scopeJson);
  for (let nodeIndex = 0; nodeIndex < graph.nodes.length; nodeIndex += 1) {
    const node = graph.nodes[nodeIndex]!;
    writeText(node.id);
    writeText(node.kind);
    view.setUint32(
      at,
      node.scope === undefined ? 0xffff_ffff : scopeIndexByObject.get(node.scope)!,
      true
    );
    at += 4;
  }
  for (const edge of graph.edges) {
    writeText(edge.id);
    writeText(edge.from);
    writeText(edge.to);
    writeText(edge.relation);
    writeText(edge.semantics);
    writeText(edge.state);
    writeText(edge.proof.state);
    writeText(edge.freshness.status);
    view.setFloat64(at, edge.confidence, true);
    at += 8;
    view.setUint32(at, edge.facts.length, true);
    at += 4;
    for (const factId of edge.facts) writeText(factId);
    view.setUint32(at, edge.proof.evidence.length, true);
    at += 4;
    for (const item of edge.proof.evidence) writeText(item.id);
  }
  writeText(control);
  if (at !== output.byteLength) throw new Error('query-native-request-size');
  return output;
}

export function traverseQueryNative(
  native: GraphNativePort,
  graph: GraphCanonicalGraph,
  query: GraphNormalizedQuery,
  bindingProfile?: GraphBindingProfile
): NativeQueryTraversal {
  if (!native.sourcePipelineCommand) throw new Error('query-native-unavailable');

  const requestBytes = encodeNativeQueryRequest(graph, query, bindingProfile);

  const bytes = executeImportCommand(native, packImportCommand(0, 50, [requestBytes]));
  if (bytes.byteLength > MAX_REQUEST_BYTES) throw new Error('query-native-response-limit');
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new Error('query-native-response-invalid');
  }
  return decodeNativeQueryResult(decoded, graph, query);
}

export function decodeNativeQueryResult(
  decoded: unknown,
  graph: GraphCanonicalGraph,
  query: GraphNormalizedQuery
): NativeQueryTraversal {
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded))
    throw new Error('query-native-response-invalid');
  const value = decoded as Record<string, unknown>;
  if (typeof value.issue === 'string' && value.issue.startsWith('GRAPH_QUERY_'))
    throw new Error(value.issue);
  if (
    !Array.isArray(value.paths) ||
    !Array.isArray(value.relevantDisputeIndexes) ||
    !Array.isArray(value.relevantUnresolvedIndexes) ||
    value.relevantUnresolvedIndexes.length > graph.unresolved.length ||
    value.relevantUnresolvedIndexes.some(
      (index) => !isBoundedCount(index, graph.unresolved.length - 1)
    ) ||
    value.relevantDisputeIndexes.length > graph.disputes.length ||
    value.relevantDisputeIndexes.some(
      (index) => !isBoundedCount(index, graph.disputes.length - 1)
    ) ||
    value.paths.length > MAX_PATHS ||
    !isBoundedCount(value.totalPaths, MAX_PATHS) ||
    typeof value.pageTruncated !== 'boolean' ||
    typeof value.hostOrderingRequired !== 'boolean' ||
    !Array.isArray(value.contractUnlinkedNodeIndexes) ||
    value.contractUnlinkedNodeIndexes.some(
      (index) => !isBoundedCount(index, graph.nodes.length - 1)
    ) ||
    (value.hostOrderingRequired
      ? value.resultNodeIndexes !== null
      : !Array.isArray(value.resultNodeIndexes) ||
        value.resultNodeIndexes.some((index) => !isBoundedCount(index, graph.nodes.length - 1))) ||
    !Array.isArray(value.bindingEligibleNodeIndexes) ||
    value.bindingEligibleNodeIndexes.some(
      (index) => !isBoundedCount(index, graph.nodes.length - 1)
    ) ||
    !Array.isArray(value.bindingCompleteNodeIndexes) ||
    value.bindingCompleteNodeIndexes.some(
      (index) => !isBoundedCount(index, graph.nodes.length - 1)
    ) ||
    !Array.isArray(value.bindingIncompleteNodeIndexes) ||
    value.bindingIncompleteNodeIndexes.some(
      (index) => !isBoundedCount(index, graph.nodes.length - 1)
    ) ||
    !isBoundedCount(value.eligibleEdgeCount, graph.edges.length) ||
    !isBoundedCount(
      value.visitedNodes,
      query.kind === 'entry-points' ? graph.nodes.length : query.budget.maxNodes
    ) ||
    !isBoundedCount(value.visitedEdges, query.budget.maxEdges) ||
    !Array.isArray(value.truncationReasons) ||
    typeof value.querySummary !== 'object' ||
    value.querySummary === null ||
    Array.isArray(value.querySummary)
  )
    throw new Error('query-native-response-shape');
  const querySummary = value.querySummary as Record<string, unknown>;
  const proofStates = querySummary.proofStates as Record<string, unknown> | null;
  const proofStateKeys = [
    'supported',
    'corroborated',
    'verified',
    'disputed',
    'insufficient',
    'unresolved',
  ];
  if (
    typeof querySummary.confidence !== 'number' ||
    !Number.isFinite(querySummary.confidence) ||
    querySummary.confidence < 0 ||
    querySummary.confidence > 1 ||
    !['current', 'stale', 'unknown'].includes(querySummary.freshness as string) ||
    typeof proofStates !== 'object' ||
    proofStates === null ||
    Array.isArray(proofStates) ||
    Object.keys(proofStates).length !== proofStateKeys.length ||
    !proofStateKeys.every((key) => isBoundedCount(proofStates[key], graph.edges.length)) ||
    proofStateKeys.reduce((sum, key) => sum + (proofStates[key] as number), 0) >
      graph.edges.length ||
    Object.keys(querySummary).length !== 3
  )
    throw new Error('query-native-summary-invalid');
  const bindingEligibleNodeIndexes = value.bindingEligibleNodeIndexes as number[];
  const bindingCompleteNodeIndexes = value.bindingCompleteNodeIndexes as number[];
  const bindingIncompleteNodeIndexes = value.bindingIncompleteNodeIndexes as number[];
  const relevantDisputeIndexes = value.relevantDisputeIndexes as number[];
  const relevantUnresolvedIndexes = value.relevantUnresolvedIndexes as number[];
  const bindingEligibleIndexSet = new Set(bindingEligibleNodeIndexes);
  const bindingCompleteIndexSet = new Set(bindingCompleteNodeIndexes);
  const pageOffset = Number(query.page.cursor?.slice('offset:'.length) ?? 0);
  const expectedPathCount = Math.min(query.page.size, Math.max(0, value.totalPaths - pageOffset));
  if (
    value.paths.length !== (value.hostOrderingRequired ? value.totalPaths : expectedPathCount) ||
    value.pageTruncated !==
      (value.hostOrderingRequired ? false : pageOffset + query.page.size < value.totalPaths) ||
    new Set(value.contractUnlinkedNodeIndexes as number[]).size !==
      value.contractUnlinkedNodeIndexes.length ||
    (Array.isArray(value.resultNodeIndexes) &&
      new Set(value.resultNodeIndexes as number[]).size !== value.resultNodeIndexes.length) ||
    new Set(relevantDisputeIndexes).size !== relevantDisputeIndexes.length ||
    new Set(relevantUnresolvedIndexes).size !== relevantUnresolvedIndexes.length ||
    new Set(bindingEligibleNodeIndexes).size !== bindingEligibleNodeIndexes.length ||
    new Set(bindingCompleteNodeIndexes).size !== bindingCompleteNodeIndexes.length ||
    new Set(bindingIncompleteNodeIndexes).size !== bindingIncompleteNodeIndexes.length ||
    bindingCompleteNodeIndexes.some((index) => !bindingEligibleIndexSet.has(index)) ||
    bindingIncompleteNodeIndexes.some(
      (index) => !bindingEligibleIndexSet.has(index) || bindingCompleteIndexSet.has(index)
    ) ||
    bindingCompleteNodeIndexes.length + bindingIncompleteNodeIndexes.length !==
      bindingEligibleNodeIndexes.length
  )
    throw new Error('query-native-response-page');

  const paths = value.paths.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new Error('query-native-path-shape');
    const path = item as Record<string, unknown>;
    if (
      typeof path.pathId !== 'string' ||
      path.pathId.length > 65 * 4096 ||
      !Array.isArray(path.nodes) ||
      !Array.isArray(path.edges) ||
      !Array.isArray(path.nodeIndexes) ||
      !Array.isArray(path.edgeIndexes) ||
      !['structural', 'behavioral', 'declarative', 'derived', 'mixed'].includes(
        path.semantics as string
      ) ||
      typeof path.proofSummary !== 'object' ||
      path.proofSummary === null ||
      Array.isArray(path.proofSummary)
    )
      throw new Error('query-native-path-invalid');
    const proofSummary = path.proofSummary as Record<string, unknown>;
    let operationalRisk: Omit<GraphOperationalRiskResult, 'subject'> | undefined;
    if (query.kind === 'operational-risk') {
      const risk = path.operationalRisk;
      if (typeof risk !== 'object' || risk === null || Array.isArray(risk))
        throw new Error('query-native-risk-invalid');
      const value = risk as Record<string, unknown>;
      const validRiskScore =
        value.score === null ||
        (typeof value.score === 'number' &&
          Number.isSafeInteger(value.score) &&
          value.score >= 0 &&
          value.score <= 100);
      const validClassification = ['low', 'moderate', 'high', 'critical', 'unassessed'].includes(
        value.classification as string
      );
      const validConsequence = ['structural', 'behavioral', 'mixed', 'indeterminate'].includes(
        value.consequenceSemantics as string
      );
      const validStringList = (list: unknown): list is string[] =>
        Array.isArray(list) &&
        list.length <= MAX_PATH_LENGTH &&
        list.every((entry) => typeof entry === 'string' && entry.length <= 4096);
      if (
        !validRiskScore ||
        !validClassification ||
        !validConsequence ||
        !validStringList(value.drivers) ||
        !validStringList(value.limitations) ||
        (value.score === null) !== (value.classification === 'unassessed') ||
        Object.keys(value).length !== 5
      )
        throw new Error('query-native-risk-invalid');
      operationalRisk = Object.freeze({
        score: value.score as number | null,
        classification: value.classification as GraphOperationalRiskResult['classification'],
        consequenceSemantics:
          value.consequenceSemantics as GraphOperationalRiskResult['consequenceSemantics'],
        drivers: Object.freeze(value.drivers),
        limitations: Object.freeze(value.limitations),
      });
    } else if (path.operationalRisk !== undefined) {
      throw new Error('query-native-risk-unexpected');
    }
    const pathNodes = path.nodes as unknown[];
    const pathEdges = path.edges as unknown[];
    const nodeIndexes = path.nodeIndexes as unknown[];
    const edgeIndexes = path.edgeIndexes as unknown[];
    if (
      pathNodes.length < 1 ||
      pathNodes.length > MAX_PATH_LENGTH ||
      pathEdges.length + 1 !== pathNodes.length ||
      path.pathId !== `path:${pathNodes.join('>')}:${pathEdges.join('>')}` ||
      nodeIndexes.length !== pathNodes.length ||
      edgeIndexes.length !== pathEdges.length ||
      !['supported', 'corroborated', 'verified', 'disputed', 'insufficient', 'unresolved'].every(
        (state) => isBoundedCount(proofSummary[state], pathEdges.length)
      ) ||
      Object.keys(proofSummary).length !== 6 ||
      Object.values(proofSummary).reduce(
        (sum: number, count) => sum + (typeof count === 'number' ? count : 0),
        0
      ) !== pathEdges.length ||
      pathNodes.some(
        (id, index) =>
          typeof id !== 'string' ||
          !Number.isSafeInteger(nodeIndexes[index]) ||
          (nodeIndexes[index] as number) < 0 ||
          (nodeIndexes[index] as number) >= graph.nodes.length ||
          graph.nodes[nodeIndexes[index] as number]?.id !== id
      ) ||
      pathEdges.some((id, index) => {
        const edgeIndex = edgeIndexes[index];
        if (
          typeof id !== 'string' ||
          !Number.isSafeInteger(edgeIndex) ||
          (edgeIndex as number) < 0 ||
          (edgeIndex as number) >= graph.edges.length
        )
          return true;
        const edge = graph.edges[edgeIndex as number];
        const from = graph.nodes[nodeIndexes[index] as number]?.id;
        const to = graph.nodes[nodeIndexes[index + 1] as number]?.id;
        return (
          !edge ||
          edge.id !== id ||
          !from ||
          !to ||
          !((edge.from === from && edge.to === to) || (edge.from === to && edge.to === from))
        );
      })
    )
      throw new Error('query-native-path-invalid');
    return Object.freeze({
      pathId: path.pathId,
      nodes: Object.freeze(pathNodes as string[]),
      edges: Object.freeze(pathEdges as string[]),
      nodeIndexes: Object.freeze(nodeIndexes as number[]),
      edgeIndexes: Object.freeze(edgeIndexes as number[]),
      semantics: path.semantics as GraphPath['semantics'],
      proofSummary: Object.freeze(proofSummary as GraphPath['proofSummary']),
      ...(operationalRisk === undefined ? {} : { operationalRisk }),
    });
  });
  const truncationReasons = new Set<'depth' | 'nodes' | 'edges'>();
  for (const reason of value.truncationReasons) {
    if (reason !== 'depth' && reason !== 'nodes' && reason !== 'edges')
      throw new Error('query-native-truncation-invalid');
    truncationReasons.add(reason);
  }
  let evidenceReferences:
    readonly { readonly edgeIndex: number; readonly evidenceIndex: number }[] | undefined;
  let evidenceTruncated: boolean | undefined;
  if (Array.isArray(value.evidenceReferences)) {
    if (
      value.hostOrderingRequired ||
      typeof value.evidenceTruncated !== 'boolean' ||
      value.evidenceReferences.length > query.budget.maxEvidence
    )
      throw new Error('query-native-evidence-invalid');
    const seenEvidenceIds = new Set<string>();
    const pageEdgeIndexes = new Set(paths.flatMap((path) => path.edgeIndexes));
    let previousEvidenceId: string | undefined;
    evidenceReferences = Object.freeze(
      value.evidenceReferences.map((item) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item))
          throw new Error('query-native-evidence-invalid');
        const row = item as Record<string, unknown>;
        if (
          !isBoundedCount(row.edgeIndex, graph.edges.length - 1) ||
          !pageEdgeIndexes.has(row.edgeIndex) ||
          !isBoundedCount(row.evidenceIndex, graph.edges[row.edgeIndex]?.proof.evidence.length - 1)
        )
          throw new Error('query-native-evidence-invalid');
        const id = graph.edges[row.edgeIndex]!.proof.evidence[row.evidenceIndex]!.id;
        if (
          seenEvidenceIds.has(id) ||
          (previousEvidenceId !== undefined && previousEvidenceId.localeCompare(id) >= 0)
        )
          throw new Error('query-native-evidence-order');
        seenEvidenceIds.add(id);
        previousEvidenceId = id;
        return Object.freeze({ edgeIndex: row.edgeIndex, evidenceIndex: row.evidenceIndex });
      })
    );
    evidenceTruncated = value.evidenceTruncated;
    if (evidenceTruncated && evidenceReferences.length !== query.budget.maxEvidence)
      throw new Error('query-native-evidence-truncation');
  } else if (value.evidenceReferences !== undefined && value.evidenceReferences !== null) {
    throw new Error('query-native-evidence-invalid');
  } else if (value.evidenceTruncated !== undefined && value.evidenceTruncated !== null) {
    throw new Error('query-native-evidence-invalid');
  }
  return Object.freeze({
    paths: Object.freeze(paths),
    eligibleEdgeCount: value.eligibleEdgeCount,
    totalPaths: value.totalPaths,
    pageTruncated: value.pageTruncated,
    hostOrderingRequired: value.hostOrderingRequired,
    evidenceReferences,
    evidenceTruncated,
    contractUnlinkedNodeIndexes: Object.freeze(value.contractUnlinkedNodeIndexes as number[]),
    resultNodeIndexes: Array.isArray(value.resultNodeIndexes)
      ? Object.freeze(value.resultNodeIndexes as number[])
      : undefined,
    relevantDisputeIndexes: Object.freeze(relevantDisputeIndexes),
    relevantUnresolvedIndexes: Object.freeze(relevantUnresolvedIndexes),
    bindingEligibleNodeIndexes: Object.freeze(bindingEligibleNodeIndexes),
    bindingCompleteNodeIndexes: Object.freeze(bindingCompleteNodeIndexes),
    bindingIncompleteNodeIndexes: Object.freeze(bindingIncompleteNodeIndexes),
    visitedNodes: value.visitedNodes,
    visitedEdges: value.visitedEdges,
    truncationReasons,
    summary: Object.freeze({
      confidence: querySummary.confidence,
      freshness: querySummary.freshness as 'current' | 'stale' | 'unknown',
      proofStates: Object.freeze(proofStates as GraphPath['proofSummary']),
    }),
  });
}

/** Run the public traversal contract against the exact packed snapshot bound to this graph. */
export async function traverseQueryNativeResident(
  snapshot: NativeGraphSnapshot,
  graph: GraphCanonicalGraph,
  query: GraphNormalizedQuery,
  bindingProfile?: GraphBindingProfile
): Promise<NativeQueryTraversal> {
  return withResidentNativeQuerySession(snapshot, async (session) => {
    const page = await session.query('graphQuery', {
      pageSize: 1,
      maxBytes: MAX_REQUEST_BYTES - 20,
      extra: nativeQueryControl(query, bindingProfile, graph.disputes, graph.unresolved),
    });
    if (!page.exhausted || page.records.length !== 1) throw new Error('query-native-resident-page');
    return decodeNativeQueryResult(page.records[0], graph, query);
  });
}
