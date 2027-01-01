import type { GraphNativePort, GraphNativeTraversalRequest } from '../ports/index.js';

export interface GraphNativeTraversalRoute {
  readonly engine: 'rust-wasm';
  readonly reason: 'native-executed';
  readonly nodes: readonly number[];
}

/** Native traversal is the only executor. No reference BFS or silent fallback. */
export function routeGraphNativeTraversal(
  request: GraphNativeTraversalRequest,
  native: GraphNativePort | undefined
): GraphNativeTraversalRoute {
  if (!native) throw new Error('GRAPH_NATIVE_REACHABILITY_UNAVAILABLE');
  const candidate = native.traverseReachable(request);
  if (candidate.status !== 'complete')
    throw new Error(`GRAPH_NATIVE_REACHABILITY_${candidate.status.toUpperCase()}`);
  if (candidate.nodes.length > request.nodeCount || candidate.nodes[0] !== request.start)
    throw new Error('GRAPH_NATIVE_REACHABILITY_RESPONSE');
  const handles = new Set<number>();
  for (const index of candidate.nodes) {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= request.nodeCount ||
      handles.has(index)
    )
      throw new Error('GRAPH_NATIVE_REACHABILITY_RESPONSE');
    handles.add(index);
  }
  return { engine: 'rust-wasm', reason: 'native-executed', nodes: candidate.nodes };
}
