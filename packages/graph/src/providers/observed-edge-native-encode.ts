import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { COMPACT_FACT_BATCH_LIMIT } from '../application/compact-fact-ir.js';
import type { GraphEntityReference, GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';

const MAX_BYTES = 24 * 1024 * 1024;
export interface ObservedEdgeNativeRow {
  readonly semantics?: readonly [string, string];
  readonly factId: string;
  readonly evidenceId: string;
  readonly input: GraphProviderInput;
  readonly object: GraphEntityReference;
  readonly extension?: readonly [string, unknown];
}
export interface ObservedEdgeNativeRequest {
  readonly subject: GraphEntityReference;
  readonly scope: unknown;
  readonly providerId: string;
  readonly providerVersion: string;
  readonly factType: string;
  readonly predicate: string;
  readonly confidence: number;
  readonly rows: readonly ObservedEdgeNativeRow[];
}

/** SF v2 shares SF1's bounded WASM transport; no GraphWorkspaceFact is built. */
export function packObservedEdgeNativeRequest(
  request: ObservedEdgeNativeRequest,
  format: 'inline' | 'indexed' = 'indexed'
): Uint8Array {
  if (request.rows.length === 0 || request.rows.length > COMPACT_FACT_BATCH_LIMIT) {
    throw new Error('observed-edge-native-row-limit');
  }
  const parts: (string | number)[] = [];
  const indexed = format === 'indexed';
  let length = indexed ? 12 : 8;
  const strings = new Map<string, number>();
  const table: { value: string; size: number }[] = [];
  let tableBytes = 0;
  const jsonCache = new Map<unknown, string>();
  const json = (value: unknown): string => {
    const hit = jsonCache.get(value);
    if (hit !== undefined) return hit;
    const result = canonicalizeGraphValue(value);
    if (!result.accepted) throw new Error('observed-edge-native-canonical');
    jsonCache.set(value, result.value);
    return result.value;
  };
  const str = (value: string) => {
    if (indexed) {
      let id = strings.get(value);
      if (id === undefined) {
        const size = Buffer.byteLength(value, 'utf8');
        tableBytes += size;
        if (tableBytes > 16 * 1024 * 1024 || table.length >= 262144)
          throw new Error('observed-edge-native-string-budget');
        id = table.length;
        table.push({ value, size });
        strings.set(value, id);
        length += 4 + size;
      }
      length += 4;
      if (length > MAX_BYTES) throw new Error('observed-edge-native-request-budget');
      parts.push(id);
    } else {
      length += 4 + Buffer.byteLength(value, 'utf8');
      if (length > MAX_BYTES) throw new Error('observed-edge-native-request-budget');
      parts.push(value);
    }
  };
  const u32 = (value: number) => {
    length += 4;
    parts.push(value);
  };
  const entity = (value: GraphEntityReference) => {
    str(value.id);
    str(value.kind);
    str(json(value.identityScheme));
    str(json(value.scope));
  };
  entity(request.subject);
  str(json(request.scope));
  str(request.providerId);
  str(request.providerVersion);
  str(request.factType);
  str(request.predicate);
  str('extracted');
  str('observed');
  if (!Number.isFinite(request.confidence) || request.confidence < 0 || request.confidence > 1) {
    throw new Error('observed-edge-native-confidence');
  }
  str(JSON.stringify(request.confidence));
  u32(request.rows.length);
  const mixed = indexed || request.rows.some((row) => row.semantics !== undefined);
  for (const row of request.rows) {
    if (mixed) {
      const tags = [
        'source.declaration\0defines',
        'source.export\0exports',
        'source.call\0calls',
        'source.static-import\0imports',
      ];
      const tag = row.semantics ? tags.indexOf(row.semantics.join('\0')) + 1 : 0;
      if (row.semantics && tag === 0) throw new Error('observed-edge-native-semantics');
      u32(tag);
    }
    str(row.factId);
    str(row.evidenceId);
    str(row.input.locator);
    str(row.input.digest.algorithm);
    str(row.input.digest.value);
    str(json(row.input.digest));
    entity(row.object);
    u32(row.extension ? 1 : 0);
    if (row.extension) {
      str(row.extension[0]);
      if (typeof row.extension[1] !== 'string')
        throw new Error('observed-edge-native-extension-type');
      str(row.extension[1]);
    }
  }
  if (length > MAX_BYTES) throw new Error('observed-edge-native-request-budget');
  const output = new Uint8Array(length);
  output.set([83, 70, 49, 0]);
  const view = new DataView(output.buffer);
  view.setUint32(4, indexed ? 4 : mixed ? 3 : 2, true);
  const encoder = new TextEncoder();
  let at = 8;
  if (indexed) {
    view.setUint32(at, table.length, true);
    at += 4;
    for (const { value, size } of table) {
      view.setUint32(at, size, true);
      at += 4;
      const result = encoder.encodeInto(value, output.subarray(at, at + size));
      if (result.written !== size) throw new Error('observed-edge-native-encode-length');
      at += size;
    }
  }
  for (const part of parts) {
    if (typeof part === 'number') {
      view.setUint32(at, part, true);
      at += 4;
    } else {
      const size = Buffer.byteLength(part, 'utf8');
      view.setUint32(at, size, true);
      at += 4;
      const encoded = encoder.encodeInto(part, output.subarray(at, at + size));
      if (encoded.written !== size) throw new Error('observed-edge-native-encode-length');
      at += size;
    }
  }
  return output;
}

export function encodeObservedEdgeNativeCompact(
  native: GraphNativePort,
  request: ObservedEdgeNativeRequest
) {
  if (!native.encodeObservedEdgeCompact) throw new Error('observed-edge-native-unavailable');
  const result = native.encodeObservedEdgeCompact(packObservedEdgeNativeRequest(request));
  if (result.status !== 'complete' || !result.bytes) {
    throw new Error(result.rejectionCode ?? 'observed-edge-native-failed');
  }
  noteNativeSourceEdges('projected', request.providerId, request.rows.length);
  return {
    bytes: result.bytes,
    factCount: request.rows.length,
    factIds: request.rows.map((row) => row.factId),
  };
}
