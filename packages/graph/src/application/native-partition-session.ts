import { fsyncDirectory } from './native-directory-sync.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
import { nativeRustProcessEnvironment, residentProcessCwd } from './native-process-env.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  openSync,
  fsyncSync,
  closeSync,
  statSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { GraphProviderAdmissionError } from '../conformance/index.js';
import {
  assertPortableIdentifierCodecBinding,
  encodeFactBatchIdentity,
  encodeGraphPartitionIdentity,
  GRAPH_PORTABLE_IDENTIFIER_CODEC,
  portableIdentifierCodecBinding,
} from '../conformance/portable-identifier-codec.js';
import type { GraphObservationOrigin, GraphWorkspaceFact } from '../contracts/index.js';
import { isGraphFactAdmitted, sealProductOwnedGraphFact } from '../domain/admitted-graph-facts.js';
import type { GraphCancellationPort } from '../ports/index.js';
import {
  noteSourceFileNativeCommitted,
  noteSourceFileNativeIngest,
  noteSourceFileNativeSent,
} from './source-file-native-projection.js';
import { compactFactSupported, encodeCompactFactBatch } from './compact-fact-ir.js';
import {
  encodeNativeCompactPartitionFacts,
  encodeNativeCompactPartitionBodyFromBatch,
  encodeNativeCompactPartitionUpsert,
  encodeNativeCompactPartitionUpsertFromBatch,
  NATIVE_COMPACT_INPUT_PROTOCOL,
  NATIVE_COMPACT_PARTITION_MAGIC,
  partitionCompactWarmKey,
  partitionFingerprintCompactV3,
  type NativeCompactPartitionBody,
} from './compact-native-partition.js';
import {
  compactProtocolRequested,
  GRAPH_NATIVE_INPUT_DISABLED,
  GRAPH_NATIVE_INPUT_LEGACY_PROTOCOL,
  resolveNativeInputConfiguration,
  residentSessionNativeInputConfiguration,
  type GraphNativeInputConfiguration,
  nativeSessionIsolationDigest,
} from './native-input-configuration.js';
import type {
  GraphCompositionNativeTransportStats,
  GraphCompositionRequest,
  NativeGraphSnapshot,
} from './composition-types.js';
import {
  nativeSnapshotPackedPath,
  nativeSnapshotRoot,
  publishNativeSnapshot,
  snapshotFormat,
} from './native-snapshot-store.js';
import {
  digestReference,
  headerPayload,
  materializeNativeGraphSnapshot,
  parseQuality,
  resolveComposeBinary,
  requireVerifiedComposeBinary,
  resolveVerifiedComposeBinary,
  semanticDigests,
  snapshotPackaging,
  type OwnedCompositionComplete,
  type OwnedCompositionFallback,
  ownedInfrastructureFallback,
  ownedProviderAdmissionFallback,
} from './owned-composition.js';
import { retainOrIsolateGraphCompositionSource } from './compose-graph.js';
import {
  beginNativeHostIoBuild,
  bindNativeHostIoCollector,
  createNativeHostIoCollector,
  recordAckWaitMs,
  recordCanonicalizeMs,
  recordHostWireWriteMs,
  recordMembershipTableEncodeMs,
  recordPartitionEncodeMs,
  recordPartitionFingerprintMs,
  recordProviderStreamHandleMs,
  recordProviderStreamPullMs,
  recordRustWalFsyncMs,
  recordRustWalWriteMs,
  recordTrustedObservationMs,
  type NativeHostIoCollector,
} from './native-host-io-metrics.js';
import {
  nativeComposeDiagnosticEnabledForSession,
  NativeComposeDiagnosticBuild,
  type NativeComposeDiagnosticRecord,
  type NativeComposeDiagnosticNodeBuckets,
  NATIVE_COMPOSE_DIAG_MAX_BYTES,
  NATIVE_COMPOSE_DIAG_STDERR_PREFIX,
  validateRustComposeDiagnosticStderr,
  type NativeComposeDiagnosticOrchestrationBuckets,
} from './native-compose-diagnostic.js';
import type { ProviderStreamPullTelemetry } from './provider-stream-pull-telemetry.js';
import type { SharedMatrixSourceAnalysisSession } from '../contracts/shared-source-analysis.js';
import {
  replayJournalRecords,
  readReplayJournal,
  ReplayJournal,
  type ReplayFrame,
} from './replay-journal.js';
import { compactReplayJournal } from './journal-compaction.js';
import {
  prepareSharedWirePayload,
  sharedWirePayloadParts,
  type SharedWirePayload,
} from './shared-payload-buffer.js';
import {
  ReplayTransactionController,
  restoreReplayStateMaps,
  snapshotReplayStateMaps,
  scopeGenerationDigestFromMembers as scopeGenerationDigest,
} from './replay-transaction.js';

const BEGIN = 1;
const UPSERT = 2;
const REMOVE = 3;
const COMMIT = 4;
const ABORT = 5;
const GEN_BEGIN = 10;
const GEN_UPSERT = 11;
const GEN_REMOVE = 12;
const GEN_COMMIT = 13;
const GEN_ABORT = 14;
const BUILD_BEGIN = 20;
const BUILD_ABORT = 21;
const BUILD_PREPARE = 22;
const BUILD_FINALIZE = 23;
const TRANSPORT_FLUSH = 24;
const BUILD_MEMBERSHIP = 25;
/** Suppress Rust WAL appends while Node journal is the recovery authority. */
const REPLAY_BEGIN = 26;
/** Checkpoint/reset Rust WAL after journal replay; resume durable appends. */
const REPLAY_END = 27;
const FINGERPRINT = 6;
const CONTENT_CLOCK = 7;
const OBSERVATION = 8;
const MAX_PARTITION_BYTES = 8 * 1024 * 1024;
/** Credit window inside the measured 16–64 partition and 1–4 MiB range. */
const TRANSPORT_WINDOW_PARTITIONS = 32;
const TRANSPORT_WINDOW_BYTES = 2 * 1024 * 1024;
const TRANSPORT_ACK_BATCH_LIMIT = 16;
export const NATIVE_TRANSPORT_WINDOW = Object.freeze({
  partitions: TRANSPORT_WINDOW_PARTITIONS,
  bytes: TRANSPORT_WINDOW_BYTES,
});
const TRANSPORT_WRITE_CHUNK = 16 * 1024;
const MAX_RETAINED_DEAD_SESSIONS = 8;
const MAX_RESIDENT_SESSIONS = 4;
const RESIDENT_TTL_MS = 30 * 60 * 1000;
const SESSION_SCHEMA = 'workspai.graph.replay-session.v2';
const GENERATION_PROTOCOL = 'workspai.graph.provider-generation.v1';

interface NativeChildExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function readVerifiedComposeBinarySha256(binaryPath: string): string {
  const sidecar = `${binaryPath}.sha256`;
  if (!existsSync(sidecar)) return '';
  return readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0] ?? '';
}

function spawnResidentComposeChild(
  binaryPath: string,
  directory: string
): ChildProcessWithoutNullStreams {
  const env = nativeRustProcessEnvironment();
  if (process.env.WORKSPAI_GRAPH_RUST_WAL === '1') {
    env.WORKSPAI_GRAPH_SESSION_DIRECTORY = directory;
  } else {
    delete env.WORKSPAI_GRAPH_SESSION_DIRECTORY;
  }
  if (process.env.WORKSPAI_GRAPH_COMPOSE_DIAG === '1') {
    const sidecar = `${binaryPath}.sha256`;
    if (existsSync(sidecar)) {
      const digest = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0] ?? '';
      if (digest) env.WORKSPAI_GRAPH_COMPOSE_DIAG_BINARY_SHA = digest;
    }
  } else {
    delete env.WORKSPAI_GRAPH_COMPOSE_DIAG_BINARY_SHA;
  }
  return spawn(binaryPath, ['session'], {
    cwd: residentProcessCwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  });
}

function transportAckLatencyP95Ms(latencies: readonly number[]): number {
  if (latencies.length === 0) return 0;
  const ordered = [...latencies].sort((left, right) => left - right);
  const index = Math.min(ordered.length - 1, Math.max(0, Math.ceil(0.95 * ordered.length) - 1));
  return ordered[index] ?? 0;
}

function nativeTransportDataFrameKind(kind: number): boolean {
  return kind === UPSERT || kind === GEN_UPSERT || kind === GEN_REMOVE;
}

export interface PartitionUpsertMetadata {
  readonly providerId: string;
  readonly providerVersion: string;
  readonly sourceIdentity: string;
  readonly sourceDigest: string;
  readonly unknownZones: readonly unknown[];
  readonly unsupportedZones: readonly unknown[];
  readonly coverage: readonly unknown[];
  readonly staleZones: readonly { readonly scope: string; readonly reason: string }[];
  readonly batchStatus: string;
  readonly streaming: 'legacy-array' | 'bounded';
  readonly semanticDigest?: string;
}

export interface PartitionCommitStats {
  readonly recomputed: boolean;
  readonly contentEvaluatedAt: string;
  readonly reusedPartitions: number;
  readonly touchedPartitions: number;
  readonly affectedFacts: number;
  readonly parsedFacts: number;
  readonly factDigest: string;
  readonly contentDigest: string;
  readonly packedDigest: string;
  readonly snapshotId: string;
  readonly partitions: readonly {
    readonly partitionId: string;
    readonly providerId: string;
    readonly sourceIdentity: string;
    readonly sourceDigest: string;
    readonly metadata: string;
  }[];
  readonly native: {
    readonly facts: number;
    readonly nodes: number;
    readonly edges: number;
    readonly packedBytes: number;
    readonly canonicalBytes: number;
    readonly spillBytes: number;
    readonly retainedCanonicalBytes: number;
    readonly rustRssBytes: number;
    readonly rssKnown: boolean;
    readonly ingestMs: number;
    readonly digestMs: number;
    readonly edgeMs: number;
    readonly publishMs: number;
    readonly decisions: number;
    readonly unresolved: number;
    readonly quality: ReturnType<typeof parseQuality>;
  };
}

interface SessionManifest {
  readonly schema: typeof SESSION_SCHEMA;
  readonly sessionId: string;
  readonly pid: number;
  readonly startedAt: number;
  readonly startTicks: string;
  readonly nonce: string;
  readonly status: 'open';
  readonly portableIdentifierCodec: {
    readonly id: typeof GRAPH_PORTABLE_IDENTIFIER_CODEC.id;
    readonly version: typeof GRAPH_PORTABLE_IDENTIFIER_CODEC.version;
  };
}

function sessionPortableIdentifierCodec(): SessionManifest['portableIdentifierCodec'] {
  return {
    id: GRAPH_PORTABLE_IDENTIFIER_CODEC.id,
    version: GRAPH_PORTABLE_IDENTIFIER_CODEC.version,
  };
}

function validateSessionManifestCodec(manifest: SessionManifest): void {
  assertPortableIdentifierCodecBinding(manifest.portableIdentifierCodec ?? {});
}

class FrameReader {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private ended = false;
  private failed: Error | undefined;
  private waiters: {
    bytes: number;
    resolve: (value: Buffer) => void;
    reject: (error: Error) => void;
  }[] = [];

  constructor(stream: NodeJS.ReadableStream) {
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.pending.push(buffer);
      this.pendingBytes += buffer.byteLength;
      this.drain();
    });
    stream.on('end', () => {
      this.ended = true;
      this.drain();
    });
    stream.on('error', (error: Error) => {
      this.failed = error;
      this.drain();
    });
  }

  read(bytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ bytes, resolve, reject });
      this.drain();
    });
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0]!;
      if (this.failed) {
        this.waiters.shift();
        waiter.reject(this.failed);
        continue;
      }
      if (this.pendingBytes < waiter.bytes) {
        if (this.ended) {
          this.waiters.shift();
          waiter.reject(new Error('unexpected-eof'));
        }
        return;
      }
      this.waiters.shift();
      const out = Buffer.allocUnsafe(waiter.bytes);
      let filled = 0;
      while (filled < waiter.bytes) {
        const next = this.pending[0];
        if (!next) break;
        const take = Math.min(next.byteLength, waiter.bytes - filled);
        next.copy(out, filled, 0, take);
        filled += take;
        if (take === next.byteLength) this.pending.shift();
        else this.pending[0] = next.subarray(take);
      }
      this.pendingBytes -= waiter.bytes;
      waiter.resolve(out);
    }
  }
}

async function readFrame(reader: FrameReader): Promise<Buffer> {
  const prefix = await reader.read(4);
  const length = prefix.readUInt32LE(0);
  if (length <= 0 || length > 32 * 1024 * 1024) throw new Error('frame-length');
  return reader.read(length);
}

function frame(kind: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.byteLength);
  out.writeUInt32LE(1 + payload.byteLength, 0);
  out[4] = kind;
  payload.copy(out, 5);
  return out;
}

function u32(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeUInt32LE(value, 0);
  return out;
}

function text(value: string | Buffer): Buffer {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([u32(body.byteLength), body]);
}

function wireBytes(value: Buffer): Buffer {
  return Buffer.concat([u32(value.byteLength), value]);
}

function encodeGenerationBegin(
  generationId: string,
  scopeKey: string,
  providerId: string,
  previousDigest: string
): Buffer {
  return Buffer.concat([
    Buffer.from('PBG1\0'),
    text(generationId),
    text(scopeKey),
    text(providerId),
    text(previousDigest),
    text(GENERATION_PROTOCOL),
  ]);
}

function encodeGenerationCommit(
  generationId: string,
  members: ReadonlyArray<{ readonly partitionId: string; readonly digest: string }> = []
): Buffer {
  const ordered = [...members].sort((left, right) =>
    left.partitionId.localeCompare(right.partitionId)
  );
  const parts: Buffer[] = [Buffer.from('PBG1\0'), text(generationId)];
  if (ordered.length > 0) {
    parts.push(u32(ordered.length));
    for (const member of ordered) {
      parts.push(text(member.partitionId));
      parts.push(Buffer.from(member.digest, 'hex'));
    }
  }
  return Buffer.concat(parts);
}

interface QueuedScopeMembership {
  readonly generationId: string;
  readonly scopeKey: string;
  readonly providerId: string;
  readonly previousDigest: string;
  readonly members: ReadonlyArray<{ readonly partitionId: string; readonly digest: string }>;
}

function encodeBuildMembershipTable(scopes: readonly QueuedScopeMembership[]): Buffer {
  const started = performance.now();
  const parts: Buffer[] = [Buffer.from('PBMT\0'), u32(scopes.length)];
  for (const scope of scopes) {
    parts.push(
      text(scope.generationId),
      text(scope.scopeKey),
      text(scope.providerId),
      text(scope.previousDigest),
      text(GENERATION_PROTOCOL)
    );
    const ordered = [...scope.members].sort((left, right) =>
      left.partitionId.localeCompare(right.partitionId)
    );
    parts.push(u32(ordered.length));
    for (const member of ordered) {
      parts.push(text(member.partitionId));
      parts.push(Buffer.from(member.digest, 'hex'));
    }
  }
  const body = Buffer.concat(parts);
  recordMembershipTableEncodeMs(performance.now() - started);
  return body;
}

export const SESSION_BUILD_MEMBERSHIP_OPCODE = BUILD_MEMBERSHIP;

export type BuildMembershipScopeForTest = QueuedScopeMembership;

export function encodeBuildMembershipTableForTest(
  scopes: readonly BuildMembershipScopeForTest[]
): Buffer {
  return encodeBuildMembershipTable(scopes);
}

function decodeBuildMembershipTable(payload: Buffer): QueuedScopeMembership[] {
  if (payload.subarray(0, 5).toString('ascii') !== 'PBMT\0') {
    throw new Error('journal-corrupt');
  }
  let offset = 5;
  if (payload.byteLength < offset + 4) throw new Error('journal-corrupt');
  const scopeCount = payload.readUInt32LE(offset);
  offset += 4;
  const scopes: QueuedScopeMembership[] = [];
  for (let scopeIndex = 0; scopeIndex < scopeCount; scopeIndex += 1) {
    const generationId = readPrefixedStringAt(payload, offset);
    if (!generationId) throw new Error('journal-corrupt');
    const scopeKey = readPrefixedStringAt(payload, generationId.next);
    if (!scopeKey) throw new Error('journal-corrupt');
    const providerId = readPrefixedStringAt(payload, scopeKey.next);
    if (!providerId) throw new Error('journal-corrupt');
    const previousDigest = readPrefixedStringAt(payload, providerId.next);
    if (!previousDigest) throw new Error('journal-corrupt');
    const protocol = readPrefixedStringAt(payload, previousDigest.next);
    if (!protocol || protocol.value !== GENERATION_PROTOCOL) throw new Error('journal-corrupt');
    offset = protocol.next;
    if (payload.byteLength < offset + 4) throw new Error('journal-corrupt');
    const memberCount = payload.readUInt32LE(offset);
    offset += 4;
    const members: Array<{ partitionId: string; digest: string }> = [];
    for (let memberIndex = 0; memberIndex < memberCount; memberIndex += 1) {
      const partitionId = readPrefixedStringAt(payload, offset);
      if (!partitionId) throw new Error('journal-corrupt');
      offset = partitionId.next;
      if (payload.byteLength < offset + 32) throw new Error('journal-corrupt');
      const digest = payload.subarray(offset, offset + 32).toString('hex');
      offset += 32;
      members.push({ partitionId: partitionId.value, digest });
    }
    scopes.push({
      generationId: generationId.value,
      scopeKey: scopeKey.value,
      providerId: providerId.value,
      previousDigest: previousDigest.value,
      members,
    });
  }
  if (offset !== payload.byteLength) throw new Error('journal-corrupt');
  return scopes;
}

export function decodeBuildMembershipTableForTest(payload: Buffer): BuildMembershipScopeForTest[] {
  return decodeBuildMembershipTable(payload);
}

/** Must match Rust `generation_scope_digest` in compose-graph session mode. */
function parseGenerationBeginScope(payload: Buffer): string | undefined {
  if (payload.subarray(0, 5).toString('ascii') !== 'PBG1\0') return undefined;
  const generationId = readPrefixedStringAt(payload, 5);
  if (!generationId) return undefined;
  const scopeKey = readPrefixedStringAt(payload, generationId.next);
  return scopeKey?.value;
}

function decodeGenerationCommitMembers(
  payload: Buffer
): Array<{ readonly partitionId: string; readonly digest: string }> {
  if (payload.subarray(0, 5).toString('ascii') !== 'PBG1\0') throw new Error('journal-corrupt');
  const generationId = readPrefixedStringAt(payload, 5);
  if (!generationId) throw new Error('journal-corrupt');
  if (generationId.next === payload.byteLength) return [];
  if (payload.byteLength < generationId.next + 4) throw new Error('journal-corrupt');
  let offset = generationId.next;
  const count = payload.readUInt32LE(offset);
  offset += 4;
  const members: Array<{ partitionId: string; digest: string }> = [];
  const seen = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const partition = readPrefixedStringAt(payload, offset);
    if (!partition || payload.byteLength < partition.next + 32 || seen.has(partition.value)) {
      throw new Error('journal-corrupt');
    }
    offset = partition.next;
    members.push({
      partitionId: partition.value,
      digest: payload.subarray(offset, offset + 32).toString('hex'),
    });
    seen.add(partition.value);
    offset += 32;
  }
  if (offset !== payload.byteLength) throw new Error('journal-corrupt');
  return members;
}

/**
 * Stable provider source scope for atomic generation replacement.
 * Locator-keyed (not content-digest-keyed): restoring prior file bytes must
 * continue the same scope chain or previousDigest checks reject (code 15).
 */
export function providerGenerationScopeKey(
  source: GraphCompositionRequest['sources'][number]
): string {
  const locators = source.batch.inputs
    .map((input) => input.locator)
    .sort((left, right) => left.localeCompare(right))
    .join('\0');
  return `${source.manifest.id}\0${source.manifest.version}\0${locators}`;
}

export function providerGenerationId(source: GraphCompositionRequest['sources'][number]): string {
  return encodeFactBatchIdentity(source.manifest.id, providerGenerationScopeKey(source));
}

function ackTimeoutMs(): number {
  const configured = Number(process.env.WORKSPAI_GRAPH_ACK_TIMEOUT_MS ?? 60_000);
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
}

function withTimeout<T>(promise: Promise<T>, code: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), ackTimeoutMs());
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function killChildAndWait(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => resolve();
    // Register before kill: very short-lived fault children can emit `close`
    // synchronously enough for a kill-then-once sequence to miss the event.
    child.once('close', done);
    if (!child.kill('SIGKILL') && (child.exitCode !== null || child.signalCode !== null)) {
      child.off('close', done);
      resolve();
    }
  });
}

export function partitionJournalRoot(): string {
  return resolve(
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT ?? join(tmpdir(), 'workspai-graph-journals')
  );
}

export function encodePartitionFacts(
  facts: readonly GraphWorkspaceFact[],
  canonical: (fact: GraphWorkspaceFact) => string,
  maxBytes = Number.POSITIVE_INFINITY
): Buffer {
  return encodePartitionFactsWithCanonicals(
    facts,
    materializePartitionFactCanonicals(facts, canonical, GRAPH_NATIVE_INPUT_DISABLED),
    GRAPH_NATIVE_INPUT_DISABLED,
    maxBytes
  );
}

function materializePartitionFactCanonicals(
  facts: readonly GraphWorkspaceFact[],
  canonical: (fact: GraphWorkspaceFact) => string,
  nativeInput: GraphNativeInputConfiguration,
  diagnostic?: NativeComposeDiagnosticBuild
): readonly string[] {
  if (
    compactProtocolRequested(nativeInput) &&
    facts.length > 0 &&
    facts.every(compactFactSupported)
  ) {
    return facts.map(() => '');
  }
  const run = (): readonly string[] => facts.map((fact) => canonical(fact));
  if (diagnostic) {
    const lines = diagnostic.timeExclusive('admissionMarkGraphFactAdmittedMs', run);
    return lines;
  }
  const started = performance.now();
  const lines = run();
  recordCanonicalizeMs(performance.now() - started);
  return lines;
}

