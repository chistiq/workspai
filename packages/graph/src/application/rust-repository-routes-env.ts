/** Compatibility controls: routes computation is now exclusively Rust-owned.
 * Historical false/off values no longer select a parallel TS implementation.
 */
export function rustRepositoryRoutesEnabledFromEnv(): boolean {
  return true;
}
export function resolveRustRepositoryRoutesEnabled(_configured?: boolean): boolean {
  return true;
}
export function runWithRustRepositoryRoutesFlag<T>(_enabled: boolean, fn: () => T): T {
  return fn();
}
export function rustRepositoryRoutesEnabled(): boolean {
  return true;
}
