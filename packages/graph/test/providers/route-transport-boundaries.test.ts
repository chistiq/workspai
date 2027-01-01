import { it, expect } from 'vitest';
import type { GraphNativePort } from '../../src/ports/index.js';
import {
  decodeRepositoryRoutesBatchResponse as batch,
  observeRepositoryRoutesBatchNative as observe,
  packRepositoryRoutesBatchRequest as pack,
} from '../../src/providers/repository-routes-native.js';
import {
  decodeRepositoryRoutesCompactResponse as compact,
  projectRepositoryRoutesCompactNative as project,
} from '../../src/providers/repository-routes-compact-native.js';
import {
  packSourcePipelinePut,
  packSourcePipelineBind,
  packSourcePipelineFinalize,
  decodeProjectResponse,
  openSourcePipelineSession,
} from '../../src/providers/source-pipeline-native.js';
function words(...values: number[]) {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((n, i) => bytes.writeUInt32LE(n, i * 4));
  return bytes;
}
function text(s: string) {
  return Buffer.concat([words(Buffer.byteLength(s)), Buffer.from(s)]);
}
function batchFrame(
  status: number,
  dynamic: number,
  unproven: number,
  extra: number,
  count: number,
  payload = Buffer.alloc(0)
) {
  return Buffer.concat([
    Buffer.from('RRBB'),
    words(1, 1, 36 + payload.length, status, dynamic, unproven, extra, count),
    payload,
  ]);
}
const item = { extension: '.ts', source: 'router.get("/api", handler)' };
it('requires coherent counts and status in each route batch', () => {
  const frame = batchFrame(0, 0, 0, 0, 1, Buffer.concat([text('GET'), text('/api')]));
  expect(batch(frame)[0]!.observation.routes).toEqual([{ method: 'GET', path: '/api' }]);
  for (let i = 0; i < frame.length; i++) {
    const slice = Buffer.from(frame.subarray(0, i));
    if (i >= 16) slice.writeUInt32LE(i, 12);
    expect(() => batch(slice)).toThrow();
  }
  for (const offset of [0, 4, 8, 12, 16, 32, 36]) {
    const bytes = Buffer.from(frame);
    bytes.writeUInt32LE(9999, offset);
    expect(() => batch(bytes)).toThrow();
  }
  for (const invalid of [
    batchFrame(1, 1, 0, 0, 0),
    batchFrame(1, 0, 1, 0, 0),
    batchFrame(1, 0, 0, 1, 0),
    batchFrame(0, 0, 0, 0, 0, Buffer.of(0)),
  ])
    expect(() => batch(invalid)).toThrow();
  expect(() => pack([])).toThrow();
  expect(() => pack([{ ...item, extension: '.invalid' }])).toThrow();
  expect(() => observe({}, [item])).toThrow(/unavailable/);
  for (const rejectionCode of [undefined, 'blocked'])
    expect(() =>
      observe({ observeRepositoryRoutesBatch: () => ({ status: 'failed', rejectionCode }) }, [item])
    ).toThrow(rejectionCode ?? 'repository-routes-native-rejected');
  expect(() =>
    observe({ observeRepositoryRoutesBatch: () => ({ status: 'complete', bytes: frame }) }, [
      item,
      item,
    ])
  ).toThrow(/count-mismatch/);
});
it('validates route projection chunks independently from their enclosing header', () => {
  const header = Buffer.concat([Buffer.from('RCP2'), words(0, 0, 0, 0, 0, 2)]);
  const body = Buffer.concat([text('a'), text('b'), words(2)]);
  const chunk = Buffer.concat([words(1, 12), Buffer.from('WGF1'), words(1, 1)]);
  const frame = Buffer.concat([header, body, chunk, chunk]);
  expect(compact(frame).factIds).toEqual(['a', 'b']);
  for (let i = 0; i < frame.length; i++) expect(() => compact(frame.subarray(0, i))).toThrow();
  for (const offset of [20, 24, 28, 38, 42, 46]) {
    const damaged = Buffer.from(frame);
    damaged.writeUInt32LE(0xffffffff, offset);
    expect(() => compact(damaged)).toThrow();
  }
  expect(() => compact(Buffer.concat([frame, Buffer.of(0)]))).toThrow(/length/);
  expect(() =>
    compact(Buffer.concat([header, text('a'), text('a'), words(2), chunk, chunk]))
  ).toThrow(/length/);
});
const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const c = {
  ...item,
  input: { digest, locator: 'a.ts', byteLength: 15, mediaType: 'text/plain' },
  scope: { kind: 'project', projectIds: ['a'] },
  providerId: 'routes',
  providerVersion: '1',
  inputIndex: 0,
  remaining: 10,
};
it('rejects missing native sessions, invalid bounds and unencodable scope', () => {
  const failed = { sourcePipelineCommand: () => ({ status: 'failed' as const }) };
  expect(() => project({}, c)).toThrow(/unavailable/);
  expect(() => project(failed, c)).toThrow(/failed/);
  expect(() => project(failed, { ...c, scope: { value: NaN } })).toThrow(/context/);
  expect(() => project(failed, { ...c, remaining: -1 })).toThrow(/count/);
  expect(() => openSourcePipelineSession({} as GraphNativePort)).toThrow(/unavailable/);
  const port = {
    ...failed,
    releaseSourcePipelineSession: () => 0,
    openSourcePipelineSession: () => 0,
  };
  expect(() => openSourcePipelineSession(port as unknown as GraphNativePort)).toThrow(
    /open-failed/
  );
});
it('encodes aliases and compiler options explicitly, with size and canonicalization limits', () => {
  const put = Buffer.from(packSourcePipelinePut(1, digest.value, null, 'foo', true));
  expect(put.readUInt32LE(20 + digest.value.length)).toBe(255);
  expect(put.readUInt32LE(put.length - 4)).toBe(1);
  expect(() => packSourcePipelinePut(1, '', 'unsupported' as never, '')).toThrow(/language/);
  const binding = {
    ...c,
    digestValue: digest.value,
    digestAlgorithm: digest.algorithm,
    inputDigest: digest,
    contentDigestHex: digest.value,
    language: null,
  };
  expect(() => packSourcePipelineBind(1, 'a.ts', { ...binding, scope: { value: NaN } })).toThrow(
    /scope/
  );
  expect(() =>
    packSourcePipelineBind(1, 'a.ts', { ...binding, inputDigest: { value: NaN } })
  ).toThrow(/digest/);
  const configs = [['tsconfig.json', { compilerOptions: {} }]] as const;
  expect(Buffer.from(packSourcePipelineFinalize(1, configs)).subarray(20).toString()).toBe(
    JSON.stringify(configs)
  );
  expect(() => packSourcePipelineFinalize(1, [['config', 'x'.repeat(2 * 1024 * 1024)]])).toThrow(
    /budget/
  );
});
it('rejects truncated IDs, specifiers and compact data in source projections', () => {
  const header = Buffer.concat([Buffer.from('SP7R'), Buffer.alloc(28), words(2)]);
  const frame = Buffer.concat([
    header,
    text('first'),
    text('second'),
    text('WGF1abcd'),
    words(2),
    text('./one'),
    text('./two'),
    words(0, 0, 0, 0),
  ]);
  expect(decodeProjectResponse(frame).moduleSpecifiers).toEqual(['./one', './two']);
  for (let i = 0; i < frame.length; i++)
    expect(() => decodeProjectResponse(frame.subarray(0, i))).toThrow();
  const corrupt = Buffer.from(frame);
  corrupt[frame.indexOf('WGF1')] = 0;
  expect(() => decodeProjectResponse(corrupt)).toThrow(/compact/);
});
