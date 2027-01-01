import { describe, expect, it } from 'vitest';
import {
  assertNativeRepositoryRoutesExecution,
  publishNativeRepositoryRoutesTelemetry,
  runWithNativeRepositoryRoutesTelemetry,
  nativeRepositoryRoutesTelemetry,
} from '../../src/application/native-repository-routes-telemetry.js';

describe('native repository-routes telemetry', () => {
  it('publishes and asserts fail-closed no-rerun coverage', () => {
    runWithNativeRepositoryRoutesTelemetry(() => {
      publishNativeRepositoryRoutesTelemetry({
        eligibleInputs: 3,
        nativeObserve: 3,
        typescriptObserve: 0,
        explicitFallback: 0,
        rejectedInputs: 0,
      });
      const counts = nativeRepositoryRoutesTelemetry();
      expect(counts?.nativeObserve).toBe(3);
      expect(() => assertNativeRepositoryRoutesExecution(counts)).not.toThrow();
    });
  });

  it('rejects typescript observe rerun', () => {
    expect(() =>
      assertNativeRepositoryRoutesExecution({
        eligibleInputs: 1,
        nativeObserve: 1,
        typescriptObserve: 1,
        explicitFallback: 0,
        rejectedInputs: 0,
      })
    ).toThrow('native-repository-routes-typescript-rerun');
  });
});
