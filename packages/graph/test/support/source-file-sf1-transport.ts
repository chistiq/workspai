/** Test-only SF1 compatibility fixture transport. Product uses SF7 inventory requests. */
import { canonicalizeGraphValue } from '../../src/conformance/canonical-value.js';
import { COMPACT_FACT_BATCH_LIMIT } from '../../src/application/compact-fact-ir.js';
import type { GraphEntityReference, GraphProviderInput } from '../../src/contracts/index.js';
import type { GraphNativePort } from '../../src/ports/index.js';
import { noteNativeSourceEdges } from '../../src/application/native-source-edge-telemetry.js';
import {
  SOURCE_FILE_MAX_REQUEST_BYTES,
  type SourceFileNativeCompactBatch,
} from '../../src/providers/source-file-native-encode.js';
const SOURCE_FILE_REQUEST_MAGIC = 'SF1\0';
const SOURCE_FILE_REQUEST_VERSION = 1;

export type SourceFileNativeEncodeRow = Readonly<{
  factId: string;
  evidenceId: string;
  input: GraphProviderInput;
  object: GraphEntityReference;
}>;

export type SourceFileNativeEncodeRequest = Readonly<{
  subject: GraphEntityReference;
  scope: unknown;
  providerId: string;
  providerVersion: string;
  rows: readonly SourceFileNativeEncodeRow[];
}>;

function entityJson(entity: GraphEntityReference): {
  id: string;
  kind: string;
  scheme: string;
  scope: string;
} {
  const scheme = canonicalizeGraphValue(entity.identityScheme);
  const scope = canonicalizeGraphValue(entity.scope);
  if (!scheme.accepted || !scope.accepted) {
    throw new Error('source-file-native-entity-canonical');
  }
  return {
    id: entity.id,
    kind: entity.kind,
    scheme: scheme.value,
    scope: scope.value,
  };
}

/** Pack SF1 request bytes for the Rust encoder. */
export function packSourceFileNativeRequest(request: SourceFileNativeEncodeRequest): Uint8Array {
  if (request.rows.length === 0) {
    throw new Error('source-file-native-empty-rows');
  }
  if (request.rows.length > COMPACT_FACT_BATCH_LIMIT) {
    throw new Error('source-file-native-row-limit');
  }
  const scope = canonicalizeGraphValue(request.scope);
  if (!scope.accepted) throw new Error('source-file-native-scope-canonical');

  // Bound before number[] expansion: forged huge strings must not allocate first.
  let estimate =
    16 +
    request.providerId.length +
    request.providerVersion.length +
    scope.value.length +
    request.subject.id.length +
    request.subject.kind.length;
  for (const row of request.rows) {
    estimate +=
      row.factId.length +
      row.evidenceId.length +
      row.input.locator.length +
      row.input.digest.algorithm.length +
      row.input.digest.value.length +
      row.object.id.length +
      row.object.kind.length +
      128;
  }
  if (estimate > SOURCE_FILE_MAX_REQUEST_BYTES) {
    throw new Error('source-file-native-request-budget');
  }

  const buffer: number[] = [];
  const pushU32 = (value: number) => {
    buffer.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
  };
  const pushBytes = (bytes: Uint8Array) => {
    for (const byte of bytes) buffer.push(byte);
  };
  const pushStr = (value: string) => {
    const encoded = new TextEncoder().encode(value);
    if (buffer.length + 4 + encoded.byteLength > SOURCE_FILE_MAX_REQUEST_BYTES) {
      throw new Error('source-file-native-request-budget');
    }
    pushU32(encoded.byteLength);
    pushBytes(encoded);
  };
  const pushEntity = (entity: GraphEntityReference) => {
    const parts = entityJson(entity);
    pushStr(parts.id);
    pushStr(parts.kind);
    pushStr(parts.scheme);
    pushStr(parts.scope);
  };

  pushBytes(new TextEncoder().encode(SOURCE_FILE_REQUEST_MAGIC));
  pushU32(SOURCE_FILE_REQUEST_VERSION);
  pushEntity(request.subject);
  pushStr(scope.value);
  pushStr(request.providerId);
  pushStr(request.providerVersion);
  pushU32(request.rows.length);
  for (const row of request.rows) {
    const digest = canonicalizeGraphValue(row.input.digest);
    if (!digest.accepted) throw new Error('source-file-native-digest-canonical');
    pushStr(row.factId);
    pushStr(row.evidenceId);
    pushStr(row.input.locator);
    pushStr(row.input.digest.algorithm);
    pushStr(row.input.digest.value);
    pushStr(digest.value);
    pushEntity(row.object);
  }
  if (buffer.length > SOURCE_FILE_MAX_REQUEST_BYTES) {
    throw new Error('source-file-native-request-budget');
  }
  return Uint8Array.from(buffer);
}

export function encodeSourceFileNativeCompact(
  native: GraphNativePort,
  request: SourceFileNativeEncodeRequest
): SourceFileNativeCompactBatch {
  const encode = native.encodeSourceFileCompact;
  if (!encode) {
    throw new Error('source-file-native-encode-unavailable');
  }
  const packed = packSourceFileNativeRequest(request);
  const result = encode(packed);
  if (result.status !== 'complete' || !result.bytes) {
    throw new Error(result.rejectionCode ?? 'source-file-native-encode-failed');
  }
  noteNativeSourceEdges('projected', request.providerId, request.rows.length);
  return {
    bytes: result.bytes,
    factCount: request.rows.length,
    factIds: request.rows.map((row) => row.factId),
  };
}
