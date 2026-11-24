import { describe, expect, it } from 'vitest';

import {
  COMPOSE_FACT_WASM_ERROR_CODES,
  decodeComposeFactWasmError,
  decodeStructuralBatchWasmError,
  decodeStructuralSourceWasmError,
  STRUCTURAL_BATCH_WASM_ERROR_CODES,
  STRUCTURAL_SOURCE_WASM_ERROR_CODES,
} from '../../src/adapters/node/native-wasm-error-codes.js';

describe('native WASM error code ranges', () => {
  it('keeps compose -26 separate from batch version invalid', () => {
    expect(COMPOSE_FACT_WASM_ERROR_CODES[-26]).toBe('GRAPH_NATIVE_FACT_OUTPUT_LIMIT_EXCEEDED');
    expect(STRUCTURAL_BATCH_WASM_ERROR_CODES[-26]).toBeUndefined();
    expect(STRUCTURAL_BATCH_WASM_ERROR_CODES[-37]).toBe(
      'GRAPH_NATIVE_STRUCTURAL_BATCH_VERSION_INVALID'
    );
    expect(decodeComposeFactWasmError(-26)).toBe('GRAPH_NATIVE_FACT_OUTPUT_LIMIT_EXCEEDED');
    expect(decodeStructuralBatchWasmError(-26)).toBeUndefined();
    expect(decodeStructuralBatchWasmError(-37)).toBe(
      'GRAPH_NATIVE_STRUCTURAL_BATCH_VERSION_INVALID'
    );
  });

  it('classifies structural single-file errors without compose overlap', () => {
    expect(decodeStructuralSourceWasmError(-19)).toBe('GRAPH_NATIVE_STRUCTURAL_NESTING_LIMIT');
    expect(decodeComposeFactWasmError(-19)).toBeUndefined();
    expect(STRUCTURAL_SOURCE_WASM_ERROR_CODES[-15]).toBe('GRAPH_NATIVE_OUTPUT_LIMIT_EXCEEDED');
  });
});
