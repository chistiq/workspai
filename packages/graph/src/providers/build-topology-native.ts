/** Control transport only. Rust parses/classifies, binds identities and projects WGF. */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  packImportCommand,
  executeImportCommand,
  decodeEcmascriptImportsCompactResponse,
} from './ecmascript-imports-compact-native.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
const MAX_BYTES = 24 * 1024 * 1024;
export function selectBuildInputsNative(native: GraphNativePort, locators: readonly string[]) {
  if (locators.length > 100_000) throw new Error('build-input-budget');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 18, [locators.length, ...locators])
  );
  if (bytes.length < 8 || Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'BSI1')
    throw new Error('build-inventory-wire');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = v.getUint32(4, true);
  if (count > locators.length || bytes.length !== 8 + 8 * count)
    throw new Error('build-inventory-count');
  const selected: { index: number; kind: number }[] = [];
  let prev = -1;
  for (let n = 0; n < count; n++) {
    const index = v.getUint32(8 + n * 8, true),
      kind = v.getUint32(12 + n * 8, true);
    if (index <= prev || index >= locators.length || (kind !== 1 && kind !== 2))
      throw new Error('build-inventory-index');
    selected.push({ index, kind });
    prev = index;
  }
  return selected;
}
export function decodeBuildDocument(bytes: Uint8Array) {
  if (
    bytes.length < 16 ||
    bytes.length > MAX_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'BTD1'
  )
    throw new Error('build-document-wire');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.length) throw new Error('build-document-truncated');
    const n = v.getUint32(at, true);
    at += 4;
    return n;
  };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const string = () => {
    const n = word();
    if (at + n > bytes.length) throw new Error('build-document-truncated');
    const s = decoder.decode(bytes.subarray(at, at + n));
    at += n;
    return s;
  };
  const kind = word(),
    dynamic = word(),
    count = word();
  if (
    (kind !== 1 && kind !== 2) ||
    dynamic > 1 ||
    count > 100_000 ||
    count > (bytes.length - at) / 8
  )
    throw new Error('build-document-count');
  const names: string[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    names.push(string());
    const n = word();
    total += n;
    if (total > 500_000 || n > (bytes.length - at) / 4) throw new Error('build-document-count');
    for (let j = 0; j < n; j++) string();
  }
  if (at !== bytes.length) throw new Error('build-document-trailing');
  return { kind, dynamic: dynamic === 1, names };
}
export function projectBuildTopologyNative(
  native: GraphNativePort,
  source: string,
  c: {
    input: GraphProviderInput;
    inputIndex: number;
    scope: unknown;
    providerId: string;
    providerVersion: string;
    remaining: number;
  }
) {
  if (Buffer.byteLength(source, 'utf8') > 4 * 1024 * 1024) throw new Error('build-source-budget');
  const scanned = native.sourcePipelineCommand?.(
    packImportCommand(0, 17, [c.input.locator, source])
  );
  if (scanned?.status !== 'complete' || !scanned.bytes) {
    if (scanned?.rejectionCode === 'GRAPH_NATIVE_BUILD_UNBALANCED')
      throw new Error('Build declaration parentheses are not balanced.');
    throw new Error(scanned?.rejectionCode ?? 'build-native-failed');
  }
  const document = decodeBuildDocument(scanned.bytes);
  // Locale collation is the existing host ICU contract. Only an ordering permutation
  // crosses back; no source parse, dependency resolution or fact construction here.
  const order = document.names.map((_, i) => i);
  if (document.kind === 2)
    order.sort((a, b) => document.names[a]!.localeCompare(document.names[b]!));
  const scope = canonicalizeGraphValue(c.scope),
    digest = canonicalizeGraphValue(c.input.digest);
  if (!scope.accepted || !digest.accepted) throw new Error('build-native-context');
  const result = decodeEcmascriptImportsCompactResponse(
    executeImportCommand(
      native,
      packImportCommand(0, 16, [
        scanned.bytes,
        order.length,
        ...order,
        c.input.locator,
        scope.value,
        c.providerId,
        c.providerVersion,
        c.input.digest.algorithm,
        c.input.digest.value,
        digest.value,
        c.inputIndex,
        c.remaining,
      ])
    )
  );
  if (
    result.factCount > c.remaining ||
    result.identityFailed ||
    result.unresolved ||
    result.unsupported !== Number(document.dynamic)
  )
    throw new Error('build-native-response');
  noteNativeSourceEdges('projected', c.providerId, result.factCount);
  return { ...result, dynamic: document.dynamic };
}
