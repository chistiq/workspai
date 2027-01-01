import { AsyncLocalStorage } from 'node:async_hooks';

/** Request-local product evidence for mandatory Rust source pipeline (SP1). */
export type NativeSourcePipelineCounts = Readonly<{
  eligibleInputs: number;
  uniqueInputs: number;
  consumers: number;
  nativeExecution: number;
  projectedLocators: number;
  explicitFallback: number;
  rejectedInputs: number;
  typescriptFactProject: number;
  typescriptCallBind: number;
  typescriptIdentityHash: number;
}>;

type MutableCounts = {
  -readonly [K in keyof NativeSourcePipelineCounts]: number;
};

const storage = new AsyncLocalStorage<MutableCounts>();

export function runWithNativeSourcePipelineTelemetry<T>(fn: () => T): T {
  return storage.run(
    {
      eligibleInputs: 0,
      uniqueInputs: 0,
      consumers: 0,
      nativeExecution: 0,
      projectedLocators: 0,
      explicitFallback: 0,
      rejectedInputs: 0,
      typescriptFactProject: 0,
      typescriptCallBind: 0,
      typescriptIdentityHash: 0,
    },
    fn
  );
}

export function publishNativeSourcePipelineTelemetry(counts: NativeSourcePipelineCounts): void {
  const state = storage.getStore();
  if (!state) return;
  for (const key of Object.keys(state) as (keyof MutableCounts)[]) {
    const value = counts[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error('native-source-pipeline-count');
    }
    state[key] = value;
  }
}

export function nativeSourcePipelineTelemetry(): NativeSourcePipelineCounts | undefined {
  const state = storage.getStore();
  return state ? Object.freeze({ ...state }) : undefined;
}

/** Cold qualification: native ran; TS fact/bind/identity compute did not. */
export function assertNativeSourcePipelineExecution(
  counts: NativeSourcePipelineCounts | undefined
): void {
  if (!counts) throw new Error('native-source-pipeline-execution-required');
  for (const key of [
    'eligibleInputs',
    'uniqueInputs',
    'consumers',
    'nativeExecution',
    'projectedLocators',
    'explicitFallback',
    'rejectedInputs',
    'typescriptFactProject',
    'typescriptCallBind',
    'typescriptIdentityHash',
  ] as const) {
    if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) {
      throw new Error('native-source-pipeline-count');
    }
  }
  if (
    counts.nativeExecution === 0 ||
    counts.projectedLocators === 0 ||
    counts.uniqueInputs === 0 ||
    counts.consumers === 0
  ) {
    throw new Error('native-source-pipeline-no-execution');
  }
  if (
    counts.consumers < counts.uniqueInputs ||
    counts.projectedLocators !== counts.consumers ||
    counts.consumers !== counts.eligibleInputs ||
    counts.nativeExecution !== counts.uniqueInputs
  ) {
    throw new Error('native-source-pipeline-coverage');
  }
  if (
    counts.typescriptFactProject !== 0 ||
    counts.typescriptCallBind !== 0 ||
    counts.typescriptIdentityHash !== 0
  ) {
    throw new Error('native-source-pipeline-typescript-rerun');
  }
  if (counts.explicitFallback !== 0 || counts.rejectedInputs !== 0) {
    throw new Error('native-source-pipeline-fallback');
  }
}
