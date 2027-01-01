import { sourceDeclarationOracleProviders } from '../support/source-declaration-oracle-providers.js';
import { assertNativeSourcePipelineExecution } from '../../src/application/native-source-pipeline-telemetry.js';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import {
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  createContentAddressedFactSession,
  disposeContentAddressedFactSession,
  runWithContentAddressedFactSession,
} from '../../src/providers/content-addressed-facts.js';
import { decodeMatrixSource } from '../../src/providers/matrix-source-language.js';
import { encodeStructuralBatchRequest } from '../../src/providers/rust-structural-source-batch-wire.js';
import { SOURCE_DECLARATIONS_PROVIDER_ID } from '../../src/providers/source-declarations.js';
import { StructuralSourceRustBatchPrepare } from '../../src/providers/structural-source-native-prepare.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

describe('latin1 fallback with structural batch encoding', () => {
  it.each(['', 'plain()', '\uFEFFplain()', '\uFEFF\uFEFF🎉()', 'plain\uFEFF🎉()'])(
    'measures the decoded source rather than raw UTF-8 bytes: %j',
    (source) => {
      const bytes = Buffer.from(source, 'utf8');
      const decoded = decodeMatrixSource(bytes);
      expect(decoded.encodingFallback).toBe(false);
      expect(decoded.sourceUtf8ByteLength).toBe(Buffer.byteLength(decoded.text, 'utf8'));
      expect(() =>
        encodeStructuralBatchRequest([
          {
            language: 'node',
            source: decoded.text,
            sourceUtf8ByteLength: decoded.sourceUtf8ByteLength,
          },
        ])
      ).not.toThrow();
    }
  );

  it('uses decoded UTF-8 byte length for batch wire when latin1 fallback applied', () => {
    const bytes = Uint8Array.from([0x66, 0x6e, 0x20, 0xa9, 0x28, 0x29, 0x7b, 0x7d, 0x0a]);
    const decoded = decodeMatrixSource(bytes);
    expect(decoded.encodingFallback).toBe(true);
    const sourceUtf8ByteLength = Buffer.byteLength(decoded.text, 'utf8');
    expect(sourceUtf8ByteLength).not.toBe(bytes.byteLength);

    expect(() =>
      encodeStructuralBatchRequest([
        {
          language: 'node',
          source: decoded.text,
          sourceUtf8ByteLength: bytes.byteLength,
        },
        { language: 'node', source: 'export const ok = 1;\n' },
      ])
    ).toThrow('structural-batch-item-bytes-mismatch');

    const plainSource = 'export const ok = 1;\n';
    const plainUtf8Bytes = Buffer.byteLength(plainSource, 'utf8');

    expect(() =>
      encodeStructuralBatchRequest([
        {
          language: 'node',
          source: decoded.text,
          sourceUtf8ByteLength,
        },
        { language: 'node', source: plainSource, sourceUtf8ByteLength: plainUtf8Bytes },
      ])
    ).not.toThrow();
  });

  it('runs a multi-file batch with latin1-admitted source without throwing', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const session = createContentAddressedFactSession();
    const bytes = Uint8Array.from([0x66, 0x6e, 0x20, 0xa9, 0x28, 0x29, 0x7b, 0x7d, 0x0a]);
    const decoded = decodeMatrixSource(bytes);
    const latinUtf8Bytes = Buffer.byteLength(decoded.text, 'utf8');
    const plainSource = 'export const ok = 1;\n';
    const plainUtf8Bytes = Buffer.byteLength(plainSource, 'utf8');
    try {
      await runWithContentAddressedFactSession(session, async () => {
        const batch = new StructuralSourceRustBatchPrepare(null, () => undefined);
        batch.enqueue(
          {
            locator: 'src/latin.ts',
            source: decoded.text,
            language: 'node',
            syntaxKey: 'workspai.test.latin1',
            encodingFallback: true,
            sourceUtf8ByteLength: latinUtf8Bytes,
          },
          native
        );
        batch.enqueue(
          {
            locator: 'src/plain.ts',
            source: plainSource,
            language: 'node',
            syntaxKey: 'workspai.test.plain',
            encodingFallback: false,
            sourceUtf8ByteLength: plainUtf8Bytes,
          },
          native
        );
        batch.flushRemainder(native);
        const telemetry = batch.metrics.telemetry();
        expect(telemetry.requestEncodeCount).toBe(1);
        expect(telemetry.providedSourceByteLengthCount).toBe(2);
        expect(telemetry.analysisInvocationCount).toBe(2);
      });
    } finally {
      disposeContentAddressedFactSession(session);
    }
  });
});

