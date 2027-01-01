/** Host control transport for Rust-owned Git HEAD and workspace evidence. */
import type { GraphFactBatch, GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

export interface HostIdentityNativeOptions {
  readonly native?: GraphNativePort;
  readonly loadNative?: () => Promise<GraphNativePort | undefined>;
}

export function hostIdentityNativeLoader(options: HostIdentityNativeOptions) {
  return options.native
    ? async () => options.native
    : (options.loadNative ??
        (async () => {
          const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
          return loadNodeBundledGraphNativePort();
        }));
}

export function projectHostIdentityNative(
  native: GraphNativePort,
  mode: 0 | 1,
  source: Uint8Array,
  input: GraphProviderInput,
  scope: unknown,
  provider: { readonly id: string; readonly version: string }
): GraphFactBatch['nativeCompactBatch'] {
  if (source.byteLength > 4096) throw new Error('host-identity-source-limit');
  const scopeJson = canonicalizeGraphValue(scope);
  const digestJson = canonicalizeGraphValue(input.digest);
  if (!scopeJson.accepted || !digestJson.accepted) throw new Error('host-identity-context');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 47, [
      mode,
      source,
      input.locator,
      scopeJson.value,
      provider.id,
      provider.version,
      input.digest.algorithm,
      input.digest.value,
      digestJson.value,
    ])
  );
  if (
    bytes.byteLength < 8 ||
    bytes.byteLength > 64 * 1024 ||
    bytes[0] !== 72 ||
    bytes[1] !== 73 ||
    bytes[2] !== 82 ||
    bytes[3] !== 49
  )
    throw new Error('host-identity-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const status = view.getUint32(4, true);
  if (status === 0 && bytes.byteLength === 8) return undefined;
  if (status !== 1 || bytes.byteLength < 16) throw new Error('host-identity-status');
  const length = view.getUint32(8, true);
  if (!length || length > 4096 || length > bytes.byteLength - 16)
    throw new Error('host-identity-id');
  const factId = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(12, 12 + length));
  const expected = `fact:${mode === 0 ? 'git-head' : 'scope-containment'}:${input.digest.value}`;
  if (factId !== expected) throw new Error('host-identity-id');
  const wireLength = view.getUint32(12 + length, true);
  const at = 16 + length;
  if (wireLength < 12 || wireLength !== bytes.byteLength - at)
    throw new Error('host-identity-length');
  const wire = bytes.slice(at);
  if (wire[0] !== 87 || wire[1] !== 71 || wire[2] !== 70 || wire[3] !== 49)
    throw new Error('host-identity-compact');
  return Object.freeze({ bytes: wire, factCount: 1, factIds: Object.freeze([factId]) });
}
