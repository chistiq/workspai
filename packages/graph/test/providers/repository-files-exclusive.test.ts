import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { runWithRustSourceFileProjectionFlag } from '../../src/application/rust-source-file-env.js';
import {
  GRAPH_STANDARD_STRUCTURAL_EXTRACTOR_PROFILE,
  type GraphFactBatch,
  type GraphProviderCollectionRequest,
} from '../../src/contracts/index.js';
import { createRepositoryFilesProvider } from '../../src/providers/repository-files.js';
import { createRepositoryFilesOracleProvider } from '../support/repository-files-oracle.js';
import { selectRepositoryInventoryNative } from '../../src/providers/repository-inventory-native.js';
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
function request(): GraphProviderCollectionRequest {
  const ext = [
    ...new Set([
      ...GRAPH_STANDARD_STRUCTURAL_EXTRACTOR_PROFILE.languages.flatMap((l) => l.extensions),
      '.clj',
      '.cljs',
      '.dart',
      '.fs',
      '.fsx',
      '.groovy',
      '.hs',
      '.lua',
      '.mlx',
      '.mlapp',
      '.p',
      '.scala',
      '.sol',
      '.zig',
      '.mex',
      '.mexw64',
      '.mex_123',
      '.mexΩ',
      '.mat',
      '.fig',
      '.zip',
      '.txt',
    ]),
  ];
  const names = [
    ...ext.map((e) => `src/A${e.toUpperCase()}`),
    ...Array.from({ length: 150 }, (_, i) => `more/${i}.ts`),
    'é/🎉.ts',
    'src/e\u0301.ts',
    'src/%41.ts',
    '.m',
    '.git/HEAD',
    'workspai.workspace-identity',
    'nested/.git/HEAD',
  ];
  return {
    scope: { kind: 'workspace', workspaceId: 'workspace:repository-files-native' },
    observedAt: '2026-10-17T00:00:00Z',
    inputs: names.map((locator) => ({
      locator,
      mediaType: 'text/plain',
      byteLength: 1,
      digest: { algorithm: 'sha256', value: sha(locator), canonicalization: 'test-v1' },
    })),
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (b) => sha(b),
    }),
    readInput: async () => {
      throw new Error('inventory must not read');
    },
  };
}
it('matches the frozen inventory profile and canonical facts on both APIs without TS semantic work', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const req = request(),
    oracle = (await runWithRustSourceFileProjectionFlag(false, () =>
      createRepositoryFilesOracleProvider().collect(req)
    )) as GraphFactBatch;
  const identity = vi.fn(() => {
      throw new Error('TS identity rerun');
    }),
    provider = createRepositoryFilesProvider({ loadNative: async () => native });
  const actual = (await runWithRustSourceFileProjectionFlag(false, () =>
    provider.collect({ ...req, resolveIdentity: identity })
  )) as GraphFactBatch;
  expect(actual).toEqual(oracle);
  expect(identity).not.toHaveBeenCalled();
  expect(Object.isFrozen(req.scope)).toBe(false);
  const batches: GraphFactBatch[] = [];
  for await (const b of provider.partitionStream!({
    ...req,
    resolveIdentity: identity,
    consumeSourceFileNativeCompact: true,
  }))
    batches.push(b);
  expect(batches[0]!.nativeCompactBatch).toBeUndefined();
  expect(batches[0]!.facts).toHaveLength(0);
  expect(batches[0]!.coverage).toEqual(oracle.coverage);
  expect(batches[0]!.unsupportedZones).toEqual(oracle.unsupportedZones);
  const rows: string[] = [];
  for (const b of batches.slice(1)) {
    expect(b.facts).toHaveLength(0);
    expect(b.nativeCompactBatch?.factCount).toBe(1);
    const c = native.canonicalizeFactBatch!(b.nativeCompactBatch!.bytes);
    expect(c.status).toBe('complete');
    rows.push(...c.canonical!);
  }
  const expected: string[] = [];
  for (let at = 0; at < oracle.facts.length; at += 128)
    expected.push(
      ...native.canonicalizeFactBatch!(
        encodeCompactFactBatch(oracle.facts.slice(at, at + 128))!.bytes
      ).canonical!
    );
  expect(rows.sort()).toEqual(expected.sort());
});
it('rejects missing native, forged flags/counts/order and broken UTF-8 in inventory responses', async () => {
  await expect(
    createRepositoryFilesProvider({ loadNative: async () => undefined }).collect(request())
  ).rejects.toThrow('source-file-native-encode-unavailable');
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const bytes = Buffer.alloc(28);
  bytes.write('RFI1');
  bytes.writeUInt32LE(1, 4);
  bytes.writeUInt32LE(1, 8);
  bytes.writeUInt32LE(1, 12);
  bytes.writeUInt32LE(0, 16);
  bytes.writeUInt32LE(2, 20);
  const port = { ...native, sourcePipelineCommand: () => ({ status: 'complete' as const, bytes }) };
  expect(() => selectRepositoryInventoryNative(port, ['a.ts'])).toThrow('repository-inventory-row');
  bytes.writeUInt32LE(3, 20);
  bytes.writeUInt32LE(0, 8);
  expect(() => selectRepositoryInventoryNative(port, ['a.ts'])).toThrow(
    'repository-inventory-count'
  );
  bytes.writeUInt32LE(1, 8);
  bytes.writeUInt32LE(1, 16);
  expect(() => selectRepositoryInventoryNative(port, ['a.ts'])).toThrow('repository-inventory-row');
});
