import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  decodeStructuralBatchResponse,
  encodeStructuralBatchRequest,
} from '../../src/providers/rust-structural-source-batch-wire.js';
import { decodeRustStructuralSourceWire } from '../../src/providers/rust-structural-source-wire.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);

describe('structural source batch ABI', () => {
  it('preserves item order and SSA2 semantics', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const batch = native.analyzeStructuralSourceBatch;
    expect(batch).toBeTypeOf('function');
    const items = Object.freeze([
      Object.freeze({ source: 'foo();\n', language: 'node' as const }),
      Object.freeze({ source: 'def bar():\n  pass\n', language: 'python' as const }),
    ]);
    const requestBytes = encodeStructuralBatchRequest(items);
    const result = batch!.call(native, { items, requestWire: requestBytes });
    expect(result.status).toBe('complete');
    expect(result.wire?.byteLength).toBeGreaterThan(0);
    const decoded = decodeStructuralBatchResponse(result.wire!);
    expect(decoded.items.length).toBe(2);
    expect(decoded.items[0]?.status).toBeGreaterThan(0);
    expect(decoded.items[1]?.status).toBeGreaterThan(0);
    const first = decodeRustStructuralSourceWire(decoded.items[0]!.wire);
    expect(first.callSites.some((site) => site.name === 'foo')).toBe(true);
    expect(requestBytes.byteLength).toBeGreaterThan(16);
  });

  it('rejects requestWire that does not match encoded items', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const batch = native.analyzeStructuralSourceBatch;
    expect(batch).toBeTypeOf('function');
    const items = Object.freeze([Object.freeze({ source: 'foo();\n', language: 'node' as const })]);
    const requestWire = encodeStructuralBatchRequest(items);
    const tampered = requestWire.slice();
    tampered[tampered.byteLength - 1] ^= 0xff;
    const result = batch!.call(native, { items, requestWire: tampered });
    expect(result.status).toBe('rejected');
  });
});
