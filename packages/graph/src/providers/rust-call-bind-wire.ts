import { Buffer } from 'node:buffer';
export const RUST_CALL_BIND_BATCH_REQUEST_MAGIC = 'CTBR';
export const RUST_CALL_BIND_BATCH_RESPONSE_MAGIC = 'CTBB';
export const RUST_CALL_BIND_BATCH_CONTRACT_VERSION = 1;
export const MAX_CALL_BIND_STRING_BYTES = 4096;

export type CallBindSymbolWire = Readonly<{
  readonly locator: string;
  readonly name: string;
  readonly detail: string;
  readonly generated: boolean;
}>;

export type CallBindBatchQueryWire = Readonly<{
  readonly name: string;
  readonly local: readonly number[];
  readonly imported: readonly number[];
  readonly peers: readonly number[];
}>;

export type CallBindBatchResultWire =
  | Readonly<{ readonly kind: 'none' }>
  | Readonly<{ readonly kind: 'ambiguous' }>
  | Readonly<{
      readonly kind: 'target';
      readonly symbol: CallBindSymbolWire;
      readonly symbolIndex?: number;
    }>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function writeMagic(target: Uint8Array, offset: number, magic: string): void {
  target[offset] = magic.charCodeAt(0)!;
  target[offset + 1] = magic.charCodeAt(1)!;
  target[offset + 2] = magic.charCodeAt(2)!;
  target[offset + 3] = magic.charCodeAt(3)!;
}

function writeU32(target: Uint8Array, offset: number, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error('call bind u32 out of range');
  }
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function assertSafeSymbolIndex(index: number, symbolCount: number, path: string): void {
  if (!Number.isInteger(index) || index < 0 || index >= symbolCount) {
    throw new Error(`call bind ${path} index out of range`);
  }
}

function encodedStringBytes(value: string): number {
  return 4 + textEncoder.encode(value).byteLength;
}

function encodeStringChecked(value: string): Uint8Array {
  const bytes = textEncoder.encode(value);
  if (bytes.byteLength > MAX_CALL_BIND_STRING_BYTES) {
    throw new Error('call bind string exceeds bound');
  }
  return bytes;
}

export function encodeCallBindBatchRequest(
  input: import('../ports/index.js').GraphNativeCallBindBatchRequest
): Uint8Array {
  if (input.indexedFiles) return encodeIndexedCallGraphRequest(input);

  if (!Array.isArray(input.symbols) || !Array.isArray(input.queries)) {
    throw new Error('call bind request requires symbols and queries arrays');
  }
  if (input.symbols.length > 262_144 || input.queries.length > 262_144) {
    throw new Error('call bind request count exceeds bound');
  }
  let total = 16;
  const symbolsEncoded = input.symbols.map((symbol) => {
    const locator = encodeStringChecked(symbol.locator);
    const name = encodeStringChecked(symbol.name);
    const detail = encodeStringChecked(symbol.detail);
    total += locator.byteLength + name.byteLength + detail.byteLength + 12 + 1;
    return { locator, name, detail, generated: symbol.generated ? 1 : 0 };
  });
  const symbolCount = input.symbols.length;
  const queriesEncoded = input.queries.map((query, queryIndex) => {
    const name = encodeStringChecked(query.name);
    if (
      query.local.length > 65_536 ||
      query.imported.length > 65_536 ||
      query.peers.length > 65_536
    ) {
      throw new Error('call bind index list exceeds bound');
    }
    for (const [listName, list] of [
      ['local', query.local],
      ['imported', query.imported],
      ['peers', query.peers],
    ] as const) {
      for (const index of list) {
        assertSafeSymbolIndex(index, symbolCount, `query[${queryIndex}].${listName}`);
      }
    }
    total += 4 + name.byteLength;
    total += 4 + query.local.length * 4;
    total += 4 + query.imported.length * 4;
    total += 4 + query.peers.length * 4;
    return { name, local: query.local, imported: query.imported, peers: query.peers };
  });
  if (total > 16 * 1024 * 1024) {
    throw new Error('call bind request exceeds total byte bound');
  }
  const out = new Uint8Array(total);
  writeMagic(out, 0, RUST_CALL_BIND_BATCH_REQUEST_MAGIC);
  writeU32(out, 4, RUST_CALL_BIND_BATCH_CONTRACT_VERSION);
  writeU32(out, 8, input.symbols.length);
  writeU32(out, 12, input.queries.length);
  let cursor = 16;
  for (const symbol of symbolsEncoded) {
    writeU32(out, cursor, symbol.locator.byteLength);
    cursor += 4;
    out.set(symbol.locator, cursor);
    cursor += symbol.locator.byteLength;
    writeU32(out, cursor, symbol.name.byteLength);
    cursor += 4;
    out.set(symbol.name, cursor);
    cursor += symbol.name.byteLength;
    writeU32(out, cursor, symbol.detail.byteLength);
    cursor += 4;
    out.set(symbol.detail, cursor);
    cursor += symbol.detail.byteLength;
    out[cursor] = symbol.generated;
    cursor += 1;
  }
  for (const query of queriesEncoded) {
    writeU32(out, cursor, query.name.byteLength);
    cursor += 4;
    out.set(query.name, cursor);
    cursor += query.name.byteLength;
    for (const list of [query.local, query.imported, query.peers] as const) {
      writeU32(out, cursor, list.length);
      cursor += 4;
      for (const index of list) {
        writeU32(out, cursor, index);
        cursor += 4;
      }
    }
  }
  return out;
}

