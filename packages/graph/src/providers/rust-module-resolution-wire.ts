import type { GraphStructuralLanguage } from '../contracts/index.js';

const LANGUAGE_UNSPECIFIED = 255;
const NATIVE_DECLARATION_LANGUAGES: readonly GraphStructuralLanguage[] = Object.freeze([
  'node',
  'python',
  'go',
  'java',
  'dotnet',
  'rust',
  'c-cpp',
  'objective-c-matlab',
  'php',
  'ruby',
  'swift',
  'elixir',
  'kotlin',
]);

function languageCode(language: GraphStructuralLanguage | null): number | undefined {
  if (language === null) return LANGUAGE_UNSPECIFIED;
  const index = NATIVE_DECLARATION_LANGUAGES.indexOf(language);
  return index >= 0 ? index : undefined;
}

export const RUST_MODULE_RESOLVE_BATCH_REQUEST_MAGIC = 'MRBR';
export const RUST_MODULE_RESOLVE_BATCH_RESPONSE_MAGIC = 'MRBB';
export const RUST_MODULE_RESOLVE_BATCH_CONTRACT_VERSION = 1;
export const MAX_MODULE_RESOLVE_STRING_BYTES = 4096;

export type ModuleResolveBatchQuery = Readonly<{
  readonly language: GraphStructuralLanguage | null;
  readonly fromLocator: string;
  readonly specifier: string;
}>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function writeMagic(target: Uint8Array, offset: number, magic: string): void {
  target[offset] = magic.charCodeAt(0)!;
  target[offset + 1] = magic.charCodeAt(1)!;
  target[offset + 2] = magic.charCodeAt(2)!;
  target[offset + 3] = magic.charCodeAt(3)!;
}

function writeU32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function encodedStringBytes(value: string): number {
  return 4 + textEncoder.encode(value).byteLength;
}

export function encodeModuleResolveBatchRequest(input: {
  readonly available: readonly string[];
  readonly queries: readonly ModuleResolveBatchQuery[];
}): Uint8Array {
  let total = 16;
  const availableEncoded = input.available.map((locator) => {
    const bytes = textEncoder.encode(locator);
    if (bytes.byteLength > MAX_MODULE_RESOLVE_STRING_BYTES) {
      throw new Error('module resolve available locator exceeds bound');
    }
    total += 4 + bytes.byteLength;
    return bytes;
  });
  const queryEncoded = input.queries.map((query) => {
    const language = languageCode(query.language);
    if (language === undefined) throw new Error('unsupported module resolve language');
    const from = textEncoder.encode(query.fromLocator);
    const specifier = textEncoder.encode(query.specifier);
    if (
      from.byteLength > MAX_MODULE_RESOLVE_STRING_BYTES ||
      specifier.byteLength > MAX_MODULE_RESOLVE_STRING_BYTES
    ) {
      throw new Error('module resolve query string exceeds bound');
    }
    total += 4 + 4 + from.byteLength + 4 + specifier.byteLength;
    return { language, from, specifier };
  });
  const out = new Uint8Array(total);
  writeMagic(out, 0, RUST_MODULE_RESOLVE_BATCH_REQUEST_MAGIC);
  writeU32(out, 4, RUST_MODULE_RESOLVE_BATCH_CONTRACT_VERSION);
  writeU32(out, 8, input.available.length);
  writeU32(out, 12, input.queries.length);
  let cursor = 16;
  for (const bytes of availableEncoded) {
    writeU32(out, cursor, bytes.byteLength);
    cursor += 4;
    out.set(bytes, cursor);
    cursor += bytes.byteLength;
  }
  for (const query of queryEncoded) {
    writeU32(out, cursor, query.language);
    cursor += 4;
    writeU32(out, cursor, query.from.byteLength);
    cursor += 4;
    out.set(query.from, cursor);
    cursor += query.from.byteLength;
    writeU32(out, cursor, query.specifier.byteLength);
    cursor += 4;
    out.set(query.specifier, cursor);
    cursor += query.specifier.byteLength;
  }
  return out;
}

export function decodeModuleResolveBatchResponse(
  bytes: Uint8Array,
  expectedQueryCount: number
): readonly (string | null)[] {
  if (bytes.byteLength < 16) throw new Error('module resolve response too small');
  if (
    bytes[0] !== RUST_MODULE_RESOLVE_BATCH_RESPONSE_MAGIC.charCodeAt(0) ||
    bytes[1] !== RUST_MODULE_RESOLVE_BATCH_RESPONSE_MAGIC.charCodeAt(1) ||
    bytes[2] !== RUST_MODULE_RESOLVE_BATCH_RESPONSE_MAGIC.charCodeAt(2) ||
    bytes[3] !== RUST_MODULE_RESOLVE_BATCH_RESPONSE_MAGIC.charCodeAt(3)
  ) {
    throw new Error('module resolve response magic invalid');
  }
  if (readU32(bytes, 4) !== RUST_MODULE_RESOLVE_BATCH_CONTRACT_VERSION) {
    throw new Error('module resolve response version invalid');
  }
  const count = readU32(bytes, 8);
  if (count !== expectedQueryCount) {
    throw new Error('module resolve response count mismatch');
  }
  const resolved: (string | null)[] = [];
  let cursor = 16;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 5 > bytes.byteLength) throw new Error('module resolve response truncated');
    const hit = bytes[cursor]!;
    cursor += 1;
    const length = readU32(bytes, cursor);
    cursor += 4;
    if (hit === 0) {
      if (length !== 0) throw new Error('module resolve miss must have empty locator');
      resolved.push(null);
      continue;
    }
    if (hit !== 1) throw new Error('module resolve hit flag invalid');
    if (length > MAX_MODULE_RESOLVE_STRING_BYTES) {
      throw new Error('module resolve locator exceeds bound');
    }
    if (cursor + length > bytes.byteLength) throw new Error('module resolve response truncated');
    resolved.push(textDecoder.decode(bytes.subarray(cursor, cursor + length)));
    cursor += length;
  }
  if (cursor !== bytes.byteLength) throw new Error('module resolve response trailing bytes');
  return Object.freeze(resolved);
}

export function moduleResolveQueryKey(
  fromLocator: string,
  specifier: string,
  language: GraphStructuralLanguage | null
): string {
  return `${language ?? 'null'}\u0000${fromLocator}\u0000${specifier}`;
}

/** Encode size helper retained for tests / capacity planning. */
export function estimateModuleResolveRequestBytes(input: {
  readonly available: readonly string[];
  readonly queries: readonly ModuleResolveBatchQuery[];
}): number {
  let total = 16;
  for (const locator of input.available) total += encodedStringBytes(locator);
  for (const query of input.queries) {
    total += 4 + encodedStringBytes(query.fromLocator) + encodedStringBytes(query.specifier);
  }
  return total;
}
