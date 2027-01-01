import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  openSync,
  closeSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  JOURNAL_READER_LIMITS,
  ReplayJournal,
  recoverAuthoritativeJournalTornSuffix,
  readReplayJournal,
} from '../../src/application/replay-journal.js';

describe('authoritative journal reader safety', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const directory of dirs.splice(0, dirs.length)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function tempDir(): string {
    const directory = mkdtempSync(join(tmpdir(), 'workspai-journal-safe-'));
    dirs.push(directory);
    return directory;
  }

  it('rejects forged record lengths before allocation', () => {
    const directory = tempDir();
    const journal = ReplayJournal.create(directory);
    journal.append(1, Buffer.from('ok'));
    journal.close();
    const path = join(directory, 'journal.rjnl');
    const bytes = readFileSync(path);
    // Patch the first record length to 0xffffffff without reallocating the file.
    bytes.writeUInt32LE(0xffffffff, 56 + 8);
    writeFileSync(path, bytes);
    const previousAlloc = Buffer.alloc;
    let requested = 0;
    (Buffer as unknown as { alloc: typeof Buffer.alloc }).alloc = ((
      size: number,
      ...rest: unknown[]
    ) => {
      requested = size;
      if (size >= JOURNAL_READER_LIMITS.maxRecordBytes) {
        throw new Error('probe-large-allocation-blocked');
      }
      return previousAlloc.call(Buffer, size, ...(rest as []));
    }) as typeof Buffer.alloc;
    try {
      expect(() => ReplayJournal.reopen(directory)).toThrow(/journal-record-quota|probe-large/);
      expect(requested).toBeLessThanOrEqual(JOURNAL_READER_LIMITS.maxRecordBytes);
    } finally {
      Buffer.alloc = previousAlloc;
    }
  });

  it('recovers a torn four-byte EOF suffix from a committed prefix', () => {
    const directory = tempDir();
    const journal = ReplayJournal.create(directory);
    journal.append(1, Buffer.from('begin'));
    journal.append(20, Buffer.alloc(0));
    journal.append(23, Buffer.alloc(0));
    journal.close();
    const path = join(directory, 'journal.rjnl');
    const before = readFileSync(path);
    writeFileSync(path, Buffer.concat([before, Buffer.from([1, 0, 0, 0])]));
    const recovered = recoverAuthoritativeJournalTornSuffix(directory);
    expect(recovered.tornSuffixBytes).toBe(4);
    expect(existsSync(join(directory, 'journal.rjnl.torn'))).toBe(true);
    const frames = readReplayJournal(readFileSync(path), undefined, { requireFinish: false });
    expect(frames.length).toBe(3);
    expect(frames.at(-1)?.kind).toBe(23);
  });

  it('rejects another session before repairing or overwriting a torn tail', () => {
    const directory = tempDir();
    const journal = ReplayJournal.create(directory);
    journal.append(1, Buffer.from('ok'));
    journal.close();
    const torn = Buffer.concat([readFileSync(journal.path), Buffer.of(1, 2)]);
    writeFileSync(journal.path, torn);
    expect(() => ReplayJournal.reopen(directory, 'other')).toThrow('journal-session');
    expect(readFileSync(journal.path)).toEqual(torn);
    expect(existsSync(join(directory, 'journal.rjnl.torn'))).toBe(false);
    const reopened = ReplayJournal.reopen(directory, journal.sessionId);
    reopened.close();
    expect(readFileSync(join(directory, 'journal.rjnl.torn'))).toEqual(Buffer.of(1, 2));
  });

  it('closes descriptors when reopen scanning fails', () => {
    const directory = tempDir();
    writeFileSync(join(directory, 'journal.rjnl'), Buffer.from('not-a-journal'), { mode: 0o600 });
    const before = openSync(devNull, 'r');
    closeSync(before);
    for (let index = 0; index < 50; index += 1) {
      expect(() => ReplayJournal.reopen(directory)).toThrow(/journal-(magic|truncated|version)/);
    }
    const probe = openSync(devNull, 'r');
    closeSync(probe);
    // Descriptor numbers should not have climbed by ~50.
    expect(probe - before).toBeLessThan(10);
  });
});
