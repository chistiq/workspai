import { AsyncLocalStorage } from 'node:async_hooks';

export const RUST_STRUCTURAL_SOURCE_CONTRACT_VERSION = 15;

const structuralSourceFlag = new AsyncLocalStorage<boolean>();

/**
 * Explicit `1`/`0` wins. When unset, defaults from the resolved request kernel
 * flag (not a live process-env kernel read at extraction time).
 */
export function resolveRustStructuralSourceDefault(input: {
  readonly kernelRequested: boolean;
}): boolean {
  const raw = process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE;
  if (raw === '1') return true;
  if (raw === '0') return false;
  return input.kernelRequested;
}

/**
 * CLI/legacy entrypoints without a resolved request: explicit structural env, else
 * process compose-kernel env. Prefer {@link resolveRustStructuralSourceDefault}
 * at product API boundaries after nativeInput resolution.
 */
export function readRustStructuralSourceFromEnv(): boolean {
  return resolveRustStructuralSourceDefault({
    kernelRequested: process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL === '1',
  });
}

export function runWithRustStructuralSourceFlag<T>(enabled: boolean, fn: () => T): T {
  return structuralSourceFlag.run(enabled, fn);
}

/** Invocation-scoped flag when set; otherwise env for legacy CLI entrypoints. */
export function rustStructuralSourceInvocationEnabled(): boolean {
  const scoped = structuralSourceFlag.getStore();
  if (scoped !== undefined) return scoped;
  return readRustStructuralSourceFromEnv();
}

/**
 * Opt-in WASM call-target bind batch. Default off: resolveCallTarget is tiny in
 * TS, while CTBR wire encode dominated OpenBot call-bind (~126ms → ~360ms).
 * Keep ABI + parity tests; enable with WORKSPAI_GRAPH_NATIVE_CALL_BIND=1 for
 * no-rerun / A/B probes only until candidate collection migrates.
 */
export function rustNativeCallBindEnabled(): boolean {
  return process.env.WORKSPAI_GRAPH_NATIVE_CALL_BIND === '1';
}
