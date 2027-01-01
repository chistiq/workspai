/**
 * Fail-closed git helpers for safe-path identity digests.
 * Process failures (ENOBUFS, SIGTERM, spawn errors, null status) must never be
 * treated as a successful diff/status result.
 */
import { spawnSync as defaultSpawnSync } from 'node:child_process';

/** Bounded stdout/stderr capture; still fail-closed if the OS/process truncates. */
export const SAFE_PATH_GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * @typedef {{
 *   status: number | null;
 *   signal: NodeJS.Signals | null;
 *   error: Error | null | undefined;
 *   stdout: string;
 *   stderr: string;
 * }} SafePathGitResult
 */

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ maxBuffer?: number, spawnSync?: typeof defaultSpawnSync }} [options]
 * @returns {SafePathGitResult}
 */
export function runGit(args, cwd, options = {}) {
  const spawn = options.spawnSync ?? defaultSpawnSync;
  const result = spawn('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? SAFE_PATH_GIT_MAX_BUFFER,
    shell: false,
  });
  return {
    status: result.status,
    signal: result.signal ?? null,
    error: result.error,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  };
}

/**
 * True only for a normally exited process with status 0 (no signal, no spawn error).
 * @param {SafePathGitResult} result
 */
export function gitExitedCleanly(result) {
  return (
    result.error == null &&
    result.signal == null &&
    typeof result.status === 'number' &&
    result.status === 0
  );
}

/**
 * @param {SafePathGitResult} result
 * @param {string[]} args
 * @param {string} cwd
 */
export function formatGitFailure(result, args, cwd) {
  const parts = [
    `git ${args.join(' ')} failed in ${cwd}`,
    `status=${String(result.status)}`,
    `signal=${String(result.signal)}`,
  ];
  if (result.error) {
    const code =
      'code' in result.error && result.error.code != null
        ? String(result.error.code)
        : result.error.name;
    parts.push(`error=${code}:${result.error.message}`);
  }
  const stderr = result.stderr.trim();
  if (stderr) parts.push(stderr.slice(0, 400));
  return parts.join(' ');
}

/**
 * Require a clean git exit (status 0). Diffs without `--exit-code` exit 0 when
 * differences exist; do not treat null-status / signal / ENOBUFS as exit 1.
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ maxBuffer?: number, spawnSync?: typeof defaultSpawnSync }} [options]
 */
export function requireGitStdout(args, cwd, options = {}) {
  const result = runGit(args, cwd, options);
  if (!gitExitedCleanly(result)) {
    throw new Error(formatGitFailure(result, args, cwd));
  }
  return result.stdout.trim();
}
