/** Ownership proof for graphs recursively frozen by this module, never caller assertions. */
const owned = new WeakSet<object>();
export function isOwnedImmutableGraph(value: object): boolean {
  return owned.has(value);
}
export function freezeOwnedGraph<T>(graph: T): T {
  const pending: unknown[] = [graph];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const child of Object.values(value)) pending.push(child);
    Object.freeze(value);
  }
  if (graph && typeof graph === 'object') owned.add(graph);
  return graph;
}
