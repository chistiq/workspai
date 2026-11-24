import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createSourceLanguageProvider } from '../../src/providers/source-language.js';
import { createSourceLanguageOracleProvider } from '../support/source-language-oracle.js';
import * as observed from '../../src/providers/observed-edge-fact.js';
import {
  detectSourceLanguageNative,
  decodeSourceLanguageResponse,
  projectSourceLanguageNative,
} from '../../src/providers/source-language-compact-native.js';
const scope = { kind: 'project' as const, projectIds: ['languages'] as [string] };
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
function request(): GraphProviderCollectionRequest {
  const extensions = [
    'c',
    'cc',
    'cjs',
    'cpp',
    'cxx',
    'cs',
    'cts',
    'ex',
    'exs',
    'go',
    'h',
    'hh',
    'hpp',
    'hxx',
    'java',
    'js',
    'jsx',
    'kt',
    'kts',
    'm',
    'mjs',
    'mm',
    'mts',
    'php',
    'py',
    'rb',
    'rs',
    'swift',
    'ts',
    'tsx',
  ];
  return {
    scope,
    observedAt: '2026-10-13T00:00:00Z',
    inputs: [
      ...extensions.map((e, i) => `src/${String(i).padStart(2, '0')}.${e.toUpperCase()}`),
      'a/répresentative.rs',
      'src/.rs',
      'README.md',
      'src/later.rs',
    ].map((locator) => ({
      locator,
      mediaType: 'text/plain',
      byteLength: 0,
      digest: { algorithm: 'sha256', value: sha(locator) },
    })),
    readInput: async () => {
      throw new Error('inventory must not read');
    },
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (bytes) => sha(bytes),
    }),
  };
}
it('classifies, selects representatives and projects one Rust batch without host classifier/identity/fact shells', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.canonicalizeFactBatch) throw new Error('missing native');
  const command = vi.fn(native.sourcePipelineCommand!);
  const provider = createSourceLanguageProvider({
    loadNative: async () => ({ ...native, sourcePipelineCommand: command }),
  });
  const legacy = (await createSourceLanguageOracleProvider().collect(request())) as GraphFactBatch;
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS identity rerun');
  });
  const classifier = vi.spyOn(observed, 'extensionOf').mockImplementation(() => {
    throw new Error('TS classifier rerun');
  });
  const batches: GraphFactBatch[] = [];
  try {
    for await (const batch of provider.partitionStream!({
      ...request(),
      consumeObservedEdgeNativeCompact: true,
      resolveIdentity,
    }))
      batches.push(batch);
  } finally {
    classifier.mockRestore();
  }
  expect(command).toHaveBeenCalledTimes(1);
  expect(resolveIdentity).not.toHaveBeenCalled();
  expect(batches).toHaveLength(legacy.facts.length + 1);
  const receipt = batches[0]!;
  expect(receipt.nativeCompactBatch).toBeUndefined();
  const batch = batches[1]!;
  expect(batch.facts).toHaveLength(0);
  expect(
    batches
      .slice(1)
      .every(
        (batch) =>
          batch.nativeCompactBatch?.factCount === 1 &&
          batch.inputs.length === 1 &&
          batch.processing.length === 1
      )
  ).toBe(true);
  const expected = native.canonicalizeFactBatch(encodeCompactFactBatch(legacy.facts)!.bytes);
  const actual = batches
    .slice(1)
    .flatMap((batch) => native.canonicalizeFactBatch!(batch.nativeCompactBatch!.bytes).canonical);
  expect([...actual].sort()).toEqual([...expected.canonical].sort());
  expect(receipt.processing).toEqual(legacy.processing);
  expect(receipt.inputs).toEqual(legacy.inputs);
  expect(receipt.coverage).toEqual(legacy.coverage);
  expect(batch.unknownZones).toEqual(legacy.unknownZones);
  expect(batch.status).toBe(legacy.status);
});
it('preserves collect and empty inventories, fails unavailable/cancelled consumers without fallback', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const provider = createSourceLanguageProvider({ loadNative: async () => native });
  const collected = (await provider.collect({
    ...request(),
    consumeObservedEdgeNativeCompact: true,
  })) as GraphFactBatch;
  expect(collected.facts.length).toBeGreaterThan(0);
  expect(collected.nativeCompactBatch).toBeUndefined();
  const rows = [];
  for await (const b of provider.partitionStream!({
    ...request(),
    inputs: [],
    consumeObservedEdgeNativeCompact: true,
  }))
    rows.push(b);
  expect(rows[0]!.nativeCompactBatch).toBeUndefined();
  expect(rows[0]!.coverage[0]!.observed).toBe(0);
  const unavailable = createSourceLanguageProvider({ loadNative: async () => undefined })
    .partitionStream!({
    ...request(),
    consumeObservedEdgeNativeCompact: true,
  })[Symbol.asyncIterator]();
  await expect(unavailable.next()).rejects.toThrow('source-language-native-unavailable');
  const cancelled = provider.partitionStream!({
    ...request(),
    consumeObservedEdgeNativeCompact: true,
    signal: AbortSignal.abort(),
  })[Symbol.asyncIterator]();
  await expect(cancelled.next()).rejects.toThrow('cancelled');
});
it('rejects malformed selection, empty positive projection, duplicate IDs, UTF-8 and unbounded input count', async () => {
  const empty = Buffer.alloc(12);
  empty.write('SLP2');
  expect(decodeSourceLanguageResponse(empty, 0).indices).toEqual([]);
  expect(() => decodeSourceLanguageResponse(Buffer.concat([empty, Buffer.from([0])]), 0)).toThrow();
  const count = Buffer.from(empty);
  count.writeUInt32LE(1, 4);
  expect(() => decodeSourceLanguageResponse(count, 1)).toThrow();
  const frame = (indices: number[], ids: Uint8Array[]) => {
    const header = Buffer.alloc(12);
    header.write('SLP2');
    header.writeUInt32LE(indices.length, 4);
    header.writeUInt32LE(ids.length, 8);
    const word = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    return Buffer.concat([
      header,
      ...indices.map(word),
      ...ids.flatMap((id, index) => [
        word(indices[index] ?? 0),
        word(id.length),
        id,
        word(12),
        Buffer.alloc(12),
      ]),
    ]);
  };
  for (const bad of [
    frame([0, 0], [Buffer.from('a')]),
    frame([2], [Buffer.from('a')]),
    frame([0, 1], [Buffer.from('a'), Buffer.from('a')]),
    frame([0], [Buffer.from([0xff])]),
  ])
    expect(() => decodeSourceLanguageResponse(bad, 2)).toThrow();
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const result = projectSourceLanguageNative(native, {
    scope,
    providerId: 'p',
    providerVersion: '1',
    inputs: request().inputs,
  });
  expect(result.chunks.length).toBeGreaterThan(0);
  expect(() => decodeSourceLanguageResponse(empty, Infinity)).toThrow();
  const tooMany = new Array(100001).fill(request().inputs[0]!);
  expect(() =>
    projectSourceLanguageNative(native, {
      scope,
      providerId: 'p',
      providerVersion: '1',
      inputs: tooMany,
    })
  ).toThrow('source-language-input-budget');
});

