import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const scriptsRoot = join(fileURLToPath(new URL('../..', import.meta.url)), 'scripts');
const require = createRequire(join(scriptsRoot, '../package.json'));
const { requireGitStdout, gitExitedCleanly, runGit } = require(
  join(scriptsRoot, 'safe-path-git.mjs')
) as {
  requireGitStdout: (
    args: string[],
    cwd: string,
    options?: { spawnSync?: (...args: unknown[]) => unknown }
  ) => string;
  gitExitedCleanly: (result: {
    status: number | null;
    signal: string | null;
    error: Error | null | undefined;
  }) => boolean;
  runGit: (
    args: string[],
    cwd: string,
    options?: { spawnSync?: (...args: unknown[]) => unknown }
  ) => {
    status: number | null;
    signal: string | null;
    error: Error | null | undefined;
    stdout: string;
  };
};

describe('safe-path git fail-closed', () => {
  it('rejects null status + SIGTERM + ENOBUFS instead of treating it as exit 1', () => {
    const spawnSync = () => ({
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('ENOBUFS: buffer exceeded'), { code: 'ENOBUFS' }),
      stdout: 'truncated-diff-content'.repeat(1000),
      stderr: '',
    });
    const result = runGit(['diff', '--no-ext-diff', 'HEAD'], '/tmp', { spawnSync });
    expect(gitExitedCleanly(result)).toBe(false);
    expect(result.status).toBeNull();
    expect(result.signal).toBe('SIGTERM');
    expect(result.stdout.length).toBeGreaterThan(0);
    expect(() =>
      requireGitStdout(['diff', '--no-ext-diff', 'HEAD'], '/tmp', { spawnSync })
    ).toThrow(/ENOBUFS|SIGTERM|status=null/);
  });

  it('accepts only a normal status=0 exit', () => {
    const spawnSync = () => ({
      status: 0,
      signal: null,
      error: undefined,
      stdout: 'diff --git a/x b/x\n',
      stderr: '',
    });
    expect(requireGitStdout(['diff', '--no-ext-diff', 'HEAD'], '/tmp', { spawnSync })).toContain(
      'diff --git'
    );
  });

  it('rejects nonzero status even when stdout is present', () => {
    const spawnSync = () => ({
      status: 1,
      signal: null,
      error: undefined,
      stdout: 'partial',
      stderr: 'error',
    });
    expect(() => requireGitStdout(['status', '--porcelain'], '/tmp', { spawnSync })).toThrow(
      /status=1/
    );
  });
});
