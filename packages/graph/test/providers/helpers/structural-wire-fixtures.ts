import {
  RUST_STRUCTURAL_SOURCE_WIRE_MAGIC,
  RUST_STRUCTURAL_SOURCE_WIRE_VERSION,
} from '../../../src/providers/rust-structural-source-wire.js';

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

/** Minimal valid empty SSA2 payload for decoder negative mutations. */
export function emptyValidStructuralWire(): Uint8Array {
  const magic = new TextEncoder().encode(RUST_STRUCTURAL_SOURCE_WIRE_MAGIC);
  return concat([
    magic,
    writeU32LE(RUST_STRUCTURAL_SOURCE_WIRE_VERSION),
    new Uint8Array([0, 0]),
    writeU32LE(0),
    writeU32LE(0),
    writeU32LE(0),
    writeU32LE(0),
  ]);
}
