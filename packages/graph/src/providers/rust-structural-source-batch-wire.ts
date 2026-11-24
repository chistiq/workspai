import type { GraphStructuralLanguage } from '../contracts/index.js';

const LANGUAGE_UNSPECIFIED = 255;
const NATIVE_DECLARATION_LANGUAGES: readonly GraphStructuralLanguage[] = Object.freeze([
  'node',
  'python',
  'go',
  'java',
  'dotnet',
  'rust',
  'c-cpp',
  'objective-c-matlab',
  'php',
  'ruby',
  'swift',
  'elixir',
  'kotlin',
]);

function languageCode(language: GraphStructuralLanguage | null): number | undefined {
  if (language === null) return LANGUAGE_UNSPECIFIED;
  const index = NATIVE_DECLARATION_LANGUAGES.indexOf(language);
  return index >= 0 ? index : undefined;
}

export const RUST_STRUCTURAL_BATCH_REQUEST_MAGIC = 'SSBR';
export const RUST_STRUCTURAL_BATCH_RESPONSE_MAGIC = 'SSBB';
export const RUST_STRUCTURAL_BATCH_CONTRACT_VERSION = 1;
export const MAX_STRUCTURAL_BATCH_ITEMS = 512;
export const MAX_STRUCTURAL_SOURCE_ITEM_BYTES = 4 * 1024 * 1024;
export const MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES = 16 * 1024 * 1024;
export const MAX_STRUCTURAL_BATCH_TOTAL_OUTPUT_BYTES = 8 * 1024 * 1024;

const REQUEST_HEADER_BYTES = 16;
const ITEM_DESCRIPTOR_BYTES = 12;
const RESPONSE_HEADER_BYTES = 16;

export type StructuralBatchRequestItem = Readonly<{
  readonly language: GraphStructuralLanguage | null;
  readonly source: string;
  readonly sourceUtf8ByteLength?: number;
}>;

export type DecodedStructuralBatchItem = Readonly<{
  readonly status: number;
  readonly wire: Uint8Array;
}>;

export type DecodedStructuralBatchResponse = Readonly<{
  readonly contractVersion: number;
  readonly items: readonly DecodedStructuralBatchItem[];
}>;

function readI32(view: DataView, offset: number): number {
  return view.getInt32(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

export function encodeStructuralBatchRequest(
  items: readonly StructuralBatchRequestItem[]
): Uint8Array {
  if (items.length === 0 || items.length > MAX_STRUCTURAL_BATCH_ITEMS) {
    throw new Error('structural-batch-item-count');
  }
  const encoder = new TextEncoder();
  const blobs: Uint8Array[] = [];
  let totalSource = 0;
  const descriptors: Array<{ language: number; offset: number; length: number }> = [];
  for (const item of items) {
    const language = languageCode(item.language);
    if (language === undefined) throw new Error('structural-batch-language');
    const bytes =
      item.sourceUtf8ByteLength !== undefined
        ? (() => {
            const encoded = encoder.encode(item.source);
            if (encoded.byteLength !== item.sourceUtf8ByteLength) {
              throw new Error('structural-batch-item-bytes-mismatch');
            }
            return encoded;
          })()
        : encoder.encode(item.source);
    if (bytes.byteLength > MAX_STRUCTURAL_SOURCE_ITEM_BYTES)
      throw new Error('structural-batch-item-bytes');
    const offset = totalSource;
    totalSource += bytes.byteLength;
    if (totalSource > MAX_STRUCTURAL_BATCH_TOTAL_SOURCE_BYTES) {
      throw new Error('structural-batch-total-source');
    }
    descriptors.push({ language, offset, length: bytes.byteLength });
    blobs.push(bytes);
  }
  const out = new Uint8Array(
    REQUEST_HEADER_BYTES + descriptors.length * ITEM_DESCRIPTOR_BYTES + totalSource
  );
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(new TextEncoder().encode(RUST_STRUCTURAL_BATCH_REQUEST_MAGIC), 0);
  view.setUint32(4, RUST_STRUCTURAL_BATCH_CONTRACT_VERSION, true);
  view.setUint32(8, items.length, true);
  view.setUint32(12, totalSource, true);
  let tableAt = REQUEST_HEADER_BYTES;
  for (const descriptor of descriptors) {
    view.setUint32(tableAt, descriptor.language, true);
    view.setUint32(tableAt + 4, descriptor.offset, true);
    view.setUint32(tableAt + 8, descriptor.length, true);
    tableAt += ITEM_DESCRIPTOR_BYTES;
  }
  let blobAt = REQUEST_HEADER_BYTES + descriptors.length * ITEM_DESCRIPTOR_BYTES;
  for (const blob of blobs) {
    out.set(blob, blobAt);
    blobAt += blob.byteLength;
  }
  return out;
}

export function decodeStructuralBatchResponse(bytes: Uint8Array): DecodedStructuralBatchResponse {
  if (bytes.byteLength < RESPONSE_HEADER_BYTES) {
    throw new Error('structural-batch-response-too-short');
  }
  const magic = new TextDecoder().decode(bytes.subarray(0, 4));
  if (magic !== RUST_STRUCTURAL_BATCH_RESPONSE_MAGIC) {
    throw new Error('structural-batch-response-magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const contractVersion = readU32(view, 4);
  if (contractVersion !== RUST_STRUCTURAL_BATCH_CONTRACT_VERSION) {
    throw new Error('structural-batch-response-version');
  }
  const itemCount = readU32(view, 8);
  if (itemCount === 0 || itemCount > MAX_STRUCTURAL_BATCH_ITEMS) {
    throw new Error('structural-batch-response-item-count');
  }
  const totalWire = readU32(view, 12);
  const tableEnd = RESPONSE_HEADER_BYTES + itemCount * ITEM_DESCRIPTOR_BYTES;
  if (tableEnd > bytes.byteLength) {
    throw new Error('structural-batch-response-table-bounds');
  }
  if (tableEnd + totalWire !== bytes.byteLength) {
    throw new Error('structural-batch-response-trailing');
  }
  const items: DecodedStructuralBatchItem[] = [];
  let payloadCursor = 0;
  for (let index = 0; index < itemCount; index += 1) {
    const base = RESPONSE_HEADER_BYTES + index * ITEM_DESCRIPTOR_BYTES;
    const status = readI32(view, base);
    const offset = readU32(view, base + 4);
    const length = readU32(view, base + 8);
    if (status > 0) {
      if (length === 0 || status !== length) {
        throw new Error('structural-batch-response-status-length');
      }
      if (offset !== payloadCursor) {
        throw new Error('structural-batch-response-wire-gap');
      }
      const start = tableEnd + offset;
      const end = start + length;
      if (end > bytes.byteLength || end < start) {
        throw new Error('structural-batch-response-wire-bounds');
      }
      items.push(
        Object.freeze({
          status,
          wire: bytes.slice(start, end),
        })
      );
      payloadCursor += length;
      continue;
    }
    if (length !== 0) {
      throw new Error('structural-batch-response-rejected-nonempty-wire');
    }
    items.push(Object.freeze({ status, wire: new Uint8Array(0) }));
  }
  if (payloadCursor !== totalWire) {
    throw new Error('structural-batch-response-total-wire');
  }
  return Object.freeze({
    contractVersion,
    items: Object.freeze(items),
  });
}
