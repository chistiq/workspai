import { it, expect } from 'vitest';
import {
  resolveSourcePipelineReadConcurrency,
  runWithSourcePipelineReadConcurrency,
  sourcePipelineReadConcurrency,
} from '../../src/application/rust-source-pipeline-env.js';
it('keeps concurrent read budgets isolated from live env changes', async () => {
  const previous = process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_READ_CONCURRENCY;
  try {
    process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_READ_CONCURRENCY = '2';
    const resolved = resolveSourcePipelineReadConcurrency();
    const results = await Promise.all(
      [resolved, 7].map((value) =>
        runWithSourcePipelineReadConcurrency(value, async () => {
          process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_READ_CONCURRENCY = '32';
          await Promise.resolve();
          return sourcePipelineReadConcurrency();
        })
      )
    );
    expect(results).toEqual([2, 7]);
    expect(sourcePipelineReadConcurrency()).toBe(8);
    expect(resolveSourcePipelineReadConcurrency(100)).toBe(32);
  } finally {
    if (previous === undefined) delete process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_READ_CONCURRENCY;
    else process.env.WORKSPAI_GRAPH_SOURCE_PIPELINE_READ_CONCURRENCY = previous;
  }
});
