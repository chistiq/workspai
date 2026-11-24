import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if ((result.status ?? 1) !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return (result.stdout ?? '').trim();
}

function productDigest(cwd: string, roots: string[]): string {
  const tracked = git(cwd, ['ls-files', '-z', '--', ...roots])
    .split('\0')
    .filter(Boolean)
    .sort();
  const untracked = git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...roots])
    .split('\0')
    .filter(Boolean)
    .sort();
  const inputs: Array<{ path: string; digest: string; tracked: boolean }> = [];
  for (const file of tracked) {
    const bytes = spawnSync('git', ['hash-object', file], { cwd, encoding: 'utf8' });
    inputs.push({
      path: file,
      digest: (bytes.stdout ?? '').trim(),
      tracked: true,
    });
  }
  for (const file of untracked) {
    inputs.push({
      path: file,
      digest: createHash('sha256')
        .update(readFileSync(join(cwd, file)))
        .digest('hex'),
      tracked: false,
    });
  }
  inputs.sort((left, right) => left.path.localeCompare(right.path));
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

describe('safe-path product identity includes untracked bytes', () => {
  it('changes digest when an untracked product file changes', () => {
    const root = mkdtempSync(join(tmpdir(), 'workspai-identity-untracked-'));
    try {
      git(root, ['init']);
      git(root, ['config', 'user.email', 'test@example.com']);
      git(root, ['config', 'user.name', 'test']);
      git(root, ['config', 'commit.gpgsign', 'false']);
      mkdirSync(join(root, 'packages/graph/src'), { recursive: true });
      writeFileSync(join(root, 'packages/graph/src/tracked.ts'), 'export const x = 1;\n');
      git(root, ['add', 'packages/graph/src/tracked.ts']);
      git(root, ['commit', '--no-gpg-sign', '-m', 'init']);
      writeFileSync(join(root, 'packages/graph/src/untracked.ts'), 'export const x = 1;\n');
      const before = productDigest(root, ['packages/graph/src']);
      writeFileSync(join(root, 'packages/graph/src/untracked.ts'), 'export const x = 999;\n');
      const after = productDigest(root, ['packages/graph/src']);
      expect(after).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
