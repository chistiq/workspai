import { describe, expect, it } from 'vitest';

import {
  nativeRustProcessEnvironment,
  NATIVE_RUST_THREAD_STACK_BYTES,
} from '../../src/application/native-process-env.js';

describe('native Rust process environment', () => {
  it('sets the minimum worker stack and preserves other environment values', () => {
    const source = { PATH: '/bin', RUST_MIN_STACK: '1024' };

    expect(nativeRustProcessEnvironment(source)).toEqual({
      PATH: '/bin',
      RUST_MIN_STACK: String(NATIVE_RUST_THREAD_STACK_BYTES),
    });
    expect(source.RUST_MIN_STACK).toBe('1024');
  });

  it('preserves a larger explicit worker stack', () => {
    expect(
      nativeRustProcessEnvironment({ RUST_MIN_STACK: String(NATIVE_RUST_THREAD_STACK_BYTES * 2) })
        .RUST_MIN_STACK
    ).toBe(String(NATIVE_RUST_THREAD_STACK_BYTES * 2));
  });
});
