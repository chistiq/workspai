/** Rust-owned API handler declaration and route-registration scan. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
import { SOURCE_PIPELINE_MAX_BYTES } from '../ports/source-pipeline-wire.js';

export interface ApiBindingOperation {
  readonly operationId: string;
  readonly title: string;
  readonly method: string;
  readonly route: string;
}

const MAX_OPERATIONS_PER_CALL = 4096;
const MAX_BATCH_FILES = 100_000;
const encoder = new TextEncoder();

export interface ApiBindingSourceInput {
  readonly locator: string;
  readonly source: string;
}

export interface ApiBindingSourceScan {
  readonly accepted: boolean;
  readonly operationIndexes: readonly number[];
}

/**
 * Scans bounded source batches with one operation table per native request.
 * This avoids re-encoding the same OpenAPI operation list once per file while
 * preserving per-file scan rejection semantics.
 */
export function scanApiBindingsBatchNative(
  native: GraphNativePort,
  operations: readonly ApiBindingOperation[],
  sources: readonly ApiBindingSourceInput[]
): readonly ApiBindingSourceScan[] {
  if (sources.length > MAX_BATCH_FILES) throw new Error('api-binding-source-count');
  const operationIndexes = sources.map(() => [] as number[]);
  const accepted = sources.map(() => true);
  if (sources.length === 0 || operations.length === 0)
    return Object.freeze(
      sources.map(() => Object.freeze({ accepted: true, operationIndexes: Object.freeze([]) }))
    );

  const chunks: { offset: number; values: readonly ApiBindingOperation[] }[] = [];
  for (let offset = 0; offset < operations.length; offset += MAX_OPERATIONS_PER_CALL)
    chunks.push({ offset, values: operations.slice(offset, offset + MAX_OPERATIONS_PER_CALL) });

  for (const operationChunk of chunks) {
    const operationParts: (string | number)[] = [operationChunk.values.length];
    let fixedSize = 16 + 4 + 4;
    for (const operation of operationChunk.values) {
      operationParts.push(operation.operationId, operation.method, operation.route);
      fixedSize += 12;
      fixedSize += encoder.encode(operation.operationId).byteLength;
      fixedSize += encoder.encode(operation.method).byteLength;
      fixedSize += encoder.encode(operation.route).byteLength;
    }
    if (fixedSize >= SOURCE_PIPELINE_MAX_BYTES) throw new Error('api-binding-operation-budget');

    let sourceOffset = 0;
    while (sourceOffset < sources.length) {
      const batchParts: (string | number)[] = [...operationParts, 0];
      const countPosition = batchParts.length - 1;
      let batchSize = fixedSize;
      let batchCount = 0;
      while (sourceOffset + batchCount < sources.length) {
        const source = sources[sourceOffset + batchCount]!;
        const locatorBytes = encoder.encode(source.locator).byteLength;
        const sourceBytes = encoder.encode(source.source).byteLength;
        const entryBytes = 8 + locatorBytes + sourceBytes;
        if (fixedSize + entryBytes > SOURCE_PIPELINE_MAX_BYTES)
          throw new Error('api-binding-source-budget');
        if (batchSize + entryBytes > SOURCE_PIPELINE_MAX_BYTES) break;
        batchParts.push(source.locator, source.source);
        batchSize += entryBytes;
        batchCount += 1;
      }
      if (batchCount === 0) throw new Error('api-binding-empty-batch');
      batchParts[countPosition] = batchCount;
      const bytes = executeImportCommand(native, packImportCommand(0, 56, batchParts));
      const decoded = decodeApiBindingBatchScan(bytes, batchCount, operationChunk.values.length);
      for (let local = 0; local < decoded.length; local += 1) {
        const row = decoded[local]!;
        const targetIndex = sourceOffset + local;
        accepted[targetIndex] = accepted[targetIndex]! && row.accepted;
        if (row.accepted)
          operationIndexes[targetIndex]!.push(
            ...row.operationIndexes.map((index) => operationChunk.offset + index)
          );
      }
      sourceOffset += batchCount;
    }
  }

  return Object.freeze(
    sources.map((_, index) =>
      Object.freeze({
        accepted: accepted[index]!,
        operationIndexes: Object.freeze(operationIndexes[index]!),
      })
    )
  );
}

