/** Materialized API adapter: semantic decoding stays in Rust, host adds clock/owner. */
import type { GraphFactBatch, GraphWorkspaceFact } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { sealProductOwnedGraphFact } from '../domain/admitted-graph-facts.js';
export function materializeNativeCompactFacts(
  native: GraphNativePort,
  compact: NonNullable<GraphFactBatch['nativeCompactBatch']>,
  locator: string,
  observedAt: string
): GraphWorkspaceFact[] {
  if (!native.canonicalizeFactBatch) throw new Error('native-materialization-decoder-unavailable');
  const decoded = native.canonicalizeFactBatch(compact.bytes);
  if (decoded.status !== 'complete' || decoded.canonical.length !== compact.factCount)
    throw new Error('native-materialization-rejected');
  return decoded.canonical.map((canonical, index) => {
    const fact = JSON.parse(canonical) as GraphWorkspaceFact;
    if (fact.factId !== compact.factIds[index]) throw new Error('native-materialization-identity');
    return sealProductOwnedGraphFact({
      ...fact,
      observedAt,
      partitionOwner: { locator, observationOrigin: 'build-clock' },
    });
  });
}
