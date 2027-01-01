import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const packageSrc = join(import.meta.dirname, '../../src');
const providersDir = join(packageSrc, 'providers');
const applicationDir = join(packageSrc, 'application');

const BATCH_ID_FACTORY =
  /^\s*batchId\s*:\s*encode(?:FactBatchIdentity|ProviderCountBatchIdentity)\s*\(/u;

function stripLineComment(line: string): string {
  return line.replace(/\/\/.*$/u, '');
}

function collectTypeScriptFiles(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      files.push(...collectTypeScriptFiles(path));
      continue;
    }
    if (name.endsWith('.ts')) files.push(path);
  }
  return files;
}

function batchIdAssignmentViolations(source: string, path: string): string[] {
  const violations: string[] = [];
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripLineComment(lines[index] ?? '');
    if (!/\bbatchId\b/u.test(line)) continue;
    if (BATCH_ID_FACTORY.test(line)) continue;
    if (/batchId\s*:/u.test(line) || /batchId\s*=/u.test(line)) {
      violations.push(`${path}:${index + 1}:${line.trim()}`);
    }
  }
  return violations;
}

describe('provider batch identity factory', () => {
  it('requires encodeFactBatchIdentity or encodeProviderCountBatchIdentity for batchId', () => {
    const scanned = [
      ...collectTypeScriptFiles(providersDir),
      join(applicationDir, 'build-workspace-graph.ts'),
    ];
    const violations = scanned.flatMap((path) =>
      batchIdAssignmentViolations(readFileSync(path, 'utf8'), path)
    );
    expect(violations).toEqual([]);
  });
});
