import { dirname } from 'node:path';

// Resident processes outlive individual CLI commands. Inheriting the caller's
// cwd locks that directory against rename or removal on Windows, even after
// the CLI changes directory. The host executable lives outside the session.
export function residentProcessCwd(): string | undefined {
  return process.platform === 'win32' ? dirname(process.execPath) : undefined;
}

/** Keep Rust worker-thread stacks predictable across native host platforms. */
export const NATIVE_RUST_THREAD_STACK_BYTES = 8 * 1024 * 1024;

export function nativeRustProcessEnvironment(
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const configuredStackBytes = Number(base.RUST_MIN_STACK);
  const stackBytes =
    Number.isSafeInteger(configuredStackBytes) &&
    configuredStackBytes > NATIVE_RUST_THREAD_STACK_BYTES
      ? configuredStackBytes
      : NATIVE_RUST_THREAD_STACK_BYTES;
  return { ...base, RUST_MIN_STACK: String(stackBytes) };
}
