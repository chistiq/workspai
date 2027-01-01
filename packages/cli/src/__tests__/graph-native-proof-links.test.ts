import { describe, expect, it } from 'vitest';
import { captureGraphConsumerExecution } from '../graph-consumer-execution.js';
import { withWorkspaceProofLinkSession } from '../graph-package-workspace-algorithms.js';

describe('Rust compatibility proof link transport', () => {
  it('streams a long evidence list and preserves first-seen order across frames and self edges', async () => {
    const collected: number[][] = [[], []];
    const result = await captureGraphConsumerExecution('proof-links', () =>
      withWorkspaceProofLinkSession(
        2,
        (updates) => {
          for (const [entity, proofs] of updates as Array<[number, number[]]>) {
            for (const proof of proofs) collected[entity].push(proof);
          }
        },
        (append) => {
          append(
            0,
            1,
            Array.from({ length: 200_001 }, (_, id) => id)
          );
          append(0, 0, [5, 3, 200_001, 2, 200_001]);
          append(0, 1, [5, 200_000]);
        }
      )
    );
    expect(collected[0]).toHaveLength(200_002);
    expect(collected[1]).toHaveLength(200_001);
    expect(collected[0][0]).toBe(0);
    expect(collected[0].at(-1)).toBe(200_001);
    expect(collected[1].at(-1)).toBe(200_000);
    const appends = result.evidence.events.filter(
      (event) => event.operation === 'workspace-proof-links-append'
    );
    expect(appends.length).toBeGreaterThan(1);
    expect(appends.every((event) => (event.requestBytes ?? Infinity) <= 1024 * 1024 + 20)).toBe(
      true
    );
  });
  it('releases native ownership after a failed host decode', () => {
    expect(() =>
      withWorkspaceProofLinkSession(
        1,
        () => {
          throw new Error('decode-failure');
        },
        (append) => append(0, 0, [1])
      )
    ).toThrow('decode-failure');
    expect(
      withWorkspaceProofLinkSession(
        0,
        () => {
          throw new Error('unexpected-update');
        },
        () => 'next-session'
      )
    ).toBe('next-session');
  });
});
