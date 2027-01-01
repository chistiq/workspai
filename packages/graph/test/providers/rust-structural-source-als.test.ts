import { describe, expect, it } from 'vitest';

import {
  readRustStructuralSourceFromEnv,
  resolveRustStructuralSourceDefault,
  runWithRustStructuralSourceFlag,
  rustStructuralSourceInvocationEnabled,
} from '../../src/providers/rust-structural-source-env.js';

describe('rust structural source ALS', () => {
  it('isolates concurrent request-scoped flags from env and each other', async () => {
    const previous = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
    const previousKernel = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    try {
      delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      expect(readRustStructuralSourceFromEnv()).toBe(false);
      expect(rustStructuralSourceInvocationEnabled()).toBe(false);
      expect(resolveRustStructuralSourceDefault({ kernelRequested: false })).toBe(false);
      expect(resolveRustStructuralSourceDefault({ kernelRequested: true })).toBe(true);

      process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
      expect(readRustStructuralSourceFromEnv()).toBe(true);
      process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '0';
      expect(readRustStructuralSourceFromEnv()).toBe(false);
      expect(resolveRustStructuralSourceDefault({ kernelRequested: true })).toBe(false);
      delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;

      const [off, on] = await Promise.all([
        runWithRustStructuralSourceFlag(false, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
          return rustStructuralSourceInvocationEnabled();
        }),
        runWithRustStructuralSourceFlag(true, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
          return rustStructuralSourceInvocationEnabled();
        }),
      ]);

      expect(off).toBe(false);
      expect(on).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
      else process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = previous;
      if (previousKernel === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
      else process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = previousKernel;
    }
  });
});
