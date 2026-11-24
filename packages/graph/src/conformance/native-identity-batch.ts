import type { GraphEntityIdentityInput } from '../contracts/index.js';

const LIMIT = 24 * 1024 * 1024;
export const NATIVE_IDENTITY_CHUNK = 512;

export function packNativeIdentityBatch(inputs: readonly GraphEntityIdentityInput[]): Uint8Array {
  if (!inputs.length || inputs.length > 8192) throw new Error('native-identity-count');
  let size = 16;
  const encoder = new TextEncoder();
  const rows = inputs.map((input) => {
    if (!['sensitive', 'insensitive'].includes(input.caseSensitivity))
      throw new Error('native-identity-case');
    const values = [input.namespace, input.kind, input.relativeLocator].map((value) => {
      if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value))
        throw new Error('native-identity-utf16');
      if (value.length > 65536 || size + 4 + value.length > LIMIT)
        throw new Error('native-identity-string-limit');
      const encoded = encoder.encode(value);
      const length = encoded.length;
      if (length > 65536) throw new Error('native-identity-string-limit');
      size += 4 + length;
      return { encoded, length };
    });
    size += 4;
    if (size > LIMIT) throw new Error('native-identity-input-limit');
    return { insensitive: input.caseSensitivity === 'insensitive', values };
  });
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  bytes.set([66, 73, 68, 49]);
  view.setUint32(4, 1, true);
  view.setUint32(8, inputs.length, true);
  let at = 16;
  for (const row of rows) {
    view.setUint32(at, row.insensitive ? 1 : 0, true);
    at += 4;
    for (const { encoded, length } of row.values) {
      view.setUint32(at, length, true);
      at += 4;
      bytes.set(encoded, at);
      at += length;
    }
  }
  return bytes;
}

export type NativeIdentityRow =
  | {
      readonly status: 'accepted';
      readonly normalizedLocator: string;
      readonly id: string;
      readonly kind: string;
    }
  | { readonly status: 'rejected' | 'unsupported' };

export function decodeNativeIdentityBatch(
  bytes: Uint8Array,
  count: number
): readonly NativeIdentityRow[] {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length < 16 ||
    bytes.length > LIMIT ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 8192
  )
    throw new Error('native-identity-response');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(0, true) !== 0x31524942 ||
    view.getUint32(4, true) !== 1 ||
    view.getUint32(8, true) !== count ||
    view.getUint32(12, true) !== 0
  )
    throw new Error('native-identity-header');
  let at = 16;
  const word = () => {
    if (at + 4 > bytes.length) throw new Error('native-identity-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const text = () => {
    const size = word();
    if (size > 65536 || at + size > bytes.length) throw new Error('native-identity-string');
    const value = decoder.decode(bytes.subarray(at, at + size));
    at += size;
    return value;
  };
  const out: NativeIdentityRow[] = [];
  for (let i = 0; i < count; i++) {
    const status = word();
    const locator = text();
    const id = text();
    if (status === 0) {
      const match =
        /^entity:([a-z0-9][a-z0-9._-]{0,127}):([a-z0-9][a-z0-9._-]{0,127}):sha256:[a-f0-9]{64}$/u.exec(
          id
        );
      if (!match || !locator.length || locator.length > 4096 || locator.includes('\0'))
        throw new Error('native-identity-value');
      out.push({ status: 'accepted', normalizedLocator: locator, id, kind: match[2]! });
    } else {
      if ((status !== 1 && status !== 2) || locator !== '' || id !== '')
        throw new Error('native-identity-status');
      out.push({ status: status === 1 ? 'rejected' : 'unsupported' });
    }
  }
  if (at !== bytes.length) throw new Error('native-identity-trailing');
  return out;
}
