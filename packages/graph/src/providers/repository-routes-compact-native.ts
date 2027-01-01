/** Control-only RCP1 client: Rust owns observation, identity and WGF projection. */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
export type RepositoryRoutesTransportPhase = 'pack' | 'allocate' | 'execute' | 'copy' | 'decode';
const MAX_BYTES = 24 * 1024 * 1024;
export function projectRepositoryRoutesCompactNative(
  native: Pick<GraphNativePort, 'sourcePipelineCommand'>,
  c: {
    source: string;
    extension: string;
    input: GraphProviderInput;
    scope: unknown;
    providerId: string;
    providerVersion: string;
    inputIndex: number;
    remaining: number;
  },
  notePhase?: (phase: RepositoryRoutesTransportPhase) => void
) {
  notePhase?.('pack');
  if (!native.sourcePipelineCommand) throw new Error('repository-routes-compact-unavailable');
  const scope = canonicalizeGraphValue(c.scope),
    digest = canonicalizeGraphValue(c.input.digest);
  if (!scope.accepted || !digest.accepted) throw new Error('repository-routes-context');
  if (
    !Number.isSafeInteger(c.inputIndex) ||
    c.inputIndex < 0 ||
    c.inputIndex > 0xffffffff ||
    !Number.isSafeInteger(c.remaining) ||
    c.remaining < 0 ||
    c.remaining > 100000
  )
    throw new Error('repository-routes-count');
  const strings = [
    c.source,
    c.extension,
    c.input.locator,
    scope.value,
    c.providerId,
    c.providerVersion,
    c.input.digest.algorithm,
    c.input.digest.value,
    digest.value,
  ];
  const lengths = strings.map((value) => Buffer.byteLength(value, 'utf8'));
  const length = 24 + lengths.reduce((n, size) => n + 4 + size, 0);
  if (length > MAX_BYTES || lengths[0]! > 4 * 1024 * 1024)
    throw new Error('repository-routes-budget');
  const request = Buffer.allocUnsafe(length);
  request.write('SP2\0', 0, 4, 'utf8');
  request.writeUInt32LE(2, 4);
  request.writeUInt32LE(5, 8);
  request.writeUInt32LE(0, 12);
  let at = 16;
  for (const [i, value] of strings.entries()) {
    const size = lengths[i]!;
    request.writeUInt32LE(size, at);
    at += 4;
    request.write(value, at, size, 'utf8');
    at += size;
  }
  request.writeUInt32LE(c.inputIndex, at);
  request.writeUInt32LE(c.remaining, at + 4);
  const result = native.sourcePipelineCommand(request, notePhase);
  if (result.status !== 'complete' || !result.bytes)
    throw new Error(result.rejectionCode ?? 'repository-routes-compact-failed');
  notePhase?.('decode');
  return decodeRepositoryRoutesCompactResponse(result.bytes);
}
export function decodeRepositoryRoutesCompactResponse(payload: Uint8Array) {
  if (
    payload.byteLength < 32 ||
    payload.byteLength > MAX_BYTES ||
    !['RCP1', 'RCP2'].includes(Buffer.from(payload.subarray(0, 4)).toString('ascii'))
  )
    throw new Error('repository-routes-compact-wire');
  const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const provenDynamic = v.getUint32(4, true),
    unprovenRouteShaped = v.getUint32(8, true),
    extraCandidates = v.getUint32(12, true),
    identityRejected = v.getUint32(16, true),
    truncated = v.getUint32(20, true),
    factCount = v.getUint32(24, true);
  if (truncated > 1 || factCount > 100000 || factCount > Math.floor((payload.byteLength - 32) / 4))
    throw new Error('repository-routes-compact-count');
  let at = 28;
  const factIds: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let i = 0; i < factCount; i++) {
    if (at + 4 > payload.byteLength) throw new Error('repository-routes-compact-truncated');
    const size = v.getUint32(at, true);
    at += 4;
    if (size === 0 || at + size > payload.byteLength)
      throw new Error('repository-routes-compact-truncated');
    factIds.push(decoder.decode(payload.subarray(at, at + size)));
    at += size;
  }
  if (at + 4 > payload.byteLength) throw new Error('repository-routes-compact-truncated');
  const chunks: {
    readonly bytes: Uint8Array;
    readonly factCount: number;
    readonly factIds: readonly string[];
  }[] = [];
  if (new Set(factIds).size !== factIds.length) throw new Error('repository-routes-compact-length');
  if (payload[3] === 0x32) {
    const count = v.getUint32(at, true);
    at += 4;
    if (
      count < 2 ||
      count > Math.ceil(100000 / 8192) ||
      count > Math.floor((payload.byteLength - at) / 8)
    )
      throw new Error('repository-routes-compact-chunks');
    let consumed = 0;
    for (let i = 0; i < count; i++) {
      if (at + 8 > payload.byteLength) throw new Error('repository-routes-compact-truncated');
      const n = v.getUint32(at, true),
        size = v.getUint32(at + 4, true);
      at += 8;
      if (
        n === 0 ||
        n > 8192 ||
        size < 12 ||
        consumed + n > factCount ||
        at + size > payload.byteLength
      )
        throw new Error('repository-routes-compact-chunks');
      chunks.push(
        Object.freeze({
          bytes: payload.slice(at, at + size),
          factCount: n,
          factIds: Object.freeze(factIds.slice(consumed, consumed + n)),
        })
      );
      consumed += n;
      at += size;
    }
    if (consumed !== factCount || at !== payload.byteLength)
      throw new Error('repository-routes-compact-length');
  } else {
    const length = v.getUint32(at, true);
    at += 4;
    if (
      at + length !== payload.byteLength ||
      (factCount === 0) !== (length === 0) ||
      factCount > 8192
    )
      throw new Error('repository-routes-compact-length');
    if (factCount > 0)
      chunks.push(
        Object.freeze({ bytes: payload.slice(at), factCount, factIds: Object.freeze(factIds) })
      );
  }
  return Object.freeze({
    provenDynamic,
    unprovenRouteShaped,
    extraCandidates,
    identityRejected,
    truncated,
    factCount,
    factIds: Object.freeze(factIds),
    bytes: chunks[0]?.bytes ?? new Uint8Array(),
    chunks: Object.freeze(chunks),
  });
}
