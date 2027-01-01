import { createHash, type Hash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { getHeapStatistics } from 'node:v8';
import { requireVerifiedComposeBinary } from '../../application/owned-composition.js';

const GIB = 1024 * 1024 * 1024;
// Frames bound transport memory, but the consumer still retains the decoded
// records. Admit the larger tier only with room for indexes and the live graph.
export function snapshotLimitForHeap(heapBytes: number): number {
  return Number.isFinite(heapBytes) && heapBytes >= 8 * GIB ? 2 * GIB : GIB;
}

export const GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES = snapshotLimitForHeap(
  getHeapStatistics().heap_size_limit
);
const MAX_HASH_BUFFER_BYTES = 512 * 1024 * 1024;
const SNAPSHOT_ROW_LIMIT = 2_000_000;
const SNAPSHOT_FRAME_LIMIT = 25 * 1024 * 1024;
const SNAPSHOT_FIELD_LIMIT = 1024;
const SNAPSHOT_TIMEOUT_MS = 180_000;

class SnapshotInputRejected extends Error {}

export async function readNodeWorkspaceSnapshot(
  path: string,
  options: { includeFileDigest?: boolean } = {}
): Promise<{
  readonly value: unknown;
  readonly bodyDigest: string;
  readonly fileDigest?: string;
} | null> {
  let file: FileHandle;
  try {
    file = await open(path, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES)
      return null;
    const hash = options.includeFileDigest ? createHash('sha256') : undefined;
    const result = await readSnapshotFrames(file, stat.size, hash);
    const after = await file.stat();
    if (
      !result ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      return null;
    return hash ? { ...result, fileDigest: hash.digest('hex') } : result;
  } finally {
    await file.close();
  }
}

async function readSnapshotFrames(
  file: FileHandle,
  expectedBytes: number,
  fileHash?: Hash
): Promise<{ readonly value: unknown; readonly bodyDigest: string } | null> {
  const binary = requireVerifiedComposeBinary();
  const spool = await mkdtemp(join(tmpdir(), 'workspai-graph-read-'));
  try {
    const child = spawn(binary.path, ['snapshot-read', spool], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const completion = once(child, 'close').then(
      ([code, signal]) => ({ code, signal, error: undefined }),
      (error: unknown) => ({ code: null, signal: null, error })
    );
    const stream = file.createReadStream({ start: 0, end: expectedBytes - 1, autoClose: false });
    // Hash the bytes already sent to Rust. Never stringify a whole workspace graph.
    if (fileHash) stream.on('data', (chunk) => fileHash.update(chunk));
    const input = pipeline(stream, child.stdin).then(
      () => undefined,
      (error: unknown) => error
    );
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, SNAPSHOT_TIMEOUT_MS);
    const value: Record<string, unknown> = Object.create(null);
    let begun = false;
    let fields = 0;
    let rows = 0;
    let array: unknown[] | undefined;
    let bodyDigest: string | undefined;
    try {
      for await (const line of lines) {
        if (bodyDigest || Buffer.byteLength(line, 'utf8') > SNAPSHOT_FRAME_LIMIT)
          throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (!begun) {
          if (frame.kind !== 'begin' || frame.protocol !== 'workspai.graph.snapshot-stream.v1')
            throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
          begun = true;
        } else if (frame.kind === 'complete') {
          if (
            array ||
            frame.fields !== fields ||
            frame.rows !== rows ||
            frame.inputBytes !== expectedBytes ||
            typeof frame.bodyDigest !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(frame.bodyDigest)
          )
            throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
          bodyDigest = frame.bodyDigest;
        } else if (frame.kind === 'row' || frame.kind === 'end') {
          if (!array || frame.field !== fields - 1)
            throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
          if (frame.kind === 'row') {
            if (frame.index !== array.length || ++rows > SNAPSHOT_ROW_LIMIT || !('value' in frame))
              throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
            array.push(frame.value);
          } else {
            if (frame.count !== array.length) throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
            array = undefined;
          }
        } else {
          if (
            array ||
            frame.field !== fields ||
            ++fields > SNAPSHOT_FIELD_LIMIT ||
            typeof frame.key !== 'string'
          )
            throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
          if (frame.kind === 'array') {
            array = [];
            value[frame.key] = array;
          } else if (frame.kind === 'value' && 'value' in frame) {
            value[frame.key] = frame.value;
          } else {
            throw new Error('GRAPH_SNAPSHOT_STREAM_INVALID');
          }
        }
      }
      const { code, signal, error } = await completion;
      const readError = await input;
      if (timedOut) throw new Error('GRAPH_SNAPSHOT_STREAM_TIMEOUT');
      if (error) throw error;
      if (code === 1 && !signal) return null;
      if (readError) throw readError;
      if (code !== 0 || signal || !bodyDigest) throw new Error('GRAPH_SNAPSHOT_STREAM_FAILED');
      return { value: { ...value }, bodyDigest };
    } finally {
      clearTimeout(timer);
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all([completion, input]);
    }
  } finally {
    await rm(spool, { recursive: true, force: true });
  }
}

/**
 * Hash the exact bytes parsed by the caller, without a pathname re-read or JS
 * tree canonicalization. Input is borrowed until settlement: the snapshot
 * reader supplies its private read buffer and does not mutate it.
 */
export async function hashNodeWorkspaceSnapshot(bytes: Uint8Array): Promise<string> {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_HASH_BUFFER_BYTES
  )
    throw new Error('GRAPH_SNAPSHOT_HASH_INPUT_LIMIT');
  const binary = requireVerifiedComposeBinary();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(binary.path, ['snapshot-hash'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    let output = '';
    let stderrBytes = 0;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('GRAPH_SNAPSHOT_HASH_TIMEOUT')), 30_000);
    child.once('error', fail);
    child.stdin.once('error', fail);
    child.stdout.once('error', fail);
    child.stderr.once('error', fail);
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('ascii');
      if (output.length > 128) fail(new Error('GRAPH_SNAPSHOT_HASH_RESPONSE_LIMIT'));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > 4096) fail(new Error('GRAPH_SNAPSHOT_HASH_STDERR_LIMIT'));
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const digest = /^workspai\.graph\.snapshot-hash\.v1\t([a-f0-9]{64})\r?\n$/u.exec(output)?.[1];
      if (code === 1 && !signal) reject(new SnapshotInputRejected('GRAPH_SNAPSHOT_HASH_INPUT'));
      else if (code !== 0 || signal || !digest) reject(new Error('GRAPH_SNAPSHOT_HASH_REJECTED'));
      else resolve(digest);
    });
    // end(Buffer) observes stream backpressure without constructing a second
    // wire copy. Keep the original read buffer alive until the process closes.
    child.stdin.end(bytes);
  });
}
