/** Bounded Rust YAML/JSON decoder used by topology providers. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_WIRE_BYTES = 24 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

export function parseStructuredDocumentsNative(
  native: GraphNativePort,
  locator: string,
  source: Uint8Array
): readonly unknown[] {
  if (source.byteLength > MAX_SOURCE_BYTES) throw new Error('structured-document-source-limit');
  const bytes = executeImportCommand(native, packImportCommand(0, 34, [locator, source]));
  if (
    bytes.byteLength < 8 ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'SDJ1'
  )
    throw new Error('structured-document-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(4, true);
  if (length !== bytes.byteLength - 8) throw new Error('structured-document-length');
  const documents: unknown = JSON.parse(decoder.decode(bytes.subarray(8)));
  if (!Array.isArray(documents) || documents.length > 256)
    throw new Error('structured-document-envelope');
  return Object.freeze(documents);
}

interface ProjectionContext {
  locator: string;
  scope: unknown;
  providerId: string;
  providerVersion: string;
  digest: { algorithm: string; value: string };
  inputDigest: unknown;
  inputIndex: number;
  remaining: number;
}
function projectDeliveryNative(
  native: GraphNativePort,
  source: Uint8Array,
  context: ProjectionContext,
  op: 35 | 36 | 37,
  magic: string
) {
  if (source.byteLength > MAX_SOURCE_BYTES) throw new Error('delivery-source-limit');
  if (!Number.isSafeInteger(context.remaining) || context.remaining < 0)
    throw new Error('delivery-context-limit');
  const scope = canonicalizeGraphValue(context.scope);
  const inputDigest = canonicalizeGraphValue(context.inputDigest);
  if (!scope.accepted || !inputDigest.accepted) throw new Error('delivery-native-context');
  let prefix: (string | number | Uint8Array)[] = [context.locator, source];
  if (op === 36) {
    const plan = executeImportCommand(native, packImportCommand(0, 38, [context.locator, source]));
    if (
      plan.byteLength < 8 ||
      plan.byteLength > MAX_WIRE_BYTES ||
      Buffer.from(plan.subarray(0, 4)).toString('ascii') !== 'CTD1'
    )
      throw new Error('ci-plan-wire');
    const view = new DataView(plan.buffer, plan.byteOffset, plan.byteLength);
    const count = view.getUint32(4, true);
    if (!count || count >= 100_000 || count > (plan.byteLength - 8) / 4)
      throw new Error('ci-plan-count');
    let at = 8;
    const names: string[] = [];
    for (let i = 0; i < count; i++) {
      if (at + 4 > plan.byteLength) throw new Error('ci-plan-truncated');
      const length = view.getUint32(at, true);
      at += 4;
      if (!length || at + length > plan.byteLength) throw new Error('ci-plan-name');
      names.push(decoder.decode(plan.subarray(at, at + length)));
      at += length;
    }
    if (at !== plan.byteLength) throw new Error('ci-plan-trailing');
    // Preserve the public host ICU locale contract. Only the ordering permutation
    // returns to Rust; parsing, deduplication, identity and fact construction stay there.
    const order = names.map((_, index) => index).sort((a, b) => names[a]!.localeCompare(names[b]!));
    prefix = [plan, order.length, ...order, context.locator];
  }
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, op, [
      ...prefix,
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
  const hasFlags = op === 35;
  if (
    bytes.byteLength < (hasFlags ? 16 : 12) ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== magic
  )
    throw new Error('delivery-project-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('delivery-project-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const flags = hasFlags ? word() : 0;
  const count = word();
  if (
    flags > 1 ||
    (flags === 1 && count !== 0) ||
    count > context.remaining ||
    count > (op === 36 ? 100_000 : 250_000) ||
    count > (bytes.byteLength - at) / 4 ||
    (op === 36 && !count)
  )
    throw new Error('delivery-project-count');
  const factIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const length = word();
    if (!length || length > 4096 || at + length > bytes.byteLength)
      throw new Error('delivery-project-id');
    const id = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    if (seen.has(id)) throw new Error('delivery-project-duplicate-id');
    seen.add(id);
    factIds.push(id);
  }
  const length = word();
  if ((count === 0) !== (length === 0) || at + length !== bytes.byteLength)
    throw new Error('delivery-project-compact-length');
  const compactBytes = bytes.slice(at);
  if (length && Buffer.from(compactBytes.subarray(0, 4)).toString('ascii') !== 'WGF1')
    throw new Error('delivery-project-compact-magic');
  return Object.freeze({
    unsupported: flags === 1,
    compact: length
      ? Object.freeze({ bytes: compactBytes, factCount: count, factIds: Object.freeze(factIds) })
      : undefined,
  });
}
export function projectKubernetesTopologyNative(
  native: GraphNativePort,
  source: Uint8Array,
  context: ProjectionContext
) {
  return projectDeliveryNative(native, source, context, 35, 'KTR1');
}
export function projectCiWorkflowNative(
  native: GraphNativePort,
  source: Uint8Array,
  context: ProjectionContext
) {
  const result = projectDeliveryNative(native, source, context, 36, 'CTR1');
  if (!result.compact) throw new Error('ci-project-empty');
  return { ...result, compact: result.compact };
}
export function projectInfrastructureNative(
  native: GraphNativePort,
  source: Uint8Array,
  context: ProjectionContext
) {
  return projectDeliveryNative(native, source, context, 37, 'IAC1');
}
