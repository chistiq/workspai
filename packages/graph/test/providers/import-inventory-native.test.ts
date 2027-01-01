import { expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { selectImportInventoryNative } from '../../src/providers/import-inventory-native.js';
import {
  matrixSourceExtractionBudget,
  selectBalancedMatrixSources,
} from '../../src/providers/matrix-source-language.js';
it('preserves balanced locale order, duplicate locator membership and coverage counts on large multilingual inventories', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const extensions = [
    'py',
    'go',
    'java',
    'cs',
    'rs',
    'c',
    'h',
    'm',
    'mm',
    'php',
    'rb',
    'swift',
    'ex',
    'kt',
  ];
  const eligible = Array.from(
    { length: 10_200 },
    (_, i) => `src/${String(i).padStart(6, '0')}.${extensions[i % extensions.length]}`
  );
  eligible.push('src/répétition.py', 'src/répétition.py', 'src/re\u0301pe\u0301tition.py');
  eligible.sort((a, b) => a.localeCompare(b));
  const expected = new Set(
    selectBalancedMatrixSources(eligible, matrixSourceExtractionBudget(eligible.length))
  );
  const locators = ['README.md', ...eligible].sort((a, b) => a.localeCompare(b));
  const result = selectImportInventoryNative(native, 'language', true, locators);
  expect(result.eligibleCount).toBe(eligible.length);
  expect(result.selected.map((row) => locators[row.index])).toEqual(
    eligible.filter((locator) => expected.has(locator))
  );
  expect(result.matched).toHaveLength(12);
  const all = selectImportInventoryNative(native, 'language', false, locators);
  expect(all.selected).toHaveLength(eligible.length);
  expect(
    selectImportInventoryNative(native, 'ecmascript', false, ['x.RS', '.ts', 'a.CTS', 'a.CJS'])
      .selected
  ).toEqual([
    { index: 2, language: 'node' },
    { index: 3, language: 'node' },
  ]);
});
it('rejects malformed counts, ownership, profile languages and trailing bytes', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const valid = Buffer.concat([
    Buffer.from('PIN1'),
    Buffer.from([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    Buffer.from([4, 0, 0, 0]),
    Buffer.from('node'),
    Buffer.from([0, 0, 0, 0, 4, 0, 0, 0]),
    Buffer.from('node'),
  ]);
  let wire: Uint8Array = valid;
  const port = {
    ...native,
    sourcePipelineCommand: () => ({ status: 'complete' as const, bytes: wire }),
  };
  expect(selectImportInventoryNative(port, 'ecmascript', false, ['a.ts']).selected).toHaveLength(1);
  for (let end = 0; end < valid.length; end++) {
    wire = valid.subarray(0, end);
    expect(() => selectImportInventoryNative(port, 'ecmascript', false, ['a.ts'])).toThrow();
  }
  wire = Buffer.concat([valid, Buffer.from([0])]);
  expect(() => selectImportInventoryNative(port, 'ecmascript', false, ['a.ts'])).toThrow();
  wire = valid;
  expect(() => selectImportInventoryNative(port, 'language', false, ['a.ts'])).toThrow('language');
  const bad = Buffer.from(valid);
  bad.writeUInt32LE(1, 24);
  wire = bad;
  expect(() => selectImportInventoryNative(port, 'ecmascript', false, ['a.ts'])).toThrow('index');
});
