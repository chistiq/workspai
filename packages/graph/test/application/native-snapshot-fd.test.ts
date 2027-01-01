import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  fault: '',
  open: new Set<number>(),
  output: new Set<number>(),
  sourceOpenCount: 0,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const partial = String(args[0]).endsWith('.partial');
      const source = basename(String(args[0])) === 'source';
      if (state.fault === 'source-open' && source && ++state.sourceOpenCount > 1)
        throw new Error('injected-source-open');
      if (state.fault === 'open' && partial) throw new Error('injected-open');
      const fd = fs.openSync(...args);
      state.open.add(fd);
      if (partial) state.output.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      state.open.delete(fd);
      state.output.delete(fd);
      return fs.closeSync(fd);
    },
    writeSync: (...args: Parameters<typeof fs.writeSync>) => {
      if (state.fault === 'write' && state.output.has(args[0])) throw new Error('injected-write');
      return fs.writeSync(...args);
    },
    fsyncSync: (fd: number) => {
      if (state.fault === 'fsync' && state.output.has(fd)) throw new Error('injected-fsync');
      return fs.fsyncSync(fd);
    },
  };
});
import { publishNativeSnapshot } from '../../src/application/native-snapshot-store.js';
let root = '';
const previousRoot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
afterEach(() => {
  state.fault = '';
  state.sourceOpenCount = 0;
  if (previousRoot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
  else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousRoot;
  if (root) rmSync(root, { force: true, recursive: true });
});
it.each(['source-open', 'open', 'write', 'fsync'])(
  'releases acquired descriptors on %s failure',
  (fault) => {
    root = mkdtempSync(join(tmpdir(), 'snapshot-fd-'));
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = join(root, 'store');
    const source = join(root, 'source');
    writeFileSync(source, 'snapshot');
    state.open.clear();
    state.sourceOpenCount = 0;
    state.fault = fault;
    expect(() =>
      publishNativeSnapshot(source, {
        factDigest: 'a'.repeat(64),
        contentDigest: 'b'.repeat(64),
        factCount: 1,
        nodeCount: 1,
        edgeCount: 0,
        decisionCount: 0,
        unresolvedCount: 0,
      })
    ).toThrow(`injected-${fault}`);
    expect(state.open.size).toBe(0);
    state.fault = '';
    expect(() =>
      publishNativeSnapshot(source, {
        factDigest: 'a'.repeat(64),
        contentDigest: 'b'.repeat(64),
        factCount: 1,
        nodeCount: 1,
        edgeCount: 0,
        decisionCount: 0,
        unresolvedCount: 0,
      })
    ).not.toThrow();
    expect(state.open.size).toBe(0);
  }
);
