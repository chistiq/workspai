import { createHash } from 'node:crypto';

import type { GraphCompositionRequest } from './composition-types.js';
import type { GraphWorkspaceFact } from '../contracts/index.js';
import { compactFactSupported, encodeCompactFactBatch } from './compact-fact-ir.js';
import {
  recordCompactRecordEncodeMs,
  recordPartitionFingerprintMs,
} from './native-host-io-metrics.js';

/** Qualified native partition wire: one WGF1 batch per partition, no canonical JSON facts. */
export const NATIVE_COMPACT_PARTITION_MAGIC = Buffer.from('PM4\0');

export const NATIVE_COMPACT_INPUT_PROTOCOL = Object.freeze({
  id: 'workspai.graph.native-compact-partition',
  version: '1',
});

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value, 0);
  return out;
}

function wireText(value: string | Buffer): Buffer {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  return Buffer.concat([u32(body.byteLength), body]);
}

function wireBytes(value: Buffer): Buffer {
  return Buffer.concat([u32(value.byteLength), value]);
}

export interface NativeCompactPartitionBody {
  readonly body: Buffer;
  readonly compactBatch: Uint8Array;
  readonly factCount: number;
}

export function encodeNativeCompactPartitionBodyFromBatch(
  compactBatch: Uint8Array,
  factCount: number
): NativeCompactPartitionBody {
  const started = performance.now();
  if (factCount <= 0 || compactBatch.byteLength === 0) {
    throw new Error('native-compact-empty');
  }
  const batchBytes = Buffer.from(
    compactBatch.buffer,
    compactBatch.byteOffset,
    compactBatch.byteLength
  );
  const body = Buffer.concat([u32(1), Buffer.from([2]), wireBytes(batchBytes), Buffer.from([0])]);
  recordCompactRecordEncodeMs(performance.now() - started);
  return { body, compactBatch, factCount };
}

export function encodeNativeCompactPartitionFacts(
  facts: readonly GraphWorkspaceFact[]
): NativeCompactPartitionBody {
  if (facts.length === 0 || !facts.every(compactFactSupported)) {
    throw new Error('native-compact-unsupported');
  }
  const batch = encodeCompactFactBatch(facts);
  if (!batch) throw new Error('native-compact-encode');
  return encodeNativeCompactPartitionBodyFromBatch(batch.bytes, facts.length);
}

export function encodeNativeCompactPartitionUpsert(
  partitionId: string,
  facts: readonly GraphWorkspaceFact[],
  metadataJson: string,
  providerId: string,
  sourceIdentity: string,
  sourceDigest: string
): NativeCompactPartitionBody & { readonly wire: Buffer } {
  const encoded = encodeNativeCompactPartitionFacts(facts);
  return encodeNativeCompactPartitionUpsertFromBatch(
    partitionId,
    encoded,
    metadataJson,
    providerId,
    sourceIdentity,
    sourceDigest
  );
}

export function encodeNativeCompactPartitionUpsertFromBatch(
  partitionId: string,
  encoded: NativeCompactPartitionBody,
  metadataJson: string,
  providerId: string,
  sourceIdentity: string,
  sourceDigest: string
): NativeCompactPartitionBody & { readonly wire: Buffer } {
  const prefix = Buffer.concat([
    NATIVE_COMPACT_PARTITION_MAGIC,
    wireText(partitionId),
    wireText(providerId),
    wireText(sourceIdentity),
    wireText(sourceDigest),
    wireText(metadataJson),
  ]);
  return {
    ...encoded,
    wire: Buffer.concat([prefix, encoded.body]),
  };
}

function stableCoverageJson(
  coverage: GraphCompositionRequest['sources'][number]['batch']['coverage']
): string {
  return JSON.stringify(
    [...coverage].sort((left, right) => left.dimension.localeCompare(right.dimension))
  );
}

