import { describe, expect, it } from 'vitest';
import { assertNativeIdentityBatchExecution } from '../../src/application/native-identity-telemetry.js';

const good = {
  nativeUniqueInputs: 1,
  nativeConsumers: 2,
  rejectedConsumers: 0,
  typescriptFallbackConsumers: 0,
  batchCalls: 1,
  cacheHits: 1,
  typescriptScalarResolverConsumers: 20,
};

describe('native identity cold execution qualification', () => {
  it('requires real positive execution and preserves visible scalar compatibility', () => {
    expect(() => assertNativeIdentityBatchExecution(good)).not.toThrow();
    expect(() => assertNativeIdentityBatchExecution(undefined)).toThrow('required');
    expect(() => assertNativeIdentityBatchExecution({ ...good, nativeUniqueInputs: 0 })).toThrow(
      'unused'
    );
    expect(() => assertNativeIdentityBatchExecution({ ...good, batchCalls: 0 })).toThrow('unused');
  });
  it('rejects forged non-finite, negative, fractional or missing counters', () => {
    for (const value of [Infinity, NaN, -1, 0.5, undefined])
      expect(() =>
        assertNativeIdentityBatchExecution({ ...good, batchCalls: value as number })
      ).toThrow('counts');
  });
  it('keeps scalar compatibility decomposition bounded and complete', () => {
    expect(() =>
      assertNativeIdentityBatchExecution({ ...good, typescriptIdentityDigestCalls: 1 })
    ).not.toThrow();
    expect(() =>
      assertNativeIdentityBatchExecution({ ...good, typescriptIdentityDigestCalls: Infinity })
    ).toThrow('digest-accounting');
    expect(() =>
      assertNativeIdentityBatchExecution({
        ...good,
        typescriptScalarResolverByKind: { module: 20 },
      })
    ).not.toThrow();
    expect(() =>
      assertNativeIdentityBatchExecution({
        ...good,
        typescriptScalarResolverByKind: { module: 19 },
      })
    ).toThrow('scalar-accounting');
    expect(() =>
      assertNativeIdentityBatchExecution({
        ...good,
        typescriptScalarResolverByKind: { module: Infinity },
      })
    ).toThrow('scalar-accounting');
    const tooMany = Object.fromEntries(Array.from({ length: 66 }, (_, i) => [`kind${i}`, 0]));
    expect(() =>
      assertNativeIdentityBatchExecution({ ...good, typescriptScalarResolverByKind: tooMany })
    ).toThrow('scalar-accounting');
  });

  it('rejects fallback or incomplete cache/consumer evidence', () => {
    expect(() =>
      assertNativeIdentityBatchExecution({ ...good, typescriptFallbackConsumers: 1 })
    ).toThrow('fallback');
    expect(() => assertNativeIdentityBatchExecution({ ...good, rejectedConsumers: 1 })).toThrow(
      'fallback'
    );
    expect(() => assertNativeIdentityBatchExecution({ ...good, nativeConsumers: 0 })).toThrow(
      'coverage'
    );
    expect(() => assertNativeIdentityBatchExecution({ ...good, cacheHits: 3 })).toThrow('coverage');
  });
});
