import { fsyncDirectory } from './native-directory-sync.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { portableIdentifierCodecDigest } from '../conformance/portable-identifier-codec.js';
import {
  recordJournalFsyncMs,
  recordJournalHashMs,
  recordJournalWriteMs,
} from './native-host-io-metrics.js';
import { sharedWirePayloadParts, type SharedWirePayload } from './shared-payload-buffer.js';

const MAGIC = Buffer.from('RJNL');
const VERSION = 2;
const HEADER_BYTES = 4 + 4 + 16 + 32;
const CODEC_DIGEST_BYTES = 32;
const MAX_JOURNAL_RECORD_BYTES = 32 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 512 * 1024 * 1024;
const MAX_JOURNAL_RECORDS = 1_000_000;
const MAX_JOURNAL_AGE_MS = 30 * 60 * 1000;

export const JOURNAL_READER_LIMITS = Object.freeze({
  maxRecordBytes: MAX_JOURNAL_RECORD_BYTES,
  maxJournalBytes: MAX_JOURNAL_BYTES,
  maxRecords: MAX_JOURNAL_RECORDS,
});

/** Soft thresholds for maintenance compaction after a durable FINALIZE. */
const JOURNAL_SOFT_COMPACT_BYTES = 64 * 1024 * 1024;
const JOURNAL_SOFT_COMPACT_RECORDS = 8_000;
const JOURNAL_SOFT_COMPACT_AGE_MS = 10 * 60 * 1000;

export const JOURNAL_MAINTENANCE_THRESHOLDS = Object.freeze({
  softCompactBytes: JOURNAL_SOFT_COMPACT_BYTES,
  softCompactRecords: JOURNAL_SOFT_COMPACT_RECORDS,
  softCompactAgeMs: JOURNAL_SOFT_COMPACT_AGE_MS,
});

export interface ReplayJournalRecord {
  readonly sequence: number;
  readonly kind: number;
  readonly payloadBytes: number;
  readonly payloadDigest: string;
  readonly chainDigest: string;
}

export interface ReplayFrame {
  readonly sequence: number;
  readonly kind: number;
  readonly payload: Buffer;
  readonly payloadDigest: string;
  readonly chainDigest: string;
}

export interface JournalScanResult {
  readonly sessionId: string;
  readonly sequence: number;
  readonly chain: Buffer;
  readonly finished: boolean;
  readonly last: ReplayJournalRecord | undefined;
  /** Byte offset of the first incomplete trailing bytes, or file size when clean. */
  readonly validEnd: number;
  readonly tornSuffixBytes: number;
}

/**
 * Child-process replay log for one composition directory.
 *
 * The journal keeps the chain digest and the last record's metadata. It does
 * not retain payloads. A new process can reopen the directory only when the
 * recorded owner is no longer the live writer. This is not a substitute for
 * an affected-set composer.
 */
export class ReplayJournal {
  readonly path: string;
  private fd: number;
  private sequence = 0;
  private chain: Buffer = Buffer.alloc(32);
  private finished = false;
  private closed = false;
  private last: ReplayJournalRecord | undefined;
  private bytes = HEADER_BYTES;
  private openedAt = Date.now();
  private groupFsyncDeferred = false;
  private groupFsyncDirty = false;

  /** Coalesce fsync until flushGroupFsync(); used during an open native build. */
  beginGroupFsyncDeferral(): void {
    this.groupFsyncDeferred = true;
    this.groupFsyncDirty = false;
  }

  flushGroupFsync(): void {
    if (!this.groupFsyncDirty) return;
    const fsyncStarted = performance.now();
    fsyncSync(this.fd);
    recordJournalFsyncMs(performance.now() - fsyncStarted);
    this.groupFsyncDirty = false;
  }

  endGroupFsyncDeferral(): void {
    this.flushGroupFsync();
    this.groupFsyncDeferred = false;
  }

