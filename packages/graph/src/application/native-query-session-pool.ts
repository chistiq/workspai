import type { NativeGraphSnapshot } from './composition-types.js';
import type { NativeGraphQuerySession } from './native-query-session.js';

const MAX_RESIDENT_QUERY_SESSIONS = 4;
const RESIDENT_QUERY_IDLE_MS = 5_000;

interface SessionEntry {
  readonly snapshotId: string;
  readonly opening: Promise<NativeGraphQuerySession>;
  active: number;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | undefined;
  retiring?: Promise<void>;
}

// Opening and retiring children retain their slot until shutdown completes.
const sessions = new Map<string, SessionEntry>();
const disposingSnapshots = new Set<string>();
let shuttingDown = false;

async function openSession(snapshot: NativeGraphSnapshot): Promise<NativeGraphQuerySession> {
  const { NativeGraphQuerySession: Session } = await import('./native-query-session.js');
  return Session.open(snapshot);
}

function clearIdleTimer(entry: SessionEntry): void {
  if (!entry.idleTimer) return;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
}

function retire(entry: SessionEntry): Promise<void> {
  if (entry.retiring) return entry.retiring;
  clearIdleTimer(entry);
  entry.retiring = Promise.resolve()
    .then(async () => {
      const session = await entry.opening.catch(() => undefined);
      if (session) await session.close();
    })
    .finally(() => {
      if (sessions.get(entry.snapshotId) === entry) sessions.delete(entry.snapshotId);
    });
  return entry.retiring;
}

function oldestIdleEntry(): SessionEntry | undefined {
  let oldest: SessionEntry | undefined;
  for (const entry of sessions.values()) {
    if (entry.active === 0 && !entry.retiring && (!oldest || entry.lastUsedAt < oldest.lastUsedAt))
      oldest = entry;
  }
  return oldest;
}

function scheduleIdleRetirement(entry: SessionEntry): void {
  clearIdleTimer(entry);
  entry.idleTimer = setTimeout(() => {
    if (entry.active === 0 && sessions.get(entry.snapshotId) === entry)
      void retire(entry).catch(() => undefined);
  }, RESIDENT_QUERY_IDLE_MS);
  entry.idleTimer.unref();
}

async function reserve(snapshot: NativeGraphSnapshot): Promise<SessionEntry> {
  for (;;) {
    if (shuttingDown) throw new Error('query-session-pool-closing');
    if (disposingSnapshots.has(snapshot.snapshotId)) throw new Error('snapshot-busy');
    const existing = sessions.get(snapshot.snapshotId);
    if (existing) {
      if (existing.retiring) {
        await existing.retiring;
        continue;
      }
      clearIdleTimer(existing);
      existing.active += 1;
      return existing;
    }
    if (sessions.size >= MAX_RESIDENT_QUERY_SESSIONS) {
      const idle = oldestIdleEntry();
      if (!idle) throw new Error('query-session-limit');
      await retire(idle);
      // A concurrent caller may have reserved this same key during retirement.
      continue;
    }
    const entry: SessionEntry = {
      snapshotId: snapshot.snapshotId,
      opening: openSession(snapshot),
      active: 1,
      lastUsedAt: Date.now(),
      idleTimer: undefined,
    };
    sessions.set(snapshot.snapshotId, entry);
    return entry;
  }
}

/** Reuse Rust children with a hard four-child bound, including opens and closes. */
export async function withResidentNativeQuerySession<T>(
  snapshot: NativeGraphSnapshot,
  operation: (session: NativeGraphQuerySession) => Promise<T>
): Promise<T> {
  const entry = await reserve(snapshot);
  let session: NativeGraphQuerySession | undefined;
  try {
    session = await entry.opening;
    session.setReferenced(true);
    return await operation(session);
  } catch (error) {
    if (!session || !session.isUsable) await retire(entry);
    throw error;
  } finally {
    entry.active -= 1;
    entry.lastUsedAt = Date.now();
    if (entry.active === 0 && !entry.retiring && sessions.get(entry.snapshotId) === entry) {
      if (session?.isUsable) session.setReferenced(false);
      scheduleIdleRetirement(entry);
    }
  }
}

/** Refuse active readers; retire idle readers before deleting snapshot storage. */
export async function disposeResidentNativeQuerySnapshot(
  snapshotId: string,
  dispose: () => void
): Promise<void> {
  if (disposingSnapshots.has(snapshotId) || shuttingDown) throw new Error('snapshot-busy');
  const entry = sessions.get(snapshotId);
  if (entry && entry.active > 0) throw new Error('snapshot-busy');
  disposingSnapshots.add(snapshotId);
  try {
    if (entry) await retire(entry);
    dispose();
  } finally {
    disposingSnapshots.delete(snapshotId);
  }
}

/** Close all pooled children; new requests fail closed during host shutdown. */
export async function closeResidentNativeQuerySessions(): Promise<void> {
  if (shuttingDown) throw new Error('query-session-pool-closing');
  shuttingDown = true;
  try {
    await Promise.all([...sessions.values()].map((entry) => retire(entry)));
  } finally {
    shuttingDown = false;
  }
}

export function residentNativeQuerySessionCount(): number {
  return sessions.size;
}
