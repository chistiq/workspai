import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { consumePartitions, pullFactPartitions } from '../../src/application/partition-producer.js';
import {
  createLocatorFactShardStore,
  runWithLocatorFactShardStore,
} from '../../src/application/locator-fact-shards.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  type GraphFactBatch,
  type GraphProviderCollectionRequest,
  type GraphWorkspaceFact,
} from '../../src/contracts/index.js';
import { encodeFactBatchIdentity } from '../../src/conformance/portable-identifier-codec.js';
import {
  createLanguageImportsProvider,
  createSourceDeclarationsProvider,
  LANGUAGE_IMPORTS_PROVIDER_ID,
  SOURCE_DECLARATIONS_PROVIDER_ID,
} from '../../src/providers/index.js';

const digest = Object.freeze({
  algorithm: 'sha256' as const,
  value: createHash('sha256').update('fixture').digest('hex'),
});
const scope = Object.freeze({
  kind: 'project' as const,
  projectIds: ['project:stream-bounded'] as [string],
});

function collectionRequest(
  inputs: GraphProviderCollectionRequest['inputs'],
  signal?: AbortSignal
): GraphProviderCollectionRequest {
  return {
    scope,
    inputs,
    observedAt: '2026-09-25T00:00:00.000Z',
    signal,
    resolveIdentity: async (identity) => ({
      accepted: true as const,
      issues: [] as const,
      value: {
        reference: {
          id: `entity:workspai:${identity.kind}:sha256:${digest.value}`,
          identityScheme: GRAPH_IDENTITY_SCHEME,
          kind: identity.kind,
          scope,
        },
        normalizedLocator: identity.relativeLocator,
      },
    }),
    readInput: async (input, options) => {
      if (options.signal?.aborted) throw new Error('read-cancelled');
      const source = input.locator.endsWith('.py')
        ? 'import os\n'
        : 'import { peer } from "./peer.js";\nexport function run() { return peer; }\n';
      return new TextEncoder().encode(source);
    },
  };
}

async function factIdsFromStream(
  provider: {
    partitionStream?: (request: GraphProviderCollectionRequest) => AsyncIterable<GraphFactBatch>;
  },
  request: GraphProviderCollectionRequest
): Promise<string[]> {
  if (!provider.partitionStream) throw new Error('partition-stream-missing');
  const ids: string[] = [];
  for await (const batch of provider.partitionStream(request)) {
    for (const fact of batch.facts) ids.push(fact.factId);
  }
  return ids;
}

async function nonEmptyPartitionShape(
  provider: {
    partitionStream?: (request: GraphProviderCollectionRequest) => AsyncIterable<GraphFactBatch>;
  },
  request: GraphProviderCollectionRequest
): Promise<readonly string[]> {
  if (!provider.partitionStream) throw new Error('partition-stream-missing');
  const shape: string[] = [];
  for await (const batch of provider.partitionStream(request)) {
    if (batch.facts.length === 0) continue;
    shape.push(
      JSON.stringify({
        batchId: batch.batchId,
        locator: batch.inputs[0]?.locator,
        semanticSubpartition: batch.semanticSubpartition ?? 0,
        factIds: batch.facts.map((fact) => fact.factId),
      })
    );
  }
  return shape;
}

