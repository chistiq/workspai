#!/usr/bin/env node
/**
 * Controlled resident-phase baseline runner (cold / warm / edit / compact / restart).
 * Does not admit G8. Writes JSON under WORKSPAI_GRAPH_BASELINE_OUT or /tmp.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

import { verifyPackagedComposeGraphForMeasurement } from './measure-native-composition.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out =
  process.env.WORKSPAI_GRAPH_BASELINE_OUT ??
  path.join(tmpdir(), 'workspai-resident-phase-baseline.json');

verifyPackagedComposeGraphForMeasurement(packageRoot);

const result = spawnSync(
  process.execPath,
  [
    path.join(packageRoot, 'node_modules/vitest/vitest.mjs'),
    'run',
    'test/application/resident-phase-baseline.test.ts',
    '--reporter=verbose',
  ],
  {
    cwd: packageRoot,
    env: {
      ...process.env,
      WORKSPAI_GRAPH_BASELINE_OUT: out,
      WORKSPAI_GRAPH_BASELINE_PARTITIONS: process.env.WORKSPAI_GRAPH_BASELINE_PARTITIONS ?? '64',
      WORKSPAI_GRAPH_BASELINE_ROUNDS: process.env.WORKSPAI_GRAPH_BASELINE_ROUNDS ?? '3',
    },
    stdio: 'inherit',
  }
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

if (!existsSync(out)) {
  console.error(`baseline output missing: ${out}`);
  process.exit(1);
}

console.log(`baseline written: ${out}`);
console.log('admitted=false g8=BLOCKED — measurement only; no speedup claim');