function encodePartitionFactsWithCanonicals(
  facts: readonly GraphWorkspaceFact[],
  factCanonicals: readonly string[],
  nativeInput: GraphNativeInputConfiguration,
  maxBytes = Number.POSITIVE_INFINITY
): Buffer {
  if (factCanonicals.length !== facts.length) throw new Error('partition-canonical');
  if (facts.length > 0 && facts.every(compactFactSupported)) {
    const batch = encodeCompactFactBatch(facts);
    if (batch) {
      const batchBytes = Buffer.from(
        batch.bytes.buffer,
        batch.bytes.byteOffset,
        batch.bytes.byteLength
      );
      const body = Buffer.concat([
        u32(1),
        Buffer.from([2]),
        wireBytes(batchBytes),
        Buffer.from([0]),
      ]);
      if (body.byteLength > maxBytes) throw new Error('partition-limit');
      return body;
    }
    if (compactProtocolRequested(nativeInput)) {
      throw new Error('native-compact-batch-encode');
    }
  }
  const records: Buffer[] = [];
  let bytes = 4;
  for (let index = 0; index < facts.length; index += 1) {
    const fact = facts[index]!;
    const until = fact.freshness.validUntil;
    const untilFlag = Buffer.from([until ? 1 : 0]);
    const untilBody = until ? text(until) : Buffer.alloc(0);
    const encoded = compactFactSupported(fact) ? encodeCompactFactBatch([fact]) : undefined;
    const record = encoded
      ? Buffer.concat([
          Buffer.from([2]),
          text(
            Buffer.from(encoded.bytes.buffer, encoded.bytes.byteOffset, encoded.bytes.byteLength)
          ),
          untilFlag,
          untilBody,
        ])
      : Buffer.concat([Buffer.from([3]), text(factCanonicals[index] ?? ''), untilFlag, untilBody]);
    bytes += record.byteLength;
    if (bytes > maxBytes) throw new Error('partition-limit');
    records.push(record);
  }
  return Buffer.concat([u32(records.length), ...records]);
}

function defaultMetadata(partitionId: string): PartitionUpsertMetadata {
  return {
    providerId: partitionId,
    providerVersion: '0',
    sourceIdentity: partitionId,
    sourceDigest: '',
    unknownZones: [],
    unsupportedZones: [],
    coverage: [],
    staleZones: [],
    batchStatus: 'complete',
    streaming: 'legacy-array',
  };
}

function encodeUpsertWithFactCanonicals(
  partitionId: string,
  facts: readonly GraphWorkspaceFact[],
  factCanonicals: readonly string[],
  metadata: PartitionUpsertMetadata,
  nativeInput: GraphNativeInputConfiguration,
  compactEncoded?: NativeCompactPartitionBody
): Buffer {
  const started = performance.now();
  const metadataBody = compactProtocolRequested(nativeInput)
    ? JSON.stringify({
        providerId: metadata.providerId,
        providerVersion: metadata.providerVersion,
        sourceIdentity: metadata.sourceIdentity,
        sourceDigest: metadata.sourceDigest,
        batchStatus: metadata.batchStatus,
        streaming: metadata.streaming,
        // Claim surfaces required for native quality; omit only bulky fact bodies.
        coverage: metadata.coverage,
        unknownZones: metadata.unknownZones,
        unsupportedZones: metadata.unsupportedZones,
        staleZones: metadata.staleZones,
      })
    : JSON.stringify(metadata);
  if (
    compactProtocolRequested(nativeInput) &&
    ((compactEncoded !== undefined && compactEncoded.factCount > 0) ||
      (facts.length > 0 && facts.every(compactFactSupported)))
  ) {
    const wire = compactEncoded
      ? encodeNativeCompactPartitionUpsertFromBatch(
          partitionId,
          compactEncoded,
          metadataBody,
          metadata.providerId,
          metadata.sourceIdentity,
          metadata.sourceDigest
        )
      : encodeNativeCompactPartitionUpsert(
          partitionId,
          facts,
          metadataBody,
          metadata.providerId,
          metadata.sourceIdentity,
          metadata.sourceDigest
        );
    if (wire.wire.byteLength > MAX_PARTITION_BYTES) throw new Error('partition-limit');
    recordPartitionEncodeMs(performance.now() - started);
    return wire.wire;
  }
  const prefix = Buffer.concat([
    Buffer.from('PM2\0'),
    text(partitionId),
    text(metadata.providerId),
    text(metadata.sourceIdentity),
    text(metadata.sourceDigest),
    text(metadataBody),
  ]);
  if (prefix.byteLength > MAX_PARTITION_BYTES) throw new Error('partition-limit');
  const body = Buffer.concat([
    prefix,
    encodePartitionFactsWithCanonicals(
      facts,
      factCanonicals,
      nativeInput,
      MAX_PARTITION_BYTES - prefix.byteLength
    ),
  ]);
  recordPartitionEncodeMs(performance.now() - started);
  return body;
}

