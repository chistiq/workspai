import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createBuildTopologyProvider } from '../../src/providers/build-topology.js';
import { createBuildTopologyOracleProvider } from '../support/build-topology-oracle.js';
import {
  decodeBuildDocument,
  selectBuildInputsNative,
} from '../../src/providers/build-topology-native.js';
import {
  packImportCommand,
  executeImportCommand,
} from '../../src/providers/ecmascript-imports-compact-native.js';
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
function request(contents: Record<string, string | Uint8Array>): GraphProviderCollectionRequest {
  return {
    scope: { kind: 'project', projectIds: ['build'] },
    observedAt: '2026-10-17T00:00:00Z',
    inputs: Object.entries(contents).map(([locator, s]) => ({
      locator,
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(s),
      digest: { algorithm: 'sha256', value: sha(s) },
    })),
    readInput: async (input) => Buffer.from(contents[input.locator]!),
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (b) => sha(b),
    }),
  };
}
const cases: { name: string; contents: Record<string, string | Uint8Array> }[] = [
  {
    name: 'Bazel nested comments, strings, duplicate deps and dynamic',
    contents: {
      'pkg/BUILD':
        '# (\ncc_library(\nname="core.lib",\ndeps=[":local","//api:shared",":local"],\ndoc="""((\"\"\"\n)\ncc_binary(name="app",deps=select(DEPS))\n',
      'README.md': 'not build',
    },
  },
  {
    name: 'CMake forward targets, Unicode ICU order and UTF-16 dependencies',
    contents: {
      'CMakeLists.txt':
        'target_link_libraries(é PUBLIC "core lib" 😀 Z a)\nadd_library(Z src.cc)\nadd_library(é src.cc)\nadd_library(e src.cc)\nadd_library(${DYN} dyn.cc)\n',
      'empty.cmake': '',
    },
  },
  {
    name: 'unbalanced and malformed UTF-8',
    contents: {
      'bad/BUILD': 'cc_library(name="broken"',
      'broken.cmake': new Uint8Array([0xff]),
      'good/BUILD': 'cc_binary(name="ok")',
    },
  },
  {
    name: 'page across compact chunks',
    contents: {
      BUILD: Array.from(
        { length: 150 },
        (_, i) => `cc_library(name="lib.${i}",deps=[":dep"])`
      ).join('\n'),
    },
  },
];
it.each(cases)(
  'matches independent oracle and forbids TS identities: $name',
  async ({ contents }) => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('missing native');
    const req = request(contents);
    const oracle = (await createBuildTopologyOracleProvider().collect(req)) as GraphFactBatch;
    const resolveIdentity = vi.fn(() => {
      throw new Error('TS identity rerun');
    });
    const provider = createBuildTopologyProvider({ loadNative: async () => native });
    const actual = (await provider.collect({ ...req, resolveIdentity })) as GraphFactBatch;
    expect(actual.facts).toEqual(oracle.facts);
    expect(actual.status).toBe(oracle.status);
    expect(actual.inputs).toEqual(oracle.inputs);
    expect(actual.coverage).toEqual(oracle.coverage);
    expect(actual.processing).toEqual(oracle.processing);
    expect(actual.diagnostics).toEqual(oracle.diagnostics);
    expect(actual.unknownZones).toEqual(oracle.unknownZones);
    expect(resolveIdentity).not.toHaveBeenCalled();
    const batches: GraphFactBatch[] = [];
    for await (const batch of provider.partitionStream!({
      ...req,
      consumeObservedEdgeNativeCompact: true,
      resolveIdentity,
    }))
      batches.push(batch);
    expect(batches[0]!.facts).toHaveLength(0);
    expect(batches[0]!.nativeCompactBatch).toBeUndefined();
    const canonical: string[] = [];
    for (const b of batches.slice(1)) {
      expect(b.facts).toHaveLength(0);
      if (b.nativeCompactBatch) {
        expect(b.nativeCompactBatch.factCount).toBeLessThanOrEqual(128);
        const result = native.canonicalizeFactBatch!(b.nativeCompactBatch.bytes);
        expect(result.status).toBe('complete');
        canonical.push(...result.canonical!);
      }
    }
    const expected: string[] = [];
    for (let at = 0; at < oracle.facts.length; at += 128) {
      const result = encodeCompactFactBatch(oracle.facts.slice(at, at + 128));
      if (!result) throw new Error('oracle encode');
      const decoded = native.canonicalizeFactBatch!(result.bytes);
      expected.push(...decoded.canonical!);
    }
    expect(canonical).toEqual(expected);
  }
);
it('requires native even with borrowed metadata, and validates inventory ordering', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const provider = createBuildTopologyProvider({ loadNative: async () => undefined });
  await expect(provider.collect(request({ BUILD: '' }))).rejects.toThrow(
    'build-native-unavailable'
  );
  const bytes = Buffer.alloc(24);
  bytes.write('BSI1');
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(0, 8);
  bytes.writeUInt32LE(1, 12);
  bytes.writeUInt32LE(0, 16);
  bytes.writeUInt32LE(1, 20);
  expect(() =>
    selectBuildInputsNative(
      { ...native, sourcePipelineCommand: () => ({ status: 'complete', bytes }) },
      ['BUILD', 'x.cmake']
    )
  ).toThrow('build-inventory-index');
});
it('rejects malformed documents, forged permutations and context before projection', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 17, ['CMakeLists.txt', 'add_library(a x)\nadd_library(b y)'])
  );
  expect(decodeBuildDocument(bytes).names).toEqual(['cmake:a', 'cmake:b']);
  for (let n = 0; n < bytes.length; n++)
    expect(() => decodeBuildDocument(bytes.subarray(0, n))).toThrow();
  expect(() => decodeBuildDocument(new Uint8Array([...bytes, 0]))).toThrow(
    'build-document-trailing'
  );
  const context = [
    'CMakeLists.txt',
    '{"kind":"workspace"}',
    'p',
    '1',
    'sha256',
    'a'.repeat(64),
    '{"algorithm":"sha256","value":"' + 'a'.repeat(64) + '"}',
    0,
    500000,
  ] as const;
  expect(
    native.sourcePipelineCommand!(packImportCommand(0, 16, [bytes, 2, 0, 0, ...context])).status
  ).toBe('rejected');
  expect(
    native.sourcePipelineCommand!(packImportCommand(0, 16, [bytes, 1, 0, ...context])).status
  ).toBe('rejected');
  expect(
    native.sourcePipelineCommand!(packImportCommand(0, 16, [bytes, 2, 0, 2, ...context])).status
  ).toBe('rejected');
  expect(native.sourcePipelineCommand!(packImportCommand(1, 17, ['BUILD', ''])).status).toBe(
    'rejected'
  );
});
it('retains the admitted prefix and reports the remaining fact budget', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const req = request({ BUILD: 'cc_library(name="a",deps=[":b"])\ncc_binary(name="b")' });
  const { projectBuildTopologyNative } =
    await import('../../src/providers/build-topology-native.js');
  const result = projectBuildTopologyNative(
    native,
    'cc_library(name="a",deps=[":b"])\ncc_binary(name="b")',
    {
      input: req.inputs[0]!,
      inputIndex: 0,
      scope: req.scope,
      providerId: 'workspai.graph.provider.build-topology',
      providerVersion: '0.1.1-candidate',
      remaining: 2,
    }
  );
  expect(result.truncated).toBe(true);
  expect(result.factCount).toBe(2);
  expect(result.chunks).toHaveLength(1);
  const oracle = (await createBuildTopologyOracleProvider().collect(req)) as GraphFactBatch;
  const expected = native.canonicalizeFactBatch!(
    encodeCompactFactBatch(oracle.facts.slice(0, 2))!.bytes
  );
  const actual = native.canonicalizeFactBatch!(result.chunks[0]!.bytes);
  expect(actual.canonical).toEqual(expected.canonical);
});
it('uses the explicit request native port for every native-only inventory provider', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const { createStandardRepositoryProviders } = await import('../../src/providers/index.js');
  const command = vi.fn(() => {
    throw new Error('explicit-native-port');
  });
  const providers = createStandardRepositoryProviders({
    native: { ...native, sourcePipelineCommand: command },
  });
  for (const name of [
    'repository-files',
    'repository-surfaces',
    'build-topology',
    'language-imports',
    'source-entrypoints',
    'source-language',
    'documentation-surfaces',
    'architecture-decisions',
  ]) {
    const provider = providers.find((p) => p.manifest.id === `workspai.graph.provider.${name}`)!;
    await expect(
      Promise.resolve().then(() =>
        provider.detect({
          scopeKind: 'workspace',
          networkAllowed: false,
          availableInputs: ['BUILD', 'a.ts'],
        })
      )
    ).rejects.toThrow('explicit-native-port');
  }
  expect(command).toHaveBeenCalledTimes(8);
});
