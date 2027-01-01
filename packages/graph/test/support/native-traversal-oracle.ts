// Frozen pre-migration BFS oracle. Test-only.
import type { GraphNativeTraversalRequest } from '../../src/ports/index.js';

export function referenceGraphNativeTraversal(
  request: GraphNativeTraversalRequest
): readonly number[] {
  const adjacency = Array.from({ length: request.nodeCount }, () => new Set<number>());
  for (const [from, to] of request.edges) adjacency[from]?.add(to);
  const ordered = adjacency.map((neighbors) => [...neighbors].sort((left, right) => left - right));
  const depths = new Array<number>(request.nodeCount).fill(Number.POSITIVE_INFINITY);
  const queue = [request.start];
  const output: number[] = [];
  depths[request.start] = 0;
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const node = queue[cursor];
    if (node === undefined) break;
    output.push(node);
    const depth = depths[node] ?? Number.POSITIVE_INFINITY;
    if (depth >= request.maxDepth) continue;
    for (const neighbor of ordered[node] ?? []) {
      if (depths[neighbor] === Number.POSITIVE_INFINITY) {
        depths[neighbor] = depth + 1;
        queue.push(neighbor);
      }
    }
  }
  return output;
}
