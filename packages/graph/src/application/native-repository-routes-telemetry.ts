import { AsyncLocalStorage } from 'node:async_hooks';

/** Product evidence for opted-in Rust repository-routes observation. */
export type NativeRepositoryRoutesCounts = Readonly<{
  eligibleInputs: number;
  nativeObserve: number;
  typescriptObserve: number;
  explicitFallback: number;
  rejectedInputs: number;
}>;

type MutableCounts = {
  -readonly [K in keyof NativeRepositoryRoutesCounts]: number;
};

const storage = new AsyncLocalStorage<MutableCounts>();

export function runWithNativeRepositoryRoutesTelemetry<T>(fn: () => T): T {
  return storage.run(
    {
      eligibleInputs: 0,
      nativeObserve: 0,
      typescriptObserve: 0,
      explicitFallback: 0,
      rejectedInputs: 0,
    },
    fn
  );
}

export function publishNativeRepositoryRoutesTelemetry(counts: NativeRepositoryRoutesCounts): void {
  const state = storage.getStore();
  if (!state) return;
  for (const key of Object.keys(state) as (keyof MutableCounts)[]) {
    const value = counts[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error('native-repository-routes-count');
    }
    state[key] = value;
  }
}

export function nativeRepositoryRoutesTelemetry(): NativeRepositoryRoutesCounts | undefined {
  const state = storage.getStore();
  return state ? Object.freeze({ ...state }) : undefined;
}

/** Cold opt-in qualification: native observe ran; TS observe did not. */
export function assertNativeRepositoryRoutesExecution(
  counts: NativeRepositoryRoutesCounts | undefined
): void {
  if (!counts) throw new Error('native-repository-routes-execution-required');
  for (const key of [
    'eligibleInputs',
    'nativeObserve',
    'typescriptObserve',
    'explicitFallback',
    'rejectedInputs',
  ] as const) {
    if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) {
      throw new Error('native-repository-routes-count');
    }
  }
  if (counts.eligibleInputs === 0 || counts.nativeObserve === 0) {
    throw new Error('native-repository-routes-no-execution');
  }
  if (counts.nativeObserve !== counts.eligibleInputs) {
    throw new Error('native-repository-routes-coverage');
  }
  if (counts.typescriptObserve !== 0) {
    throw new Error('native-repository-routes-typescript-rerun');
  }
  if (counts.explicitFallback !== 0 || counts.rejectedInputs !== 0) {
    throw new Error('native-repository-routes-fallback');
  }
}