  private constructor(
    directory: string,
    readonly sessionId: string,
    fd: number,
    sequence: number,
    chain: Buffer,
    last: ReplayJournalRecord | undefined
  ) {
    this.path = join(directory, 'journal.rjnl');
    this.fd = fd;
    this.sequence = sequence;
    this.chain = chain;
    this.last = last;
  }

  static create(directory: string, sessionId = randomBytes(16).toString('hex')): ReplayJournal {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'journal.rjnl');
    const fd = openSync(path, 'w', 0o600);
    const journal = new ReplayJournal(directory, sessionId, fd, 0, Buffer.alloc(32), undefined);
    writeAll(
      fd,
      Buffer.concat([
        MAGIC,
        u32(VERSION),
        Buffer.from(sessionId, 'hex'),
        Buffer.from(portableIdentifierCodecDigest(), 'hex'),
      ])
    );
    fsyncSync(fd);
    return journal;
  }

  static reopen(directory: string, expectedSessionId?: string): ReplayJournal {
    recoverAuthoritativeJournalTornSuffix(directory, expectedSessionId);
    const path = join(directory, 'journal.rjnl');
    const fd = openSync(path, 'r+');
    try {
      const scanned = scanJournal(fd);
      if (expectedSessionId !== undefined && scanned.sessionId !== expectedSessionId) {
        throw new Error('journal-session');
      }
      if (scanned.tornSuffixBytes > 0) throw new Error('journal-torn-unrecoverable');
      if (scanned.finished) throw new Error('journal-finished');
      const journal = new ReplayJournal(
        directory,
        scanned.sessionId,
        fd,
        scanned.sequence,
        scanned.chain,
        scanned.last
      );
      journal.bytes = scanned.validEnd;
      return journal;
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // already closed or invalid
      }
      throw error;
    }
  }

  byteLength(): number {
    return this.bytes;
  }

  recordCount(): number {
    return this.sequence;
  }

  ageMs(): number {
    return Math.max(0, Date.now() - this.openedAt);
  }

  /** Soft maintenance thresholds (below hard fail-closed writer quotas). */
  needsMaintenanceCompaction(): boolean {
    return (
      this.bytes >= JOURNAL_SOFT_COMPACT_BYTES ||
      this.sequence >= JOURNAL_SOFT_COMPACT_RECORDS ||
      this.ageMs() >= JOURNAL_SOFT_COMPACT_AGE_MS
    );
  }

  /** Test-only: backdate open time so the soft age threshold fires. */
  forceSoftAgeThresholdForTest(): void {
    this.openedAt = Date.now() - JOURNAL_SOFT_COMPACT_AGE_MS - 1;
  }

  get retainedPayloadBytes(): number {
    return 0;
  }

  get lastRecord(): ReplayJournalRecord | undefined {
    return this.last;
  }

  append(kind: number, payload: Buffer): ReplayJournalRecord {
    if (this.closed) throw new Error('journal-closed');
    const hashStarted = performance.now();
    const payloadDigest = createHash('sha256').update(payload).digest('hex');
    recordJournalHashMs(performance.now() - hashStarted);
    return this.appendKnownDigest(kind, payload, Buffer.from(payloadDigest, 'hex'));
  }

  /** Append an opaque factory payload without hashing its body a second time. */
  appendPrepared(prepared: SharedWirePayload): ReplayJournalRecord {
    const parts = sharedWirePayloadParts(prepared);
    return this.appendKnownDigest(prepared.kind, parts.body, parts.digestBytes);
  }

  private appendKnownDigest(
    kind: number,
    payload: Buffer,
    digestBytes: Buffer
  ): ReplayJournalRecord {
    if (this.closed) throw new Error('journal-closed');
    if (this.finished) throw new Error('journal-finished');
    if (Date.now() - this.openedAt > MAX_JOURNAL_AGE_MS) throw new Error('journal-age-quota');
    if (payload.byteLength > MAX_JOURNAL_RECORD_BYTES) throw new Error('journal-record-quota');
    if (this.sequence >= MAX_JOURNAL_RECORDS) throw new Error('journal-record-quota');
    const recordBytes = 12 + payload.byteLength + 64;
    if (this.bytes + recordBytes > MAX_JOURNAL_BYTES) throw new Error('journal-byte-quota');
    if (digestBytes.byteLength !== 32) throw new Error('journal-digest');
    const sequence = this.sequence;
    this.sequence += 1;
    const prefix = Buffer.concat([
      u32(sequence),
      u32(kind),
      u32(payload.byteLength),
      payload,
      digestBytes,
    ]);
    const chainDigest = createHash('sha256').update(this.chain).update(prefix).digest();
    const writeStarted = performance.now();
    writeAll(this.fd, Buffer.concat([prefix, chainDigest]));
    recordJournalWriteMs(performance.now() - writeStarted);
    if (this.groupFsyncDeferred) {
      this.groupFsyncDirty = true;
    } else {
      const fsyncStarted = performance.now();
      fsyncSync(this.fd);
      recordJournalFsyncMs(performance.now() - fsyncStarted);
    }
    this.chain = chainDigest;
    this.bytes += recordBytes;
    const record = {
      sequence,
      kind,
      payloadBytes: payload.byteLength,
      payloadDigest: digestBytes.toString('hex'),
      chainDigest: chainDigest.toString('hex'),
    };
    this.last = record;
    return record;
  }

  finish(): void {
    if (this.finished) return;
    this.endGroupFsyncDeferral();
    this.append(255, Buffer.alloc(0));
    this.finished = true;
    const fsyncStarted = performance.now();
    fsyncSync(this.fd);
    recordJournalFsyncMs(performance.now() - fsyncStarted);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      // Descriptor may already be invalid; treat as closed.
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}

