/** Rust-owned package.json decoding and declaration extraction. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DECLARATIONS = 200_000;

export function parsePackageManifestNative(native: GraphNativePort, source: Uint8Array) {
  if (source.byteLength > MAX_BYTES) throw new Error('package-manifest-input-limit');
  const bytes = executeImportCommand(native, packImportCommand(0, 22, [source]));
  if (
    bytes.byteLength < 20 ||
    bytes.byteLength > 24 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'PMD1'
  )
    throw new Error('package-manifest-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('package-manifest-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const string = () => {
    const size = word();
    if (size > MAX_BYTES || at + size > bytes.byteLength)
      throw new Error('package-manifest-string');
    const value = decoder.decode(bytes.subarray(at, at + size));
    at += size;
    return value;
  };
  const hasName = word();
  if (hasName > 1) throw new Error('package-manifest-name-flag');
  const name = string();
  if ((hasName === 0) !== (name === '')) throw new Error('package-manifest-name');
  const readNames = () => {
    const count = word();
    if (count > MAX_DECLARATIONS || count > (bytes.byteLength - at) / 4) {
      throw new Error('package-manifest-count');
    }
    const values: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < count; i++) {
      const value = string();
      if (!value || seen.has(value)) throw new Error('package-manifest-duplicate');
      seen.add(value);
      values.push(value);
    }
    return values;
  };
  const dependencies = readNames();
  const scripts = readNames();
  if (at !== bytes.byteLength) throw new Error('package-manifest-trailing');
  return Object.freeze({
    declaredName: hasName === 1 ? name : null,
    dependencies: Object.freeze(dependencies),
    scripts: Object.freeze(scripts),
    plan: bytes.slice(),
  });
}

export function projectPackageManifestNative(
  native: GraphNativePort,
  plan: Uint8Array,
  context: {
    locator: string;
    scope: unknown;
    providerId: string;
    providerVersion: string;
    digest: { algorithm: string; value: string };
    inputDigest: unknown;
    inputIndex: number;
    remaining: number;
    dependencies: readonly string[];
    scripts: readonly string[];
  }
) {
  const scope = canonicalizeGraphValue(context.scope);
  const inputDigest = canonicalizeGraphValue(context.inputDigest);
  if (!scope.accepted || !inputDigest.accepted) throw new Error('package-manifest-context');
  const parts: (string | number | Uint8Array)[] = [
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
    context.dependencies.length,
    ...context.dependencies,
    context.scripts.length,
    ...context.scripts,
  ];
  const bytes = executeImportCommand(native, packImportCommand(0, 23, parts));
  if (
    bytes.byteLength < 20 ||
    bytes.byteLength > 24 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'PMR1'
  )
    throw new Error('package-manifest-projection-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('package-manifest-projection-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const flags = word();
  const factCount = word();
  if ((flags & ~7) !== 0 || factCount === 0 || factCount > context.remaining + 1) {
    throw new Error('package-manifest-projection-count');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const factIds: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < factCount; index++) {
    const length = word();
    if (!length || length > MAX_BYTES || at + length > bytes.byteLength) {
      throw new Error('package-manifest-projection-fact-id');
    }
    const id = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    if (seen.has(id)) throw new Error('package-manifest-projection-duplicate-id');
    seen.add(id);
    factIds.push(id);
  }
  const compactLength = word();
  if (compactLength < 12 || at + compactLength !== bytes.byteLength) {
    throw new Error('package-manifest-projection-compact-length');
  }
  const compact = bytes.slice(at);
  if (Buffer.from(compact.subarray(0, 4)).toString('ascii') !== 'WGF1') {
    throw new Error('package-manifest-projection-compact-magic');
  }
  return Object.freeze({
    declaredNameMissing: (flags & 1) !== 0,
    dependenciesTruncated: (flags & 2) !== 0,
    scriptsTruncated: (flags & 4) !== 0,
    compact: Object.freeze({ bytes: compact, factCount, factIds: Object.freeze(factIds) }),
  });
}
