import { describe, it, expect } from 'vitest';
import {
  decodeRustStructuralSourceWire as decode,
  matrixLanguageToStructuralAbi,
} from '../../src/providers/rust-structural-source-wire.js';
import {
  decodeCallBindBatchResponse as calls,
  encodeCallBindBatchRequest,
  encodeIndexedCallGraphRequest,
} from '../../src/providers/rust-call-bind-wire.js';
import {
  decodeModuleResolveBatchResponse as modules,
  encodeModuleResolveBatchRequest,
  moduleResolveQueryKey,
} from '../../src/providers/rust-module-resolution-wire.js';
function words(...values: number[]) {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((n, i) => bytes.writeUInt32LE(n, i * 4));
  return bytes;
}
function text(s: string) {
  return Buffer.concat([words(Buffer.byteLength(s)), Buffer.from(s)]);
}
function checkFraming(frame: Buffer, decode: (bytes: Buffer) => unknown) {
  for (let i = 0; i < frame.length; i++)
    expect(() => decode(frame.subarray(0, i)), 'prefix ' + i).toThrow();
  expect(() => decode(Buffer.concat([frame, Buffer.alloc(1)]))).toThrow();
}
function corrupt(frame: Buffer, index: number, value = 255) {
  const bytes = Buffer.from(frame);
  bytes[index] = value;
  return bytes;
}
describe('native structural wire version compatibility', () => {
  function structural(version: number) {
    // One NUL-terminated string shared by all clauses and projections.
    const clause = words(1, 0, 1, 0, 0);
    return Buffer.concat([
      Buffer.from('SSA3'),
      words(version),
      Buffer.alloc(2),
      words(2),
      Buffer.from('x\0'),
      words(0, 0, 0),
      ...(version >= 4 ? [clause, clause] : []),
      ...(version >= 5 ? [clause] : []),
      words(0),
      ...(version >= 7 ? [words(1, 0)] : []),
      ...(version >= 8 ? [words(1, 0)] : []),
    ]);
  }
  it.each([3, 4, 5, 6, 7, 8])('honors SSA3 v%i section boundaries', (version) => {
    const frame = structural(version);
    const value = decode(frame);
    expect(value.contractVersion).toBe(version);
    expect(value.ecmascriptImportClauses).toHaveLength(version >= 4 ? 1 : 0);
    expect(value.pythonImportClauses).toHaveLength(version >= 5 ? 1 : 0);
    expect(value.pythonAllNames).toEqual(version >= 7 ? ['x'] : []);
    expect(value.moduleSpecifiers).toEqual(version === 8 ? ['x'] : undefined);
    checkFraming(frame, decode);
  });
  it('bounds clause count, name lists, export lists and specifier lists independently', () => {
    const frame = structural(8);
    for (const offset of [4, 9, 28, 36, 48, 56, 68, 76, 92, 100]) {
      const bytes = Buffer.from(frame);
      bytes.writeUInt32LE(10000, offset);
      expect(() => decode(bytes), 'offset ' + offset).toThrow();
    }
    expect(matrixLanguageToStructuralAbi(null)).toBe(255);
  });
});
describe('native binding wire integrity', () => {
  const moduleFrame = Buffer.concat([
    Buffer.from('MRBB'),
    words(1, 1, 0),
    Buffer.of(1),
    text('lib.ts'),
  ]);
  const callFrame = Buffer.concat([
    Buffer.from('CTBB'),
    words(1, 1, 0),
    Buffer.of(2),
    text('lib.ts'),
    text('f'),
    text('function'),
    Buffer.of(1),
  ]);
  it('rejects unknown kinds, missing fields and overlong records', () => {
    expect(modules(moduleFrame, 1)).toEqual(['lib.ts']);
    expect(calls(callFrame, 1)).toMatchObject([
      { kind: 'target', symbol: { generated: true, name: 'f' } },
    ]);
    for (const [frame, read] of [
      [moduleFrame, modules],
      [callFrame, calls],
    ] as const) {
      checkFraming(frame, (b) => read(b, 1));
      for (const offset of [0, 4, 8, 16, 19])
        expect(() => read(corrupt(frame, offset), 1)).toThrow();
    }
    expect(() => modules(corrupt(moduleFrame, 16, 0), 1)).toThrow(/miss/);
    expect(() => calls(corrupt(callFrame, callFrame.length - 1), 1)).toThrow(/generated/);
  });
  it('separates unspecified language keys and caps both request strings by UTF-8 length', () => {
    const query = { language: null, fromLocator: 'lib.ts', specifier: './app' };
    expect(moduleResolveQueryKey('lib.ts', './app', null)).not.toEqual(
      moduleResolveQueryKey('lib.ts', './app', 'node')
    );
    expect(encodeModuleResolveBatchRequest({ available: [], queries: [query] })).toBeInstanceOf(
      Uint8Array
    );
    const long = 'x'.repeat(4097);
    expect(() => encodeModuleResolveBatchRequest({ available: [long], queries: [] })).toThrow();
    for (const patch of [
      { language: 'invalid' as never },
      { fromLocator: long },
      { specifier: long },
    ])
      expect(() =>
        encodeModuleResolveBatchRequest({ available: [], queries: [{ ...query, ...patch }] })
      ).toThrow();
  });
  it('enforces independent item, list, string and symbol bounds for shared and expanded call indexes', () => {
    const query = { name: 'f', local: [], imported: [], peers: [], fileIndex: 0, member: true };
    const file = {
      locator: 'lib.py',
      local: [],
      visible: [],
      defaults: [],
      imported: [],
      peers: [],
      bindings: [],
      exports: [],
      reexports: [],
      namedImports: true,
      python: true,
    };
    const symbol = { name: 'f', detail: 'function', generated: true, locator: file.locator };
    const input = { symbols: [symbol], queries: [query], indexedFiles: [file] };
    expect(encodeIndexedCallGraphRequest(input)).toBeInstanceOf(Uint8Array);
    const huge = new Array<number>(65537);
    const long = 'x'.repeat(4097);
    for (const patch of [
      { symbols: null as never },
      { symbols: new Array(262145) },
      { symbols: [{ ...symbol, name: long }] },
      { queries: [{ ...query, local: huge }] },
    ]) {
      expect(() => encodeCallBindBatchRequest({ ...input, ...patch })).toThrow();
    }
    for (const patch of [
      { indexedFiles: undefined },
      { indexedFiles: [{ ...file, bindings: new Array(65537) }] },
      { indexedFiles: [{ ...file, local: huge }] },
      { symbols: [{ ...symbol, name: long }] },
      { queries: [{ ...query, fileIndex: 1 }] },
      { queries: [{ ...query, peers: [0] }] },
    ]) {
      expect(() => encodeIndexedCallGraphRequest({ ...input, ...patch })).toThrow();
    }
  });
});
