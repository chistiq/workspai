import { expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import type {
  GraphNativeCallGraphFile,
  GraphNativeCallBindBatchRequest,
} from '../../src/ports/index.js';
import { encodeCallBindBatchRequest } from '../../src/providers/rust-call-bind-wire.js';
const symbols = [
  { locator: 'b.ts', name: 'twin', detail: 'function', generated: false },
  { locator: 'a.ts', name: 'run', detail: 'function', generated: false },
];
const file = (
  locator: string,
  options: Partial<GraphNativeCallGraphFile> = {}
): GraphNativeCallGraphFile => ({
  locator,
  namedImports: true,
  python: false,
  local: [],
  visible: [],
  defaults: [],
  imported: [],
  peers: [],
  bindings: [],
  exports: [],
  reexports: [],
  ...options,
});
const query = (name: string) => ({ fileIndex: 0, name, local: [], imported: [], peers: [] });
it.each(['named', 'rename', 'default', 'reexport'] as const)(
  'Rust shared indexes resolve %s candidates without per-query tables',
  async (mode) => {
    const port = (await loadNodeBundledGraphNativePort())!;
    const input: GraphNativeCallBindBatchRequest = {
      symbols,
      indexedFiles: [
        file('a.ts', {
          local: [1],
          visible: [1],
          bindings: [
            {
              locator: mode === 'reexport' ? 'barrel.ts' : 'b.ts',
              localName: 'alias',
              exportedName: mode === 'default' ? 'default' : mode === 'rename' ? 'renamed' : 'twin',
            },
          ],
        }),
        file('b.ts', { local: [0], visible: [0], defaults: [0], exports: [['renamed', 'twin']] }),
        file('barrel.ts', {
          reexports: [{ locator: 'b.ts', exportedName: 'twin', sourceExportedName: 'twin' }],
        }),
      ],
      queries: [query('alias'), query('alias'), query('run'), query('missing')],
    };
    const result = port.resolveCallTargetsBatch!(input);
    expect(result.status).toBe('complete');
    expect(result.results).toEqual([
      { kind: 'target', symbol: symbols[0], symbolIndex: 0 },
      { kind: 'target', symbol: symbols[0], symbolIndex: 0 },
      { kind: 'target', symbol: symbols[1], symbolIndex: 1 },
      { kind: 'none' },
    ]);
    expect(new DataView(encodeCallBindBatchRequest(input).buffer).getUint32(4, true)).toBe(2);
  }
);
it('rejects out-of-range graph and expanded query indexes at the host boundary', () => {
  const input: GraphNativeCallBindBatchRequest = {
    symbols,
    indexedFiles: [file('a.ts', { local: [0] })],
    queries: [query('twin')],
  };
  expect(() =>
    encodeCallBindBatchRequest({ ...input, queries: [{ ...query('twin'), fileIndex: 0.5 }] })
  ).toThrow('file-index');
  expect(() =>
    encodeCallBindBatchRequest({ ...input, queries: [{ ...query('twin'), local: [0] }] })
  ).toThrow('expanded-query');
  expect(() =>
    encodeCallBindBatchRequest({ ...input, indexedFiles: [file('a.ts', { local: [2] })] })
  ).toThrow('index');
});

it('indexed responses detach symbols and reject malformed references before reuse', async () => {
  const { decodeCallBindBatchResponse } =
    await import('../../src/providers/rust-call-bind-wire.js');
  const wire = new Uint8Array(24);
  wire.set(new TextEncoder().encode('CTBB'));
  const view = new DataView(wire.buffer);
  view.setUint32(4, 2, true);
  view.setUint32(8, 2, true);
  const caller = { ...symbols[0]! };
  const result = decodeCallBindBatchResponse(wire, 2, [caller]);
  expect(Object.isFrozen(caller)).toBe(false);
  caller.name = 'changed';
  expect(result[0]).toEqual({ kind: 'target', symbol: symbols[0], symbolIndex: 0 });
  if (result[0]?.kind === 'target' && result[1]?.kind === 'target')
    expect(result[0].symbol).toBe(result[1].symbol);
  expect(() => decodeCallBindBatchResponse(wire, 2)).toThrow('requires symbols');
  expect(() => decodeCallBindBatchResponse(wire.subarray(0, 20), 2, symbols)).toThrow('length');
  view.setUint32(16, symbols.length, true);
  expect(() => decodeCallBindBatchResponse(wire, 2, symbols)).toThrow('index');
  view.setUint32(16, 0xffffffff, true);
  view.setUint32(20, 0xfffffffe, true);
  expect(decodeCallBindBatchResponse(wire, 2, symbols)).toEqual([
    { kind: 'none' },
    { kind: 'ambiguous' },
  ]);
  view.setUint32(12, 1, true);
  expect(() => decodeCallBindBatchResponse(wire, 2, symbols)).toThrow('reserved');
});
