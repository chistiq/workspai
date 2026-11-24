import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';

import {
  forEachReplayJournalRecord,
  readReplayJournal,
  ReplayJournal,
  type ReplayFrame,
  type ReplayJournal as ReplayJournalType,
} from './replay-journal.js';
import { NATIVE_COMPACT_PARTITION_MAGIC } from './compact-native-partition.js';

const LEGACY_PARTITION_MAGIC = Buffer.from('PM2\0');
const BEGIN = 1;
const UPSERT = 2;
const REMOVE = 3;
const COMMIT = 4;
const FINGERPRINT = 6;
const CONTENT_CLOCK = 7;
const OBSERVATION = 8;
const GEN_BEGIN = 10;
const GEN_UPSERT = 11;
const GEN_COMMIT = 13;
const GEN_ABORT = 14;
const BUILD_BEGIN = 20;
const BUILD_ABORT = 21;
const BUILD_PREPARE = 22;
const BUILD_FINALIZE = 23;
const BUILD_MEMBERSHIP = 25;
const FINISH = 255;
const HEADER_BYTES = 4 + 4 + 16 + 32;
const GENERATION_PROTOCOL = 'workspai.graph.provider-generation.v1';

interface ScopeImage {
  readonly generationId: string;
  readonly scopeKey: string;
  readonly providerId: string;
  readonly members: Map<string, string>;
}

interface DurableStateImage {
  readonly upserts: Map<string, ReplayFrame>;
  readonly fingerprints: Map<string, ReplayFrame>;
  readonly observations: Map<string, ReplayFrame>;
  readonly scopes: Map<string, ScopeImage>;
  contentClock?: ReplayFrame;
  prepare?: ReplayFrame;
}

interface ImageDraft extends DurableStateImage {
  activeScope?: ScopeImage;
  /** Digests staged by GEN_UPSERT; discarded on GEN_ABORT. */
  readonly pendingGenerationMembers: Map<string, string>;
  /** Upsert frames staged by GEN_UPSERT; promoted only on commit/membership. */
  readonly pendingGenerationUpserts: Map<string, ReplayFrame>;
}

function emptyImage(): DurableStateImage {
  return {
    upserts: new Map(),
    fingerprints: new Map(),
    observations: new Map(),
    scopes: new Map(),
  };
}

function cloneImage(source: DurableStateImage): ImageDraft {
  return {
    upserts: new Map(source.upserts),
    fingerprints: new Map(source.fingerprints),
    observations: new Map(source.observations),
    scopes: new Map(
      [...source.scopes].map(([key, scope]) => [key, { ...scope, members: new Map(scope.members) }])
    ),
    ...(source.contentClock ? { contentClock: source.contentClock } : {}),
    ...(source.prepare ? { prepare: source.prepare } : {}),
    pendingGenerationMembers: new Map(),
    pendingGenerationUpserts: new Map(),
  };
}

function clearPendingGeneration(target: ImageDraft): void {
  target.pendingGenerationMembers.clear();
  target.pendingGenerationUpserts.clear();
  target.activeScope = undefined;
}

/**
 * Promote accepted generation members into the durable upsert image.
 * Matches replay semantics: staged GEN_UPSERT bodies become visible only after
 * GEN_COMMIT / BUILD_MEMBERSHIP; declared digests may also reaffirm existing upserts.
 */
function promotePendingGeneration(target: ImageDraft, members: ReadonlyMap<string, string>): void {
  for (const [partitionId, digest] of members) {
    const pending = target.pendingGenerationUpserts.get(partitionId);
    if (pending) {
      if (pending.payloadDigest !== digest) throw new Error('journal-compact-state');
      target.upserts.set(partitionId, pending);
      continue;
    }
    const existing = target.upserts.get(partitionId);
    if (!existing || existing.payloadDigest !== digest) {
      throw new Error('journal-compact-state');
    }
  }
}

function readTextAt(buffer: Buffer, offset: number): { value: string; next: number } | undefined {
  if (buffer.byteLength < offset + 4) return undefined;
  const length = buffer.readUInt32LE(offset);
  const start = offset + 4;
  if (buffer.byteLength < start + length) return undefined;
  return { value: buffer.subarray(start, start + length).toString('utf8'), next: start + length };
}

function text(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  const out = Buffer.allocUnsafe(4 + bytes.byteLength);
  out.writeUInt32LE(bytes.byteLength, 0);
  bytes.copy(out, 4);
  return out;
}