function aggregateInputDigest(
  inputs: readonly { readonly locator: string; readonly digest: { readonly value: string } }[]
): string {
  const hash = createHash('sha256');
  const ordered = [...inputs].sort(
    (left, right) =>
      left.locator.localeCompare(right.locator) ||
      left.digest.value.localeCompare(right.digest.value)
  );
  for (const input of ordered) {
    hash.update(input.locator);
    hash.update('\0');
    hash.update(input.digest.value);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function updatePartitionFingerprintShell(
  hash: ReturnType<typeof createHash>,
  source: GraphCompositionRequest['sources'][number]
): void {
  hash.update(source.manifest.id);
  hash.update('\0');
  hash.update(source.manifest.version);
  hash.update('\0');
  hash.update(source.manifest.capabilities.relationKinds.join('\0'));
  hash.update('\0');
  hash.update(aggregateInputDigest(source.batch.inputs));
  hash.update('\0');
  const orderedProcessing = [...source.batch.processing].sort((left, right) =>
    left.input.locator.localeCompare(right.input.locator)
  );
  for (const record of orderedProcessing) {
    hash.update(record.stage.id);
    hash.update('\0');
    hash.update(record.stage.version);
    hash.update('\0');
    hash.update(record.provider.id);
    hash.update('\0');
    hash.update(record.provider.version);
    hash.update('\0');
    hash.update(record.outcome);
    hash.update('\0');
    hash.update(record.priorDigest?.value ?? '');
    hash.update('\0');
    hash.update(record.outputDigest?.value ?? '');
    hash.update('\0');
  }
  hash.update(source.batch.status);
  hash.update('\0');
  hash.update(stableCoverageJson(source.batch.coverage));
  hash.update('\0');
  hash.update(
    JSON.stringify([...source.batch.unknownZones].map((zone) => JSON.stringify(zone)).sort())
  );
  hash.update('\0');
  hash.update(
    JSON.stringify([...source.batch.unsupportedZones].map((zone) => JSON.stringify(zone)).sort())
  );
  hash.update('\0');
  hash.update(JSON.stringify(source.batch.redaction));
  hash.update('\0');
  hash.update(JSON.stringify(source.partitionOwnership ?? []));
  hash.update('\0');
  const observationOrigins = new Map(
    (source.partitionOwnership ?? []).flatMap((partition) =>
      partition.facts.map((fact) => [fact.factId, fact.observationOrigin] as const)
    )
  );
  for (const fact of source.batch.facts) {
    hash.update(fact.factId);
    hash.update('\0');
    hash.update(fact.freshness.validUntil ?? '');
    hash.update('\0');
    if (observationOrigins.get(fact.factId) !== 'build-clock') hash.update(fact.observedAt);
    hash.update('\0');
  }
}

/**
 * Cheap input identity for compact warm skip. Covers the fingerprint shell plus
 * every fact field that affects `encodeNativeCompactPartitionFacts`, without
 * building the binary compact batch first.
 *
 * Measurement note (2026-10-02): structural jsonish / canonicalize rewrites of
 * this loop were slower than whole-fact JSON.stringify on microbench and were
 * reverted. Product-path relief still needs a different approach (Rust-side
 * identity, fingerprint-first skip, or avoiding duplicate pre-hash work).
 */
export function partitionCompactWarmKey(
  source: GraphCompositionRequest['sources'][number]
): string {
  const hash = createHash('sha256');
  hash.update('workspai.graph.compact-warm-key.v1');
  hash.update('\0');
  updatePartitionFingerprintShell(hash, source);
  const preencoded = source.batch.nativeCompactBatch ?? source.nativeCompactBatch;
  if (preencoded) {
    hash.update('native-compact\0');
    hash.update(
      Buffer.from(preencoded.bytes.buffer, preencoded.bytes.byteOffset, preencoded.bytes.byteLength)
    );
    hash.update('\0');
    return hash.digest('hex');
  }
  for (const fact of source.batch.facts) {
    hash.update(JSON.stringify(fact));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** Matches Rust `workspai.graph.partition-fingerprint.v3` for compact qualification. */
export function partitionFingerprintCompactV3(
  source: GraphCompositionRequest['sources'][number],
  compactBatch: Uint8Array
): string {
  const started = performance.now();
  const hash = createHash('sha256');
  hash.update('workspai.graph.partition-fingerprint.v3');
  hash.update('\0');
  updatePartitionFingerprintShell(hash, source);
  hash.update(Buffer.from(compactBatch.buffer, compactBatch.byteOffset, compactBatch.byteLength));
  hash.update('\0');
  recordPartitionFingerprintMs(performance.now() - started);
  return hash.digest('hex');
}
