import { describe, expect, it } from 'vitest';

import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';

describe('native call-bind batch product parity', () => {
  it('matches TypeScript resolveCallTarget outcomes for local/import/ambiguous/none', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native).toBeTruthy();
    expect(native!.resolveCallTargetsBatch).toBeTypeOf('function');
    const batch = native!.resolveCallTargetsBatch!({
      symbols: [
        { locator: 'a.ts', name: 'foo', detail: 'function', generated: false },
        { locator: 'b.ts', name: 'foo', detail: 'function', generated: false },
        { locator: 'c.ts', name: 'foo', detail: 'function', generated: false },
        { locator: 'gen.ts', name: 'foo', detail: 'function', generated: true },
      ],
      queries: [
        { name: 'foo', local: [0], imported: [1], peers: [] },
        { name: 'foo', local: [], imported: [1, 2], peers: [] },
        { name: 'foo', local: [], imported: [], peers: [3] },
        { name: 'missing', local: [0], imported: [], peers: [] },
      ],
    });
    expect(batch.status).toBe('complete');
    expect(batch.results).toEqual([
      {
        kind: 'target',
        symbol: { locator: 'a.ts', name: 'foo', detail: 'function', generated: false },
      },
      { kind: 'ambiguous' },
      {
        kind: 'target',
        symbol: { locator: 'gen.ts', name: 'foo', detail: 'function', generated: true },
      },
      { kind: 'none' },
    ]);
  });
});
