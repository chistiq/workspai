import { it, expect } from 'vitest';
import { mapPipelineReadPool } from '../../src/providers/source-declarations-pipeline.js';
it('drains active reads after failure and stops scheduling additional inputs', async () => {
  let releaseFailure!: () => void;
  let releaseActive!: () => void;
  const failureGate = new Promise<void>((r) => {
    releaseFailure = r;
  });
  const activeGate = new Promise<void>((r) => {
    releaseActive = r;
  });
  const started: number[] = [];
  let settled = false;
  const result = mapPipelineReadPool([0, 1, 2, 3], 2, async (value) => {
    started.push(value);
    if (value === 0) {
      await failureGate;
      throw Error('read-failed');
    }
    await activeGate;
    return value;
  });
  const captured = result.catch((error) => {
    settled = true;
    return error;
  });
  releaseFailure();
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(started).toEqual([0, 1]);
  releaseActive();
  expect((await captured).message).toBe('read-failed');
  expect(started).toEqual([0, 1]);
});
