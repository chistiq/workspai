import { createHash } from 'node:crypto';

import { recordJournalHashMs } from './native-host-io-metrics.js';

/** Opaque, factory-created payload whose digest is computed exactly once. */
export interface SharedWirePayload {
  readonly kind: number;
  readonly payloadDigest: string;
  readonly byteLength: number;
}

interface SharedWirePayloadParts {
  readonly body: Buffer;
  readonly digestBytes: Buffer;
  readonly wireFrame: Buffer;
}

const preparedPayloads = new WeakMap<SharedWirePayload, SharedWirePayloadParts>();

export function encodeNativeWireFrame(kind: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.byteLength);
  out.writeUInt32LE(1 + payload.byteLength, 0);
  out[4] = kind;
  payload.copy(out, 5);
  return out;
}

export function prepareSharedWirePayload(kind: number, body: Buffer): SharedWirePayload {
  const wireFrame = encodeNativeWireFrame(kind, body);
  // Hash and persist the private copy embedded in the wire frame. The caller
  // may retain and mutate `body`; journal and wire must still observe exactly
  // the same immutable bytes.
  const stableBody = wireFrame.subarray(5);
  const started = performance.now();
  const digestBytes = createHash('sha256').update(stableBody).digest();
  recordJournalHashMs(performance.now() - started);
  const prepared = Object.freeze({
    kind,
    payloadDigest: digestBytes.toString('hex'),
    byteLength: stableBody.byteLength,
  });
  preparedPayloads.set(prepared, {
    body: stableBody,
    digestBytes,
    wireFrame,
  });
  return prepared;
}

/** Internal capability check: callers cannot forge a prepared payload with a digest string. */
export function sharedWirePayloadParts(prepared: SharedWirePayload): SharedWirePayloadParts {
  const parts = preparedPayloads.get(prepared);
  if (!parts || parts.body.byteLength !== prepared.byteLength) {
    throw new Error('shared-payload-invalid');
  }
  return parts;
}

export function assertSharedWirePayload(prepared: SharedWirePayload): void {
  const parts = sharedWirePayloadParts(prepared);
  if (parts.wireFrame[4] !== prepared.kind) throw new Error('shared-payload-kind');
  if (!parts.digestBytes.equals(Buffer.from(prepared.payloadDigest, 'hex'))) {
    throw new Error('shared-payload-digest');
  }
}
