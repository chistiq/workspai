import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readReplayJournal, ReplayJournal } from '../../src/application/replay-journal.js';
import {
  assertSharedWirePayload,
  prepareSharedWirePayload,
  type SharedWirePayload,
} from '../../src/application/shared-payload-buffer.js';

describe('shared payload buffer', () => {
  it('matches legacy append digests', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspai-shared-payload-'));
    try {
      const journal = ReplayJournal.create(directory);
      const body = Buffer.from('PM2\0partition-payload', 'utf8');
      const prepared = prepareSharedWirePayload(11, body);
      assertSharedWirePayload(prepared);
      const sharedRecord = journal.appendPrepared(prepared);
      const legacyRecord = journal.append(11, body);
      journal.close();
      expect(sharedRecord.payloadDigest).toBe(legacyRecord.payloadDigest);
      const frames = readReplayJournal(readFileSync(journal.path), journal.sessionId, {
        requireFinish: false,
      });
      expect(frames[0]?.payloadDigest).toBe(prepared.payloadDigest);
      expect(frames[1]?.payload.equals(body)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a payload that did not come from the shared factory', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspai-shared-payload-bad-'));
    try {
      const journal = ReplayJournal.create(directory);
      const forged = {
        kind: 2,
        payloadDigest: '00'.repeat(32),
        byteLength: 7,
      } as SharedWirePayload;
      expect(() => journal.appendPrepared(forged)).toThrow('shared-payload-invalid');
      journal.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps journal and wire bytes stable if the caller mutates its source buffer', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspai-shared-payload-mutation-'));
    try {
      const journal = ReplayJournal.create(directory);
      const body = Buffer.from('original');
      const prepared = prepareSharedWirePayload(2, body);
      body.fill(0);
      journal.appendPrepared(prepared);
      journal.close();
      const [record] = readReplayJournal(readFileSync(journal.path), journal.sessionId, {
        requireFinish: false,
      });
      expect(record?.payload.toString('utf8')).toBe('original');
      expect(record?.payloadDigest).toBe(prepared.payloadDigest);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