describe('bounded provider partition streams', () => {
  it('yields an empty receipt before any locator batch on source-declarations', async () => {
    const provider = createSourceDeclarationsProvider();
    if (!provider.partitionStream) throw new Error('partition-stream-missing');
    let sawReceipt = false;
    let sawLocatorFacts = false;
    for await (const batch of provider.partitionStream(
      collectionRequest([
        {
          locator: 'src/a.ts',
          mediaType: 'text/typescript',
          byteLength: 12,
          digest,
        },
        {
          locator: 'src/b.ts',
          mediaType: 'text/typescript',
          byteLength: 12,
          digest,
        },
      ])
    )) {
      if (batch.facts.length === 0 && batch.coverage.length > 0) {
        expect(sawLocatorFacts).toBe(false);
        sawReceipt = true;
        continue;
      }
      sawLocatorFacts = batch.facts.length > 0 || batch.processing.length > 0;
      if (sawReceipt)
        expect(batch.batchId).toBe(
          encodeFactBatchIdentity(SOURCE_DECLARATIONS_PROVIDER_ID, batch.inputs[0]!.locator)
        );
    }
    expect(sawReceipt).toBe(true);
  });

  it('bounds in-flight partitions when draining a provider fact stream', async () => {
    const provider = createLanguageImportsProvider();
    if (!provider.partitionStream) throw new Error('partition-stream-missing');
    const request = collectionRequest([
      {
        locator: 'src/a.py',
        mediaType: 'text/x-python',
        byteLength: 40,
        digest,
      },
      {
        locator: 'src/b.py',
        mediaType: 'text/x-python',
        byteLength: 40,
        digest,
      },
    ]);

    async function* streamedFacts(): AsyncGenerator<GraphWorkspaceFact> {
      for await (const batch of provider.partitionStream!(request)) {
        for (const fact of batch.facts) yield fact;
      }
    }

    let peakFacts = 0;
    await consumePartitions(
      pullFactPartitions(
        streamedFacts(),
        {
          partitionId: 'language-imports-stream',
          providerId: LANGUAGE_IMPORTS_PROVIDER_ID,
          sourceIdentity: 'stream-fixture',
          sourceDigest: digest.value,
          streaming: 'bounded',
        },
        { maxFacts: 2, maxBytes: 256 * 1024 }
      ),
      { maxFacts: 2, maxBytes: 256 * 1024, maxInFlight: 1 },
      async (partition) => {
        peakFacts = Math.max(peakFacts, partition.facts.length);
      }
    );
    expect(peakFacts).toBeLessThanOrEqual(2);
  });

  it('matches collect factIds when streaming language imports', async () => {
    const provider = createLanguageImportsProvider();
    const request = collectionRequest([
      {
        locator: 'src/a.py',
        mediaType: 'text/x-python',
        byteLength: 40,
        digest,
      },
    ]);
    const collected = (await provider.collect(request)) as GraphFactBatch;
    const streamed = await factIdsFromStream(provider, request);
    expect([...streamed].sort()).toEqual(collected.facts.map((fact) => fact.factId).sort());
    expect(collected.facts.length).toBeGreaterThan(0);
    expect(collected.contract).toBe(GRAPH_FACT_BATCH_CONTRACT);
  });

  it('keeps source-declaration partition identities stable when locator shards are reused', async () => {
    const store = createLocatorFactShardStore();
    const provider = createSourceDeclarationsProvider();
    const request = collectionRequest([
      {
        locator: 'src/a.ts',
        mediaType: 'text/typescript',
        byteLength: 80,
        digest,
      },
      {
        locator: 'src/peer.ts',
        mediaType: 'text/typescript',
        byteLength: 80,
        digest,
      },
    ]);
    try {
      const cold = await runWithLocatorFactShardStore(store, () =>
        nonEmptyPartitionShape(provider, request)
      );
      const warm = await runWithLocatorFactShardStore(store, () =>
        nonEmptyPartitionShape(provider, request)
      );
      expect(cold.length).toBeGreaterThan(0);
      expect(warm).toEqual(cold);
    } finally {
      store.dispose();
    }
  });

  it('fails closed when collection is cancelled', async () => {
    const provider = createSourceDeclarationsProvider();
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.collect(
        collectionRequest(
          [
            {
              locator: 'src/cancel.ts',
              mediaType: 'text/typescript',
              byteLength: 8,
              digest,
            },
          ],
          controller.signal
        )
      )
    ).rejects.toThrow(/cancelled/);
  });

  it('rejects duplicate locators fail-closed in source-declarations stream', async () => {
    const provider = createSourceDeclarationsProvider();
    if (!provider.partitionStream) throw new Error('partition-stream-missing');
    const input = {
      locator: 'src/dup.ts',
      mediaType: 'text/typescript',
      byteLength: 8,
      digest,
    };
    const iterator = provider
      .partitionStream(collectionRequest([input, input]))
      [Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow('graph.provider-input-locator-duplicate');
  });

  it('exposes partitionStream on high-volume providers including source-declarations', () => {
    expect(typeof createSourceDeclarationsProvider().partitionStream).toBe('function');
    expect(typeof createLanguageImportsProvider().partitionStream).toBe('function');
  });
});
