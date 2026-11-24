import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';
import { assertNativeSourceEdgesCommitted } from '../../src/providers/native-source-edge-telemetry.js';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
  loadNodeBundledGraphNativePort,
} from '../../src/adapters/node/index.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import * as observed from '../../src/providers/observed-edge-fact.js';
import {
  encodeObservedEdgeNativeCompact,
  packObservedEdgeNativeRequest,
} from '../../src/providers/observed-edge-native-encode.js';
import { GRAPH_IDENTITY_SCHEME } from '../../src/contracts/index.js';

const roots: string[] = [];
const oldJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
const oldSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
function temp(prefix: string) {
  const value = mkdtempSync(join(tmpdir(), prefix));
  roots.push(value);
  return value;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await disposeResidentSessions();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (oldJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
  else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = oldJournal;
  if (oldSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
  else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = oldSnapshot;
});

it.each([
  ['source.declaration', 'defines', 'symbolName', 0.7],
  ['source.export', 'exports', 'symbolName', 0.7],
  ['source.call', 'calls', 'calleeName', 0.7],
  ['source.static-import', 'imports', 'moduleSpecifier', 1],
] as const)('SF2/SF4 canonical parity for %s', async (factType, predicate, key, confidence) => {
  const native = (await loadNodeBundledGraphNativePort())!;
  const scope = { kind: 'project' as const, projectIds: ['demo'] as [string, ...string[]] };
  const subject = { id: 'file:a.ts', kind: 'file', scope, identityScheme: GRAPH_IDENTITY_SCHEME };
  const object = { ...subject, id: 'symbol:twin', kind: 'symbol' };
  const input = {
    locator: 'a.ts',
    mediaType: 'text/plain',
    byteLength: 1,
    digest: { algorithm: 'sha256' as const, value: 'ab'.repeat(32) },
  };
  const context = {
    scope,
    inputs: [input],
    observedAt: '2026-01-01T00:00:00Z',
    resolveIdentity: async () => ({ accepted: false as const, issues: [] }),
    readInput: async () => new Uint8Array(),
  };
  const request = {
    subject,
    scope,
    providerId: 'provider:test',
    providerVersion: '1',
    factType,
    predicate,
    confidence,
    rows: [
      {
        factId: 'fact:test:1',
        evidenceId: 'evidence:test:1',
        input,
        object,
        extension: [key, 'twin🎉'] as const,
      },
    ],
  };
  const encoded = encodeObservedEdgeNativeCompact(native, request);
  const oracle = observed.createObservedEdgeFact({
    factId: 'fact:test:1',
    evidenceId: 'evidence:test:1',
    factType,
    subject,
    object,
    predicate,
    confidence,
    request: context,
    source: input,
    provider: { id: request.providerId, version: request.providerVersion },
    sourceKind: 'source-file',
    derivation: 'extracted',
    authority: 'observed',
    extensions: { [key]: 'twin🎉' },
  });
  const reference = native.canonicalizeFactBatch!(encodeCompactFactBatch([oracle])!.bytes);
  expect(reference.status).toBe('complete');
  expect(native.canonicalizeFactBatch!(encoded.bytes)).toEqual(reference);
  const inline = packObservedEdgeNativeRequest(request, 'inline');
  const indexed = packObservedEdgeNativeRequest(request, 'indexed');
  expect(native.encodeObservedEdgeCompact!(inline).bytes).toEqual(
    native.encodeObservedEdgeCompact!(indexed).bytes
  );
  expect(new DataView(indexed.buffer).getUint32(4, true)).toBe(4);
  for (const count of [0, 262145]) {
    const corrupt = indexed.slice();
    new DataView(corrupt.buffer).setUint32(8, count, true);
    expect(native.encodeObservedEdgeCompact!(corrupt).status).toBe('rejected');
  }
  let bodyAt = 12;
  const indexedView = new DataView(indexed.buffer);
  for (let i = 0; i < indexedView.getUint32(8, true); i++)
    bodyAt += 4 + indexedView.getUint32(bodyAt, true);
  const badIndex = indexed.slice();
  new DataView(badIndex.buffer).setUint32(bodyAt, 0xffffffff, true);
  expect(native.encodeObservedEdgeCompact!(badIndex).status).toBe('rejected');
  const invalidUtf8 = indexed.slice();
  invalidUtf8[16] = 0xff;
  expect(native.encodeObservedEdgeCompact!(invalidUtf8).status).toBe('rejected');
  const wire = packObservedEdgeNativeRequest(request);
  expect(native.encodeObservedEdgeCompact!(wire.subarray(0, wire.length - 1)).status).toBe(
    'rejected'
  );
  const trailing = new Uint8Array(wire.length + 1);
  trailing.set(wire);
  expect(native.encodeObservedEdgeCompact!(trailing).status).toBe('rejected');
});

it.each([
  {
    name: 'imports/calls',
    files: {
      'a.ts': 'import { twin } from "./b";\nexport function run() { twin(); }\nrun();\n',
      'b.ts': 'export function twin() {}\nexport default twin;\n',
    },
  },
  {
    name: 'duplicate/unicode/default',
    files: {
      'a.ts': '// 🎉\r\nexport function twin() {}\r\nexport default twin;\r\n',
      'b.ts': '// 🎉\r\nexport function twin() {}\r\nexport default twin;\r\n',
      'consumer.ts':
        'import first from "./a";\nimport second from "./b";\nexport function run(){first(); second();}\n',
    },
  },
  {
    name: 'aliased-reexport',
    files: {
      'a.ts': 'import { twin as alias } from "./barrel";\nexport function run(){alias();}\n',
      'barrel.ts': 'export { twin } from "./b";\n',
      'b.ts': 'export function twin(){}\n',
    },
  },
  {
    name: 'python/go',
    files: {
      'main.py': 'def twin():\n    return 1\n\ndef run():\n    twin()\n',
      'main.go': 'package main\nfunc twin() {}\nfunc run() { twin() }\n',
    },
  },
])('projects $name without JS observed fact trees', async ({ files }) => {
  const root = temp('edge-native-product-');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text!);
  const build = async (on: boolean) => {
    await disposeResidentSessions();
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = temp('edge-native-j-');
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = temp('edge-native-s-');
    return buildNodeRepoGraph({
      root,
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
      rustStructuralSource: true,
      rustSourceEdgesNative: on,
      rustCallGraphNative: on,
    });
  };
  const off = await build(false);
  expect(off.status).toBe('complete');
  const spy = vi.spyOn(observed, 'createObservedEdgeFact');
  const on = await build(true);
  expect(on.status, JSON.stringify(on.diagnostics)).toBe('complete');
  expect(on.nativeSnapshot?.factDigest.value).toMatch(/^[a-f0-9]{64}$/);
  expect(on.nativeSnapshot?.factDigest).toEqual(off.nativeSnapshot?.factDigest);
  expect(on.metrics.providerFacts).toBe(off.metrics.providerFacts);
  expect(
    on.metrics.nativeSourceEdgeProjection?.filter((row) => row.projected > 0).length
  ).toBeGreaterThan(0);
  assertNativeSourceEdgesCommitted(on.metrics.nativeSourceEdgeProjection!, true);
  assertNativeSourcePipelineExecution(on.metrics.nativeSourcePipeline);
  expect(
    spy.mock.calls.filter(([input]) =>
      ['source.declaration', 'source.export', 'source.call'].includes(input.factType)
    )
  ).toHaveLength(0);
});

