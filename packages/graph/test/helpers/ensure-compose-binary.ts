import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { releaseBinaryPath } from '../../scripts/cargo-target-root.mjs';

export function ensureComposeBinary(): void {
  const target = fileURLToPath(new URL('../../../../target', import.meta.url));
  if (existsSync(releaseBinaryPath(target, 'graph-compose-graph'))) return;
  const env = { ...process.env };
  delete env.CARGO_TARGET_DIR;
  execFileSync(
    'cargo',
    [
      'build',
      '--offline',
      '--release',
      '-p',
      'workspai-graph-engine',
      '--bin',
      'graph-compose-graph',
    ],
    {
      cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
      env,
      stdio: 'inherit',
    }
  );
}
