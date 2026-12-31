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
