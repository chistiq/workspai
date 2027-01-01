import { expect, it } from 'vitest';
import {
  assertNativeSourcePipelineExecution,
  nativeSourcePipelineTelemetry,
  publishNativeSourcePipelineTelemetry,
  runWithNativeSourcePipelineTelemetry,
} from '../../src/application/native-source-pipeline-telemetry.js';

const good = {
  eligibleInputs: 3,
  uniqueInputs: 2,
  consumers: 3,
  nativeExecution: 2,
  projectedLocators: 3,
  explicitFallback: 0,
  rejectedInputs: 0,
  typescriptFactProject: 0,
  typescriptCallBind: 0,
  typescriptIdentityHash: 0,
} as const;

it('publishes isolated no-rerun evidence and rejects dual-path counts', async () => {
  const samples = await Promise.all(
    [2, 5].map((uniqueInputs) =>
      runWithNativeSourcePipelineTelemetry(async () => {
        publishNativeSourcePipelineTelemetry({
          ...good,
          uniqueInputs,
          nativeExecution: uniqueInputs,
          consumers: uniqueInputs + 1,
          projectedLocators: uniqueInputs + 1,
          eligibleInputs: uniqueInputs + 1,
        });
        await Promise.resolve();
        const result = nativeSourcePipelineTelemetry()!;
        assertNativeSourcePipelineExecution(result);
        return result;
      })
    )
  );
  expect(samples.map((s) => s.uniqueInputs)).toEqual([2, 5]);
  expect(nativeSourcePipelineTelemetry()).toBeUndefined();
  expect(() => assertNativeSourcePipelineExecution({ ...good, typescriptFactProject: 1 })).toThrow(
    'rerun'
  );
  expect(() => assertNativeSourcePipelineExecution({ ...good, typescriptCallBind: 1 })).toThrow(
    'rerun'
  );
  expect(() => assertNativeSourcePipelineExecution({ ...good, explicitFallback: 1 })).toThrow(
    'fallback'
  );
  expect(() => assertNativeSourcePipelineExecution({ ...good, nativeExecution: 0 })).toThrow(
    'no-execution'
  );
  expect(() => assertNativeSourcePipelineExecution(undefined)).toThrow('required');
});

it.each([
  { ...good, eligibleInputs: 4 },
  { ...good, nativeExecution: 1 },
  { ...good, nativeExecution: 3 },
])('rejects incomplete or duplicate native coverage: %j', (counts) => {
  expect(() => assertNativeSourcePipelineExecution(counts)).toThrow('coverage');
});
