/**
 * Host packer/decoder for Rust repository-routes batch observation (RRBR/RRBB).
 * Rust owns syntax-view + literal-route observation; host retains I/O and fact projection.
 */
import { Buffer } from 'node:buffer';
import type { GraphNativePort, GraphNativeSourceFileCompactResult } from '../ports/index.js';

export const REPOSITORY_ROUTES_BATCH_REQUEST_MAGIC = 'RRBR';
export const REPOSITORY_ROUTES_BATCH_RESPONSE_MAGIC = 'RRBB';
export const REPOSITORY_ROUTES_BATCH_VERSION = 1;

const MAX_ITEMS = 512;
const MAX_TOTAL_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Extension codes must match crates/graph-engine repository_routes_batch. */
export const ROUTE_EXTENSION_CODES: Readonly<Record<string, number>> = Object.freeze({
  '.ts': 1,
  '.tsx': 2,
  '.js': 3,
  '.jsx': 4,
  '.mjs': 5,
  '.cjs': 6,
  '.mts': 7,
  '.cts': 8,
  '.py': 9,
  '.go': 10,
  '.java': 11,
  '.cs': 12,
  '.ex': 13,
  '.exs': 14,
  '.kt': 15,
  '.kts': 16,
});

export type NativeLiteralRoute = Readonly<{
  method: string;
  path: string;
}>;

export type NativeRouteObservation = Readonly<{
  routes: readonly NativeLiteralRoute[];
  provenDynamic: number;
  unprovenRouteShaped: number;
  extraCandidates: number;
}>;

export type NativeRouteBatchItem = Readonly<{
  extension: string;
  source: string;
}>;

export type NativeRouteBatchItemResult = Readonly<{
  status: number;
  observation: NativeRouteObservation;
}>;

export function routeExtensionCode(extension: string): number {
  const code = ROUTE_EXTENSION_CODES[extension];
  if (code === undefined) throw new Error('repository-routes-native-extension');
  return code;
}

export function packRepositoryRoutesBatchRequest(
  items: readonly NativeRouteBatchItem[]
): Uint8Array {
  if (items.length === 0 || items.length > MAX_ITEMS) {
    throw new Error('repository-routes-native-item-count');
  }
  let totalSource = 0;
  const lengths = items.map((item) => {
    routeExtensionCode(item.extension);
    const length = Buffer.byteLength(item.source, 'utf8');
    totalSource += length;
    if (totalSource > MAX_TOTAL_SOURCE_BYTES)
      throw new Error('repository-routes-native-source-budget');
    return length;
  });
  const header = 16;
  const table = items.length * 12;
  const length = header + table + totalSource;
  const out = Buffer.allocUnsafe(length);
  out.write(REPOSITORY_ROUTES_BATCH_REQUEST_MAGIC, 0, 4, 'utf8');
  out.writeUInt32LE(REPOSITORY_ROUTES_BATCH_VERSION, 4);
  out.writeUInt32LE(items.length, 8);
  out.writeUInt32LE(totalSource, 12);
  let offset = 0;
  let at = header;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const byteLength = lengths[index]!;
    out.writeUInt32LE(routeExtensionCode(item.extension), at);
    out.writeUInt32LE(offset, at + 4);
    out.writeUInt32LE(byteLength, at + 8);
    at += 12;
    offset += byteLength;
  }
  for (let index = 0; index < items.length; index++) {
    out.write(items[index]!.source, at, lengths[index]!, 'utf8');
    at += lengths[index]!;
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function readU32(view: DataView, at: number): number {
  return view.getUint32(at, true);
}

function readI32(view: DataView, at: number): number {
  return view.getInt32(at, true);
}

function readUtf8(bytes: Uint8Array, at: number, length: number): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(at, at + length));
}

