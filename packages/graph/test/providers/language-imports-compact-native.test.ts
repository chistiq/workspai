import { createLanguageImportsOracleProvider } from '../support/language-imports-oracle.js';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createLanguageImportsProvider } from '../../src/providers/language-imports.js';
import { decodeLanguageImportsScanResponse } from '../../src/providers/language-imports-compact-native.js';
import { SharedMatrixSourceAnalysisSession } from '../../src/providers/shared-matrix-source-analysis.js';
import {
  openEcmascriptImportSession,
  projectEcmascriptImportsCompactNative,
} from '../../src/providers/ecmascript-imports-compact-native.js';

const contents: Record<string, string | Uint8Array> = {
  'src/main.py': '# import hidden\nimport os, sys\nfrom .local import thing\n# __import__("x")',
  'aider/__main__.py': 'from .main import main',
  'aider/main.py': 'def main():\n    return None\n',
  'aider/coders/__init__.py': '',
  'aider/coders/editor.py': 'from ..main import main',
  'src/main.go': 'import (\n _ `fmt`\n alias "net/http"\n)\nimport "fmt"',
  'src/Main.java': 'import static java.lang.Math.*;',
  'src/main.kt': 'import thing.Name as Renamed\rimport second.Name\u2028import third.Name',
  'src/Main.cs': 'global using Alias = System.Text;\nusing SYSTEM.TEXT;',
  'src/main.cpp': '/* #include "hidden.h" */\n#include <vector>\n#include "helper.h"',
  'src/helper.h': '',
  'src/main.m': '#import "helper.h"\nimport module.*\nimport other.*',
  'src/main.php': "use Foo\\Bar;\nrequire('helper.php');\nrequire($computed);",
  'src/main.rb': "# require 'hidden'\nrequire_relative 'helper'\nload 'café.rb'",
  'src/main.swift': '@testable import Foundation',
  'src/main.ex': 'alias Foo.Bar\nuse Baz',
  'src/main.rs':
    'pub(crate) use foo::{self, A as B, nested::{C, *}};\nuse malformed::{oops;\nuse r#type::Name;',
};
contents['src/latin.rb'] = Buffer.concat([
  Buffer.from("require 'caf"),
  Buffer.from([0xe9]),
  Buffer.from("'\n"),
]);
const scope = { kind: 'project' as const, projectIds: ['language-native'] as [string] };
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function request(): GraphProviderCollectionRequest {
  return {
    scope,
    observedAt: '2026-10-13T00:00:00Z',
    inputs: Object.entries(contents).map(([locator, source]) => ({
      locator,
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(source),
      digest: { algorithm: 'sha256', value: sha(source) },
    })),
    readInput: async (input) => {
      const source = contents[input.locator]!;
      return typeof source === 'string' ? Buffer.from(source) : source;
    },
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (bytes) => sha(bytes),
    }),
  };
}
it('preserves all twelve provider languages, quality, latin1 and locale IDs without TS identities or fact shells', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.canonicalizeFactBatch) throw new Error('missing native');
  const release = vi.fn((handle: number) => native.releaseSourcePipelineSession!(handle));
  const provider = createLanguageImportsProvider({
    loadNative: async () => ({ ...native, releaseSourcePipelineSession: release }),
  });
  const legacy = (await createLanguageImportsOracleProvider().collect(request())) as GraphFactBatch;
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS identity rerun');
  });
  const batches: GraphFactBatch[] = [];
  for await (const batch of provider.partitionStream!({
    ...request(),
    consumeObservedEdgeNativeCompact: true,
    resolveIdentity,
  }))
    batches.push(batch);
  const expected = native.canonicalizeFactBatch(encodeCompactFactBatch(legacy.facts)!.bytes);
  expect(expected.status).toBe('complete');
  const actual = batches.flatMap((batch) =>
    batch.nativeCompactBatch
      ? native.canonicalizeFactBatch!(batch.nativeCompactBatch.bytes).canonical
      : []
  );
  expect(actual.sort()).toEqual([...expected.canonical].sort());
  expect(batches.flatMap((batch) => batch.unknownZones)).toEqual(legacy.unknownZones);
  expect(batches.slice(1).flatMap((batch) => batch.processing)).toEqual(legacy.processing);
  expect(batches.flatMap((batch) => batch.diagnostics)).toEqual(legacy.diagnostics);
  expect(batches.every((batch) => batch.facts.length === 0)).toBe(true);
  expect(resolveIdentity).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});
