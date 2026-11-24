export const PROVIDER_PULL_SLOW_PHASES = [
  'prepare',
  'symbol-index',
  'reexport-index',
  'call-bind',
  'fact-project',
  'native-source-edge-encode',
  'native-source-pack',
  'native-source-allocate',
  'native-source-wasm',
  'native-source-analyze',
  'native-source-bind',
  'native-source-index',
  'native-source-project',
  'native-source-copy',
  'native-source-decode',
  'yield-batch',
  /** Host post-yield aggregate; prefer exclusive sub-phases below when instrumented. */
  'batch-admit',
  'batch-admit-validate',
  'batch-admit-compact-pack',
  'batch-admit-compact-execute',
  'batch-admit-compact-decode',
  'batch-admit-compact-detach',
  'batch-admit-snapshot',
  'batch-admit-snapshot-detach',
  'batch-admit-snapshot-isolate',
  'batch-admit-snapshot-isolate-clone',
  'batch-admit-snapshot-isolate-freeze',
  'batch-admit-snapshot-adopt',
  'batch-admit-rebind',
  'delivery-read',
  'delivery-project',
  'build-read',
  'build-project',
  'esm-read',
  'source-language-project',
  'entrypoint-read',
  'entrypoint-project',
  'language-import-read',
  'language-import-scan',
  'language-import-sort',
  'language-import-project',
  'esm-mask',
  'esm-scan',
  'esm-mask-scan',
  'esm-resolve',
  'esm-project',
  'source-file-identity',
  'source-file-project',
  'route-read',
  'route-observe',
  'route-pack',
  'route-allocate',
  'route-wasm',
  'route-copy',
  'route-decode',
  'route-project',
  'other',
] as const;

export type ProviderPullSlowPhase = (typeof PROVIDER_PULL_SLOW_PHASES)[number];

export type ProviderPullPhaseMs = Readonly<Partial<Record<ProviderPullSlowPhase, number>>>;

export interface GraphProviderPullTelemetry {
  setPhase(phase: ProviderPullSlowPhase): void;
  beginPullAccumulation(): void;
  finishPullAccumulation(): ProviderPullSlowPhase;
  lastAccumulatedPhaseMs(): ProviderPullPhaseMs;
  phaseAtPull(): ProviderPullSlowPhase;
  resetPhase(): void;
}
