import { describe, expect, it } from 'vitest';

import {
  decodeStructuralBatchResponse,
  encodeStructuralBatchRequest,
  RUST_STRUCTURAL_BATCH_CONTRACT_VERSION,
  RUST_STRUCTURAL_BATCH_RESPONSE_MAGIC,
} from '../../src/providers/rust-structural-source-batch-wire.js';
import { emptyValidStructuralWire } from './helpers/structural-wire-fixtures.js';

const RESPONSE_HEADER_BYTES = 16;

function writeU32LE(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function writeI32LE(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value, true);
  return out;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function packBatchResponse(
  items: readonly Readonly<{ readonly status: number; readonly wire: Uint8Array }>[]
): Uint8Array {
  let totalWire = 0;
  const payloads: Uint8Array[] = [];
  const table: Uint8Array[] = [];
  let wireOffset = 0;
  for (const item of items) {
    const length = item.wire.byteLength;
    let statusOnWire: number;
    if (length > 0) {
      statusOnWire = length;
    } else if (item.status > 0) {
      statusOnWire = item.status;
    } else {
      statusOnWire = item.status;
    }
    table.push(concat([writeI32LE(statusOnWire), writeU32LE(wireOffset), writeU32LE(length)]));
    if (length > 0) {
      payloads.push(item.wire);
      wireOffset += length;
      totalWire += length;
    }
  }
  const header = concat([
    new TextEncoder().encode(RUST_STRUCTURAL_BATCH_RESPONSE_MAGIC),
    writeU32LE(RUST_STRUCTURAL_BATCH_CONTRACT_VERSION),
    writeU32LE(items.length),
    writeU32LE(totalWire),
  ]);
  return concat([header, ...table, ...payloads]);
}

describe('structural batch SSBB wire decoder negative matrix', () => {
  it('round-trips a valid encoded batch from the host encoder', async () => {
    const native = await import('../../src/adapters/node/rust-wasm-engine.js').then((mod) =>
      mod.createNodeRustWasmGraphNativePort(
        new URL('../../dist/native/graph-engine.wasm', import.meta.url)
      )
    );
    const batch = native.analyzeStructuralSourceBatch;
    if (!batch) return;
    const items = Object.freeze([
      Object.freeze({ source: 'export const a = 1;\n', language: 'node' as const }),
    ]);
    const requestWire = encodeStructuralBatchRequest(items);
    const result = batch.call(native, { items, requestWire });
    expect(result.status).toBe('complete');
    const decoded = decodeStructuralBatchResponse(result.wire!);
    expect(decoded.items.length).toBe(1);
    expect(decoded.items[0]?.status).toBeGreaterThan(0);
  });

  it('accepts success and rejected items in one response', () => {
    const wire = emptyValidStructuralWire();
    const bytes = packBatchResponse([
      { status: wire.byteLength, wire },
      { status: -2, wire: new Uint8Array(0) },
    ]);
    const decoded = decodeStructuralBatchResponse(bytes);
    expect(decoded.items.length).toBe(2);
    expect(decoded.items[0]?.wire.byteLength).toBe(wire.byteLength);
    expect(decoded.items[1]?.status).toBe(-2);
    expect(decoded.items[1]?.wire.byteLength).toBe(0);
  });

  it('rejects malformed responses fail-closed', () => {
    const validWire = emptyValidStructuralWire();
    const valid = packBatchResponse([{ status: validWire.byteLength, wire: validWire }]);
    const cases: ReadonlyArray<{
      readonly id: string;
      readonly mutate: (bytes: Uint8Array) => Uint8Array;
      readonly error: string;
    }> = [
      {
        id: 'too-short',
        mutate: (bytes) => bytes.subarray(0, 8),
        error: 'structural-batch-response-too-short',
      },
      {
        id: 'bad-magic',
        mutate: (bytes) => {
          const copy = bytes.slice();
          copy[0] = 0x58;
          return copy;
        },
        error: 'structural-batch-response-magic',
      },
      {
        id: 'bad-version',
        mutate: (bytes) => {
          const copy = bytes.slice();
          new DataView(copy.buffer).setUint32(4, 99, true);
          return copy;
        },
        error: 'structural-batch-response-version',
      },
      {
        id: 'item-count-zero',
        mutate: (bytes) => {
          const copy = bytes.slice();
          new DataView(copy.buffer).setUint32(8, 0, true);
          return copy;
        },
        error: 'structural-batch-response-item-count',
      },
      {
        id: 'trailing-bytes',
        mutate: (bytes) => concat([bytes, new Uint8Array([0])]),
        error: 'structural-batch-response-trailing',
      },
      {
        id: 'status-length-mismatch',
        mutate: (bytes) => {
          const copy = bytes.slice();
          new DataView(copy.buffer).setInt32(RESPONSE_HEADER_BYTES, 7, true);
          return copy;
        },
        error: 'structural-batch-response-status-length',
      },
      {
        id: 'wire-gap',
        mutate: () => {
          const itemCount = 2;
          const w0 = validWire;
          const w1 = validWire;
          const totalWire = w0.byteLength + w1.byteLength;
          return concat([
            new TextEncoder().encode(RUST_STRUCTURAL_BATCH_RESPONSE_MAGIC),
            writeU32LE(RUST_STRUCTURAL_BATCH_CONTRACT_VERSION),
            writeU32LE(itemCount),
            writeU32LE(totalWire),
            writeI32LE(w0.byteLength),
            writeU32LE(0),
            writeU32LE(w0.byteLength),
            writeI32LE(w1.byteLength),
            writeU32LE(w0.byteLength + 4),
            writeU32LE(w1.byteLength),
            w0,
            w1,
          ]);
        },
        error: 'structural-batch-response-wire-gap',
      },
      {
        id: 'rejected-nonempty',
        mutate: () =>
          concat([
            new TextEncoder().encode(RUST_STRUCTURAL_BATCH_RESPONSE_MAGIC),
            writeU32LE(RUST_STRUCTURAL_BATCH_CONTRACT_VERSION),
            writeU32LE(1),
            writeU32LE(0),
            writeI32LE(-3),
            writeU32LE(0),
            writeU32LE(3),
          ]),
        error: 'structural-batch-response-rejected-nonempty-wire',
      },
      {
        id: 'total-wire-mismatch',
        mutate: (bytes) => {
          const copy = bytes.slice();
          new DataView(copy.buffer).setUint32(12, validWire.byteLength + 1, true);
          return concat([copy, new Uint8Array([0])]);
        },
        error: 'structural-batch-response-total-wire',
      },
      {
        id: 'table-bounds',
        mutate: (bytes) => bytes.subarray(0, RESPONSE_HEADER_BYTES + 4),
        error: 'structural-batch-response-table-bounds',
      },
    ];
    for (const item of cases) {
      expect(() => decodeStructuralBatchResponse(item.mutate(valid)), item.id).toThrow(item.error);
    }
  });
});
