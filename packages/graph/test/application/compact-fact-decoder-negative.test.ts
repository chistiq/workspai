import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import { validateDecoderNegativeFixtureManifest } from '../../fixtures/compact-fact-decoder/manifest-contract.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const negativeRoot = path.join(packageRoot, 'fixtures/compact-fact-decoder/negative');
const negativeManifestPath = path.join(negativeRoot, 'manifest.v1.json');

describe('compact fact decoder negative fixtures', () => {
  it('manifest contract is valid', () => {
    validateDecoderNegativeFixtureManifest(JSON.parse(readFileSync(negativeManifestPath, 'utf8')));
  });

  it('native canonicalizeFactBatch rejects committed negative wire blobs', async () => {
    const native = await createNodeRustWasmGraphNativePort();
    const manifest = validateDecoderNegativeFixtureManifest(
      JSON.parse(readFileSync(negativeManifestPath, 'utf8'))
    );
    for (const item of manifest.cases) {
      const bytes = readFileSync(path.join(negativeRoot, item.file));
      const result = native.canonicalizeFactBatch?.(bytes);
      expect(result?.status, item.id).toBe('rejected');
      expect(result?.canonical, item.id).toEqual([]);
    }
  });
});
