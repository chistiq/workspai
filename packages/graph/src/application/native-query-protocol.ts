/** Host framing for the resident Rust query process. No graph semantics run here. */
export const NATIVE_QUERY_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_PAGE_SIZE = 4_096;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_GRAPH_QUERY_RESPONSE_BYTES = NATIVE_QUERY_MAX_FRAME_BYTES - 20;
const MAX_TEXT_BYTES = NATIVE_QUERY_MAX_FRAME_BYTES - 22;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export const NATIVE_QUERY_KINDS = {
  nodes: 1,
  edges: 2,
  dependencies: 3,
  proofs: 4,
  unresolved: 5,
  decisions: 6,
  traverse: 7,
  export: 8,
  orphans: 9,
  graphQuery: 10,
} as const;

export type NativeQueryName = keyof typeof NATIVE_QUERY_KINDS;

export interface NativeQueryOptions {
  readonly pageSize?: number;
  readonly cursor?: string;
  readonly extra?: string;
  readonly maxBytes?: number;
  readonly deadlineMs?: number;
}

export interface NativeQueryPage {
  readonly records: readonly unknown[];
  readonly cursor: string;
  readonly exhausted: boolean;
}

const QUERY_ERRORS: Readonly<Record<number, string>> = {
  1: 'query-io',
  2: 'query-protocol',
  3: 'query-unsupported',
  4: 'query-cursor',
  5: 'query-snapshot-mismatch',
  6: 'query-stale',
  7: 'query-response-limit',
  8: 'query-not-open',
  9: 'query-closed',
  10: 'query-cancelled',
};

function uint32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

export function encodeNativeQueryRequest(
  name: NativeQueryName,
  options: NativeQueryOptions = {}
): { readonly payload: Buffer; readonly pageSize: number; readonly maxBytes: number } {
  const kind = NATIVE_QUERY_KINDS[name];
  const pageSize = options.pageSize ?? 64;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const deadlineMs = options.deadlineMs ?? 0;
  const cursor = options.cursor ?? '';
  const extra = options.extra ?? '';
  if (
    kind === undefined ||
    !uint32(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_PAGE_SIZE ||
    !uint32(maxBytes) ||
    maxBytes < 64 ||
    maxBytes >
      (kind === NATIVE_QUERY_KINDS.graphQuery
        ? MAX_GRAPH_QUERY_RESPONSE_BYTES
        : DEFAULT_MAX_RESPONSE_BYTES) ||
    !uint32(deadlineMs) ||
    typeof cursor !== 'string' ||
    typeof extra !== 'string' ||
    cursor.length > MAX_TEXT_BYTES ||
    extra.length > MAX_TEXT_BYTES
  )
    throw new Error('query-protocol');
  const cursorBytes = Buffer.byteLength(cursor);
  const extraBytes = Buffer.byteLength(extra);
  const length = 21 + cursorBytes + extraBytes;
  if (length + 1 > NATIVE_QUERY_MAX_FRAME_BYTES) throw new Error('query-protocol');
  const payload = Buffer.allocUnsafe(length);
  payload[0] = kind;
  payload.writeUInt32LE(pageSize, 1);
  payload.writeUInt32LE(maxBytes, 5);
  payload.writeUInt32LE(deadlineMs, 9);
  payload.writeUInt32LE(cursorBytes, 13);
  payload.write(cursor, 17, cursorBytes, 'utf8');
  payload.writeUInt32LE(extraBytes, 17 + cursorBytes);
  payload.write(extra, 21 + cursorBytes, extraBytes, 'utf8');
  return { payload, pageSize, maxBytes };
}

export function decodeNativeQueryPage(
  body: Buffer,
  limits: { readonly pageSize: number; readonly maxBytes: number }
): NativeQueryPage {
  if (body.byteLength < 20) throw new Error('query-protocol');
  const status = body.readUInt32LE(0);
  const code = body.readUInt32LE(4);
  const exhaustedFlag = body.readUInt32LE(8);
  const cursorLength = body.readUInt32LE(12);
  if (
    status > 1 ||
    exhaustedFlag > 1 ||
    (status === 0 && code !== 0) ||
    (status === 1 && QUERY_ERRORS[code] === undefined) ||
    cursorLength > body.byteLength - 20
  )
    throw new Error('query-protocol');
  const jsonAt = 20 + cursorLength;
  const jsonLength = body.readUInt32LE(16 + cursorLength);
  if (jsonLength !== body.byteLength - jsonAt || jsonLength > limits.maxBytes)
    throw new Error('query-protocol');
  let cursor: string;
  let json: string;
  try {
    cursor = utf8.decode(body.subarray(16, 16 + cursorLength));
    json = utf8.decode(body.subarray(jsonAt));
  } catch {
    throw new Error('query-protocol');
  }
  if (status === 1) {
    if (cursor !== '' || json !== '' || exhaustedFlag !== 1) throw new Error('query-protocol');
    throw new Error(QUERY_ERRORS[code]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw new Error('query-protocol');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > limits.pageSize ||
    (exhaustedFlag === 0 && cursor === '')
  )
    throw new Error('query-protocol');
  return { records: parsed, cursor, exhausted: exhaustedFlag === 1 };
}

export function decodeNativeQueryOpen(body: Buffer): string {
  if (body.byteLength === 72 && body.readUInt32LE(0) === 0 && body.readUInt32LE(4) === 0) {
    const digest = body.subarray(8).toString('ascii');
    if (/^[a-f0-9]{64}$/u.test(digest)) return digest;
  }
  // Errors share the bounded page envelope, unlike the successful OPEN ACK.
  decodeNativeQueryPage(body, {
    pageSize: MAX_PAGE_SIZE,
    maxBytes: DEFAULT_MAX_RESPONSE_BYTES,
  });
  throw new Error('query-protocol');
}
