import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const { sampleProcessTreeRssAudited } = createRequire(import.meta.url)(
  '../../scripts/process-tree-rss.mjs'
) as {
  sampleProcessTreeRssAudited: (
    pid: number,
    sample: (pid: number) => { coverage: string; mb: number | null }
  ) => {
    sample: { coverage: string; mb: number | null };
    initialPartialSamples: number;
    retrySamples: number;
    comparable: boolean;
  };
};

describe('RSS retry audit', () => {
  it('keeps an initial partial visible after a successful retry', () => {
    let calls = 0;
    const result = sampleProcessTreeRssAudited(123, () =>
      ++calls === 1 ? { coverage: 'partial', mb: null } : { coverage: 'complete', mb: 50 }
    );
    expect(calls).toBe(2);
    expect(result.sample.mb).toBe(50);
    expect(result.initialPartialSamples).toBe(1);
    expect(result.retrySamples).toBe(1);
    expect(result.comparable).toBe(false);
  });

  it('does not retry or qualify an error', () => {
    let calls = 0;
    const result = sampleProcessTreeRssAudited(123, () => {
      calls++;
      return { coverage: 'error', mb: null };
    });
    expect(calls).toBe(1);
    expect(result.retrySamples).toBe(0);
    expect(result.comparable).toBe(false);
  });

  it('qualifies a complete initial observation without retry', () => {
    const result = sampleProcessTreeRssAudited(123, () => ({ coverage: 'complete', mb: 50 }));
    expect(result.comparable).toBe(true);
    expect(result.initialPartialSamples).toBe(0);
    expect(result.retrySamples).toBe(0);
  });
});
