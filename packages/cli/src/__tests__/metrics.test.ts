import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MetricsCollector } from '../../scripts/metrics.js';
import { measureDistribution } from '../../scripts/report-dist-size.mjs';
import { packagedComposeGraphBasename } from '../../../graph/scripts/cargo-target-root.mjs';

describe('metrics test-result collection', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((target) => fs.remove(target)));
  });

  function collectorWithoutReport(): MetricsCollector {
    return new MetricsCollector(path.join(os.tmpdir(), `workspai-metrics-missing-${process.pid}`));
  }

  it('charges only exact host executables to the native budget and rejects incomplete packages', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-distribution-'));
    tempDirs.push(root);
    const native = path.join(root, 'native');
    const env = { RAPIDKIT_BUNDLE_SIZE_LIMIT_KB: '1' };
    const measure = () => measureDistribution(root, env);
    await fs.outputFile(path.join(root, 'index.js'), 'x');
    await fs.outputFile(path.join(native, 'graph-engine.wasm'), Buffer.alloc(1023));
    const suffix = process.platform === 'win32' ? '.exe' : '';
    for (const name of [
      'graph-compose-graph' + suffix,
      'graph-compose-session' + suffix,
      packagedComposeGraphBasename(),
    ]) {
      await fs.outputFile(path.join(native, name), 'x');
    }
    expect(measure()).toMatchObject({
      cliBytes: 1024,
      hostBytes: 3,
      totalBytes: 1027,
      passed: true,
    });
    const sidecar = path.join(native, 'graph-compose-graph' + suffix + '.sha256');
    await fs.outputFile(sidecar, 'x');
    expect(measure()).toMatchObject({ cliBytes: 1025, hostBytes: 3, passed: false });
    await fs.remove(sidecar);
    const session = path.join(native, 'graph-compose-session' + suffix);
    await fs.truncate(session, measure().hostLimit);
    expect(measure().passed).toBe(false);
    await fs.truncate(session, 0);
    expect(measure).toThrow('graph-compose-session');
    await fs.remove(path.join(native, 'graph-engine.wasm'));
    expect(measure).toThrow('graph-engine.wasm');
  });

  it('parses a passing Vitest summary with skipped tests', () => {
    const collector = collectorWithoutReport();
    const runNpm = vi.fn().mockReturnValue(`
 Test Files  185 passed | 4 skipped (189)
      Tests  2034 passed | 8 skipped (2042)
`);
    Object.assign(collector, { runNpm });

    expect(collector.getTestStats()).toEqual({ total: 2034, passing: 2034, failing: 0 });
    expect(runNpm).toHaveBeenCalledWith(['test']);
  });

  it('includes failed tests in the collected total', () => {
    const collector = collectorWithoutReport();
    Object.assign(collector, {
      runNpm: vi.fn().mockReturnValue('Tests  2 failed | 2034 passed | 8 skipped (2044)'),
    });

    expect(collector.getTestStats()).toEqual({ total: 2036, passing: 2034, failing: 2 });
  });

  it('rejects output that has no Vitest test summary', () => {
    const collector = collectorWithoutReport();
    Object.assign(collector, { runNpm: vi.fn().mockReturnValue('no test summary') });

    expect(() => collector.getTestStats()).toThrow('Could not collect a valid test result.');
  });

  it('consumes the machine-readable result from the preceding coverage run', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-metrics-report-'));
    tempDirs.push(rootDir);
    await fs.ensureDir(path.join(rootDir, 'test-results'));
    await fs.writeJson(path.join(rootDir, 'test-results', 'vitest.json'), {
      success: true,
      numTotalTests: 2048,
      numPassedTests: 2040,
      numFailedTests: 0,
      numPendingTests: 8,
    });
    const collector = new MetricsCollector(rootDir);
    const runNpm = vi.fn();
    Object.assign(collector, { runNpm });

    expect(collector.getTestStats()).toEqual({ total: 2040, passing: 2040, failing: 0 });
    expect(runNpm).not.toHaveBeenCalled();
  });

  it('fails closed when the persisted Vitest report records a failure', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-metrics-failed-'));
    tempDirs.push(rootDir);
    await fs.ensureDir(path.join(rootDir, 'test-results'));
    await fs.writeJson(path.join(rootDir, 'test-results', 'vitest.json'), {
      success: false,
      numTotalTests: 2,
      numPassedTests: 1,
      numFailedTests: 1,
    });

    expect(() => new MetricsCollector(rootDir).getTestStats()).toThrow(
      'Could not collect a valid test result.'
    );
  });
});
