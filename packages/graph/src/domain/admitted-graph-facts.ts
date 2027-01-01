/**
 * Ownership registry for Graph values the product already admitted and froze.
 * This is not a semantic cache of caller-owned objects: only product-owned
 * seals (at construction) or composition snapshots are marked. Lookups never
 * treat object identity of untrusted input as truth.
 */
const admittedFacts = new WeakSet<object>();
const admittedFactCanonical = new WeakMap<object, string>();

export function markGraphFactAdmitted(fact: object): void {
  admittedFacts.add(fact);
}

/**
 * Marks a frozen product snapshot and its nested objects as admitted. Nested
 * values may then keep canonical strings across compositions. Caller-owned
 * untrusted objects are never marked.
 */
export function markAdmittedGraphSnapshot(value: object): void {
  const pending: object[] = [value];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    if (current !== value && Object.isFrozen(current) && admittedFacts.has(current)) continue;
    admittedFacts.add(current);
    for (const child of Object.values(current)) {
      if (typeof child === 'object' && child !== null) pending.push(child);
    }
  }
}

/**
 * Freeze + admit a value the caller uniquely owns (clone+freeze as one
 * ownership boundary). Nested objects already frozen and admitted are skipped.
 * Do not pass mutable external aliases (shared yield buffers, provider-owned
 * arrays that will be rewritten after yield).
 */
export function sealProductOwnedGraphFact<T extends object>(value: T): Readonly<T> {
  const pending: object[] = [value];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    if (Object.isFrozen(current) && admittedFacts.has(current)) continue;
    for (const child of Object.values(current)) {
      if (typeof child === 'object' && child !== null) pending.push(child);
    }
    Object.freeze(current);
    admittedFacts.add(current);
  }
  return value;
}

/**
 * Reuse a nested value only when it is already product-admitted and frozen.
 * Otherwise detach with structuredClone so a later seal cannot freeze the
 * caller's borrowed aliases (scope, digest, entity refs, extensions, zones).
 * Readonly TypeScript types and a fresh outer shell are not ownership proof.
 */
export function ownProductNestedValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value) && admittedFacts.has(value)) return value;
  return structuredClone(value);
}

export function isGraphFactAdmitted(fact: object): boolean {
  return admittedFacts.has(fact);
}

export function rememberAdmittedFactCanonical(fact: object, canonical: string): void {
  if (!admittedFacts.has(fact) || canonical.length === 0) return;
  admittedFactCanonical.set(fact, canonical);
}

export function admittedFactCanonicalOf(fact: object): string | undefined {
  return admittedFacts.has(fact) ? admittedFactCanonical.get(fact) : undefined;
}
