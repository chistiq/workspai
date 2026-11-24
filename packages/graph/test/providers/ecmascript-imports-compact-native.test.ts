import { createEcmascriptImportsOracleProvider } from '../support/ecmascript-imports-oracle.js';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { createEcmaScriptImportsProvider } from '../../src/providers/ecmascript-imports.js';
import { SharedMatrixSourceAnalysisSession } from '../../src/providers/shared-matrix-source-analysis.js';
import {
  decodeEcmascriptImportsCompactResponse,
  decodeEcmascriptImportsScanResponse,
  openEcmascriptImportSession,
  scanEcmascriptImportsNative,
  projectEcmascriptImportsCompactNative,
} from '../../src/providers/ecmascript-imports-compact-native.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';

const scope = { kind: 'project' as const, projectIds: ['esm-native'] as [string] };
const contents = {
  'src/main.ts': `import './dep.js';\nimport '@scope/pkg';\nimport 'node:fs';\nimport './missing';\nimport '/unsafe';\nimport 'bad/%2e%2e/name';\nimport 'pkg/café';\nimport 'data:text/plain,a..b';\nimport('dynamic-pkg');\nrequire(target);`,
  'src/dep.ts': 'export function dep() {}',
};
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
function request(): GraphProviderCollectionRequest {
  return {
    scope,
    observedAt: '2026-10-09T00:00:00Z',
    inputs: Object.entries(contents).map(([locator, source]) => ({
      locator,
      mediaType: 'text/typescript',
      byteLength: Buffer.byteLength(source),
      digest: { algorithm: 'sha256', value: sha(source) },
    })),
    readInput: async (input) =>
      new TextEncoder().encode(contents[input.locator as keyof typeof contents]),
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (bytes) => sha(bytes),
    }),
  };
}
it('projects ESM in Rust without host resolution/identity/fact shells and preserves canonical facts and quality', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.canonicalizeFactBatch) throw new Error('missing native');
  const release = vi.fn((handle: number) => native.releaseSourcePipelineSession!(handle));
  const command = vi.fn(native.sourcePipelineCommand!);
  const port = { ...native, sourcePipelineCommand: command, releaseSourcePipelineSession: release };
  const provider = createEcmaScriptImportsProvider({ loadNative: async () => port });
  const legacy = (await createEcmascriptImportsOracleProvider().collect(
    request()
  )) as GraphFactBatch;
  const shared = new SharedMatrixSourceAnalysisSession();
  const req = request();
  for (const input of req.inputs) {
    await shared.readStrictUtf8Text(req, input, { maxBytes: 4 * 1024 * 1024 });
    shared.rememberModuleSpecifiers(
      input,
      input.locator === 'src/main.ts'
        ? [
            './dep.js',
            '@scope/pkg',
            'node:fs',
            './missing',
            '/unsafe',
            'bad/%2e%2e/name',
            'pkg/café',
            'data:text/plain,a..b',
            'dynamic-pkg',
          ]
        : [],
      input.locator === 'src/main.ts'
    );
  }
  const mask = vi.spyOn(shared, 'matrixStructuralCodeView');
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS identity executed');
  });
  const batches: GraphFactBatch[] = [];
  if (!provider.partitionStream) throw new Error('missing stream');
  for await (const batch of provider.partitionStream({
    ...req,
    sharedSourceAnalysis: shared,
    consumeObservedEdgeNativeCompact: true,
    resolveIdentity,
  }))
    batches.push(batch);
  expect(resolveIdentity).not.toHaveBeenCalled();
  expect(mask).not.toHaveBeenCalled();
  expect(
    command.mock.calls.filter(
      ([wire]) =>
        new DataView(wire.buffer, wire.byteOffset, wire.byteLength).getUint32(8, true) === 8
    )
  ).toHaveLength(0);
  expect(release).toHaveBeenCalledTimes(1);
  expect(batches.every((b) => b.facts.length === 0)).toBe(true);
  const canonical = batches
    .flatMap((b) =>
      b.nativeCompactBatch
        ? native.canonicalizeFactBatch!(b.nativeCompactBatch.bytes).canonical
        : []
    )
    .sort();
  const expected = native.canonicalizeFactBatch(encodeCompactFactBatch(legacy.facts)!.bytes);
  expect(canonical).toEqual([...expected.canonical].sort());
  expect(batches.flatMap((b) => b.unknownZones)).toEqual(legacy.unknownZones);
  shared.release();
});
it('keeps 4100 imports and immutable chunk membership; enforces budget and closes cancelled streams', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const req = request(),
    input = req.inputs[0]!;
  const handle = openEcmascriptImportSession(
    native,
    req.inputs.map((i) => i.locator)
  );
  try {
    expect(() =>
      scanEcmascriptImportsNative(
        native,
        handle,
        '`x${'.repeat(4100) + 'call()' + '}`'.repeat(4100)
      )
    ).toThrow();
    expect(scanEcmascriptImportsNative(native, handle, "import 'valid';").specifiers).toEqual([
      'valid',
    ]);
    const specs = Array.from({ length: 4100 }, (_, i) => `pkg-${i}`);
    const result = projectEcmascriptImportsCompactNative(native, handle, {
      input,
      inputIndex: 0,
      scope,
      providerId: 'workspai.graph.provider.ecmascript-imports',
      providerVersion: '0.1.0-candidate',
      remaining: 500000,
      specifiers: specs,
    });
    expect(result.factCount).toBe(4100);
    expect(result.chunks).toHaveLength(33);
    const limited = projectEcmascriptImportsCompactNative(native, handle, {
      input,
      inputIndex: 0,
      scope,
      providerId: 'workspai.graph.provider.ecmascript-imports',
      providerVersion: '0.1.0-candidate',
      remaining: 1,
      specifiers: specs,
    });
    expect(limited.truncated).toBe(true);
    expect(limited.factCount).toBe(1);
  } finally {
    native.releaseSourcePipelineSession?.(handle);
  }
  const release = vi.fn((handle: number) => native.releaseSourcePipelineSession!(handle));
  const port = { ...native, releaseSourcePipelineSession: release };
  const iterator = createEcmaScriptImportsProvider({ loadNative: async () => port })
    .partitionStream!({ ...req, consumeObservedEdgeNativeCompact: true });
  const iter = iterator[Symbol.asyncIterator]();
  await iter.next();
  await iter.return?.();
  expect(release).toHaveBeenCalledTimes(1);
});
it('rejects malformed response counts/flags/trailing and unavailable native without legacy rerun', async () => {
  const empty = Buffer.alloc(24);
  empty.write('EIP1');
  expect(decodeEcmascriptImportsCompactResponse(empty).factCount).toBe(0);
  const failed = Buffer.from(empty);
  failed.writeUInt32LE(2, 12);
  expect(decodeEcmascriptImportsCompactResponse(failed).identityFailed).toBe(true);
  failed.writeUInt32LE(4, 12);
  expect(() => decodeEcmascriptImportsCompactResponse(failed)).toThrow('count');
  for (const at of [4, 8, 12, 16, 20]) {
    const bad = Buffer.from(empty);
    bad.writeUInt32LE(0xffffffff, at);
    expect(() => decodeEcmascriptImportsCompactResponse(bad)).toThrow();
  }
  expect(() =>
    decodeEcmascriptImportsCompactResponse(Buffer.concat([empty, Buffer.from([0])]))
  ).toThrow('trailing');
  const provider = createEcmaScriptImportsProvider({ loadNative: async () => undefined });
  const iterator = provider.partitionStream!({
    ...request(),
    consumeObservedEdgeNativeCompact: true,
  });
  await expect(iterator[Symbol.asyncIterator]().next()).rejects.toThrow('unavailable');
});

