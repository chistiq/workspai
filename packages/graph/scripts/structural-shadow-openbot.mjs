import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPECTED_OPENBOT_COMMIT = 'ba3ab6e4aa97d015264dbdc891654a7f449c6517';

export function verifyOpenBotReference(root, expectedCommit = EXPECTED_OPENBOT_COMMIT) {
  const resolved = path.resolve(root);
  const head = spawnSync('git', ['-C', resolved, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (head.status !== 0) {
    throw new Error(`openbot-git-head-failed: ${head.stderr || head.stdout}`);
  }
  const commit = head.stdout.trim();
  if (commit !== expectedCommit) {
    throw new Error(`openbot-head-mismatch: expected ${expectedCommit}, got ${commit}`);
  }
  const status = spawnSync('git', ['-C', resolved, 'status', '--porcelain'], { encoding: 'utf8' });
  if (status.status !== 0) {
    throw new Error(`openbot-git-status-failed: ${status.stderr || status.stdout}`);
  }
  if (status.stdout.trim().length > 0) {
    throw new Error('openbot-worktree-dirty');
  }
  return Object.freeze({ root: resolved, commit });
}

export function resolvePortableFile(root, locator) {
  const portable = locator.replace(/^\/+/, '');
  return path.resolve(root, ...portable.split('/'));
}

export function readUtf8Strict(filePath) {
  const bytes = readFileSync(filePath);
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return { source: decoded, inputBytes: bytes.byteLength };
}

export function median(values) {
  const ordered = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (ordered.length === 0) return undefined;
  const mid = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0 ? (ordered[mid - 1] + ordered[mid]) / 2 : ordered[mid];
}

export function percentile95(values) {
  const ordered = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (ordered.length === 0) return undefined;
  const index = Math.min(ordered.length - 1, Math.ceil(ordered.length * 0.95) - 1);
  return ordered[index];
}

export function slowestEntries(entries, key, limit = 20) {
  return [...entries]
    .filter((entry) => Number.isFinite(entry[key]))
    .sort((left, right) => right[key] - left[key])
    .slice(0, limit)
    .map((entry) =>
      Object.freeze({
        locator: entry.locator,
        language: entry.language,
        inputBytes: entry.inputBytes,
        [key]: entry[key],
      })
    );
}

export async function collectOpenBotMatrixInventory(openBotRoot) {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const outFile = path.join(
    mkdtempSync(path.join(tmpdir(), 'workspai-structural-inventory-')),
    'files.json'
  );
  const journalRoot = mkdtempSync(path.join(tmpdir(), 'workspai-structural-inv-journal-'));
  const snapshotRoot = mkdtempSync(path.join(tmpdir(), 'workspai-structural-inv-snapshot-'));
  const collector = path.join(packageRoot, 'scripts/structural-shadow-collect-inventory.mjs');
  const result = spawnSync(process.execPath, ['--import', 'tsx', collector, openBotRoot, outFile], {
    cwd: packageRoot,
    env: {
      ...process.env,
      WORKSPAI_GRAPH_JOURNAL_ROOT: journalRoot,
      WORKSPAI_GRAPH_SNAPSHOT_ROOT: snapshotRoot,
    },
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `structural-inventory-collector-failed: ${result.stderr || result.stdout || result.status}`
    );
  }
  return JSON.parse(readFileSync(outFile, 'utf8'));
}
