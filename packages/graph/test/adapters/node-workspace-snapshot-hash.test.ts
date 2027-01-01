import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES,
  hashNodeWorkspaceSnapshot,
  readNodeWorkspaceSnapshot,
  snapshotLimitForHeap,
} from '../../src/adapters/node/workspace-snapshot-hash.js';

function oracle(raw: string): string {
  const { integrity: _ignored, ...body } = JSON.parse(raw);
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, sort((value as Record<string, unknown>)[key])])
      );
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(sort(body)))
    .digest('hex');
}

describe('native persisted snapshot integrity', () => {
  it('only admits larger streamed files with a large heap and keeps the upper bound', () => {
    const gib = 1024 ** 3;
    for (const heap of [0, NaN, Infinity, 4 * gib, 8 * gib - 1])
      expect(snapshotLimitForHeap(heap)).toBe(gib);
    for (const heap of [8 * gib, 32 * gib]) expect(snapshotLimitForHeap(heap)).toBe(2 * gib);
  });

  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });
  it('matches JavaScript canonicalization for randomized numbers, ordering, escapes and nested integrity', async () => {
    let seed = 48271;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const values: unknown[] = [];
    for (let i = 0; i < 1000; i++) {
      values.push({
        z: (random() - 0.5) * 10 ** Math.floor(random() * 610 - 305),
        a: ['🎉', '\ud800', '\udfff', '\u0000', '\n', '\\\"/', '\u2028'][i % 7],
        '10': random(),
        '2': random(),
        '4294967295': true,
        '01': null,
        '\ue000': { integrity: `keep-${i}` },
        '🎉': i,
      });
    }
    const raw = JSON.stringify({ integrity: { graphDigest: 'ignored' }, values, '-0': -0, '0': 0 });
    expect(await hashNodeWorkspaceSnapshot(Buffer.from(raw))).toBe(oracle(raw));
  });

  it.each([
    '{"a":1,"\\u0061":2,"integrity":{"bad":true}}',
    '{"v":[-0,1.0,1e+21,1e-7,1e400],"u":"\\uD83C\\uDF89\\uD800\\/\\u000a"}',
    '{"__proto__":{"constructor":1},"2":2,"10":10,"a":{"integrity":true}}',
    '{"a":"\\ud800\\ud800\\udc00","b":"\\u00e9\u00e9🎉"}',
  ])('matches parsed JSON semantics for %s', async (raw) => {
    expect(await hashNodeWorkspaceSnapshot(Buffer.from(raw))).toBe(oracle(raw));
  });

  it.each(['{}x', '{"a":01}', '{"a":[1,]}', '{"a":"\\q"}', '[1]'])(
    'rejects malformed/nonobject input %s',
    async (raw) => {
      await expect(hashNodeWorkspaceSnapshot(Buffer.from(raw))).rejects.toThrow();
    }
  );

  it('rejects empty input before starting the native command', async () => {
    await expect(hashNodeWorkspaceSnapshot(new Uint8Array())).rejects.toThrow('INPUT_LIMIT');
  });

  it('hashes a byte view without including unrelated bytes in its backing buffer', async () => {
    const bytes = Buffer.from('junk{"value":42,"integrity":false}tail');
    const view = bytes.subarray(4, bytes.length - 4);
    expect(await hashNodeWorkspaceSnapshot(view)).toBe(oracle(view.toString('utf8')));
  });

  it('matches nested randomized JSON and all finite IEEE-754 number boundaries', async () => {
    let state = 78129;
    const random = () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return state / 2 ** 32;
    };
    const keys = ['4294967294', '4294967295', '3', '00', '\ud800', '🎉', '\ue000', '__proto__'];
    const tree = (depth: number): unknown => {
      const pick = Math.floor(random() * (depth ? 6 : 4));
      if (pick === 0)
        return [Number.MIN_VALUE, Number.MAX_VALUE, -0, 1e-6, 1e-7, 1e20, 1e21][
          Math.floor(random() * 7)
        ];
      if (pick === 1) return `${keys[Math.floor(random() * keys.length)]}\u0000\r\n\\\"/\u00e9`;
      if (pick === 2) return random() > 0.5;
      if (pick === 3) return null;
      if (pick === 4) return Array.from({ length: 3 }, () => tree(depth - 1));
      return Object.fromEntries(
        keys.slice(0, Math.floor(random() * keys.length)).map((key) => [key, tree(depth - 1)])
      );
    };
    const raw = JSON.stringify({
      records: Array.from({ length: 200 }, () => tree(6)),
      integrity: 'omit',
    });
    expect(await hashNodeWorkspaceSnapshot(Buffer.from(raw))).toBe(oracle(raw));
  });

  it('returns the parsed value and native body digest from the same private read buffer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workspai-native-snapshot-read-'));
    roots.push(root);
    const file = join(root, 'snapshot.json');
    const raw = '{"v":[1,2,3],"integrity":{"graphDigest":"ignored"}}';
    await writeFile(file, raw);
    expect(await readNodeWorkspaceSnapshot(file)).toEqual({
      value: JSON.parse(raw),
      bodyDigest: oracle(raw),
    });
    expect(await readNodeWorkspaceSnapshot(file, { includeFileDigest: true })).toEqual({
      value: JSON.parse(raw),
      bodyDigest: oracle(raw),
      fileDigest: createHash('sha256').update(raw).digest('hex'),
    });
    await writeFile(file, '{"bad":01}');
    expect(await readNodeWorkspaceSnapshot(file)).toBeNull();
    expect(await readNodeWorkspaceSnapshot(join(root, 'absent'))).toBeNull();
    expect(await readNodeWorkspaceSnapshot(root)).toBeNull();
  });

  it('rejects an oversized sparse file before allocating or reading its body', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workspai-native-snapshot-limit-'));
    roots.push(root);
    const file = join(root, 'oversize.json');
    const handle = await open(file, 'w');
    try {
      await handle.truncate(GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES + 1);
    } finally {
      await handle.close();
    }
    expect(await readNodeWorkspaceSnapshot(file)).toBeNull();
  });
});
