/** Thin decoder for Rust-owned Protobuf syntax extraction (SP2 op 42). */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_WIRE_BYTES = 16 * 1024 * 1024;
const MAX_DECLARATIONS = 100_000;
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface ProtobufDocumentPlan {
  readonly packageName?: string;
  readonly imports: readonly string[];
  readonly schemas: readonly string[];
  readonly services: readonly { readonly name: string; readonly methods: readonly string[] }[];
}

export function parseProtobufDocumentNative(
  native: GraphNativePort,
  source: Uint8Array
): ProtobufDocumentPlan {
  if (source.byteLength > MAX_SOURCE_BYTES) throw new Error('protobuf-source-limit');
  const bytes = executeImportCommand(native, packImportCommand(0, 42, [source]));
  if (
    bytes.byteLength < 20 ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'PBF1'
  )
    throw new Error('protobuf-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 4;
  const byte = (): number => {
    if (offset >= bytes.byteLength) throw new Error('protobuf-truncated');
    return bytes[offset++]!;
  };
  const word = (): number => {
    if (offset + 4 > bytes.byteLength) throw new Error('protobuf-truncated');
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  };
  const string = (): string => {
    const length = word();
    if (length > MAX_SOURCE_BYTES || length > bytes.byteLength - offset)
      throw new Error('protobuf-string-bounds');
    const value = decoder.decode(bytes.subarray(offset, offset + length));
    offset += length;
    return value;
  };
  const hasPackage = byte();
  if (hasPackage > 1 || byte() !== 0 || byte() !== 0 || byte() !== 0)
    throw new Error('protobuf-flags');
  const packageName = hasPackage ? string() : undefined;
  const importsCount = word();
  if (importsCount > MAX_DECLARATIONS || importsCount > (bytes.byteLength - offset) / 4)
    throw new Error('protobuf-import-count');
  const imports = Array.from({ length: importsCount }, string);
  const schemasCount = word();
  if (
    schemasCount > MAX_DECLARATIONS ||
    importsCount + schemasCount > MAX_DECLARATIONS ||
    schemasCount > (bytes.byteLength - offset) / 4
  )
    throw new Error('protobuf-schema-count');
  const schemas = Array.from({ length: schemasCount }, string);
  const servicesCount = word();
  if (
    servicesCount > MAX_DECLARATIONS ||
    importsCount + schemasCount + servicesCount > MAX_DECLARATIONS ||
    servicesCount > (bytes.byteLength - offset) / 8
  )
    throw new Error('protobuf-service-count');
  const services = Array.from({ length: servicesCount }, () => {
    const name = string();
    const count = word();
    if (!name || count > MAX_DECLARATIONS || count > (bytes.byteLength - offset) / 4)
      throw new Error('protobuf-method-count');
    const methods = Array.from({ length: count }, string);
    return Object.freeze({ name, methods: Object.freeze(methods) });
  });
  if (offset !== bytes.byteLength) throw new Error('protobuf-trailing-bytes');
  if (
    imports.some((value) => !value) ||
    schemas.some((value) => !value) ||
    imports.some((value, index) => index > 0 && imports[index - 1]! >= value) ||
    schemas.some((value, index) => index > 0 && schemas[index - 1]! >= value) ||
    services.some(
      (value, index) => !value.name || (index > 0 && services[index - 1]!.name > value.name)
    ) ||
    services.some(({ methods }) =>
      methods.some((value, index) => !value || (index > 0 && methods[index - 1]! >= value))
    )
  )
    throw new Error('protobuf-order-or-empty-value');
  imports.sort();
  schemas.sort();
  services.sort((left, right) => left.name.localeCompare(right.name));
  const orderedServices = services.map((service) => ({
    ...service,
    methods: Object.freeze([...service.methods].sort()),
  }));
  return Object.freeze({
    ...(packageName !== undefined ? { packageName } : {}),
    imports: Object.freeze(imports),
    schemas: Object.freeze(schemas),
    services: Object.freeze(orderedServices),
  });
}

/** Rust owns protobuf semantics, portable identities and compact WGF projection. */
export function projectProtobufDocumentNative(
  native: GraphNativePort,
  source: Uint8Array,
  context: {
    readonly locator: string;
    readonly scope: unknown;
    readonly providerId: string;
    readonly providerVersion: string;
    readonly digest: { readonly algorithm: string; readonly value: string };
    readonly inputIndex: number;
    readonly remaining: number;
  }
) {
  if (source.byteLength > MAX_SOURCE_BYTES) throw new Error('protobuf-source-limit');
  const scope = canonicalizeGraphValue(context.scope);
  const digest = canonicalizeGraphValue(context.digest);
  if (!scope.accepted || !digest.accepted) throw new Error('protobuf-context');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 43, [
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
    bytes.byteLength < 12 ||
    bytes.byteLength > MAX_WIRE_BYTES ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'PBR1'
  )
    throw new Error('protobuf-projection-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const count = view.getUint32(at, true);
  at += 4;
  if (count === 0 || count > context.remaining || count > 500_000)
    throw new Error('protobuf-projection-count');
  const factIds: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let index = 0; index < count; index++) {
    if (at + 4 > bytes.byteLength) throw new Error('protobuf-projection-truncated');
    const length = view.getUint32(at, true);
    at += 4;
    if (!length || length > 4096 || at + length > bytes.byteLength)
      throw new Error('protobuf-projection-id');
    const factId = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    if (
      factId !==
      `fact:protobuf:${String(context.inputIndex).padStart(8, '0')}:${String(index).padStart(8, '0')}:${context.digest.value}`
    )
      throw new Error('protobuf-projection-identity');
    factIds.push(factId);
  }
  if (at + 4 > bytes.byteLength) throw new Error('protobuf-projection-truncated');
  const compactLength = view.getUint32(at, true);
  at += 4;
  if (compactLength < 12 || at + compactLength !== bytes.byteLength)
    throw new Error('protobuf-projection-length');
  const compact = bytes.slice(at);
  if (Buffer.from(compact.subarray(0, 4)).toString('ascii') !== 'WGF1')
    throw new Error('protobuf-projection-compact');
  return Object.freeze({
    factIds: Object.freeze(factIds),
    compact: Object.freeze({ bytes: compact, factCount: count, factIds: Object.freeze(factIds) }),
  });
}
