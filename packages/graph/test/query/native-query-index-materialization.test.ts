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

it('accepts valid original graph indexes for direct result materialization', () => {
  let request: Uint8Array | undefined;
  const result = traverseQueryNative(
    nativeWithResponse(
      {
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
      },
      (encoded) => {
        request = encoded;
      }
    ),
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
