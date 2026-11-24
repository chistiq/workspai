import { describe, expect, it } from 'vitest';

import {
  BoundedSemanticBuffer,
  consumePartitions,
  pullFactPartitions,
  SemanticRecordLimitError,
  SEMANTIC_PARTITION_BYTE_LIMIT,
  factEncodedBytes,
} from '../../src/application/partition-producer.js';
import type { GraphWorkspaceFact } from '../../src/contracts/index.js';

function fact(index: number): GraphWorkspaceFact {
  return {
    factId: `fact:${index}`,
    factType: 'source.import',
    subject: {
      id: `file:${index}`,
      identityScheme: 'workspai',
      kind: 'file',
      scope: { kind: 'project', projectIds: ['app'] },
    },
    predicate: 'imports',
    object: {
      id: `module:${index}`,
      identityScheme: 'workspai',
      kind: 'module',
      scope: { kind: 'project', projectIds: ['app'] },
    },
    scope: { kind: 'project', projectIds: ['app'] },
    evidence: [
      {
        id: `evidence:${index}`,
        sourceKind: 'source-file',
        relativeLocator: `src/${index}.ts`,
        digest: { algorithm: 'sha256', value: 'ab'.repeat(32) },
      },
    ],
    provenance: { id: 'provider', version: '1' },
    derivation: 'extracted',
    authority: 'observed',
    confidence: 1,
    freshness: { status: 'current' },
    truthLifecycle: { invalidatedBy: ['input-change'] },
    observedAt: '2026-09-08T12:00:00.000Z',
    inputDigest: { algorithm: 'sha256', value: 'ab'.repeat(32) },
    unknownZones: [],
    extensions: { payload: 'x'.repeat(512) },
  } as unknown as GraphWorkspaceFact;
}

describe('bounded partition producer', () => {
  it('retains one configured shard while streaming a large fact volume', async () => {
    const total = 4_000;
    async function* facts(): AsyncGenerator<GraphWorkspaceFact> {
      for (let index = 0; index < total; index += 1) yield fact(index);
    }
    let seen = 0;
    let peakFacts = 0;
    let peakBytes = 0;
    await consumePartitions(
      pullFactPartitions(
        facts(),
        {
          partitionId: 'synthetic',
          providerId: 'provider',
          sourceIdentity: 'synthetic',
          sourceDigest: 'ab'.repeat(32),
          streaming: 'bounded',
        },
        { maxFacts: 4, maxBytes: 64 * 1024 }
      ),
      { maxFacts: 4, maxBytes: 64 * 1024, maxInFlight: 1 },
      async (partition) => {
        seen += partition.facts.length;
        peakFacts = Math.max(peakFacts, partition.facts.length);
        peakBytes = Math.max(peakBytes, partition.metadata.encodedBytes);
        expect(partition.metadata.streaming).toBe('bounded');
      }
    );
    expect(seen).toBe(total);
    expect(peakFacts).toBeLessThanOrEqual(4);
    expect(peakBytes).toBeLessThanOrEqual(64 * 1024);
  });

  it('bounds peak retained bytes independently of the fact count', () => {
    const buffer = new BoundedSemanticBuffer(
      { providerId: 'provider', sourceLocator: 'CODEOWNERS' },
      64 * 1024
    );
    let total = 0;
    let emitted = 0;
    for (let index = 0; index < 400; index += 1) {
      const item = fact(index);
      total += factEncodedBytes(item);
      const flushed = buffer.push(item);
      if (flushed) emitted += flushed.length;
    }
    const tail = buffer.finish();
    if (tail) emitted += tail.length;
    expect(emitted).toBe(400);
    expect(total).toBeGreaterThan(buffer.peakRetainedBytes);
    expect(buffer.peakRetainedBytes).toBeLessThanOrEqual(64 * 1024);
    expect(buffer.peakRetainedBytes).toBeLessThanOrEqual(SEMANTIC_PARTITION_BYTE_LIMIT);
  });

  it('fails one oversized semantic record with structured evidence', () => {
    const buffer = new BoundedSemanticBuffer(
      { providerId: 'provider', sourceLocator: 'CODEOWNERS' },
      32
    );
    expect(() => buffer.push(fact(1))).toThrow(SemanticRecordLimitError);
    try {
      buffer.push(fact(1));
    } catch (error) {
      expect(error).toBeInstanceOf(SemanticRecordLimitError);
      const limit = error as SemanticRecordLimitError;
      expect(limit.evidence).toMatchObject({
        code: 'GRAPH_SEMANTIC_RECORD_LIMIT',
        providerId: 'provider',
        sourceLocator: 'CODEOWNERS',
        factId: 'fact:1',
        limitBytes: 32,
      });
      expect(limit.evidence.encodedBytes).toBeGreaterThan(32);
    }
  });

  it('refuses a partition window above the 8 MiB semantic limit', () => {
    expect(
      () =>
        new BoundedSemanticBuffer(
          { providerId: 'provider', sourceLocator: 'CODEOWNERS' },
          SEMANTIC_PARTITION_BYTE_LIMIT + 1
        )
    ).toThrow('partition-limit');
  });
});
