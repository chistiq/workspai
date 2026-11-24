import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import {
  initialStructuralWireCapacity,
  MAX_STRUCTURAL_SOURCE_BYTES,
  MAX_STRUCTURAL_WIRE_BYTES,
  MIN_STRUCTURAL_WIRE_CAPACITY,
  planStructuralWireAllocation,
} from '../../src/adapters/node/structural-source-allocation.js';
import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);

describe('structural source wire allocation plan', () => {
  it('uses a small initial capacity for tiny sources', () => {
    expect(initialStructuralWireCapacity(12)).toBe(MIN_STRUCTURAL_WIRE_CAPACITY);
    expect(initialStructuralWireCapacity(12)).toBeLessThan(8192);
    expect(initialStructuralWireCapacity(12)).not.toBe(MAX_STRUCTURAL_WIRE_BYTES);
  });

  it('never plans beyond the hard wire cap', () => {
    const plan = planStructuralWireAllocation(MAX_STRUCTURAL_SOURCE_BYTES - 1);
    expect(plan.initialCapacity).toBeLessThanOrEqual(MAX_STRUCTURAL_WIRE_BYTES);
    expect(plan.maxCapacity).toBe(MAX_STRUCTURAL_WIRE_BYTES);
    expect(plan.maxRetries).toBe(1);
  });
});

describe('structural source bundled allocation behavior', () => {
  it('does not allocate 8 MiB for a small file and records metrics', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const source = 'export { a };\nfoo();\n';
    const result = native.analyzeStructuralSource!({ source, language: 'node' });
    expect(result.status).toBe('complete');
    expect(result.metrics?.outputCapacityAllocated).toBeDefined();
    expect(result.metrics!.outputCapacityAllocated).toBeLessThan(MAX_STRUCTURAL_WIRE_BYTES);
    expect(result.metrics!.outputCapacityInitial).toBe(
      initialStructuralWireCapacity(Buffer.byteLength(source, 'utf8'))
    );
    expect(result.metrics!.wireBytes).toBeGreaterThan(0);
    const sourceBytes = Buffer.byteLength(source, 'utf8');
    expect(result.metrics!.inputBytes).toBe(sourceBytes);
    expect(result.metrics!.scannerBytesConsumed).toBe(sourceBytes);
    expect(result.metrics!.lexicalBytesDecoded).toBe(sourceBytes);
    expect(result.metrics!.scannerPasses).toBe(1);
    expect(result.metrics!.sourcePrepassCount).toBe(0);
    expect(result.metrics!.retainedCharBufferBytes).toBe(0);
    expect(result.metrics!.retainedOffsetBufferBytes).toBe(0);
    // The direct SSA3 ABI deliberately retains a code view; compact batch ABI does not.
    expect(result.metrics!.retainedMaskedViewBytes).toBeGreaterThan(0);
    expect(result.metrics!.retainedMaskedViewBytes).toBeLessThanOrEqual(sourceBytes);
    expect(result.metrics!.maskedOutputBytesAllocated).toBe(
      result.metrics!.retainedMaskedViewBytes
    );
    expect(result.metrics!.bytesVisited).toBe(sourceBytes);
  });

  it('rejects oversized UTF-8 source without unbounded allocation', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const result = native.analyzeStructuralSource!({
      source: 'x'.repeat(MAX_STRUCTURAL_SOURCE_BYTES + 1),
      language: 'node',
    });
    expect(result.status).toBe('rejected');
    expect(result.rejectionCode).toBe('GRAPH_NATIVE_SOURCE_LIMIT_EXCEEDED');
    expect(result.metrics).toBeUndefined();
  });

  it('bounds wire allocation for large comment-only source under the hard cap (SSA3 embeds code view)', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const source = `// ${'x'.repeat(4 * 1024 * 1024 - 4)}\n`;
    const result = native.analyzeStructuralSource!({ source, language: 'node' });
    expect(result.status).toBe('complete');
    expect(result.metrics?.outputCapacityAllocated).toBeLessThanOrEqual(MAX_STRUCTURAL_WIRE_BYTES);
    expect(result.metrics?.outputRetry).toBe(false);
  });
});