function processStartTicks(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    if (end < 0) return undefined;
    return stat.slice(end + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

function ownerAlive(manifest: SessionManifest): boolean {
  if (!Number.isInteger(manifest.pid) || manifest.pid <= 0) return false;
  const observed = processStartTicks(manifest.pid);
  if (manifest.startTicks && observed && manifest.startTicks !== observed) return false;
  try {
    process.kill(manifest.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readManifest(directory: string): SessionManifest {
  const manifest = JSON.parse(
    readFileSync(join(directory, 'session.json'), 'utf8')
  ) as SessionManifest;
  if (manifest.schema !== SESSION_SCHEMA) throw new Error('session-manifest');
  validateSessionManifestCodec(manifest);
  return manifest;
}

function writeManifest(directory: string, manifest: SessionManifest): void {
  const path = join(directory, 'session.json');
  const fd = openSync(path, 'w', 0o600);
  try {
    const body = Buffer.from(`${JSON.stringify(manifest)}\n`);
    let offset = 0;
    while (offset < body.byteLength) {
      const wrote = writeSync(fd, body, offset, body.byteLength - offset);
      if (wrote <= 0) throw new Error('session-manifest-write');
      offset += wrote;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function eachSessionDirectory(root: string, visit: (directory: string) => void): void {
  if (!existsSync(root)) return;
  for (const name of readdirSync(root)) {
    const directory = join(root, name);
    if (name === 'live') {
      for (const child of readdirSync(directory)) visit(join(directory, child));
      continue;
    }
    visit(directory);
  }
}

export function listRecoverableSessions(root = partitionJournalRoot()): readonly string[] {
  const found: string[] = [];
  eachSessionDirectory(root, (directory) => {
    try {
      if (!ownerAlive(readManifest(directory))) found.push(directory);
    } catch {
      return;
    }
  });
  return found;
}

/**
 * Deletes the oldest journals whose owner is gone once more than the retention
 * cap remain. A live owner and any directory in `protect` stay on disk.
 */
export function reapAbandonedJournals(
  root = partitionJournalRoot(),
  protect: ReadonlySet<string> = new Set()
): number {
  const dead: { directory: string; startedAt: number }[] = [];
  eachSessionDirectory(root, (directory) => {
    if (protect.has(directory)) return;
    try {
      const manifest = readManifest(directory);
      if (ownerAlive(manifest)) return;
      dead.push({ directory, startedAt: manifest.startedAt });
    } catch {
      return;
    }
  });
  dead.sort((left, right) => left.startedAt - right.startedAt);
  const excess = Math.max(0, dead.length - MAX_RETAINED_DEAD_SESSIONS);
  for (const item of dead.slice(0, excess)) {
    rmSync(item.directory, { recursive: true, force: true });
  }
  return excess;
}

export function sessionIdFromDirectory(directory: string): string {
  const name = directory.split(/[\\/]/u).at(-1) ?? '';
  const id = name.slice(0, 32);
  if (!/^[a-f0-9]{32}$/u.test(id)) throw new Error('session-manifest');
  return id;
}

function writeManifestExclusive(directory: string, manifest: SessionManifest): boolean {
  const path = join(directory, 'session.json');
  const body = Buffer.from(`${JSON.stringify(manifest)}\n`);
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    let offset = 0;
    while (offset < body.byteLength) {
      const wrote = writeSync(fd, body, offset, body.byteLength - offset);
      if (wrote <= 0) throw new Error('session-manifest-write');
      offset += wrote;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

function recoverInterruptedClaim(directory: string): void {
  const path = join(directory, 'session.json');
  if (existsSync(path)) return;
  const names = readdirSync(directory);
  const retired = names.find(
    (name) => name.startsWith('session.json.') && name.endsWith('.retired')
  );
  const next = names.find((name) => name.startsWith('session.json.') && name.endsWith('.next'));
  if (!retired) return;
  renameSync(join(directory, retired), path);
  if (next) rmSync(join(directory, next), { force: true });
  fsyncDirectory(directory);
}

/**
 * One resumer wins. The next manifest is fsynced before it replaces the
 * current file. A crash before that rename restores the previous manifest.
 */
function claimManifest(directory: string): { manifest: SessionManifest; previous: string } {
  recoverInterruptedClaim(directory);
  const path = join(directory, 'session.json');
  const observed = readFileSync(path, 'utf8');
  const current = JSON.parse(observed) as SessionManifest;
  if (current.schema !== SESSION_SCHEMA) throw new Error('session-manifest');
  if (ownerAlive(current)) throw new Error('session-live');
  validateSessionManifestCodec(current);
  const next: SessionManifest = {
    schema: SESSION_SCHEMA,
    sessionId: current.sessionId,
    pid: process.pid,
    startedAt: Date.now(),
    startTicks: processStartTicks(process.pid) ?? '',
    nonce: randomBytes(16).toString('hex'),
    status: 'open',
    portableIdentifierCodec: sessionPortableIdentifierCodec(),
  };
  const nextPath = `${path}.${next.nonce}.next`;
  const retired = `${path}.${next.nonce}.retired`;
  writeManifestFile(nextPath, next);
  fsyncDirectory(directory);
  try {
    renameSync(path, retired);
  } catch (error) {
    rmSync(nextPath, { force: true });
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('session-live');
    throw error;
  }
  const moved = readFileSync(retired, 'utf8');
  if (moved !== observed || ownerAlive(JSON.parse(moved) as SessionManifest)) {
    if (!existsSync(path)) renameSync(retired, path);
    else rmSync(retired, { force: true });
    rmSync(nextPath, { force: true });
    fsyncDirectory(directory);
    throw new Error('session-live');
  }
  renameSync(nextPath, path);
  fsyncDirectory(directory);
  rmSync(retired, { force: true });
  const claimed = readManifest(directory);
  if (claimed.nonce !== next.nonce || claimed.pid !== process.pid) {
    throw new Error('session-live');
  }
  return { manifest: claimed, previous: observed };
}

function restoreManifestText(path: string, body: string): void {
  const fd = openSync(path, 'w', 0o600);
  try {
    const bytes = Buffer.from(body);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const wrote = writeSync(fd, bytes, offset, bytes.byteLength - offset);
      if (wrote <= 0) throw new Error('session-manifest-write');
      offset += wrote;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeManifestFile(path: string, manifest: SessionManifest): void {
  const fd = openSync(path, 'w', 0o600);
  try {
    const body = Buffer.from(`${JSON.stringify(manifest)}\n`);
    let offset = 0;
    while (offset < body.byteLength) {
      const wrote = writeSync(fd, body, offset, body.byteLength - offset);
      if (wrote <= 0) throw new Error('session-manifest-write');
      offset += wrote;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function isPartitionUpsertMagic(payload: Buffer): boolean {
  if (payload.byteLength < 4) return false;
  const magic = payload.subarray(0, 4).toString('ascii');
  return magic === 'PM2\0' || magic === 'PM4\0';
}

function semanticDigestFromUpsert(
  payload: Buffer
): { readonly id: string; readonly digest: string } | undefined {
  if (!isPartitionUpsertMagic(payload)) return undefined;
  const id = readPrefixedStringAt(payload, 4);
  if (!id) return undefined;
  let offset = id.next;
  for (let field = 0; field < 3; field += 1) {
    const next = readPrefixedStringAt(payload, offset);
    if (!next) return undefined;
    offset = next.next;
  }
  const metadata = readPrefixedStringAt(payload, offset);
  if (!metadata) return undefined;
  const parsed = JSON.parse(metadata.value) as { readonly semanticDigest?: unknown };
  return typeof parsed.semanticDigest === 'string'
    ? { id: id.value, digest: parsed.semanticDigest }
    : undefined;
}

function readPrefixedString(buffer: Buffer): string | undefined {
  return readPrefixedStringAt(buffer, 0)?.value;
}

function readPrefixedStringAt(
  buffer: Buffer,
  offset: number
): { readonly value: string; readonly next: number } | undefined {
  if (buffer.byteLength < offset + 4) return undefined;
  const length = buffer.readUInt32LE(offset);
  const start = offset + 4;
  if (buffer.byteLength < start + length) return undefined;
  return { value: buffer.subarray(start, start + length).toString('utf8'), next: start + length };
}

const OBSERVATION_ORIGINS = new Set(['source', 'provider', 'build-clock', 'unset']);
const DECLARED_OBSERVATION_ORIGINS = new Set(['source', 'provider', 'build-clock']);
const BUILD_IDENTITY_SCHEMA = 'workspai.graph.compose-build.v1';
const BUILD_IDENTITY_END = '\nworkspai.graph.compose-build.end.v1';
const embeddedIdentityByDigest = new Map<string, string>();

export function nativeExecutionIdentity(): string {
  const binary = resolveVerifiedComposeBinary();
  if (!binary) return 'binary-missing';
  if ('problem' in binary) {
    const candidate = resolveComposeBinary();
    if (!candidate) return binary.problem;
    try {
      const digest = createHash('sha256').update(readFileSync(candidate.path)).digest('hex');
      return `${binary.problem}\nbinary:${digest}\npackaging:${candidate.packaging}`;
    } catch {
      return `${binary.problem}\npath:${candidate.path}\npackaging:${candidate.packaging}`;
    }
  }
  // Hash the bytes every time identity is requested. Path, size, and mtime are
  // not content identity and can be preserved while a file is replaced.
  const binaryBytes = readFileSync(binary.path);
  const binaryDigest = createHash('sha256').update(binaryBytes).digest('hex');
  let embedded = embeddedIdentityByDigest.get(binaryDigest);
  if (!embedded) {
    embedded = 'embedded-identity-missing';
    const start = binaryBytes.indexOf(`${BUILD_IDENTITY_SCHEMA}\t`);
    const end = start < 0 ? -1 : binaryBytes.indexOf(BUILD_IDENTITY_END, start);
    if (start >= 0 && end > start) {
      const fields = binaryBytes.subarray(start, end).toString('utf8').split('\t');
      if (
        (fields.length === 6 || fields.length === 7) &&
        fields[0] === BUILD_IDENTITY_SCHEMA &&
        fields.every((field) => field.length > 0 && !field.includes('\0'))
      ) {
        embedded = fields.join('\n');
      }
    }
    if (embedded !== 'embedded-identity-missing') {
      embeddedIdentityByDigest.set(binaryDigest, embedded);
    }
  }
  const value = [`binary:${binaryDigest}`, `packaging:${binary.packaging}`, embedded].join('\n');
  return value;
}

export function residentSessionKey(request: GraphCompositionRequest): string {
  const hash = createHash('sha256');
  hash.update(request.policy.id);
  hash.update('\0');
  hash.update(request.policy.version);
  hash.update('\0');
  hash.update(request.ontology.id);
  hash.update('\0');
  hash.update(request.ontology.version);
  hash.update('\0');
  hash.update(request.policy.architectureEpoch);
  hash.update('\0');
  hash.update(String(request.policy.minimumConfidence));
  hash.update('\0');
  hash.update(request.policy.inferredClaims);
  hash.update('\0');
  hash.update(request.policy.unknownFreshness);
  hash.update('\0');
  hash.update(String(request.policy.maxFacts));
  hash.update('\0');
  hash.update(String(request.policy.maxEdges));
  hash.update('\0');
  hash.update(request.policy.functionalRelations.join('\0'));
  hash.update('\0');
  hash.update(request.repositoryIdentity ?? '');
  hash.update('\0');
  hash.update(partitionJournalRoot());
  hash.update('\0');
  hash.update(nativeSnapshotRoot());
  hash.update('\0');
  hash.update(nativeExecutionIdentity());
  hash.update('\0');
  hash.update(portableIdentifierCodecBinding().id);
  hash.update('\0');
  hash.update(portableIdentifierCodecBinding().version);
  hash.update('\0');
  for (const entity of request.ontology.entities) {
    hash.update(entity.kind);
    hash.update('\0');
    hash.update(entity.family);
    hash.update('\0');
    hash.update(entity.extensionNamespace ?? '');
    hash.update('\0');
  }
  for (const relation of request.ontology.relations) {
    hash.update(relation.kind);
    hash.update('\0');
    hash.update(relation.semantics);
    hash.update('\0');
    hash.update(relation.subjectFamilies.join('\0'));
    hash.update('\0');
    hash.update(relation.objectFamilies.join('\0'));
    hash.update('\0');
    hash.update(relation.allowedAuthorities.join('\0'));
    hash.update('\0');
    hash.update(relation.inverse ?? '');
    hash.update('\0');
    hash.update(relation.symmetric ? '1' : '0');
    hash.update('\0');
    hash.update(relation.transitive ? '1' : '0');
    hash.update('\0');
    hash.update(relation.extensionNamespace ?? '');
    hash.update('\0');
    hash.update(relation.proofPolicy.id);
    hash.update('\0');
    hash.update(relation.proofPolicy.version);
    hash.update('\0');
  }
  const providers = request.sources
    .map(
      (source) =>
        `${source.manifest.id}@${source.manifest.version}:${source.manifest.capabilities.relationKinds.join(',')}`
    )
    .sort();
  hash.update(providers.join('\0'));
  hash.update('\0');
  const scopes = request.sources.map((source) => JSON.stringify(source.batch.scope ?? null)).sort();
  hash.update(scopes.join('\0'));
  hash.update('\0');
  hash.update(
    nativeSessionIsolationDigest(residentSessionNativeInputConfiguration(request.nativeInput))
  );
  return hash.digest('hex');
}

export function sourceInputDigest(
  inputs: readonly { readonly locator: string; readonly digest: { readonly value: string } }[]
): string {
  return aggregateInputDigest(inputs);
}

export function aggregateInputDigest(
  inputs: readonly { readonly locator: string; readonly digest: { readonly value: string } }[]
): string {
  const hash = createHash('sha256');
  const ordered = [...inputs].sort(
    (left, right) =>
      left.locator.localeCompare(right.locator) ||
      left.digest.value.localeCompare(right.digest.value)
  );
  for (const input of ordered) {
    hash.update(input.locator);
    hash.update('\0');
    hash.update(input.digest.value);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function canonicalRepositoryIdentity(scope: unknown, root: string): string {
  let path = root;
  try {
    path = realpathSync(root);
  } catch {
    path = root;
  }
  return `${JSON.stringify(scope)}\0${path}`;
}

function partitionFingerprintWithFactCanonicals(
  source: GraphCompositionRequest['sources'][number],
  factCanonicals: readonly string[]
): string {
  if (factCanonicals.length !== source.batch.facts.length) throw new Error('partition-canonical');
  const started = performance.now();
  const hash = createHash('sha256');
  hash.update('workspai.graph.partition-fingerprint.v2');
  hash.update('\0');
  hash.update(source.manifest.id);
  hash.update('\0');
  hash.update(source.manifest.version);
  hash.update('\0');
  hash.update(source.manifest.capabilities.relationKinds.join('\0'));
  hash.update('\0');
  hash.update(aggregateInputDigest(source.batch.inputs));
  hash.update('\0');
  const orderedProcessing = [...source.batch.processing].sort((left, right) =>
    left.input.locator.localeCompare(right.input.locator)
  );
  for (const record of orderedProcessing) {
    hash.update(record.stage.id);
    hash.update('\0');
    hash.update(record.stage.version);
    hash.update('\0');
    hash.update(record.provider.id);
    hash.update('\0');
    hash.update(record.provider.version);
    hash.update('\0');
    hash.update(record.outcome);
    hash.update('\0');
    hash.update(record.priorDigest?.value ?? '');
    hash.update('\0');
    hash.update(record.outputDigest?.value ?? '');
    hash.update('\0');
    hash.update(JSON.stringify(record.diagnostics));
    hash.update('\0');
  }
  hash.update(source.batch.status);
  hash.update('\0');
  hash.update(stableCoverageJson(source.batch.coverage));
  hash.update('\0');
  hash.update(JSON.stringify(source.batch.unknownZones));
  hash.update('\0');
  hash.update(JSON.stringify(source.batch.unsupportedZones));
  hash.update('\0');
  hash.update(JSON.stringify(source.batch.redaction));
  hash.update('\0');
  hash.update(JSON.stringify(source.partitionOwnership ?? []));
  hash.update('\0');
  for (let index = 0; index < source.batch.facts.length; index += 1) {
    const fact = source.batch.facts[index]!;
    hash.update(factCanonicals[index] ?? '');
    hash.update('\0');
    hash.update(fact.observedAt);
    hash.update('\0');
    hash.update(fact.freshness.validUntil ?? '');
    hash.update('\0');
  }
  recordPartitionFingerprintMs(performance.now() - started);
  return hash.digest('hex');
}

function partitionStabilityFingerprintWithFactCanonicals(
  source: GraphCompositionRequest['sources'][number],
  factCanonicals: readonly string[]
): string {
  if (factCanonicals.length !== source.batch.facts.length) throw new Error('partition-canonical');
  const hash = createHash('sha256');
  hash.update('workspai.graph.partition-stability.v1');
  hash.update('\0');
  hash.update(source.manifest.id);
  hash.update('\0');
  hash.update(source.manifest.version);
  hash.update('\0');
  hash.update(source.manifest.capabilities.relationKinds.join('\0'));
  hash.update('\0');
  hash.update(aggregateInputDigest(source.batch.inputs));
  hash.update('\0');
  hash.update(stableProcessingStabilityRecords(source.batch.processing));
  hash.update('\0');
  hash.update(source.batch.status);
  hash.update('\0');
  hash.update(stableCoverageJson(source.batch.coverage));
  hash.update('\0');
  hash.update(
    JSON.stringify([...source.batch.unknownZones].map((zone) => JSON.stringify(zone)).sort())
  );
  hash.update('\0');
  hash.update(
    JSON.stringify([...source.batch.unsupportedZones].map((zone) => JSON.stringify(zone)).sort())
  );
  hash.update('\0');
  hash.update(JSON.stringify(source.batch.redaction));
  hash.update('\0');
  hash.update(JSON.stringify(source.partitionOwnership ?? []));
  hash.update('\0');
  for (let index = 0; index < source.batch.facts.length; index += 1) {
    hash.update(factCanonicals[index] ?? '');
    hash.update('\0');
  }
  return hash.digest('hex');
}

function stableCoverageJson(
  coverage: GraphCompositionRequest['sources'][number]['batch']['coverage']
): string {
  return JSON.stringify(
    [...coverage].sort((left, right) => left.dimension.localeCompare(right.dimension))
  );
}

function stableProcessingStabilityRecords(
  processing: GraphCompositionRequest['sources'][number]['batch']['processing']
): string {
  return JSON.stringify(
    [...processing]
      .sort((left, right) => left.input.locator.localeCompare(right.input.locator))
      .map((record) => ({
        locator: record.input.locator,
        stage: record.stage.id,
        stageVersion: record.stage.version,
        provider: record.provider.id,
        providerVersion: record.provider.version,
        outcome: record.outcome,
        priorDigest: record.priorDigest?.value ?? '',
        outputDigest: record.outputDigest?.value ?? '',
      }))
  );
}

/** Digest of extraction semantics used to gate build-clock observation reuse. */
export function observationStabilityDigest(
  source: GraphCompositionRequest['sources'][number],
  canonical: (fact: GraphWorkspaceFact) => string,
  nativeInput: GraphNativeInputConfiguration = GRAPH_NATIVE_INPUT_DISABLED
): string {
  if (
    compactProtocolRequested(nativeInput) &&
    source.batch.facts.length > 0 &&
    source.batch.facts.every(compactFactSupported)
  ) {
    const normalized = source.batch.facts.map((fact) => ({ ...fact, observedAt: '' }));
    const batch = encodeCompactFactBatch(normalized);
    if (!batch) throw new Error('native-compact-stability');
    return partitionStabilityFingerprintCompactBatch(source, batch.bytes);
  }
  const normalizedFacts = source.batch.facts.map((fact) => ({ ...fact, observedAt: '' }));
  const factCanonicals = materializePartitionFactCanonicals(
    normalizedFacts,
    canonical,
    nativeInput
  );
  return partitionStabilityFingerprintWithFactCanonicals(
    { ...source, batch: { ...source.batch, facts: normalizedFacts } },
    factCanonicals
  );
}

function partitionStabilityFingerprintCompactBatch(
  source: GraphCompositionRequest['sources'][number],
  compactBatch: Uint8Array
): string {
  const hash = createHash('sha256');
  hash.update('workspai.graph.partition-stability.v1');
  hash.update('\0');
  hash.update(source.manifest.id);
  hash.update('\0');
  hash.update(source.manifest.version);
  hash.update('\0');
  hash.update(source.manifest.capabilities.relationKinds.join('\0'));
  hash.update('\0');
  hash.update(aggregateInputDigest(source.batch.inputs));
  hash.update('\0');
  hash.update(stableProcessingStabilityRecords(source.batch.processing));
  hash.update('\0');
  hash.update(source.batch.status);
  hash.update('\0');
  hash.update(stableCoverageJson(source.batch.coverage));
  hash.update('\0');
  hash.update(
    JSON.stringify([...source.batch.unknownZones].map((zone) => JSON.stringify(zone)).sort())
  );
  hash.update('\0');
  hash.update(
    JSON.stringify([...source.batch.unsupportedZones].map((zone) => JSON.stringify(zone)).sort())
  );
  hash.update('\0');
  hash.update(JSON.stringify(source.batch.redaction));
  hash.update('\0');
  hash.update(JSON.stringify(source.partitionOwnership ?? []));
  hash.update('\0');
  hash.update(Buffer.from(compactBatch.buffer, compactBatch.byteOffset, compactBatch.byteLength));
  hash.update('\0');
  return hash.digest('hex');
}

function observationOriginsForSource(
  source: GraphCompositionRequest['sources'][number]
): ReadonlyMap<string, string> {
  return new Map(
    (source.partitionOwnership ?? []).flatMap((partition) =>
      partition.facts.map((fact) => [fact.factId, fact.observationOrigin] as const)
    )
  );
}

function residentPartitionId(source: GraphCompositionRequest['sources'][number]): string {
  return encodeGraphPartitionIdentity(
    source.manifest.id,
    source.manifest.version,
    source.batch.inputs.map((input) => input.locator),
    source.semanticSubpartition ?? source.batch.semanticSubpartition ?? 0
  );
}

function assertPartitionBinding(
  sources: GraphCompositionRequest['sources'],
  partitions: PartitionCommitStats['partitions']
): void {
  if (partitions.length !== sources.length) throw new Error('session-meta');
  const byId = new Map(partitions.map((partition) => [partition.partitionId, partition]));
  if (byId.size !== partitions.length) throw new Error('session-meta');
  for (const source of sources) {
    const partitionId = residentPartitionId(source);
    const record = byId.get(partitionId);
    if (
      !record ||
      record.providerId !== source.manifest.id ||
      record.sourceIdentity !== partitionId ||
      record.sourceDigest !== aggregateInputDigest(source.batch.inputs)
    ) {
      throw new Error('session-meta');
    }
  }
}

interface ResidentHandle {
  readonly session: NativePartitionSession;
  usedAt: number;
}

const residentSessions = new Map<string, ResidentHandle>();
const residentLanes = new Map<string, Promise<void>>();
/** In-flight compose leases per pool key. Busy sessions are never evicted. */
const residentLeases = new Map<string, number>();
/**
 * Keys that have reserved a pool slot while open/resume is still in flight.
 * Prevents concurrent cold starts from all observing free capacity.
 */
const pendingResidentReservations = new Set<string>();
const capacityWaiters: Array<() => void> = [];

function notifyResidentCapacity(): void {
  const waiters = capacityWaiters.splice(0, capacityWaiters.length);
  for (const wake of waiters) wake();
}

function residentOccupancy(): number {
  const keys = new Set<string>(residentSessions.keys());
  for (const key of pendingResidentReservations) keys.add(key);
  return keys.size;
}

function releaseResidentReservation(key: string): void {
  if (pendingResidentReservations.delete(key)) notifyResidentCapacity();
}

function acquireResidentLease(key: string): void {
  residentLeases.set(key, (residentLeases.get(key) ?? 0) + 1);
}

function releaseResidentLease(key: string): void {
  const current = residentLeases.get(key) ?? 0;
  if (current <= 1) residentLeases.delete(key);
  else residentLeases.set(key, current - 1);
  notifyResidentCapacity();
}

function residentLeaseCount(key: string): number {
  return residentLeases.get(key) ?? 0;
}

function enqueueResident<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = residentLanes.get(key) ?? Promise.resolve();
  const run = previous.then(work, work);
  residentLanes.set(
    key,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

async function waitForResidentCapacity(
  keep: string,
  signal: AbortSignal | undefined
): Promise<'existing' | 'reserved'> {
  for (;;) {
    if (signal?.aborted) throw new Error('cancelled');
    await evictResidentSessions(keep);
    // Synchronous reserve after eviction so concurrent waiters cannot oversubscribe.
    if (residentSessions.has(keep)) {
      releaseResidentReservation(keep);
      return 'existing';
    }
    if (pendingResidentReservations.has(keep)) return 'reserved';
    if (residentOccupancy() < MAX_RESIDENT_SESSIONS) {
      pendingResidentReservations.add(keep);
      return 'reserved';
    }
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error('cancelled'));
      };
      const cleanup = (): void => {
        const index = capacityWaiters.indexOf(wake);
        if (index >= 0) capacityWaiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
      };
      capacityWaiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export interface ResidentBuildObservation {
  readonly recomputed: boolean;
  readonly boundaryBytes: number;
  readonly encodedPartitions: number;
  readonly encodedPartitionIds: readonly string[];
  readonly packedMtimeMs: number;
  readonly packedIno: number;
  readonly snapshotMtimeMs: number;
  readonly snapshotIno: number;
  readonly affectedFacts: number;
  readonly parsedFacts: number;
}

function residentPoolKey(request: GraphCompositionRequest): string {
  return `${partitionJournalRoot()}\0${residentSessionKey(request)}`;
}

function journalBuildNeedsAbortAfterReplay(directory: string, sessionId: string): boolean {
  const journalPath = join(directory, 'journal.rjnl');
  if (!existsSync(journalPath)) return false;
  const records = readReplayJournal(readFileSync(journalPath), sessionId, {
    requireFinish: false,
  });
  let state: 'idle' | 'building' | 'prepared' = 'idle';
  for (const record of records) {
    if (record.kind === 255) break;
    if (record.kind === BUILD_BEGIN) state = 'building';
    else if (record.kind === COMMIT) state = 'idle';
    else if (record.kind === BUILD_PREPARE) state = 'prepared';
    else if (record.kind === BUILD_FINALIZE || record.kind === BUILD_ABORT) state = 'idle';
  }
  return state !== 'idle';
}

function replayableSessionWireKind(kind: number): boolean {
  return (
    kind === BEGIN ||
    kind === UPSERT ||
    kind === REMOVE ||
    kind === COMMIT ||
    kind === GEN_BEGIN ||
    kind === GEN_UPSERT ||
    kind === GEN_REMOVE ||
    kind === GEN_COMMIT ||
    kind === GEN_ABORT ||
    kind === BUILD_BEGIN ||
    kind === BUILD_ABORT ||
    kind === BUILD_PREPARE ||
    kind === BUILD_FINALIZE ||
    kind === TRANSPORT_FLUSH ||
    kind === BUILD_MEMBERSHIP
  );
}

export function residentSessionIsOpen(request: GraphCompositionRequest): boolean {
  const handle = residentSessions.get(residentPoolKey(request));
  return handle !== undefined && !handle.session.isClosed();
}

/** Test-only: sessions + pending open reservations currently occupying pool slots. */
export function residentPoolOccupancyForTest(): number {
  return residentOccupancy();
}

/** Test-only: pending open reservations that have not yet entered residentSessions. */
export function residentPendingReservationCountForTest(): number {
  return pendingResidentReservations.size;
}

/** Test-only: reserve a pool slot the same way cold opens do. */
export function reserveResidentCapacityForTest(
  key: string,
  signal?: AbortSignal
): Promise<'existing' | 'reserved'> {
  return waitForResidentCapacity(key, signal);
}

/** Test-only: release a reservation created by reserveResidentCapacityForTest. */
export function releaseResidentReservationForTest(key: string): void {
  releaseResidentReservation(key);
}

export function residentSessionObservation(
  request: GraphCompositionRequest
): ResidentBuildObservation | undefined {
  return residentSessions.get(residentPoolKey(request))?.session.latestBuild();
}

export function residentBuildObservations(): readonly ResidentBuildObservation[] {
  return [...residentSessions.values()].flatMap((handle) => {
    const latest = handle.session.latestBuild();
    return latest ? [latest] : [];
  });
}

export async function disposeResidentSessions(): Promise<void> {
  const handles = [...residentSessions.values()];
  residentSessions.clear();
  process.off('exit', killResidentSessions);
  residentLanes.clear();
  residentLeases.clear();
  pendingResidentReservations.clear();
  notifyResidentCapacity();
  for (const handle of handles) await handle.session.shutdown();
}

/** Restart the sole pooled resident session from its durable journal (OpenBot/product builds). */
export async function restartPooledResidentSession(): Promise<void> {
  const handles = [...residentSessions.values()].filter((handle) => !handle.session.isClosed());
  if (handles.length !== 1) throw new Error('resident-ambiguous');
  await handles[0]!.session.restartFromDurableJournal();
}

/** Compact the pooled session journal to the last complete build, then replay into the child. */
export async function compactPooledResidentJournal(): Promise<void> {
  const handles = [...residentSessions.values()].filter((handle) => !handle.session.isClosed());
  if (handles.length !== 1) throw new Error('resident-ambiguous');
  await handles[0]!.session.compactDurableJournal();
}

function killResidentSessions(): void {
  for (const handle of residentSessions.values()) handle.session.killNow();
}

function forgetResidentSession(key: string): void {
  residentSessions.delete(key);
  if (residentSessions.size === 0) process.off('exit', killResidentSessions);
}

async function evictResidentSessions(keep: string): Promise<void> {
  const now = Date.now();
  for (const [key, handle] of [...residentSessions]) {
    if (key === keep) continue;
    if (residentLeaseCount(key) > 0) continue;
    if (handle.session.isClosed() || now - handle.usedAt > RESIDENT_TTL_MS) {
      forgetResidentSession(key);
      residentLanes.delete(key);
      await handle.session.shutdown();
    }
  }
  while (residentOccupancy() >= MAX_RESIDENT_SESSIONS && !residentSessions.has(keep)) {
    const oldest = [...residentSessions.entries()]
      .filter(([key]) => key !== keep && residentLeaseCount(key) === 0)
      .sort((left, right) => left[1].usedAt - right[1].usedAt)[0];
    if (!oldest) {
      // Every resident slot is busy or reserved; caller must backpressure.
      return;
    }
    forgetResidentSession(oldest[0]);
    residentLanes.delete(oldest[0]);
    await oldest[1].session.shutdown();
  }
  notifyResidentCapacity();
}

/**
 * Resident partition session.
 *
 * Unchanged partitions are not sent again. A changed partition reparses only
 * its own facts and recomputes the affected closure. Payloads are not
 * kept by the journal object; restart reads one journal record at a time.
 * Same-process restart covers a dead Rust child. A new process resumes only
 * after it atomically claims the manifest. The product pool keeps one session
 * for a workspace key across builds; close still deletes a session that the
 * caller owns directly.
 */
export class NativePartitionSession {
  private seq = 0;
  private childExit: Promise<NativeChildExitStatus>;
  private readonly residentDigests = new Map<string, string>();
  private readonly residentFingerprints = new Map<string, string>();
  /** Committed warm keys only; promoted on generation/build commit. */
  private readonly residentCompactWarmKeys = new Map<string, string>();
  /** Staging-only warm keys for the open provider generation. */
  private readonly pendingCompactWarmKeys = new Map<string, string>();
  private buildCommittedWarmKeys: Map<string, string> | undefined;
  private readonly observations = new Map<
    string,
    {
      readonly inputDigest: string;
      readonly stabilityDigest: string;
      readonly times: ReadonlyMap<string, { readonly time: string; readonly origin: string }>;
    }
  >();
  private encodedPartitions = 0;
  private encodedIds: string[] = [];
  private contentEvaluatedAt = '';
  private readonly transportInflight: {
    digest: string;
    bytes: number;
    sentAt: number;
    replay?: { kind: number; payload: Buffer; payloadDigest: string };
    /** Confirmed source.file native ingest count, applied only on ACK. */
    nativeIngestConsumers?: number;
    nativeProviderId?: string;
  }[] = [];
  private transportInflightBytes = 0;
  private transportBlockedMs = 0;
  private transportScopeDrainMs = 0;
  private transportPrepareDrainMs = 0;
  private transportAckLatencyMs = 0;
  private transportAckCount = 0;
  private transportPeakBytes = 0;
  private transportSentBytes = 0;
  private transportStartedAt = 0;
  private buildTransportBlockedMs = 0;
  private buildTransportScopeDrainMs = 0;
  private buildTransportPrepareDrainMs = 0;
  private buildTransportAckLatencyMs = 0;
  private buildTransportAckCount = 0;
  private buildAckWireFrameCount = 0;
  private buildTransportFlushFrameCount = 0;
  private buildTransportPeakBytes = 0;
  private buildTransportSentBytes = 0;
  private buildTransportStartedAt = 0;
  private buildGenerationCount = 0;
  private buildControlFrameCount = 0;
  private buildDataFrameCount = 0;
  private buildPayloadBytes = 0;
  private buildFramedBytes = 0;
  private wireCompactPartitions = 0;
  private wireLegacyPartitions = 0;
  private wireCompactFacts = 0;
  private wireLegacyFacts = 0;
  private wireSkippedUnchangedPartitions = 0;
  private wireCompactPayloadBytes = 0;
  private wireLegacyPayloadBytes = 0;
  private readonly buildAckLatenciesMs: number[] = [];
  private activeGenerationId: string | undefined;
  private activeGenerationScope: string | undefined;
  private readonly scopeGenerationDigests = new Map<string, string>();
  private readonly scopeMembers = new Map<string, Set<string>>();
  private readonly pendingGenerationMembers = new Map<
    string,
    {
      readonly digest: string;
      readonly source: GraphCompositionRequest['sources'][number];
      readonly fingerprint: string;
      readonly stabilityDigest: string;
      readonly partitionId: string;
      readonly unchanged: boolean;
      /** Preencoded source.file facts to promote after generation commit. */
      readonly nativeCommitConsumers?: number;
    }
  >();
  private buildMembershipBatch = false;
  private activeGenerationProviderId = '';
  private activeScopePreviousDigest = '';
  /** source.file facts staged for commit evidence; promoted only after ACK. */
  private pendingNativeCommitEvidence = 0;
  private readonly pendingNativeProviderCommitEvidence = new Map<string, number>();
  private readonly queuedScopeMemberships: QueuedScopeMembership[] = [];
  private latest: ResidentBuildObservation | undefined;
  private replayTransaction: ReplayTransactionController | undefined;
  private journalReplayUsable = true;
  /** Soft maintenance failed; do not keep retrying every commit in a tight loop. */
  private journalMaintenanceFailed = false;
  /**
   * Journal descriptor may be closed after a failed compact reopen. Must reopen
   * (or fail closed) before the next append.
   */
  private journalHandleNeedsRecovery = false;
  private journalMaintenanceFailureReason = '';
  private nativeInput: GraphNativeInputConfiguration;
  /** Committed Node maps snapshotted at BUILD_BEGIN; restored on abortBuild. */
  private buildCommittedBackup: ReturnType<typeof snapshotReplayStateMaps> | undefined;
  private buildTransportUncertain = false;
  private readonly composeDiagnosticEnabled: boolean;
  private composeDiagnosticBuild?: NativeComposeDiagnosticBuild;
  private rustDiagnosticStderr = '';
  private buildSequence = 0;
  private pendingOrchestrationMs: Partial<
    Record<keyof NativeComposeDiagnosticOrchestrationBuckets, number>
  > = {};
  private pullTelemetry?: ProviderStreamPullTelemetry;
  private sharedSourceAnalysis?: SharedMatrixSourceAnalysisSession;
  private readonly hostIoCollector: NativeHostIoCollector = createNativeHostIoCollector();
  private constructor(
    private child: ChildProcessWithoutNullStreams,
    private frames: FrameReader,
    readonly directory: string,
    private journal: ReplayJournal,
    private readonly packedPath: string,
    private request: GraphCompositionRequest,
    private readonly evaluatedAt: string,
    private closed = false,
    nativeInput?: GraphNativeInputConfiguration,
    composeDiagnosticEnabled = false
  ) {
    this.nativeInput = resolveNativeInputConfiguration(nativeInput ?? request.nativeInput);
    this.composeDiagnosticEnabled = composeDiagnosticEnabled;
    this.childExit = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  }

  bindBuildRequest(request: GraphCompositionRequest): void {
    this.request = request;
    this.nativeInput = resolveNativeInputConfiguration(request.nativeInput);
    this.pullTelemetry = request.pullTelemetry;
    this.sharedSourceAnalysis = request.sharedSourceAnalysis;
  }

  private flushPendingOrchestrationToDiagnostic(): void {
    if (!this.composeDiagnosticBuild) return;
    for (const key of Object.keys(
      this.pendingOrchestrationMs
    ) as (keyof NativeComposeDiagnosticOrchestrationBuckets)[]) {
      const ms = this.pendingOrchestrationMs[key];
      if (ms !== undefined && ms > 0) {
        this.composeDiagnosticBuild.addOrchestrationMs(key, ms);
      }
    }
    this.pendingOrchestrationMs = {};
  }

  pullTelemetryForStream(): ProviderStreamPullTelemetry | undefined {
    return this.pullTelemetry;
  }

  composeDiagnostic(): NativeComposeDiagnosticBuild | undefined {
    return this.composeDiagnosticBuild;
  }

  isClosed(): boolean {
    return this.closed;
  }

  isJournalReplayUsable(): boolean {
    return this.journalReplayUsable;
  }

  /** Test-only journal size after soft-maintenance decisions. */
  journalRecordCountForTest(): number {
    return this.journal.recordCount();
  }

  journalByteLengthForTest(): number {
    return this.journal.byteLength();
  }

  forceJournalSoftAgeForTest(): void {
    this.journal.forceSoftAgeThresholdForTest();
  }

  async compactDurableJournal(): Promise<void> {
    this.journal.endGroupFsyncDeferral();
    this.journal = compactReplayJournal(this.journal, this.directory);
    await this.replayDurableJournalFromWire();
  }

  /** Test/measurement: replace journal image without replaying into the child. */
  compactDurableJournalReplaceOnlyForTest(): number {
    const started = performance.now();
    this.journal.endGroupFsyncDeferral();
    this.journal = compactReplayJournal(this.journal, this.directory);
    return performance.now() - started;
  }

  /**
   * After a durable FINALIZE, shrink the authoritative journal to the current
   * committed image when soft size/age thresholds are crossed. The live child
   * already holds committed partitions, so this does not replay into Rust.
   */
  private async maybeMaintainJournalAfterCommit(): Promise<void> {
    if (this.journalMaintenanceFailed) return;
    if (!this.journal.needsMaintenanceCompaction()) return;
    this.journal.endGroupFsyncDeferral();
    try {
      this.journal = compactReplayJournal(this.journal, this.directory);
      this.journalMaintenanceFailed = false;
      this.journalHandleNeedsRecovery = false;
      this.journalMaintenanceFailureReason = '';
    } catch (error) {
      this.journalMaintenanceFailed = true;
      this.journalMaintenanceFailureReason =
        error instanceof Error ? error.message : 'journal-maintenance-failed';
      // Replacement can fail on either side of rename. Recover from the live path.
      this.journalHandleNeedsRecovery =
        this.journal.isClosed() || this.journalMaintenanceFailureReason.includes('reopen');
      this.recoverJournalHandleAfterMaintenanceFailure();
      throw error;
    }
  }

  /** Reopen the authoritative journal after maintenance left a closed descriptor. */
  private recoverJournalHandleAfterMaintenanceFailure(): void {
    try {
      if (!this.journal.isClosed()) {
        try {
          this.journal.close();
        } catch {
          // ignore
        }
      }
      this.journal = ReplayJournal.reopen(this.directory, this.journal.sessionId);
      this.journalHandleNeedsRecovery = false;
    } catch (error) {
      this.journalHandleNeedsRecovery = true;
      if (!this.journalMaintenanceFailureReason) {
        this.journalMaintenanceFailureReason =
          error instanceof Error ? error.message : 'journal-reopen-failed';
      }
    }
  }

  private ensureJournalHandleForBuild(): void {
    if (!this.journalHandleNeedsRecovery && !this.journal.isClosed()) return;
    this.recoverJournalHandleAfterMaintenanceFailure();
    if (this.journalHandleNeedsRecovery || this.journal.isClosed()) {
      throw new Error(
        `journal-handle-unrecoverable:${this.journalMaintenanceFailureReason || 'closed'}`
      );
    }
  }

  /** Test/diagnostic: last soft-maintenance failure reason, if any. */
  journalMaintenanceFailureReasonForTest(): string {
    return this.journalMaintenanceFailureReason;
  }

  journalHandleNeedsRecoveryForTest(): boolean {
    return this.journalHandleNeedsRecovery || this.journal.isClosed();
  }

  residentPartitionIds(): readonly string[] {
    return [...this.residentDigests.keys()];
  }

  async syncLocalStateFromJournalIfEmpty(): Promise<void> {
    if (this.residentFingerprints.size > 0) return;
    this.rebuildLocalMetadataFromJournal();
  }

  latestBuild(): ResidentBuildObservation | undefined {
    return this.latest;
  }

  residentPackedPath(): string {
    return this.packedPath;
  }

  async beginBuild(): Promise<void> {
    this.ensureJournalHandleForBuild();
    if (this.buildTransportUncertain) {
      this.buildTransportUncertain = false;
      await this.restartFromDurableJournal();
    }
    this.encodedPartitions = 0;
    this.encodedIds = [];
    this.transportBlockedMs = 0;
    this.transportScopeDrainMs = 0;
    this.transportPrepareDrainMs = 0;
    this.transportAckLatencyMs = 0;
    this.transportAckCount = 0;
    this.transportPeakBytes = 0;
    this.transportSentBytes = 0;
    this.transportStartedAt = 0;
    this.buildTransportBlockedMs = 0;
    this.buildTransportScopeDrainMs = 0;
    this.buildTransportPrepareDrainMs = 0;
    this.buildTransportAckLatencyMs = 0;
    this.buildTransportAckCount = 0;
    this.buildAckWireFrameCount = 0;
    this.buildTransportFlushFrameCount = 0;
    this.buildTransportPeakBytes = 0;
    this.buildTransportSentBytes = 0;
    this.buildTransportStartedAt = performance.now();
    this.buildGenerationCount = 0;
    this.buildControlFrameCount = 0;
    this.buildDataFrameCount = 0;
    this.buildPayloadBytes = 0;
    this.buildFramedBytes = 0;
    this.wireCompactPartitions = 0;
    this.wireLegacyPartitions = 0;
    this.wireCompactFacts = 0;
    this.wireLegacyFacts = 0;
    this.wireSkippedUnchangedPartitions = 0;
    this.wireCompactPayloadBytes = 0;
    this.wireLegacyPayloadBytes = 0;
    this.buildAckLatenciesMs.length = 0;
    if (this.composeDiagnosticEnabled) {
      this.buildSequence += 1;
      this.composeDiagnosticBuild = new NativeComposeDiagnosticBuild();
      this.composeDiagnosticBuild.resetForBuild();
      this.rustDiagnosticStderr = '';
      this.flushPendingOrchestrationToDiagnostic();
    }
    const beginStarted = performance.now();
    bindNativeHostIoCollector(this.hostIoCollector);
    beginNativeHostIoBuild();
    this.activeGenerationId = undefined;
    this.activeGenerationScope = undefined;
    this.pendingGenerationMembers.clear();
    this.queuedScopeMemberships.length = 0;
    this.pendingNativeCommitEvidence = 0;
    this.pendingNativeProviderCommitEvidence.clear();
    // Draft mutations during this build must not survive abortBuild. Snapshot
    // committed skip-decision state before any UPSERT/fingerprint/observation.
    this.buildCommittedBackup = snapshotReplayStateMaps(this.replayStateTarget());
    this.buildCommittedWarmKeys = new Map(this.residentCompactWarmKeys);
    this.journal.beginGroupFsyncDeferral();
    const body = Buffer.alloc(0);
    const record = this.journal.append(BUILD_BEGIN, body);
    await this.acquireTransportCredit(body.byteLength);
    await this.writeFrame(BUILD_BEGIN, body);
    this.noteTransportSend(record.payloadDigest, body.byteLength);
    await this.readAck(record.payloadDigest);
    this.addDiagnosticOrchestrationMs('beginBuildMs', performance.now() - beginStarted);
  }

  async abortBuild(): Promise<void> {
    await this.abortProviderGeneration().catch(() => undefined);
    const body = Buffer.alloc(0);
    const record = this.journal.append(BUILD_ABORT, body);
    this.journal.flushGroupFsync();
    let ackOk = false;
    try {
      await this.acquireTransportCredit(body.byteLength);
      await this.writeFrame(BUILD_ABORT, body);
      this.noteTransportSend(record.payloadDigest, body.byteLength);
      await this.readAck(record.payloadDigest);
      ackOk = true;
    } catch {
      // Uncertain transport: restore local committed maps and force journal
      // recovery before the next build rather than treating abort as durable.
      this.buildTransportUncertain = true;
    }
    this.restoreBuildCommittedMaps();
    this.pendingGenerationMembers.clear();
    this.pendingCompactWarmKeys.clear();
    this.queuedScopeMemberships.length = 0;
    // Discard unconfirmed commit evidence; abort must not leave false completeness.
    this.pendingNativeCommitEvidence = 0;
    this.pendingNativeProviderCommitEvidence.clear();
    this.encodedPartitions = 0;
    this.encodedIds = [];
    if (!ackOk) return;
  }

  private restoreBuildCommittedMaps(): void {
    const backup = this.buildCommittedBackup;
    this.buildCommittedBackup = undefined;
    if (!backup) return;
    restoreReplayStateMaps(this.replayStateTarget(), backup);
    this.residentCompactWarmKeys.clear();
    const warmBackup = this.buildCommittedWarmKeys;
    this.buildCommittedWarmKeys = undefined;
    if (warmBackup) {
      for (const [key, value] of warmBackup) {
        this.residentCompactWarmKeys.set(key, value);
      }
    }
  }

  private clearBuildCommittedBackup(): void {
    this.buildCommittedBackup = undefined;
    this.buildCommittedWarmKeys = undefined;
  }

  buildTransportStats(): GraphCompositionNativeTransportStats {
    const elapsed = Math.max(1, performance.now() - this.buildTransportStartedAt);
    return {
      generationCount: this.buildGenerationCount,
      controlFrameCount: this.buildControlFrameCount,
      dataFrameCount: this.buildDataFrameCount,
      blockedMs: this.buildTransportBlockedMs,
      creditBlockedMs: this.buildTransportBlockedMs,
      scopeDrainMs: this.buildTransportScopeDrainMs,
      prepareDrainMs: this.buildTransportPrepareDrainMs,
      ackLatencyMs:
        this.buildTransportAckCount === 0
          ? 0
          : this.buildTransportAckLatencyMs / this.buildTransportAckCount,
      ackLatencyP95Ms: transportAckLatencyP95Ms(this.buildAckLatenciesMs),
      ackCount: this.buildTransportAckCount,
      acknowledgedLogicalFrames: this.buildTransportAckCount,
      ackWireFrameCount: this.buildAckWireFrameCount,
      transportFlushFrameCount: this.buildTransportFlushFrameCount,
      peakBytesInFlight: this.buildTransportPeakBytes,
      payloadBytes: this.buildPayloadBytes,
      framedBytes: this.buildFramedBytes,
      sentBytes: this.buildTransportSentBytes,
      transportDurationMs: Math.round(elapsed),
      throughputBytesPerSec: (this.buildTransportSentBytes * 1000) / elapsed,
    };
  }

  buildHostIoStats() {
    return this.hostIoCollector.snapshot();
  }

  attachComposeDiagnosticStderr(child: ChildProcessWithoutNullStreams): void {
    if (!this.composeDiagnosticEnabled) {
      child.stderr.resume();
      return;
    }
    child.stderr.on('data', (chunk: Buffer) => {
      this.rustDiagnosticStderr += chunk.toString('utf8');
      if (this.rustDiagnosticStderr.length > NATIVE_COMPOSE_DIAG_MAX_BYTES * 4) {
        this.rustDiagnosticStderr = this.rustDiagnosticStderr.slice(
          -NATIVE_COMPOSE_DIAG_MAX_BYTES * 4
        );
      }
    });
  }

  async awaitRustComposeDiagnosticStderr(maxWaitMs = 1000): Promise<void> {
    if (!this.composeDiagnosticEnabled) return;
    const deadline = performance.now() + maxWaitMs;
    while (performance.now() < deadline) {
      if (this.rustDiagnosticStderr.includes(NATIVE_COMPOSE_DIAG_STDERR_PREFIX)) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  finishComposeDiagnosticRecord(
    binaryDigest: string,
    snapshotDigest: string
  ): NativeComposeDiagnosticRecord | undefined {
    if (!this.composeDiagnosticEnabled || !this.composeDiagnosticBuild) return undefined;
    const validated = validateRustComposeDiagnosticStderr(this.rustDiagnosticStderr, {
      binaryDigest,
      buildSequence: this.buildSequence,
      snapshotDigest,
    });
    if (!validated.ok) {
      throw new Error(`compose-diagnostic-${validated.problem}`);
    }
    const envelope = validated.envelope;
    return this.composeDiagnosticBuild.finishRecord({
      binaryDigest,
      buildSequence: this.buildSequence,
      snapshotDigest,
      rustTimedRegionMs: envelope.timedRegionMs,
      rust: envelope.rust,
      ...(this.sharedSourceAnalysis
        ? { sharedSourceAnalysis: this.sharedSourceAnalysis.statsSnapshot() }
        : {}),
    });
  }

  buildCompactBoundaryStats() {
    const requested = compactProtocolRequested(this.nativeInput);
    const compactOnly =
      requested && this.wireLegacyPartitions === 0 && this.wireCompactPartitions > 0;
    return Object.freeze({
      inputProtocolRequested: requested
        ? NATIVE_COMPACT_INPUT_PROTOCOL
        : GRAPH_NATIVE_INPUT_LEGACY_PROTOCOL,
      inputProtocolActual: compactOnly
        ? NATIVE_COMPACT_INPUT_PROTOCOL
        : GRAPH_NATIVE_INPUT_LEGACY_PROTOCOL,
      compactModeRequested: requested,
      compactModeUsed: compactOnly,
      compactPartitionCount: this.wireCompactPartitions,
      compactFactCount: this.wireCompactFacts,
      legacyPartitionCount: this.wireLegacyPartitions,
      legacyFactCount: this.wireLegacyFacts,
      compactPayloadBytes: this.wireCompactPayloadBytes,
      legacyPayloadBytes: this.wireLegacyPayloadBytes,
      skippedUnchangedPartitions: this.wireSkippedUnchangedPartitions,
      productEntryCompactInput: requested && this.nativeInput.compactProtocolRequested,
    });
  }

  noteBuild(observation: ResidentBuildObservation): void {
    this.latest = observation;
  }

  releaseOwnership(): void {
    try {
      const current = readManifest(this.directory);
      writeManifest(this.directory, {
        ...current,
        pid: 0,
        startTicks: '',
        nonce: randomBytes(16).toString('hex'),
      });
    } catch {
      return;
    }
  }

  static async open(
    request: GraphCompositionRequest,
    evaluatedAt: string,
    signal?: AbortSignal,
    directoryArgument?: string
  ): Promise<NativePartitionSession> {
    const binary = requireVerifiedComposeBinary();
    const explicit = directoryArgument !== undefined;
    const id = explicit
      ? sessionIdFromDirectory(directoryArgument)
      : randomBytes(16).toString('hex');
    const directory = explicit ? resolve(directoryArgument) : join(partitionJournalRoot(), id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const manifest: SessionManifest = {
      schema: SESSION_SCHEMA,
      sessionId: id,
      pid: process.pid,
      startedAt: Date.now(),
      startTicks: processStartTicks(process.pid) ?? '',
      nonce: randomBytes(16).toString('hex'),
      status: 'open',
      portableIdentifierCodec: sessionPortableIdentifierCodec(),
    };
    if (explicit) {
      if (!writeManifestExclusive(directory, manifest)) throw new Error('session-live');
    } else {
      writeManifest(directory, manifest);
    }
    const journal = ReplayJournal.create(directory, id);
    const packedPath = join(directory, 'graph.wgp');
    const header = headerPayload(
      request,
      semanticDigests(request),
      evaluatedAt,
      join(directory, 'content.json'),
      packedPath
    );
    const child = spawnResidentComposeChild(binary.path, directory);
    child.stdin.on('error', () => undefined);
    const composeDiagnosticEnabled = nativeComposeDiagnosticEnabledForSession();
    const frames = new FrameReader(child.stdout);
    const session = new NativePartitionSession(
      child,
      frames,
      directory,
      journal,
      packedPath,
      request,
      evaluatedAt,
      false,
      undefined,
      composeDiagnosticEnabled
    );
    session.attachComposeDiagnosticStderr(child);
    try {
      if (signal?.aborted) throw new Error('cancelled');
      const record = journal.append(BEGIN, header);
      await session.writeFrame(BEGIN, header);
      await session.readAck(record.payloadDigest);
      return session;
    } catch (error) {
      await killChildAndWait(child);
      try {
        journal.close();
      } catch {
        // The journal fd is already closed.
      }
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  static async resume(directoryArgument: string): Promise<NativePartitionSession> {
    const directory = resolve(directoryArgument);
    const claimed = claimManifest(directory);
    const manifest = claimed.manifest;
    let child: ChildProcessWithoutNullStreams | undefined;
    let journal: ReplayJournal | undefined;
    try {
      const binary = requireVerifiedComposeBinary();
      journal = ReplayJournal.reopen(directory, manifest.sessionId);
      const packedPath = join(directory, 'graph.wgp');
      child = spawnResidentComposeChild(binary.path, directory);
      child.stdin.on('error', () => undefined);
      const composeDiagnosticEnabled = nativeComposeDiagnosticEnabledForSession();
      const frames = new FrameReader(child.stdout);
      const session = new NativePartitionSession(
        child,
        frames,
        directory,
        journal,
        packedPath,
        { sources: [], ontology: undefined as never, policy: undefined as never },
        '',
        false,
        undefined,
        composeDiagnosticEnabled
      );
      session.attachComposeDiagnosticStderr(child);
      await session.replayDurableJournalFromWire();
      await session.syncLocalStateFromJournalIfEmpty();
      return session;
    } catch (error) {
      if (child && child.exitCode === null && child.signalCode === null) {
        await killChildAndWait(child);
      }
      try {
        journal?.close();
      } catch {
        // The journal fd is already closed.
      }
      restoreManifestText(join(directory, 'session.json'), claimed.previous);
      throw error;
    }
  }

  async upsertIfChanged(
    partitionId: string,
    source: GraphCompositionRequest['sources'][number],
    canonical: (fact: GraphWorkspaceFact) => string,
    buildClock = ''
  ): Promise<number> {
    const stable = this.applyTrustedObservation(partitionId, source, buildClock, canonical);
    const preencoded = stable.batch.nativeCompactBatch ?? source.nativeCompactBatch;
    const useCompactNative =
      compactProtocolRequested(this.nativeInput) &&
      ((preencoded !== undefined && preencoded.factCount > 0) ||
        (stable.batch.facts.length > 0 && stable.batch.facts.every(compactFactSupported)));
    const factCount = preencoded?.factCount ?? stable.batch.facts.length;
    const metadataBase = {
      providerId: source.manifest.id,
      providerVersion: source.manifest.version,
      sourceIdentity: partitionId,
      sourceDigest: sourceInputDigest(stable.batch.inputs),
      unknownZones: stable.batch.unknownZones,
      unsupportedZones: stable.batch.unsupportedZones,
      coverage: stable.batch.coverage,
      staleZones: stable.batch.facts
        .filter((fact) => fact.freshness.status === 'stale')
        .map((fact) => ({ scope: fact.factId, reason: 'fact freshness is stale' })),
      batchStatus: stable.batch.status,
      streaming: source.streaming ?? 'legacy-array',
    } satisfies Omit<PartitionUpsertMetadata, 'semanticDigest'>;
    if (useCompactNative) {
      const warmKey = partitionCompactWarmKey({ ...stable, nativeCompactBatch: preencoded });
      if (this.residentCompactWarmKeys.get(partitionId) === warmKey) {
        this.noteSkippedUnchangedPartition(factCount);
        return 0;
      }
      const compactEncoded = preencoded
        ? encodeNativeCompactPartitionBodyFromBatch(preencoded.bytes, preencoded.factCount)
        : encodeNativeCompactPartitionFacts(stable.batch.facts);
      const stabilityDigest = partitionStabilityFingerprintCompactBatch(
        { ...stable, nativeCompactBatch: preencoded },
        compactEncoded.compactBatch
      );
      const semanticFingerprint = partitionFingerprintCompactV3(
        { ...stable, nativeCompactBatch: preencoded },
        compactEncoded.compactBatch
      );
      if (this.residentFingerprints.get(partitionId) === semanticFingerprint) {
        this.residentCompactWarmKeys.set(partitionId, warmKey);
        this.noteSkippedUnchangedPartition(factCount);
        return 0;
      }
      const metadata: PartitionUpsertMetadata = {
        ...metadataBase,
        semanticDigest: semanticFingerprint,
      };
      const factCanonicals = stable.batch.facts.map(() => '');
      const bytes = await this.upsert(
        partitionId,
        stable.batch.facts,
        canonical,
        metadata,
        factCanonicals,
        compactEncoded,
        preencoded?.factCount
      );
      if (bytes > 0) {
        this.journal.append(
          FINGERPRINT,
          Buffer.concat([text(partitionId), text(semanticFingerprint)])
        );
        this.rememberObservation(partitionId, stable, stabilityDigest);
        this.residentFingerprints.set(partitionId, semanticFingerprint);
        this.residentCompactWarmKeys.set(partitionId, warmKey);
        this.encodedPartitions += 1;
        this.encodedIds.push(partitionId);
      }
      return bytes;
    }
    const factCanonicals = materializePartitionFactCanonicals(
      stable.batch.facts,
      canonical,
      this.nativeInput
    );
    const semanticFingerprint = partitionFingerprintWithFactCanonicals(stable, factCanonicals);
    const stabilityDigest = observationStabilityDigest(stable, canonical, this.nativeInput);
    if (this.residentFingerprints.get(partitionId) === semanticFingerprint) {
      this.noteSkippedUnchangedPartition(stable.batch.facts.length);
      return 0;
    }
    const metadata: PartitionUpsertMetadata = {
      ...metadataBase,
      semanticDigest: semanticFingerprint,
    };
    const bytes = await this.upsert(
      partitionId,
      stable.batch.facts,
      canonical,
      metadata,
      factCanonicals
    );
    if (bytes > 0) {
      this.journal.append(
        FINGERPRINT,
        Buffer.concat([text(partitionId), text(semanticFingerprint)])
      );
      this.rememberObservation(partitionId, stable, stabilityDigest);
      this.residentFingerprints.set(partitionId, semanticFingerprint);
      this.encodedPartitions += 1;
      this.encodedIds.push(partitionId);
    }
    return bytes;
  }

  encodedPartitionCount(): number {
    return this.encodedPartitions;
  }

  encodedPartitionIds(): readonly string[] {
    return [...this.encodedIds];
  }

  async upsert(
    partitionId: string,
    facts: readonly GraphWorkspaceFact[],
    canonical: (fact: GraphWorkspaceFact) => string,
    metadata: PartitionUpsertMetadata = defaultMetadata(partitionId),
    factCanonicals: readonly string[] = materializePartitionFactCanonicals(
      facts,
      canonical,
      this.nativeInput
    ),
    compactEncoded?: NativeCompactPartitionBody,
    nativeIngestConsumers?: number
  ): Promise<number> {
    const body = encodeUpsertWithFactCanonicals(
      partitionId,
      facts,
      factCanonicals,
      metadata,
      this.nativeInput,
      compactEncoded
    );
    const prepared = prepareSharedWirePayload(UPSERT, body);
    if (this.residentDigests.get(partitionId) === prepared.payloadDigest) return 0;
    this.notePartitionWire(body, compactEncoded?.factCount ?? facts.length);
    await this.publishSharedWirePayload(
      prepared,
      nativeIngestConsumers !== undefined && nativeIngestConsumers > 0
        ? { nativeIngestConsumers }
        : undefined
    );
    this.residentDigests.set(partitionId, prepared.payloadDigest);
    return body.byteLength;
  }

  async remove(partitionId: string): Promise<void> {
    if (!this.residentDigests.has(partitionId)) return;
    const body = text(partitionId);
    if (this.composeDiagnosticBuild) {
      const record = this.composeDiagnosticBuild.timeExclusive('spillJournalMs', () =>
        this.journal.append(REMOVE, body)
      );
      await this.composeDiagnosticBuild.timeExclusiveAsync('wireAckMs', async () => {
        await this.acquireTransportCredit(body.byteLength);
        await this.writeFrame(REMOVE, body);
        this.noteTransportSend(record.payloadDigest, body.byteLength);
      });
    } else {
      const record = this.journal.append(REMOVE, body);
      await this.acquireTransportCredit(body.byteLength);
      await this.writeFrame(REMOVE, body);
      this.noteTransportSend(record.payloadDigest, body.byteLength);
    }
    this.residentDigests.delete(partitionId);
    this.residentFingerprints.delete(partitionId);
    this.residentCompactWarmKeys.delete(partitionId);
    for (const [scope, members] of this.scopeMembers) {
      if (!members.delete(partitionId)) continue;
      this.scopeGenerationDigests.set(
        scope,
        scopeGenerationDigest(
          [...members].flatMap((id) => {
            const digest = this.residentDigests.get(id);
            return digest ? [{ partitionId: id, digest }] : [];
          })
        )
      );
    }
  }

  partitionUnchanged(
    partitionId: string,
    source: GraphCompositionRequest['sources'][number],
    canonical: (fact: GraphWorkspaceFact) => string,
    buildClock = ''
  ): boolean {
    const stable = this.applyTrustedObservation(partitionId, source, buildClock, canonical);
    const preencoded = stable.batch.nativeCompactBatch ?? source.nativeCompactBatch;
    if (
      compactProtocolRequested(this.nativeInput) &&
      ((preencoded !== undefined && preencoded.factCount > 0) ||
        (stable.batch.facts.length > 0 && stable.batch.facts.every(compactFactSupported)))
    ) {
      const withCompact = { ...stable, nativeCompactBatch: preencoded };
      const warmKey = partitionCompactWarmKey(withCompact);
      if (this.residentCompactWarmKeys.get(partitionId) === warmKey) return true;
      const encoded = preencoded
        ? encodeNativeCompactPartitionBodyFromBatch(preencoded.bytes, preencoded.factCount)
        : encodeNativeCompactPartitionFacts(stable.batch.facts);
      const unchanged =
        this.residentFingerprints.get(partitionId) ===
        partitionFingerprintCompactV3(withCompact, encoded.compactBatch);
      if (unchanged) this.residentCompactWarmKeys.set(partitionId, warmKey);
      return unchanged;
    }
    const factCanonicals = materializePartitionFactCanonicals(
      stable.batch.facts,
      canonical,
      this.nativeInput
    );
    return (
      this.residentFingerprints.get(partitionId) ===
      partitionFingerprintWithFactCanonicals(stable, factCanonicals)
    );
  }

  enableBuildMembershipBatch(): void {
    this.buildMembershipBatch = true;
  }

  buildMembershipBatchEnabled(): boolean {
    return this.buildMembershipBatch;
  }

  private enqueueCurrentScopeMembership(): void {
    if (!this.activeGenerationId || !this.activeGenerationScope) return;
    const members = [...this.pendingGenerationMembers.values()]
      .map((pending) => ({ partitionId: pending.partitionId, digest: pending.digest }))
      .sort((left, right) => left.partitionId.localeCompare(right.partitionId));
    this.queuedScopeMemberships.push({
      generationId: this.activeGenerationId,
      scopeKey: this.activeGenerationScope,
      providerId: this.activeGenerationProviderId,
      previousDigest: this.activeScopePreviousDigest,
      members,
    });
  }

  async flushBuildMembershipTableToWire(): Promise<void> {
    if (this.queuedScopeMemberships.length === 0) return;
    const body = encodeBuildMembershipTable(this.queuedScopeMemberships);
    const record = this.journal.append(BUILD_MEMBERSHIP, body);
    await this.acquireTransportCredit(body.byteLength);
    await this.writeFrame(BUILD_MEMBERSHIP, body);
    this.noteTransportSend(record.payloadDigest, body.byteLength);
    this.queuedScopeMemberships.length = 0;
  }

  async finalizeStagedProviderMembershipOnWire(): Promise<void> {
    await this.diagExclusiveAsync('membershipMs', () => this.flushBuildMembershipTableToWire());
    await this.diagExclusiveAsync('wireAckMs', () => this.drainTransportWindow('scope'));
    // Membership ACK confirms generation membership inside the draft build.
    // Durable commit evidence waits for BUILD_FINALIZE ACK.
  }

  /** Test-only: digest recorded for a staged generation upsert. */
  stagedMemberDigestForTest(partitionId: string): string | undefined {
    return this.pendingGenerationMembers.get(partitionId)?.digest;
  }

  /** Test-only: wait until all staged wire frames are ACKed. */
  async drainTransportForTest(): Promise<void> {
    await this.drainTransportWindow('scope');
  }

  /** Test-only: send one session frame and await ACK or `native-rejection`. */
  async sendWireFrameForTest(kind: number, body: Buffer): Promise<void> {
    const digest = createHash('sha256').update(body).digest('hex');
    await this.acquireTransportCredit(body.byteLength);
    await this.writeFrame(kind, body);
    this.noteTransportSend(digest, body.byteLength);
    try {
      await this.readAck(digest);
    } catch (error) {
      this.releaseInflight(digest, { confirmNativeIngest: false });
      throw error;
    }
  }

  /** Test-only: send a frame that must be rejected with `native-rejection:<code>`. */
  async sendWireFrameExpectingRejectionForTest(kind: number, body: Buffer): Promise<void> {
    await this.acquireTransportCredit(body.byteLength);
    await this.writeFrame(kind, body);
    await this.readResponseFrame();
  }

  async readNextResponseFrameForTest(): Promise<Buffer> {
    return this.readResponseFrame();
  }

  async beginProviderGeneration(source: GraphCompositionRequest['sources'][number]): Promise<void> {
    const scopeKey = providerGenerationScopeKey(source);
    if (this.activeGenerationId && this.activeGenerationScope === scopeKey) {
      throw new Error('generation-active');
    }
    if (this.activeGenerationId) {
      await this.flushOpenProviderGenerationToWire();
    }
    const generationId = providerGenerationId(source);
    const previousDigest = this.scopeGenerationDigests.get(scopeKey) ?? '';
    this.diagExclusive('generationTransitionMs', () => {
      this.activeGenerationId = generationId;
      this.activeGenerationScope = scopeKey;
      this.activeGenerationProviderId = source.manifest.id;
      this.activeScopePreviousDigest = previousDigest;
      this.pendingGenerationMembers.clear();
      this.pendingCompactWarmKeys.clear();
    });
    if (this.buildMembershipBatch) {
      return;
    }
    await this.diagExclusiveAsync('generationTransitionMs', async () => {
      const body = encodeGenerationBegin(
        generationId,
        scopeKey,
        source.manifest.id,
        previousDigest
      );
      const record = this.journal.append(GEN_BEGIN, body);
      await this.acquireTransportCredit(body.byteLength);
      await this.writeFrame(GEN_BEGIN, body);
      this.noteTransportSend(record.payloadDigest, body.byteLength);
    });
  }

  async stageProviderGenerationPartition(
    partitionId: string,
    source: GraphCompositionRequest['sources'][number],
    canonical: (fact: GraphWorkspaceFact) => string,
    buildClock = ''
  ): Promise<number> {
    if (!this.activeGenerationId) throw new Error('generation-inactive');
    const stable = this.diagExclusive('trustedObservationMs', () =>
      this.applyTrustedObservation(partitionId, source, buildClock, canonical)
    );
    const preencoded = stable.batch.nativeCompactBatch ?? source.nativeCompactBatch;
    const useCompactNative = this.diagExclusive('metadataBookkeepingMs', () =>
      Boolean(
        compactProtocolRequested(this.nativeInput) &&
        ((preencoded !== undefined && preencoded.factCount > 0) ||
          (stable.batch.facts.length > 0 && stable.batch.facts.every(compactFactSupported)))
      )
    );
    const withCompact = { ...stable, nativeCompactBatch: preencoded };
    const factCount = preencoded?.factCount ?? stable.batch.facts.length;
    const warmKey = useCompactNative
      ? this.diagExclusive('metadataBookkeepingMs', () => partitionCompactWarmKey(withCompact))
      : undefined;
    if (useCompactNative && warmKey !== undefined) {
      const warmHit = this.diagExclusive(
        'metadataBookkeepingMs',
        () => this.residentCompactWarmKeys.get(partitionId) === warmKey
      );
      if (warmHit) {
        const digest = this.residentDigests.get(partitionId);
        const fingerprint = this.residentFingerprints.get(partitionId);
        const existingObs = this.observations.get(partitionId);
        if (!digest || !fingerprint || !existingObs) {
          throw new Error('generation-unchanged-missing-digest');
        }
        this.diagExclusive('residentStateMutationMs', () => {
          this.pendingGenerationMembers.set(partitionId, {
            digest,
            source: stable,
            fingerprint,
            stabilityDigest: existingObs.stabilityDigest,
            partitionId,
            unchanged: true,
          });
          this.noteSkippedUnchangedPartition(factCount);
        });
        return 0;
      }
    }
    const compactEncoded = useCompactNative
      ? this.diagExclusive('compactEncodeMs', () =>
          preencoded
            ? encodeNativeCompactPartitionBodyFromBatch(preencoded.bytes, preencoded.factCount)
            : encodeNativeCompactPartitionFacts(stable.batch.facts)
        )
      : undefined;
    const factCanonicals = useCompactNative
      ? this.diagExclusive('metadataBookkeepingMs', () => stable.batch.facts.map(() => ''))
      : materializePartitionFactCanonicals(
          stable.batch.facts,
          canonical,
          this.nativeInput,
          this.composeDiagnosticBuild
        );
    const semanticFingerprint = useCompactNative
      ? this.diagExclusive('fingerprintMs', () => {
          if (!compactEncoded) throw new Error('native-compact-encode');
          return partitionFingerprintCompactV3(withCompact, compactEncoded.compactBatch);
        })
      : this.diagExclusive('fingerprintMs', () =>
          partitionFingerprintWithFactCanonicals(stable, factCanonicals)
        );
    const stabilityDigest = this.diagExclusive('stabilityDigestMs', () =>
      compactEncoded
        ? partitionStabilityFingerprintCompactBatch(withCompact, compactEncoded.compactBatch)
        : observationStabilityDigest(stable, canonical, this.nativeInput)
    );
    const unchanged = this.diagExclusive(
      'metadataBookkeepingMs',
      () => this.residentFingerprints.get(partitionId) === semanticFingerprint
    );
    if (unchanged) {
      const digest = this.residentDigests.get(partitionId);
      if (!digest) throw new Error('generation-unchanged-missing-digest');
      this.diagExclusive('residentStateMutationMs', () => {
        if (warmKey !== undefined) this.pendingCompactWarmKeys.set(partitionId, warmKey);
        this.pendingGenerationMembers.set(partitionId, {
          digest,
          source: stable,
          fingerprint: semanticFingerprint,
          stabilityDigest,
          partitionId,
          unchanged: true,
        });
        this.noteSkippedUnchangedPartition(factCount);
      });
      return 0;
    }
    const metadata: PartitionUpsertMetadata = this.diagExclusive('metadataBookkeepingMs', () => ({
      providerId: source.manifest.id,
      providerVersion: source.manifest.version,
      sourceIdentity: partitionId,
      sourceDigest: aggregateInputDigest(stable.batch.inputs),
      unknownZones: stable.batch.unknownZones,
      unsupportedZones: stable.batch.unsupportedZones,
      coverage: stable.batch.coverage,
      staleZones: stable.batch.facts
        .filter((fact) => fact.freshness.status === 'stale')
        .map((fact) => ({ scope: fact.factId, reason: 'fact freshness is stale' })),
      batchStatus: stable.batch.status,
      streaming: source.streaming ?? 'bounded',
      semanticDigest: semanticFingerprint,
    }));
    const { body, prepared } = this.diagExclusive('spillJournalMs', () => {
      const encoded = encodeUpsertWithFactCanonicals(
        partitionId,
        stable.batch.facts,
        factCanonicals,
        metadata,
        this.nativeInput,
        compactEncoded
      );
      this.notePartitionWire(encoded, factCount);
      return {
        body: encoded,
        prepared: prepareSharedWirePayload(GEN_UPSERT, encoded),
      };
    });
    const residentDigest = this.diagExclusive('metadataBookkeepingMs', () =>
      this.residentDigests.get(partitionId)
    );
    if (residentDigest === prepared.payloadDigest) {
      this.diagExclusive('residentStateMutationMs', () => {
        if (warmKey !== undefined) this.pendingCompactWarmKeys.set(partitionId, warmKey);
        this.pendingGenerationMembers.set(partitionId, {
          digest: prepared.payloadDigest,
          source: stable,
          fingerprint: semanticFingerprint,
          stabilityDigest,
          partitionId,
          unchanged: true,
        });
        this.noteSkippedUnchangedPartition(stable.batch.facts.length);
      });
      return 0;
    }
    // Sent/ACK counters advance on transport; committed waits for generation commit.
    const nativeCommit = preencoded && preencoded.factCount > 0 ? preencoded.factCount : undefined;
    await this.publishSharedWirePayload(
      prepared,
      nativeCommit !== undefined
        ? { nativeIngestConsumers: nativeCommit, nativeProviderId: source.manifest.id }
        : undefined
    );
    this.diagExclusive('residentStateMutationMs', () => {
      if (warmKey !== undefined) this.pendingCompactWarmKeys.set(partitionId, warmKey);
      this.pendingGenerationMembers.set(partitionId, {
        digest: prepared.payloadDigest,
        source: stable,
        fingerprint: semanticFingerprint,
        stabilityDigest,
        partitionId,
        unchanged: false,
        ...(nativeCommit !== undefined ? { nativeCommitConsumers: nativeCommit } : {}),
      });
    });
    return body.byteLength;
  }

  registerUnchangedGenerationMember(
    partitionId: string,
    source: GraphCompositionRequest['sources'][number],
    canonical: (fact: GraphWorkspaceFact) => string,
    buildClock = ''
  ): void {
    if (!this.activeGenerationId) throw new Error('generation-inactive');
    const stable = this.applyTrustedObservation(partitionId, source, buildClock, canonical);
    const factCanonicals = materializePartitionFactCanonicals(
      stable.batch.facts,
      canonical,
      this.nativeInput
    );
    const fingerprint = partitionFingerprintWithFactCanonicals(stable, factCanonicals);
    const digest = this.residentDigests.get(partitionId);
    if (!digest) throw new Error('generation-unchanged-missing-digest');
    this.pendingGenerationMembers.set(partitionId, {
      digest,
      source: stable,
      fingerprint,
      stabilityDigest: observationStabilityDigest(stable, canonical),
      partitionId,
      unchanged: true,
    });
  }

  async flushOpenProviderGenerationToWire(): Promise<void> {
    if (!this.activeGenerationId || !this.activeGenerationScope) return;
    if (this.buildMembershipBatch) {
      this.diagExclusive('membershipMs', () => {
        this.enqueueCurrentScopeMembership();
      });
      // Local resident promotion only. Commit evidence waits for membership ACK.
      this.diagExclusive('residentStateMutationMs', () => {
        this.applyLocalProviderGenerationCommit();
      });
      return;
    }
    await this.diagExclusiveAsync('generationTransitionMs', async () => {
      const generationId = this.activeGenerationId!;
      const members = [...this.pendingGenerationMembers.values()]
        .map((pending) => ({ partitionId: pending.partitionId, digest: pending.digest }))
        .sort((left, right) => left.partitionId.localeCompare(right.partitionId));
      const body = encodeGenerationCommit(generationId, members);
      const record = this.journal.append(GEN_COMMIT, body);
      await this.acquireTransportCredit(body.byteLength);
      await this.writeFrame(GEN_COMMIT, body);
      this.noteTransportSend(record.payloadDigest, body.byteLength);
      await this.drainTransportWindow('scope');
    });
    this.diagExclusive('residentStateMutationMs', () => {
      this.applyLocalProviderGenerationCommit();
    });
    // GEN_COMMIT ACK is not BUILD_FINALIZE; keep evidence pending until finalize.
  }

  private applyLocalProviderGenerationCommit(): void {
    if (!this.activeGenerationId || !this.activeGenerationScope) {
      throw new Error('generation-inactive');
    }
    const scopeKey = this.activeGenerationScope;
    const committedMembers: Array<{ partitionId: string; digest: string }> = [];
    for (const pending of this.pendingGenerationMembers.values()) {
      committedMembers.push({ partitionId: pending.partitionId, digest: pending.digest });
    }
    for (const pending of [...this.pendingGenerationMembers.values()].sort((left, right) =>
      left.partitionId.localeCompare(right.partitionId)
    )) {
      this.residentDigests.set(pending.partitionId, pending.digest);
      this.residentFingerprints.set(pending.partitionId, pending.fingerprint);
      const pendingWarm = this.pendingCompactWarmKeys.get(pending.partitionId);
      if (pendingWarm !== undefined) {
        this.residentCompactWarmKeys.set(pending.partitionId, pendingWarm);
      }
      this.journal.append(
        FINGERPRINT,
        Buffer.concat([text(pending.partitionId), text(pending.fingerprint)])
      );
      this.rememberObservation(pending.partitionId, pending.source, pending.stabilityDigest);
      if (!pending.unchanged) {
        this.encodedPartitions += 1;
        this.encodedIds.push(pending.partitionId);
        if (pending.nativeCommitConsumers !== undefined && pending.nativeCommitConsumers > 0) {
          const providerId = pending.source.manifest.id;
          this.pendingNativeProviderCommitEvidence.set(
            providerId,
            (this.pendingNativeProviderCommitEvidence.get(providerId) ?? 0) +
              pending.nativeCommitConsumers
          );
          if (providerId === 'workspai.graph.provider.repository-files') {
            this.pendingNativeCommitEvidence += pending.nativeCommitConsumers;
          }
        }
      }
    }
    this.scopeMembers.set(scopeKey, new Set(committedMembers.map((member) => member.partitionId)));
    this.scopeGenerationDigests.set(scopeKey, scopeGenerationDigest(committedMembers));
    this.pendingGenerationMembers.clear();
    this.pendingCompactWarmKeys.clear();
    this.activeGenerationId = undefined;
    this.activeGenerationScope = undefined;
  }

  private promotePendingNativeCommitEvidence(): void {
    for (const [providerId, count] of this.pendingNativeProviderCommitEvidence) {
      noteNativeSourceEdges('committed', providerId, count);
    }
    if (this.pendingNativeCommitEvidence > 0)
      noteSourceFileNativeCommitted(this.pendingNativeCommitEvidence);
    this.pendingNativeCommitEvidence = 0;
    this.pendingNativeProviderCommitEvidence.clear();
  }

  async commitProviderGeneration(): Promise<void> {
    await this.flushOpenProviderGenerationToWire();
  }

  async abortProviderGeneration(): Promise<void> {
    if (!this.activeGenerationId) return;
    const body = encodeGenerationCommit(this.activeGenerationId);
    const record = this.journal.append(GEN_ABORT, body);
    await this.acquireTransportCredit(body.byteLength);
    await this.writeFrame(GEN_ABORT, body);
    this.noteTransportSend(record.payloadDigest, body.byteLength);
    await this.drainTransportWindow('scope');
    this.pendingGenerationMembers.clear();
    this.pendingCompactWarmKeys.clear();
    this.activeGenerationId = undefined;
    this.activeGenerationScope = undefined;
    // Open generation aborted before membership/GEN_COMMIT ACK: drop staged evidence.
  }

  private async stopChild(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await killChildAndWait(this.child);
    try {
      this.journal.close();
    } catch {
      return;
    }
  }

  killNow(): void {
    if (this.closed) return;
    this.child.kill('SIGKILL');
  }

  async shutdown(): Promise<void> {
    await this.stopChild();
    this.releaseOwnership();
  }

  async destroy(): Promise<void> {
    await this.stopChild();
    rmSync(this.directory, { recursive: true, force: true });
  }

  async commit(
    request: GraphCompositionRequest = this.request,
    evaluatedAt = this.evaluatedAt,
    assertNotCancelled?: () => void
  ): Promise<PartitionCommitStats> {
    const headerClock = this.contentEvaluatedAt.length > 0 ? this.contentEvaluatedAt : evaluatedAt;
    const header = headerPayload(
      request,
      semanticDigests(request),
      headerClock,
      join(this.directory, 'content.json'),
      this.packedPath
    );
    await this.flushOpenProviderGenerationToWire();
    if (this.buildMembershipBatch) {
      await this.flushBuildMembershipTableToWire();
    }
    await this.drainTransportWindow('prepare');
    assertNotCancelled?.();
    this.journal.append(BUILD_PREPARE, header);
    this.journal.flushGroupFsync();
    await this.writeFrame(BUILD_PREPARE, header);
    const { response, quality, stats, meta } = await this.readCommitResponseFrames();
    if (response.byteLength !== 248 || response.readUInt32LE(0) !== 0) {
      throw new Error('session-commit');
    }
    if (quality.subarray(0, 4).toString('ascii') !== 'WQRY') throw new Error('session-quality');
    if (stats.subarray(0, 4).toString('ascii') !== 'WSES' || stats.byteLength < 24) {
      throw new Error('session-stats');
    }
    if (stats.byteLength >= 32) {
      recordRustWalWriteMs(stats.readUInt32LE(24));
      recordRustWalFsyncMs(stats.readUInt32LE(28));
    }
    const recomputed = stats.readUInt32LE(4) === 1;
    const factDigest = response.subarray(8, 72).toString('ascii');
    const contentDigest = response.subarray(72, 136).toString('ascii');
    const packedDigest = quality.subarray(4 + 48, 4 + 48 + 64).toString('ascii');
    let published;
    try {
      published = publishNativeSnapshot(this.packedPath, {
        factDigest,
        contentDigest,
        factCount: Number(response.readBigUInt64LE(136)),
        nodeCount: Number(response.readBigUInt64LE(144)),
        edgeCount: Number(response.readBigUInt64LE(152)),
        decisionCount: response.readUInt32LE(236),
        unresolvedCount: response.readUInt32LE(240),
      });
      if (published.packedDigest !== packedDigest) throw new Error('packed-digest');
    } catch (error) {
      await this.abortBuild();
      throw error;
    }
    assertNotCancelled?.();
    const finalizeBody = Buffer.alloc(0);
    if (recomputed) {
      this.contentEvaluatedAt = evaluatedAt;
      this.journal.append(CONTENT_CLOCK, text(evaluatedAt));
    }
    const finalizeRecord = this.journal.append(BUILD_FINALIZE, finalizeBody);
    this.journal.flushGroupFsync();
    await this.acquireTransportCredit(finalizeBody.byteLength);
    await this.writeFrame(BUILD_FINALIZE, finalizeBody);
    this.noteTransportSend(finalizeRecord.payloadDigest, finalizeBody.byteLength);
    await this.readAck(finalizeRecord.payloadDigest);
    // FINALIZE ACK is the durable commit point for this build's Node maps and
    // native source.file commit-coverage evidence.
    this.promotePendingNativeCommitEvidence();
    this.clearBuildCommittedBackup();
    try {
      await this.maybeMaintainJournalAfterCommit();
    } catch {
      // Maintenance runs after durable FINALIZE. Failure must not roll back the
      // committed build. Handle recovery is attempted inside maintenance; if it
      // remains closed, beginBuild will reopen or fail closed.
    }
    const qualityParsed = parseQuality(quality);
    return {
      recomputed,
      contentEvaluatedAt: this.contentEvaluatedAt || evaluatedAt,
      reusedPartitions: stats.readUInt32LE(8),
      touchedPartitions: stats.readUInt32LE(12),
      affectedFacts: stats.readUInt32LE(16),
      parsedFacts: stats.readUInt32LE(20),
      factDigest,
      contentDigest,
      packedDigest,
      snapshotId: published.packedDigest,
      partitions: parsePartitionMeta(meta),
      native: {
        facts: responseNumber(response, 136),
        nodes: responseNumber(response, 144),
        edges: responseNumber(response, 152),
        packedBytes: responseNumber(response, 160),
        canonicalBytes: responseNumber(response, 168),
        spillBytes: responseNumber(response, 176),
        retainedCanonicalBytes: responseNumber(response, 184),
        rustRssBytes: responseNumber(response, 192),
        rssKnown: response.readUInt32LE(232) === 1,
        ingestMs: responseNumber(response, 200),
        digestMs: responseNumber(response, 208),
        edgeMs: responseNumber(response, 216),
        publishMs: responseNumber(response, 224),
        decisions: response.readUInt32LE(236),
        unresolved: response.readUInt32LE(240),
        quality: qualityParsed,
      },
    };
  }

  /**
   * Restart the Rust child from the synced journal. The Node object stays
   * alive. This does not discover a journal after the Node process itself exits.
   */
  async restartFromDurableJournal(): Promise<void> {
    // Reopening repairs torn tails and binds the append position and chain to
    // the verified prefix. Resume and compaction already use a fresh handle.
    this.journal.endGroupFsyncDeferral();
    this.journal.close();
    this.journalReplayUsable = false;
    this.journal = ReplayJournal.reopen(this.directory, this.journal.sessionId);
    await this.replayDurableJournalFromWire();
  }

  private captureLocalStateBackup() {
    return snapshotReplayStateMaps(this.replayStateTarget());
  }

  private replayStateTarget() {
    const session = this;
    return {
      residentDigests: this.residentDigests,
      residentFingerprints: this.residentFingerprints,
      scopeGenerationDigests: this.scopeGenerationDigests,
      scopeMembers: this.scopeMembers,
      observations: this.observations,
      get contentEvaluatedAt() {
        return session.contentEvaluatedAt;
      },
      set contentEvaluatedAt(value: string) {
        session.contentEvaluatedAt = value;
      },
      pendingGenerationMembers: this.pendingGenerationMembers,
      get activeGenerationScope() {
        return session.activeGenerationScope;
      },
      set activeGenerationScope(value: string | undefined) {
        session.activeGenerationScope = value;
      },
      get activeGenerationId() {
        return session.activeGenerationId;
      },
      set activeGenerationId(value: string | undefined) {
        session.activeGenerationId = value;
      },
    };
  }

  private spawnReplayChild(): void {
    const binary = requireVerifiedComposeBinary();
    this.child = spawnResidentComposeChild(binary.path, this.directory);
    this.child.stdin.on('error', () => undefined);
    this.rustDiagnosticStderr = '';
    this.buildSequence = 0;
    this.attachComposeDiagnosticStderr(this.child);
    this.frames = new FrameReader(this.child.stdout);
    this.childExit = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    this.seq = 0;
    this.transportInflight.length = 0;
    this.transportInflightBytes = 0;
  }

  private async abortReplayChild(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      await killChildAndWait(this.child);
    }
    this.transportInflight.length = 0;
    this.transportInflightBytes = 0;
    this.replayTransaction = undefined;
  }

  private async replayDurableJournalFromWire(): Promise<void> {
    const backup = this.captureLocalStateBackup();
    this.replayTransaction = new ReplayTransactionController();
    await killChildAndWait(this.child);
    this.spawnReplayChild();
    try {
      // Node journal.rjnl is the recovery source of truth. Rust partition.rwal
      // must not grow by re-appending replayed UPSERTs.
      await this.writeReplayBoundary(REPLAY_BEGIN);
      await replayJournalRecords(
        this.journal.path,
        this.journal.sessionId,
        { requireFinish: false },
        async (record) => this.replayJournalRecord(record)
      );
      await this.drainTransportWindow();
      if (this.replayTransaction.hasOpenDraft()) {
        await this.discardIncompleteBuildAfterReplay();
        this.replayTransaction.discardDraft();
      }
      if (this.replayTransaction.hasOpenDraft()) {
        throw new Error('journal-replay-open-draft');
      }
      // Publish committed Node state only after a complete, draft-free replay.
      // REPLAY_END (WAL checkpoint) is allowed only after that publish succeeds.
      this.replayTransaction.publishToSession(this.replayStateTarget());
      await this.writeReplayBoundary(REPLAY_END);
      this.journalReplayUsable = true;
    } catch (error) {
      restoreReplayStateMaps(this.replayStateTarget(), backup);
      this.journalReplayUsable = false;
      await this.abortReplayChild();
      throw error instanceof Error ? error : new Error('journal-replay-failed');
    } finally {
      this.replayTransaction = undefined;
    }
  }

  private async writeReplayBoundary(kind: typeof REPLAY_BEGIN | typeof REPLAY_END): Promise<void> {
    const body = Buffer.alloc(0);
    await this.writeFrame(kind, body);
    await this.readAck(createHash('sha256').update(body).digest('hex'));
  }

  private async replayJournalRecord(record: ReplayFrame): Promise<void> {
    if (record.kind === BUILD_BEGIN) this.buildSequence += 1;
    if (
      record.kind === FINGERPRINT ||
      record.kind === CONTENT_CLOCK ||
      record.kind === OBSERVATION
    ) {
      this.noteReplayed(record.kind, record.payload, record.payloadDigest);
      return;
    }
    if (!replayableSessionWireKind(record.kind)) {
      return;
    }
    await this.replayJournalWireRecord(record.kind, record.payload, record.payloadDigest);
  }

  private rebuildLocalMetadataFromJournal(): void {
    const controller = new ReplayTransactionController();
    const records = readReplayJournal(readFileSync(this.journal.path), this.journal.sessionId, {
      requireFinish: false,
    });
    for (const record of records) {
      if (record.kind === 255) break;
      if (record.kind === TRANSPORT_FLUSH) continue;
      this.applyReplayRecordToController(
        controller,
        record.kind,
        record.payload,
        record.payloadDigest
      );
    }
    if (controller.hasOpenDraft()) controller.discardDraft();
    controller.publishToSession(this.replayStateTarget());
    // Warm keys are resident-only; journal rebuild cannot prove input identity.
    this.residentCompactWarmKeys.clear();
  }

  /**
   * Leave the journal directory in place and drop this process's child.
   * A later process may resume it when the recorded owner is not alive.
   */
  async abandon(): Promise<string> {
    const directory = this.directory;
    await this.stopChild();
    return directory;
  }

  async abort(): Promise<void> {
    await this.drainTransportWindow();
    const body = Buffer.alloc(0);
    const record = this.journal.append(ABORT, body);
    await this.writeFrame(ABORT, body);
    await this.readAck(record.payloadDigest);
  }

  transportStats() {
    const elapsed = Math.max(
      1,
      this.transportStartedAt === 0 ? 1 : Date.now() - this.transportStartedAt
    );
    return {
      blockedMs: this.transportBlockedMs,
      creditBlockedMs: this.transportBlockedMs,
      scopeDrainMs: this.transportScopeDrainMs,
      prepareDrainMs: this.transportPrepareDrainMs,
      ackLatencyMs:
        this.transportAckCount === 0 ? 0 : this.transportAckLatencyMs / this.transportAckCount,
      ackCount: this.transportAckCount,
      peakBytesInFlight: this.transportPeakBytes,
      sentBytes: this.transportSentBytes,
      throughputBytesPerSec: (this.transportSentBytes * 1000) / elapsed,
    };
  }

  async close(): Promise<void> {
    if (!this.closed) {
      try {
        this.journal.finish();
      } catch {
        // A restarted session may already have a finished journal.
      }
    }
    await this.destroy();
  }

  private async readCommitResponseFrames(): Promise<{
    readonly response: Buffer;
    readonly quality: Buffer;
    readonly stats: Buffer;
    readonly meta: Buffer;
  }> {
    const response = await this.readResponseFrame();
    const quality = await this.readResponseFrame();
    const stats = await this.readResponseFrame();
    const meta = await this.readResponseFrame();
    return { response, quality, stats, meta };
  }

  private async replayJournalWireRecord(
    kind: number,
    payload: Buffer,
    payloadDigest: string
  ): Promise<void> {
    if (kind === TRANSPORT_FLUSH) {
      await this.sendTransportFlush();
      return;
    }
    if (this.replayNeedsTransportBarrier(kind)) {
      await this.drainTransportWindow();
    }
    if (kind === COMMIT || kind === BUILD_PREPARE) {
      await this.writeFrame(kind, payload);
      await this.readCommitResponseFrames();
      this.noteReplayed(kind, payload, payloadDigest);
      return;
    }
    if (kind === BEGIN) {
      await this.writeFrame(kind, payload);
      await this.readAck(payloadDigest);
      this.noteReplayed(kind, payload, payloadDigest);
      return;
    }
    if (this.replayUsesTransportInflight(kind)) {
      await this.acquireTransportCredit(payload.byteLength);
      await this.writeFrame(kind, payload);
      this.noteTransportSend(payloadDigest, payload.byteLength, {
        kind,
        payload,
        payloadDigest,
      });
      if (this.replayNeedsImmediateAckAfterSend(kind)) {
        await this.readAck(payloadDigest);
      }
      return;
    }
    await this.writeFrame(kind, payload);
    await this.readAck(payloadDigest);
    this.noteReplayed(kind, payload, payloadDigest);
  }

  private replayNeedsTransportBarrier(kind: number): boolean {
    return (
      kind === REMOVE ||
      kind === COMMIT ||
      kind === BUILD_BEGIN ||
      kind === BUILD_ABORT ||
      kind === BUILD_PREPARE ||
      kind === BUILD_FINALIZE ||
      kind === BUILD_MEMBERSHIP ||
      kind === GEN_BEGIN ||
      kind === GEN_REMOVE ||
      kind === GEN_COMMIT ||
      kind === GEN_ABORT ||
      kind === ABORT
    );
  }

  private replayUsesTransportInflight(kind: number): boolean {
    return (
      kind === UPSERT ||
      kind === REMOVE ||
      kind === GEN_UPSERT ||
      kind === GEN_BEGIN ||
      kind === GEN_COMMIT ||
      kind === GEN_ABORT ||
      kind === GEN_REMOVE ||
      kind === BUILD_BEGIN ||
      kind === BUILD_ABORT ||
      kind === BUILD_FINALIZE ||
      kind === BUILD_MEMBERSHIP ||
      kind === ABORT
    );
  }

  private replayNeedsImmediateAckAfterSend(kind: number): boolean {
    return (
      kind === REMOVE ||
      kind === GEN_REMOVE ||
      kind === GEN_COMMIT ||
      kind === GEN_ABORT ||
      kind === BUILD_BEGIN ||
      kind === BUILD_ABORT ||
      kind === BUILD_FINALIZE ||
      kind === BUILD_MEMBERSHIP ||
      kind === ABORT
    );
  }

  private applyReplayedBuildMembership(payload: Buffer): void {
    const scopes = decodeBuildMembershipTable(payload);
    if (this.replayTransaction) {
      this.replayTransaction.applyBuildMembership(
        scopes.map((scope) => ({ scopeKey: scope.scopeKey, members: scope.members }))
      );
      return;
    }
    for (const scope of scopes) {
      const ordered = [...scope.members].sort((left, right) =>
        left.partitionId.localeCompare(right.partitionId)
      );
      for (const member of ordered) {
        const pending = this.pendingGenerationMembers.get(member.partitionId);
        if (pending && pending.digest !== member.digest) {
          throw new Error('journal-corrupt');
        }
      }
      for (const member of ordered) {
        this.residentDigests.set(member.partitionId, member.digest);
      }
      this.scopeMembers.set(scope.scopeKey, new Set(ordered.map((member) => member.partitionId)));
      this.scopeGenerationDigests.set(scope.scopeKey, scopeGenerationDigest(ordered));
    }
    this.pendingGenerationMembers.clear();
    this.activeGenerationId = undefined;
    this.activeGenerationScope = undefined;
  }

  private async discardIncompleteBuildAfterReplay(): Promise<void> {
    if (!journalBuildNeedsAbortAfterReplay(this.directory, this.journal.sessionId)) return;
    const body = Buffer.alloc(0);
    const digest = createHash('sha256').update(body).digest('hex');
    await this.drainTransportWindow();
    await this.acquireTransportCredit(body.byteLength);
    await this.writeFrame(BUILD_ABORT, body);
    this.noteTransportSend(digest, body.byteLength);
    await this.readAck(digest);
  }

  private applyReplayRecordToController(
    controller: ReplayTransactionController,
    kind: number,
    payload: Buffer,
    digest: string
  ): void {
    if (kind === BUILD_BEGIN) {
      controller.openDraft();
      return;
    }
    if (kind === BUILD_ABORT) {
      controller.discardDraft();
      return;
    }
    if (kind === BUILD_PREPARE) {
      controller.markPrepared();
      return;
    }
    if (kind === BUILD_FINALIZE || kind === COMMIT) {
      controller.commitDraft();
      return;
    }
    if (kind === UPSERT) {
      if (isPartitionUpsertMagic(payload)) {
        const id = readPrefixedString(payload.subarray(4));
        if (id) {
          controller.mutationTarget().residentDigests.set(id, digest);
          const semantic = semanticDigestFromUpsert(payload);
          if (semantic?.digest) {
            controller.mutationTarget().residentFingerprints.set(semantic.id, semantic.digest);
          }
        }
      }
      return;
    }
    if (kind === FINGERPRINT) {
      const id = readPrefixedStringAt(payload, 0);
      const fingerprint = id ? readPrefixedStringAt(payload, id.next) : undefined;
      if (id && fingerprint) {
        controller.mutationTarget().residentFingerprints.set(id.value, fingerprint.value);
      }
      return;
    }
    if (kind === CONTENT_CLOCK) {
      const time = readPrefixedString(payload);
      if (time) controller.mutationTarget().contentEvaluatedAt = time;
      return;
    }
    if (kind === OBSERVATION) {
      const id = readPrefixedStringAt(payload, 0);
      const inputDigest = id ? readPrefixedStringAt(payload, id.next) : undefined;
      const third = inputDigest ? readPrefixedStringAt(payload, inputDigest.next) : undefined;
      if (!id || !inputDigest || !third) throw new Error('journal-corrupt');
      let stabilityDigest = inputDigest.value;
      let bodyOffset = inputDigest.next;
      if (!third.value.startsWith('[')) {
        stabilityDigest = third.value;
        bodyOffset = third.next;
      }
      const body = readPrefixedStringAt(payload, bodyOffset);
      if (!body) throw new Error('journal-corrupt');
      const parsed: unknown = JSON.parse(body.value);
      if (!Array.isArray(parsed)) throw new Error('journal-corrupt');
      const times = new Map<string, { readonly time: string; readonly origin: string }>();
      for (const entry of parsed) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 3 ||
          typeof entry[0] !== 'string' ||
          typeof entry[1] !== 'string' ||
          typeof entry[2] !== 'string' ||
          !OBSERVATION_ORIGINS.has(entry[2])
        ) {
          throw new Error('journal-corrupt');
        }
        times.set(entry[0], { time: entry[1], origin: entry[2] });
      }
      controller.mutationTarget().observations.set(id.value, {
        inputDigest: inputDigest.value,
        stabilityDigest,
        times,
      });
      return;
    }
    if (kind === REMOVE) {
      const id = readPrefixedString(payload);
      if (id) controller.removePartition(id);
      return;
    }
    if (kind === GEN_BEGIN) {
      controller.clearPendingGeneration();
      const generationId = readPrefixedStringAt(payload, 5);
      controller.activeGenerationScope = parseGenerationBeginScope(payload);
      void generationId;
      return;
    }
    if (kind === GEN_UPSERT && isPartitionUpsertMagic(payload)) {
      const id = readPrefixedString(payload.subarray(4));
      if (id) controller.setPendingMember(id, digest);
      return;
    }
    if (kind === GEN_COMMIT) {
      controller.applyGenerationCommit(
        controller.activeGenerationScope,
        decodeGenerationCommitMembers(payload)
      );
      return;
    }
    if (kind === GEN_ABORT) {
      controller.clearPendingGeneration();
      return;
    }
    if (kind === BUILD_MEMBERSHIP) {
      const scopes = decodeBuildMembershipTable(payload);
      controller.applyBuildMembership(
        scopes.map((scope) => ({
          scopeKey: scope.scopeKey,
          members: scope.members,
        }))
      );
    }
  }

  private noteReplayed(kind: number, payload: Buffer, digest: string): void {
    if (this.replayTransaction) {
      this.applyReplayRecordToController(this.replayTransaction, kind, payload, digest);
      return;
    }
    if (kind === UPSERT && isPartitionUpsertMagic(payload)) {
      const id = readPrefixedString(payload.subarray(4));
      if (id) this.residentDigests.set(id, digest);
      const semantic = semanticDigestFromUpsert(payload);
      if (semantic?.digest) this.residentFingerprints.set(semantic.id, semantic.digest);
      return;
    }
    if (kind === FINGERPRINT) {
      const id = readPrefixedStringAt(payload, 0);
      const fingerprint = id ? readPrefixedStringAt(payload, id.next) : undefined;
      if (id && fingerprint) this.residentFingerprints.set(id.value, fingerprint.value);
      return;
    }
    if (kind === CONTENT_CLOCK) {
      const time = readPrefixedString(payload);
      if (time) this.contentEvaluatedAt = time;
      return;
    }
    if (kind === OBSERVATION) {
      const id = readPrefixedStringAt(payload, 0);
      const inputDigest = id ? readPrefixedStringAt(payload, id.next) : undefined;
      const third = inputDigest ? readPrefixedStringAt(payload, inputDigest.next) : undefined;
      if (!id || !inputDigest || !third) throw new Error('journal-corrupt');
      let stabilityDigest = inputDigest.value;
      let bodyOffset = inputDigest.next;
      if (!third.value.startsWith('[')) {
        stabilityDigest = third.value;
        bodyOffset = third.next;
      }
      const body = readPrefixedStringAt(payload, bodyOffset);
      if (!body) throw new Error('journal-corrupt');
      const parsed: unknown = JSON.parse(body.value);
      if (!Array.isArray(parsed)) throw new Error('journal-corrupt');
      const times = new Map<string, { readonly time: string; readonly origin: string }>();
      for (const entry of parsed) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 3 ||
          typeof entry[0] !== 'string' ||
          typeof entry[1] !== 'string' ||
          typeof entry[2] !== 'string' ||
          !OBSERVATION_ORIGINS.has(entry[2])
        ) {
          throw new Error('journal-corrupt');
        }
        times.set(entry[0], { time: entry[1], origin: entry[2] });
      }
      this.observations.set(id.value, {
        inputDigest: inputDigest.value,
        stabilityDigest,
        times,
      });
      return;
    }
    if (kind === REMOVE) {
      const id = readPrefixedString(payload);
      if (id) {
        this.residentDigests.delete(id);
        this.residentFingerprints.delete(id);
        this.residentCompactWarmKeys.delete(id);
        this.observations.delete(id);
      }
      return;
    }
    if (kind === GEN_BEGIN) {
      this.pendingGenerationMembers.clear();
      const generationId = readPrefixedStringAt(payload, 5);
      this.activeGenerationId = generationId?.value;
      this.activeGenerationScope = parseGenerationBeginScope(payload);
      return;
    }
    if (kind === GEN_UPSERT && isPartitionUpsertMagic(payload)) {
      const id = readPrefixedString(payload.subarray(4));
      if (id) {
        this.pendingGenerationMembers.set(id, {
          digest,
          partitionId: id,
          source: { manifest: { id: '', version: '' }, batch: { facts: [] } } as never,
          fingerprint: '',
          stabilityDigest: '',
          unchanged: false,
        });
      }
      return;
    }
    if (kind === GEN_COMMIT) {
      const scopeKey = this.activeGenerationScope;
      const committedMembers: Array<{ partitionId: string; digest: string }> = [];
      for (const [partitionId, pending] of this.pendingGenerationMembers) {
        this.residentDigests.set(partitionId, pending.digest);
        committedMembers.push({ partitionId, digest: pending.digest });
      }
      if (scopeKey && committedMembers.length > 0) {
        this.scopeGenerationDigests.set(scopeKey, scopeGenerationDigest(committedMembers));
      }
      this.pendingGenerationMembers.clear();
      this.activeGenerationId = undefined;
      this.activeGenerationScope = undefined;
      return;
    }
    if (kind === GEN_ABORT) {
      this.pendingGenerationMembers.clear();
      this.activeGenerationId = undefined;
      this.activeGenerationScope = undefined;
    }
    if (kind === BUILD_MEMBERSHIP) {
      this.applyReplayedBuildMembership(payload);
    }
  }

  private applyTrustedObservation(
    partitionId: string,
    source: GraphCompositionRequest['sources'][number],
    _buildClock: string,
    _canonical: (fact: GraphWorkspaceFact) => string
  ): GraphCompositionRequest['sources'][number] {
    const started = performance.now();
    const finishTiming = (): void => {
      if (!this.composeDiagnosticEnabled) {
        recordTrustedObservationMs(performance.now() - started);
      }
    };
    const stored = this.observations.get(partitionId);
    const digest = aggregateInputDigest(source.batch.inputs);
    if (!stored || stored.inputDigest !== digest) {
      finishTiming();
      return source;
    }
    let rewritten = false;
    const observationOrigins = observationOriginsForSource(source);
    const facts = source.batch.facts.map((fact) => {
      const trusted = stored.times.get(fact.factId);
      const incomingOrigin = observationOrigins.get(fact.factId) ?? 'unset';
      if (
        trusted?.origin === 'build-clock' &&
        incomingOrigin === 'build-clock' &&
        fact.observedAt !== trusted.time
      ) {
        rewritten = true;
        return { ...fact, observedAt: trusted.time };
      }
      return fact;
    });
    if (!rewritten) {
      finishTiming();
      return source;
    }
    finishTiming();
    return { ...source, batch: { ...source.batch, facts } };
  }

  private diagExclusive<T>(key: keyof NativeComposeDiagnosticNodeBuckets, run: () => T): T {
    if (!this.composeDiagnosticBuild) return run();
    return this.composeDiagnosticBuild.timeExclusive(key, run);
  }

  private async diagExclusiveAsync<T>(
    key: keyof NativeComposeDiagnosticNodeBuckets,
    run: () => Promise<T>
  ): Promise<T> {
    if (!this.composeDiagnosticBuild) return run();
    return this.composeDiagnosticBuild.timeExclusiveAsync(key, run);
  }

  diagOrchestrationAsync<T>(
    key: keyof import('./native-compose-diagnostic.js').NativeComposeDiagnosticOrchestrationBuckets,
    run: () => Promise<T>
  ): Promise<T> {
    if (!this.composeDiagnosticBuild) return run();
    return this.composeDiagnosticBuild.timeOrchestrationAsync(key, run);
  }

  noteDiagnosticProviderYield(
    providerId: string,
    batch: GraphCompositionRequest['sources'][number]['batch'],
    partitionCount: number,
    factCount: number
  ): void {
    if (!this.composeDiagnosticBuild) return;
    const inputs = providerBatchInputStats(batch);
    this.composeDiagnosticBuild.noteProviderYieldBatch({
      providerId,
      partitionCount,
      factCount,
      inputOccurrences: inputs.inputOccurrences,
      reportedInputBytes: inputs.reportedInputBytes,
    });
    this.composeDiagnosticBuild.noteProviderYieldCompleted(providerId);
  }

  addDiagnosticOrchestrationMs(
    key: keyof import('./native-compose-diagnostic.js').NativeComposeDiagnosticOrchestrationBuckets,
    ms: number
  ): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    if (this.composeDiagnosticBuild) {
      this.composeDiagnosticBuild.addOrchestrationMs(key, ms);
      return;
    }
    this.pendingOrchestrationMs[key] = (this.pendingOrchestrationMs[key] ?? 0) + ms;
  }

  private rememberObservation(
    partitionId: string,
    source: GraphCompositionRequest['sources'][number],
    stabilityDigest: string
  ): void {
    const inputDigest = aggregateInputDigest(source.batch.inputs);
    const observationOrigins = observationOriginsForSource(source);
    const times = new Map(
      source.batch.facts.map((fact) => [
        fact.factId,
        {
          time: fact.observedAt,
          origin: observationOrigins.get(fact.factId) ?? 'unset',
        },
      ])
    );
    this.observations.set(partitionId, { inputDigest, stabilityDigest, times });
    this.journal.append(
      OBSERVATION,
      Buffer.concat([
        text(partitionId),
        text(inputDigest),
        text(stabilityDigest),
        text(
          JSON.stringify(
            [...times].map(([factId, observation]) => [
              factId,
              observation.time,
              observation.origin,
            ])
          )
        ),
      ])
    );
  }

  private async sendTransportFlush(): Promise<void> {
    await this.writeFrame(TRANSPORT_FLUSH, Buffer.alloc(0), { countAsControl: false });
    this.buildTransportFlushFrameCount += 1;
  }

  private async acquireTransportCredit(bytes: number): Promise<void> {
    while (
      this.transportInflight.length > 0 &&
      (this.transportInflight.length >= TRANSPORT_WINDOW_PARTITIONS ||
        this.transportInflightBytes + bytes > TRANSPORT_WINDOW_BYTES)
    ) {
      const blockedAt = performance.now();
      if (this.transportInflight.length % TRANSPORT_ACK_BATCH_LIMIT !== 0) {
        await this.sendTransportFlush();
      }
      await this.takeTransportAck();
      const blocked = performance.now() - blockedAt;
      this.transportBlockedMs += blocked;
      this.buildTransportBlockedMs += blocked;
    }
  }

  private noteTransportSend(
    digest: string,
    bytes: number,
    replay?: { kind: number; payload: Buffer; payloadDigest: string },
    nativeIngestConsumers?: number,
    nativeProviderId?: string
  ): void {
    if (this.transportStartedAt === 0) this.transportStartedAt = Date.now();
    this.transportInflight.push({
      digest,
      bytes,
      sentAt: performance.now(),
      replay,
      ...(nativeProviderId ? { nativeProviderId } : {}),
      ...(nativeIngestConsumers !== undefined && nativeIngestConsumers > 0
        ? { nativeIngestConsumers }
        : {}),
    });
    if (nativeIngestConsumers !== undefined && nativeIngestConsumers > 0) {
      if (nativeProviderId) noteNativeSourceEdges('sent', nativeProviderId, nativeIngestConsumers);
      if (!nativeProviderId || nativeProviderId === 'workspai.graph.provider.repository-files')
        noteSourceFileNativeSent(nativeIngestConsumers);
    }
    this.transportInflightBytes += bytes;
    this.transportPeakBytes = Math.max(this.transportPeakBytes, this.transportInflightBytes);
    this.transportSentBytes += bytes;
    this.buildTransportSentBytes += bytes;
    this.buildTransportPeakBytes = Math.max(
      this.buildTransportPeakBytes,
      this.transportInflightBytes
    );
  }

  private async takeTransportAck(): Promise<void> {
    const head = this.transportInflight[0];
    if (!head) return;
    const started = performance.now();
    await this.readAck(head.digest);
    recordAckWaitMs(performance.now() - started);
  }

  private async drainTransportWindow(reason: 'scope' | 'prepare' = 'scope'): Promise<void> {
    if (this.transportInflight.length === 0) return;
    const startedAt = performance.now();
    await this.sendTransportFlush();
    while (this.transportInflight.length > 0) {
      const ackStarted = performance.now();
      await this.readAck(this.transportInflight[0]!.digest);
      recordAckWaitMs(performance.now() - ackStarted);
    }
    const elapsed = performance.now() - startedAt;
    if (reason === 'prepare') {
      this.transportPrepareDrainMs += elapsed;
      this.buildTransportPrepareDrainMs += elapsed;
    } else {
      this.transportScopeDrainMs += elapsed;
      this.buildTransportScopeDrainMs += elapsed;
    }
  }

  private async publishSharedWirePayload(
    prepared: SharedWirePayload,
    options?: { readonly nativeIngestConsumers?: number; readonly nativeProviderId?: string }
  ): Promise<void> {
    const nativeIngest = options?.nativeIngestConsumers;
    if (this.composeDiagnosticBuild) {
      this.composeDiagnosticBuild.timeExclusive('spillJournalMs', () => {
        this.journal.appendPrepared(prepared);
      });
      await this.composeDiagnosticBuild.timeExclusiveAsync('wireAckMs', async () => {
        await this.acquireTransportCredit(prepared.byteLength);
        await this.writeEncodedFrame(prepared);
        this.noteTransportSend(
          prepared.payloadDigest,
          prepared.byteLength,
          undefined,
          nativeIngest,
          options?.nativeProviderId
        );
      });
      return;
    }
    this.journal.appendPrepared(prepared);
    await this.acquireTransportCredit(prepared.byteLength);
    await this.writeEncodedFrame(prepared);
    this.noteTransportSend(
      prepared.payloadDigest,
      prepared.byteLength,
      undefined,
      nativeIngest,
      options?.nativeProviderId
    );
  }

  private writeFrame(
    kind: number,
    payload: Buffer,
    options?: { readonly countAsControl?: boolean }
  ): Promise<void> {
    const encoded = frame(kind, payload);
    this.noteBuildWireFrame(kind, payload.byteLength, encoded.byteLength, options);
    return this.writeWireBytes(encoded);
  }

  private writeEncodedFrame(prepared: SharedWirePayload): Promise<void> {
    const parts = sharedWirePayloadParts(prepared);
    this.noteBuildWireFrame(prepared.kind, prepared.byteLength, parts.wireFrame.byteLength);
    return this.writeWireBytes(parts.wireFrame);
  }

  private writeWireBytes(encoded: Buffer): Promise<void> {
    const stdin = this.child.stdin;
    if (stdin.destroyed || !stdin.writable) return Promise.resolve();
    if (process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT === 'epipe') {
      return Promise.reject(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
    }
    const writeChunk = (offset: number): Promise<void> =>
      new Promise((resolve, reject) => {
        if (offset >= encoded.byteLength) {
          resolve();
          return;
        }
        const end = Math.min(offset + TRANSPORT_WRITE_CHUNK, encoded.byteLength);
        const onError = (error: Error): void => {
          stdin.off('drain', onDrain);
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') resolve();
          else reject(error);
        };
        const onDrain = (): void => {
          stdin.off('error', onError);
          writeChunk(end).then(resolve, reject);
        };
        stdin.once('error', onError);
        if (stdin.write(encoded.subarray(offset, end))) {
          stdin.off('error', onError);
          writeChunk(end).then(resolve, reject);
          return;
        }
        stdin.once('drain', onDrain);
      });
    const wireStarted = performance.now();
    return writeChunk(0).then(() => {
      recordHostWireWriteMs(performance.now() - wireStarted);
    });
  }

  private releaseInflight(
    payloadDigest: string,
    options?: { readonly confirmNativeIngest?: boolean }
  ): void {
    const index = this.transportInflight.findIndex((item) => item.digest === payloadDigest);
    if (index < 0) return;
    const [item] = this.transportInflight.splice(index, 1);
    if (!item) return;
    this.transportInflightBytes -= item.bytes;
    const latency = performance.now() - item.sentAt;
    this.transportAckLatencyMs += latency;
    this.transportAckCount += 1;
    this.buildTransportAckLatencyMs += latency;
    this.buildTransportAckCount += 1;
    this.buildAckLatenciesMs.push(latency);
    const confirmNative = options?.confirmNativeIngest !== false;
    if (
      confirmNative &&
      item.nativeIngestConsumers !== undefined &&
      item.nativeIngestConsumers > 0
    ) {
      if (item.nativeProviderId)
        noteNativeSourceEdges('acked', item.nativeProviderId, item.nativeIngestConsumers);
      if (
        !item.nativeProviderId ||
        item.nativeProviderId === 'workspai.graph.provider.repository-files'
      )
        noteSourceFileNativeIngest(item.nativeIngestConsumers);
    }
    if (item.replay) {
      this.noteReplayed(item.replay.kind, item.replay.payload, item.replay.payloadDigest);
    }
  }

  private notePartitionWire(body: Buffer, factCount: number): void {
    const compact =
      body.byteLength >= 4 && body.subarray(0, 4).equals(NATIVE_COMPACT_PARTITION_MAGIC);
    if (compact) {
      this.wireCompactPartitions += 1;
      this.wireCompactFacts += factCount;
      this.wireCompactPayloadBytes += body.byteLength;
      return;
    }
    this.wireLegacyPartitions += 1;
    this.wireLegacyFacts += factCount;
    this.wireLegacyPayloadBytes += body.byteLength;
  }

  private noteSkippedUnchangedPartition(_factCount: number): void {
    this.wireSkippedUnchangedPartitions += 1;
  }

  private noteBuildWireFrame(
    kind: number,
    payloadBytes: number,
    framedBytes: number,
    options?: { readonly countAsControl?: boolean }
  ): void {
    if (kind === GEN_BEGIN) this.buildGenerationCount += 1;
    if (nativeTransportDataFrameKind(kind)) this.buildDataFrameCount += 1;
    else if (kind !== TRANSPORT_FLUSH && options?.countAsControl !== false) {
      this.buildControlFrameCount += 1;
    }
    this.buildPayloadBytes += payloadBytes;
    this.buildFramedBytes += framedBytes;
  }

  private readAck(payloadDigest: string): Promise<void> {
    if (
      process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT === 'reordered-ack' &&
      this.replayTransaction !== undefined
    ) {
      return Promise.reject(new Error('session-seq'));
    }
    return this.readResponseFrame().then((ack) => {
      this.buildAckWireFrameCount += 1;
      const fault = process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT;
      const framed =
        fault === 'truncated-ack' ? ack.subarray(0, Math.min(8, ack.byteLength)) : Buffer.from(ack);
      if (fault === 'reordered-ack' && framed.byteLength >= 10)
        framed.writeUInt32LE(this.seq + 1, 6);
      if (framed[0] !== 0xa3) throw new Error('session-ack');
      if (framed[1] === 2) {
        if (framed.byteLength !== 46 || framed.readUInt32LE(2) !== 3)
          throw new Error('session-stage');
        if (framed.readUInt32LE(6) !== this.seq) throw new Error('session-seq');
        const count = framed.readUInt32LE(10);
        if (!Number.isInteger(count) || count <= 0 || count > this.transportInflight.length) {
          throw new Error('session-batch');
        }
        const digest = framed.subarray(14, 46).toString('hex');
        const tail = this.transportInflight[count - 1];
        if (!tail || tail.digest !== digest) throw new Error('session-digest');
        for (let index = 0; index < count; index += 1) {
          const head = this.transportInflight[0];
          if (!head) throw new Error('session-batch');
          this.releaseInflight(head.digest);
        }
        this.seq += count;
        return;
      }
      if (framed.byteLength !== 42 || framed[1] !== 1) throw new Error('session-ack');
      if (framed.readUInt32LE(2) !== 2) throw new Error('session-stage');
      if (framed.readUInt32LE(6) !== this.seq) throw new Error('session-seq');
      this.seq += 1;
      if (payloadDigest) {
        const digest = framed.subarray(10, 42).toString('hex');
        if (digest !== payloadDigest) throw new Error('session-digest');
      }
      this.releaseInflight(payloadDigest);
    });
  }

  private decodeResponseFrame(body: Buffer): Buffer {
    if (body.subarray(0, 4).toString('ascii') === 'WREJ') {
      const code = body.byteLength >= 8 ? body.readUInt32LE(4) : 0;
      throw new Error(`native-rejection:${code}`);
    }
    return body;
  }

  private readResponseFrame(): Promise<Buffer> {
    if (process.env.WORKSPAI_GRAPH_TRANSPORT_FAULT === 'child-exit') {
      return Promise.reject(new Error('session-exit'));
    }
    // Prefer a readable frame over childExit: reject_session writes WREJ then
    // exits, and racing exit first used to hide the rejection code as session-exit.
    return withTimeout(
      readFrame(this.frames)
        .then((body) => this.decodeResponseFrame(body))
        .catch(async (error) => {
          if (!(error instanceof Error) || error.message !== 'unexpected-eof') throw error;
          const exit = await this.childExit;
          throw new Error(
            `session-exit:code=${exit.code ?? 'unknown'}:signal=${exit.signal ?? 'none'}`
          );
        }),
      'session-timeout'
    );
  }
}

function parsePartitionMeta(frame: Buffer): PartitionCommitStats['partitions'] {
  if (frame.subarray(0, 4).toString('ascii') !== 'WMET') throw new Error('session-meta');
  let at = 4;
  const count = frame.readUInt32LE(at);
  at += 4;
  const partitions = [];
  const readText = (): string => {
    const length = frame.readUInt32LE(at);
    at += 4;
    const value = frame.subarray(at, at + length).toString('utf8');
    at += length;
    return value;
  };
  for (let index = 0; index < count; index += 1) {
    partitions.push({
      partitionId: readText(),
      providerId: readText(),
      sourceIdentity: readText(),
      sourceDigest: readText(),
      metadata: readText(),
    });
  }
  if (at !== frame.byteLength) throw new Error('session-meta');
  return partitions;
}

function responseNumber(response: Buffer, offset: number): number {
  return Number(response.readBigUInt64LE(offset));
}

/**
 * Preserve an authoritative session directory that failed resume. Rename aside
 * for forensics; never delete the durable journal/manifest when recovering.
 * Returns the quarantine path. Throws the original resume error if rename fails
 * so a cold open cannot overwrite unrecovered authority.
 */
export function quarantineFailedResumeSession(directory: string, resumeError: unknown): string {
  const stamp = `${Date.now()}-${process.pid}`;
  const quarantine = `${directory}.corrupt.${stamp}`;
  try {
    renameSync(directory, quarantine);
  } catch {
    throw resumeError instanceof Error ? resumeError : new Error(String(resumeError));
  }
  return quarantine;
}

async function acquireResidentSession(
  poolKey: string,
  sessionKey: string,
  request: GraphCompositionRequest,
  evaluatedAt: string,
  signal: AbortSignal | undefined
): Promise<NativePartitionSession> {
  const current = residentSessions.get(poolKey);
  if (current && !current.session.isClosed() && Date.now() - current.usedAt < RESIDENT_TTL_MS) {
    if (!current.session.isJournalReplayUsable()) throw new Error('journal-replay-failed');
    current.usedAt = Date.now();
    return current.session;
  }
  if (current) {
    forgetResidentSession(poolKey);
    await current.session.shutdown();
  }
  await evictResidentSessions(poolKey);
  const directory = join(partitionJournalRoot(), 'live', sessionKey);
  reapAbandonedJournals(partitionJournalRoot(), new Set([directory]));
  let session: NativePartitionSession;
  if (existsSync(join(directory, 'session.json'))) {
    try {
      session = await NativePartitionSession.resume(directory);
      await session.syncLocalStateFromJournalIfEmpty();
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (reason === 'session-live') throw error;
      quarantineFailedResumeSession(directory, error);
      session = await NativePartitionSession.open(request, evaluatedAt, signal, directory);
    }
  } else {
    session = await NativePartitionSession.open(request, evaluatedAt, signal, directory);
  }
  if (!session.isJournalReplayUsable()) throw new Error('journal-replay-failed');
  // Importing the adapter (including module reloads) must not retain an empty pool.
  if (residentSessions.size === 0) process.once('exit', killResidentSessions);
  residentSessions.set(poolKey, { session, usedAt: Date.now() });
  return session;
}

type CompositionSource = GraphCompositionRequest['sources'][number];

function sameMembers<T>(left: readonly T[], right: readonly T[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function projectDeclaredInputPartitions(source: CompositionSource): CompositionSource[] {
  const inputLocators = source.batch.inputs.map((input) => input.locator);
  if (
    new Set(inputLocators).size !== inputLocators.length ||
    inputLocators.some((locator) => locator.startsWith('synthetic:'))
  ) {
    throw new Error('partition-ownership');
  }
  const claimed = new Set(inputLocators);
  const emptyRedaction = {
    policy: source.batch.redaction.policy,
    redacted: 0,
    omitted: 0,
  };
  const slices: CompositionSource[] = source.batch.inputs.map((input) => ({
    ...source,
    partitionOwnership: [{ locator: input.locator, facts: [] }],
    batch: {
      ...source.batch,
      inputs: [input],
      facts: [],
      processing: source.batch.processing.filter(
        (record) => record.input.locator === input.locator
      ),
      unknownZones: source.batch.unknownZones.filter((zone) => zone.scope === input.locator),
      unsupportedZones: source.batch.unsupportedZones.filter(
        (zone) => zone.scope === input.locator
      ),
      diagnostics: [],
      coverage: [],
      redaction: emptyRedaction,
      status: 'complete',
    },
  }));
  const receiptUnknown = source.batch.unknownZones.filter((zone) => !claimed.has(zone.scope));
  const receiptUnsupported = source.batch.unsupportedZones.filter(
    (zone) => !claimed.has(zone.scope)
  );
  const receiptProcessing = source.batch.processing
    .filter((record) => !claimed.has(record.input.locator))
    .sort((left, right) => left.input.locator.localeCompare(right.input.locator));
  const receiptDigest = createHash('sha256')
    .update(stableCoverageJson(source.batch.coverage))
    .update('\0')
    .update(JSON.stringify([...receiptUnknown].map((zone) => JSON.stringify(zone)).sort()))
    .update('\0')
    .update(JSON.stringify([...receiptUnsupported].map((zone) => JSON.stringify(zone)).sort()))
    .update('\0')
    .update(
      JSON.stringify([...source.batch.diagnostics].map((entry) => JSON.stringify(entry)).sort())
    )
    .update('\0')
    .update(JSON.stringify(source.batch.redaction))
    .update('\0')
    .update(stableProcessingStabilityRecords(receiptProcessing))
    .update('\0')
    .update(source.batch.status)
    .digest('hex');
  slices.push({
    ...source,
    partitionOwnership: [],
    batch: {
      ...source.batch,
      inputs: [
        { locator: 'synthetic:receipt', digest: { algorithm: 'sha256', value: receiptDigest } },
      ],
      facts: [],
      processing: receiptProcessing,
      unknownZones: receiptUnknown,
      unsupportedZones: receiptUnsupported,
      diagnostics: source.batch.diagnostics,
      coverage: source.batch.coverage,
      redaction: source.batch.redaction,
      status: source.batch.status,
    },
  });
  assertJoinedReceipt(source, slices);
  return slices;
}

/**
 * Splits a batch only by the locator each fact declares. Identical content
 * digests stay on their own locators. Batch coverage, diagnostics, and
 * redaction stay on one receipt partition so they are not reconstructed per file.
 * A fact-free batch is split by its declared input locators.
 */
function legacyPartitionOwnership(
  source: CompositionSource
): CompositionSource['partitionOwnership'] | undefined {
  const legacyOwnerCount = source.batch.facts.filter(
    (fact) => fact.partitionOwner !== undefined
  ).length;
  if (
    !source.partitionOwnership &&
    legacyOwnerCount > 0 &&
    legacyOwnerCount !== source.batch.facts.length
  ) {
    throw new Error('partition-ownership');
  }
  if (source.batch.facts.length === 0 || legacyOwnerCount !== source.batch.facts.length) {
    return undefined;
  }
  const partitions = new Map<
    string,
    {
      locator: string;
      facts: { factId: string; observationOrigin: GraphObservationOrigin }[];
    }
  >();
  for (const fact of source.batch.facts) {
    const owner = fact.partitionOwner;
    if (!owner) continue;
    let partition = partitions.get(owner.locator);
    if (!partition) {
      partition = { locator: owner.locator, facts: [] };
      partitions.set(owner.locator, partition);
    }
    partition.facts.push({
      factId: fact.factId,
      observationOrigin: owner.observationOrigin,
    });
  }
  return [...partitions.values()];
}

/** Promote provider partition hints into the transport envelope. */
export function promoteNativePartitionEnvelope(source: CompositionSource): CompositionSource {
  const ownership = source.partitionOwnership ?? legacyPartitionOwnership(source);
  if (!ownership) return source;
  const facts = source.batch.facts.map((fact) => {
    if (fact.partitionOwner === undefined) return fact;
    const { partitionOwner: _providerHint, ...semanticFact } = fact;
    // Spread creates a new shell. If the provider fact was product-sealed, nested
    // objects are already frozen/admitted — reseal only the stripped shell so host
    // isolate can reuse identity instead of structuredClone+rewalking the tree.
    // Unadmitted aliases (mutable external yields) stay unadmitted for isolation.
    if (isGraphFactAdmitted(fact)) {
      return sealProductOwnedGraphFact(semanticFact);
    }
    return semanticFact;
  });
  return { ...source, partitionOwnership: ownership, batch: { ...source.batch, facts } };
}

export function projectExplicitPartitions(input: CompositionSource): CompositionSource[] {
  const source = promoteNativePartitionEnvelope(input);
  const ownership = source.partitionOwnership;
  if (!ownership || ownership.length === 0) {
    if (source.batch.facts.length > 0 && source.batch.inputs.length > 1) {
      throw new Error('partition-ownership');
    }
    if (source.batch.facts.length > 0 || source.batch.inputs.length <= 1) return [source];
    return projectDeclaredInputPartitions(source);
  }
  // A bounded provider stream already yields one admitted locator partition at
  // a time. Re-projecting that shape built several maps, copied every fact, and
  // synthesized a receipt that the native stream path immediately discarded.
  // Keep the validated single-partition envelope intact. More complex or
  // malformed envelopes continue through the exhaustive fail-closed projector.
  if (source.batch.inputs.length === 1 && ownership.length === 1) {
    const locator = source.batch.inputs[0]?.locator;
    const partition = ownership[0];
    const compact = source.batch.nativeCompactBatch ?? source.nativeCompactBatch;
    const factIds = compact
      ? new Set(compact.factIds)
      : new Set(source.batch.facts.map((fact) => fact.factId));
    const ownedIds = new Set(partition?.facts.map((fact) => fact.factId));
    const expectedFactCount = compact?.factCount ?? source.batch.facts.length;
    if (
      locator !== undefined &&
      partition?.locator === locator &&
      factIds.size === expectedFactCount &&
      ownedIds.size === partition.facts.length &&
      ownedIds.size === factIds.size &&
      partition.facts.every(
        (fact) =>
          DECLARED_OBSERVATION_ORIGINS.has(fact.observationOrigin) && factIds.has(fact.factId)
      ) &&
      source.batch.processing.every((record) => record.input.locator === locator) &&
      source.batch.unknownZones.every(
        (zone) => zone.scope === locator || zone.scope?.startsWith(`${locator}#`)
      ) &&
      source.batch.unsupportedZones.every(
        (zone) => zone.scope === locator || zone.scope?.startsWith(`${locator}#`)
      ) &&
      source.batch.redaction.redacted === 0 &&
      source.batch.redaction.omitted === 0
    ) {
      // Preserve provider coverage on the single locator partition. Requiring
      // empty coverage forced the exhaustive projector, which moved coverage onto
      // a synthetic receipt that the stream path never stages.
      return [source];
    }
  }
  const inputLocators = source.batch.inputs.map((input) => input.locator);
  if (
    new Set(inputLocators).size !== inputLocators.length ||
    inputLocators.some((locator) => locator.startsWith('synthetic:'))
  ) {
    throw new Error('partition-ownership');
  }
  const inputs = new Map(source.batch.inputs.map((input) => [input.locator, input]));
  const locators: string[] = ownership.map((partition) => partition.locator);
  if (
    new Set(locators).size !== locators.length ||
    locators.some((locator) => locator.length === 0 || locator === 'synthetic:receipt')
  ) {
    throw new Error('partition-ownership');
  }
  const factsByLocator = new Map<string, GraphWorkspaceFact[]>();
  const seenFacts = new Set<string>();
  const factsById = new Map(source.batch.facts.map((fact) => [fact.factId, fact]));
  if (factsById.size !== source.batch.facts.length) throw new Error('partition-ownership');
  for (const partition of ownership) {
    const synthetic = partition.locator.startsWith('synthetic:');
    if (!synthetic && !inputs.has(partition.locator)) throw new Error('partition-ownership');
    const group: GraphWorkspaceFact[] = [];
    for (const ownedFact of partition.facts) {
      if (
        !DECLARED_OBSERVATION_ORIGINS.has(ownedFact.observationOrigin) ||
        seenFacts.has(ownedFact.factId)
      ) {
        throw new Error('partition-ownership');
      }
      const fact = factsById.get(ownedFact.factId);
      if (!fact) throw new Error('partition-ownership');
      seenFacts.add(ownedFact.factId);
      const { partitionOwner: _legacyOwner, ...semanticFact } = fact;
      group.push(semanticFact);
    }
    factsByLocator.set(partition.locator, group);
  }
  if (seenFacts.size !== source.batch.facts.length) throw new Error('partition-ownership');
  const processingByLocator = new Map<string, CompositionSource['batch']['processing'][number][]>();
  const receiptProcessing: CompositionSource['batch']['processing'][number][] = [];
  for (const record of source.batch.processing) {
    if (factsByLocator.has(record.input.locator) || inputs.has(record.input.locator)) {
      if (!factsByLocator.has(record.input.locator) && inputs.has(record.input.locator)) {
        locators.push(record.input.locator);
        factsByLocator.set(record.input.locator, []);
      }
      const group = processingByLocator.get(record.input.locator) ?? [];
      group.push(record);
      processingByLocator.set(record.input.locator, group);
    } else {
      receiptProcessing.push(record);
    }
  }
  const fileLocators = new Set(factsByLocator.keys());
  const unknownByLocator = new Map<string, CompositionSource['batch']['unknownZones'][number][]>();
  const receiptUnknown: CompositionSource['batch']['unknownZones'][number][] = [];
  for (const zone of source.batch.unknownZones) {
    if (fileLocators.has(zone.scope)) {
      const group = unknownByLocator.get(zone.scope) ?? [];
      group.push(zone);
      unknownByLocator.set(zone.scope, group);
    } else {
      receiptUnknown.push(zone);
    }
  }
  const unsupportedByLocator = new Map<
    string,
    CompositionSource['batch']['unsupportedZones'][number][]
  >();
  const receiptUnsupported: CompositionSource['batch']['unsupportedZones'][number][] = [];
  for (const zone of source.batch.unsupportedZones) {
    if (fileLocators.has(zone.scope)) {
      const group = unsupportedByLocator.get(zone.scope) ?? [];
      group.push(zone);
      unsupportedByLocator.set(zone.scope, group);
    } else {
      receiptUnsupported.push(zone);
    }
  }
  const emptyRedaction = {
    policy: source.batch.redaction.policy,
    redacted: 0,
    omitted: 0,
  };
  const slices: CompositionSource[] = locators.map((locator) => {
    const input = inputs.get(locator);
    const facts = factsByLocator.get(locator) ?? [];
    return {
      ...source,
      partitionOwnership: [
        ownership.find((partition) => partition.locator === locator) ?? {
          locator,
          facts: [],
        },
      ],
      batch: {
        ...source.batch,
        inputs: input
          ? [input]
          : [
              {
                locator,
                digest: {
                  algorithm: 'sha256' as const,
                  value: createHash('sha256').update(`synthetic\0${locator}`).digest('hex'),
                },
              },
            ],
        facts,
        processing: processingByLocator.get(locator) ?? [],
        unknownZones: unknownByLocator.get(locator) ?? [],
        unsupportedZones: unsupportedByLocator.get(locator) ?? [],
        diagnostics: [],
        coverage: [],
        redaction: emptyRedaction,
        status: (processingByLocator.get(locator) ?? []).some((record) =>
          ['failed', 'omitted'].includes(record.outcome)
        )
          ? 'partial'
          : 'complete',
      },
    };
  });
  const receiptDigest = createHash('sha256')
    .update(JSON.stringify(source.batch.coverage))
    .update('\0')
    .update(JSON.stringify(receiptUnknown))
    .update('\0')
    .update(JSON.stringify(receiptUnsupported))
    .update('\0')
    .update(JSON.stringify(source.batch.diagnostics))
    .update('\0')
    .update(JSON.stringify(source.batch.redaction))
    .digest('hex');
  slices.push({
    ...source,
    partitionOwnership: [],
    batch: {
      ...source.batch,
      inputs: [
        {
          locator: 'synthetic:receipt',
          digest: { algorithm: 'sha256', value: receiptDigest },
        },
      ],
      facts: [],
      processing: receiptProcessing,
      unknownZones: receiptUnknown,
      unsupportedZones: receiptUnsupported,
      diagnostics: source.batch.diagnostics,
      coverage: source.batch.coverage,
      redaction: source.batch.redaction,
      status: source.batch.status,
    },
  });
  assertJoinedReceipt(source, slices);
  return slices;
}

async function* measuredProviderStream(
  createStream: NonNullable<GraphCompositionRequest['streamSources']>,
  diagnostic?: NativeComposeDiagnosticBuild,
  pullTelemetry?: ProviderStreamPullTelemetry
): AsyncGenerator<CompositionSource> {
  const iterator = createStream()[Symbol.asyncIterator]();
  try {
    while (true) {
      pullTelemetry?.beginPullAccumulation();
      const pullStarted = performance.now();
      const next = await iterator.next();
      const pullMs = performance.now() - pullStarted;
      if (next.done) {
        pullTelemetry?.finishPullAccumulation();
        if (diagnostic && pullMs > 0) {
          diagnostic.addOrchestrationMs('streamCompletionMs', pullMs);
        }
        return;
      }
      const providerId = next.value.manifest.id;
      const pullPhase = pullTelemetry?.finishPullAccumulation() ?? 'other';
      const phaseMs = pullTelemetry?.lastAccumulatedPhaseMs();
      if (diagnostic) {
        const lastYield = diagnostic.lastYieldCompletedAt(providerId);
        if (lastYield !== undefined) {
          diagnostic.recordProviderConsumerResumeGap(providerId, pullStarted - lastYield);
        }
        diagnostic.recordProviderPull(providerId, pullMs, pullPhase, phaseMs);
      } else {
        recordProviderStreamPullMs(pullMs);
      }
      yield next.value;
    }
  } finally {
    await iterator.return?.();
  }
}

function providerBatchInputStats(batch: CompositionSource['batch']): {
  inputOccurrences: number;
  reportedInputBytes: number;
} {
  let inputOccurrences = 0;
  let reportedInputBytes = 0;
  for (const input of batch.inputs) {
    if (input.locator.startsWith('synthetic:')) continue;
    inputOccurrences += 1;
    const bytes = (input as { readonly byteLength?: number }).byteLength;
    if (Number.isFinite(bytes) && bytes! >= 0) {
      reportedInputBytes += bytes!;
    }
  }
  return { inputOccurrences, reportedInputBytes };
}

function assertJoinedReceipt(
  source: CompositionSource,
  slices: readonly CompositionSource[]
): void {
  const facts = slices.flatMap((slice) => slice.batch.facts);
  const originalIds = source.batch.facts.map((fact) => fact.factId).sort();
  const joinedIds = facts.map((fact) => fact.factId).sort();
  if (JSON.stringify(originalIds) !== JSON.stringify(joinedIds))
    throw new Error('partition-ownership');
  const processing = [...slices]
    .flatMap((slice) => slice.batch.processing)
    .map((record) => JSON.stringify(record))
    .sort();
  const originalProcessing = source.batch.processing.map((record) => JSON.stringify(record)).sort();
  if (JSON.stringify(processing) !== JSON.stringify(originalProcessing)) {
    throw new Error('partition-ownership');
  }
  const receipt = slices.find((slice) => slice.batch.inputs[0]?.locator === 'synthetic:receipt');
  if (!receipt) throw new Error('partition-ownership');
  if (
    !sameMembers(receipt.batch.coverage, source.batch.coverage) ||
    !sameMembers(receipt.batch.diagnostics, source.batch.diagnostics) ||
    JSON.stringify(receipt.batch.redaction) !== JSON.stringify(source.batch.redaction)
  ) {
    throw new Error('partition-ownership');
  }
  const unknown = slices.flatMap((slice) => slice.batch.unknownZones);
  const unsupported = slices.flatMap((slice) => slice.batch.unsupportedZones);
  if (
    JSON.stringify([...unknown].map((zone) => JSON.stringify(zone)).sort()) !==
      JSON.stringify(source.batch.unknownZones.map((zone) => JSON.stringify(zone)).sort()) ||
    JSON.stringify([...unsupported].map((zone) => JSON.stringify(zone)).sort()) !==
      JSON.stringify(source.batch.unsupportedZones.map((zone) => JSON.stringify(zone)).sort())
  ) {
    throw new Error('partition-ownership');
  }
}

/**
 * Kernel composition through a session that stays open across builds of the
 * same workspace, ontology, and policy. Unchanged partitions are not sent
 * again. A changed partition reparses only its own facts and recomputes the
 * affected closure. The caller arrays are still the provider contract.
 */
const PRESERVED_STREAM_FAILURES = new Set([
  'cancelled',
  'native-rejection',
  'GRAPH_SEMANTIC_RECORD_LIMIT',
  'EPIPE',
  'session-seq',
  'session-ack',
  'session-digest',
]);

/** Child rejection and explicit transport faults stay visible. Other stream gaps fail closed. */
export function sessionFailureCode(code: string, streaming: boolean, admission: boolean): string {
  if (
    !streaming ||
    admission ||
    PRESERVED_STREAM_FAILURES.has(code) ||
    code.startsWith('native-rejection:')
  ) {
    return code;
  }
  return 'stream-incomplete';
}

export async function composeThroughResidentSession(
  request: GraphCompositionRequest,
  canonical: (fact: GraphWorkspaceFact) => string,
  evaluatedAt: string,
  cancellation: GraphCancellationPort,
  signal?: AbortSignal,
  options?: { readonly materialize?: boolean }
): Promise<OwnedCompositionComplete | OwnedCompositionFallback> {
  const factCount = request.sources.reduce((total, source) => total + source.batch.facts.length, 0);
  if (request.identityFreeze) {
    return ownedInfrastructureFallback('identity-freeze', 0, 0, factCount);
  }
  if (request.policy.functionalRelations.length > 0) {
    return ownedInfrastructureFallback('functional-relations', 0, 0, factCount);
  }
  const verified = resolveVerifiedComposeBinary();
  if (!verified) {
    return ownedInfrastructureFallback('binary-missing', 0, 0, factCount);
  }
  if ('problem' in verified) {
    return ownedInfrastructureFallback(verified.problem, 0, 0, factCount);
  }
  const sessionKey = residentSessionKey(request);
  const key = residentPoolKey(request);
  return enqueueResident(key, async () => {
    let session: NativePartitionSession | undefined;
    let boundaryBytes = 0;
    let leaseHeld = false;
    let capacityReserved = false;
    try {
      cancellation.throwIfAborted();
      if (signal?.aborted) throw new Error('cancelled');
      const capacity = await waitForResidentCapacity(key, signal);
      capacityReserved = capacity === 'reserved';
      acquireResidentLease(key);
      leaseHeld = true;
      const acquireStarted = performance.now();
      session = await acquireResidentSession(key, sessionKey, request, evaluatedAt, signal);
      // Slot is now represented by residentSessions; drop the opening reservation.
      releaseResidentReservation(key);
      capacityReserved = false;
      session.addDiagnosticOrchestrationMs('sessionAcquireMs', performance.now() - acquireStarted);
      session.bindBuildRequest(request);
      if (request.streamSources) {
        session.enableBuildMembershipBatch();
      }
      await session.beginBuild();
      const retainResident = Boolean(request.retainResidentPartitions) && !request.streamSources;
      if (request.retainResidentPartitions && !retainResident) {
        throw new Error('retain-resident-with-stream');
      }
      if (retainResident && session.residentPartitionIds().length === 0) {
        throw new Error('retain-resident-empty');
      }
      const streamedIds = new Set<string>();
      const slices = (
        request.streamSources || retainResident
          ? request.sources.filter((source) => source.batch.facts.length > 0)
          : request.sources
      ).flatMap((source) => projectExplicitPartitions(source));
      const partitionIds = slices.map((source) => residentPartitionId(source));
      if (new Set(partitionIds).size !== partitionIds.length)
        throw new Error('partition-ownership');
      if (request.streamSources) {
        let openScope: string | undefined;
        for await (const source of measuredProviderStream(
          request.streamSources,
          session.composeDiagnostic(),
          session.pullTelemetryForStream()
        )) {
          const composeDiag = session.composeDiagnostic();
          const handleStarted = composeDiag ? undefined : performance.now();
          const handleScope = composeDiag?.beginHandle();
          let streamedSlices: ReturnType<typeof projectExplicitPartitions> = [];
          let batchFacts = 0;
          try {
            cancellation.throwIfAborted();
            if (signal?.aborted) throw new Error('cancelled');
            const admissionSource = composeDiag
              ? composeDiag.timeExclusive('cloneFreezeMs', () =>
                  retainOrIsolateGraphCompositionSource(source)
                )
              : source;
            streamedSlices = composeDiag
              ? composeDiag.timeExclusive('streamDispatchMs', () =>
                  projectExplicitPartitions(admissionSource)
                )
              : projectExplicitPartitions(admissionSource);
            batchFacts = streamedSlices.reduce((total, slice) => {
              const compact = slice.batch.nativeCompactBatch ?? slice.nativeCompactBatch;
              return total + (compact?.factCount ?? slice.batch.facts.length);
            }, 0);
            for (const slice of streamedSlices) {
              const compact = slice.batch.nativeCompactBatch ?? slice.nativeCompactBatch;
              if (slice.batch.facts.length === 0 && !compact) {
                composeDiag?.timeExclusive('receiptCoverageMs', () => undefined);
                continue;
              }
              const routing = composeDiag
                ? composeDiag.timeExclusive('partitionRoutingMs', () => {
                    const id = residentPartitionId(slice);
                    streamedIds.add(id);
                    return { partitionId: id, scopeKey: providerGenerationScopeKey(slice) };
                  })
                : {
                    partitionId: residentPartitionId(slice),
                    scopeKey: providerGenerationScopeKey(slice),
                  };
              if (!composeDiag) {
                streamedIds.add(routing.partitionId);
              }
              const partitionId = routing.partitionId;
              const scopeKey = routing.scopeKey;
              if (!openScope || openScope !== scopeKey) {
                await session.beginProviderGeneration(slice);
                openScope = scopeKey;
              }
              boundaryBytes += await session.stageProviderGenerationPartition(
                partitionId,
                slice,
                canonical,
                evaluatedAt
              );
            }
          } finally {
            if (handleScope && composeDiag) {
              composeDiag.endHandle(handleScope);
            } else if (handleStarted !== undefined) {
              recordProviderStreamHandleMs(performance.now() - handleStarted);
            }
            session.noteDiagnosticProviderYield(
              source.manifest.id,
              source.batch,
              streamedSlices.length,
              batchFacts
            );
          }
        }
        const composeDiag = session.composeDiagnostic();
        const membershipHandleStarted = composeDiag ? undefined : performance.now();
        const membershipScope = composeDiag?.beginHandle();
        try {
          await session.flushOpenProviderGenerationToWire();
          if (session.buildMembershipBatchEnabled()) {
            await session.finalizeStagedProviderMembershipOnWire();
          }
        } finally {
          if (membershipScope && composeDiag) {
            composeDiag.endHandle(membershipScope);
          } else if (membershipHandleStarted !== undefined) {
            recordProviderStreamHandleMs(performance.now() - membershipHandleStarted);
          }
        }
      }
      const wanted = retainResident
        ? new Set(session.residentPartitionIds())
        : new Set([...partitionIds, ...streamedIds]);
      if (!request.streamSources) {
        await session.flushOpenProviderGenerationToWire();
      }
      await session.diagOrchestrationAsync('partitionTailMs', async () => {
        if (!retainResident) {
          for (const id of session!.residentPartitionIds()) {
            if (!wanted.has(id)) await session!.remove(id);
          }
        }
        for (const [index, source] of slices.entries()) {
          cancellation.throwIfAborted();
          if (signal?.aborted) throw new Error('cancelled');
          const partitionId = partitionIds[index] ?? residentPartitionId(source);
          if (streamedIds.has(partitionId)) continue;
          boundaryBytes += await session!.upsertIfChanged(
            partitionId,
            source,
            canonical,
            evaluatedAt
          );
        }
      });
      const committed = await session.diagOrchestrationAsync('nativeCommitWaitMs', async () => {
        const result = await session!.commit(request, evaluatedAt, () => {
          cancellation.throwIfAborted();
          if (signal?.aborted) throw new Error('cancelled');
        });
        await session!.awaitRustComposeDiagnosticStderr();
        return result;
      });
      const quality = committed.native.quality;
      const contentEvaluatedAt = committed.contentEvaluatedAt;
      const activeSession = session!;
      const postCommit = await activeSession.diagOrchestrationAsync(
        'postCommitBindingMs',
        async () => {
          // Rust is authoritative for whether a build recomputed graph state.
          // Zero encoded partitions alone is insufficient: removals, membership
          // changes, or a semantic header change can still require recomposition.
          const reused = !committed.recomputed;
          if (quality.orphans.length !== quality.orphanCount) throw new Error('orphans-truncated');
          const binary = resolveComposeBinary();
          const semantic = semanticDigests(request);
          const snapshot: NativeGraphSnapshot = Object.freeze({
            schema: 'workspai.graph.native-snapshot.v1',
            snapshotId: committed.snapshotId,
            format: snapshotFormat(activeSession.residentPackedPath()),
            formatVersion: 1,
            protocolVersion: 2,
            binaryPackaging: snapshotPackaging(binary?.packaging ?? 'development'),
            factDigest: digestReference(committed.factDigest),
            contentDigest: digestReference(committed.contentDigest),
            packedDigest: committed.packedDigest,
            packedBytes: committed.native.packedBytes,
            nodeCount: committed.native.nodes,
            edgeCount: committed.native.edges,
            factCount: committed.native.facts,
            unresolvedCount: committed.native.unresolved,
            decisionCount: committed.native.decisions,
            orphanCount: quality.orphanCount,
            staleFactCount: quality.staleFactCount,
            decisionsAccepted: quality.decisionsAccepted,
            decisionsRejected: quality.decisionsRejected,
            decisionsDisputed: quality.decisionsDisputed,
            decisionsUnresolved: quality.decisionsUnresolved,
            proofStates: quality.proofStates,
            fallback: '',
            lifecycle: 'published',
            storage: 'content-addressed',
            query: 'paged',
            evaluatedAt: contentEvaluatedAt,
          });
          const decoded = options?.materialize
            ? await materializeNativeGraphSnapshot(snapshot)
            : { nodes: [], edges: [], decisions: [], unresolved: [] };
          const committedIds = new Set(
            committed.partitions.map((partition) => partition.partitionId)
          );
          if (
            committedIds.size !== wanted.size ||
            [...wanted].some((id) => !committedIds.has(id))
          ) {
            throw new Error('session-meta');
          }
          if (request.streamSources || retainResident) {
            if (slices.length > 0) {
              assertPartitionBinding(
                slices,
                committed.partitions.filter((partition) =>
                  partitionIds.includes(partition.partitionId)
                )
              );
            }
          } else {
            assertPartitionBinding(slices, committed.partitions);
          }
          const packedStat = statSync(activeSession.residentPackedPath());
          const snapshotStat = statSync(nativeSnapshotPackedPath(committed.snapshotId));
          activeSession.noteBuild({
            recomputed: committed.recomputed,
            boundaryBytes,
            encodedPartitions: activeSession.encodedPartitionCount(),
            encodedPartitionIds: activeSession.encodedPartitionIds(),
            packedMtimeMs: packedStat.mtimeMs,
            packedIno: packedStat.ino,
            snapshotMtimeMs: snapshotStat.mtimeMs,
            snapshotIno: snapshotStat.ino,
            affectedFacts: committed.affectedFacts,
            parsedFacts: committed.parsedFacts,
          });
          return {
            status: 'complete' as const,
            factDigest: snapshot.factDigest,
            contentDigest: snapshot.contentDigest,
            nodes: decoded.nodes,
            edges: decoded.edges,
            decisions: decoded.decisions,
            unresolved: decoded.unresolved,
            snapshot,
            proofStates: quality.proofStates,
            orphanCount: quality.orphanCount,
            orphans: quality.orphans,
            decisionsAccepted: quality.decisionsAccepted,
            decisionsRejected: quality.decisionsRejected,
            decisionsDisputed: quality.decisionsDisputed,
            decisionsUnresolved: quality.decisionsUnresolved,
            staleFactCount: quality.staleFactCount,
            packedDigest: committed.packedDigest,
            materialized: options?.materialize === true,
            rustFacts: request.streamSources || retainResident ? committed.native.facts : factCount,
            typescriptFacts: 0,
            boundaryBytes,
            rustRssBytes: reused || !committed.native.rssKnown ? 0 : committed.native.rustRssBytes,
            rssKnown: reused ? false : committed.native.rssKnown,
            simultaneousRssKnown: false,
            simultaneousRssBytes: 0,
            spillBytes: committed.native.spillBytes,
            retainedCanonicalBytes: committed.native.retainedCanonicalBytes,
            canonicalBytes: committed.native.canonicalBytes,
            packedBytes: committed.native.packedBytes,
            ingestMs: reused ? 0 : committed.native.ingestMs,
            digestMs: reused ? 0 : committed.native.digestMs,
            edgeMs: reused ? 0 : committed.native.edgeMs,
            publishMs: reused ? 0 : committed.native.publishMs,
            partitionCount: committed.partitions.length,
            incrementalStatsKnown: true,
            encodedPartitions: activeSession.encodedPartitionCount(),
            touchedPartitions: committed.touchedPartitions,
            affectedFacts: committed.affectedFacts,
            parsedFacts: committed.parsedFacts,
            semantic,
            evaluatedAt: contentEvaluatedAt,
            partitionMetadata: committed.partitions,
            transport: activeSession.buildTransportStats(),
            hostIo: activeSession.buildHostIoStats(),
            compactBoundary: activeSession.buildCompactBoundaryStats(),
          };
        }
      );
      const composeDiagnostic = activeSession.finishComposeDiagnosticRecord(
        readVerifiedComposeBinarySha256(verified.path),
        committed.contentDigest
      );
      return {
        ...postCommit,
        ...(composeDiagnostic ? { composeDiagnostic } : {}),
      };
    } catch (error) {
      const transport = session?.buildTransportStats();
      const rawCode =
        error instanceof GraphProviderAdmissionError
          ? (error.issues[0]?.code ?? 'GRAPH_FACT_BATCH_INVALID')
          : error instanceof Error
            ? error.message
            : 'process-failed';
      const code =
        signal?.aborted && !rawCode.startsWith('native-rejection') ? 'cancelled' : rawCode;
      if (session) {
        forgetResidentSession(key);
        await session.abortBuild().catch(() => undefined);
        // Cancellation must preserve the last durable build, just like other aborts.
        await session.shutdown().catch(() => undefined);
      }
      if (
        sessionFailureCode(
          code,
          Boolean(request.streamSources),
          error instanceof GraphProviderAdmissionError
        ) === 'stream-incomplete'
      ) {
        return ownedInfrastructureFallback(
          'stream-incomplete',
          boundaryBytes,
          0,
          factCount,
          transport,
          code
        );
      }
      if (error instanceof GraphProviderAdmissionError) {
        return ownedProviderAdmissionFallback(
          error.issues,
          boundaryBytes,
          0,
          factCount,
          error.context
        );
      }
      return ownedInfrastructureFallback(code, boundaryBytes, 0, factCount, transport);
    } finally {
      if (capacityReserved) releaseResidentReservation(key);
      if (leaseHeld) releaseResidentLease(key);
    }
  });
}
