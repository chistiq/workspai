/** Thin control/wire adapter for Rust-owned GraphQL parsing and WGF projection. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_WIRE_BYTES = 24 * 1024 * 1024;

function reader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('graphql-native-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const string = () => {
    const length = word();
    if (length > MAX_SOURCE_BYTES || at + length > bytes.byteLength)
      throw new Error('graphql-native-string');
    const value = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    return value;
  };
  return {
    word,
    string,
    get at() {
      return at;
    },
  };
}

export function parseGraphqlContractNative(
  native: GraphNativePort,
  source: Uint8Array
): Uint8Array {
  if (source.byteLength > MAX_SOURCE_BYTES) throw new Error('graphql-native-source-limit');
  const bytes = executeImportCommand(native, packImportCommand(0, 30, [source]));
  if (
    bytes.byteLength < 8 ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'GQL1'
  )
    throw new Error('graphql-native-plan');
  const input = reader(bytes);
  const count = input.word();
  if (count > 50_000 || count > Math.floor((bytes.byteLength - 8) / 16))
    throw new Error('graphql-native-count');
  for (let i = 0; i < count; i++) {
    const kind = input.string();
    const name = input.string();
    const line = input.word();
    const extended = input.word();
    if (!kind || !name || line < 1 || extended > 1) throw new Error('graphql-native-definition');
  }
  if (input.at !== bytes.byteLength) throw new Error('graphql-native-trailing');
  return bytes.slice();
}

export function projectGraphqlContractNative(
  native: GraphNativePort,
  plan: Uint8Array,
  context: {
    locator: string;
    scope: unknown;
    providerId: string;
    providerVersion: string;
    digest: { algorithm: string; value: string };
    inputIndex: number;
    remaining: number;
  }
) {
  const scope = canonicalizeGraphValue(context.scope);
  const inputDigest = canonicalizeGraphValue(context.digest);
  if (!scope.accepted || !inputDigest.accepted) throw new Error('graphql-native-context');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 31, [
      plan,
      context.locator,
      scope.value,
      context.providerId,
      context.providerVersion,
      context.digest.algorithm,
      context.digest.value,
      inputDigest.value,
      context.inputIndex,
      context.remaining,
    ])
  );
  if (
    bytes.byteLength < 12 ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'GQR1'
  )
    throw new Error('graphql-native-response');
  const input = reader(bytes);
  const count = input.word();
  if (count === 0 || count > context.remaining || count > 250_000)
    throw new Error('graphql-native-fact-count');
  const factIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const id = input.string();
    if (!id || seen.has(id)) throw new Error('graphql-native-fact-id');
    factIds.push(id);
    seen.add(id);
  }
  const compactLength = input.word();
  if (compactLength < 12 || input.at + compactLength !== bytes.byteLength)
    throw new Error('graphql-native-compact-length');
  const compact = bytes.slice(input.at);
  if (Buffer.from(compact.subarray(0, 4)).toString('ascii') !== 'WGF1')
    throw new Error('graphql-native-compact-magic');
  return Object.freeze({
    compact: Object.freeze({ bytes: compact, factCount: count, factIds: Object.freeze(factIds) }),
  });
}
