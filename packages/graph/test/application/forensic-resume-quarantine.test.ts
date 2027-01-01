import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import {
  composeThroughResidentSession,
  disposeResidentSessions,
  partitionJournalRoot,
  quarantineFailedResumeSession,
  residentSessionKey,
} from '../../src/application/native-partition-session.js';
import { requestForFacts, verifiedComposeBinaryReady } from './fixtures/replay-stream-fixture.js';

describe('forensic resume quarantine', () => {
  it('renames the authoritative directory instead of deleting it', () => {
    const parent = mkdtempSync(join(tmpdir(), 'workspai-forensic-'));
    try {
      const directory = join(parent, 'session');
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(join(directory, 'journal.rjnl'), 'authoritative-bytes', { mode: 0o600 });
      writeFileSync(join(directory, 'session.json'), '{"schema":"test"}\n', { mode: 0o600 });
      const quarantine = quarantineFailedResumeSession(directory, new Error('resume-fail'));
      expect(existsSync(directory)).toBe(false);
      expect(existsSync(quarantine)).toBe(true);
      expect(readFileSync(join(quarantine, 'journal.rjnl'), 'utf8')).toBe('authoritative-bytes');
      expect(readFileSync(join(quarantine, 'session.json'), 'utf8')).toContain('test');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('rethrows the resume error when rename cannot preserve forensics', () => {
    const missing = join(tmpdir(), `workspai-forensic-missing-${process.pid}-${Date.now()}`);
    expect(() => quarantineFailedResumeSession(missing, new Error('original-resume'))).toThrow(
      'original-resume'
    );
  }, 30_000);
});

describe.skipIf(!verifiedComposeBinaryReady())('forensic resume via resident acquire', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousWal: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-forensic-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-forensic-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
    delete process.env.WORKSPAI_GRAPH_RUST_WAL;
  });

  afterEach(async () => {
    await disposeResidentSessions();
    if (previousWal === undefined) delete process.env.WORKSPAI_GRAPH_RUST_WAL;
    else process.env.WORKSPAI_GRAPH_RUST_WAL = previousWal;
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  });

  it('preserves the failed resume journal when the next compose cold-opens', async () => {
    const request = {
      ...requestForFacts(1),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-10-02T00:00:00.000Z';
    const first = await composeThroughResidentSession(request, semanticFactCanonical, evaluatedAt, {
      aborted: false,
      throwIfAborted() {},
    });
    expect(first).toMatchObject({ status: 'complete' });
    await disposeResidentSessions();

    const live = join(partitionJournalRoot(), 'live', residentSessionKey(request));
    const journalPath = join(live, 'journal.rjnl');
    expect(existsSync(journalPath)).toBe(true);
    const preserved = readFileSync(journalPath);
    writeFileSync(journalPath, preserved.subarray(0, Math.min(24, preserved.byteLength)));

    const second = await composeThroughResidentSession(
      request,
      semanticFactCanonical,
      evaluatedAt,
      { aborted: false, throwIfAborted() {} }
    );
    expect(second).toMatchObject({ status: 'complete' });

    const liveParent = join(partitionJournalRoot(), 'live');
    const quarantines = readdirSync(liveParent).filter((name) => name.includes('.corrupt.'));
    expect(quarantines.length).toBeGreaterThanOrEqual(1);
    const quarantineJournal = join(liveParent, quarantines[0]!, 'journal.rjnl');
    expect(existsSync(quarantineJournal)).toBe(true);
    expect(
      readFileSync(quarantineJournal).equals(
        preserved.subarray(0, Math.min(24, preserved.byteLength))
      )
    ).toBe(true);
  });
});
