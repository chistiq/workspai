import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactByteLimitError, writeJsonFrames } from '../utils/write-json-frames.js';
import { writeWorkspaceArtifactJson } from '../utils/artifact-path-compat.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function root() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workspai-json-frames-'));
  roots.push(directory);
  return directory;
}

describe('bounded artifact JSON transport', () => {
  it('counts UTF-8 bytes and the final newline across compact frames', async () => {
    const directory = await root();
    const destination = path.join(directory, 'compact.json');
    const payload = {
      rows: Array.from({ length: 2000 }, (_, index) => ({
        index,
        label: '\u2603'.repeat(60),
        nested: [null, undefined, {}, []],
      })),
    };
    const expected = JSON.stringify(payload) + '\n';
    const maxBytes = Buffer.byteLength(expected);
    await writeJsonFrames(destination, payload, { compact: true, maxBytes });
    expect(await readFile(destination, 'utf8')).toBe(expected);
    for (const limit of [maxBytes - 1, expected.length, 1]) {
      await expect(
        writeJsonFrames(destination, payload, { compact: true, maxBytes: limit })
      ).rejects.toThrow(ArtifactByteLimitError);
    }
  });

  it('roundtrips nested record arrays and large strings without stringifying any object', async () => {
    const directory = await root();
    const payload = {
      entities: Array.from({ length: 3000 }, (_, index) => ({
        id: String(index),
        data: 'x'.repeat(100),
      })),
      metadata: { value: 'a'.repeat(32767) + '🎉\n"\\\ud800z\udfff' },
    };
    const original = JSON.stringify;
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown) => {
      if (value !== null && typeof value === 'object')
        throw new Error('unbounded object serialization');
      if (typeof value === 'string' && value.length > 32768)
        throw new Error('unbounded text serialization');
      return original(value);
    }) as typeof JSON.stringify);
    let artifact: string;
    try {
      artifact = await writeWorkspaceArtifactJson(
        directory,
        '.workspai/cache/frames.json',
        payload
      );
    } finally {
      stringify.mockRestore();
    }
    expect(JSON.parse(await readFile(artifact, 'utf8'))).toEqual(payload);
  });

  it('matches JSON value and formatting semantics for sparse arrays, omissions, and toJSON', async () => {
    const directory = await root();
    const payload = {
      date: new Date('2026-10-28T00:00:00Z'),
      absent: undefined,
      sparse: [undefined, , NaN, Infinity, -0, Symbol('x')],
      custom: {
        toJSON(key: string) {
          return { key };
        },
      },
      wrapped: [new Number(2), new String('abc'), new Boolean(false)],
      shared: {},
    };
    const destination = path.join(directory, 'value.json');
    await writeJsonFrames(destination, payload);
    expect(await readFile(destination, 'utf8')).toBe(JSON.stringify(payload, null, 2) + '\n');
  });

  it('keeps the previous artifact intact when a cyclic replacement fails', async () => {
    const directory = await root();
    const artifact = await writeWorkspaceArtifactJson(directory, '.workspai/cache/cycle.json', {
      old: true,
    });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(
      writeWorkspaceArtifactJson(directory, '.workspai/cache/cycle.json', cyclic)
    ).rejects.toThrow('circular');
    expect(JSON.parse(await readFile(artifact, 'utf8'))).toEqual({ old: true });
    await expect(
      writeWorkspaceArtifactJson(directory, '.workspai/cache/cycle.json', { big: Object(1n) })
    ).rejects.toThrow('BigInt');
    expect(JSON.parse(await readFile(artifact, 'utf8'))).toEqual({ old: true });
  });
});
