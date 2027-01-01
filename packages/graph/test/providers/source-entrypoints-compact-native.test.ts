import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createSourceEntrypointsOracleProvider } from '../support/source-entrypoints-oracle.js';
import { createSourceEntrypointsProvider } from '../../src/providers/source-entrypoints.js';
import { SharedMatrixSourceAnalysisSession } from '../../src/providers/shared-matrix-source-analysis.js';
import { packImportCommand } from '../../src/providers/ecmascript-imports-compact-native.js';
import {
  projectSourceEntrypointNative,
  selectSourceEntrypointsNative,
} from '../../src/providers/source-entrypoints-compact-native.js';
const scope = { kind: 'project' as const, projectIds: ['entrypoints'] as [string] };
const contents: Record<string, string | Uint8Array> = {
  'src/shebang.ts': '#!/usr/bin/node\n',
  'src/main.rs': 'fn main() {}',
  'src/app.go': 'package main\nfunc main() {}',
  'src/app.cpp': 'int main() {}',
  'src/Main.java': 'public static void main() {}',
  'src/Program.cs': '',
  'src/app.cs': 'static async Task<int> Main() {}',
  'src/app.kt': 'fun main() {}',
  'src/app.swift': '@main struct App {}',
  'src/app.dart': 'void main() {}',
  'src/app.zig': 'pub fn main() {}',
  'src/app.fs': '[<EntryPoint>]',
  'src/app.scala': 'object X extends App',
  'src/app.ex': 'def start() do',
  'src/main.lua': '',
  'index.php': '',
  'bin/run.rb': '',
  'main.py': '',
  'binary.mlapp': Buffer.from([0xff]),
  'not-main.ts': 'export const x = 1;',
  'invalid.py': Buffer.from([0xff]),
  'café/main.rs': 'fn\u{feff}main() {}',
  'src/none.rs': 'fn\u{85}main() {}',
};
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function request(): GraphProviderCollectionRequest {
  return {
    scope,
    observedAt: '2026-10-13T00:00:00Z',
    inputs: Object.entries(contents).map(([locator, value]) => ({
      locator,
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(value),
      digest: { algorithm: 'sha256', value: sha(value) },
    })),
    readInput: async (input) => {
      if (input.locator.endsWith('.mlapp')) throw new Error('mlapp must not read');
      const value = contents[input.locator]!;
      return typeof value === 'string' ? Buffer.from(value) : value;
    },
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (bytes) => sha(bytes),
    }),
  };
}
it('preserves canonical entrypoints, provider-change lifecycle and UTF-8 quality without TS identity/fact trees', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.canonicalizeFactBatch) throw new Error('missing native');
  const provider = createSourceEntrypointsProvider({ loadNative: async () => native });
  const legacy = (await createSourceEntrypointsOracleProvider().collect(
    request()
  )) as GraphFactBatch;
  const shared = new SharedMatrixSourceAnalysisSession(),
    req = request(),
    readInput = vi.fn(req.readInput);
  const cached = { ...req, readInput, sharedSourceAnalysis: shared };
  // A latin1 matrix cache entry must never bypass strict entrypoint UTF-8.
  for (const input of req.inputs.filter((i) => !i.locator.endsWith('.mlapp')))
    await shared.readMatrixDecoded(cached, input, { maxBytes: 4 * 1024 * 1024 });
  readInput.mockClear();
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS identity rerun');
  });
  const batches: GraphFactBatch[] = [];
  try {
    for await (const batch of provider.partitionStream!({
      ...cached,
      consumeObservedEdgeNativeCompact: true,
      resolveIdentity,
    }))
      batches.push(batch);
    expect(readInput).not.toHaveBeenCalled();
    expect(resolveIdentity).not.toHaveBeenCalled();
    expect(batches.every((batch) => batch.facts.length === 0)).toBe(true);
    const expected = native.canonicalizeFactBatch(encodeCompactFactBatch(legacy.facts)!.bytes);
    const actual = batches.flatMap((batch) =>
      batch.nativeCompactBatch
        ? native.canonicalizeFactBatch!(batch.nativeCompactBatch.bytes).canonical
        : []
    );
    expect(expected.status).toBe('complete');
    expect(actual.sort()).toEqual([...expected.canonical].sort());
    expect(batches.flatMap((batch) => batch.unknownZones)).toEqual(legacy.unknownZones);
    expect(batches.flatMap((batch) => batch.diagnostics)).toEqual(legacy.diagnostics);
    const collected = (await provider.collect({
      ...cached,
      consumeObservedEdgeNativeCompact: true,
    })) as GraphFactBatch;
    expect(collected.facts.length).toBe(legacy.facts.length);
    expect(collected.status).toBe('partial');
  } finally {
    shared.release();
  }
});
it('fails closed for unavailable ports, malformed compact output and invalid ABI ordinals', async () => {
  await expect(
    createSourceEntrypointsProvider({ loadNative: async () => undefined }).partitionStream!({
      ...request(),
      consumeObservedEdgeNativeCompact: true,
    })
      [Symbol.asyncIterator]()
      .next()
  ).rejects.toThrow('entrypoint-native-unavailable');
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const c = {
    input: request().inputs[0]!,
    inputIndex: 0,
    scope,
    providerId: 'workspai.graph.provider.source-entrypoints',
    providerVersion: '0.1.0-candidate',
  };
  expect(() => projectSourceEntrypointNative(native, 'x'.repeat(4 * 1024 * 1024 + 1), c)).toThrow(
    'entrypoint-source-budget'
  );
  expect(() => projectSourceEntrypointNative(native, '', { ...c, inputIndex: 0.5 })).toThrow();
  expect(() => packImportCommand(0, 11.5, [])).toThrow();
  expect(() => packImportCommand(0, 6, [])).toThrow();
  expect(() =>
    projectSourceEntrypointNative(
      {
        ...native,
        sourcePipelineCommand: () => ({
          status: 'complete',
          bytes: Buffer.from('EIP1'),
          diagnostics: [],
        }),
      },
      '',
      c
    )
  ).toThrow();
});

