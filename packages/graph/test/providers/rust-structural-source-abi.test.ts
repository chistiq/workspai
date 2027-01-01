import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import { validateStructuralSourceFixtureManifest } from '../../fixtures/rust-structural-source/manifest-contract.js';
import {
  buildStructuralSourceOracle,
  sameStructuralSourceOracle,
} from '../../src/providers/rust-structural-source-oracle.js';
import {
  decodeRustStructuralSourceWire,
  RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3,
} from '../../src/providers/rust-structural-source-wire.js';
import {
  routeRustStructuralSourceDiagnostic,
  routeRustStructuralSourceProduction,
} from '../../src/providers/rust-structural-source-route.js';
import { emptyValidStructuralWire } from './helpers/structural-wire-fixtures.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = path.join(packageRoot, 'fixtures/rust-structural-source/manifest.ssa2.json');

describe('rust structural source bundled WASM ABI', () => {
  it('end-to-end: fixture oracle matches port wire and diagnostic route qualifies', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    expect(native.analyzeStructuralSource).toBeTypeOf('function');
    const manifest = validateStructuralSourceFixtureManifest(
      JSON.parse(readFileSync(manifestPath, 'utf8'))
    );
    for (const item of manifest.cases) {
      const language = item.language as Parameters<typeof buildStructuralSourceOracle>[1];
      const reference = buildStructuralSourceOracle(item.source, language, item.contentDigest);
      const result = native.analyzeStructuralSource!({
        source: item.source,
        language,
      });
      expect(result.status, item.id).toBe('complete');
      expect(result.wire, item.id).toBeDefined();
      const decoded = decodeRustStructuralSourceWire(result.wire!);
      expect(decoded.contractVersion, item.id).toBe(RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3);
      expect(
        sameStructuralSourceOracle(
          {
            truncated: false,
            declarations: decoded.declarations.map((entry) => ({ ...entry })),
            exportPairs: decoded.exportPairs.map((pair) => [pair[0], pair[1]] as const),
            callSites: decoded.callSites.map((entry) => ({ ...entry })),
          },
          reference
        ),
        item.id
      ).toBe(true);
      const diagnostic = routeRustStructuralSourceDiagnostic(
        item.source,
        language,
        item.contentDigest,
        native
      );
      expect(diagnostic.engine, item.id).toBe('rust-wasm');
    }
  });

  it('production route fail-closes invalid SSA2 version wire', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const invalid = emptyValidStructuralWire();
    new DataView(invalid.buffer).setUint32(4, 1, true);
    const stub = {
      ...native,
      analyzeStructuralSource: () =>
        Object.freeze({
          status: 'complete' as const,
          wire: invalid,
          diagnostics: Object.freeze([]),
        }),
    };
    const route = routeRustStructuralSourceProduction('export { a };\n', 'node', stub);
    expect(route.engine).toBe('typescript');
    expect(route.reason).toBe('native-failed');
  });

  it('diagnostic route reports native-mismatch when wire diverges from TypeScript oracle', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const source = 'foo();\n';
    const digest = '00'.repeat(32);
    const wrong = emptyValidStructuralWire();
    const stub = {
      ...native,
      analyzeStructuralSource: () =>
        Object.freeze({
          status: 'complete' as const,
          wire: wrong,
          diagnostics: Object.freeze([]),
        }),
    };
    const route = routeRustStructuralSourceDiagnostic(source, 'node', digest, stub);
    expect(route.engine).toBe('typescript');
    expect(route.reason).toBe('native-mismatch');
  });

  it('rejects excessive interpolation nesting without trapping the WASM engine', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const depth = 4_097;
    const source = `\`${'${'.repeat(depth)}0${'}'.repeat(depth)}\``;
    const result = native.analyzeStructuralSource!({ source, language: 'node' });
    expect(result.status).toBe('rejected');
    expect(result.rejectionCode).toBe('GRAPH_NATIVE_STRUCTURAL_NESTING_LIMIT');
    expect(result.rejectionCode).not.toBe('GRAPH_NATIVE_ENGINE_TRAPPED');
  });
});
