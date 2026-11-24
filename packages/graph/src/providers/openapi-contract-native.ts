/** Thin SP2 adapter for Rust-owned OpenAPI/Swagger/AsyncAPI parse and projection. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_WIRE_BYTES = 24 * 1024 * 1024;
const MAX_FACTS = 250_000;
const decoder = new TextDecoder('utf-8', { fatal: true });

function reader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.byteLength) throw new Error('openapi-wire-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const string = (limit = MAX_SOURCE_BYTES) => {
    const size = word();
    if (size > limit || at + size > bytes.byteLength) throw new Error('openapi-wire-string');
    const value = decoder.decode(bytes.subarray(at, at + size));
    at += size;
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

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseOpenApiContractNative(
  native: GraphNativePort,
  locator: string,
  source: Uint8Array
) {
  if (source.byteLength > MAX_SOURCE_BYTES) throw new Error('openapi-source-limit');
  const bytes = executeImportCommand(native, packImportCommand(0, 32, [locator, source]));
  if (
    bytes.byteLength < 8 ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'OAP1'
  )
    throw new Error('openapi-parse-wire');
  const input = reader(bytes);
  const jsonBytes = input.word();
  if (jsonBytes !== bytes.byteLength - input.at) throw new Error('openapi-plan-length');
  const envelope = object(JSON.parse(decoder.decode(bytes.subarray(input.at))) as unknown);
  const localeKeys = envelope?.localeKeys;
  const operations = envelope?.operations;
  if (
    !Array.isArray(envelope?.documents) ||
    envelope.documents.length > 256 ||
    !Array.isArray(localeKeys) ||
    localeKeys.length > 100_000 ||
    !localeKeys.every((key) => typeof key === 'string') ||
    !Array.isArray(operations) ||
    operations.length > 250_000
  )
    throw new Error('openapi-plan-envelope');
  const operationSummaries = operations.map((value) => {
    const row = object(value);
    if (
      !row ||
      typeof row.operationId !== 'string' ||
      !row.operationId ||
      typeof row.title !== 'string' ||
      !row.title ||
      typeof row.method !== 'string' ||
      typeof row.route !== 'string' ||
      !row.route
    )
      throw new Error('openapi-plan-operation');
    return Object.freeze({
      operationId: row.operationId,
      title: row.title,
      method: row.method,
      route: row.route,
    });
  });
  operationSummaries.sort((left, right) => left.operationId.localeCompare(right.operationId));
  // ICU ordering is host contract; all semantic key extraction is Rust-owned.
  const localeOrder = [...new Set(localeKeys as string[])].sort((left, right) =>
    left.localeCompare(right)
  );
  return Object.freeze({
    plan: bytes.slice(),
    localeOrder: Object.freeze(localeOrder),
    operations: Object.freeze(operationSummaries),
  });
}

export function projectOpenApiContractNative(
  native: GraphNativePort,
  plan: Uint8Array,
  localeOrder: readonly string[],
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
  const digest = canonicalizeGraphValue(context.digest);
  if (!scope.accepted || !digest.accepted) throw new Error('openapi-native-context');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 33, [
      plan,
      context.locator,
      scope.value,
      context.providerId,
      context.providerVersion,
      context.digest.algorithm,
      context.digest.value,
      digest.value,
      context.inputIndex,
      context.remaining,
      localeOrder.length,
      ...localeOrder,
    ])
  );
  if (
    bytes.byteLength < 12 ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'OAR1'
  )
    throw new Error('openapi-project-wire');
  const input = reader(bytes);
  const flags = input.word();
  const count = input.word();
  if (
    flags > 1 ||
    count > context.remaining ||
    count > MAX_FACTS ||
    count > (bytes.byteLength - input.at) / 4
  )
    throw new Error('openapi-project-count');
  const factIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const id = input.string(4096);
    if (!id || seen.has(id)) throw new Error('openapi-project-id');
    seen.add(id);
    factIds.push(id);
  }
  const compactLength = input.word();
  if ((count === 0) !== (compactLength === 0) || input.at + compactLength !== bytes.byteLength)
    throw new Error('openapi-compact-length');
  let compact: { bytes: Uint8Array; factCount: number; factIds: readonly string[] } | undefined;
  if (compactLength) {
    const body = bytes.slice(input.at);
    if (Buffer.from(body.subarray(0, 4)).toString('ascii') !== 'WGF1')
      throw new Error('openapi-compact-magic');
    compact = Object.freeze({ bytes: body, factCount: count, factIds: Object.freeze(factIds) });
  }
  return Object.freeze({ unsupported: flags === 1, ...(compact ? { compact } : {}) });
}