it('materialized and non-compact streams also use Rust exclusively and preserve the frozen oracle', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const expected = (await createSourceEntrypointsOracleProvider().collect(
    request()
  )) as GraphFactBatch;
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS identity must not run');
  });
  const provider = createSourceEntrypointsProvider({ loadNative: async () => native });
  const actual = (await provider.collect({ ...request(), resolveIdentity })) as GraphFactBatch;
  expect(actual).toEqual(expected);
  expect(resolveIdentity).not.toHaveBeenCalled();
  expect(actual.facts.every(Object.isFrozen)).toBe(true);
  expect(
    selectSourceEntrypointsNative(native, ['README.md', 'dir/main.RS', 'app.MLAPP', '.rs'])
  ).toEqual([
    { index: 1, directArtifact: false },
    { index: 2, directArtifact: true },
  ]);
  expect(
    await provider.detect({
      availableInputs: ['app.MLAPP'],
      scopeKind: 'project',
      networkAllowed: false,
    })
  ).toMatchObject({ status: 'applicable' });
  const batches: GraphFactBatch[] = [];
  for await (const batch of provider.partitionStream!({ ...request(), resolveIdentity }))
    batches.push(batch);
  expect(batches.flatMap((batch) => batch.facts)).toEqual(expected.facts);
  expect(batches.every((batch) => batch.nativeCompactBatch === undefined)).toBe(true);
});
it('rejects malformed candidate ownership and binary-read flags', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const wire = Buffer.alloc(16);
  wire.write('ECI1');
  wire.writeUInt32LE(1, 4);
  const port = {
    ...native,
    sourcePipelineCommand: () => ({ status: 'complete' as const, bytes: wire }),
  };
  wire.writeUInt32LE(1, 8);
  expect(() => selectSourceEntrypointsNative(port, ['a.rs'])).toThrow(
    'entrypoint-candidates-index'
  );
  wire.writeUInt32LE(0, 8);
  wire.writeUInt32LE(2, 12);
  expect(() => selectSourceEntrypointsNative(port, ['a.rs'])).toThrow(
    'entrypoint-candidates-index'
  );
});
