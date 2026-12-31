import { describe, it, expect } from 'vitest';
import {
  canonicalFactKeysFromNative,
  compactFactRejectReason,
  encodeCompactFactBatch,
  encodeCompactFactBatchWire,
  readCompactFactBatchCount as count,
} from '../../src/application/compact-fact-ir.js';
import {
  validateGraphFactBatch,
  GraphProviderAdmissionError,
} from '../../src/conformance/foundation.js';
import { requestForFacts } from './fixtures/replay-stream-fixture.js';

const fact = requestForFacts(1).sources[0]!.batch.facts[0]!;
const evidence = fact.evidence[0]!;
function modified(fields: Record<string, unknown>) {
  return { ...fact, ...fields } as typeof fact;
}

describe('compact fact transport limits', () => {
  it('checks version, magic and bounded fixed or variable length counts at a nonzero offset', () => {
    const batch = Array.from({ length: 129 }, (_, i) => ({ ...fact, factId: String(i) }));
    for (const version of [1, 2] as const) {
      const bytes = encodeCompactFactBatchWire(batch, version)!.bytes;
      const data = new Uint8Array(bytes.length + 1).subarray(1);
      data.set(bytes);
      expect(count(data)).toBe(129);
      for (let i = 0; i < 4; i++) {
        data[i] = 0;
        expect(count(data)).toBeUndefined();
        data.set(bytes);
      }
      data[4] = 3;
      expect(count(data)).toBeUndefined();
      data.set(bytes);
      data.fill(0, 8);
      expect(count(data)).toBeUndefined();
      data.fill(255, 8);
      expect(count(data.subarray(0, 12))).toBeUndefined();
      expect(count(data)).toBeUndefined();
    }
    expect(count(new Uint8Array(24 * 1024 * 1024 + 1))).toBeUndefined();
    expect(count(new Uint8Array(11))).toBeUndefined();
    expect(encodeCompactFactBatchWire([fact], 3 as 2)).toBeUndefined();
    expect(encodeCompactFactBatch([])).toBeUndefined();
    expect(encodeCompactFactBatch(Array(8193).fill(fact))).toBeUndefined();
  });
  it('preserves literal types, extended digest fields, renewal and large string tables', () => {
    for (const [kind, value] of [
      ['string', 'a'.repeat(70000)],
      ['boolean', false],
      ['number', 0],
      ['null', null],
    ]) {
      const item = modified({
        object: { kind, value },
        evidence: [{ ...evidence, digest: { ...evidence.digest, canonicalization: 'json' } }],
        freshness: { status: 'current', renewal: 'manual' },
        extensions: { tag: 'value' },
      });
      expect(count(encodeCompactFactBatch([item])!.bytes)).toBe(1);
    }
  });
  const invalid: [string, Record<string, unknown>][] = [
    ['unknown-zones', { unknownZones: ['unknown'] }],
    ...[{ aliases: ['other'] }, { kind: 1 }, { id: 2 }, { extra: true }].map(
      (patch) =>
        ['subject', { subject: { ...fact.subject, ...patch } }] as [string, Record<string, unknown>]
    ),
    ['object-entity', { object: { ...fact.object, extra: true } }],
    ['literal', { object: { kind: 'number', value: Infinity } }],
    ['literal', { object: { kind: 'boolean', value: 1 } }],
    ['literal', { object: { kind: 'null', value: 'null' } }],
    ['lifecycle', { truthLifecycle: { invalidatedBy: Array(9).fill('input-change') } }],
    ['extensions', { extensions: {} }],
    ['extensions', { extensions: { tag: true } }],
    [
      'extensions',
      { extensions: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, 'x'])) },
    ],
    ['freshness', { freshness: { status: 'current', extra: true } }],
    ['freshness', { freshness: Object.create({ renewal: 'auto' }) }],
    ['provenance', { provenance: {} }],
    ['evidence', { evidence: Array(65).fill(evidence) }],
    ...[
      { extra: 1 },
      { id: null },
      { relativeLocator: 0 },
      { sourceKind: 1 },
      { digest: null },
      { digest: { algorithm: 0 } },
      { digest: { algorithm: 'sha256', value: 1 } },
      { digest: { ...evidence.digest, extra: true } },
    ].map(
      (patch) =>
        ['evidence', { evidence: [{ ...evidence, ...patch }] }] as [string, Record<string, unknown>]
    ),
  ];
  it.each(invalid)('rejects lossy %s encoding', (reason, patch) => {
    const item = modified(patch);
    expect(compactFactRejectReason(item)).toBe(reason);
    expect(encodeCompactFactBatch([fact, item])).toBeUndefined();
  });
  it('falls back per contiguous batch and preserves input order even for incomplete native keys', () => {
    const invalidScope = { id: NaN };
    for (const patch of [
      { inputDigest: invalidScope },
      { scope: invalidScope },
      { subject: { ...fact.subject, scope: invalidScope } },
      { object: { ...fact.object, scope: invalidScope } },
    ]) {
      const item = modified(patch);
      expect(encodeCompactFactBatch([item])).toBeUndefined();
      expect(
        canonicalFactKeysFromNative(
          [item],
          () => ['native'],
          () => 'reference'
        )
      ).toEqual(['reference']);
    }
    const gap = modified({ factId: 'gap', unknownZones: ['unknown'] });
    const inputs = [fact, gap, fact, fact];
    for (const keys of [undefined, [], ['only'], ['a', 'b'], new Array<string>(2)]) {
      const out = canonicalFactKeysFromNative(
        inputs,
        (bytes) => (count(bytes) === 1 ? ['first'] : keys),
        (f) => f.factId
      );
      expect(out).toEqual([
        'first',
        'gap',
        keys?.[0] === 'a' ? 'a' : fact.factId,
        keys?.[1] ?? fact.factId,
      ]);
    }
  });
});

