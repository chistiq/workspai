/** Bounded Rust CODEOWNERS parser and last-rule matcher adapter. */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 100_000;
const MAX_WIRE_BYTES = 16 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface CodeownersMatch {
  readonly fileIndex: number;
  readonly line: number;
  readonly pattern: string;
  readonly owners: readonly string[];
}

export interface CodeownersResult {
  readonly invalidLines: readonly number[];
  readonly matches: readonly CodeownersMatch[];
}

export function matchCodeownersNative(
  native: GraphNativePort,
  source: Uint8Array,
  files: readonly string[]
): CodeownersResult {
  if (source.byteLength > MAX_SOURCE_BYTES || files.length > MAX_FILES)
    throw new Error('codeowners-input-limit');
  let totalBytes = source.byteLength + 24;
  for (const file of files) {
    const size = Buffer.byteLength(file);
    totalBytes += 4 + size;
    if (totalBytes > MAX_WIRE_BYTES) throw new Error('codeowners-wire-limit');
  }
  decoder.decode(source);
  const response = executeImportCommand(
    native,
    packImportCommand(0, 41, [source, files.length, ...files])
  );
  if (
    response.byteLength < 12 ||
    response.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(response.subarray(0, 4)).toString('ascii') !== 'COW1'
  )
    throw new Error('codeowners-wire');
  const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
  let offset = 4;
  const word = (): number => {
    if (offset + 4 > response.byteLength) throw new Error('codeowners-truncated');
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  };
  const string = (): string => {
    const length = word();
    if (length > response.byteLength - offset) throw new Error('codeowners-string-bounds');
    const value = decoder.decode(response.subarray(offset, offset + length));
    offset += length;
    return value;
  };
  const invalidCount = word();
  if (invalidCount > response.byteLength / 4 || invalidCount > 100_000)
    throw new Error('codeowners-invalid-count');
  const invalidLines: number[] = [];
  let previousLine = 0;
  for (let index = 0; index < invalidCount; index += 1) {
    const line = word();
    if (line <= previousLine) throw new Error('codeowners-invalid-order');
    invalidLines.push(line);
    previousLine = line;
  }
  const matchCount = word();
  if (matchCount > files.length || matchCount > response.byteLength / 16)
    throw new Error('codeowners-match-count');
  const matches: CodeownersMatch[] = [];
  let previousFile = -1;
  let totalOwners = 0;
  for (let index = 0; index < matchCount; index += 1) {
    const fileIndex = word();
    const line = word();
    const pattern = string();
    const ownerCount = word();
    totalOwners += ownerCount;
    if (
      fileIndex <= previousFile ||
      fileIndex >= files.length ||
      line === 0 ||
      !pattern ||
      ownerCount === 0 ||
      ownerCount > 250_000 ||
      totalOwners > 250_000 ||
      ownerCount > (response.byteLength - offset) / 4
    )
      throw new Error('codeowners-match-row');
    const owners = Array.from({ length: ownerCount }, string);
    if (owners.some((owner) => !owner)) throw new Error('codeowners-owner');
    matches.push(Object.freeze({ fileIndex, line, pattern, owners: Object.freeze(owners) }));
    previousFile = fileIndex;
  }
  if (offset !== response.byteLength) throw new Error('codeowners-trailing-bytes');
  return Object.freeze({
    invalidLines: Object.freeze(invalidLines),
    matches: Object.freeze(matches),
  });
}

export interface CodeownersProjection {
  readonly invalidLines: readonly number[];
  readonly factCount: number;
  readonly chunks: readonly NonNullable<
    import('../contracts/index.js').GraphFactBatch['nativeCompactBatch']
  >[];
}