/**
 * Stream-verify journal records without retaining the full history array.
 * Payloads are handed to `visit` one at a time; callers that only fold state
 * keep O(current state) memory.
 */
export function forEachReplayJournalRecord(
  path: string,
  expectedSession: string | undefined,
  options: { readonly requireFinish?: boolean },
  visit: (record: ReplayFrame) => void
): { readonly header: Buffer } {
  const fd = openSync(path, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    const header = readExactBounded(fd, HEADER_BYTES, fileSize);
    if (header.subarray(0, 4).toString('ascii') !== 'RJNL') throw new Error('journal-magic');
    const headerInfo = parseJournalHeader(header);
    if (expectedSession && headerInfo.sessionId !== expectedSession) {
      throw new Error('journal-session');
    }
    let chain: Buffer = Buffer.alloc(32);
    let expectedSequence = 0;
    let lastKind = -1;
    let offset = HEADER_BYTES;
    for (;;) {
      const remaining = fileSize - offset;
      if (remaining === 0) break;
      if (remaining < 12) throw new Error('journal-truncated');
      const head = readExactBounded(fd, 12, remaining);
      offset += 12;
      const sequence = head.readUInt32LE(0);
      const kind = head.readUInt32LE(4);
      const length = head.readUInt32LE(8);
      if (sequence !== expectedSequence) throw new Error('journal-sequence');
      assertJournalRecordBounds(length, expectedSequence, fileSize - offset);
      const payload = readExactBounded(fd, length, fileSize - offset);
      offset += length;
      const payloadDigest = readExactBounded(fd, 32, fileSize - offset);
      offset += 32;
      const chainDigest = readExactBounded(fd, 32, fileSize - offset);
      offset += 32;
      const actualPayload = createHash('sha256').update(payload).digest();
      if (!actualPayload.equals(payloadDigest)) throw new Error('journal-digest');
      const prefix = Buffer.concat([head, payload, payloadDigest]);
      const actualChain = createHash('sha256').update(chain).update(prefix).digest();
      if (!actualChain.equals(chainDigest)) throw new Error('journal-chain');
      chain = chainDigest;
      expectedSequence += 1;
      lastKind = kind;
      visit({
        sequence,
        kind,
        payload,
        payloadDigest: payloadDigest.toString('hex'),
        chainDigest: chainDigest.toString('hex'),
      });
    }
    if (options.requireFinish !== false && lastKind !== 255) throw new Error('journal-unfinished');
    return { header };
  } finally {
    closeSync(fd);
  }
}

