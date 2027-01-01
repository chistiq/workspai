/** Test-only display labels, independently verified against portable hashes.
 * This does not participate in provider execution or manufacture graph edges.
 */
import { createHash } from 'node:crypto';
import type { GraphFactBatch, GraphEntityReference } from '../../src/contracts/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
export async function readableSourceFacts(batch: GraphFactBatch): Promise<GraphFactBatch> {
  const resolve = createMemoizedIdentityResolver({
    algorithm: 'sha256',
    digest: async (bytes) => createHash('sha256').update(bytes).digest('hex'),
  });
  const labels = new Map<string, string>();
  for (const fact of batch.facts) {
    const locator = fact.evidence[0]?.relativeLocator;
    if (!locator) throw new Error('source fixture requires evidence locator');
    const file = await resolve({
      namespace: 'workspai',
      kind: 'file',
      relativeLocator: locator,
      caseSensitivity: 'sensitive',
      scope: fact.scope,
    });
    if (!file.accepted || file.value.reference.id !== fact.subject.id)
      throw new Error('native file identity mismatch');
    labels.set(file.value.reference.id, `entity:file:${locator}`);
    if (fact.predicate !== 'defines' || !('id' in fact.object)) continue;
    const name = fact.extensions?.symbolName;
    if (typeof name !== 'string') throw new Error('source fixture requires symbol name');
    let matched = false;
    for (const detail of ['function', 'type', 'value', 'method']) {
      const relativeLocator = `${locator}:${detail}:${name}`;
      const symbol = await resolve({
        namespace: 'workspai',
        kind: 'symbol',
        relativeLocator,
        caseSensitivity: 'sensitive',
        scope: fact.scope,
      });
      if (symbol.accepted && symbol.value.reference.id === fact.object.id) {
        labels.set(fact.object.id, `entity:symbol:${relativeLocator}`);
        matched = true;
      }
    }
    if (!matched) throw new Error('native symbol identity mismatch');
  }
  const display = (ref: GraphEntityReference): GraphEntityReference => {
    const id = labels.get(ref.id);
    if (!id) throw new Error(`native target missing declaration: ${ref.id}`);
    return { ...ref, id };
  };
  return {
    ...batch,
    facts: batch.facts.map((fact) => ({
      ...fact,
      subject: display(fact.subject),
      object: 'id' in fact.object ? display(fact.object) : fact.object,
    })),
  };
}
