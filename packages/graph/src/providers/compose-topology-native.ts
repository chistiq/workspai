/** Bounded Compose transport. Rust owns YAML, dependencies, identity and facts. */
import { Buffer } from 'node:buffer';
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_WIRE_BYTES = 24 * 1024 * 1024;
const MAX_INPUTS = 10_000;
const MAX_FACTS = 250_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
interface Source {
  readonly input: GraphProviderInput;
  readonly inputIndex: number;
  readonly source: Uint8Array;
}
export interface ComposeProjection {
  readonly inputIndex: number;
  readonly error: string | null;
  readonly invalid: readonly string[];
  readonly unresolved: readonly (readonly [string, string])[];
  readonly compacts: readonly {
    readonly bytes: Uint8Array;
    readonly factIds: readonly string[];
    readonly factCount: number;
  }[];
}
class Reader {
  private at = 4;
  private readonly view: DataView;
  constructor(
    private readonly bytes: Uint8Array,
    magic: string
  ) {
    if (
      bytes.byteLength < 8 ||
      bytes.byteLength > MAX_WIRE_BYTES ||
      Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== magic
    )
      throw new Error('compose-native-wire');
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  word() {
    if (this.at + 4 > this.bytes.byteLength) throw new Error('compose-native-truncated');
    const result = this.view.getUint32(this.at, true);
    this.at += 4;
    return result;
  }
  blob() {
    const length = this.word();
    if (length > this.bytes.byteLength - this.at) throw new Error('compose-native-bounds');
    const result = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return result;
  }
  text() {
    return utf8.decode(this.blob());
  }
  count(max: number) {
    const count = this.word();
    if (count > max || count > (this.bytes.byteLength - this.at) / 4)
      throw new Error('compose-native-count');
    return count;
  }
  done() {
    if (this.at !== this.bytes.byteLength) throw new Error('compose-native-trailing');
  }
}
function pack(magic: string, parts: readonly (number | Uint8Array | string)[]) {
  const encoded = parts.map((value) =>
    typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  );
  const size = encoded.reduce<number>(
    (total, value) => total + 4 + (typeof value === 'number' ? 0 : value.byteLength),
    4
  );
  if (size > MAX_WIRE_BYTES) throw new Error('compose-native-request-limit');
  const output = Buffer.allocUnsafe(size);
  output.write(magic, 0, 4, 'ascii');
  let at = 4;
  for (const value of encoded) {
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff)
        throw new Error('compose-native-index');
      output.writeUInt32LE(value, at);
      at += 4;
    } else {
      output.writeUInt32LE(value.byteLength, at);
      at += 4;
      output.set(value, at);
      at += value.byteLength;
    }
  }
  return output;
}
export function projectComposeRepositoryNative(
  native: GraphNativePort,
  sources: readonly Source[],
  context: {
    readonly scope: unknown;
    readonly providerId: string;
    readonly providerVersion: string;
    readonly remaining: number;
  }
): readonly ComposeProjection[] {
  if (sources.length > MAX_INPUTS) throw new Error('compose-native-input-count');
  let totalSource = 0;
  const indices = new Set<number>();
  for (const { inputIndex, source } of sources) {
    if (
      !Number.isSafeInteger(inputIndex) ||
      inputIndex < 0 ||
      inputIndex > 0xffffffff ||
      indices.has(inputIndex)
    )
      throw new Error('compose-native-input-index');
    indices.add(inputIndex);
    totalSource += source.byteLength;
    if (totalSource > MAX_SOURCE_BYTES) throw new Error('compose-native-source-limit');
  }
  if (
    !Number.isSafeInteger(context.remaining) ||
    context.remaining < 0 ||
    context.remaining > MAX_FACTS
  )
    throw new Error('compose-native-fact-limit');
  const scope = canonicalizeGraphValue(context.scope);
  if (!scope.accepted) throw new Error('compose-native-scope');
  const parts: (string | number | Uint8Array)[] = [sources.length];
  for (const { input, inputIndex, source } of sources) {
    const digest = canonicalizeGraphValue(input.digest);
    if (!digest.accepted) throw new Error('compose-native-digest');
    parts.push(
      inputIndex,
      input.locator,
      input.digest.algorithm,
      input.digest.value,
      digest.value,
      source
    );
  }
  const command = (mode: number, payload: Uint8Array) =>
    executeImportCommand(
      native,
      packImportCommand(0, 45, [
        mode,
        scope.value,
        context.providerId,
        context.providerVersion,
        payload,
        context.remaining,
      ])
    );
  const parsed = new Reader(command(0, pack('CPT1', parts)), 'CPO1');
  const keys = Array.from({ length: parsed.count(MAX_FACTS) }, () => parsed.text());
  if (new Set(keys).size !== keys.length) throw new Error('compose-native-key-duplicate');
  // Locale order is compatibility metadata only; no source or semantic plan is
  // interpreted in TS. Rust verifies a complete permutation before projection.
  keys.sort((left, right) => left.localeCompare(right));
  let rank = 0;
  const orderParts = keys.flatMap((key, index) => {
    if (index > 0 && keys[index - 1]!.localeCompare(key) !== 0) rank++;
    return [key, rank];
  });
  const opaquePlan = parsed.blob();
  parsed.done();
  const projected = new Reader(
    command(1, pack('CPP1', [opaquePlan, keys.length, ...orderParts])),
    'CPL2'
  );
  const count = projected.count(MAX_INPUTS);
  if (count !== sources.length) throw new Error('compose-native-result-count');
  const results: ComposeProjection[] = [];
  let totalFacts = 0;
  for (const source of sources) {
    const inputIndex = projected.word();
    if (inputIndex !== source.inputIndex) throw new Error('compose-native-result-index');
    const quality = JSON.parse(projected.text()) as Record<string, unknown>;
    if (
      typeof quality !== 'object' ||
      quality === null ||
      (quality.error !== null && typeof quality.error !== 'string') ||
      !Array.isArray(quality.invalid) ||
      !quality.invalid.every((value) => typeof value === 'string') ||
      !Array.isArray(quality.unresolved) ||
      !quality.unresolved.every(
        (value) =>
          Array.isArray(value) &&
          value.length === 2 &&
          value.every((part) => typeof part === 'string')
      )
    )
      throw new Error('compose-native-quality');
    const chunks = projected.count(Math.ceil(MAX_FACTS / 512));
    const compacts: NonNullable<ComposeProjection['compacts']>[number][] = [];
    let ordinal = 0;
    for (let chunkIndex = 0; chunkIndex < chunks; chunkIndex++) {
      const factCount = projected.count(512);
      totalFacts += factCount;
      if (totalFacts > context.remaining) throw new Error('compose-native-fact-limit');
      const factIds = Array.from({ length: factCount }, (_, index) => {
        const id = projected.text();
        if (
          id !==
          `fact:compose-topology:${String(inputIndex).padStart(8, '0')}:${String(ordinal + index).padStart(8, '0')}:${source.input.digest.value}`
        )
          throw new Error('compose-native-fact-id');
        return id;
      });
      const bytes = projected.blob().slice();
      if (
        (factCount === 0 && bytes.byteLength !== 0) ||
        (factCount > 0 &&
          (bytes.byteLength < 12 ||
            !['WGF1', 'WGF2'].includes(Buffer.from(bytes.subarray(0, 4)).toString('ascii'))))
      )
        throw new Error('compose-native-compact');
      if (factCount === 0) throw new Error('compose-native-empty-chunk');
      compacts.push(Object.freeze({ bytes, factCount, factIds: Object.freeze(factIds) }));
      ordinal += factCount;
    }
    results.push(
      Object.freeze({
        inputIndex,
        error: quality.error as string | null,
        invalid: Object.freeze(quality.invalid as string[]),
        unresolved: Object.freeze(quality.unresolved as [string, string][]),
        compacts: Object.freeze(compacts),
      })
    );
  }
  projected.done();
  return Object.freeze(results);
}