export async function replayJournalRecords(
  path: string,
  expectedSession: string | undefined,
  options: { readonly requireFinish?: boolean },
  visit: (record: ReplayFrame) => Promise<void>
): Promise<void> {
  const fd = openSync(path, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    const header = readExactBounded(fd, HEADER_BYTES, fileSize);
    if (header.subarray(0, 4).toString('ascii') !== 'RJNL') throw new Error('journal-magic');
    const headerInfo = parseJournalHeader(header);
    if (expectedSession && headerInfo.sessionId !== expectedSession) {
      throw new Error('journal-session');
    }
    let chain: Buffer = Buffer.alloc(32);
    let expectedSequence = 0;
    let lastKind = -1;
    let offset = HEADER_BYTES;
    for (;;) {
      const remaining = fileSize - offset;
      if (remaining === 0) break;
      if (remaining < 12) throw new Error('journal-truncated');
      const head = readExactBounded(fd, 12, remaining);
      offset += 12;
      const sequence = head.readUInt32LE(0);
      const kind = head.readUInt32LE(4);
      const length = head.readUInt32LE(8);
      if (sequence !== expectedSequence) throw new Error('journal-sequence');
      assertJournalRecordBounds(length, expectedSequence, fileSize - offset);
      const payload = readExactBounded(fd, length, fileSize - offset);
      offset += length;
      const payloadDigest = readExactBounded(fd, 32, fileSize - offset);
      offset += 32;
      const chainDigest = readExactBounded(fd, 32, fileSize - offset);
      offset += 32;
      const actualPayload = createHash('sha256').update(payload).digest();
      if (!actualPayload.equals(payloadDigest)) throw new Error('journal-digest');
      const prefix = Buffer.concat([head, payload, payloadDigest]);
      const actualChain = createHash('sha256').update(chain).update(prefix).digest();
      if (!actualChain.equals(chainDigest)) throw new Error('journal-chain');
      chain = chainDigest;
      expectedSequence += 1;
      lastKind = kind;
      await visit({
        sequence,
        kind,
        payload,
        payloadDigest: payloadDigest.toString('hex'),
        chainDigest: chainDigest.toString('hex'),
      });
    }
    if (options.requireFinish !== false && lastKind !== 255) throw new Error('journal-unfinished');
  } finally {
    closeSync(fd);
  }
}

/**
 * Parses a small fixture buffer. Recovery uses replayJournalRecords so a
 * composition journal is not loaded into one array.
 */
export function readReplayJournal(
  file: Buffer,
  expectedSession?: string,
  options?: { readonly requireFinish?: boolean }
): readonly ReplayFrame[] {
  if (file.byteLength < HEADER_BYTES) throw new Error('journal-truncated');
  if (file.subarray(0, 4).toString('ascii') !== 'RJNL') throw new Error('journal-magic');
  const headerInfo = parseJournalHeader(file.subarray(0, HEADER_BYTES));
  if (expectedSession && headerInfo.sessionId !== expectedSession) {
    throw new Error('journal-session');
  }
  let at = HEADER_BYTES;
  let chain: Buffer = Buffer.alloc(32);
  let expectedSequence = 0;
  const records: ReplayFrame[] = [];
  while (at < file.byteLength) {
    const remaining = file.byteLength - at;
    if (remaining < 12) throw new Error('journal-truncated');
    const sequence = file.readUInt32LE(at);
    const kind = file.readUInt32LE(at + 4);
    const length = file.readUInt32LE(at + 8);
    if (sequence !== expectedSequence) throw new Error('journal-sequence');
    assertJournalRecordBounds(length, expectedSequence, remaining - 12);
    if (at + 12 + length + 64 > file.byteLength) throw new Error('journal-truncated');
    const payload = Buffer.from(file.subarray(at + 12, at + 12 + length));
    const payloadDigest = Buffer.from(file.subarray(at + 12 + length, at + 12 + length + 32));
    const chainDigest = Buffer.from(file.subarray(at + 12 + length + 32, at + 12 + length + 64));
    const actualPayload = createHash('sha256').update(payload).digest();
    if (!actualPayload.equals(payloadDigest)) throw new Error('journal-digest');
    const prefix = Buffer.concat([file.subarray(at, at + 12), payload, payloadDigest]);
    const actualChain = createHash('sha256').update(chain).update(prefix).digest();
    if (!actualChain.equals(chainDigest)) throw new Error('journal-chain');
    chain = chainDigest;
    expectedSequence += 1;
    at += 12 + length + 64;
    records.push({
      sequence,
      kind,
      payload,
      payloadDigest: payloadDigest.toString('hex'),
      chainDigest: chainDigest.toString('hex'),
    });
  }
  if (options?.requireFinish !== false && records.at(-1)?.kind !== 255) {
    throw new Error('journal-unfinished');
  }
  return records;
}