export function decodeRepositoryRoutesBatchResponse(
  payload: Uint8Array
): readonly NativeRouteBatchItemResult[] {
  if (payload.byteLength < 16) throw new Error('repository-routes-native-response-truncated');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const magic = readUtf8(payload, 0, 4);
  if (magic !== REPOSITORY_ROUTES_BATCH_RESPONSE_MAGIC) {
    throw new Error('repository-routes-native-response-magic');
  }
  if (readU32(view, 4) !== REPOSITORY_ROUTES_BATCH_VERSION) {
    throw new Error('repository-routes-native-response-version');
  }
  const itemCount = readU32(view, 8);
  if (itemCount === 0 || itemCount > MAX_ITEMS) {
    throw new Error('repository-routes-native-response-count');
  }
  const totalBytes = readU32(view, 12);
  if (totalBytes !== payload.byteLength || totalBytes > MAX_TOTAL_OUTPUT_BYTES) {
    throw new Error('repository-routes-native-response-size');
  }
  let at = 16;
  const results: NativeRouteBatchItemResult[] = [];
  for (let index = 0; index < itemCount; index += 1) {
    if (at + 20 > payload.byteLength)
      throw new Error('repository-routes-native-response-truncated');
    const status = readI32(view, at);
    const provenDynamic = readU32(view, at + 4);
    const unprovenRouteShaped = readU32(view, at + 8);
    const extraCandidates = readU32(view, at + 12);
    const routeCount = readU32(view, at + 16);
    at += 20;
    if (
      routeCount > Math.floor((payload.byteLength - at) / 8) ||
      (status !== 0 &&
        (routeCount !== 0 ||
          provenDynamic !== 0 ||
          unprovenRouteShaped !== 0 ||
          extraCandidates !== 0))
    )
      throw new Error('repository-routes-native-response-section');
    const routes: NativeLiteralRoute[] = [];
    for (let routeIndex = 0; routeIndex < routeCount; routeIndex += 1) {
      if (at + 4 > payload.byteLength)
        throw new Error('repository-routes-native-response-truncated');
      const methodLen = readU32(view, at);
      at += 4;
      if (at + methodLen + 4 > payload.byteLength) {
        throw new Error('repository-routes-native-response-truncated');
      }
      const method = readUtf8(payload, at, methodLen);
      at += methodLen;
      const pathLen = readU32(view, at);
      at += 4;
      if (at + pathLen > payload.byteLength) {
        throw new Error('repository-routes-native-response-truncated');
      }
      const path = readUtf8(payload, at, pathLen);
      at += pathLen;
      routes.push({ method, path });
    }
    results.push({
      status,
      observation: {
        routes,
        provenDynamic,
        unprovenRouteShaped,
        extraCandidates,
      },
    });
  }
  if (at !== payload.byteLength) throw new Error('repository-routes-native-response-trailing');
  return results;
}

export function observeRepositoryRoutesBatchNative(
  native: Pick<GraphNativePort, 'observeRepositoryRoutesBatch'>,
  items: readonly NativeRouteBatchItem[]
): readonly NativeRouteBatchItemResult[] {
  if (!native.observeRepositoryRoutesBatch) {
    throw new Error('repository-routes-native-unavailable');
  }
  const request = packRepositoryRoutesBatchRequest(items);
  const result: GraphNativeSourceFileCompactResult = native.observeRepositoryRoutesBatch(request);
  if (result.status !== 'complete' || !result.bytes) {
    throw new Error(result.rejectionCode ?? 'repository-routes-native-rejected');
  }
  const decoded = decodeRepositoryRoutesBatchResponse(result.bytes);
  if (decoded.length !== items.length) {
    throw new Error('repository-routes-native-count-mismatch');
  }
  return decoded;
}

/** Ordered chunks bounded by both source bytes and item count. */
export function observeRepositoryRoutesChunkedNative(
  native: Pick<GraphNativePort, 'observeRepositoryRoutesBatch'>,
  items: readonly NativeRouteBatchItem[]
): readonly NativeRouteBatchItemResult[] {
  const results: NativeRouteBatchItemResult[] = [];
  let chunk: NativeRouteBatchItem[] = [];
  let bytes = 0;
  const flush = () => {
    if (chunk.length) results.push(...observeRepositoryRoutesBatchNative(native, chunk));
    chunk = [];
    bytes = 0;
  };
  for (const item of items) {
    const size = Buffer.byteLength(item.source, 'utf8');
    if (size > MAX_TOTAL_SOURCE_BYTES) throw new Error('repository-routes-native-source-budget');
    if (chunk.length >= MAX_ITEMS || bytes + size > MAX_TOTAL_SOURCE_BYTES) flush();
    chunk.push(item);
    bytes += size;
  }
  flush();
  return results;
}