it('releases inventory session on cancellation and refuses an unavailable native consumer', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const release = vi.fn((handle: number) => native.releaseSourcePipelineSession!(handle));
  const provider = createLanguageImportsProvider({
    loadNative: async () => ({ ...native, releaseSourcePipelineSession: release }),
  });
  const iterator = provider.partitionStream!({
    ...request(),
    consumeObservedEdgeNativeCompact: true,
  })[Symbol.asyncIterator]();
  await iterator.next();
  await iterator.return?.();
  expect(release).toHaveBeenCalledTimes(1);
  const unavailable = createLanguageImportsProvider({ loadNative: async () => undefined })
    .partitionStream!({
    ...request(),
    consumeObservedEdgeNativeCompact: true,
  })[Symbol.asyncIterator]();
  await expect(unavailable.next()).rejects.toThrow('language-native-unavailable');
});
it('reuses admitted matrix text without another input read and keeps collect materialized', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const provider = createLanguageImportsProvider({ loadNative: async () => native });
  const req = request(),
    shared = new SharedMatrixSourceAnalysisSession();
  const readInput = vi.fn(req.readInput);
  const cached = { ...req, readInput, sharedSourceAnalysis: shared };
  try {
    for (const input of cached.inputs)
      await shared.readMatrixDecoded(cached, input, { maxBytes: 4 * 1024 * 1024 });
    readInput.mockClear();
    for await (const batch of provider.partitionStream!({
      ...cached,
      consumeObservedEdgeNativeCompact: true,
    }))
      expect(batch.facts).toHaveLength(0);
    expect(readInput).not.toHaveBeenCalled();
    const collected = (await provider.collect({
      ...cached,
      consumeObservedEdgeNativeCompact: true,
    })) as GraphFactBatch;
    expect(collected.facts.length).toBeGreaterThan(0);
    expect(collected.nativeCompactBatch).toBeUndefined();
  } finally {
    shared.release();
  }
});
it('pages 4100 declared imports without truncating and enforces the output budget', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const handle = openEcmascriptImportSession(native, []);
  const input = request().inputs[0]!;
  try {
    const context = {
      input,
      inputIndex: 0,
      scope,
      providerId: 'workspai.graph.provider.language-imports',
      providerVersion: '0.1.0-candidate',
      remaining: 500_000,
      specifiers: Array.from({ length: 4100 }, (_, i) => `pkg_${i}`),
    };
    const projected = projectEcmascriptImportsCompactNative(native, handle, context, 'go');
    expect(projected.factCount).toBe(4100);
    expect(projected.chunks).toHaveLength(33);
    const limited = projectEcmascriptImportsCompactNative(
      native,
      handle,
      { ...context, remaining: 1 },
      'go'
    );
    expect(limited.factCount).toBe(1);
    expect(limited.truncated).toBe(true);
  } finally {
    native.releaseSourcePipelineSession!(handle);
  }
});
it('rejects malformed scan flags, counts, UTF-8, duplicate values and trailing bytes', () => {
  const wire = (values: Uint8Array[]) => {
    const head = Buffer.alloc(12);
    head.write('LIS1');
    head.writeUInt32LE(values.length, 8);
    return Buffer.concat([
      head,
      ...values.flatMap((value) => {
        const size = Buffer.alloc(4);
        size.writeUInt32LE(value.length);
        return [size, value];
      }),
    ]);
  };
  expect(decodeLanguageImportsScanResponse(wire([]))).toEqual({ specifiers: [], dynamic: false });
  const flags = wire([]);
  flags.writeUInt32LE(2, 4);
  expect(() => decodeLanguageImportsScanResponse(flags)).toThrow();
  const count = wire([]);
  count.writeUInt32LE(0xffffffff, 8);
  expect(() => decodeLanguageImportsScanResponse(count)).toThrow();
  for (const bytes of [
    wire([Buffer.from([0xff])]),
    wire([Buffer.from('a'), Buffer.from('a')]),
    Buffer.concat([wire([]), Buffer.from([0])]),
    Buffer.from('LIS1'),
  ])
    expect(() => decodeLanguageImportsScanResponse(bytes)).toThrow();
});

it('materialized API also uses Rust exclusively and matches the frozen oracle with latin1 and dynamic loading', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const expected = (await createLanguageImportsOracleProvider().collect(
    request()
  )) as GraphFactBatch;
  const resolveIdentity = vi.fn(() => {
    throw new Error('TS resolver rerun');
  });
  const actual = await createLanguageImportsProvider({ loadNative: async () => native }).collect({
    ...request(),
    resolveIdentity,
  });
  expect(actual).toEqual(expected);
  expect(resolveIdentity).not.toHaveBeenCalled();
});