function u32(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeUInt32LE(value, 0);
  return out;
}

function isPartitionUpsertMagic(payload: Buffer): boolean {
  if (payload.byteLength < 4) return false;
  const magic = payload.subarray(0, 4);
  return magic.equals(LEGACY_PARTITION_MAGIC) || magic.equals(NATIVE_COMPACT_PARTITION_MAGIC);
}

function readPartitionIdFromUpsert(payload: Buffer): string | undefined {
  if (!isPartitionUpsertMagic(payload)) return undefined;
  return readTextAt(payload, 4)?.value;
}

function readRecordPartitionId(payload: Buffer): string | undefined {
  return readTextAt(payload, 0)?.value;
}

function decodeGenerationBegin(payload: Buffer): ScopeImage {
  if (payload.subarray(0, 5).toString('ascii') !== 'PBG1\0') {
    throw new Error('journal-compact-generation');
  }
  const generation = readTextAt(payload, 5);
  const scope = generation ? readTextAt(payload, generation.next) : undefined;
  const provider = scope ? readTextAt(payload, scope.next) : undefined;
  if (!generation || !scope || !provider) throw new Error('journal-compact-generation');
  return {
    generationId: generation.value,
    scopeKey: scope.value,
    providerId: provider.value,
    members: new Map(),
  };
}

function decodeGenerationCommit(payload: Buffer): Map<string, string> {
  if (payload.subarray(0, 5).toString('ascii') !== 'PBG1\0') {
    throw new Error('journal-compact-generation');
  }
  const generation = readTextAt(payload, 5);
  if (!generation) throw new Error('journal-compact-generation');
  if (generation.next === payload.byteLength) return new Map();
  if (payload.byteLength < generation.next + 4) throw new Error('journal-compact-generation');
  let offset = generation.next;
  const memberCount = payload.readUInt32LE(offset);
  offset += 4;
  const members = new Map<string, string>();
  for (let index = 0; index < memberCount; index += 1) {
    const partition = readTextAt(payload, offset);
    if (!partition || payload.byteLength < partition.next + 32 || members.has(partition.value)) {
      throw new Error('journal-compact-generation');
    }
    offset = partition.next;
    members.set(partition.value, payload.subarray(offset, offset + 32).toString('hex'));
    offset += 32;
  }
  if (offset !== payload.byteLength) throw new Error('journal-compact-generation');
  return members;
}

function decodeMembership(payload: Buffer): ScopeImage[] {
  if (payload.subarray(0, 5).toString('ascii') !== 'PBMT\0' || payload.byteLength < 9) {
    throw new Error('journal-compact-membership');
  }
  let offset = 5;
  const scopeCount = payload.readUInt32LE(offset);
  offset += 4;
  const scopes: ScopeImage[] = [];
  const seenPartitions = new Set<string>();
  for (let index = 0; index < scopeCount; index += 1) {
    const generation = readTextAt(payload, offset);
    const scope = generation ? readTextAt(payload, generation.next) : undefined;
    const provider = scope ? readTextAt(payload, scope.next) : undefined;
    const previous = provider ? readTextAt(payload, provider.next) : undefined;
    const protocol = previous ? readTextAt(payload, previous.next) : undefined;
    if (!generation || !scope || !provider || !protocol || protocol.value !== GENERATION_PROTOCOL) {
      throw new Error('journal-compact-membership');
    }
    offset = protocol.next;
    if (payload.byteLength < offset + 4) throw new Error('journal-compact-membership');
    const memberCount = payload.readUInt32LE(offset);
    offset += 4;
    const members = new Map<string, string>();
    for (let memberIndex = 0; memberIndex < memberCount; memberIndex += 1) {
      const id = readTextAt(payload, offset);
      if (!id || payload.byteLength < id.next + 32 || seenPartitions.has(id.value)) {
        throw new Error('journal-compact-membership');
      }
      offset = id.next;
      const digest = payload.subarray(offset, offset + 32).toString('hex');
      offset += 32;
      seenPartitions.add(id.value);
      members.set(id.value, digest);
    }
    scopes.push({
      generationId: generation.value,
      scopeKey: scope.value,
      providerId: provider.value,
      members,
    });
  }
  if (offset !== payload.byteLength) throw new Error('journal-compact-membership');
  return scopes;
}

