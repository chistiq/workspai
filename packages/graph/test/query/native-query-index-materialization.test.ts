import { expect, it } from 'vitest';

import {
  GRAPH_QUERY_CONTRACT,
  type GraphCanonicalGraph,
  type GraphQuery,
} from '../../src/contracts/index.js';
import {
  decodeNativeQueryResult,
  traverseQueryNative,
} from '../../src/application/query-graph-native.js';
import { normalizeGraphQuery } from '../../src/application/query-graph.js';
import type { GraphNativePort } from '../../src/ports/index.js';

const graph = {
  nodes: [
    { id: 'a', kind: 'service', scope: { kind: 'project', projectIds: ['p'] } },
    { id: 'b', kind: 'service', scope: { kind: 'project', projectIds: ['p'] } },
  ],
  edges: [
    {
      id: 'edge:a-b',
      from: 'a',
      to: 'b',
      relation: 'calls',
      semantics: 'behavioral',
      state: 'accepted',
      proof: {
        state: 'supported',
        evidence: [
          {
            id: 'evidence:one',
            sourceKind: 'source-file',
            relativeLocator: 'src/a.ts',
            digest: { algorithm: 'sha256', value: 'a'.repeat(64) },
          },
        ],
      },
      freshness: { status: 'current' },
      confidence: 1,
      facts: ['fact:a-b'],
    },
  ],
  disputes: [
    { id: 'dispute:fact-a-b', factIds: ['fact:a-b'] },
    { id: 'dispute:unused', factIds: ['fact:unused'] },
  ],
  unresolved: [
    { id: 'unresolved:b', candidates: ['b'] },
    { id: 'unresolved:outside', candidates: ['outside'] },
  ],
} as unknown as GraphCanonicalGraph;

const query = normalizeGraphQuery({
  contract: GRAPH_QUERY_CONTRACT,
  kind: 'path',
  subject: 'a',
  target: 'b',
} as GraphQuery);

function nativeWithResponse(
  response: unknown,
  onRequest?: (request: Uint8Array) => void
): GraphNativePort {
  return {
    sourcePipelineCommand: (request: Uint8Array) => {
      onRequest?.(request);
      return {
        status: 'complete',
        bytes: new TextEncoder().encode(JSON.stringify(response)),
      };
    },
  } as unknown as GraphNativePort;
}

it('rejects Rust query paths whose source indexes do not bind to their IDs', () => {
  expect(() =>
    traverseQueryNative(
      nativeWithResponse({
        paths: [
          {
            pathId: 'path:a>b:edge:a-b',
            nodes: ['a', 'b'],
            edges: ['edge:a-b'],
            nodeIndexes: [0, 17],
            edgeIndexes: [0],
            semantics: 'behavioral',
            proofSummary: {
              supported: 1,
              corroborated: 0,
              verified: 0,
              disputed: 0,
              insufficient: 0,
              unresolved: 0,
            },
          },
        ],
        eligibleEdgeCount: 1,
        totalPaths: 1,
        pageTruncated: false,
        hostOrderingRequired: false,
        resultNodeIndexes: [0, 1],
        relevantDisputeIndexes: [0],
        relevantUnresolvedIndexes: [0],
        contractUnlinkedNodeIndexes: [],
        bindingEligibleNodeIndexes: [],
        bindingCompleteNodeIndexes: [],
        bindingIncompleteNodeIndexes: [],
        visitedNodes: 2,
        visitedEdges: 1,
        truncationReasons: [],
        querySummary: {
          confidence: 1,
          freshness: 'current',
          proofStates: {
            supported: 1,
            corroborated: 0,
            verified: 0,
            disputed: 0,
            insufficient: 0,
            unresolved: 0,
          },
        },
      }),
      graph,
      query
    )
  ).toThrow('query-native-path-invalid');
});

