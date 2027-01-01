import { expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { matchCodeownersNative } from '../../src/providers/codeowners-native.js';
import type { GraphNativePort } from '../../src/ports/index.js';

it('matches paths with ordered CODEOWNERS rules and returns unsupported line numbers', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled Rust port');
  const source = new TextEncoder().encode(
    '* @default\n/src/** @team/core @alice\n/src/private/ @security\ninvalid-rule\n'
  );
  const result = matchCodeownersNative(native, source, [
    'src/a.ts',
    'src/private/key.ts',
    'README.md',
    'other/src/a.ts',
  ]);
  expect(result.invalidLines).toEqual([4]);
  expect(result.matches).toEqual([
    { fileIndex: 0, line: 2, pattern: '/src/**', owners: ['@alice', '@team/core'] },
    { fileIndex: 1, line: 3, pattern: '/src/private/', owners: ['@security'] },
    { fileIndex: 2, line: 1, pattern: '*', owners: ['@default'] },
    { fileIndex: 3, line: 1, pattern: '*', owners: ['@default'] },
  ]);
});

it('fails closed when the native matcher returns malformed bytes', () => {
  const native = {
    sourcePipelineCommand: () => ({
      status: 'complete' as const,
      bytes: new Uint8Array([1, 2, 3]),
    }),
  } as unknown as GraphNativePort;
  expect(() => matchCodeownersNative(native, new Uint8Array(), [])).toThrow('codeowners-wire');
});
