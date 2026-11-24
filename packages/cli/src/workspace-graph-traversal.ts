import { executeWorkspaceAlgorithm } from './graph-package-workspace-algorithms.js';
import type {
  WorkspaceDependencyGraph,
  WorkspaceGraphEdge,
  WorkspaceGraphEdgeKind,
} from './contracts/workspace-dependency-graph-contract.js';

/**
 * Shared, deterministic graph-traversal utility.
 *
 * This is the single implementation of dependency traversal (roadmap 1.9): the
 * reverse-deps/BFS logic used to live only inside `workspace run`'s blast-radius
 * expansion. It is now de-islanded here so `run`, `impact` (1.10), and `verify`
 * (1.11) all reason over the same edges with identical semantics.
 *
 * Edge direction convention (matches `workspace-dependency-graph.v1`): an edge
 * `from → to` means `from` depends on `to`. Therefore:
 * - "dependencies" of X = nodes X depends on  = follow edges forward (X → to).
 * - "dependents"   of X = nodes that depend on X = follow edges in reverse (from → X).
 * Blast radius (what a change to X breaks) walks **dependents**.
 */

export type TraversalDirection = 'dependents' | 'dependencies';

export type ReachedNode = {
  id: string;
  /** BFS distance from the nearest origin; origins are distance 0. */
  distance: number;
  /** Shortest path of node ids from an origin to this node (inclusive of both). */
  path: string[];
  /** Edge kind used on the final hop into this node (`null` for origins). */
  via: WorkspaceGraphEdgeKind | null;
};

export type TraversalOptions = {
  direction?: TraversalDirection;
  /** Stop expanding past this many hops from an origin (origins are depth 0). */
  maxDepth?: number;
};

export type GraphTraversalIndex = {
  /** from → sorted unique [to] (forward = dependencies). */
  forward: Map<string, string[]>;
  /** to → sorted unique [from] (reverse = dependents). */
  reverse: Map<string, string[]>;
  /** `${from}\u0000${to}` → lexicographically-sorted edge kinds connecting them. */
  kindsByPair: Map<string, WorkspaceGraphEdgeKind[]>;
  nodeIds: Set<string>;
};

function pairKey(from: string, to: string): string {
  return `${from}\u0000${to}`;
}

function pushUnique(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (!list) {
    map.set(key, [value]);
  } else if (!list.includes(value)) {
    list.push(value);
  }
}

/** Build sorted adjacency + edge-kind lookups once; reuse across queries. */
export function buildGraphTraversalIndex(graph: {
  nodes: WorkspaceDependencyGraph['nodes'];
  edges: WorkspaceGraphEdge[];
}): GraphTraversalIndex {
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  const kindsByPair = new Map<string, WorkspaceGraphEdgeKind[]>();
  const nodeIds = new Set(graph.nodes.map((node) => node.id));

  for (const edge of graph.edges) {
    pushUnique(forward, edge.from, edge.to);
    pushUnique(reverse, edge.to, edge.from);
    const key = pairKey(edge.from, edge.to);
    const kinds = kindsByPair.get(key) ?? [];
    if (!kinds.includes(edge.kind)) {
      kinds.push(edge.kind);
    }
    kindsByPair.set(key, kinds);
  }

  for (const list of forward.values()) {
    list.sort((a, b) => a.localeCompare(b));
  }
  for (const list of reverse.values()) {
    list.sort((a, b) => a.localeCompare(b));
  }
  for (const kinds of kindsByPair.values()) {
    kinds.sort((a, b) => a.localeCompare(b));
  }

  return { forward, reverse, kindsByPair, nodeIds };
}

/**
 * Deterministic breadth-first traversal from `originIds`. Returns every reached
 * node (origins included, at distance 0) with shortest distance, shortest path,
 * and the edge kind used to enter it.
 */
