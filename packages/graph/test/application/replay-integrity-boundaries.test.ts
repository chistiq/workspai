import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  ReplayJournal,
  readReplayJournal,
  forEachReplayJournalRecord,
  replayJournalRecords,
  recoverAuthoritativeJournalTornSuffix,
} from '../../src/application/replay-journal.js';
import { prepareSharedWirePayload } from '../../src/application/shared-payload-buffer.js';
import { selectCompactJournalFrames as select } from '../../src/application/journal-compaction.js';
import { encodeBuildMembershipTableForTest } from '../../src/application/native-partition-session.js';

describe('journal reader parity', () => {
  const dirs: string[] = [];
  function create() {
    const dir = mkdtempSync(join(tmpdir(), 'graph-reader-'));
    dirs.push(dir);
    const journal = ReplayJournal.create(dir);
    journal.append(1, Buffer.from('record'));
    return { dir, journal, path: journal.path };
  }
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  it('rejects corruption before delivering a damaged record in all three readers', async () => {
    const { journal, dir, path } = create();
    journal.finish();
    journal.close();
    const full = readFileSync(path);
    const header = 56;
    const bad = (index: number) => {
      const bytes = Buffer.from(full);
      bytes[index] = 255;
      return bytes;
    };
    const cases: [string, Buffer][] = [
      ['magic', bad(0)],
      ['sequence', bad(header)],
      ['record-quota', bad(header + 11)],
      ['digest', bad(header + 12)],
      ['chain', bad(header + 12 + 6 + 32)],
      ['session', full],
      ['truncated', full.subarray(0, 10)],
      ['truncated', full.subarray(0, header + 4)],
      ['truncated', full.subarray(0, header + 15)],
      ['unfinished', full.subarray(0, header + 12 + 6 + 64)],
    ];
    for (const [error, bytes] of cases) {
      const id = error === 'session' ? 'wrong' : journal.sessionId;
      const visit = vi.fn(async () => {});
      const reason = 'journal-' + error;
      writeFileSync(path, bytes);
      expect(() => readReplayJournal(bytes, id)).toThrow(reason);
      expect(() => forEachReplayJournalRecord(path, id, {}, visit)).toThrow(reason);
      await expect(replayJournalRecords(path, id, {}, visit)).rejects.toThrow(reason);
      expect(visit).toHaveBeenCalledTimes(error === 'unfinished' ? 2 : 0);
      if (!['session', 'unfinished', 'truncated'].includes(error)) {
        expect(() => recoverAuthoritativeJournalTornSuffix(dir)).toThrow(reason);
        expect(readFileSync(path)).toEqual(bytes);
      }
    }
  });
  it('preserves the committed prefix and the exact torn suffix for inspection', () => {
    const { journal, path, dir } = create();
    journal.close();
    const first = readFileSync(path);
    const torn = Buffer.alloc(14);
    torn.writeUInt32LE(1, 0);
    torn.writeUInt32LE(10, 8);
    writeFileSync(path, Buffer.concat([first, torn]));
    expect(recoverAuthoritativeJournalTornSuffix(dir).tornSuffixBytes).toBe(torn.length);
    expect(readFileSync(path)).toEqual(first);
    expect(readFileSync(path + '.torn')).toEqual(torn);
  });
  it('bounds journal age and makes finalization idempotent without admitting more writes', () => {
    const { journal, dir } = create();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600000);
    try {
      expect(() => journal.append(1, Buffer.alloc(0))).toThrow('journal-age-quota');
      now.mockRestore();
      journal.finish();
      journal.finish();
      expect(() => journal.append(1, Buffer.alloc(0))).toThrow('journal-finished');
    } finally {
      journal.close();
    }
    journal.close();
    expect(() => journal.append(1, Buffer.alloc(0))).toThrow('journal-closed');
    expect(() => journal.appendPrepared(prepareSharedWirePayload(1, Buffer.from('x')))).toThrow(
      'journal-closed'
    );
    expect(() => ReplayJournal.reopen(dir)).toThrow('journal-finished');
  });
});

function frame(kind: number, payload: Buffer = Buffer.alloc(0)) {
  return {
    sequence: 0,
    kind,
    payload,
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    chainDigest: '',
  };
}
function text(s: string) {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(Buffer.byteLength(s));
  return Buffer.concat([len, Buffer.from(s)]);
}
describe('generation compaction integrity', () => {
  const begin = frame(1),
    commit = frame(4);
  const gen = Buffer.concat([Buffer.from('PBG1\0'), text('g')]);
  const start = frame(10, Buffer.concat([gen, text('scope'), text('provider')]));
  const stage = frame(11, Buffer.concat([Buffer.from('PM2\0'), text('p')]));
  const member = { partitionId: 'p', digest: stage.payloadDigest };
  const scope = {
    generationId: 'g',
    scopeKey: 'scope',
    providerId: 'provider',
    previousDigest: '',
    members: [member],
  };
  it('rejects missing session boundaries, malformed staged records and interrupted generations', () => {
    expect(() => select([commit])).toThrow('journal-compact-begin');
    expect(() => select([begin, frame(23)])).toThrow('journal-compact-empty');
    for (const invalid of [
      frame(2),
      frame(11),
      frame(13),
      frame(10),
      frame(10, gen),
      frame(10, gen.subarray(0, 6)),
      frame(10, start.payload.subarray(0, -1)),
    ]) {
      expect(() => select([begin, invalid, commit])).toThrow(/journal-compact-/);
    }
    const memberBytes = Buffer.concat([text('p'), Buffer.from(member.digest, 'hex')]);
    const one = Buffer.of(1, 0, 0, 0);
    for (const payload of [
      Buffer.alloc(0),
      gen.subarray(0, 6),
      Buffer.concat([gen, one.subarray(0, 2)]),
      Buffer.concat([gen, one, memberBytes.subarray(0, -1)]),
      Buffer.concat([gen, one, memberBytes, one]),
      Buffer.concat([gen, Buffer.of(2, 0, 0, 0), memberBytes, memberBytes]),
    ]) {
      expect(() => select([begin, start, stage, frame(13, payload), commit])).toThrow(
        'journal-compact-generation'
      );
    }
  });
  it('does not promote a partial table, duplicate membership, or an absent or substituted partition', () => {
    const data = encodeBuildMembershipTableForTest([scope]);
    const replay = (payload: Buffer) => select([begin, stage, frame(25, payload), commit]);
    for (let i = 0; i < data.length; i++)
      expect(() => replay(data.subarray(0, i))).toThrow('journal-compact-membership');
    expect(() => replay(Buffer.concat([data, Buffer.of(0)]))).toThrow('journal-compact-membership');
    expect(() =>
      replay(encodeBuildMembershipTableForTest([{ ...scope, members: [member, member] }]))
    ).toThrow('journal-compact-membership');
    for (const item of [
      { ...member, digest: 'ab'.repeat(32) },
      { ...member, partitionId: 'missing' },
    ]) {
      expect(() =>
        replay(encodeBuildMembershipTableForTest([{ ...scope, members: [item] }]))
      ).toThrow('journal-compact-state');
    }
  });
  it('retains committed generations and removes retired observations and fingerprints', () => {
    const saved = [
      begin,
      start,
      stage,
      frame(13, gen),
      frame(6, text('p')),
      frame(8, text('p')),
      commit,
    ];
    expect(select([...saved, frame(255)]).map((f) => f.kind)).toEqual([
      1, 20, 11, 25, 6, 8, 22, 23,
    ]);
    expect(select([...saved, frame(3, text('p')), commit]).map((f) => f.kind)).toEqual([
      1, 20, 22, 23,
    ]);
  });
});
