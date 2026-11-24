/** Control/wire adapter for Rust-owned ecosystem manifest extraction and projection. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DECLARATIONS = 10_000;
const MAX_WIRE = 24 * 1024 * 1024;

function reader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('ecosystem-manifest-truncated');
    const result = view.getUint32(at, true);
    at += 4;
    return result;
  };
  const string = (maximum = MAX_BYTES) => {
    const length = word();
    if (length > maximum || at + length > bytes.byteLength)
      throw new Error('ecosystem-manifest-string');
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

export function parseEcosystemManifestNative(
  native: GraphNativePort,
  locator: string,
  source: Uint8Array
) {
  if (source.byteLength > MAX_BYTES) throw new Error('ecosystem-manifest-input-limit');
  const bytes = executeImportCommand(native, packImportCommand(0, 28, [locator, source]));
  if (
    bytes.byteLength < 20 ||
    bytes.byteLength > MAX_WIRE ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'EMD1'
  )
    throw new Error('ecosystem-manifest-parse-wire');
  const input = reader(bytes);
  const ecosystemCode = input.word();
  if (ecosystemCode < 1 || ecosystemCode > 14) throw new Error('ecosystem-manifest-kind');
  const ecosystem = [
    '',
    'cargo',
    'go',
    'cmake',
    'composer',
    'maven',
    'nuget',
    'python',
    'gradle',
    'ruby',
    'elixir',
    'dart',
    'swift',
    'clojure',
    'scala',
  ][ecosystemCode];
  const flags = input.word();
  if (flags > 1) throw new Error('ecosystem-manifest-flags');
  const name = input.string();
  if (!name) throw new Error('ecosystem-manifest-name');
  const count = input.word();
  if (count > MAX_DECLARATIONS) throw new Error('ecosystem-manifest-count');
  const dependencies: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const dependency = input.string();
    if (!dependency || seen.has(dependency)) throw new Error('ecosystem-manifest-duplicate');
    dependencies.push(dependency);
    seen.add(dependency);
  }
  if (input.at !== bytes.byteLength) throw new Error('ecosystem-manifest-trailing');
  return Object.freeze({
    ecosystem,
    name,
    dependencies: Object.freeze(dependencies),
    dependenciesTruncated: flags === 1,
    plan: bytes.slice(),
  });
}

export function projectEcosystemManifestNative(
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
  }
) {
  const scope = canonicalizeGraphValue(context.scope);
  const inputDigest = canonicalizeGraphValue(context.inputDigest);
  if (!scope.accepted || !inputDigest.accepted) throw new Error('ecosystem-manifest-context');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 29, [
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
    ])
  );
  if (
    bytes.byteLength < 20 ||
    bytes.byteLength > MAX_WIRE ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'EMR1'
  )
    throw new Error('ecosystem-manifest-project-wire');
  const input = reader(bytes);
  const flags = input.word();
  const count = input.word();
  if (flags > 1 || count === 0 || count > context.remaining)
    throw new Error('ecosystem-manifest-project-count');
  const factIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const id = input.string();
    if (!id || seen.has(id)) throw new Error('ecosystem-manifest-fact-id');
    factIds.push(id);
    seen.add(id);
  }
  const compactLength = input.word();
  if (compactLength < 12 || input.at + compactLength !== bytes.byteLength)
    throw new Error('ecosystem-manifest-compact-length');
  const compact = bytes.slice(input.at);
  if (Buffer.from(compact.subarray(0, 4)).toString('ascii') !== 'WGF1')
    throw new Error('ecosystem-manifest-compact-magic');
  return Object.freeze({
    dependenciesTruncated: (flags & 1) !== 0,
    compact: Object.freeze({ bytes: compact, factCount: count, factIds: Object.freeze(factIds) }),
  });
}
