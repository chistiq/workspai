import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NativeGraphSnapshot } from '../../src/application/composition-types.js';

const state = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('../../src/application/native-query-session.js', () => ({
  NativeGraphQuerySession: { open: state.open },
}));

import {
  closeResidentNativeQuerySessions,
  disposeResidentNativeQuerySnapshot,
  residentNativeQuerySessionCount,
  withResidentNativeQuerySession,
} from '../../src/application/native-query-session-pool.js';

function snapshot(id: string): NativeGraphSnapshot {
  return {
    schema: 'workspai.graph.native-snapshot.v1',
    snapshotId: id.repeat(64),
    format: 'WGP2',
    formatVersion: 1,
    protocolVersion: 2,
    binaryPackaging: 'packaged',
    factDigest: { algorithm: 'sha-256', value: 'a'.repeat(64) },
    contentDigest: { algorithm: 'sha-256', value: 'b'.repeat(64) },
    packedDigest: id.repeat(64),
    packedBytes: 1,
    nodeCount: 1,
    edgeCount: 0,
    factCount: 1,
    unresolvedCount: 0,
    decisionCount: 0,
    orphanCount: 0,
    staleFactCount: 0,
    decisionsAccepted: 0,
    decisionsRejected: 0,
    decisionsDisputed: 0,
    decisionsUnresolved: 0,
    proofStates: {
      supported: 0,
      corroborated: 0,
      verified: 0,
      disputed: 0,
      insufficient: 0,
      unresolved: 0,
    },
    fallback: '',
    lifecycle: 'published',
    storage: 'content-addressed',
    query: 'paged',
    evaluatedAt: '2026-10-19T00:00:00.000Z',
  };
}

function fakeSession() {
  let usable = true;
  return {
    query: vi.fn(async () => 'page'),
    close: vi.fn(async () => {
      usable = false;
    }),
    setReferenced: vi.fn(),
    get isUsable() {
      return usable;
    },
    invalidate() {
      usable = false;
    },
  };
}

beforeEach(async () => {
  await closeResidentNativeQuerySessions();
  vi.clearAllMocks();
});

afterEach(async () => {
  await closeResidentNativeQuerySessions();
  vi.useRealTimers();
});

