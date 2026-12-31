import { it, expect } from 'vitest';
import {
  buildWorkspaceNativeBundle as build,
  projectWorkspaceFactsNative as project,
  decodeWorkspaceFactProjection as decode,
  decodeWorkspaceGeneration as generation,
  decodeWorkspaceQualityAggregate as quality,
  decodeWorkspaceMergedRecords as merge,
} from '../../src/application/workspace-composition-native.js';
import {
  parseGitStatusPorcelain as v1,
  parseGitStatusPorcelainV2Z as v2,
  scopeChangeJournalToGraphRoot as scope,
} from '../../src/application/parse-git-status-porcelain.js';

const input = {
  nodes: [],
  edges: [],
  assertions: [],
  disputes: [],
  unresolved: [],
  ontology: [],
  diagnostics: [],
  generation: {},
  qualityContract: {},
  qualities: [],
};
function response(bytes: Buffer) {
  return { sourcePipelineCommand: () => ({ status: 'complete' as const, bytes }) };
}
it('rejects malformed native merge, quality and generation documents', () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from('null'), Buffer.from('{')]) {
    for (const read of [merge, generation, quality])
      expect(() => read(bytes)).toThrow(/workspace-native/);
    expect(() => build(response(bytes), input)).toThrow(/bundle/);
  }
  const merged = { ...input, conflicts: [] };
  for (const patch of [
    { nodes: [null] },
    { edges: [{ id: 'x' }, { id: 'x' }] },
    { diagnostics: null },
    { ontology: ['a', 'a'] },
    { conflicts: [{ field: 'bad', id: 'x' }] },
  ]) {
    expect(() => merge(Buffer.from(JSON.stringify({ ...merged, ...patch })))).toThrow(/merge/);
  }
  const conflicts = [{ field: 'edges', id: 'duplicate' }];
  const result = build(
    response(Buffer.from(JSON.stringify({ merged: { ...merged, conflicts } }))),
    input
  );
  expect(result.conflicts).toEqual(conflicts);
  expect(result.generation).toBeUndefined();
  expect(result.quality).toBeUndefined();
});
it('rejects invalid workspace input before dispatch', () => {
  const payload = {
    workspaceId: 'ws',
    providerId: 'demo',
    providerVersion: '1',
    scope: {},
    projects: [],
  };
  const port = response(Buffer.alloc(0));
  expect(() => project({}, payload)).toThrow(/unavailable/);
  expect(() => project(port, { ...payload, scope: { invalid: NaN } })).toThrow(/input/);
  expect(() => build({}, input)).toThrow(/unavailable/);
  for (const patch of [
    { nodes: [null] },
    { edges: [{ id: 4 }] },
    { ontology: [Infinity] },
    { generation: { time: NaN } },
  ]) {
    expect(() => build(port, { ...input, ...patch })).toThrow(/bundle-(order|input)/);
  }
});
it('requires exact framing of canonical workspace facts', () => {
  const frame = Buffer.concat([
    Buffer.from('WSF2'),
    Buffer.of(1, 0, 0, 0, 1, 0, 0, 0),
    Buffer.from('a'),
    Buffer.of(14, 0, 0, 0),
    Buffer.from('{"factId":"a"}'),
  ]);
  expect(decode(frame).factIds).toEqual(['a']);
  for (let i = 0; i < frame.length; i++) expect(() => decode(frame.subarray(0, i))).toThrow();
  for (const index of [0, 4, 8, 13]) {
    const bytes = Buffer.from(frame);
    bytes[index] = 0;
    expect(() => decode(bytes)).toThrow();
  }
});
it('does not reuse unsafe paths from git status when computing project deltas', () => {
  for (const status of ['R  a -> ../outside', 'R  /tmp/a -> b'])
    expect(v1(status).trust).toBe('untrusted');
  for (const record of [
    '2 R. N... 160000 100644 100644 a b R100 current\0old',
    '2 R. N... 100644 160000 100644 a b R100 current\0old',
    '2 R. N... 100644 100644 160000 a b R100 current\0old',
    '2 R. N... 100644 100644 100644 a b R100 current\0../old',
    '1 .M N... 100644 100644 100644 a b /outside',
  ])
    expect(v2(record + '\0').trust).toBe('untrusted');
  const journal = v2('1 .M N... 100644 100644 100644 a b src\0? src/a.ts\0? other/outside.ts\0');
  expect(scope(journal, 'src').records.map((r) => r.locator)).toEqual(['.', 'a.ts']);
});
