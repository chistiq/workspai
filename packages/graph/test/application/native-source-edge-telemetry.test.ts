import { expect, it } from 'vitest';
import {
  assertNativeSourceEdgesCommitted,
  nativeSourceEdgeTelemetry,
  noteNativeSourceEdges,
  runWithNativeSourceEdgeTelemetry,
} from '../../src/application/native-source-edge-telemetry.js';
it('isolates concurrent source-edge builds and requires every projected row to commit', async () => {
  const results = await Promise.all(
    [1, 2].map((count) =>
      runWithNativeSourceEdgeTelemetry(async () => {
        noteNativeSourceEdges('projected', 'provider:test', count);
        await Promise.resolve();
        for (const stage of ['sent', 'acked', 'committed'] as const)
          noteNativeSourceEdges(stage, 'provider:test', count);
        const rows = nativeSourceEdgeTelemetry();
        assertNativeSourceEdgesCommitted(rows, true);
        return rows[0]!.committed;
      })
    )
  );
  expect(results).toEqual([1, 2]);
  expect(nativeSourceEdgeTelemetry()).toEqual([]);
});
it('rejects omitted projection, TS fallback, non-finite and overflowing evidence', () => {
  const valid = {
    providerId: 'test',
    projected: 1,
    sent: 1,
    acked: 1,
    committed: 1,
    typescript: 0,
  };
  expect(() => assertNativeSourceEdgesCommitted([valid, { ...valid, projected: 0 }], true)).toThrow(
    'commit-coverage'
  );
  expect(() =>
    assertNativeSourceEdgesCommitted(
      [valid, { ...valid, projected: 0, sent: 0, acked: 0, committed: 0, typescript: 1 }],
      true
    )
  ).toThrow('typescript-rerun');
  expect(() => assertNativeSourceEdgesCommitted([{ ...valid, acked: Infinity }], true)).toThrow(
    'count'
  );
  expect(() =>
    runWithNativeSourceEdgeTelemetry(() => {
      noteNativeSourceEdges('projected', 'test', Number.MAX_SAFE_INTEGER);
      noteNativeSourceEdges('projected', 'test', 1);
    })
  ).toThrow('count-overflow');
});