function decodeApiBindingBatchScan(
  bytes: Uint8Array,
  expectedSources: number,
  operationCount: number
): readonly ApiBindingSourceScan[] {
  if (bytes.byteLength < 8 || Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'AIB2')
    throw new Error('api-binding-batch-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sourceCount = view.getUint32(4, true);
  if (sourceCount !== expectedSources) throw new Error('api-binding-batch-source-count');
  const rows: ApiBindingSourceScan[] = [];
  let at = 8;
  for (let sourceIndex = 0; sourceIndex < sourceCount; sourceIndex += 1) {
    if (at + 8 > bytes.byteLength) throw new Error('api-binding-batch-truncated');
    const status = view.getUint32(at, true);
    const count = view.getUint32(at + 4, true);
    at += 8;
    if (
      status > 1 ||
      (status === 1 && count !== 0) ||
      count > operationCount ||
      count > (bytes.byteLength - at) / 4
    )
      throw new Error('api-binding-batch-row');
    const operationIndexes: number[] = [];
    let previous = -1;
    for (let index = 0; index < count; index += 1) {
      const value = view.getUint32(at, true);
      at += 4;
      if (value >= operationCount || value <= previous) throw new Error('api-binding-batch-index');
      previous = value;
      operationIndexes.push(value);
    }
    rows.push(
      Object.freeze({ accepted: status === 0, operationIndexes: Object.freeze(operationIndexes) })
    );
  }
  if (at !== bytes.byteLength) throw new Error('api-binding-batch-trailing');
  return Object.freeze(rows);
}

export function scanApiBindingsNative(
  native: GraphNativePort,
  locator: string,
  source: string,
  operations: readonly ApiBindingOperation[]
): readonly number[] {
  const output: number[] = [];
  for (let offset = 0; offset < operations.length; offset += MAX_OPERATIONS_PER_CALL) {
    const chunk = operations.slice(offset, offset + MAX_OPERATIONS_PER_CALL);
    const response = executeImportCommand(
      native,
      packImportCommand(0, 39, [
        locator,
        source,
        chunk.length,
        ...chunk.flatMap(({ operationId, method, route }) => [operationId, method, route]),
      ])
    );
    if (
      response.byteLength < 8 ||
      Buffer.from(response.subarray(0, 4)).toString('ascii') !== 'AIB1'
    )
      throw new Error('api-binding-wire');
    const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
    const count = view.getUint32(4, true);
    if (count > chunk.length || response.byteLength !== 8 + count * 4)
      throw new Error('api-binding-count');
    let previous = -1;
    for (let index = 0; index < count; index++) {
      const matched = view.getUint32(8 + index * 4, true);
      if (matched >= chunk.length || matched <= previous) throw new Error('api-binding-index');
      output.push(offset + matched);
      previous = matched;
    }
  }
  return Object.freeze(output);
}

export interface ApiBindingProjectionRow {
  readonly title: string;
  readonly method: string;
  readonly route: string;
  readonly locator: string;
  readonly digest: {
    readonly algorithm: string;
    readonly value: string;
    readonly canonicalization?: string;
  };
}

export interface ApiBindingAdjudicationOperation extends ApiBindingOperation {
  readonly contractLocator: string;
}

export interface ApiBindingAdjudicationCandidate {
  readonly operationIndex: number;
  readonly sourceIndex: number;
}

export interface ApiBindingAdjudication {
  readonly matches: readonly { readonly operationIndex: number; readonly sourceIndex: number }[];
  readonly ambiguous: readonly {
    readonly operationIndex: number;
    readonly sourceIndexes: readonly number[];
  }[];
  readonly unbound: readonly number[];
}

/** Rust decides global uniqueness/ambiguity across all scanned source files. */
export function adjudicateApiBindingsNative(
  native: GraphNativePort,
  operations: readonly ApiBindingAdjudicationOperation[],
  sourceLocators: readonly string[],
  candidates: readonly ApiBindingAdjudicationCandidate[]
): ApiBindingAdjudication {
  if (
    operations.length > 50_000 ||
    sourceLocators.length > 100_000 ||
    candidates.length > 1_000_000
  )
    throw new Error('api-binding-adjudication-limit');
  const response = executeImportCommand(
    native,
    packImportCommand(0, 49, [
      operations.length,
      ...operations.flatMap(({ contractLocator, operationId, title, method, route }) => [
        contractLocator,
        operationId,
        title,
        method,
        route,
      ]),
      sourceLocators.length,
      ...sourceLocators,
      candidates.length,
      ...candidates.flatMap(({ operationIndex, sourceIndex }) => [operationIndex, sourceIndex]),
    ])
  );
  if (response.byteLength < 16 || Buffer.from(response.subarray(0, 4)).toString('ascii') !== 'AIA1')
    throw new Error('api-binding-adjudication-wire');
  const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
  let at = 4;
  const readCount = (maximum: number) => {
    if (at + 4 > response.byteLength) throw new Error('api-binding-adjudication-truncated');
    const value = view.getUint32(at, true);
    at += 4;
    if (value > maximum) throw new Error('api-binding-adjudication-limit');
    return value;
  };
  const matchCount = readCount(operations.length);
  const matches: { operationIndex: number; sourceIndex: number }[] = [];
  for (let index = 0; index < matchCount; index++) {
    if (at + 8 > response.byteLength) throw new Error('api-binding-adjudication-truncated');
    const operationIndex = view.getUint32(at, true);
    const sourceIndex = view.getUint32(at + 4, true);
    at += 8;
    if (operationIndex >= operations.length || sourceIndex >= sourceLocators.length)
      throw new Error('api-binding-adjudication-index');
    matches.push({ operationIndex, sourceIndex });
  }
  const ambiguousCount = readCount(operations.length);
  const ambiguous: { operationIndex: number; sourceIndexes: number[] }[] = [];
  for (let index = 0; index < ambiguousCount; index++) {
    if (at + 8 > response.byteLength) throw new Error('api-binding-adjudication-truncated');
    const operationIndex = view.getUint32(at, true);
    const sourceCount = view.getUint32(at + 4, true);
    at += 8;
    if (
      operationIndex >= operations.length ||
      sourceCount < 2 ||
      sourceCount > sourceLocators.length ||
      at + sourceCount * 4 > response.byteLength
    )
      throw new Error('api-binding-adjudication-index');
    const sourceIndexes: number[] = [];
    let previousSource = -1;
    for (let source = 0; source < sourceCount; source++) {
      const sourceIndex = view.getUint32(at, true);
      at += 4;
      if (sourceIndex >= sourceLocators.length || sourceIndex <= previousSource)
        throw new Error('api-binding-adjudication-index');
      previousSource = sourceIndex;
      sourceIndexes.push(sourceIndex);
    }
    ambiguous.push({ operationIndex, sourceIndexes });
  }
  const unboundCount = readCount(operations.length);
  const unbound: number[] = [];
  for (let index = 0; index < unboundCount; index++) {
    if (at + 4 > response.byteLength) throw new Error('api-binding-adjudication-truncated');
    const operationIndex = view.getUint32(at, true);
    at += 4;
    if (operationIndex >= operations.length) throw new Error('api-binding-adjudication-index');
    unbound.push(operationIndex);
  }
  if (at !== response.byteLength) throw new Error('api-binding-adjudication-trailing');
  const classified = new Set<number>();
  for (const index of [
    ...matches.map((row) => row.operationIndex),
    ...ambiguous.map((row) => row.operationIndex),
    ...unbound,
  ]) {
    if (classified.has(index)) throw new Error('api-binding-adjudication-duplicate-classification');
    classified.add(index);
  }
  if (classified.size !== operations.length) throw new Error('api-binding-adjudication-incomplete');
  return Object.freeze({
    matches: Object.freeze(matches.map((row) => Object.freeze(row))),
    ambiguous: Object.freeze(
      ambiguous.map((row) =>
        Object.freeze({
          operationIndex: row.operationIndex,
          sourceIndexes: Object.freeze(row.sourceIndexes),
        })
      )
    ),
    unbound: Object.freeze(unbound),
  });
}

export function projectApiBindingsNative(
  native: GraphNativePort,
  scope: unknown,
  providerId: string,
  providerVersion: string,
  rows: readonly ApiBindingProjectionRow[]
): NonNullable<import('../contracts/index.js').GraphFactBatch['nativeCompactBatch']> & {
  readonly sourceIndexes: readonly number[];
} {
  if (rows.length === 0 || rows.length > 50_000) throw new Error('api-binding-projection-limit');
  const scopeJson = canonicalizeGraphValue(scope);
  if (!scopeJson.accepted) throw new Error('api-binding-scope');
  const fields = rows.map((row) => {
    const digestJson = canonicalizeGraphValue(row.digest);
    if (!digestJson.accepted) throw new Error('api-binding-digest');
    return [
      row.title,
      row.method,
      row.route,
      row.locator,
      row.digest.algorithm,
      row.digest.value,
      digestJson.value,
    ];
  });
  const response = executeImportCommand(
    native,
    packImportCommand(0, 40, [
      scopeJson.value,
      providerId,
      providerVersion,
      rows.length,
      ...fields.flat(),
    ])
  );
  if (response.byteLength < 12 || Buffer.from(response.subarray(0, 4)).toString('ascii') !== 'AIP1')
    throw new Error('api-binding-projection-wire');
  const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
  const count = view.getUint32(4, true);
  if (count > rows.length) throw new Error('api-binding-projection-count');
  let at = 8;
  const factIds: string[] = [];
  const sourceIndexes: number[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let previousSourceIndex = -1;
  for (let index = 0; index < count; index++) {
    if (at + 8 > response.byteLength) throw new Error('api-binding-projection-truncated');
    const sourceIndex = view.getUint32(at, true);
    at += 4;
    const length = view.getUint32(at, true);
    at += 4;
    if (
      sourceIndex >= rows.length ||
      sourceIndex <= previousSourceIndex ||
      length === 0 ||
      at + length > response.byteLength
    )
      throw new Error('api-binding-projection-truncated');
    const id = decoder.decode(response.subarray(at, at + length));
    at += length;
    if (
      id !== `fact:api-binding:${String(index).padStart(8, '0')}:${rows[sourceIndex]!.digest.value}`
    )
      throw new Error('api-binding-projection-identity');
    sourceIndexes.push(sourceIndex);
    factIds.push(id);
    previousSourceIndex = sourceIndex;
  }
  if (at + 4 > response.byteLength) throw new Error('api-binding-projection-truncated');
  const wireLength = view.getUint32(at, true);
  at += 4;
  if (at + wireLength !== response.byteLength || (count === 0) !== (wireLength === 0))
    throw new Error('api-binding-projection-length');
  const bytes = response.slice(at);
  if (
    bytes.byteLength > 16 * 1024 * 1024 ||
    (count > 0 && Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'WGF1')
  )
    throw new Error('api-binding-projection-facts');
  noteNativeSourceEdges('projected', providerId, count);
  return Object.freeze({
    bytes,
    factCount: count,
    factIds: Object.freeze(factIds),
    sourceIndexes: Object.freeze(sourceIndexes),
  });
}
