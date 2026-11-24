import { Buffer } from 'node:buffer';
import { COMPACT_FACT_BATCH_LIMIT } from './compact-fact-ir.js';
/**
 * Host packer for CA1 → Rust `admit_compact_request` (semantic WGF admission).
 * Keeps facts in compact form; receipt binds digest + encoded fact ids.
 */

export const COMPACT_ADMIT_REQUEST_MAGIC = 'CA1\0';
export const COMPACT_ADMIT_REQUEST_VERSION = 1;
export const COMPACT_ADMIT_RECEIPT_MAGIC = 'CAR\0';
export const COMPACT_ADMIT_RECEIPT_VERSION = 1;

/** Upper bound for the packed CA1 envelope (context + WGF body). */
export const COMPACT_ADMIT_MAX_REQUEST_BYTES = 24 * 1024 * 1024 + 64 * 1024;

export type CompactAdmitPackRequest = Readonly<{
  providerId: string;
  providerVersion: string;
  maxFacts: number;
  batchScopeJson: string;
  declaredFactIds: readonly string[];
  factFamilies: readonly string[];
  relationKinds: readonly string[];
  entityKinds: readonly string[];
  allowedClaims: readonly string[];
  inputLocators: readonly string[];
  bytes: Uint8Array;
}>;

export type CompactAdmitReceipt = Readonly<{
  factCount: number;
  contentDigestHex: string;
  factIds: readonly string[];
}>;

/** Pack metadata directly into one exact-sized typed buffer; body is copied once. */
export function packCompactAdmitRequest(request: CompactAdmitPackRequest): Uint8Array {
  if (!(request.bytes instanceof Uint8Array) || request.bytes.byteLength === 0) {
    throw new Error('compact-admit-empty-bytes');
  }
  if (
    !Number.isSafeInteger(request.maxFacts) ||
    request.maxFacts <= 0 ||
    request.maxFacts > 0xffffffff ||
    request.declaredFactIds.length === 0 ||
    request.declaredFactIds.length > request.maxFacts
  ) {
    throw new Error('compact-admit-count');
  }
  let length = 8 + request.bytes.byteLength;
  const parts: (number | string)[] = [];
  const check = () => {
    if (length > COMPACT_ADMIT_MAX_REQUEST_BYTES) throw new Error('compact-admit-request-budget');
  };
  const number = (value: number) => {
    length += 4;
    check();
    parts.push(value);
  };
  const string = (value: string) => {
    length += 4 + Buffer.byteLength(value, 'utf8');
    check();
    parts.push(value);
  };
  check();
  string(request.providerId);
  string(request.providerVersion);
  number(request.maxFacts);
  string(request.batchScopeJson);
  for (const list of [
    request.declaredFactIds,
    request.factFamilies,
    request.relationKinds,
    request.entityKinds,
    request.allowedClaims,
    request.inputLocators,
  ]) {
    number(list.length);
    for (const value of list) string(value);
  }
  number(request.bytes.byteLength);
  const output = new Uint8Array(length);
  output.set([67, 65, 49, 0]);
  const view = new DataView(output.buffer);
  view.setUint32(4, COMPACT_ADMIT_REQUEST_VERSION, true);
  const encoder = new TextEncoder();
  let at = 8;
  for (const part of parts) {
    if (typeof part === 'number') {
      view.setUint32(at, part, true);
      at += 4;
    } else {
      const size = Buffer.byteLength(part, 'utf8');
      view.setUint32(at, size, true);
      at += 4;
      const result = encoder.encodeInto(part, output.subarray(at, at + size));
      if (result.written !== size) throw new Error('compact-admit-encode-length');
      at += size;
    }
  }
  output.set(request.bytes, at);
  return output;
}

export function unpackCompactAdmitReceipt(bytes: Uint8Array): CompactAdmitReceipt {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 20) {
    throw new Error('compact-admit-receipt-truncated');
  }
  if (bytes.byteLength > COMPACT_ADMIT_MAX_REQUEST_BYTES) {
    throw new Error('compact-admit-receipt-budget');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const word = () => {
    if (bytes.byteLength - at < 4) throw new Error('compact-admit-receipt-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  if (word() !== 0x00524143) throw new Error('compact-admit-receipt-magic');
  if (word() !== COMPACT_ADMIT_RECEIPT_VERSION) {
    throw new Error('compact-admit-receipt-version');
  }
  const factCount = word();
  if (factCount === 0 || factCount > COMPACT_FACT_BATCH_LIMIT) {
    throw new Error('compact-admit-receipt-count');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const text = (max: number) => {
    const length = word();
    if (length === 0 || length > max) throw new Error('compact-admit-receipt-string-limit');
    if (length > bytes.byteLength - at) throw new Error('compact-admit-receipt-truncated');
    const value = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    return value;
  };
  const contentDigestHex = text(64);
  if (!/^[a-f0-9]{64}$/u.test(contentDigestHex)) {
    throw new Error('compact-admit-receipt-digest');
  }
  const idCount = word();
  if (idCount !== factCount || idCount > (bytes.byteLength - at) / 4) {
    throw new Error('compact-admit-receipt-count');
  }
  const factIds: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < idCount; index += 1) {
    const id = text(512);
    if (!/^[a-z0-9][a-z0-9._:/#@+\-]*$/u.test(id) || seen.has(id)) {
      throw new Error('compact-admit-receipt-id');
    }
    seen.add(id);
    factIds.push(id);
  }
  if (at !== bytes.byteLength) throw new Error('compact-admit-receipt-trailing');
  return Object.freeze({
    factCount,
    contentDigestHex,
    factIds: Object.freeze(factIds),
  });
}

/** Detach compact bytes so later caller mutation cannot invalidate admitted evidence. */
export function detachUint8Array(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