function providerFactCount(
  result: Awaited<ReturnType<typeof buildNodeRepoGraph>>,
  providerId: string
): number {
  for (const summary of result.providers ?? []) {
    if (summary.provider.id === providerId) return summary.factCount;
  }
  return 0;
}

describe('latin1 fallback product parity (rust structural batch)', () => {
  let journal = '';
  let snapshot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousStructural: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousStructural = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    journal = mkdtempSync(join(tmpdir(), 'workspai-latin1-journal-'));
    snapshot = mkdtempSync(join(tmpdir(), 'workspai-latin1-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
    process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (journal) rmSync(journal, { recursive: true, force: true });
    if (snapshot) rmSync(snapshot, { recursive: true, force: true });
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    if (previousStructural === undefined) delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    else process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = previousStructural;
  });

  it.skipIf(!nativeComposeReady()).each([
    {
      name: 'latin1',
      bytes: Buffer.from([0x66, 0x6e, 0x20, 0xa9, 0x28, 0x29, 0x7b, 0x7d, 0x0a]),
    },
    {
      name: 'UTF-8 BOM',
      bytes: Buffer.from('\uFEFFexport function bomSource() {}\n', 'utf8'),
    },
  ])('matches TypeScript path digests with $name-admitted matrix source', async ({ bytes }) => {
    const root = mkdtempSync(join(tmpdir(), 'workspai-latin1-root-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'SKILL.md'), '# skill\n');
      writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
      writeFileSync(join(root, 'README.md'), '# readme\n');
      writeFileSync(join(root, 'src', 'latin.ts'), bytes);
      writeFileSync(join(root, 'src', 'plain.ts'), 'export const ok = 1;\n');
      writeFileSync(join(root, 'src', 'index.ts'), 'import "./latin.ts";\nimport "./plain.ts";\n');
      writeFileSync(join(root, 'package.json'), '{"name":"latin1-batch-fixture"}\n');

      delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      const typescriptPath = await buildNodeRepoGraph({
        root,
        rustStructuralSource: false,
        providers: sourceDeclarationOracleProviders(),
      });
      expect(typescriptPath.status === 'complete' || typescriptPath.status === 'partial').toBe(
        true
      );

      await disposeResidentSessions();
      process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
      const rustPath = await buildNodeRepoGraph({
        root,
        rustStructuralSource: true,
      });
      expect(rustPath.status === 'complete' || rustPath.status === 'partial').toBe(true);
      expect(rustPath.compositionReceipt?.factSetDigest.value).toBeTruthy();
      expect(typescriptPath.compositionReceipt?.factSetDigest.value).toBeTruthy();
      const batch = rustPath.metrics.nativeSourcePipeline;
      expect(batch).toBeDefined();
      assertNativeSourcePipelineExecution(batch);
      expect(batch!.explicitFallback).toBe(0);
      expect(batch!.nativeExecution).toBeGreaterThan(0);

      expect(providerFactCount(rustPath, SOURCE_DECLARATIONS_PROVIDER_ID)).toBe(
        providerFactCount(typescriptPath, SOURCE_DECLARATIONS_PROVIDER_ID)
      );
      expect(rustPath.compositionReceipt?.factSetDigest.value).toBe(
        typescriptPath.compositionReceipt?.factSetDigest.value
      );
      expect(rustPath.compositionReceipt?.contentDigest.value).toBe(
        typescriptPath.compositionReceipt?.contentDigest.value
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
