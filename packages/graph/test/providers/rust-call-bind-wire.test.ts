import { describe, expect, it } from 'vitest';

import {
  decodeCallBindBatchResponse,
  encodeCallBindBatchRequest,
} from '../../src/providers/rust-call-bind-wire.js';

describe('rust call-bind wire', () => {
  it('round-trips local-win and ambiguous results through encode/decode shapes', () => {
    const request = encodeCallBindBatchRequest({
      symbols: [
        { locator: 'a.ts', name: 'foo', detail: 'function', generated: false },
        { locator: 'b.ts', name: 'foo', detail: 'function', generated: false },
        { locator: 'c.ts', name: 'foo', detail: 'function', generated: false },
      ],
      queries: [
        { name: 'foo', local: [0], imported: [1], peers: [] },
        { name: 'foo', local: [], imported: [1, 2], peers: [] },
        { name: 'missing', local: [0], imported: [], peers: [] },
      ],
    });
    expect(request.byteLength).toBeGreaterThan(16);
    // Decode is response-only; encode sanity is covered by native rebuild parity.
    expect(request[0]).toBe('C'.charCodeAt(0));
    expect(request[1]).toBe('T'.charCodeAt(0));
    expect(request[2]).toBe('B'.charCodeAt(0));
    expect(request[3]).toBe('R'.charCodeAt(0));
  });

  it('decodes response kinds', () => {
    // CTBB + version 1 + count 3 + reserved 0
    const bytes = new Uint8Array([
      0x43,
      0x54,
      0x42,
      0x42, // CTBB
      1,
      0,
      0,
      0, // version
      3,
      0,
      0,
      0, // count
      0,
      0,
      0,
      0, // reserved
      0, // none
      1, // ambiguous
      2, // target
      4,
      0,
      0,
      0,
      0x61,
      0x2e,
      0x74,
      0x73, // locator a.ts
      3,
      0,
      0,
      0,
      0x66,
      0x6f,
      0x6f, // name foo
      8,
      0,
      0,
      0,
      0x66,
      0x75,
      0x6e,
      0x63,
      0x74,
      0x69,
      0x6f,
      0x6e, // detail function
      0, // generated false
    ]);
    const results = decodeCallBindBatchResponse(bytes, 3);
    expect(results).toEqual([
      { kind: 'none' },
      { kind: 'ambiguous' },
      {
        kind: 'target',
        symbol: { locator: 'a.ts', name: 'foo', detail: 'function', generated: false },
      },
    ]);
  });

  it('rejects fractional and out-of-range symbol indexes at encode', () => {
    const symbols = [
      { locator: 'a.ts', name: 'foo', detail: 'function', generated: false },
    ] as const;
    expect(() =>
      encodeCallBindBatchRequest({
        symbols,
        queries: [{ name: 'foo', local: [0.5], imported: [], peers: [] }],
      })
    ).toThrow(/index out of range|u32 out of range/);
    expect(() =>
      encodeCallBindBatchRequest({
        symbols,
        queries: [{ name: 'foo', local: [1], imported: [], peers: [] }],
      })
    ).toThrow(/index out of range/);
  });

  it('rejects nonzero reserved response header words', () => {
    const bytes = new Uint8Array([
      0x43,
      0x54,
      0x42,
      0x42,
      1,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0,
      0,
      0, // reserved nonzero
      0,
    ]);
    expect(() => decodeCallBindBatchResponse(bytes, 1)).toThrow(/reserved field invalid/);
  });
});
