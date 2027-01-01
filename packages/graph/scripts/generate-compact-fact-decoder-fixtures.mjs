import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vitestEntry } from './vitest-entry.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const write = process.argv.includes('--write');

const result = spawnSync(
  process.execPath,
  [
    vitestEntry,
    'run',
    'test/application/compact-fact-decoder-fixtures.test.ts',
    ...(write ? ['-t', 'write decoder fixtures'] : []),
  ],
  {
    cwd: packageRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      WRITE_COMPACT_FACT_DECODER_FIXTURES: write ? '1' : '0',
    },
  }
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

if (write) {
  const cargo = spawnSync(
    'cargo',
    [
      'test',
      '-p',
      'workspai-graph-engine',
      '--lib',
      'compose_decoder_negative::tests::write_negative_fixture_files_for_node',
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, WRITE_COMPACT_FACT_DECODER_FIXTURES: '1' },
    }
  );
  process.exit(cargo.status ?? 1);
}

const check = spawnSync(
  process.execPath,
  [
    vitestEntry,
    'run',
    'test/application/compact-fact-decoder-fixtures.test.ts',
    'test/application/compact-fact-decoder-negative.test.ts',
  ],
  { cwd: packageRoot, stdio: 'inherit' }
);
process.exit(check.status ?? 1);
