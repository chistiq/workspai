/** Rust-owned pyproject script extraction, identity, and compact fact projection. */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;

export function projectPythonScriptsNative(
  native: GraphNativePort,
  source: Uint8Array,
  context: {
    readonly locator: string;
    readonly scope: unknown;
    readonly providerId: string;
    readonly providerVersion: string;
    readonly digest: { readonly algorithm: string; readonly value: string };
    readonly inputDigest: unknown;
    readonly inputIndex: number;
    readonly remaining: number;
  }
) {
  if (source.byteLength > MAX_SOURCE_BYTES) throw new Error('python-scripts-source-limit');
  const scope = canonicalizeGraphValue(context.scope);
  const digest = canonicalizeGraphValue(context.inputDigest);
  if (!scope.accepted || !digest.accepted) throw new Error('python-scripts-context');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 26, [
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
    ])
  );
  if (
    bytes.byteLength < 16 ||
    bytes.byteLength > MAX_RESPONSE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'PSR1'
  )
    throw new Error('python-scripts-response');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('python-scripts-response-truncated');
    const result = view.getUint32(at, true);
    at += 4;
    return result;
  };
  const flags = word();
  const count = word();
  if ((flags & ~1) !== 0 || count > context.remaining || count > 20_000) {
    throw new Error('python-scripts-response-count');
  }
  const factIds: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const size = word();
    if (size === 0 || size > MAX_SOURCE_BYTES || at + size > bytes.byteLength) {
      throw new Error('python-scripts-response-id');
    }
    const id = decoder.decode(bytes.subarray(at, at + size));
    at += size;
    if (seen.has(id)) throw new Error('python-scripts-response-duplicate-id');
    seen.add(id);
    factIds.push(id);
  }
  const compactLength = word();
  if (at + compactLength !== bytes.byteLength || (count === 0) !== (compactLength === 0)) {
    throw new Error('python-scripts-response-compact-length');
  }
  const compact = compactLength === 0 ? undefined : bytes.slice(at);
  if (compact && Buffer.from(compact.subarray(0, 4)).toString('ascii') !== 'WGF1') {
    throw new Error('python-scripts-response-compact-magic');
  }
  return Object.freeze({
    truncated: (flags & 1) !== 0,
    factCount: count,
    factIds: Object.freeze(factIds),
    ...(compact ? { compact: Object.freeze({ bytes: compact, factCount: count, factIds }) } : {}),
  });
}