const validPage = {
  paths: [
    {
      pathId: 'path:a>b:edge:a-b',
      nodes: ['a', 'b'],
      edges: ['edge:a-b'],
      nodeIndexes: [0, 1],
      edgeIndexes: [0],
      semantics: 'behavioral',
      proofSummary: {
        supported: 1,
        corroborated: 0,
        verified: 0,
        disputed: 0,
        insufficient: 0,
        unresolved: 0,
      },
    },
  ],
  eligibleEdgeCount: 1,
  totalPaths: 1,
  pageTruncated: false,
  hostOrderingRequired: false,
  evidenceReferences: [{ edgeIndex: 0, evidenceIndex: 0 }],
  evidenceTruncated: false,
  resultNodeIndexes: [0, 1],
  relevantDisputeIndexes: [0],
  relevantUnresolvedIndexes: [0],
  contractUnlinkedNodeIndexes: [],
  bindingEligibleNodeIndexes: [],
  bindingCompleteNodeIndexes: [],
  bindingIncompleteNodeIndexes: [],
  visitedNodes: 2,
  visitedEdges: 1,
  truncationReasons: [],
  querySummary: {
    confidence: 1,
    freshness: 'current',
    proofStates: {
      supported: 1,
      corroborated: 0,
      verified: 0,
      disputed: 0,
      insufficient: 0,
      unresolved: 0,
    },
  },
};

it('accepts valid original graph indexes for direct result materialization', () => {
  let request: Uint8Array | undefined;
  const result = traverseQueryNative(
    nativeWithResponse(validPage, (encoded) => {
      request = encoded;
    }),
    graph,
    query
  );
  expect(request?.subarray(20, 24)).toEqual(new Uint8Array([0x47, 0x51, 0x33, 0]));
  expect(result.relevantDisputeIndexes).toEqual([0]);
  expect(result.relevantUnresolvedIndexes).toEqual([0]);
  expect(result.evidenceReferences).toEqual([{ edgeIndex: 0, evidenceIndex: 0 }]);
  expect(result.evidenceTruncated).toBe(false);
  expect(result.paths[0]).toMatchObject({
    nodes: ['a', 'b'],
    edges: ['edge:a-b'],
    nodeIndexes: [0, 1],
    edgeIndexes: [0],
  });
});

it('rejects duplicate and out-of-range native dispute indexes', () => {
  const base = {
    paths: [],
    eligibleEdgeCount: 0,
    totalPaths: 0,
    pageTruncated: false,
    hostOrderingRequired: false,
    resultNodeIndexes: [],
    relevantDisputeIndexes: [0, 0],
    relevantUnresolvedIndexes: [0, 0],
    contractUnlinkedNodeIndexes: [],
    bindingEligibleNodeIndexes: [],
    bindingCompleteNodeIndexes: [],
    bindingIncompleteNodeIndexes: [],
    visitedNodes: 0,
    visitedEdges: 0,
    truncationReasons: [],
    querySummary: {
      confidence: 0,
      freshness: 'current',
      proofStates: {
        supported: 0,
        corroborated: 0,
        verified: 0,
        disputed: 0,
        insufficient: 0,
        unresolved: 0,
      },
    },
  };
  expect(() => traverseQueryNative(nativeWithResponse(base), graph, query)).toThrow(
    'query-native-response-page'
  );
  expect(() =>
    traverseQueryNative(nativeWithResponse({ ...base, relevantDisputeIndexes: [2] }), graph, query)
  ).toThrow('query-native-response-shape');
  expect(() =>
    traverseQueryNative(
      nativeWithResponse({ ...base, relevantUnresolvedIndexes: [2] }),
      graph,
      query
    )
  ).toThrow('query-native-response-shape');
});

it('rejects evidence selectors from empty pages and unrelated graph edges', () => {
  const proofStates = {
    supported: 0,
    corroborated: 0,
    verified: 0,
    disputed: 0,
    insufficient: 0,
    unresolved: 0,
  };
  const empty = {
    paths: [],
    eligibleEdgeCount: 0,
    totalPaths: 0,
    pageTruncated: false,
    hostOrderingRequired: false,
    resultNodeIndexes: [],
    relevantDisputeIndexes: [],
    relevantUnresolvedIndexes: [],
    contractUnlinkedNodeIndexes: [],
    bindingEligibleNodeIndexes: [],
    bindingCompleteNodeIndexes: [],
    bindingIncompleteNodeIndexes: [],
    visitedNodes: 0,
    visitedEdges: 0,
    truncationReasons: [],
    evidenceReferences: [],
    evidenceTruncated: false,
    querySummary: { confidence: 0, freshness: 'current', proofStates },
  };
  expect(decodeNativeQueryResult(empty, graph, query).evidenceReferences).toEqual([]);
  expect(() =>
    decodeNativeQueryResult(
      { ...empty, evidenceReferences: [{ edgeIndex: 0, evidenceIndex: 0 }] },
      graph,
      query
    )
  ).toThrow('query-native-evidence-invalid');
  const secondEdge = { ...graph.edges[0]!, id: 'edge:outside-page' };
  const expanded = { ...graph, edges: [...graph.edges, secondEdge] };
  const page = {
    ...empty,
    paths: [
      {
        pathId: 'path:a>b:edge:a-b',
        nodes: ['a', 'b'],
        edges: ['edge:a-b'],
        nodeIndexes: [0, 1],
        edgeIndexes: [0],
        semantics: 'behavioral',
        proofSummary: { ...proofStates, supported: 1 },
      },
    ],
    eligibleEdgeCount: 2,
    totalPaths: 1,
    resultNodeIndexes: [0, 1],
    visitedNodes: 2,
    visitedEdges: 1,
    evidenceReferences: [{ edgeIndex: 1, evidenceIndex: 0 }],
    querySummary: {
      confidence: 1,
      freshness: 'current',
      proofStates: { ...proofStates, supported: 1 },
    },
  };
  expect(() => decodeNativeQueryResult(page, expanded, query)).toThrow(
    'query-native-evidence-invalid'
  );
});

