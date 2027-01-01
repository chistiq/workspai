import { expect, it } from 'vitest';
import { assessNativeBuildParity } from '../../scripts/safe-path-build-parity.js';

it('reports equal partial builds as matching digests without qualifying completion', () => {
  expect(
    assessNativeBuildParity([
      { status: 'partial', nativeFactDigest: 'same' },
      { status: 'partial', nativeFactDigest: 'same' },
    ])
  ).toEqual({ digestMatch: true, buildsComplete: false, digests: ['same'] });
});
it('requires every digest, a nonempty cohort and genuinely complete coverage independently', () => {
  expect(assessNativeBuildParity([]).digestMatch).toBe(false);
  expect(assessNativeBuildParity([{ status: 'complete', nativeFactDigest: '' }]).digestMatch).toBe(
    false
  );
  expect(
    assessNativeBuildParity([{ status: 'complete', nativeFactDigest: 'a' }, { status: 'complete' }])
      .digestMatch
  ).toBe(false);
  expect(
    assessNativeBuildParity([
      { status: 'complete', nativeFactDigest: 'a' },
      { status: 'complete', nativeFactDigest: 'b' },
    ]).digestMatch
  ).toBe(false);
  expect(
    assessNativeBuildParity([
      { status: 'complete', nativeFactDigest: 'a' },
      { status: 'complete', nativeFactDigest: 'a' },
    ])
  ).toEqual({ buildsComplete: true, digestMatch: true, digests: ['a'] });
});
