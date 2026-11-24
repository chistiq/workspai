import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  COMPACT_FACT_WIRE_V1,
  COMPACT_FACT_WIRE_V2,
  encodeCompactFactBatchWire,
} from '../../src/application/compact-fact-ir.js';
import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import { validateDecoderFixtureManifest } from '../../fixtures/compact-fact-decoder/manifest-contract.js';
import { COMPACT_FACT_DECODER_CASES } from './fixtures/compact-fact-decoder-cases.js';
import type { CompactFactDecoderCase } from './fixtures/compact-fact-decoder-cases.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureRoot = path.join(packageRoot, 'fixtures/compact-fact-decoder');
const manifestPath = path.join(fixtureRoot, 'manifest.v1.json');

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildManifestEntry(caseId: string, facts: CompactFactDecoderCase['facts']) {
  const canonical = facts.map((fact) => semanticFactCanonical(fact));
  const v1 = encodeCompactFactBatchWire(facts, COMPACT_FACT_WIRE_V1);
  const v2 = encodeCompactFactBatchWire(facts, COMPACT_FACT_WIRE_V2);
  if (!v1 || !v2 || v1.count !== facts.length || v2.count !== facts.length) {
    throw new Error(`case ${caseId} is not compact-encodable`);
  }
  return {
    id: caseId,
    factCount: facts.length,
    canonical,
    wire: {
      v1: {
        file: `${caseId}.v1.wgf`,
        sha256: sha256Hex(v1.bytes),
        byteLength: v1.bytes.byteLength,
      },
      v2: {
        file: `${caseId}.v2.wgf`,
        sha256: sha256Hex(v2.bytes),
        byteLength: v2.bytes.byteLength,
      },
    },
  };
}

function writeFixtures(): void {
  mkdirSync(fixtureRoot, { recursive: true });
  const cases = COMPACT_FACT_DECODER_CASES.map((item) => {
    const entry = buildManifestEntry(item.id, item.facts);
    const v1 = encodeCompactFactBatchWire(item.facts, COMPACT_FACT_WIRE_V1)!;
    const v2 = encodeCompactFactBatchWire(item.facts, COMPACT_FACT_WIRE_V2)!;
    writeFileSync(path.join(fixtureRoot, entry.wire.v1.file), v1.bytes);
    writeFileSync(path.join(fixtureRoot, entry.wire.v2.file), v2.bytes);
    return entry;
  });
  const manifest = {
    schema: 'workspai.graph.compact-fact-decoder-fixtures.v1',
    encoder: {
      module: 'packages/graph/src/application/compact-fact-ir.ts',
      canonical: 'packages/graph/src/application/compose-graph.ts#semanticFactCanonical',
    },
    cases,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

describe('compact fact decoder fixtures', () => {
  it('manifest contract matches encoder references', () => {
    validateDecoderFixtureManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
  });

  it('matches the TypeScript encoder and semantic canonical goldens', () => {
    const manifest = validateDecoderFixtureManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
    for (const item of COMPACT_FACT_DECODER_CASES) {
      const recorded = manifest.cases.find(
        (entry): entry is ReturnType<typeof buildManifestEntry> =>
          typeof entry === 'object' &&
          entry !== null &&
          'id' in entry &&
          (entry as ReturnType<typeof buildManifestEntry>).id === item.id
      );
      expect(recorded, item.id).toBeDefined();
      const expected = buildManifestEntry(item.id, item.facts);
      expect(recorded!.canonical).toEqual(expected.canonical);
      expect(recorded!.wire.v1.sha256).toBe(expected.wire.v1.sha256);
      expect(recorded!.wire.v2.sha256).toBe(expected.wire.v2.sha256);
      const v1Bytes = readFileSync(path.join(fixtureRoot, recorded!.wire.v1.file));
      const v2Bytes = readFileSync(path.join(fixtureRoot, recorded!.wire.v2.file));
      expect(sha256Hex(v1Bytes)).toBe(recorded!.wire.v1.sha256);
      expect(sha256Hex(v2Bytes)).toBe(recorded!.wire.v2.sha256);
    }
  });

  it('native canonicalizeFactBatch matches fixture goldens on v1 and v2 wire', async () => {
    const native = await createNodeRustWasmGraphNativePort();
    const manifest = validateDecoderFixtureManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
    for (const recorded of manifest.cases as ReturnType<typeof buildManifestEntry>[]) {
      for (const label of ['v1', 'v2'] as const) {
        const wire = recorded.wire[label];
        const bytes = readFileSync(path.join(fixtureRoot, wire.file));
        const result = native.canonicalizeFactBatch?.(bytes);
        expect(result?.status, `${recorded.id}:${label}`).toBe('complete');
        expect(result?.canonical, `${recorded.id}:${label}`).toEqual(recorded.canonical);
      }
    }
  });

  it('write decoder fixtures', () => {
    if (process.env.WRITE_COMPACT_FACT_DECODER_FIXTURES !== '1') {
      return;
    }
    writeFixtures();
    expect(readFileSync(manifestPath, 'utf8').length).toBeGreaterThan(0);
  });
});