/**
 * Recover a physically torn EOF suffix while preserving the verified committed
 * prefix. Incomplete trailing bytes are copied to `journal.rjnl.torn` before
 * an atomic truncate/replace. Interior digest/chain failures are not recovered.
 */
export function recoverAuthoritativeJournalTornSuffix(
  directory: string,
  expectedSessionId?: string
): JournalScanResult {
  const path = join(directory, 'journal.rjnl');
  const fd = openSync(path, 'r');
  let scanned: JournalScanResult;
  try {
    scanned = scanJournal(fd);
  } finally {
    closeSync(fd);
  }
  // A stale owner must never repair another session's bytes.
  if (expectedSessionId !== undefined && scanned.sessionId !== expectedSessionId) {
    throw new Error('journal-session');
  }
  if (scanned.tornSuffixBytes <= 0) return scanned;
  if (scanned.validEnd < HEADER_BYTES) {
    throw new Error('journal-empty-committed-prefix');
  }
  const file = readFileSync(path);
  const torn = file.subarray(scanned.validEnd);
  const forensic = join(directory, 'journal.rjnl.torn');
  writeFileSync(forensic, torn, { mode: 0o600 });
  const next = join(directory, 'journal.rjnl.next');
  writeFileSync(next, file.subarray(0, scanned.validEnd), { mode: 0o600 });
  const nextFd = openSync(next, 'r+');
  try {
    fsyncSync(nextFd);
  } finally {
    closeSync(nextFd);
  }
  renameSync(next, path);
  fsyncDirectory(directory);
  return scanned;
}

function parseJournalHeader(header: Buffer): { readonly sessionId: string } {
  if (header.byteLength < HEADER_BYTES) throw new Error('journal-truncated');
  if (header.subarray(0, 4).toString('ascii') !== 'RJNL') throw new Error('journal-magic');
  const fileVersion = header.readUInt32LE(4);
  if (fileVersion !== VERSION) throw new Error('journal-version');
  const sessionId = header.subarray(8, 24).toString('hex');
  const codecDigest = header.subarray(24, 24 + CODEC_DIGEST_BYTES);
  const expectedCodec = Buffer.from(portableIdentifierCodecDigest(), 'hex');
  if (!codecDigest.equals(expectedCodec)) throw new Error('journal-codec');
  return { sessionId };
}

function assertJournalRecordBounds(
  length: number,
  sequence: number,
  remainingAfterHeader: number
): void {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error('journal-record-quota');
  if (length > MAX_JOURNAL_RECORD_BYTES) throw new Error('journal-record-quota');
  if (sequence >= MAX_JOURNAL_RECORDS) throw new Error('journal-record-quota');
  const trailer = length + 64;
  if (!Number.isSafeInteger(trailer) || trailer < 64) throw new Error('journal-record-quota');
  if (12 + trailer > MAX_JOURNAL_BYTES) throw new Error('journal-byte-quota');
  if (remainingAfterHeader < trailer) throw new Error('journal-truncated');
}