export function decodeCallBindBatchResponse(
  bytes: Uint8Array,
  expectedQueryCount: number,
  symbols?: readonly CallBindSymbolWire[]
): readonly CallBindBatchResultWire[] {
  if (bytes.byteLength < 16) throw new Error('call bind response too small');
  if (
    bytes[0] !== RUST_CALL_BIND_BATCH_RESPONSE_MAGIC.charCodeAt(0) ||
    bytes[1] !== RUST_CALL_BIND_BATCH_RESPONSE_MAGIC.charCodeAt(1) ||
    bytes[2] !== RUST_CALL_BIND_BATCH_RESPONSE_MAGIC.charCodeAt(2) ||
    bytes[3] !== RUST_CALL_BIND_BATCH_RESPONSE_MAGIC.charCodeAt(3)
  ) {
    throw new Error('call bind response magic invalid');
  }
  const version = readU32(bytes, 4);
  if (version !== RUST_CALL_BIND_BATCH_CONTRACT_VERSION && version !== 2) {
    throw new Error('call bind response version invalid');
  }
  const count = readU32(bytes, 8);
  if (count !== expectedQueryCount) {
    throw new Error('call bind response count mismatch');
  }
  if (readU32(bytes, 12) !== 0) {
    throw new Error('call bind response reserved field invalid');
  }
  const results: CallBindBatchResultWire[] = [];
  if (version === 2) {
    if (!symbols) throw new Error('call bind indexed response requires symbols');
    if (bytes.byteLength !== 16 + count * 4)
      throw new Error('call bind indexed response length invalid');
    const owned = new Map<number, CallBindSymbolWire>();
    for (let i = 0; i < count; i += 1) {
      const id = readU32(bytes, 16 + i * 4);
      if (id === 0xffffffff) results.push(Object.freeze({ kind: 'none' }));
      else if (id === 0xfffffffe) results.push(Object.freeze({ kind: 'ambiguous' }));
      else {
        if (id >= symbols.length) throw new Error('call bind response symbol index invalid');
        let symbol = owned.get(id);
        if (!symbol) {
          const source = symbols[id]!;
          symbol = Object.freeze({
            locator: source.locator,
            name: source.name,
            detail: source.detail,
            generated: source.generated,
          });
          owned.set(id, symbol);
        }
        results.push(Object.freeze({ kind: 'target', symbol, symbolIndex: id }));
      }
    }
    return Object.freeze(results);
  }
  let cursor = 16;
  for (let index = 0; index < count; index += 1) {
    if (cursor >= bytes.byteLength) throw new Error('call bind response truncated');
    const kind = bytes[cursor]!;
    cursor += 1;
    if (kind === 0) {
      results.push(Object.freeze({ kind: 'none' }));
      continue;
    }
    if (kind === 1) {
      results.push(Object.freeze({ kind: 'ambiguous' }));
      continue;
    }
    if (kind !== 2) throw new Error('call bind result kind invalid');
    const readString = (): string => {
      if (cursor + 4 > bytes.byteLength) throw new Error('call bind response truncated');
      const length = readU32(bytes, cursor);
      cursor += 4;
      if (length > MAX_CALL_BIND_STRING_BYTES) throw new Error('call bind string exceeds bound');
      if (cursor + length > bytes.byteLength) throw new Error('call bind response truncated');
      const value = textDecoder.decode(bytes.subarray(cursor, cursor + length));
      cursor += length;
      return value;
    };
    const locator = readString();
    const name = readString();
    const detail = readString();
    if (cursor >= bytes.byteLength) throw new Error('call bind response truncated');
    const generated = bytes[cursor]!;
    cursor += 1;
    if (generated > 1) throw new Error('call bind generated flag invalid');
    results.push(
      Object.freeze({
        kind: 'target',
        symbol: Object.freeze({
          locator,
          name,
          detail,
          generated: generated === 1,
        }),
      })
    );
  }
  if (cursor !== bytes.byteLength) throw new Error('call bind response trailing bytes');
  return Object.freeze(results);
}

