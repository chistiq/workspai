/** Inventory transport; Rust selects representatives and owns identities/WGF. */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
export function projectSourceLanguageNative(
  native: GraphNativePort,
  c: {
    scope: unknown;
    providerId: string;
    providerVersion: string;
    inputs: readonly GraphProviderInput[];
  }
) {
  if (c.inputs.length > 100_000) throw new Error('source-language-input-budget');
  const scope = canonicalizeGraphValue(c.scope);
  if (!scope.accepted) throw new Error('source-language-scope');
  const parts: (string | number)[] = [
    scope.value,
    c.providerId,
    c.providerVersion,
    c.inputs.length,
  ];
  for (const input of c.inputs) {
    const digest = canonicalizeGraphValue(input.digest);
    if (!digest.accepted) throw new Error('source-language-digest');
    parts.push(input.locator, input.digest.algorithm, input.digest.value, digest.value);
  }
  const result = decodeSourceLanguageResponse(
    executeImportCommand(native, packImportCommand(0, 12, parts)),
    c.inputs.length
  );
  noteNativeSourceEdges('projected', c.providerId, result.chunks.length);
  return result;
}
export function decodeSourceLanguageResponse(bytes: Uint8Array, inputCount: number) {
  if (
    !Number.isSafeInteger(inputCount) ||
    inputCount < 0 ||
    inputCount > 100_000 ||
    bytes.byteLength < 12 ||
    bytes.byteLength > 24 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'SLP2'
  )
    throw new Error('source-language-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('source-language-truncated');
    const n = view.getUint32(at, true);
    at += 4;
    return n;
  };
  const count = word(),
    factCount = word();
  if (
    count > inputCount ||
    count > (bytes.byteLength - at) / 4 ||
    factCount > 32 ||
    factCount > count ||
    (count > 0 && factCount === 0)
  )
    throw new Error('source-language-count');
  const indices: number[] = [],
    selected = new Set<number>();
  let previous = -1;
  for (let i = 0; i < count; i++) {
    const index = word();
    if (index <= previous || index >= inputCount) throw new Error('source-language-index');
    indices.push(index);
    selected.add(index);
    previous = index;
  }
  const chunks: {
    ownerIndex: number;
    compact: { bytes: Uint8Array; factCount: number; factIds: readonly string[] };
  }[] = [];
  const seen = new Set<string>(),
    owners = new Set<number>(),
    decoder = new TextDecoder('utf-8', { fatal: true });
  for (let i = 0; i < factCount; i++) {
    const ownerIndex = word();
    if (!selected.has(ownerIndex) || owners.has(ownerIndex))
      throw new Error('source-language-owner');
    owners.add(ownerIndex);
    const length = word();
    if (!length || at + length > bytes.byteLength) throw new Error('source-language-truncated');
    const id = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    if (seen.has(id)) throw new Error('source-language-duplicate');
    seen.add(id);
    const size = word();
    if (size < 12 || at + size > bytes.byteLength) throw new Error('source-language-truncated');
    chunks.push({
      ownerIndex,
      compact: { bytes: bytes.slice(at, at + size), factCount: 1, factIds: Object.freeze([id]) },
    });
    at += size;
  }
  if (at !== bytes.byteLength) throw new Error('source-language-trailing');
  return { indices, chunks };
}

/** Same Rust classifier for detection and projection. */
export function detectSourceLanguageNative(
  native: GraphNativePort,
  locators: readonly string[]
): boolean {
  if (locators.length > 100_000) throw new Error('source-language-input-budget');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 13, [locators.length, ...locators])
  );
  if (
    bytes.length !== 5 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'SLD1' ||
    bytes[4]! > 1
  )
    throw new Error('source-language-detection-wire');
  return bytes[4] === 1;
}
