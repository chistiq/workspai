#!/usr/bin/env node
/**
 * One cold TypeScript + one cold native compact profile on a clean OpenBot worktree.
 * Emits Node --cpu-prof artifacts and wall-clock stage lines from MEASURE_SAMPLE.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const openBotRoot = process.argv[2] ?? process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '';

if (!openBotRoot) {
  process.stderr.write('usage: profile-openbot-composition.mjs <openbot-root>\n');
  process.exit(2);
}

function runMode(mode) {
  const journalRoot = mkdtempSync(path.join(tmpdir(), 'prof-journal-'));
  const snapshotRoot = mkdtempSync(path.join(tmpdir(), 'prof-snapshot-'));
  const cpuProfDir = mkdtempSync(path.join(tmpdir(), `workspai-prof-${mode}-`));
  const env = {
    ...process.env,
    WORKSPAI_GRAPH_MEASURE_ROOT: openBotRoot,
    WORKSPAI_GRAPH_MEASURE_MODE: mode,
    WORKSPAI_GRAPH_JOURNAL_ROOT: journalRoot,
    WORKSPAI_GRAPH_SNAPSHOT_ROOT: snapshotRoot,
  };
  if (mode === 'rust') {
    env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
    env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  } else {
    delete env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
    delete env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
  }
  const started = Date.now();
  const vitestCli = path.resolve(packageRoot, '..', '..', 'node_modules', 'vitest', 'vitest.mjs');
  const result = spawnSync(
    process.execPath,
    [
      vitestCli,
      'run',
      'test/application/native-composition-sample.test.ts',
      '--reporter=dot',
      '--pool=forks',
      '--maxWorkers=1',
      '--execArgv=--cpu-prof',
      `--execArgv=--cpu-prof-dir=${cpuProfDir}`,
    ],
    { cwd: packageRoot, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  const wallMs = Date.now() - started;
  if (result.error || result.status !== 0) {
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
    throw new Error(
      `profile ${mode} failed: ${String(result.error ?? `exit ${String(result.status)}`)}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
  }
  const sampleLine = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    .split('\n')
    .find((line) => line.startsWith('MEASURE_SAMPLE='));
  rmSync(journalRoot, { recursive: true, force: true });
  rmSync(snapshotRoot, { recursive: true, force: true });
  return {
    mode,
    wallMs,
    exitCode: result.status ?? 1,
    cpuProfiles: readdirSync(cpuProfDir)
      .filter((name) => name.endsWith('.cpuprofile'))
      .map((name) => path.join(cpuProfDir, name)),
    sample: sampleLine ? JSON.parse(sampleLine.slice('MEASURE_SAMPLE='.length)) : null,
  };
}

const typescript = runMode('typescript');
const rust = runMode('rust');
process.stdout.write(
  `${JSON.stringify(
    {
      openBotRoot,
      typescript,
      rust,
      note: 'Inspect cpuProf with Chrome devtools; Rust child needs separate perf record on compose-graph PID.',
    },
    null,
    2
  )}\n`
);
