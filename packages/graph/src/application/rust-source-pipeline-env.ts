/**
 * Legacy request flag retained for compatibility and independent test oracles.
 * Product source-declarations always executes SP1, including when this is false.
 *
 * Enablement is resolved once at the request/build boundary.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<boolean>();

export function rustSourcePipelineEnabledFromEnv(): boolean {
  return process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_PIPELINE === '1';
}

export function resolveRustSourcePipelineEnabled(configured?: boolean): boolean {
  if (configured !== undefined) return configured;
  return rustSourcePipelineEnabledFromEnv();
}

export function runWithRustSourcePipelineFlag<T>(enabled: boolean, fn: () => T): T {
  return storage.run(enabled, fn);
}

export function rustSourcePipelineEnabled(): boolean {
  const bound = storage.getStore();
  if (bound !== undefined) return bound;
  return rustSourcePipelineEnabledFromEnv();
}

const readConcurrencyStorage = new AsyncLocalStorage<number>();
export function resolveSourcePipelineReadConcurrency(configured?: number): number {
  const value =
    configured ?? Number(process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_READ_CONCURRENCY ?? 8);
  return Number.isFinite(value) ? Math.max(1, Math.min(32, Math.trunc(value))) : 8;
}
export function runWithSourcePipelineReadConcurrency<T>(value: number, fn: () => T): T {
  return readConcurrencyStorage.run(value, fn);
}
export function sourcePipelineReadConcurrency(): number {
  return readConcurrencyStorage.getStore() ?? 8;
}