/** SP2 op44: the host transports source/context; Rust owns identities and WGF. */
export function projectCodeownersNative(
  native: GraphNativePort,
  source: Uint8Array,
  files: readonly string[],
  context: {
    readonly locator: string;
    readonly scope: unknown;
    readonly providerId: string;
    readonly providerVersion: string;
    readonly digest: { readonly algorithm: string; readonly value: string };
    readonly inputIndex: number;
    readonly remaining: number;
  }
): CodeownersProjection {
  if (source.byteLength > MAX_SOURCE_BYTES || files.length > MAX_FILES)
    throw new Error('codeowners-input-limit');
  if (
    !Number.isSafeInteger(context.inputIndex) ||
    context.inputIndex < 0 ||
    context.inputIndex > 0xffffffff ||
    !Number.isSafeInteger(context.remaining) ||
    context.remaining < 0 ||
    context.remaining > 250_000
  )
    throw new Error('codeowners-projection-limit');
  const scope = canonicalizeGraphValue(context.scope);
  const digest = canonicalizeGraphValue(context.digest);
  if (!scope.accepted || !digest.accepted) throw new Error('codeowners-context');
  // Locale ordering is a host runtime service, without parsing in TypeScript.
  // ASCII is fully owned by Rust; non-ASCII requests use the native matcher
  // plan to rank only the selected owners through the same ICU as the old API.
  let ownerOrder: string[] = [];
  if (source.some((byte) => byte >= 0x80)) {
    const matched = matchCodeownersNative(native, source, files);
    ownerOrder = [...new Set(matched.matches.flatMap((match) => match.owners))].sort(
      (left, right) => left.localeCompare(right)
    );
  }
  let ownerRank = 0;
  const ownerParts = ownerOrder.flatMap((owner, index) => {
    if (index > 0 && ownerOrder[index - 1]!.localeCompare(owner) !== 0) ownerRank++;
    return [owner, ownerRank];
  });
  const response = executeImportCommand(
    native,
    packImportCommand(0, 44, [
      source,
      context.locator,
      scope.value,
      context.providerId,
      context.providerVersion,
      context.digest.algorithm,
      context.digest.value,
      digest.value,
      context.inputIndex,
      context.remaining,
      files.length,
      ...files,
      ownerOrder.length,
      ...ownerParts,
    ])
  );
  return decodeCodeownersProjection(response, context);
}

/** Transport-only validation; compact semantic admission remains Rust-owned. */
export function decodeCodeownersProjection(
  bytes: Uint8Array,
  context: {
    readonly inputIndex: number;
    readonly digest: { readonly value: string };
    readonly remaining: number;
  }
): CodeownersProjection {
  if (
    bytes.byteLength < 16 ||
    bytes.byteLength > 24 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'CWP1'
  )
    throw new Error('codeowners-projection-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = (): number => {
    if (at + 4 > bytes.byteLength) throw new Error('codeowners-projection-truncated');
    const result = view.getUint32(at, true);
    at += 4;
    return result;
  };
  const invalidCount = word();
  if (invalidCount > 100_000 || invalidCount > (bytes.byteLength - at) / 4)
    throw new Error('codeowners-projection-invalid-count');
  const invalidLines: number[] = [];
  let previousLine = 0;
  for (let index = 0; index < invalidCount; index++) {
    const line = word();
    if (line <= previousLine) throw new Error('codeowners-projection-invalid-order');
    invalidLines.push(line);
    previousLine = line;
  }
  const chunkCount = word();
  const factCount = word();
  if (
    factCount > context.remaining ||
    factCount > 250_000 ||
    chunkCount !== Math.ceil(factCount / 512)
  )
    throw new Error('codeowners-projection-count');
  const chunks: NonNullable<
    import('../contracts/index.js').GraphFactBatch['nativeCompactBatch']
  >[] = [];
  let factIndex = 0;
  for (let index = 0; index < chunkCount; index++) {
    const count = word();
    if (count !== Math.min(512, factCount - factIndex))
      throw new Error('codeowners-projection-chunk-count');
    const factIds: string[] = [];
    for (let row = 0; row < count; row++) {
      const length = word();
      if (!length || length > 4096 || length > bytes.byteLength - at)
        throw new Error('codeowners-projection-id');
      const id = decoder.decode(bytes.subarray(at, at + length));
      at += length;
      const expected = `fact:codeowners:${String(context.inputIndex).padStart(8, '0')}:${String(factIndex++).padStart(8, '0')}:${context.digest.value}`;
      if (id !== expected) throw new Error('codeowners-projection-identity');
      factIds.push(id);
    }
    const length = word();
    if (length < 12 || length > 8 * 1024 * 1024 || length > bytes.byteLength - at)
      throw new Error('codeowners-projection-compact-length');
    const compact = bytes.slice(at, at + length);
    at += length;
    if (Buffer.from(compact.subarray(0, 4)).toString('ascii') !== 'WGF1')
      throw new Error('codeowners-projection-compact');
    chunks.push(
      Object.freeze({ bytes: compact, factCount: count, factIds: Object.freeze(factIds) })
    );
  }
  if (at !== bytes.byteLength) throw new Error('codeowners-projection-trailing');
  return Object.freeze({
    invalidLines: Object.freeze(invalidLines),
    factCount,
    chunks: Object.freeze(chunks),
  });
}
