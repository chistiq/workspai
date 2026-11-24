/** Rust-owned VS Code extension JSON classification, identity and WGF projection. */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_BYTES = 2 * 1024 * 1024;
export function projectVscodeManifestNative(
  native: GraphNativePort,
  source: Uint8Array,
  context: {
    locator: string;
    scope: unknown;
    providerId: string;
    providerVersion: string;
    digest: { algorithm: string; value: string };
    inputDigest: unknown;
    inputIndex: number;
    remaining: number;
  }
) {
  if (source.byteLength > MAX_BYTES) throw new Error('vscode-manifest-input-limit');
  const scope = canonicalizeGraphValue(context.scope);
  const digest = canonicalizeGraphValue(context.inputDigest);
  if (!scope.accepted || !digest.accepted) throw new Error('vscode-manifest-context');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 27, [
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
    bytes.byteLength > 24 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'VSR1'
  )
    throw new Error('vscode-manifest-response');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('vscode-manifest-truncated');
    const n = view.getUint32(at, true);
    at += 4;
    return n;
  };
  const flags = word(),
    count = word();
  if ((flags & ~1) !== 0 || count > context.remaining || count > 50_001)
    throw new Error('vscode-manifest-count');
  const decoder = new TextDecoder('utf-8', { fatal: true }),
    factIds: string[] = [],
    seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const n = word();
    if (!n || n > MAX_BYTES || at + n > bytes.byteLength) throw new Error('vscode-manifest-id');
    const id = decoder.decode(bytes.subarray(at, at + n));
    at += n;
    if (seen.has(id)) throw new Error('vscode-manifest-duplicate-id');
    seen.add(id);
    factIds.push(id);
  }
  const length = word();
  if (at + length !== bytes.byteLength || (count === 0) !== (length === 0))
    throw new Error('vscode-manifest-compact-length');
  const compact = length ? bytes.slice(at) : undefined;
  if (compact && Buffer.from(compact.subarray(0, 4)).toString('ascii') !== 'WGF1')
    throw new Error('vscode-manifest-compact-magic');
  return Object.freeze({
    truncated: (flags & 1) !== 0,
    factCount: count,
    factIds: Object.freeze(factIds),
    ...(compact ? { compact: Object.freeze({ bytes: compact, factCount: count, factIds }) } : {}),
  });
}
