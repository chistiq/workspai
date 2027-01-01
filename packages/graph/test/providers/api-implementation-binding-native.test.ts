import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { scanApiBindingsNative } from '../../src/providers/api-implementation-binding-native.js';
import { adjudicateApiBindingsNative } from '../../src/providers/api-implementation-binding-native.js';
import { scanApiBindingsBatchNative } from '../../src/providers/api-implementation-binding-native.js';
import { createApiImplementationBindingProvider } from '../../src/providers/api-implementation-binding.js';
import type { GraphNativePort } from '../../src/ports/index.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';

it('binds only declared, imported-framework routes in Rust and ignores code decoys', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled Rust port');
  const source = [
    "import { Router as makeRouter } from 'express';",
    'const router = makeRouter();',
    'function listItems() {}',
    "router.get('/v1/items.a', listItems);",
    'const decoy = "router.get(\'/v1/items.a\', listItems)";',
    "// router.get('/v1/items.a', listItems)",
    "const map = new Map(); map.get('/v1/items.a', listItems);",
  ].join('\n');
  expect(
    scanApiBindingsNative(native, 'src/routes.ts', source, [
      { operationId: 'listItems', title: 'List', method: 'GET', route: '/v1/items.a' },
      { operationId: 'listItems', title: 'List', method: 'POST', route: '/v1/items.a' },
      { operationId: 'missingHandler', title: 'Missing', method: 'GET', route: '/v1/items.a' },
    ])
  ).toEqual([0]);
  expect(
    scanApiBindingsNative(native, 'src/routes.g.ts', source, [
      { operationId: 'listItems', title: 'List', method: 'GET', route: '/v1/items.a' },
    ])
  ).toEqual([]);
});

it('fails closed on malformed Rust response framing', () => {
  const native = {
    sourcePipelineCommand: () => ({
      status: 'complete' as const,
      bytes: new Uint8Array([1, 2, 3]),
    }),
  } as unknown as GraphNativePort;
  expect(() =>
    scanApiBindingsNative(native, 'src/routes.ts', '', [
      { operationId: 'op', title: 'Operation', method: 'GET', route: '/' },
    ])
  ).toThrow('api-binding-wire');
});

it('batch scans multiple files with independent rejection and one shared operation table', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled Rust port');
  let batchCalls = 0;
  const countedNative = {
    ...native,
    sourcePipelineCommand: (
      ...args: Parameters<NonNullable<GraphNativePort['sourcePipelineCommand']>>
    ) => {
      batchCalls += 1;
      return native.sourcePipelineCommand!(...args);
    },
  } as GraphNativePort;
  const operations = [{ operationId: 'listItems', title: 'List', method: 'GET', route: '/items' }];
  const scans = scanApiBindingsBatchNative(countedNative, operations, [
    {
      locator: 'src/routes.ts',
      source: [
        "import { Router as makeRouter } from 'express';",
        'const router = makeRouter();',
        'function listItems() {}',
        "router.get('/items', listItems);",
      ].join('\n'),
    },
    { locator: 'src/generated.g.ts', source: "router.get('/items', listItems);" },
    { locator: 'src/too-large.ts', source: 'x'.repeat(2 * 1024 * 1024 + 1) },
  ]);
  expect(scans).toEqual([
    { accepted: true, operationIndexes: [0] },
    { accepted: true, operationIndexes: [] },
    { accepted: false, operationIndexes: [] },
  ]);
  expect(batchCalls).toBe(1);
});

it('adjudicates cross-file ambiguity and unbound operations in Rust', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled Rust port');
  const adjudication = adjudicateApiBindingsNative(
    native,
    [
      {
        contractLocator: 'api/openapi.json',
        operationId: 'getItems',
        title: 'Items',
        method: 'GET',
        route: '/items',
      },
      {
        contractLocator: 'api/openapi.json',
        operationId: 'missing',
        title: 'Missing',
        method: 'POST',
        route: '/items',
      },
    ],
    ['src/a.ts', 'src/b.ts'],
    [
      { operationIndex: 0, sourceIndex: 1 },
      { operationIndex: 0, sourceIndex: 0 },
      { operationIndex: 0, sourceIndex: 1 },
    ]
  );
  expect(adjudication).toEqual({
    matches: [],
    ambiguous: [{ operationIndex: 0, sourceIndexes: [0, 1] }],
    unbound: [1],
  });
});

