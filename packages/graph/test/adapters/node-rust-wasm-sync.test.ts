import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createNodeRustWasmGraphNativePort,
  createNodeRustWasmGraphNativePortSync,
} from '../../src/adapters/node/rust-wasm-engine.js';

describe('synchronous bundled native loader', () => {
  it('executes the same Rust traversal ABI as the asynchronous loader', async () => {
    const sync = createNodeRustWasmGraphNativePortSync();
    const asyncPort = await createNodeRustWasmGraphNativePort();
    const request = {
      nodeCount: 4,
      edges: [
        [0, 1],
        [1, 2],
        [2, 0],
      ] as const,
      start: 0,
      maxDepth: 4,
    };
    expect(sync.artifactDigest).toEqual(asyncPort.artifactDigest);
    expect(sync.traverseReachable(request).nodes).toEqual(
      asyncPort.traverseReachable(request).nodes
    );
    expect(sync.traverseReachable(request).status).toBe('complete');
  });

  it('rejects artifact tampering before instantiation', () => {
    const root = mkdtempSync(join(tmpdir(), 'graph-sync-loader-'));
    try {
      const target = join(root, 'engine.wasm');
      const bytes = readFileSync(new URL('../../dist/native/graph-engine.wasm', import.meta.url));
      writeFileSync(target, bytes);
      writeFileSync(`${target}.sha256`, '0'.repeat(64));
      expect(() => createNodeRustWasmGraphNativePortSync(pathToFileURL(target))).toThrow(
        'GRAPH_NATIVE_ARTIFACT_DIGEST_MISMATCH'
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
