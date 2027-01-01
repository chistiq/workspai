import { describe, expect, it } from 'vitest';

import { estimateStructuralBatchResponseCapacity } from '../../src/adapters/node/structural-source-allocation.js';
import { encodeStructuralBatchRequest } from '../../src/providers/rust-structural-source-batch-wire.js';

describe('structural batch response capacity estimate', () => {
  it('sizes batch output from item bounds and request bytes', () => {
    const small = encodeStructuralBatchRequest(
      Array.from({ length: 8 }, (_, index) => ({
        language: 'node' as const,
        source: `export function f${String(index)}() {}\n`,
      }))
    );
    expect(estimateStructuralBatchResponseCapacity(small)).toBeGreaterThanOrEqual(256 * 1024);

    const large = encodeStructuralBatchRequest(
      Array.from({ length: 200 }, (_, index) => ({
        language: 'node' as const,
        source: `${'// padding\n'.repeat(40)}export function item${String(index)}(): number { return ${String(index)}; }\n`,
      }))
    );
    const capacity = estimateStructuralBatchResponseCapacity(large);
    expect(capacity).toBeGreaterThan(256 * 1024);
    expect(capacity).toBeLessThanOrEqual(8 * 1024 * 1024);
  });
});
