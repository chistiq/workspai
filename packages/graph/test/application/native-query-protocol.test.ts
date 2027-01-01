import { describe, expect, it } from 'vitest';

import {
  decodeNativeQueryOpen,
  decodeNativeQueryPage,
  encodeNativeQueryRequest,
} from '../../src/application/native-query-protocol.js';

function response(
  input: {
    readonly status?: number;
    readonly code?: number;
    readonly exhausted?: number;
    readonly cursor?: Buffer;
    readonly json?: Buffer;
  } = {}
): Buffer {
  const cursor = input.cursor ?? Buffer.from('next');
  const json = input.json ?? Buffer.from('[{"id":"one"}]');
  const buffer = Buffer.alloc(20 + cursor.byteLength + json.byteLength);
  buffer.writeUInt32LE(input.status ?? 0, 0);
  buffer.writeUInt32LE(input.code ?? 0, 4);
  buffer.writeUInt32LE(input.exhausted ?? 0, 8);
  buffer.writeUInt32LE(cursor.byteLength, 12);
  cursor.copy(buffer, 16);
  buffer.writeUInt32LE(json.byteLength, 16 + cursor.byteLength);
  json.copy(buffer, 20 + cursor.byteLength);
  return buffer;
}

const limits = { pageSize: 2, maxBytes: 256 };

describe('native query wire boundary', () => {
  it('encodes the Rust query ABI with UTF-8 byte lengths', () => {
    const encoded = encodeNativeQueryRequest('traverse', {
      pageSize: 3,
      maxBytes: 1024,
      deadlineMs: 27,
      cursor: '😀',
      extra: 'root\n2\n*\nboth',
    });
    expect([...encoded.payload.subarray(0, 17)]).toEqual([
      7, 3, 0, 0, 0, 0, 4, 0, 0, 27, 0, 0, 0, 4, 0, 0, 0,
    ]);
    expect(encoded.payload.subarray(17, 21).toString()).toBe('😀');
    expect(encoded.payload.readUInt32LE(21)).toBe(13);
    expect(encoded.payload.subarray(25).toString()).toBe('root\n2\n*\nboth');
  });

  it('encodes a resident full-graph query as a bounded JSON query payload', () => {
    const query = JSON.stringify({
      kind: 'path',
      subject: 'src/入口.ts',
      page: { offset: 0, size: 20 },
    });
    const encoded = encodeNativeQueryRequest('graphQuery', {
      pageSize: 1,
      extra: query,
      maxBytes: 4096,
    });
    expect(encoded.payload[0]).toBe(10);
    expect(encoded.payload.subarray(21).toString('utf8')).toBe(query);
  });

  it('allows graph-query response budgets up to its framed transport cap only', () => {
    expect(() => encodeNativeQueryRequest('nodes', { maxBytes: 2 * 1024 * 1024 })).toThrow(
      'query-protocol'
    );
    expect(() =>
      encodeNativeQueryRequest('graphQuery', { maxBytes: 16 * 1024 * 1024 - 20 })
    ).not.toThrow();
    expect(() =>
      encodeNativeQueryRequest('graphQuery', { maxBytes: 16 * 1024 * 1024 - 19 })
    ).toThrow('query-protocol');
  });

  it.each([
    { pageSize: 0 },
    { pageSize: 4097 },
    { pageSize: 1.5 },
    { maxBytes: 63 },
    { maxBytes: 1024 * 1024 + 1 },
    { deadlineMs: -1 },
    { deadlineMs: Number.NaN },
    { deadlineMs: 0x1_0000_0000 },
    { extra: '😀'.repeat(4 * 1024 * 1024) },
  ])('rejects invalid request limits before allocation: %j', (options) => {
    expect(() => encodeNativeQueryRequest('nodes', options)).toThrow('query-protocol');
  });

  it('accepts one bounded page and the distinct OPEN ACK layout', () => {
    expect(decodeNativeQueryPage(response(), limits)).toEqual({
      records: [{ id: 'one' }],
      cursor: 'next',
      exhausted: false,
    });
    const opened = Buffer.alloc(72);
    opened.write('a'.repeat(64), 8, 'ascii');
    expect(decodeNativeQueryOpen(opened)).toBe('a'.repeat(64));
  });

  it.each([0, 4, 12, 16, 19])('rejects truncated response header (%i bytes)', (size) => {
    expect(() => decodeNativeQueryPage(Buffer.alloc(size), limits)).toThrow('query-protocol');
  });

  it('rejects claimed lengths, trailing bytes, invalid flags and invalid UTF-8', () => {
    const cursorOverflow = response();
    cursorOverflow.writeUInt32LE(0xffff_ffff, 12);
    const jsonOverflow = response();
    jsonOverflow.writeUInt32LE(0xffff_ffff, 20);
    for (const body of [
      cursorOverflow,
      jsonOverflow,
      Buffer.concat([response(), Buffer.from([0])]),
      response({ status: 2 }),
      response({ code: 1 }),
      response({ exhausted: 2 }),
      response({ cursor: Buffer.from([0xff]) }),
      response({ json: Buffer.from([0xff]) }),
      response({ cursor: Buffer.alloc(0) }),
      response({ json: Buffer.from('{"not":"a page"}') }),
      response({ json: Buffer.from('[1,2,3]') }),
      response({ json: Buffer.alloc(257, 32) }),
    ])
      expect(() => decodeNativeQueryPage(body, limits)).toThrow('query-protocol');
  });

  it('preserves known native rejection codes and rejects malformed error envelopes', () => {
    const error = {
      status: 1,
      code: 4,
      exhausted: 1,
      cursor: Buffer.alloc(0),
      json: Buffer.alloc(0),
    };
    expect(() => decodeNativeQueryPage(response(error), limits)).toThrow('query-cursor');
    expect(() => decodeNativeQueryOpen(response(error))).toThrow('query-cursor');
    expect(() => decodeNativeQueryPage(response({ ...error, code: 100 }), limits)).toThrow(
      'query-protocol'
    );
    expect(() =>
      decodeNativeQueryPage(response({ ...error, json: Buffer.from('[]') }), limits)
    ).toThrow('query-protocol');
  });
});
