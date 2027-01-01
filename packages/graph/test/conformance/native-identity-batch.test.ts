import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
  loadNodeBundledGraphNativePort,
} from '../../src/adapters/node/index.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import {
  decodeNativeIdentityBatch,
  packNativeIdentityBatch,
} from '../../src/conformance/native-identity-batch.js';
import {
  createProductOwnedNativeIdentityResolver,
  resolveGraphEntityIdentitySync,
} from '../../src/conformance/identity.js';
import { createStandardRepositoryProviders } from '../../src/providers/index.js';
import type { GraphEntityIdentityInput } from '../../src/contracts/index.js';

const scope: GraphEntityIdentityInput['scope'] = {
  kind: 'project',
  projectIds: ['identity-fixture'],
};
const digest = {
  algorithm: 'sha256' as const,
  digest: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
  digestSync: (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
};
const engine = () =>
  createNodeRustWasmGraphNativePort(
    new URL('../../dist/native/graph-engine.wasm', import.meta.url)
  );
const input = (
  locator: string,
  kind = 'symbol',
  caseSensitivity: 'sensitive' | 'insensitive' = 'sensitive'
): GraphEntityIdentityInput => ({
  namespace: 'workspai',
  kind,
  relativeLocator: locator,
  caseSensitivity,
  scope,
});

describe('Rust product identity batch', () => {
  it('matches the independent TS law over Unicode, opaque, URI and traversal boundaries', async () => {
    const native = await engine();
    const locators = [
      'a.ts',
      './src/a.ts:function:run',
      'src\\a.ts',
      'src//a.ts',
      '../a',
      'a/../b',
      '/root',
      'C:/root',
      'café.ts',
      'cafe\u0301.ts',
      '🎉.ts',
      '\uFEFFa.ts',
      '%2e%2e/a',
      '%252e%252e/a',
      '%ED%A0%80',
      '%q',
      '．．/a',
      'a／．．／b',
      'encoded/%2E%2E%2Fa',
      'targets/%2Froot',
      'a%2Fb',
      'a\0b',
      '.',
      '',
      'a'.repeat(4097),
    ];
    for (let i = 0; i < 12; i++) locators.push('%25'.repeat(i) + '2e');
    const inputs = locators.flatMap((s) =>
      ['file', 'module', 'symbol'].flatMap((kind) => [
        input(s, kind),
        input(s, kind, 'insensitive'),
      ])
    );
    const result = native.resolveIdentityBatch!(packNativeIdentityBatch(inputs));
    expect(result.status).toBe('complete');
    const rows = decodeNativeIdentityBatch(result.bytes!, inputs.length);
    for (const [i, row] of rows.entries()) {
      const oracle = resolveGraphEntityIdentitySync(inputs[i]!, digest);
      expect(row.status, JSON.stringify(inputs[i])).not.toBe('unsupported');
      expect(row.status === 'accepted', JSON.stringify(inputs[i])).toBe(oracle.accepted);
      if (row.status === 'accepted' && oracle.accepted) {
        expect(row.id, JSON.stringify(inputs[i])).toBe(oracle.value.reference.id);
        expect(row.normalizedLocator).toBe(oracle.value.normalizedLocator);
        expect(row.kind).toBe(oracle.value.reference.kind);
      }
    }
  });

  it('preserves namespace and kind normalization and ASCII control boundaries', async () => {
    const native = await engine();
    const inputs = ['WORKSPAI', 'Kit', 'wrong:namespace', 'é', 'a'.repeat(129)].flatMap(
      (namespace) =>
        ['SYMBOL', 'Kind', 'wrong:kind'].flatMap((kind) =>
          ['src/a.ts', 'src/a\tb', 'src/a\nb', '././x', 'targets/UPPER'].map((relativeLocator) => ({
            ...input(relativeLocator),
            namespace,
            kind,
          }))
        )
    );
    const reply = native.resolveIdentityBatch!(packNativeIdentityBatch(inputs));
    expect(reply.status).toBe('complete');
    const rows = decodeNativeIdentityBatch(reply.bytes!, inputs.length);
    for (const [i, row] of rows.entries()) {
      const expected = resolveGraphEntityIdentitySync(inputs[i]!, digest);
      expect(row.status === 'accepted', JSON.stringify(inputs[i])).toBe(expected.accepted);
      if (row.status === 'accepted' && expected.accepted) {
        expect(row.id).toBe(expected.value.reference.id);
        expect(row.normalizedLocator).toBe(expected.value.normalizedLocator);
      }
    }
  });

  it('coalesces duplicate consumers and detaches caller scope without a TS fallback', async () => {
    const native = await engine();
    const resolver = createProductOwnedNativeIdentityResolver(native);
    const mutableScope: GraphEntityIdentityInput['scope'] = {
      kind: 'project',
      projectIds: ['before'],
    };
    const first = { ...input('src/a.ts:fn:hello'), scope: mutableScope };
    const results = await resolver.resolve([first, first, input('İ.ts', 'file', 'insensitive')]);
    expect(results[0]).toBe(results[1]);
    expect(resolver.stats()).toMatchObject({
      nativeUniqueInputs: 2,
      nativeConsumers: 3,
      batchCalls: 1,
      typescriptFallbackConsumers: 0,
    });
    expect(Object.isFrozen(mutableScope)).toBe(false);
    mutableScope.projectIds[0] = 'after';
    expect(results[0]!.accepted && results[0]!.value.reference.scope).toEqual({
      kind: 'project',
      projectIds: ['before'],
    });
    const again = await resolver.resolve([first]);
    expect(again[0]).toBe(results[0]);
    expect(resolver.stats().batchCalls).toBe(1);
  });

  it('reuses Rust identities for scalar consumers without a second engine call or cross-scope hit', async () => {
    const native = await engine();
    let calls = 0;
    const resolver = createProductOwnedNativeIdentityResolver({
      resolveIdentityBatch: (wire) => {
        calls++;
        return native.resolveIdentityBatch!(wire);
      },
    });
    const first = input('src/shared.ts', 'file');
    const resolved = await resolver.resolveScalar(first);
    expect(resolver.lookup(first)).toBe(resolved);
    expect(resolver.lookup(first)).toBe(resolved);
    expect(calls).toBe(1);
    expect(
      resolver.lookup({ ...first, scope: { kind: 'project', projectIds: ['other'] } })
    ).toBeUndefined();
    expect(resolver.lookup({ ...first, kind: 'module' })).toBeUndefined();
    expect(resolver.lookup({ ...first, relativeLocator: 'src/other.ts' })).toBeUndefined();
    const separate = createProductOwnedNativeIdentityResolver(native);
    expect(separate.lookup(first)).toBeUndefined();
  });

  it('snapshots scalar native input and caller scope before the batch microtask runs', async () => {
    const native = await engine();
    const resolver = createProductOwnedNativeIdentityResolver(native);
    const borrowedScope: GraphEntityIdentityInput['scope'] = {
      kind: 'project',
      projectIds: ['before'],
    };
    const second = { ...input('src/before.ts'), scope: borrowedScope };
    const expected = resolveGraphEntityIdentitySync(second, digest);
    const work = resolver.resolveScalar(second);
    second.relativeLocator = 'src/after.ts';
    borrowedScope.projectIds[0] = 'after';
    const result = await work;
    expect(result.accepted && expected.accepted && result.value.reference.id).toBe(
      expected.accepted && expected.value.reference.id
    );
    expect(result.accepted && result.value.reference.scope).toEqual({
      kind: 'project',
      projectIds: ['before'],
    });
    expect(Object.isFrozen(borrowedScope)).toBe(false);
  });

  it('rejects malformed response and unavailable backend rather than accepting unknown identities', async () => {
    const native = await engine();
    const result = native.resolveIdentityBatch!(packNativeIdentityBatch([input('a.ts')]));
    expect(result.status).toBe('complete');
    const bytes = result.bytes!;
    const reserved = bytes.slice();
    reserved[12] = 1;
    expect(() => decodeNativeIdentityBatch(reserved, 1)).toThrow('native-identity-header');
    expect(() => decodeNativeIdentityBatch(bytes.slice(0, -1), 1)).toThrow();
    expect(() => decodeNativeIdentityBatch(Uint8Array.from([...bytes, 0]), 1)).toThrow(
      'native-identity-trailing'
    );
    expect(() => decodeNativeIdentityBatch(bytes, 2)).toThrow('native-identity-header');
    expect(() => packNativeIdentityBatch([input('\uD800')])).toThrow('native-identity-utf16');
    expect(() => createProductOwnedNativeIdentityResolver({})).toThrow(
      'native-identity-unavailable'
    );
  });

  it('preserves native cold/warm/edit/restart digests with compact projection and TS parity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspai-identity-lifecycle-'));
    let session = createGraphProductBuildSession();
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'package.json'), '{"name":"identity-lifecycle"}');
      writeFileSync(join(root, 'README.md'), '# identity lifecycle\n');
      writeFileSync(join(root, 'src/a.ts'), 'export function a() {}\n');
      writeFileSync(join(root, 'src/b.ts'), 'import {a} from "./a"; export function b() {a();}\n');
      const common = {
        root,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        rustStructuralSource: true,
        rustSourceEdgesNative: true,
        rustIdentityNative: true,
      };
      const cold = await buildNodeRepoGraph({ ...common, session });
      expect(cold.status).toBe('complete');
      expect(cold.nativeSnapshot?.factDigest).toBeTruthy();
      assertNativeSourcePipelineExecution(cold.metrics.nativeSourcePipeline);
      const warm = await buildNodeRepoGraph({ ...common, session });
      expect(warm.status).toBe('complete');
      expect(warm.nativeSnapshot?.factDigest).toEqual(cold.nativeSnapshot?.factDigest);
      writeFileSync(
        join(root, 'src/a.ts'),
        'export function a() {}\nexport function changed() {a();}\n'
      );
      const edited = await buildNodeRepoGraph({ ...common, session });
      expect(edited.status).toBe('complete');
      expect(edited.nativeSnapshot?.factDigest).not.toEqual(cold.nativeSnapshot?.factDigest);
      await session.dispose?.();
      await disposeResidentSessions();
      session = createGraphProductBuildSession();
      const restarted = await buildNodeRepoGraph({ ...common, session });
      expect(restarted.status).toBe('complete');
      expect(restarted.nativeSnapshot?.factDigest).toEqual(edited.nativeSnapshot?.factDigest);
      await session.dispose?.();
      await disposeResidentSessions();
      const legacy = await buildNodeRepoGraph({ ...common, rustIdentityNative: false });
      expect(legacy.status).toBe('complete');
      expect(legacy.nativeSnapshot?.factDigest).toEqual(edited.nativeSnapshot?.factDigest);
    } finally {
      await session.dispose?.();
      await disposeResidentSessions();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps file/symbol identity inside SP1 without dispatching the standalone identity batch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspai-identity-product-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'package.json'), '{"name":"identity-product"}');
      writeFileSync(join(root, 'README.md'), '# identity\n');
      for (let f = 0; f < 3; f++)
        writeFileSync(
          join(root, `src/f${f}.ts`),
          Array.from({ length: 400 }, (_, i) => `export function name${i}() {}\n`).join('')
        );
      let typescriptSymbolCalls = 0;
      let typescriptFileCalls = 0;
      const providers = createStandardRepositoryProviders({
        loadNative: loadNodeBundledGraphNativePort,
      }).map((provider) => {
        if (
          provider.manifest.id !== 'workspai.graph.provider.source-declarations' ||
          !provider.partitionStream
        )
          return provider;
        const stream = provider.partitionStream;
        return {
          ...provider,
          partitionStream: (request: Parameters<typeof stream>[0]) =>
            stream({
              ...request,
              resolveIdentitySync: request.resolveIdentitySync
                ? (value) => {
                    if (value.kind === 'symbol') typescriptSymbolCalls++;
                    if (value.kind === 'file') typescriptFileCalls++;
                    return request.resolveIdentitySync!(value);
                  }
                : undefined,
              resolveIdentity: async (value) => {
                if (value.kind === 'symbol') typescriptSymbolCalls++;
                if (value.kind === 'file') typescriptFileCalls++;
                return request.resolveIdentity(value);
              },
            }),
        };
      });
      const common = {
        providers,
        root,
        rustStructuralSource: true,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
      };
      const off = await buildNodeRepoGraph({ ...common, rustIdentityNative: false });
      expect(typescriptSymbolCalls).toBe(0);
      assertNativeSourcePipelineExecution(off.metrics.nativeSourcePipeline);
      expect(typescriptFileCalls).toBe(0);
      typescriptSymbolCalls = 0;
      typescriptFileCalls = 0;
      await disposeResidentSessions();
      const on = await buildNodeRepoGraph({ ...common, rustIdentityNative: true });
      expect(typescriptSymbolCalls).toBe(0);
      expect(typescriptFileCalls).toBe(0);
      expect(on.status).toBe(off.status);
      expect(on.nativeSnapshot?.factDigest).toBeTruthy();
      expect(on.nativeSnapshot?.factDigest).toEqual(off.nativeSnapshot?.factDigest);
      assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
      expect(on.metrics.nativeIdentity).toMatchObject({
        nativeUniqueInputs: 0,
        typescriptFallbackConsumers: 0,
        batchCalls: 0,
      });
    } finally {
      await disposeResidentSessions();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