it('preserves product cold/warm/edit/delete/restart parity across native projection modes', async () => {
  const flow = async (on: boolean) => {
    await disposeResidentSessions();
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = temp('edge-flow-j-');
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = temp('edge-flow-s-');
    const root = temp('edge-flow-root-');
    writeFileSync(join(root, 'a.ts'), 'export function first() {}\nfirst();\n');
    writeFileSync(join(root, 'b.ts'), 'export function second() {}\nsecond();\n');
    let session = createGraphProductBuildSession();
    const run = async () => {
      const result = await buildNodeRepoGraph({
        root,
        session,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        rustStructuralSource: true,
        rustSourceEdgesNative: on,
        rustCallGraphNative: on,
      });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe('complete');
      expect(result.nativeSnapshot?.factDigest.value).toMatch(/^[a-f0-9]{64}$/);
      return result.nativeSnapshot!.factDigest.value;
    };
    const cold = await run();
    const warm = await run();
    expect(warm).toBe(cold);
    writeFileSync(join(root, 'a.ts'), 'export function changed() {}\nchanged();\n');
    const edit = await run();
    expect(edit).not.toBe(cold);
    unlinkSync(join(root, 'b.ts'));
    const deleted = await run();
    expect(deleted).not.toBe(edit);
    await disposeResidentSessions();
    session = createGraphProductBuildSession();
    const restarted = await run();
    expect(restarted).toBe(deleted);
    return { cold, warm, edit, deleted, restarted };
  };
  expect(await flow(true)).toEqual(await flow(false));
}, 120_000);