it('uses only the Rust scanner when shared IR is missing and rejects malformed scan responses', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.canonicalizeFactBatch) throw new Error('missing native');
  const provider = createEcmaScriptImportsProvider({ loadNative: async () => native });
  const req = request(),
    shared = new SharedMatrixSourceAnalysisSession();
  const legacy = (await createEcmascriptImportsOracleProvider().collect(req)) as GraphFactBatch;
  const mask = vi.spyOn(shared, 'matrixStructuralCodeView').mockImplementation(() => {
    throw new Error('TS mask rerun');
  });
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS identity rerun');
  });
  const batches: GraphFactBatch[] = [];
  try {
    for await (const batch of provider.partitionStream!({
      ...req,
      sharedSourceAnalysis: shared,
      consumeObservedEdgeNativeCompact: true,
      resolveIdentity,
    }))
      batches.push(batch);
    expect(mask).not.toHaveBeenCalled();
    expect(resolveIdentity).not.toHaveBeenCalled();
    expect(batches.every((b) => b.status === 'complete' && b.facts.length === 0)).toBe(true);
    const actual = batches
      .flatMap((b) =>
        b.nativeCompactBatch
          ? native.canonicalizeFactBatch!(b.nativeCompactBatch.bytes).canonical
          : []
      )
      .sort();
    expect(actual).toEqual(
      [
        ...native.canonicalizeFactBatch(encodeCompactFactBatch(legacy.facts)!.bytes).canonical,
      ].sort()
    );
    expect(batches.flatMap((b) => b.unknownZones)).toEqual(legacy.unknownZones);
  } finally {
    shared.release();
  }
  const empty = Buffer.alloc(12);
  empty.write('EIS1');
  expect(decodeEcmascriptImportsScanResponse(empty).specifiers).toEqual([]);
  const bad = Buffer.from(empty);
  bad.writeUInt32LE(2, 4);
  expect(() => decodeEcmascriptImportsScanResponse(bad)).toThrow('count');
  expect(() =>
    decodeEcmascriptImportsScanResponse(Buffer.concat([empty, Buffer.from([0])]))
  ).toThrow('trailing');
});