it('owns API binding identity and WGF projection in Rust for materialized and compact consumers', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled Rust port');
  const contents: Record<string, string> = {
    'openapi.yaml': [
      'openapi: 3.0.3',
      'info:',
      '  title: Catalog',
      'paths:',
      '  /items:',
      '    get:',
      '      operationId: listItems',
      '      responses:',
      '        "200": { description: ok }',
    ].join('\n'),
    'src/routes.ts': [
      "import express from 'express';",
      'const app = express();',
      'function listItems() {}',
      "app.get('/items', listItems);",
    ].join('\n'),
  };
  const inputs = Object.entries(contents).map(([locator, content]) => ({
    locator,
    mediaType: 'text/plain',
    byteLength: Buffer.byteLength(content),
    digest: {
      algorithm: 'sha256',
      value: locator === 'openapi.yaml' ? 'a'.repeat(64) : 'b'.repeat(64),
    },
  }));
  const resolveIdentity = vi.fn(() => {
    throw new Error('TypeScript identity path must not run');
  });
  const request: GraphProviderCollectionRequest = {
    scope: { kind: 'project', projectIds: ['project:api-native'] },
    observedAt: '2026-10-18T12:00:00.000Z',
    inputs,
    readInput: async (input: { locator: string }) => Buffer.from(contents[input.locator]!),
    resolveIdentity,
  };
  const provider = createApiImplementationBindingProvider({ native });
  const materialized = (await provider.collect(request)) as GraphFactBatch;
  expect(materialized.facts).toHaveLength(1);
  expect(materialized.facts[0]).toMatchObject({
    factId: `fact:api-binding:00000000:${'b'.repeat(64)}`,
    factType: 'contract.api-implementation',
    predicate: 'implements',
    subject: { kind: 'file' },
    object: { kind: 'endpoint' },
    provenance: { id: provider.manifest.id, version: provider.manifest.version },
  });
  expect(resolveIdentity).not.toHaveBeenCalled();
  const compact = (await provider.collect({
    ...request,
    consumeObservedEdgeNativeCompact: true,
  })) as GraphFactBatch;
  expect(compact.facts).toEqual([]);
  expect(compact.nativeCompactBatch?.factCount).toBe(1);
  const decoded = native.canonicalizeFactBatch!(compact.nativeCompactBatch!.bytes);
  expect(decoded.status).toBe('complete');
  expect(JSON.parse(decoded.canonical[0]!).factId).toBe(compact.nativeCompactBatch!.factIds[0]);
});

it('does not choose a handler when two source files register the same operation', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled Rust port');
  const contents: Record<string, string> = {
    'openapi.json': JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'API', version: '1' },
      paths: {
        '/items': {
          get: { operationId: 'listItems', responses: { 200: { description: 'ok' } } },
          post: { operationId: 'createItem', responses: { 201: { description: 'ok' } } },
        },
      },
    }),
    'src/a.ts': [
      "import express from 'express';",
      'const app = express();',
      'function listItems() {}',
      "app.get('/items', listItems);",
    ].join('\n'),
    'src/b.ts': [
      "import express from 'express';",
      'const app = express();',
      'function listItems() {}',
      "app.get('/items', listItems);",
    ].join('\n'),
  };
  const inputs = Object.entries(contents).map(([locator, content]) => ({
    locator,
    mediaType: 'text/plain',
    byteLength: Buffer.byteLength(content),
    digest: {
      algorithm: 'sha256',
      value:
        locator === 'openapi.json'
          ? 'a'.repeat(64)
          : locator === 'src/a.ts'
            ? 'b'.repeat(64)
            : 'c'.repeat(64),
    },
  }));
  const batch = (await createApiImplementationBindingProvider({ native }).collect({
    scope: { kind: 'project', projectIds: ['project:api-ambiguous'] },
    observedAt: '2026-10-18T12:00:00.000Z',
    inputs,
    readInput: async (input: { locator: string }) => Buffer.from(contents[input.locator]!),
    resolveIdentity: () => {
      throw new Error('TypeScript identity path must not run');
    },
  })) as GraphFactBatch;
  expect(batch.facts).toEqual([]);
  expect(batch.unknownZones).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'graph.api-binding-ambiguous', scope: 'openapi.json' }),
    ])
  );
  expect(batch.unknownZones).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'graph.api-binding-unbound', scope: 'openapi.json' }),
    ])
  );
});