function encodeMembership(scopes: readonly ScopeImage[]): Buffer {
  const parts: Buffer[] = [Buffer.from('PBMT\0'), u32(scopes.length)];
  for (const scope of [...scopes].sort((a, b) => a.scopeKey.localeCompare(b.scopeKey))) {
    parts.push(
      text(scope.generationId),
      text(scope.scopeKey),
      text(scope.providerId),
      text(''),
      text(GENERATION_PROTOCOL),
      u32(scope.members.size)
    );
    for (const [partitionId, digest] of [...scope.members].sort(([a], [b]) => a.localeCompare(b))) {
      parts.push(text(partitionId), Buffer.from(digest, 'hex'));
    }
  }
  return Buffer.concat(parts);
}

function syntheticFrame(kind: number, payload: Buffer): ReplayFrame {
  return {
    sequence: 0,
    kind,
    payload,
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    chainDigest: '',
  };
}

function removePartition(image: DurableStateImage, partitionId: string): void {
  image.upserts.delete(partitionId);
  image.fingerprints.delete(partitionId);
  image.observations.delete(partitionId);
  for (const [scopeKey, scope] of image.scopes) {
    if (!scope.members.delete(partitionId)) continue;
    if (scope.members.size === 0) image.scopes.delete(scopeKey);
  }
}

function replaceScope(image: DurableStateImage, scope: ScopeImage): void {
  const previous = image.scopes.get(scope.scopeKey);
  if (previous) {
    for (const partitionId of previous.members.keys()) {
      if (!scope.members.has(partitionId)) removePartition(image, partitionId);
    }
  }
  for (const [partitionId, digest] of scope.members) {
    const upsert = image.upserts.get(partitionId);
    if (!upsert || upsert.payloadDigest !== digest) throw new Error('journal-compact-state');
  }
  image.scopes.set(scope.scopeKey, { ...scope, members: new Map(scope.members) });
}

/** Fold one journal frame into the compact state image. History frames are not retained. */
function foldDurableStateFrame(
  committed: DurableStateImage,
  draft: ImageDraft | undefined,
  frame: ReplayFrame
): { committed: DurableStateImage; draft: ImageDraft | undefined } {
  if (frame.kind === FINISH) return { committed, draft };
  if (frame.kind === BEGIN) return { committed, draft };
  if (frame.kind === BUILD_BEGIN) {
    return { committed, draft: cloneImage(committed) };
  }
  if (frame.kind === BUILD_ABORT) {
    return { committed, draft: undefined };
  }
  if (frame.kind === BUILD_FINALIZE) {
    return { committed: draft ?? committed, draft: undefined };
  }
  const target = draft ?? cloneImage(committed);
  const nextDraft = draft ?? target;
  if (frame.kind === UPSERT) {
    const id = readPartitionIdFromUpsert(frame.payload);
    if (!id) throw new Error('journal-compact-upsert');
    target.upserts.set(id, frame);
    // Keep accepted scope membership digests aligned with session upserts so a
    // later compact/replay cannot declare a stale digest (native-rejection:20).
    for (const scope of target.scopes.values()) {
      if (scope.members.has(id)) {
        scope.members.set(id, frame.payloadDigest);
      }
    }
    return { committed, draft: nextDraft };
  }
  if (frame.kind === GEN_UPSERT) {
    // Generation staging is independent of accepted upserts until commit/membership.
    const id = readPartitionIdFromUpsert(frame.payload);
    if (!id) throw new Error('journal-compact-upsert');
    target.pendingGenerationUpserts.set(id, frame);
    target.pendingGenerationMembers.set(id, frame.payloadDigest);
    return { committed, draft: nextDraft };
  }
  if (frame.kind === REMOVE) {
    const id = readRecordPartitionId(frame.payload);
    if (id) removePartition(target, id);
    return { committed, draft: nextDraft };
  }
  if (frame.kind === FINGERPRINT) {
    const id = readRecordPartitionId(frame.payload);
    if (id) target.fingerprints.set(id, frame);
    return { committed, draft: nextDraft };
  }
  if (frame.kind === OBSERVATION) {
    const id = readRecordPartitionId(frame.payload);
    if (id) target.observations.set(id, frame);
    return { committed, draft: nextDraft };
  }
  if (frame.kind === CONTENT_CLOCK) {
    target.contentClock = frame;
    return { committed, draft: nextDraft };
  }
  if (frame.kind === BUILD_PREPARE) {
    target.prepare = frame;
    return { committed, draft: nextDraft };
  }
  if (frame.kind === COMMIT) {
    // Legacy COMMIT carries the same composition header as BUILD_PREPARE.
    target.prepare = frame;
    return { committed: target, draft: undefined };
  }
  if (frame.kind === BUILD_MEMBERSHIP) {
    const scopes = decodeMembership(frame.payload);
    for (const scope of scopes) {
      promotePendingGeneration(target, scope.members);
      replaceScope(target, scope);
    }
    clearPendingGeneration(target);
    return { committed, draft: nextDraft };
  }
  if (frame.kind === GEN_BEGIN) {
    clearPendingGeneration(target);
    target.activeScope = decodeGenerationBegin(frame.payload);
    return { committed, draft: nextDraft };
  }
  if (frame.kind === GEN_ABORT) {
    // Discard staged generation facts/digests; leave accepted upserts untouched.
    clearPendingGeneration(target);
    return { committed, draft: nextDraft };
  }
  if (frame.kind === GEN_COMMIT) {
    if (!target.activeScope) throw new Error('journal-compact-generation');
    const declared = decodeGenerationCommit(frame.payload);
    const members = declared.size > 0 ? declared : new Map(target.pendingGenerationMembers);
    promotePendingGeneration(target, members);
    replaceScope(target, {
      ...target.activeScope,
      members,
    });
    clearPendingGeneration(target);
  }
  return { committed, draft: nextDraft };
}

