/** ESM control transport. Rust owns module binding, identity and WGF projection. */
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  executeImportCommand,
  packImportCommand,
  SOURCE_PIPELINE_MAX_BYTES as MAX_BYTES,
} from '../ports/source-pipeline-wire.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
const MAX_FACTS = 500_000;
export {
  executeImportCommand,
  packImportCommand,
  SOURCE_PIPELINE_MAX_BYTES,
} from '../ports/source-pipeline-wire.js';
export function openEcmascriptImportSession(
  native: GraphNativePort,
  inventory: readonly string[]
): number {
  if (
    !native.openSourcePipelineSession ||
    !native.releaseSourcePipelineSession ||
    !native.sourcePipelineCommand
  )
    throw new Error('esm-native-unavailable');
  if (inventory.length > 100_000) throw new Error('esm-native-inventory-budget');
  const handle = native.openSourcePipelineSession();
  try {
    executeImportCommand(native, packImportCommand(handle, 6, [inventory.length, ...inventory]));
    return handle;
  } catch (error) {
    native.releaseSourcePipelineSession(handle);
    throw error;
  }
}
export function projectEcmascriptImportsCompactNative(
  native: GraphNativePort,
  handle: number,
  c: {
    input: GraphProviderInput;
    inputIndex: number;
    scope: unknown;
    providerId: string;
    providerVersion: string;
    remaining: number;
    specifiers: readonly string[];
  },
  declaredLanguage?: string
) {
  if (c.remaining > MAX_FACTS || c.specifiers.length > MAX_FACTS)
    throw new Error('esm-native-fact-budget');
  const scope = canonicalizeGraphValue(c.scope),
    digest = canonicalizeGraphValue(c.input.digest);
  if (!scope.accepted || !digest.accepted) throw new Error('esm-native-context');
  const result = decodeEcmascriptImportsCompactResponse(
    executeImportCommand(
      native,
      packImportCommand(handle, declaredLanguage ? 10 : 7, [
        ...(declaredLanguage ? [declaredLanguage] : []),
        c.input.locator,
        scope.value,
        c.providerId,
        c.providerVersion,
        c.input.digest.algorithm,
        c.input.digest.value,
        digest.value,
        c.inputIndex,
        c.remaining,
        c.specifiers.length,
        ...c.specifiers,
      ])
    )
  );
  if (result.factCount > c.remaining) throw new Error('esm-native-fact-budget');
  noteNativeSourceEdges('projected', c.providerId, result.factCount);
  return result;
}
export function decodeEcmascriptImportsCompactResponse(bytes: Uint8Array) {
  if (
    bytes.byteLength < 24 ||
    bytes.byteLength > MAX_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'EIP1'
  )
    throw new Error('esm-native-response');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('esm-native-truncated');
    const n = view.getUint32(at, true);
    at += 4;
    return n;
  };
  const unresolved = word(),
    unsupported = word(),
    flags = word(),
    factCount = word(),
    chunkCount = word();
  if (
    unresolved > MAX_FACTS ||
    unsupported > MAX_FACTS ||
    flags > 3 ||
    factCount > MAX_FACTS ||
    chunkCount !== Math.ceil(factCount / 128)
  )
    throw new Error('esm-native-count');
  const chunks: { bytes: Uint8Array; factCount: number; factIds: readonly string[] }[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const seen = new Set<string>();
  let total = 0;
  for (let i = 0; i < chunkCount; i++) {
    const count = word();
    if (count !== Math.min(128, factCount - total) || count > (bytes.byteLength - at) / 4)
      throw new Error('esm-native-count');
    const ids: string[] = [];
    for (let j = 0; j < count; j++) {
      const length = word();
      if (length === 0 || at + length > bytes.byteLength) throw new Error('esm-native-truncated');
      const id = decoder.decode(bytes.subarray(at, at + length));
      at += length;
      if (seen.has(id)) throw new Error('esm-native-duplicate');
      seen.add(id);
      ids.push(id);
    }
    const size = word();
    if (size < 12 || at + size > bytes.byteLength) throw new Error('esm-native-truncated');
    chunks.push({
      bytes: bytes.slice(at, at + size),
      factCount: count,
      factIds: Object.freeze(ids),
    });
    at += size;
    total += count;
  }
  if (at !== bytes.byteLength || total !== factCount) throw new Error('esm-native-trailing');
  return {
    unresolved,
    unsupported,
    truncated: (flags & 1) !== 0,
    identityFailed: (flags & 2) !== 0,
    factCount,
    chunks,
  };
}

export function scanEcmascriptImportsNative(
  native: GraphNativePort,
  handle: number,
  source: string
) {
  if (Buffer.byteLength(source, 'utf8') > 4 * 1024 * 1024)
    throw new Error('esm-native-source-budget');
  return decodeEcmascriptImportsScanResponse(
    executeImportCommand(native, packImportCommand(handle, 8, [source]))
  );
}
export function decodeEcmascriptImportsScanResponse(bytes: Uint8Array) {
  if (
    bytes.byteLength < 12 ||
    bytes.byteLength > MAX_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'EIS1'
  )
    throw new Error('esm-native-scan-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const computed = view.getUint32(4, true),
    count = view.getUint32(8, true);
  if (computed > 1 || count > MAX_FACTS || count > (bytes.byteLength - 12) / 4)
    throw new Error('esm-native-scan-count');
  const specifiers: string[] = [];
  const seen = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let at = 12;
  for (let i = 0; i < count; i++) {
    if (at + 4 > bytes.byteLength) throw new Error('esm-native-scan-truncated');
    const size = view.getUint32(at, true);
    at += 4;
    if (size === 0 || at + size > bytes.byteLength) throw new Error('esm-native-scan-truncated');
    const value = decoder.decode(bytes.subarray(at, at + size));
    at += size;
    if (seen.has(value)) throw new Error('esm-native-scan-duplicate');
    seen.add(value);
    specifiers.push(value);
  }
  if (at !== bytes.byteLength) throw new Error('esm-native-scan-trailing');
  return { specifiers, computed: computed === 1 };
}
