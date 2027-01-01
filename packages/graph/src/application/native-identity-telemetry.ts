import type { GraphRepoBuildMetrics } from './repo-build-types.js';

/** Cold product identity qualification; scalar compatibility is reported separately. */
export function assertNativeIdentityBatchExecution(
  counts: GraphRepoBuildMetrics['nativeIdentity']
): void {
  if (!counts) throw new Error('native-identity-execution-required');
  for (const name of [
    'nativeUniqueInputs',
    'nativeConsumers',
    'rejectedConsumers',
    'typescriptFallbackConsumers',
    'batchCalls',
    'cacheHits',
    'typescriptScalarResolverConsumers',
  ] as const) {
    if (!Number.isSafeInteger(counts[name]) || counts[name] < 0)
      throw new Error('native-identity-execution-counts');
  }
  if (
    counts.typescriptIdentityDigestCalls !== undefined &&
    (!Number.isSafeInteger(counts.typescriptIdentityDigestCalls) ||
      counts.typescriptIdentityDigestCalls < 0)
  )
    throw new Error('native-identity-digest-accounting');
  if (counts.typescriptScalarResolverByKind) {
    const entries = Object.entries(counts.typescriptScalarResolverByKind);
    if (
      entries.length > 65 ||
      entries.some(
        ([kind, value]) => kind.length > 128 || !Number.isSafeInteger(value) || value < 0
      ) ||
      entries.reduce((total, [, value]) => total + value, 0) !==
        counts.typescriptScalarResolverConsumers
    )
      throw new Error('native-identity-scalar-accounting');
  }
  if (counts.nativeUniqueInputs === 0 || counts.batchCalls === 0)
    throw new Error('native-identity-execution-unused');
  if (
    counts.nativeConsumers < counts.nativeUniqueInputs ||
    counts.cacheHits > counts.nativeConsumers + counts.rejectedConsumers
  )
    throw new Error('native-identity-execution-coverage');
  if (counts.typescriptFallbackConsumers > 0 || counts.rejectedConsumers > 0)
    throw new Error('native-identity-execution-fallback');
}
