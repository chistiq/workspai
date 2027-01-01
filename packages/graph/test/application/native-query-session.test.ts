import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { NativeGraphSnapshot } from '../../src/application/composition-types.js';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), release: vi.fn(), verify: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../../src/application/owned-composition.js', () => ({
  requireVerifiedComposeBinary: () => {
    mocks.verify();
    return { path: '/native/query' };
  },
}));
vi.mock('../../src/application/native-snapshot-store.js', () => ({
  retainNativeSnapshot: () => mocks.release,
  nativeSnapshotPackedPath: () => '/snapshots/' + 'a'.repeat(64),
}));

import { NativeGraphQuerySession } from '../../src/application/native-query-session.js';

function frame(body: Buffer): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(body.byteLength);
  return Buffer.concat([prefix, body]);
}

function page(value: string, rejection = false): Buffer {
  const json = rejection ? Buffer.alloc(0) : Buffer.from(JSON.stringify([value]));
  const body = Buffer.alloc(20 + json.byteLength);
  body.writeUInt32LE(rejection ? 1 : 0, 0);
  body.writeUInt32LE(rejection ? 4 : 0, 4);
  body.writeUInt32LE(1, 8);
  body.writeUInt32LE(json.byteLength, 16);
  json.copy(body, 20);
  return frame(body);
}

function childProcess() {
  const child = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const requests: Buffer[] = [];
  const state = { exitCode: null as number | null, signalCode: null as string | null };
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (chunk[4] === 1) {
        const ack = Buffer.alloc(72);
        ack.write('a'.repeat(64), 8, 'ascii');
        queueMicrotask(() => stdout.write(frame(ack)));
      } else if (chunk[4] === 2) requests.push(Buffer.from(chunk));
      else if (chunk[4] === 3) {
        const ack = Buffer.alloc(20);
        ack.writeUInt32LE(1, 8);
        queueMicrotask(() => stdout.write(frame(ack)));
      }
      callback();
    },
    final(callback) {
      state.exitCode = 0;
      callback();
      queueMicrotask(() => child.emit('close', 0, null));
    },
  });
  const kill = vi.fn(() => {
    state.signalCode = 'SIGKILL';
    stdout.end();
    queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
    return true;
  });
  const references = {
    childRef: vi.fn(),
    childUnref: vi.fn(),
    stdinRef: vi.fn(),
    stdinUnref: vi.fn(),
    stdoutRef: vi.fn(),
    stdoutUnref: vi.fn(),
    stderrRef: vi.fn(),
    stderrUnref: vi.fn(),
  };
  Object.assign(stdin, { ref: references.stdinRef, unref: references.stdinUnref });
  Object.assign(stdout, { ref: references.stdoutRef, unref: references.stdoutUnref });
  Object.assign(stderr, { ref: references.stderrRef, unref: references.stderrUnref });
  Object.assign(child, {
    stdin,
    stdout,
    stderr,
    kill,
    ref: references.childRef,
    unref: references.childUnref,
  });
  Object.defineProperties(child, {
    exitCode: { get: () => state.exitCode },
    signalCode: { get: () => state.signalCode },
  });
  return { child, stdout, requests, kill, references };
}

const snapshot = {
  lifecycle: 'published',
  query: 'paged',
  snapshotId: 'a'.repeat(64),
  packedDigest: 'a'.repeat(64),
} as NativeGraphSnapshot;

beforeEach(() => vi.clearAllMocks());

describe('native query session ownership', () => {
  it('serializes concurrent exchanges and closes after accepted requests', async () => {
    const fixture = childProcess();
    mocks.spawn.mockReturnValueOnce(fixture.child);
    const session = await NativeGraphQuerySession.open(snapshot);
    const options = { extra: 'original' };
    const first = session.query('nodes', options);
    const second = session.query('edges');
    options.extra = 'mutated';
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(1));
    expect(fixture.requests[0]?.subarray(26).toString()).toBe('original');
    fixture.stdout.write(page('first'));
    expect((await first).records).toEqual(['first']);
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(2));
    const closing = session.close();
    await expect(session.query('nodes')).rejects.toThrow('query-closed');
    fixture.stdout.write(page('second'));
    expect((await second).records).toEqual(['second']);
    await Promise.all([closing, session.close()]);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(fixture.kill).not.toHaveBeenCalled();
  });

  it('retires a session on malformed responses and releases the snapshot exactly once', async () => {
    const fixture = childProcess();
    mocks.spawn.mockReturnValueOnce(fixture.child);
    const session = await NativeGraphQuerySession.open(snapshot);
    const query = session.query('nodes');
    const rejected = expect(query).rejects.toThrow('query-protocol');
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(1));
    fixture.stdout.write(frame(Buffer.alloc(16)));
    await rejected;
    await expect(session.query('nodes')).rejects.toThrow('query-closed');
    await session.close();
    expect(fixture.kill).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid host limits without sending a request and preserves recoverable native errors', async () => {
    const fixture = childProcess();
    mocks.spawn.mockReturnValueOnce(fixture.child);
    const session = await NativeGraphQuerySession.open(snapshot);
    await expect(session.query('nodes', { pageSize: 0 })).rejects.toThrow('query-protocol');
    expect(fixture.requests).toHaveLength(0);
    const rejected = session.query('nodes', { cursor: 'wrong' });
    const assertion = expect(rejected).rejects.toThrow('query-cursor');
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(1));
    fixture.stdout.write(page('', true));
    await assertion;
    const next = session.query('nodes');
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(2));
    fixture.stdout.write(page('healthy'));
    expect((await next).records).toEqual(['healthy']);
    await session.close();
    expect(fixture.kill).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('releases the lease when spawn throws synchronously', async () => {
    mocks.spawn.mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    await expect(NativeGraphQuerySession.open(snapshot)).rejects.toThrow('spawn failed');
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('unreferences idle child pipes and references them again before shutdown', async () => {
    const fixture = childProcess();
    mocks.spawn.mockReturnValueOnce(fixture.child);
    const session = await NativeGraphQuerySession.open(snapshot);

    session.setReferenced(false);
    session.setReferenced(true);
    await session.close();

    expect(fixture.references.childUnref).toHaveBeenCalledTimes(1);
    expect(fixture.references.stdinUnref).toHaveBeenCalledTimes(1);
    expect(fixture.references.stdoutUnref).toHaveBeenCalledTimes(1);
    expect(fixture.references.stderrUnref).toHaveBeenCalledTimes(1);
    expect(fixture.references.childRef).toHaveBeenCalledTimes(2);
    expect(fixture.references.stdinRef).toHaveBeenCalledTimes(2);
    expect(fixture.references.stdoutRef).toHaveBeenCalledTimes(2);
    expect(fixture.references.stderrRef).toHaveBeenCalledTimes(2);
  });
});

it.each(['binary-digest-missing', 'binary-digest'])(
  'rejects %s before query spawn',
  async (problem) => {
    mocks.verify.mockImplementationOnce(() => {
      throw new Error(problem);
    });
    await expect(NativeGraphQuerySession.open(snapshot)).rejects.toThrow(problem);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  }
);