it('handles latin1 expansion in Rust without TS fallback or poisoning valid inputs', async () => {
  const root = temp('native-large-call-graph-');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'large-call-graph', private: true })
  );
  writeFileSync(
    join(root, 'large.ts'),
    Buffer.concat([
      Buffer.from('import { twin } from "./b";\nexport function run(){twin();}\nrun();\n//'),
      // Latin1 fits the input-read bound but exceeds the UTF-8 structural bound.
      Buffer.alloc(2 * 1024 * 1024 + 1, 0xe9),
    ])
  );
  writeFileSync(join(root, 'b.ts'), 'export function twin() {}\n');
  const digests = [];
  for (const on of [false, true]) {
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = temp('native-large-journal-');
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = temp('native-large-snapshot-');
    const session = createGraphProductBuildSession();
    try {
      const result = await buildNodeRepoGraph({
        root,
        session,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        rustStructuralSource: true,
        rustSourceEdgesNative: true,
        rustCallGraphNative: on,
      });
      // SD's explicit latin1 fallback succeeds; strict UTF-8 ESM analysis
      // still reports this input unreadable. Stream quality must survive to
      // the repo result instead of being hidden by its initial receipt.
      expect(result.status).toBe('partial');
      expect(result.quality.unknownZones.map((zone) => zone.code)).toContain(
        'graph.ecmascript-source-unreadable'
      );
      expect(result.quality.providerFailures).toEqual([]);
      expect(result.nativeSnapshot?.factDigest.value).toBeTruthy();
      digests.push(result.nativeSnapshot!.factDigest.value);
      expect(result.metrics.sourceDeclarationsStructuralBatch).toBeUndefined();
      expect(result.metrics.nativeSourcePipeline).toMatchObject({
        explicitFallback: 0,
        rejectedInputs: 0,
        nativeExecution: 2,
        consumers: 2,
      });
      if (on) assertNativeSourcePipelineExecution(result.metrics.nativeSourcePipeline);
    } finally {
      await session.dispose?.();
      await disposeResidentSessions();
    }
  }
  expect(digests[0]).toBe(digests[1]);
}, 120_000);

it('structural projection excludes qualified Rust declarations from call facts', async () => {
  const root = temp('native-rust-keyword-');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'rust-keyword', private: true })
  );
  writeFileSync(join(root, 'main.rs'), 'pub fn entry() { helper(); }\npub async fn helper() {}\n');
  const digests: string[] = [];
  for (const structural of [false, true]) {
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = temp('native-rust-keyword-journal-');
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = temp('native-rust-keyword-snapshot-');
    const session = createGraphProductBuildSession();
    try {
      const result = await buildNodeRepoGraph({
        root,
        session,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        rustStructuralSource: structural,
        rustSourceEdgesNative: true,
      });
      expect(result.status).toBe('complete');
      expect(result.nativeSnapshot?.factDigest.value).toBeTruthy();
      digests.push(result.nativeSnapshot!.factDigest.value);
    } finally {
      await session.dispose?.();
      await disposeResidentSessions();
    }
  }
  expect(digests[0]).toBe(digests[1]);
}, 120_000);

it('keeps calls through a named import following a side-effect import', async () => {
  const root = temp('native-side-effect-import-');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'side-effect-import', private: true })
  );
  writeFileSync(
    join(root, 'entry.ts'),
    "import './polyfill';\nimport {\n useConfig\n} from './context';\nexport function entry(){useConfig();}\n"
  );
  writeFileSync(join(root, 'polyfill.ts'), 'export const installed = true;\n');
  writeFileSync(join(root, 'context.ts'), 'export const useConfig = () => {};\n');
  const digests: string[] = [];
  for (const structural of [false, true]) {
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = temp('native-side-effect-journal-');
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = temp('native-side-effect-snapshot-');
    const session = createGraphProductBuildSession();
    try {
      const result = await buildNodeRepoGraph({
        root,
        session,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        rustStructuralSource: structural,
        rustSourceEdgesNative: true,
      });
      expect(result.status).toBe('complete');
      expect(result.nativeSnapshot?.factDigest.value).toBeTruthy();
      digests.push(result.nativeSnapshot!.factDigest.value);
    } finally {
      await session.dispose?.();
      await disposeResidentSessions();
    }
  }
  expect(digests[0]).toBe(digests[1]);
}, 120_000);
