import { describe, expect, it } from 'vitest';

import {
  decodeRustStructuralSourceWire,
  RUST_STRUCTURAL_SOURCE_WIRE_MAGIC,
  RUST_STRUCTURAL_SOURCE_WIRE_VERSION,
} from '../../src/providers/rust-structural-source-wire.js';
import { emptyValidStructuralWire } from './helpers/structural-wire-fixtures.js';

function writeU32LE(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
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

describe('rust structural source SSA2 wire decoder negative matrix', () => {
  it('accepts the minimal valid empty wire', () => {
    const decoded = decodeRustStructuralSourceWire(emptyValidStructuralWire());
    expect(decoded.contractVersion).toBe(RUST_STRUCTURAL_SOURCE_WIRE_VERSION);
    expect(decoded.declarations).toEqual([]);
    expect(decoded.exportPairs).toEqual([]);
    expect(decoded.callSites).toEqual([]);
  });

  it('rejects section byte overflow before allocation', () => {
    const base = emptyValidStructuralWire();
    const copy = base.slice();
    new DataView(copy.buffer).setUint32(14, 16_384, true);
    expect(() => decodeRustStructuralSourceWire(copy)).toThrow('rust-structural-wire-decl-bounds');
  });

  it('rejects malformed headers and bounds before trusting counts', () => {
    const base = emptyValidStructuralWire();
    const cases: ReadonlyArray<{
      readonly id: string;
      readonly mutate: (wire: Uint8Array) => Uint8Array;
      readonly error: string;
    }> = [
      {
        id: 'too-short',
        mutate: (wire) => wire.subarray(0, 8),
        error: 'rust-structural-wire-too-short',
      },
      {
        id: 'bad-magic',
        mutate: (wire) => {
          const copy = wire.slice();
          copy[0] = 0x58;
          return copy;
        },
        error: 'rust-structural-wire-magic',
      },
      {
        id: 'bad-version',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(4, 1, true);
          return copy;
        },
        error: 'rust-structural-wire-version',
      },
      {
        id: 'bad-flags',
        mutate: (wire) => {
          const copy = wire.slice();
          copy[8] = 2;
          return copy;
        },
        error: 'rust-structural-wire-flags',
      },
      {
        id: 'table-bounds',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(10, 999, true);
          return copy;
        },
        error: 'rust-structural-wire-table-bounds',
      },
      {
        id: 'decl-limit',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(14, 16_385, true);
          return copy;
        },
        error: 'rust-structural-wire-decl-limit',
      },
      {
        id: 'decl-bounds',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(14, 1, true);
          return copy;
        },
        error: 'rust-structural-wire-decl-bounds',
      },
      {
        id: 'export-limit',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(18, 8193, true);
          return copy;
        },
        error: 'rust-structural-wire-export-limit',
      },
      {
        id: 'export-bounds',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(18, 1, true);
          return copy;
        },
        error: 'rust-structural-wire-export-bounds',
      },
      {
        id: 'call-limit',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(22, 65_537, true);
          return copy;
        },
        error: 'rust-structural-wire-call-limit',
      },
      {
        id: 'call-bounds',
        mutate: (wire) => {
          const copy = wire.slice();
          new DataView(copy.buffer).setUint32(22, 1, true);
          return copy;
        },
        error: 'rust-structural-wire-call-bounds',
      },
      {
        id: 'trailing-bytes',
        mutate: (wire) => concat([wire, new Uint8Array([0])]),
        error: 'rust-structural-wire-trailing-bytes',
      },
    ];
    for (const item of cases) {
      expect(() => decodeRustStructuralSourceWire(item.mutate(base)), item.id).toThrow(item.error);
    }
  });

  it('rejects invalid string table entries', () => {
    const table = new TextEncoder().encode('ok\0bad-no-nul');
    const wire = concat([
      new TextEncoder().encode(RUST_STRUCTURAL_SOURCE_WIRE_MAGIC),
      writeU32LE(RUST_STRUCTURAL_SOURCE_WIRE_VERSION),
      new Uint8Array([0, 0]),
      writeU32LE(table.byteLength),
      table,
      writeU32LE(1),
      (() => {
        const record = new Uint8Array(13);
        new DataView(record.buffer).setUint32(0, 1, true);
        record[4] = 0;
        new DataView(record.buffer).setUint32(5, 3, true);
        return record;
      })(),
      writeU32LE(0),
      writeU32LE(0),
    ]);
    expect(() => decodeRustStructuralSourceWire(wire)).toThrow(
      'rust-structural-wire-string-unterminated'
    );
  });

  it('rejects invalid UTF-8 in the string table', () => {
    const table = new Uint8Array([0xff, 0]);
    const wire = concat([
      new TextEncoder().encode(RUST_STRUCTURAL_SOURCE_WIRE_MAGIC),
      writeU32LE(RUST_STRUCTURAL_SOURCE_WIRE_VERSION),
      new Uint8Array([0, 0]),
      writeU32LE(table.byteLength),
      table,
      writeU32LE(1),
      (() => {
        const record = new Uint8Array(13);
        new DataView(record.buffer).setUint32(0, 1, true);
        record[4] = 0;
        new DataView(record.buffer).setUint32(5, 0, true);
        return record;
      })(),
      writeU32LE(0),
      writeU32LE(0),
    ]);
    expect(() => decodeRustStructuralSourceWire(wire)).toThrow();
  });

  it('rejects unknown declaration kinds and invalid export/call string indices', () => {
    const table = new TextEncoder().encode('name\0');
    const declRecord = new Uint8Array(13);
    new DataView(declRecord.buffer).setUint32(0, 1, true);
    declRecord[4] = 9;
    new DataView(declRecord.buffer).setUint32(5, 0, true);
    const exportPair = new Uint8Array(8);
    new DataView(exportPair.buffer).setUint32(0, 99, true);
    new DataView(exportPair.buffer).setUint32(4, 0, true);
    const callRecord = new Uint8Array(12);
    new DataView(callRecord.buffer).setUint32(0, 99, true);
    const wire = concat([
      new TextEncoder().encode(RUST_STRUCTURAL_SOURCE_WIRE_MAGIC),
      writeU32LE(RUST_STRUCTURAL_SOURCE_WIRE_VERSION),
      new Uint8Array([0, 0]),
      writeU32LE(table.byteLength),
      table,
      writeU32LE(1),
      declRecord,
      writeU32LE(1),
      exportPair,
      writeU32LE(1),
      callRecord,
    ]);
    expect(() => decodeRustStructuralSourceWire(wire)).toThrow('rust-structural-wire-decl-kind');
    declRecord[4] = 0;
    const wireExport = concat([
      new TextEncoder().encode(RUST_STRUCTURAL_SOURCE_WIRE_MAGIC),
      writeU32LE(RUST_STRUCTURAL_SOURCE_WIRE_VERSION),
      new Uint8Array([0, 0]),
      writeU32LE(table.byteLength),
      table,
      writeU32LE(0),
      writeU32LE(1),
      exportPair,
      writeU32LE(0),
    ]);
    expect(() => decodeRustStructuralSourceWire(wireExport)).toThrow(
      'rust-structural-wire-string-offset'
    );
  });
});
