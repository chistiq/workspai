import { AsyncLocalStorage } from 'node:async_hooks';
export type NativeCallGraphStage =
  'nativeIndexedFiles' | 'nativeQueries' | 'typescriptCandidateWalks' | 'typescriptTargetResolves';
export type NativeCallGraphCounts = Readonly<
  Record<NativeCallGraphStage, number> & {
    measurement?: import('../ports/index.js').GraphNativeCallBindBatchResult['metrics'];
  }
>;
const storage = new AsyncLocalStorage<
  Record<NativeCallGraphStage, number> & {
    measurement?: import('../ports/index.js').GraphNativeCallBindBatchResult['metrics'];
  }
>();
export function runWithNativeCallGraphTelemetry<T>(fn: () => T): T {
  return storage.run(
    {
      nativeIndexedFiles: 0,
      nativeQueries: 0,
      typescriptCandidateWalks: 0,
      typescriptTargetResolves: 0,
    },
    fn
  );
}
export function noteNativeCallGraph(stage: NativeCallGraphStage, count = 1): void {
  const state = storage.getStore();
  if (!state) return;
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(state[stage] + count))
    throw new Error('native-call-graph-count');
  state[stage] += count;
}
export function nativeCallGraphTelemetry(): NativeCallGraphCounts | undefined {
  const state = storage.getStore();
  return state ? Object.freeze({ ...state }) : undefined;
}
export function assertNativeCallGraphExecution(counts: NativeCallGraphCounts | undefined): void {
  if (
    counts &&
    (
      [
        'nativeIndexedFiles',
        'nativeQueries',
        'typescriptCandidateWalks',
        'typescriptTargetResolves',
      ] as const
    ).some((key) => !Number.isSafeInteger(counts[key]) || counts[key] < 0)
  )
    throw new Error('native-call-graph-count');
  if (!counts || counts.nativeQueries <= 0 || counts.nativeIndexedFiles <= 0)
    throw new Error('native-call-graph-no-execution');
  if (counts.typescriptCandidateWalks !== 0 || counts.typescriptTargetResolves !== 0)
    throw new Error('native-call-graph-typescript-rerun');
}

export function noteNativeCallGraphMeasurement(
  measurement: import('../ports/index.js').GraphNativeCallBindBatchResult['metrics']
): void {
  const state = storage.getStore();
  if (state && measurement) state.measurement = measurement;
}