it('materializes only the Rust result and does not execute TS classification, identity or projection', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const oracle = (await createSourceLanguageOracleProvider().collect(request())) as GraphFactBatch;
  const provider = createSourceLanguageProvider({ loadNative: async () => native });
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS identity rerun');
  });
  const classifier = vi.spyOn(observed, 'extensionOf').mockImplementation(() => {
    throw new Error('TS classifier rerun');
  });
  const projector = vi.spyOn(observed, 'createObservedEdgeFact').mockImplementation(() => {
    throw new Error('TS projection rerun');
  });
  try {
    const actual = (await provider.collect({ ...request(), resolveIdentity })) as GraphFactBatch;
    expect(actual).toEqual(oracle);
    expect(resolveIdentity).not.toHaveBeenCalled();
    const detection = await provider.detect({
      availableInputs: ['a.RS'],
      scopeKind: 'project',
      networkAllowed: false,
    });
    expect(detection).toMatchObject({ status: 'applicable' });
    expect(detectSourceLanguageNative(native, ['.rs', 'README.md'])).toBe(false);
    expect(detectSourceLanguageNative(native, [])).toBe(false);
    expect(Object.isFrozen(actual.facts[0])).toBe(true);
  } finally {
    classifier.mockRestore();
    projector.mockRestore();
  }
});
it('fails closed for rejected or unavailable Rust materialization', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const provider = createSourceLanguageProvider({
    loadNative: async () => ({
      ...native,
      canonicalizeFactBatch: () => ({ status: 'rejected', canonical: [] }),
    }),
  });
  await expect(provider.collect(request())).rejects.toThrow('native-materialization-rejected');
  await expect(
    createSourceLanguageProvider({ loadNative: async () => undefined }).collect(request())
  ).rejects.toThrow('source-language-native-unavailable');
  expect(() =>
    detectSourceLanguageNative(
      {
        ...native,
        sourcePipelineCommand: () => ({
          status: 'complete',
          bytes: new Uint8Array([83, 76, 68, 49, 2]),
        }),
      },
      ['a.rs']
    )
  ).toThrow('source-language-detection-wire');
});
