import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import { decodeRustStructuralSourceWire } from '../../src/providers/rust-structural-source-wire.js';
import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  buildStructuralSourceOracle,
  sameStructuralSourceOracle,
} from '../../src/providers/rust-structural-source-oracle.js';
import {
  ADVERSARIAL_STRUCTURAL_SOURCE_DIGEST,
  buildAdversarialStructuralSource,
} from '../helpers/adversarial-structural-source.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);

describe('structural source UTF-16 call cursor', () => {
  it('keeps oracle parity and linear scan counters on adversarial source', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const source = buildAdversarialStructuralSource(3500);
    const inputBytes = Buffer.byteLength(source, 'utf8');
    const reference = buildStructuralSourceOracle(
      source,
      'node',
      ADVERSARIAL_STRUCTURAL_SOURCE_DIGEST
    );
    const result = native.analyzeStructuralSource!({ source, language: 'node' });
    expect(result.status).toBe('complete');
    const metrics = result.metrics!;
    expect(metrics.inputBytes).toBe(inputBytes);
    expect(metrics.scannerPasses).toBe(1);
    expect(metrics.scannerBytesConsumed).toBe(inputBytes);
    expect(metrics.lexicalBytesDecoded).toBe(inputBytes);
    expect(metrics.maskedBytesRevisited ?? 0).toBe(0);
    expect(metrics.backwardScanBytes ?? 0).toBe(0);
    expect(metrics.consumerBytesDecoded ?? 0).toBeLessThanOrEqual(inputBytes);
    expect(metrics.sourcePrepassCount).toBe(0);
    expect(metrics.retainedCharBufferBytes).toBe(0);
    expect(metrics.retainedOffsetBufferBytes).toBe(0);
    // The direct SSA3 ABI deliberately retains a code view; compact batch ABI does not.
    expect(metrics.retainedMaskedViewBytes).toBeGreaterThan(0);
    expect(metrics.retainedMaskedViewBytes).toBeLessThanOrEqual(inputBytes);
    expect(metrics.maskedOutputBytesAllocated).toBe(metrics.retainedMaskedViewBytes);

    const decoded = decodeRustStructuralSourceWire(result.wire!);
    expect(
      sameStructuralSourceOracle(reference, {
        truncated: false,
        declarations: decoded.declarations.map((d) => ({ ...d })),
        exportPairs: decoded.exportPairs.map((p) => [p[0], p[1]] as const),
        callSites: decoded.callSites.map((c) => ({ ...c })),
      })
    ).toBe(true);
    expect(reference.callSites.length).toBeGreaterThan(3500);
    const tail = reference.callSites.find((site) => site.name === 'tail');
    expect(tail).toBeDefined();
    expect(tail!.index).toBeGreaterThan(0);
  });
});
