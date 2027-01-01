import { executeWorkspaceAlgorithm } from './graph-package-workspace-algorithms.js';
import type {
  WorkspaceDependencyGraph,
  WorkspaceGraphEdge,
} from './contracts/workspace-dependency-graph-contract.js';
import { buildGraphTraversalIndex } from './workspace-graph-traversal.js';

/**
 * Deterministic graph centrality (roadmap 1.12).
 *
 * Quantifies how "central" each project is so impact/verify can escalate risk for
 * changes to high-leverage nodes and surface critical-path hotspots:
 * - `fanIn`  = direct dependents (how many projects depend on this one).
 * - `fanOut` = direct dependencies (how many this project depends on).
 * - `reach`  = transitive dependents (the blast radius if this node changes).
 * - `betweenness` = Brandes betweenness over the directed graph (how often this
 *   node lies on shortest dependency paths — a broker / critical path).
 *
 * A node is a critical-path hotspot when its change reaches at least half of the
 * rest of the workspace (and at least two projects). Everything is computed from
 * sorted iteration so results are stable across runs.
 */

export type NodeCentrality = {
  id: string;
  fanIn: number;
  fanOut: number;
  reach: number;
  betweenness: number;
  isHotspot: boolean;
};

export type GraphCentrality = {
  byId: Map<string, NodeCentrality>;
  /** Hotspot ids, ranked by reach desc, then betweenness desc, then id asc. */
  hotspots: string[];
};

export function computeGraphCentrality(graph: {
  nodes: WorkspaceDependencyGraph['nodes'];
  edges: WorkspaceGraphEdge[];
}): GraphCentrality {
  const index = buildGraphTraversalIndex(graph);
  const result = executeWorkspaceAlgorithm({
    operation: 'workspace-centrality',
    nodes: [...index.nodeIds].sort((a, b) => a.localeCompare(b)),
    forward: Object.fromEntries(index.forward),
    reverse: Object.fromEntries(index.reverse),
  }) as { rows: NodeCentrality[]; hotspots: string[] };
  return { byId: new Map(result.rows.map((row) => [row.id, row])), hotspots: result.hotspots };
}