export function estimateCallBindRequestBytes(input: {
  readonly symbols: readonly CallBindSymbolWire[];
  readonly queries: readonly CallBindBatchQueryWire[];
}): number {
  let total = 16;
  for (const symbol of input.symbols) {
    total +=
      encodedStringBytes(symbol.locator) +
      encodedStringBytes(symbol.name) +
      encodedStringBytes(symbol.detail) +
      1;
  }
  for (const query of input.queries) {
    total += encodedStringBytes(query.name);
    total += 4 + query.local.length * 4;
    total += 4 + query.imported.length * 4;
    total += 4 + query.peers.length * 4;
  }
  return total;
}

/** CTBR v2: one shared symbol/file index and constant-size query descriptors. */
export function encodeIndexedCallGraphRequest(
  input: import('../ports/index.js').GraphNativeCallBindBatchRequest
): Uint8Array {
  const files = input.indexedFiles;
  if (
    !files ||
    files.length > 16384 ||
    input.symbols.length > 262144 ||
    input.queries.length > 262144
  )
    throw new Error('call-graph-count');
  const parts: (number | Uint8Array)[] = [];
  const strings = new Map<string, Uint8Array>();
  const generatedFlags = [Uint8Array.of(0), Uint8Array.of(1)] as const;
  let length = 20;
  const u32 = (n: number) => {
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw new Error('call-graph-u32');
    parts.push(n);
    length += 4;
    if (length > 16 * 1024 * 1024) throw new Error('call-graph-budget');
  };
  const str = (s: string) => {
    let bytes = strings.get(s);
    const n = bytes?.byteLength ?? Buffer.byteLength(s, 'utf8');
    if (n > 4096) throw new Error('call-graph-string');
    length += 4 + n;
    if (length > 16 * 1024 * 1024) throw new Error('call-graph-budget');
    if (!bytes) {
      bytes = textEncoder.encode(s);
      strings.set(s, bytes);
    }
    parts.push(n, bytes);
  };
  const list = (ids: readonly number[]) => {
    if (ids.length > 65536) throw new Error('call-graph-list');
    u32(ids.length);
    for (const id of ids) {
      assertSafeSymbolIndex(id, input.symbols.length, 'graph');
      u32(id);
    }
  };
  for (const s of input.symbols) {
    str(s.locator);
    str(s.name);
    str(s.detail);
    parts.push(generatedFlags[s.generated ? 1 : 0]);
    length += 1;
  }
  for (const f of files) {
    str(f.locator);
    u32((f.namedImports ? 1 : 0) | (f.python ? 2 : 0));
    for (const ids of [f.local, f.visible, f.defaults, f.imported, f.peers]) list(ids);
    for (const n of [f.bindings.length, f.exports.length, f.reexports.length])
      if (n > 65536) throw new Error('call-graph-list');
    u32(f.bindings.length);
    for (const b of f.bindings) {
      str(b.locator);
      str(b.localName);
      str(b.exportedName);
    }
    u32(f.exports.length);
    for (const [k, v] of f.exports) {
      str(k);
      str(v);
    }
    u32(f.reexports.length);
    for (const b of f.reexports) {
      str(b.locator);
      str(b.exportedName);
      str(b.sourceExportedName);
    }
  }
  for (const q of input.queries) {
    if (
      q.fileIndex === undefined ||
      !Number.isInteger(q.fileIndex) ||
      q.fileIndex < 0 ||
      q.fileIndex >= files.length
    )
      throw new Error('call-graph-file-index');
    if (q.local.length || q.imported.length || q.peers.length)
      throw new Error('call-graph-expanded-query');
    u32(q.fileIndex);
    str(q.name);
    str(q.receiver ?? '');
    u32(q.member ? 1 : 0);
  }
  if (length > 16 * 1024 * 1024) throw new Error('call-graph-budget');
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  out.set([67, 84, 66, 82]);
  view.setUint32(4, 2, true);
  view.setUint32(8, input.symbols.length, true);
  view.setUint32(12, input.queries.length, true);
  view.setUint32(16, files.length, true);
  let at = 20;
  for (const p of parts) {
    if (typeof p === 'number') {
      view.setUint32(at, p, true);
      at += 4;
    } else {
      out.set(p, at);
      at += p.length;
    }
  }
  return out;
}