it('preserves earlier valid facts and failed-input evidence when a later module identity rejects', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.canonicalizeFactBatch) throw new Error('missing native');
  const provider = createEcmaScriptImportsProvider({ loadNative: async () => native });
  const source = "import 'aaa';\nimport '" + 'z'.repeat(4097) + "';\n";
  const input = {
    locator: 'src/partial.ts',
    mediaType: 'text/typescript',
    byteLength: Buffer.byteLength(source),
    digest: { algorithm: 'sha256' as const, value: sha(source) },
  };
  const req = {
    ...request(),
    inputs: [input],
    readInput: async () => new TextEncoder().encode(source),
  };
  const legacy = (await createEcmascriptImportsOracleProvider().collect(req)) as GraphFactBatch;
  expect(legacy.status).toBe('partial');
  expect(legacy.facts).toHaveLength(1);
  const batches: GraphFactBatch[] = [];
  for await (const batch of provider.partitionStream!({
    ...req,
    consumeObservedEdgeNativeCompact: true,
  }))
    batches.push(batch);
  const actual = batches
    .flatMap((b) =>
      b.nativeCompactBatch
        ? native.canonicalizeFactBatch!(b.nativeCompactBatch.bytes).canonical
        : []
    )
    .sort();
  expect(actual).toEqual(
    [...native.canonicalizeFactBatch(encodeCompactFactBatch(legacy.facts)!.bytes).canonical].sort()
  );
  expect(batches.flatMap((b) => b.unknownZones)).toEqual(legacy.unknownZones);
  expect(
    batches
      .slice(1)
      .flatMap((b) => b.processing)
      .map((p) => p.outcome)
  ).toEqual(['failed']);
});

it('materialized API uses the Rust scanner/resolver and matches the frozen oracle without TS identities', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const expected = (await createEcmascriptImportsOracleProvider().collect(
    request()
  )) as GraphFactBatch;
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS resolver rerun');
  });
  const actual = await createEcmaScriptImportsProvider({ loadNative: async () => native }).collect({
    ...request(),
    resolveIdentity,
  });
  expect(actual).toEqual(expected);
  expect(resolveIdentity).not.toHaveBeenCalled();
});
