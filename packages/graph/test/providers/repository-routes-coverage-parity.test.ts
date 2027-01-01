import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  GRAPH_IDENTITY_SCHEME,
  type GraphFactBatch,
  type GraphProviderInput,
} from '../../src/contracts/index.js';
import {
  createRepositoryRoutesProvider,
  REPOSITORY_ROUTES_PROVIDER_ID,
} from '../../src/providers/repository-routes.js';

const scope = { kind: 'project' as const, projectIds: ['app'] as [string] };
const utf8 = new TextEncoder();

function input(locator: string, source: string): GraphProviderInput & { readonly text: string } {
  const bytes = utf8.encode(source);
  return {
    locator,
    mediaType: 'text/typescript',
    byteLength: bytes.byteLength,
    digest: {
      algorithm: 'sha256',
      value: createHash('sha256').update(bytes).digest('hex'),
    },
    text: source,
  };
}

function collectionRequest(inputs: readonly (GraphProviderInput & { readonly text: string })[]) {
  const byLocator = new Map(inputs.map((entry) => [entry.locator, entry.text] as const));
  return {
    scope,
    inputs,
    observedAt: '2026-10-02T00:00:00.000Z',
    resolveIdentity: async (identity: {
      readonly kind: string;
      readonly relativeLocator: string;
    }) => ({
      accepted: true as const,
      issues: [] as const,
      value: {
        reference: {
          id: `entity:${identity.kind}:${identity.relativeLocator}`,
          identityScheme: GRAPH_IDENTITY_SCHEME,
          kind: identity.kind,
          scope,
        },
        normalizedLocator: identity.relativeLocator,
      },
    }),
    readInput: async (entry: GraphProviderInput) => utf8.encode(byLocator.get(entry.locator) ?? ''),
  };
}

describe('repository routes stream/collect coverage parity', () => {
  it('counts scanned files separately from route facts and preserves read failures', async () => {
    const provider = createRepositoryRoutesProvider();
    const inputs = [
      input('src/a.ts', 'export const a = 1;'),
      input('src/b.ts', 'export const b = 2;'),
    ];
    const request = collectionRequest(inputs);
    const healthy = (await provider.collect(request)) as GraphFactBatch;
    expect(healthy.facts).toEqual([]);
    expect(healthy.status).toBe('complete');
    expect(healthy.coverage).toEqual([
      { dimension: 'literal-routes', observed: 0 },
      { dimension: 'literal-route-inputs', observed: 2, expected: 2 },
    ]);
    const partial = (await provider.collect({
      ...request,
      readInput: async (entry) => {
        if (entry.locator === 'src/b.ts') throw new Error('unreadable');
        return request.readInput(entry);
      },
    })) as GraphFactBatch;
    expect(partial.status).toBe('partial');
    expect(partial.coverage[1]).toEqual({
      dimension: 'literal-route-inputs',
      observed: 1,
      expected: 2,
    });
    expect(partial.unknownZones).toContainEqual(
      expect.objectContaining({ code: 'graph.route-source-unreadable' })
    );
  });
  it('identifies an unproven HTTP receiver as a producer-owned parser limitation', async () => {
    const provider = createRepositoryRoutesProvider();
    const batch = (await provider.collect(
      collectionRequest([input('src/server.ts', "unknown.get('/real', handler);\n")])
    )) as GraphFactBatch;
    expect(batch.unknownZones).toContainEqual(
      expect.objectContaining({
        code: 'graph.route-receiver-unproven',
        cause: 'parser-limitation',
        provider: REPOSITORY_ROUTES_PROVIDER_ID,
        stage: 'literal-route-extraction',
        classificationOrigin: 'structured-producer',
      })
    );
  });

  it('collect coverage observed matches streamed admitted fact totals', async () => {
    const provider = createRepositoryRoutesProvider();
    const inputs = [
      input(
        'src/server.ts',
        [
          "import express from 'express';",
          'const app = express();',
          "app.get('/health', (_req, res) => res.end('ok'));",
          "app.post('/items', (_req, res) => res.end('created'));",
        ].join('\n')
      ),
      input('src/empty.ts', 'export const unused = 1;\n'),
    ];
    const request = collectionRequest(inputs);

    const collected = (await provider.collect(request)) as GraphFactBatch;
    expect(collected.provider.id).toBe(REPOSITORY_ROUTES_PROVIDER_ID);
    expect(collected.coverage).toEqual([
      {
        dimension: 'literal-routes',
        observed: collected.facts.length,
      },
      { dimension: 'literal-route-inputs', observed: inputs.length, expected: inputs.length },
    ]);
    expect(collected.facts.length).toBeGreaterThan(0);

    if (!provider.partitionStream) throw new Error('partition-stream-missing');
    const streamed: GraphFactBatch[] = [];
    for await (const batch of provider.partitionStream(request)) {
      streamed.push(batch);
    }
    expect(streamed[0]?.facts).toEqual([]);
    expect(streamed[0]?.coverage).toEqual([
      { dimension: 'literal-routes', observed: 0 },
      { dimension: 'literal-route-inputs', observed: 0, expected: inputs.length },
    ]);

    const streamedFacts = streamed.slice(1).flatMap((batch) => batch.facts);
    expect(streamedFacts).toHaveLength(collected.facts.length);
    expect(streamedFacts.map((fact) => fact.factId).sort()).toEqual(
      collected.facts.map((fact) => fact.factId).sort()
    );

    // Product finalize rule: receipt observed=0 becomes streamed fact total.
    expect(streamedFacts.length).toBe(collected.coverage[0]!.observed);
    expect(streamed.at(-1)?.coverage).toEqual([
      { dimension: 'literal-route-inputs', observed: inputs.length, expected: 0 },
    ]);
  });

  it('keeps per-input stream coverage local (not receipt placeholder semantics)', async () => {
    const provider = createRepositoryRoutesProvider();
    const inputs = [
      input(
        'src/only.ts',
        [
          "import express from 'express';",
          'const app = express();',
          "app.get('/x', () => {});",
        ].join('\n')
      ),
    ];
    const request = collectionRequest(inputs);
    if (!provider.partitionStream) throw new Error('partition-stream-missing');
    const batches: GraphFactBatch[] = [];
    for await (const batch of provider.partitionStream(request)) {
      batches.push(batch);
    }
    const data = batches.slice(1).filter((batch) => batch.facts.length > 0);
    expect(data).toHaveLength(1);
    expect(data[0]!.coverage[0]).toEqual({
      dimension: 'literal-routes',
      observed: data[0]!.facts.length,
    });
    expect(data[0]!.coverage[0]!.observed).toBeGreaterThan(0);
  });
});
