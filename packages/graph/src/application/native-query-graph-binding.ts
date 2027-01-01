import type { GraphCanonicalGraph } from '../contracts/index.js';
import type { NativeGraphSnapshot } from './composition-types.js';

const snapshotByGraph = new WeakMap<GraphCanonicalGraph, NativeGraphSnapshot>();

/**
 * Bind only the exact materialized graph and snapshot emitted by one Rust
 * composition. WeakMap identity prevents callers from attaching an unrelated
 * snapshot to an otherwise matching graph-shaped object.
 */
export function bindNativeQuerySnapshot(
  graph: GraphCanonicalGraph,
  snapshot: NativeGraphSnapshot
): void {
  if (
    graph.nodes.length !== snapshot.nodeCount ||
    graph.edges.length !== snapshot.edgeCount ||
    graph.generation.reference.contentDigest.algorithm !== snapshot.contentDigest.algorithm ||
    graph.generation.reference.contentDigest.value !== snapshot.contentDigest.value
  ) {
    throw new Error('query-snapshot-binding-mismatch');
  }
  snapshotByGraph.set(graph, snapshot);
}

export function nativeQuerySnapshotForGraph(
  graph: GraphCanonicalGraph
): NativeGraphSnapshot | undefined {
  return snapshotByGraph.get(graph);
}