function buildDurableStateImage(frames: readonly ReplayFrame[]): DurableStateImage {
  let committed = emptyImage();
  let draft: ImageDraft | undefined;
  for (const frame of frames) {
    ({ committed, draft } = foldDurableStateFrame(committed, draft, frame));
  }
  if (!committed.prepare) throw new Error('journal-compact-empty');
  // Empty upserts are valid after the last partition is removed.
  return committed;
}

/**
 * Stream-fold the on-disk journal into an O(current state) image. History
 * payloads are discarded after each fold step.
 */
function scanDurableStateImageFromPath(
  path: string,
  sessionId: string
): {
  readonly header: Buffer;
  readonly sessionBegin: ReplayFrame;
  readonly image: DurableStateImage;
} {
  let sessionBegin: ReplayFrame | undefined;
  let committed = emptyImage();
  let draft: ImageDraft | undefined;
  const { header } = forEachReplayJournalRecord(
    path,
    sessionId,
    { requireFinish: false },
    (frame) => {
      if (frame.kind === BEGIN && !sessionBegin) {
        sessionBegin = frame;
        return;
      }
      ({ committed, draft } = foldDurableStateFrame(committed, draft, frame));
    }
  );
  if (!sessionBegin) throw new Error('journal-compact-begin');
  if (!committed.prepare) throw new Error('journal-compact-empty');
  return { header, sessionBegin, image: committed };
}

function selectCompactJournalFramesFromImage(
  sessionBegin: ReplayFrame,
  image: DurableStateImage
): ReplayFrame[] {
  const prepare = image.prepare;
  if (!prepare) throw new Error('journal-compact-empty');
  const scoped = new Set([...image.scopes.values()].flatMap((scope) => [...scope.members.keys()]));
  const selected: ReplayFrame[] = [sessionBegin, syntheticFrame(BUILD_BEGIN, Buffer.alloc(0))];
  const orderedUpserts = [...image.upserts].sort(([a], [b]) => a.localeCompare(b));
  // SESSION_UPSERT is forbidden while generation staging is active. Replay
  // unscoped partitions first, then stage all scoped partitions and bind them
  // atomically with BUILD_MEMBERSHIP.
  for (const [partitionId, upsert] of orderedUpserts) {
    if (!scoped.has(partitionId)) selected.push(syntheticFrame(UPSERT, upsert.payload));
  }
  for (const [partitionId, upsert] of orderedUpserts) {
    if (scoped.has(partitionId)) selected.push(syntheticFrame(GEN_UPSERT, upsert.payload));
  }
  if (image.scopes.size > 0) {
    selected.push(syntheticFrame(BUILD_MEMBERSHIP, encodeMembership([...image.scopes.values()])));
  }
  for (const frame of [...image.fingerprints]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, value]) => value)) {
    selected.push(syntheticFrame(FINGERPRINT, frame.payload));
  }
  for (const frame of [...image.observations]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, value]) => value)) {
    selected.push(syntheticFrame(OBSERVATION, frame.payload));
  }
  selected.push(syntheticFrame(BUILD_PREPARE, prepare.payload));
  if (image.contentClock) selected.push(syntheticFrame(CONTENT_CLOCK, image.contentClock.payload));
  selected.push(syntheticFrame(BUILD_FINALIZE, Buffer.alloc(0)));
  return selected;
}

