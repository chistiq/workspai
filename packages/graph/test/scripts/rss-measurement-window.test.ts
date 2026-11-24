import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
const { attachMeasurementEnd, waitForMeasurementEndAck } = createRequire(import.meta.url)(
  '../../scripts/rss-measurement-window.mjs'
) as {
  attachMeasurementEnd: (child: unknown, label: string, finish: () => void) => () => boolean;
  waitForMeasurementEndAck: (label: string, worker?: unknown, timeoutMs?: number) => Promise<void>;
};

describe('live RSS measurement completion', () => {
  it('accepts only the matching worker and acknowledges after the final sample', () => {
    const events: unknown[] = [];
    const child = Object.assign(new EventEmitter(), {
      pid: 12,
      send: (message: unknown) => events.push(message),
    });
    const completed = attachMeasurementEnd(child, 'on-1', () => events.push('final-live-sample'));
    for (const message of [
      null,
      { type: 'workspai.rss-window.end.v1', pid: 99, label: 'on-1' },
      { type: 'workspai.rss-window.end.v1', pid: 12, label: 'off-1' },
    ])
      child.emit('message', message);
    expect(completed()).toBe(false);
    expect(events).toEqual([]);
    child.emit('message', { type: 'workspai.rss-window.end.v1', pid: 12, label: 'on-1' });
    expect(completed()).toBe(true);
    expect(events).toEqual([
      'final-live-sample',
      { type: 'workspai.rss-window.ack.v1', pid: 12, label: 'on-1' },
    ]);
  });

  it('fails closed without IPC or when the parent never acknowledges', async () => {
    await expect(waitForMeasurementEndAck('x', { connected: false })).rejects.toThrow(
      'ipc-required'
    );
    const worker = Object.assign(new EventEmitter(), { pid: 12, connected: true, send: () => {} });
    await expect(waitForMeasurementEndAck('x', worker, 10)).rejects.toThrow('ack-timeout');
    expect(worker.listenerCount('message')).toBe(0);
  });

  it('keeps the real worker alive through completion, then permits exit', async () => {
    const path = fileURLToPath(
      new URL('../../scripts/rss-measurement-window.mjs', import.meta.url)
    );
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {waitForMeasurementEndAck} from ${JSON.stringify(path)}; await waitForMeasurementEndAck('probe');`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }
    );
    let liveAtCompletion = false;
    const completed = attachMeasurementEnd(child, 'probe', () => {
      process.kill(child.pid!, 0);
      liveAtCompletion = child.exitCode === null;
    });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    expect(code).toBe(0);
    expect(liveAtCompletion).toBe(true);
    expect(completed()).toBe(true);
  });
});

it.skipIf(process.platform !== 'linux')(
  'has no missing root observations across 20 short-lived handshake workers',
  async () => {
    const { sampleProcessTreeRss } = createRequire(import.meta.url)(
      '../../scripts/process-tree-rss.mjs'
    ) as { sampleProcessTreeRss: (pid: number) => { coverage: string } };
    const path = fileURLToPath(
      new URL('../../scripts/rss-measurement-window.mjs', import.meta.url)
    );
    const coverage: string[] = [];
    for (let index = 0; index < 20; index++) {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {waitForMeasurementEndAck} from ${JSON.stringify(path)}; await new Promise(r => setTimeout(r, 5)); await waitForMeasurementEndAck('stress');`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }
      );
      const sample = () => coverage.push(sampleProcessTreeRss(child.pid!).coverage);
      const poll = setInterval(sample, 1);
      const completed = attachMeasurementEnd(child, 'stress', () => {
        sample();
        clearInterval(poll);
      });
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      clearInterval(poll);
      expect(code).toBe(0);
      expect(completed()).toBe(true);
    }
    expect(coverage.length).toBeGreaterThan(20);
    expect(new Set(coverage)).toEqual(new Set(['complete']));
  },
  10000
);
