/**
 * Host transport for Rust source.file projection (WGF2).
 * SF7 product input is inventory only; Rust owns identity and fact bytes.
 * Legacy resolved-identity SF1 fixture packing lives only under test/support.
 */
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { COMPACT_FACT_BATCH_LIMIT } from '../application/compact-fact-ir.js';
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { noteNativeSourceEdges } from '../application/native-source-edge-telemetry.js';

/** Host SF1 envelope budget (matches Rust MAX_COMPACT_INPUT_BYTES). */
export const SOURCE_FILE_MAX_REQUEST_BYTES = 24 * 1024 * 1024;

export type SourceFileNativeCompactBatch = Readonly<{
  bytes: Uint8Array;
  factCount: number;
  factIds: readonly string[];
}>;

export type SourceFileNativeInventoryRequest = Readonly<{
  scope: unknown;
  providerId: string;
  providerVersion: string;
  rows: readonly Readonly<{ inputIndex: number; input: GraphProviderInput }>[];
}>;

/** SF5: host serializes inventory; Rust resolves identity and builds WGF facts. */
export function packSourceFileNativeInventoryRequest(
  request: SourceFileNativeInventoryRequest,
  version: 5 | 6 | 7 = 5
): Uint8Array {
  if (version >= 6 && request.rows.length > 128) throw new Error('source-file-native-row-limit');
  if (!request.rows.length || request.rows.length > COMPACT_FACT_BATCH_LIMIT) {
    throw new Error('source-file-native-row-limit');
  }
  const encoder = new TextEncoder();
  const fragments: (number | Uint8Array)[] = [];
  let size = 8;
  const word = (value: number) => {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
      throw new Error('source-file-native-index');
    }
    if (size + 4 > SOURCE_FILE_MAX_REQUEST_BYTES) {
      throw new Error('source-file-native-request-budget');
    }
    fragments.push(value);
    size += 4;
  };
  const text = (value: string) => {
    // TextEncoder replaces lone surrogates; identity inputs must reject rather
    // than silently bind a different locator. Unicode scalar pairs stay valid.
    if (/[\uD800-\uDFFF]/u.test(value)) throw new Error('source-file-native-utf16');
    if (value.length + size + 4 > SOURCE_FILE_MAX_REQUEST_BYTES) {
      throw new Error('source-file-native-request-budget');
    }
    const bytes = encoder.encode(value);
    if (bytes.byteLength + size + 4 > SOURCE_FILE_MAX_REQUEST_BYTES) {
      throw new Error('source-file-native-request-budget');
    }
    word(bytes.byteLength);
    fragments.push(bytes);
    size += bytes.byteLength;
  };
  const scope = canonicalizeGraphValue(request.scope);
  if (!scope.accepted) throw new Error('source-file-native-scope-canonical');
  text(scope.value);
  text(request.providerId);
  text(request.providerVersion);
  word(request.rows.length);
  for (const { inputIndex, input } of request.rows) {
    word(inputIndex);
    text(input.locator);
    text(input.digest.algorithm);
    text(input.digest.value);
    const digest = canonicalizeGraphValue(input.digest);
    if (!digest.accepted) throw new Error('source-file-native-digest-canonical');
    text(digest.value);
  }
  const bytes = new Uint8Array(size);
  bytes.set([83, 70, 49, 0]);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, version, true);
  let at = 8;
  for (const fragment of fragments) {
    if (typeof fragment === 'number') {
      view.setUint32(at, fragment, true);
      at += 4;
    } else {
      bytes.set(fragment, at);
      at += fragment.byteLength;
    }
  }
  return bytes;
}

/** One native invocation, retaining one opaque compact partition per locator. */
export function encodeSourceFileNativeInventoryChunks(
  native: GraphNativePort,
  request: SourceFileNativeInventoryRequest
): readonly SourceFileNativeCompactBatch[] {
  if (!request.rows.length || request.rows.length > 128)
    throw new Error('source-file-native-row-limit');
  if (!native.encodeSourceFileCompact) throw new Error('source-file-native-encode-unavailable');
  const result = native.encodeSourceFileCompact(packSourceFileNativeInventoryRequest(request, 7));
  if (result.status !== 'complete' || !result.bytes)
    throw new Error(result.rejectionCode ?? 'source-file-native-encode-failed');
  const partitions = decodeSourceFileInventoryChunksResponse(result.bytes, request.rows.length);
  noteNativeSourceEdges('projected', request.providerId, request.rows.length);
  return partitions;
}

export function decodeSourceFileInventoryChunksResponse(
  bytes: Uint8Array,
  expectedCount: number
): readonly SourceFileNativeCompactBatch[] {
  if (!Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > 128)
    throw new Error('source-file-native-batch-count');
  if (bytes.byteLength < 16 || bytes.byteLength > SOURCE_FILE_MAX_REQUEST_BYTES)
    throw new Error('source-file-native-batch-header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(0, true) !== 0x32424653 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== expectedCount ||
    view.getUint32(12, true) !== 0
  )
    throw new Error('source-file-native-batch-header');
  const partitions: SourceFileNativeCompactBatch[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true }),
    seen = new Set<string>();
  let at = 16;
  for (let index = 0; index < expectedCount; index++) {
    if (at + 4 > bytes.byteLength) throw new Error('source-file-native-batch-bounds');
    const idLength = view.getUint32(at, true);
    at += 4;
    if (idLength === 0 || at + idLength + 4 > bytes.byteLength)
      throw new Error('source-file-native-batch-bounds');
    const id = decoder.decode(bytes.subarray(at, at + idLength));
    at += idLength;
    if (seen.has(id)) throw new Error('source-file-native-batch-duplicate');
    seen.add(id);
    const length = view.getUint32(at, true);
    at += 4;
    if (length < 12 || at + length > bytes.byteLength)
      throw new Error('source-file-native-batch-bounds');
    partitions.push({
      bytes: bytes.slice(at, at + length),
      factCount: 1,
      factIds: Object.freeze([id]),
    });
    at += length;
  }
  if (at !== bytes.byteLength) throw new Error('source-file-native-batch-trailing');
  // Projection evidence is recorded only after the complete response frames.
  // Current-context semantic admission still validates every opaque partition.
  return partitions;
}
