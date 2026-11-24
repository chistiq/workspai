import type { GraphFactBatch } from '../../src/contracts/index.js';
import { expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import {
  projectRepositoryRoutesCompactNative,
  decodeRepositoryRoutesCompactResponse,
} from '../../src/providers/repository-routes-compact-native.js';
import { createRepositoryRoutesProvider } from '../../src/providers/repository-routes.js';
import { runWithRustRepositoryRoutesFlag } from '../../src/application/rust-repository-routes-env.js';

it('projects routes to compact without invoking host identity or fact projection', async () => {
  const native = await loadNodeBundledGraphNativePort();
  expect(native?.sourcePipelineCommand).toBeTypeOf('function');
  if (!native) throw new Error('missing native');
  const source = "import express from 'express'; const app=express(); app.get('/café',h);";
  const input = {
    mediaType: 'text/typescript',
    byteLength: Buffer.byteLength(source),
    locator: 'src/routes.ts',
    digest: { algorithm: 'sha256' as const, value: 'a'.repeat(64) },
  };
  const scope = { kind: 'project' as const, projectIds: ['demo'] as [string, ...string[]] };
  const projected = projectRepositoryRoutesCompactNative(native, {
    source,
    extension: '.ts',
    input,
    scope,
    providerId: 'workspai.graph.provider.repository-routes',
    providerVersion: '0.1.0-candidate',
    inputIndex: 0,
    remaining: 100000,
  });
  expect(projected.factCount).toBe(1);
  expect(projected.factIds).toHaveLength(1);
  expect(Buffer.from(projected.bytes.subarray(0, 4)).toString()).toBe('WGF1');
  const provider = createRepositoryRoutesProvider({ native });
  const batches = await runWithRustRepositoryRoutesFlag(true, async () => {
    const out = [];
    if (!provider.partitionStream) throw new Error('missing stream');
    for await (const batch of provider.partitionStream({
      scope,
      inputs: [input],
      observedAt: '2026-10-05T00:00:00.000Z',
      consumeSourceFileNativeCompact: true,
      resolveIdentity: () => {
        throw new Error('TS identity must not execute');
      },
      readInput: async () => new TextEncoder().encode(source),
    }))
      out.push(batch);
    return out;
  });
  expect(batches).toHaveLength(3);
  expect(batches[1]?.facts).toEqual([]);
  expect(batches[1]?.nativeCompactBatch?.factCount).toBe(1);
});

it('rejects malformed counts, empty ids and trailing bytes', () => {
  const wire = Buffer.alloc(32);
  wire.write('RCP1');
  expect(decodeRepositoryRoutesCompactResponse(wire).factCount).toBe(0);
  const count = Buffer.from(wire);
  count.writeUInt32LE(0xffffffff, 24);
  expect(() => decodeRepositoryRoutesCompactResponse(count)).toThrow('count');
  const flags = Buffer.from(wire);
  flags.writeUInt32LE(2, 20);
  expect(() => decodeRepositoryRoutesCompactResponse(flags)).toThrow('count');
  expect(() =>
    decodeRepositoryRoutesCompactResponse(Buffer.concat([wire, Buffer.from([0])]))
  ).toThrow('length');
});

it('keeps all 8193 route facts across bounded compact chunks without TS compute', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const source = Array.from(
    { length: 8193 },
    (_, i) => `get "/r${String(i).padStart(5, '0')}", do: handler()`
  ).join('\n');
  const input = {
    locator: 'lib/routes.ex',
    mediaType: 'text/plain',
    byteLength: Buffer.byteLength(source),
    digest: { algorithm: 'sha256' as const, value: 'b'.repeat(64) },
  };
  const scope = { kind: 'project' as const, projectIds: ['demo'] as [string, ...string[]] };
  const result = projectRepositoryRoutesCompactNative(native, {
    source,
    extension: '.ex',
    input,
    scope,
    providerId: 'workspai.graph.provider.repository-routes',
    providerVersion: '0.1.0-candidate',
    inputIndex: 0,
    remaining: 100000,
  });
  expect(result.factCount).toBe(8193);
  expect(result.chunks.map((c) => c.factCount)).toEqual([8192, 1]);
  expect(result.truncated).toBe(0);
  const provider = createRepositoryRoutesProvider({ native });
  if (!provider.partitionStream) throw new Error('missing stream');
  const batches = [];
  for await (const batch of provider.partitionStream({
    scope,
    inputs: [input],
    observedAt: '2026-10-07T00:00:00.000Z',
    consumeSourceFileNativeCompact: true,
    resolveIdentity: () => {
      throw new Error('TS resolver executed');
    },
    readInput: async () => new TextEncoder().encode(source),
  }))
    batches.push(batch);
  expect(batches.slice(1).reduce((n, b) => n + (b.nativeCompactBatch?.factCount ?? 0), 0)).toBe(
    8193
  );
  expect(batches.at(-1)?.coverage).toEqual([
    { dimension: 'literal-route-inputs', observed: 1, expected: 0 },
  ]);
  const data = batches.filter((batch) => batch.nativeCompactBatch);
  expect(data).toHaveLength(2);
  expect(new Set(data.map((b) => b.batchId)).size).toBe(2);
}, 30000);

it('retains unreadable source evidence instead of turning an input read failure into complete', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const provider = createRepositoryRoutesProvider({ native });
  const batch = (await provider.collect({
    scope: { kind: 'project', projectIds: ['demo'] },
    inputs: [
      {
        locator: 'src/bad.ts',
        mediaType: 'text/typescript',
        byteLength: 1,
        digest: { algorithm: 'sha256', value: 'c'.repeat(64) },
      },
    ],
    observedAt: '2026-10-07T00:00:00.000Z',
    resolveIdentity: () => {
      throw new Error('TS identity executed');
    },
    readInput: async () => new Uint8Array([0xff]),
  })) as GraphFactBatch;
  expect(batch.status).toBe('partial');
  expect(batch.facts).toHaveLength(0);
  expect(batch.unknownZones[0]?.code).toBe('graph.route-source-unreadable');
});
