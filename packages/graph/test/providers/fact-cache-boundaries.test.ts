import { it, expect } from 'vitest';
import {
  contentAddressedFactKey,
  contentAddressedCompute,
  contentAddressedGet,
  contentAddressedPutIfAbsent,
  contentAddressedPutTrustedFrozenIfAbsent,
  createContentAddressedFactSession,
  disposeContentAddressedFactSession,
  runWithContentAddressedFactSession,
  runWithOwnedContentAddressedFactSession,
} from '../../src/providers/content-addressed-facts.js';
const key = contentAddressedFactKey({
  extractorId: 'demo',
  extractorVersion: '1',
  contentDigest: 'ab'.repeat(32),
});
it('rejects malformed keys and writes to disposed sessions without overwriting existing snapshots', async () => {
  const cache = createContentAddressedFactSession();
  const value = Object.freeze({ n: 1 });
  const store = [contentAddressedPutIfAbsent, contentAddressedPutTrustedFrozenIfAbsent];
  await runWithOwnedContentAddressedFactSession(cache, () => {
    expect(contentAddressedCompute('invalid', () => 42)).toBe(42);
    expect(contentAddressedPutIfAbsent(key, value)).toBe(true);
    for (const put of store) {
      expect(put('invalid', value)).toBe(false);
      expect(put(key, Object.freeze({ n: 2 }))).toBe(false);
    }
  });
  runWithContentAddressedFactSession(cache, () => {
    expect(contentAddressedGet(key)).toEqual(value);
    disposeContentAddressedFactSession();
    for (const put of store) expect(() => put(key, value)).toThrow(/disposed/);
  });
  expect(() => runWithContentAddressedFactSession({ ...cache }, () => 0)).toThrow(/owned/);
});
it('isolates implicit sessions even after a failed build', async () => {
  await expect(
    runWithOwnedContentAddressedFactSession(undefined, async () => {
      const shared = { n: 1 };
      const value = { a: shared, b: shared };
      expect(contentAddressedPutIfAbsent(key, value)).toBe(true);
      expect(contentAddressedGet(key)).toEqual(value);
      throw new Error('interrupted');
    })
  ).rejects.toThrow('interrupted');
  await runWithOwnedContentAddressedFactSession(undefined, () =>
    expect(contentAddressedGet(key)).toBeUndefined()
  );
});