/** Build a self-contained O(current state) replay image. */
export function selectCompactJournalFrames(frames: readonly ReplayFrame[]): ReplayFrame[] {
  const sessionBegin = frames.find((frame) => frame.kind === BEGIN);
  if (!sessionBegin) throw new Error('journal-compact-begin');
  const image = buildDurableStateImage(frames);
  return selectCompactJournalFramesFromImage(sessionBegin, image);
}

function writeAll(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const wrote = writeSync(fd, buffer, offset, buffer.byteLength - offset);
    if (wrote <= 0) throw new Error('journal-write');
    offset += wrote;
  }
}

function appendRecord(
  fd: number,
  chain: Buffer<ArrayBufferLike>,
  sequence: number,
  kind: number,
  payload: Buffer
): Buffer<ArrayBufferLike> {
  const payloadDigest = createHash('sha256').update(payload).digest();
  const head = Buffer.allocUnsafe(12);
  head.writeUInt32LE(sequence, 0);
  head.writeUInt32LE(kind, 4);
  head.writeUInt32LE(payload.byteLength, 8);
  const prefix = Buffer.concat([head, payload, payloadDigest]);
  const chainDigest = createHash('sha256').update(chain).update(prefix).digest();
  writeAll(fd, Buffer.concat([prefix, chainDigest]));
  return chainDigest;
}

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Atomically replace the journal with a self-contained current-state image. */
export function compactReplayJournal(journal: ReplayJournalType, directory: string): ReplayJournal {
  const path = journal.path;
  // Stream-fold history; retain only the current-state image plus selected frames.
  const scanned = scanDurableStateImageFromPath(path, journal.sessionId);
  const selected = selectCompactJournalFramesFromImage(scanned.sessionBegin, scanned.image);
  const nextPath = `${path}.next`;
  rmSync(nextPath, { force: true });
  const header = scanned.header;
  try {
    const fd = openSync(nextPath, 'wx', 0o600);
    try {
      writeAll(fd, Buffer.from(header));
      let chain: Buffer<ArrayBufferLike> = Buffer.alloc(32);
      for (const [sequence, frame] of selected.entries()) {
        chain = appendRecord(fd, chain, sequence, frame.kind, frame.payload);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Replacement is O(current state); verifying it as a buffer is bounded.
    const validated = readReplayJournal(readFileSync(nextPath), journal.sessionId, {
      requireFinish: false,
    });
    if (validated.length !== selected.length) throw new Error('journal-compact-validate');
    fsyncDirectory(directory);
    renameSync(nextPath, path);
    fsyncDirectory(directory);
  } catch (error) {
    // Only remove staging. Never delete the authoritative path after rename.
    rmSync(nextPath, { force: true });
    throw error;
  }
  // Replacement is durable on disk. Close the old descriptor, then open the
  // replacement. If reopen fails, the caller must recover the handle before reuse.
  try {
    journal.close();
  } catch {
    // already closed
  }
  return ReplayJournal.reopen(directory);
}

/** Test and recovery helper: keep the first records and atomically replace the journal. */
export function truncateJournalAfterRecordCount(
  directory: string,
  sessionId: string,
  keepRecords: number
): void {
  const path = `${directory}/journal.rjnl`;
  const file = readFileSync(path);
  const frames = readReplayJournal(file, sessionId, { requireFinish: false });
  const kept = frames.slice(0, Math.min(keepRecords, frames.length));
  const nextPath = `${path}.trunc`;
  rmSync(nextPath, { force: true });
  const header = file.subarray(0, HEADER_BYTES);
  const fd = openSync(nextPath, 'wx', 0o600);
  try {
    writeAll(fd, Buffer.from(header));
    let chain: Buffer<ArrayBufferLike> = Buffer.alloc(32);
    for (const [sequence, frame] of kept.entries()) {
      chain = appendRecord(fd, chain, sequence, frame.kind, frame.payload);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDirectory(directory);
  renameSync(nextPath, path);
  fsyncDirectory(directory);
}
