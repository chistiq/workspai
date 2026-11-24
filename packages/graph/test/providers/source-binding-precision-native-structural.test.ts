import { readableSourceFacts } from '../support/readable-source-facts.js';
import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';
import type { GraphFactBatch, GraphProviderInput } from '../../src/contracts/index.js';
import {
  createSourceDeclarationsProvider,
  disposeContentAddressedFactSession,
  runWithContentAddressedFactSession,
  createContentAddressedFactSession,
} from '../../src/providers/index.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);
const scope = { kind: 'project' as const, projectIds: ['binding-precision-native'] as [string] };

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

function digestOf(content: string) {
  return {
    algorithm: 'sha256' as const,
    value: createHash('sha256').update(content).digest('hex'),
  };
}

function input(locator: string, content: string): GraphProviderInput {
  const bytes = new TextEncoder().encode(content);
  return {
    locator,
    mediaType: 'text/plain',
    byteLength: bytes.byteLength,
    digest: digestOf(content),
  };
}

function objectId(batch: GraphFactBatch, predicate: string): string[] {
  return batch.facts
    .filter((fact) => fact.predicate === predicate)
    .map((fact) => ('id' in fact.object ? fact.object.id : ''));
}

function callsFrom(batch: GraphFactBatch, locator: string): string[] {
  return batch.facts
    .filter(
      (fact) =>
        fact.predicate === 'calls' && 'id' in fact.subject && fact.subject.id.includes(locator)
    )
    .map((fact) => ('id' in fact.object ? fact.object.id : ''));
}

describe.skipIf(!nativeComposeReady())(
  'source binding precision with rust structural batch',
  () => {
    let previousStructural: string | undefined;

    beforeEach(() => {
      previousStructural = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
    });

    afterEach(() => {
      if (previousStructural === undefined)
        delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      else process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = previousStructural;
    });

    async function collectNative(
      contents: Readonly<Record<string, string>>
    ): Promise<GraphFactBatch> {
      const native = await createNodeRustWasmGraphNativePort(engineUrl);
      const provider = createSourceDeclarationsProvider({ loadNative: async () => native });
      const inputs = Object.entries(contents).map(([locator, content]) => input(locator, content));
      const session = createContentAddressedFactSession();
      return runWithContentAddressedFactSession(session, async () => {
        try {
          return readableSourceFacts(
            (await provider.collect({
              scope,
              inputs,
              observedAt: '2026-09-13T12:00:00.000Z',
              resolveIdentity: async (identity) => ({
                accepted: true as const,
                issues: [] as const,
                value: {
                  reference: {
                    id: `entity:${identity.kind}:${identity.relativeLocator}`,
                    identityScheme: { id: 'workspai.graph.portable-entity', version: '1' },
                    kind: identity.kind,
                    scope,
                  },
                  normalizedLocator: identity.relativeLocator,
                },
              }),
              readInput: async (requested) =>
                new TextEncoder().encode(contents[requested.locator] ?? ''),
            })) as GraphFactBatch
          );
        } finally {
          disposeContentAddressedFactSession(session);
        }
      });
    }

    it('binds default imports using native clause ownership', async () => {
      const batch = await collectNative({
        'src/lib.ts': 'function actual(): void {}\nexport default actual;\n',
        'src/app.ts':
          "import catalog from './lib.ts';\nexport function run(): void { catalog(); }\n",
      });
      const called = objectId(batch, 'calls');
      expect(called.some((id) => id.includes(':function:actual'))).toBe(true);
      expect(callsFrom(batch, 'src/app.ts').some((id) => id.includes(':function:actual'))).toBe(
        true
      );
    });

    it('follows barrel re-exports via native re-export clauses', async () => {
      const batch = await collectNative({
        'src/lib.ts': 'export function loadItem(): void {}\nfunction hidden(): void {}\n',
        'src/barrel.ts': "export { loadItem } from './lib.ts';\n",
        'src/app.ts':
          "import { loadItem, hidden } from './barrel.ts';\nexport function run(): void { loadItem(); hidden(); }\n",
      });
      const called = objectId(batch, 'calls');
      expect(called.some((id) => id.includes(':function:loadItem'))).toBe(true);
      expect(callsFrom(batch, 'src/app.ts').some((id) => id.includes(':function:hidden'))).toBe(
        false
      );
    });

    it('respects python __all__ visibility with native matrix code view', async () => {
      const batch = await collectNative({
        'src/util.py':
          'def _helper():\n    return 1\ndef public():\n    return 2\n__all__ = ["public"]\n',
        'src/star.py': 'from .util import *\ndef run():\n    public()\n    _helper()\n',
      });
      expect(callsFrom(batch, 'src/star.py').some((id) => id.includes(':function:public'))).toBe(
        true
      );
      expect(callsFrom(batch, 'src/star.py').some((id) => id.includes('_helper'))).toBe(false);
    });
  }
);