export function traverseGraph(
  graph: { nodes: WorkspaceDependencyGraph['nodes']; edges: WorkspaceGraphEdge[] },
  originIds: Iterable<string>,
  options: TraversalOptions = {}
): Map<string, ReachedNode> {
  const index = buildGraphTraversalIndex(graph);
  return traverseWithIndex(index, originIds, options);
}

export function traverseWithIndex(
  index: GraphTraversalIndex,
  originIds: Iterable<string>,
  options: TraversalOptions = {}
): Map<string, ReachedNode> {
  const direction = options.direction ?? 'dependents';
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const rows = executeWorkspaceAlgorithm({
    operation: 'workspace-traversal',
    origins: [...new Set(originIds)].sort((a, b) => a.localeCompare(b)),
    adjacency: Object.fromEntries(direction === 'dependents' ? index.reverse : index.forward),
    kinds: Object.fromEntries(index.kindsByPair),
    direction,
    maxDepth:
      maxDepth === Number.NEGATIVE_INFINITY ? -1 : Number.isFinite(maxDepth) ? maxDepth : null,
  }) as ReachedNode[];
  return new Map(rows.map((row) => [row.id, row]));
}

/** Transitive dependents of the origins (the blast radius of a change). */
export function transitiveDependents(
  graph: { nodes: WorkspaceDependencyGraph['nodes']; edges: WorkspaceGraphEdge[] },
  originIds: Iterable<string>,
  options: Omit<TraversalOptions, 'direction'> = {}
): Map<string, ReachedNode> {
  return traverseGraph(graph, originIds, { ...options, direction: 'dependents' });
}

/** Transitive dependencies of the origins (everything they rely on). */
export function transitiveDependencies(
  graph: { nodes: WorkspaceDependencyGraph['nodes']; edges: WorkspaceGraphEdge[] },
  originIds: Iterable<string>,
  options: Omit<TraversalOptions, 'direction'> = {}
): Map<string, ReachedNode> {
  return traverseGraph(graph, originIds, { ...options, direction: 'dependencies' });
}

/** Direct (one-hop) dependents of a single node. */
export function directDependents(
  graph: { nodes: WorkspaceDependencyGraph['nodes']; edges: WorkspaceGraphEdge[] },
  id: string
): string[] {
  return [...(buildGraphTraversalIndex(graph).reverse.get(id) ?? [])];
}

/** Direct (one-hop) dependencies of a single node. */
export function directDependencies(
  graph: { nodes: WorkspaceDependencyGraph['nodes']; edges: WorkspaceGraphEdge[] },
  id: string
): string[] {
  return [...(buildGraphTraversalIndex(graph).forward.get(id) ?? [])];
}

export type AdjacencyClosure = {
  /** All reached members, including the origins. */
  reached: Set<string>;
  /** Number of members added beyond the origins (kept for run's expansion metric). */
  added: number;
};

/**
 * Low-level BFS closure over a pre-built adjacency map. Used by `workspace run`
 * to expand an affected set without re-implementing the queue/visited dance.
 * `adjacency` maps a node to the nodes that should be pulled in when it is reached
 * (e.g. dependency → its dependents for blast-radius expansion).
 */
export function closureFromAdjacency(
  adjacency: Map<string, Iterable<string>>,
  origins: Iterable<string>,
  options: { maxDepth?: number } = {}
): AdjacencyClosure {
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const uniqueOrigins = [...new Set(origins)];
  const rows = executeWorkspaceAlgorithm({
    operation: 'workspace-traversal',
    origins: uniqueOrigins,
    closureOnly: true,
    adjacency: Object.fromEntries([...adjacency].map(([id, neighbors]) => [id, [...neighbors]])),
    maxDepth:
      maxDepth === Number.NEGATIVE_INFINITY ? -1 : Number.isFinite(maxDepth) ? maxDepth : null,
  }) as ReachedNode[];
  const reached = new Set(rows.map((row) => row.id));
  return { reached, added: reached.size - uniqueOrigins.length };
}