describe('compact provider admission', () => {
  const { batch, manifest } = requestForFacts(2).sources[0]!;
  const compact = {
    factCount: 2,
    factIds: batch.facts.map((f) => f.factId),
    bytes: encodeCompactFactBatch(batch.facts)!.bytes,
  };
  const input = { ...batch, facts: [], nativeCompactBatch: compact };
  function reject(value: unknown, code: string, provider = manifest) {
    let executed = false;
    const result = validateGraphFactBatch(value, provider, {
      admitCompactBatch: () => {
        executed = true;
        return { status: 'failed' };
      },
    });
    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.issues.map((i) => i.code)).toContain('GRAPH_' + code);
    expect(executed).toBe(false);
  }
  it('rejects malformed counts, missing keys and mixed representations before execution', () => {
    const invalid = 'FACT_BATCH_NATIVE_COMPACT_INVALID';
    for (const patch of [
      null,
      { factCount: 0 },
      { factCount: NaN },
      { factIds: [] },
      { factIds: [null, 'b'] },
      { bytes: 'invalid' },
      { bytes: new Uint8Array(0) },
      { bytes: new Uint8Array(8) },
    ]) {
      reject(
        { ...input, nativeCompactBatch: patch === null ? null : { ...compact, ...patch } },
        invalid
      );
    }
    reject(
      { ...input, nativeCompactBatch: { ...compact, factIds: ['a', 'a'] } },
      'FACT_ID_DUPLICATE'
    );
    reject(
      { ...input, nativeCompactBatch: { ...compact, factCount: 1, factIds: ['a'] } },
      'FACT_BATCH_NATIVE_COMPACT_COUNT_MISMATCH'
    );
    reject({ ...input, facts: batch.facts }, 'FACT_BATCH_NATIVE_COMPACT_MIXED');
    reject(input, 'FACT_BATCH_NATIVE_COMPACT_FAMILY', {
      ...manifest,
      capabilities: { ...manifest.capabilities, factFamilies: [] },
    });
    expect(new GraphProviderAdmissionError([]).message).toBe('GRAPH_FACT_BATCH_INVALID');
  });
  it('checks both wire headers and bounds the error list for bulk invalid identifiers', () => {
    for (const version of [1, 2] as const) {
      const { bytes } = encodeCompactFactBatchWire(batch.facts, version)!;
      for (const offset of [0, 1, 2, 3, 4, 8]) {
        const damaged = bytes.slice();
        damaged.fill(0, offset, offset === 8 ? 12 : offset + 1);
        reject(
          { ...input, nativeCompactBatch: { ...compact, bytes: damaged } },
          'FACT_BATCH_NATIVE_COMPACT_INVALID'
        );
      }
    }
    const overflow = compact.bytes.slice(0, 13);
    overflow.fill(255, 8);
    for (const bytes of [overflow, overflow.subarray(0, 12)])
      reject(
        { ...input, nativeCompactBatch: { ...compact, bytes } },
        'FACT_BATCH_NATIVE_COMPACT_INVALID'
      );
    const many = Array(110).fill(fact);
    const result = validateGraphFactBatch(
      {
        ...input,
        nativeCompactBatch: {
          bytes: encodeCompactFactBatch(many)!.bytes,
          factCount: 110,
          factIds: many.map(() => null),
        },
      },
      manifest
    );
    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.issues).toHaveLength(100);
  });
  it.each([
    ['FAMILY', 'FACT_FAMILY_NOT_DECLARED'],
    ['ENTITY', 'ENTITY_KIND_NOT_DECLARED'],
    ['PROVIDER', 'FACT_PROVENANCE_MISMATCH'],
    ['CLAIM', 'FACT_CLAIM_SEMANTICS_INVALID'],
    ['OWNERSHIP', 'FACT_BATCH_NATIVE_COMPACT_OWNERSHIP'],
    ['SCOPE', 'FACT_SCOPE_MISMATCH'],
    ['DUPLICATE', 'FACT_ID_DUPLICATE'],
    ['COUNT', 'FACT_BATCH_LIMIT_EXCEEDED'],
    ['UNKNOWN', 'FACT_BATCH_NATIVE_COMPACT_INVALID'],
  ])('maps native rejection %s to its public diagnostic', (suffix, expected) => {
    const result = validateGraphFactBatch(input, manifest, {
      admitCompactBatch: () => ({
        status: 'rejected',
        rejectionCode: 'GRAPH_NATIVE_COMPACT_ADMIT_' + suffix,
      }),
    });
    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.issues.map((i) => i.code)).toContain('GRAPH_' + expected);
  });
  it('rejects an unreadable native admission receipt', () => {
    const result = validateGraphFactBatch(input, manifest, {
      admitCompactBatch: () => ({ status: 'complete', receiptBytes: new Uint8Array(1) }),
    });
    expect(result.accepted).toBe(false);
    if (!result.accepted)
      expect(result.issues.map((i) => i.code)).toContain('GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID');
  });
});