it('rejects unbounded control lists and proof inputs before calling the engine', () => {
  let dispatched = 0;
  const port = nativeWithResponse(validPage, () => {
    dispatched++;
  });
  const reject = (patch: Record<string, unknown>) =>
    expect(() =>
      traverseQueryNative(port, { ...graph, ...patch } as GraphCanonicalGraph, query)
    ).toThrow(/query-native-/);
  reject({ nodes: [] });
  reject({ nodes: [{ ...graph.nodes[0], scope: () => undefined }] });
  reject({ disputes: new Array(100001) });
  const edge = graph.edges[0]!;
  const large = Array(700).fill('\u4e2d'.repeat(4096));
  for (const ids of [null, new Array(1000001), [''], large]) {
    reject({ disputes: [{ factIds: ids }] });
    reject({ unresolved: [{ candidates: ids }] });
    const evidence = ids === null ? null : ids.map((id) => ({ id }));
    reject({ edges: [{ ...edge, proof: { ...edge.proof, evidence } }] });
  }
  reject({ edges: [{ ...edge, facts: [''] }] });
  expect(dispatched).toBe(0);
  expect(() => traverseQueryNative({} as GraphNativePort, graph, query)).toThrow(
    'query-native-unavailable'
  );
});
it('counts UTF-8 code units correctly for astral characters and lone surrogates', () => {
  const altered = {
    ...graph,
    nodes: graph.nodes.map((n) => ({ ...n, scope: undefined })),
    edges: [{ ...graph.edges[0]!, facts: ['a\u00e9\u4e2d\ud83d\ude00\ud800.'] }],
  };
  expect(
    traverseQueryNative(
      nativeWithResponse(validPage),
      altered as unknown as GraphCanonicalGraph,
      query
    ).paths
  ).toHaveLength(1);
});
it('rejects invalid risk, proof, truncation and evidence declarations on an otherwise valid page', () => {
  const path = validPage.paths[0]!;
  const evidence = validPage.evidenceReferences[0]!;
  for (const patch of [
    { querySummary: { ...validPage.querySummary, confidence: 2 } },
    { paths: [null] },
    { paths: [{ ...path, pathId: 0 }] },
    { paths: [{ ...path, edgeIndexes: [9] }] },
    { paths: [{ ...path, operationalRisk: {} }] },
    { truncationReasons: ['nodes', 'edges', 'depth', 'other'] },
    { evidenceReferences: [null] },
    { evidenceReferences: [evidence, evidence] },
    { evidenceReferences: 'unknown' },
    { evidenceReferences: null },
    { evidenceTruncated: 1 },
    { evidenceTruncated: true },
  ]) {
    expect(() => decodeNativeQueryResult({ ...validPage, ...patch }, graph, query)).toThrow(
      /query-native-/
    );
  }
  expect(() => decodeNativeQueryResult(null, graph, query)).toThrow(
    'query-native-response-invalid'
  );
  for (const risk of [
    null,
    {
      score: 100,
      classification: 'unassessed',
      drivers: [],
      limitations: [],
      consequenceSemantics: 'mixed',
    },
  ]) {
    expect(() =>
      decodeNativeQueryResult(
        { ...validPage, paths: [{ ...path, operationalRisk: risk }] },
        graph,
        { ...query, kind: 'operational-risk' }
      )
    ).toThrow('query-native-risk-invalid');
  }
});
