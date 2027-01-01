import { observeLiteralRoutesForOracle } from '../support/repository-routes-oracle.js';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import {
  observeRepositoryRoutesChunkedNative,
  observeRepositoryRoutesBatchNative,
  decodeRepositoryRoutesBatchResponse,
  packRepositoryRoutesBatchRequest,
  REPOSITORY_ROUTES_BATCH_RESPONSE_MAGIC,
  REPOSITORY_ROUTES_BATCH_VERSION,
  type NativeRouteObservation,
} from '../../src/providers/repository-routes-native.js';

describe('repository-routes native wire', () => {
  it('packs a bounded RRBR request', () => {
    const bytes = packRepositoryRoutesBatchRequest([
      {
        extension: '.ts',
        source: "import express from 'express';\nconst app = express();\napp.get('/x', h);\n",
      },
    ]);
    expect(Buffer.from(bytes.subarray(0, 4)).toString('utf8')).toBe('RRBR');
    expect(bytes.byteLength).toBeGreaterThan(16);
  });

  it('decodes a hand-built RRBB observation', () => {
    const method = Buffer.from('GET', 'utf8');
    const path = Buffer.from('/health', 'utf8');
    const bodyLen = 20 + 4 + method.byteLength + 4 + path.byteLength;
    const total = 16 + bodyLen;
    const out = Buffer.allocUnsafe(total);
    out.write(REPOSITORY_ROUTES_BATCH_RESPONSE_MAGIC, 0, 4, 'utf8');
    out.writeUInt32LE(REPOSITORY_ROUTES_BATCH_VERSION, 4);
    out.writeUInt32LE(1, 8);
    out.writeUInt32LE(total, 12);
    let at = 16;
    out.writeInt32LE(0, at); // status
    out.writeUInt32LE(0, at + 4); // provenDynamic
    out.writeUInt32LE(0, at + 8); // unproven
    out.writeUInt32LE(0, at + 12); // extra
    out.writeUInt32LE(1, at + 16); // routeCount
    at += 20;
    out.writeUInt32LE(method.byteLength, at);
    at += 4;
    method.copy(out, at);
    at += method.byteLength;
    out.writeUInt32LE(path.byteLength, at);
    at += 4;
    path.copy(out, at);
    const decoded = decodeRepositoryRoutesBatchResponse(new Uint8Array(out));
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.status).toBe(0);
    expect(decoded[0]?.observation.routes).toEqual([{ method: 'GET', path: '/health' }]);
  });
});

function emptyResponse(count: number): Uint8Array {
  const out = Buffer.alloc(16 + count * 20);
  out.write('RRBB');
  out.writeUInt32LE(1, 4);
  out.writeUInt32LE(count, 8);
  out.writeUInt32LE(out.length, 12);
  return out;
}
it('chunks 551 inputs preserving order and bounded calls', () => {
  const sizes: number[] = [];
  const native = {
    observeRepositoryRoutesBatch(request: Uint8Array) {
      const count = new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(
        8,
        true
      );
      sizes.push(count);
      return { status: 'complete' as const, bytes: emptyResponse(count) };
    },
  };
  expect(
    observeRepositoryRoutesChunkedNative(
      native,
      Array.from({ length: 551 }, () => ({ extension: '.ts', source: '' }))
    )
  ).toHaveLength(551);
  expect(sizes).toEqual([512, 39]);
});
it('rejects oversized source before constructing request buffers', () => {
  expect(() =>
    packRepositoryRoutesBatchRequest([
      { extension: '.ts', source: 'x'.repeat(16 * 1024 * 1024 + 1) },
    ])
  ).toThrow('source-budget');
});
it('rejects malformed UTF-8 in route fields', () => {
  const out = Buffer.alloc(16 + 20 + 4 + 1 + 4 + 1);
  out.write('RRBB');
  out.writeUInt32LE(1, 4);
  out.writeUInt32LE(1, 8);
  out.writeUInt32LE(out.length, 12);
  out.writeUInt32LE(1, 32);
  out.writeUInt32LE(1, 36);
  out[40] = 255;
  out.writeUInt32LE(1, 41);
  out[45] = 47;
  expect(() => decodeRepositoryRoutesBatchResponse(out)).toThrow();
});
it('runs frozen oracle through the actual bundled Rust ABI', async () => {
  const native = await loadNodeBundledGraphNativePort();
  expect(native?.observeRepositoryRoutesBatch).toBeTypeOf('function');
  const cases: {
    id: string;
    extension: string;
    source: string;
    observation: NativeRouteObservation;
  }[] = JSON.parse(
    readFileSync(
      new URL('../../fixtures/repository-routes-oracle/cases.json', import.meta.url),
      'utf8'
    )
  );
  const result = observeRepositoryRoutesBatchNative(
    native!,
    cases.map((c) => ({ extension: c.extension, source: c.source }))
  );
  for (let i = 0; i < cases.length; i++) {
    expect(result[i]?.status, cases[i].id).toBe(0);
    expect(result[i]?.observation, cases[i].id).toEqual(cases[i].observation);
  }
});

it.each([
  ['.go', 'package main\nimport "net/http"\nfunc main(){ http.\n HandleFunc("/health", handler) }'],
  ['.ts', "client.\n get('/health', handler);"],
])(
  'preserves multiline selectors through actual Rust filtering (%s)',
  async (extension, source) => {
    const native = await loadNodeBundledGraphNativePort();
    const result = observeRepositoryRoutesBatchNative(native!, [{ extension, source }]);
    expect(result[0]?.status).toBe(0);
    expect(result[0]?.observation).toEqual(observeLiteralRoutesForOracle(source, extension));
  }
);
