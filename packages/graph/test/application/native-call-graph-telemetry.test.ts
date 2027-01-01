import { expect, it } from 'vitest';
import {
  assertNativeCallGraphExecution,
  nativeCallGraphTelemetry,
  noteNativeCallGraph,
  runWithNativeCallGraphTelemetry,
} from '../../src/application/native-call-graph-telemetry.js';
it('isolates concurrent builds and rejects false no-rerun evidence', async () => {
  const samples = await Promise.all(
    [2, 7].map((count) =>
      runWithNativeCallGraphTelemetry(async () => {
        noteNativeCallGraph('nativeIndexedFiles', 1);
        await Promise.resolve();
        noteNativeCallGraph('nativeQueries', count);
        const result = nativeCallGraphTelemetry()!;
        assertNativeCallGraphExecution(result);
        return result;
      })
    )
  );
  expect(samples.map((s) => s.nativeQueries)).toEqual([2, 7]);
  expect(nativeCallGraphTelemetry()).toBeUndefined();
  expect(() =>
    assertNativeCallGraphExecution({ ...samples[0]!, typescriptCandidateWalks: 1 })
  ).toThrow('rerun');
  expect(() => assertNativeCallGraphExecution({ ...samples[0]!, nativeQueries: Infinity })).toThrow(
    'count'
  );
  expect(() => assertNativeCallGraphExecution({ ...samples[0]!, nativeQueries: 0 })).toThrow(
    'no-execution'
  );
  runWithNativeCallGraphTelemetry(() =>
    expect(() => noteNativeCallGraph('nativeQueries', -1)).toThrow('count')
  );
});
