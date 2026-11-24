import type { GraphNativePort } from './index.js';

export const SOURCE_PIPELINE_MAX_BYTES = 24 * 1024 * 1024;
const encoder = new TextEncoder();
const STATELESS_OPS = new Set([
  9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  37, 38, 39, 40, 41, 42, 43, 44, 45, 47, 49, 50, 51, 55, 56,
]);
const SESSION_OPS = new Set([...STATELESS_OPS, 6, 7, 8, 10]);

/** Encodes a bounded SP2 source-pipeline command shared by native providers and queries. */
export function packImportCommand(
  handle: number,
  op: number,
  parts: readonly (string | number | Uint8Array)[]
): Uint8Array {
  if (
    !Number.isSafeInteger(op) ||
    !SESSION_OPS.has(op) ||
    !Number.isSafeInteger(handle) ||
    handle < 0 ||
    handle > 0xffffffff ||
    (handle === 0 && !STATELESS_OPS.has(op))
  )
    throw new Error('esm-native-session');

  const encodedParts = parts.map((part) =>
    typeof part === 'string' ? encoder.encode(part) : typeof part === 'number' ? undefined : part
  );
  let size = 16;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (typeof part === 'number' && (!Number.isSafeInteger(part) || part < 0 || part > 0xffffffff))
      throw new Error('esm-native-count');
    const bytes = encodedParts[index];
    const byteLength = typeof part === 'number' ? 0 : (bytes?.byteLength ?? 0);
    size += typeof part === 'number' ? 4 : 4 + byteLength;
    if (!Number.isSafeInteger(size) || size > SOURCE_PIPELINE_MAX_BYTES)
      throw new Error('esm-native-request-budget');
  }

  const output = new Uint8Array(size);
  output.set([0x53, 0x50, 0x32, 0], 0);
  const view = new DataView(output.buffer);
  view.setUint32(4, 2, true);
  view.setUint32(8, op, true);
  view.setUint32(12, handle, true);
  let at = 16;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (typeof part === 'number') {
      view.setUint32(at, part, true);
      at += 4;
      continue;
    }
    const bytes = encodedParts[index];
    if (!bytes) throw new Error('esm-native-part');
    view.setUint32(at, bytes.byteLength, true);
    output.set(bytes, at + 4);
    at += 4 + bytes.byteLength;
  }
  return output;
}

export function executeImportCommand(native: GraphNativePort, bytes: Uint8Array): Uint8Array {
  if (!native.sourcePipelineCommand) throw new Error('esm-native-unavailable');
  const result = native.sourcePipelineCommand(bytes);
  if (result.status !== 'complete' || !result.bytes)
    throw new Error(result.rejectionCode ?? 'esm-native-failed');
  return result.bytes;
}