function scanJournal(fd: number): JournalScanResult {
  const fileSize = fstatSync(fd).size;
  const header = readExactBounded(fd, HEADER_BYTES, fileSize);
  if (header.subarray(0, 4).toString('ascii') !== 'RJNL') throw new Error('journal-magic');
  const { sessionId } = parseJournalHeader(header);
  let chain: Buffer = Buffer.alloc(32);
  let sequence = 0;
  let finished = false;
  let last: ReplayJournalRecord | undefined;
  let offset = HEADER_BYTES;
  for (;;) {
    const remaining = fileSize - offset;
    if (remaining === 0) {
      return {
        sessionId,
        sequence,
        chain,
        finished,
        last,
        validEnd: offset,
        tornSuffixBytes: 0,
      };
    }
    if (remaining < 12) {
      return {
        sessionId,
        sequence,
        chain,
        finished,
        last,
        validEnd: offset,
        tornSuffixBytes: remaining,
      };
    }
    const head = readExactBounded(fd, 12, remaining);
    const recordSequence = head.readUInt32LE(0);
    const kind = head.readUInt32LE(4);
    const length = head.readUInt32LE(8);
    if (recordSequence !== sequence) throw new Error('journal-sequence');
    const afterHeader = fileSize - (offset + 12);
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > MAX_JOURNAL_RECORD_BYTES ||
      sequence >= MAX_JOURNAL_RECORDS ||
      12 + length + 64 > MAX_JOURNAL_BYTES
    ) {
      throw new Error('journal-record-quota');
    }
    if (afterHeader < length + 64) {
      return {
        sessionId,
        sequence,
        chain,
        finished,
        last,
        validEnd: offset,
        tornSuffixBytes: remaining,
      };
    }
    offset += 12;
    const payload = readExactBounded(fd, length, fileSize - offset);
    offset += length;
    const payloadDigest = readExactBounded(fd, 32, fileSize - offset);
    offset += 32;
    const chainDigest = readExactBounded(fd, 32, fileSize - offset);
    offset += 32;
    const actualPayload = createHash('sha256').update(payload).digest();
    if (!actualPayload.equals(payloadDigest)) throw new Error('journal-digest');
    const actualChain = createHash('sha256')
      .update(chain)
      .update(Buffer.concat([head, payload, payloadDigest]))
      .digest();
    if (!actualChain.equals(chainDigest)) throw new Error('journal-chain');
    chain = chainDigest;
    sequence += 1;
    finished = kind === 255;
    last = {
      sequence: recordSequence,
      kind,
      payloadBytes: length,
      payloadDigest: payloadDigest.toString('hex'),
      chainDigest: chainDigest.toString('hex'),
    };
  }
}

function writeAll(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const wrote = writeSync(fd, buffer, offset, buffer.byteLength - offset);
    if (wrote <= 0) throw new Error('journal-write');
    offset += wrote;
  }
}

function readExactBounded(fd: number, length: number, remaining: number): Buffer {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error('journal-record-quota');
  if (length > remaining) throw new Error('journal-truncated');
  if (
    length > MAX_JOURNAL_RECORD_BYTES &&
    length !== HEADER_BYTES &&
    length !== 12 &&
    length !== 32
  ) {
    // Header/digest/fixed reads are small; payload length is pre-validated.
    throw new Error('journal-record-quota');
  }
  const buffer = readUpTo(fd, length);
  if (buffer.byteLength !== length) throw new Error('journal-truncated');
  return buffer;
}

function readUpTo(fd: number, length: number): Buffer {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error('journal-record-quota');
  if (
    length > MAX_JOURNAL_RECORD_BYTES &&
    length !== HEADER_BYTES &&
    length !== 12 &&
    length !== 32
  ) {
    throw new Error('journal-record-quota');
  }
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, null);
    if (read === 0) return buffer.subarray(0, offset);
    offset += read;
  }
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32LE(value, 0);
  return buffer;
}

export function readJournalBytes(path: string): Buffer {
  return readFileSync(path);
}