describe('resident native query session pool', () => {
  it('reuses one child session for successive queries on the same snapshot', async () => {
    const session = fakeSession();
    state.open.mockResolvedValue(session);
    const graph = snapshot('a');

    expect(await withResidentNativeQuerySession(graph, (value) => value.query('graphQuery'))).toBe(
      'page'
    );
    expect(await withResidentNativeQuerySession(graph, (value) => value.query('graphQuery'))).toBe(
      'page'
    );

    expect(state.open).toHaveBeenCalledTimes(1);
    expect(session.query).toHaveBeenCalledTimes(2);
    expect(session.close).not.toHaveBeenCalled();
    expect(session.setReferenced.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(residentNativeQuerySessionCount()).toBe(1);
  });

  it('coalesces concurrent opens for the same snapshot', async () => {
    const session = fakeSession();
    let resolveOpen!: (value: typeof session) => void;
    state.open.mockReturnValue(new Promise((resolve) => (resolveOpen = resolve)));
    const graph = snapshot('b');
    const first = withResidentNativeQuerySession(graph, (value) => value.query('graphQuery'));
    const second = withResidentNativeQuerySession(graph, (value) => value.query('graphQuery'));
    await vi.waitFor(() => expect(state.open).toHaveBeenCalledTimes(1));
    resolveOpen(session);

    await expect(Promise.all([first, second])).resolves.toEqual(['page', 'page']);
    expect(session.query).toHaveBeenCalledTimes(2);
    expect(residentNativeQuerySessionCount()).toBe(1);
  });

  it('keeps the pool bounded and retires the least recently used idle child', async () => {
    const opened: ReturnType<typeof fakeSession>[] = [];
    state.open.mockImplementation(async () => {
      const session = fakeSession();
      opened.push(session);
      return session;
    });

    for (const id of ['c', 'd', 'e', 'f', '0']) {
      await withResidentNativeQuerySession(snapshot(id), (value) => value.query('graphQuery'));
    }

    expect(state.open).toHaveBeenCalledTimes(5);
    expect(residentNativeQuerySessionCount()).toBe(4);
    expect(opened[0]?.close).toHaveBeenCalledTimes(1);
  });

  it('retires a terminal native session and allows a fresh retry', async () => {
    const failed = fakeSession();
    const recovered = fakeSession();
    state.open.mockResolvedValueOnce(failed).mockResolvedValueOnce(recovered);
    const graph = snapshot('1');

    await expect(
      withResidentNativeQuerySession(graph, async (_session) => {
        failed.invalidate();
        throw new Error('query-closed');
      })
    ).rejects.toThrow('query-closed');
    await expect(
      withResidentNativeQuerySession(graph, (session) => session.query('graphQuery'))
    ).resolves.toBe('page');

    expect(state.open).toHaveBeenCalledTimes(2);
    expect(residentNativeQuerySessionCount()).toBe(1);
  });

  it('does not retain a failed open and permits a clean open retry', async () => {
    const recovered = fakeSession();
    state.open.mockRejectedValueOnce(new Error('open failed')).mockResolvedValueOnce(recovered);
    const graph = snapshot('2');

    await expect(
      withResidentNativeQuerySession(graph, (session) => session.query('graphQuery'))
    ).rejects.toThrow('open failed');
    expect(residentNativeQuerySessionCount()).toBe(0);
    await expect(
      withResidentNativeQuerySession(graph, (session) => session.query('graphQuery'))
    ).resolves.toBe('page');

    expect(state.open).toHaveBeenCalledTimes(2);
    expect(residentNativeQuerySessionCount()).toBe(1);
  });

  it('rechecks the same snapshot key after eviction waits and closes every opened child', async () => {
    const opened: { id: string; session: ReturnType<typeof fakeSession> }[] = [];
    state.open.mockImplementation(async (input: NativeGraphSnapshot) => {
      const session = fakeSession();
      opened.push({ id: input.snapshotId, session });
      return session;
    });
    for (const id of ['a', 'b', 'c', 'd'])
      await withResidentNativeQuerySession(snapshot(id), async () => 'page');
    let releaseClose!: () => void;
    const blockedClose = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    opened[0]!.session.close.mockImplementationOnce(async () => blockedClose);
    const first = withResidentNativeQuerySession(snapshot('e'), async () => 'first');
    await vi.waitFor(() => expect(opened[0]!.session.close).toHaveBeenCalledTimes(1));
    await withResidentNativeQuerySession(snapshot('e'), async () => 'second');
    releaseClose();
    await first;
    expect(opened.filter((value) => value.id === 'e'.repeat(64))).toHaveLength(1);
    await closeResidentNativeQuerySessions();
    for (const value of opened) expect(value.session.close).toHaveBeenCalledTimes(1);
    expect(residentNativeQuerySessionCount()).toBe(0);
  });

  it('rejects saturation without opening an untracked fifth child', async () => {
    state.open.mockImplementation(async () => fakeSession());
    let finish!: () => void;
    const busy = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const requests: Promise<string>[] = [];
    try {
      for (const id of ['a', 'b', 'c', 'd']) {
        requests.push(
          withResidentNativeQuerySession(snapshot(id), async () => {
            await busy;
            return 'page';
          })
        );
        await vi.waitFor(() => expect(state.open).toHaveBeenCalledTimes(requests.length));
      }
      await expect(
        withResidentNativeQuerySession(snapshot('e'), async () => 'page')
      ).rejects.toThrow('query-session-limit');
      expect(state.open).toHaveBeenCalledTimes(4);
      expect(residentNativeQuerySessionCount()).toBe(4);
    } finally {
      finish();
      await Promise.all(requests);
    }
  });

  it('refuses active snapshot disposal and blocks reopen during idle-reader shutdown', async () => {
    const session = fakeSession();
    state.open.mockResolvedValue(session);
    const graph = snapshot('a');
    let finish!: () => void;
    const busy = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const active = withResidentNativeQuerySession(graph, async () => {
      await busy;
      return 'page';
    });
    await vi.waitFor(() => expect(state.open).toHaveBeenCalledTimes(1));
    const dispose = vi.fn();
    await expect(disposeResidentNativeQuerySnapshot(graph.snapshotId, dispose)).rejects.toThrow(
      'snapshot-busy'
    );
    expect(dispose).not.toHaveBeenCalled();
    finish();
    await active;
    let finishClose!: () => void;
    session.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        })
    );
    const disposal = disposeResidentNativeQuerySnapshot(graph.snapshotId, dispose);
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledTimes(1));
    await expect(withResidentNativeQuerySession(graph, async () => 'page')).rejects.toThrow(
      'snapshot-busy'
    );
    expect(dispose).not.toHaveBeenCalled();
    finishClose();
    await disposal;
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(residentNativeQuerySessionCount()).toBe(0);
  });

  it('retires idle sessions without a host request after the idle deadline', async () => {
    vi.useFakeTimers();
    const session = fakeSession();
    state.open.mockResolvedValue(session);
    await withResidentNativeQuerySession(snapshot('a'), async () => 'page');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(residentNativeQuerySessionCount()).toBe(0);
  });
});
