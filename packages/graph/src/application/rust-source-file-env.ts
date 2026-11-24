/**
 * Legacy source.file configuration binding, retained for request compatibility
 * and the frozen test oracle. Production source.file always projects in Rust;
 * false never restores a TypeScript semantic projection path.
 *
 * Enablement is resolved once at the request/build boundary. Mid-provider live
 * env reads are not used for product decisions.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<boolean>();

export function rustSourceFileProjectionEnabledFromEnv(): boolean {
  return process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE === '1';
}

/** Resolve once; prefer an explicit request flag over ambient env. */
export function resolveRustSourceFileProjectionEnabled(configured?: boolean): boolean {
  if (configured !== undefined) return configured;
  return rustSourceFileProjectionEnabledFromEnv();
}

export function runWithRustSourceFileProjectionFlag<T>(enabled: boolean, fn: () => T): T {
  return storage.run(enabled, fn);
}

export function rustSourceFileProjectionEnabled(): boolean {
  const bound = storage.getStore();
  if (bound !== undefined) return bound;
  // Outside a request boundary (unit helpers): ambient env only.
  return rustSourceFileProjectionEnabledFromEnv();
}
