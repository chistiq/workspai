import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

import {
  decodeNativeQueryOpen,
  decodeNativeQueryPage,
  encodeNativeQueryRequest,
  NATIVE_QUERY_MAX_FRAME_BYTES,
  type NativeQueryName,
  type NativeQueryOptions,
  type NativeQueryPage,
} from './native-query-protocol.js';

export type {
  NativeQueryName,
  NativeQueryOptions,
  NativeQueryPage,
} from './native-query-protocol.js';

import type { NativeGraphSnapshot } from './composition-types.js';
import { nativeSnapshotPackedPath, retainNativeSnapshot } from './native-snapshot-store.js';
import { requireVerifiedComposeBinary } from './owned-composition.js';
import { nativeRustProcessEnvironment, residentProcessCwd } from './native-process-env.js';

const HOST_QUERY_TIMEOUT_MS = 30_000;
const KIND_OPEN = 1;
const KIND_QUERY = 2;
const KIND_CLOSE = 3;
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
      if (buffer.byteLength > NATIVE_QUERY_MAX_FRAME_BYTES + 4 - this.pendingBytes) {
        this.abort(new Error('query-protocol'));
        return;
      }
      if (this.failed) return;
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

  abort(error: Error): void {
    this.failed ??= error;
    this.pending = [];
    this.pendingBytes = 0;
    this.drain();
  }

  read(bytes: number): Promise<Buffer> {
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > NATIVE_QUERY_MAX_FRAME_BYTES)
      return Promise.reject(new Error('query-protocol'));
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
  if (length <= 0 || length > NATIVE_QUERY_MAX_FRAME_BYTES) throw new Error('frame-length');
  return reader.read(length);
}

function frame(kind: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.byteLength);
  out.writeUInt32LE(1 + payload.byteLength, 0);
  out[4] = kind;
  payload.copy(out, 5);
  return out;
}

/**
 * Persistent native query session. Node receives one bounded page at a time.
 */
export class NativeGraphQuerySession {
  private closing = false;
  private terminal = false;
  private tail: Promise<void> = Promise.resolve();
  private released = false;

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly frames: FrameReader,
    private readonly childClosed: Promise<void>,
    private readonly releaseLease: () => void
  ) {}

  /** A pooled session can leave its child and pipes unreferenced while idle. */
  setReferenced(referenced: boolean): void {
    if (referenced) this.child.ref();
    else this.child.unref();
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      const handle = stream as typeof stream & { ref?: () => void; unref?: () => void };
      if (referenced) handle.ref?.();
      else handle.unref?.();
    }
  }

  get isUsable(): boolean {
    return !this.closing && !this.terminal;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async stop(): Promise<void> {
    this.terminal = true;
    this.frames.abort(new Error('query-closed'));
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
    await withTimeout(this.childClosed, HOST_QUERY_TIMEOUT_MS).catch(() => undefined);
    if (!this.released) {
      this.released = true;
      this.releaseLease();
    }
  }

  static async open(snapshot: NativeGraphSnapshot): Promise<NativeGraphQuerySession> {
    if (snapshot.lifecycle !== 'published' || snapshot.query !== 'paged') {
      throw new Error('query-unsupported');
    }
    const binary = requireVerifiedComposeBinary();
    const releaseLease = retainNativeSnapshot(snapshot.snapshotId);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary.path, ['query'], {
        cwd: residentProcessCwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: nativeRustProcessEnvironment(),
      });
    } catch (error) {
      releaseLease();
      throw error;
    }
    const childClosed = once(child, 'close').then(
      () => undefined,
      () => undefined
    );
    child.stderr.resume();
    const frames = new FrameReader(child.stdout);
    child.on('error', (error: Error) => frames.abort(error));
    child.stdin.on('error', (error: Error) => frames.abort(error));
    const session = new NativeGraphQuerySession(child, frames, childClosed, releaseLease);
    try {
      const path = resolve(nativeSnapshotPackedPath(snapshot.snapshotId));
      const pathBytes = Buffer.from(path);
      const payload = Buffer.allocUnsafe(4 + pathBytes.byteLength);
      payload.writeUInt32LE(pathBytes.byteLength, 0);
      pathBytes.copy(payload, 4);
      await withTimeout(writeChild(child.stdin, frame(KIND_OPEN, payload)), HOST_QUERY_TIMEOUT_MS);
      const opened = await withTimeout(readFrame(frames), HOST_QUERY_TIMEOUT_MS);
      const digest = decodeNativeQueryOpen(opened);
      if (digest !== snapshot.packedDigest || digest !== snapshot.snapshotId) {
        throw new Error('query-snapshot-mismatch');
      }
      return session;
    } catch (error) {
      await session.stop();
      throw error;
    }
  }

  async query(name: NativeQueryName, options?: NativeQueryOptions): Promise<NativeQueryPage> {
    if (this.closing || this.terminal) throw new Error('query-closed');
    // Validate and snapshot the caller's options before waiting behind another
    // request. The wire protocol has no request IDs, so exchanges must serialize.
    const request = encodeNativeQueryRequest(name, options);
    return this.enqueue(async () => {
      if (this.terminal) throw new Error('query-closed');
      try {
        await withTimeout(
          writeChild(this.child.stdin, frame(KIND_QUERY, request.payload)),
          HOST_QUERY_TIMEOUT_MS
        );
        return decodeNativeQueryPage(
          await withTimeout(readFrame(this.frames), HOST_QUERY_TIMEOUT_MS),
          request
        );
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (
          ![
            'query-cursor',
            'query-response-limit',
            'query-cancelled',
            'query-unsupported',
          ].includes(code)
        )
          await this.stop();
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    if (this.closing) return this.tail;
    this.closing = true;
    this.setReferenced(true);
    return this.enqueue(async () => {
      if (this.terminal) return;
      try {
        await withTimeout(
          writeChild(this.child.stdin, frame(KIND_CLOSE, Buffer.alloc(0))),
          HOST_QUERY_TIMEOUT_MS
        );
        await withTimeout(readFrame(this.frames), HOST_QUERY_TIMEOUT_MS);
        this.child.stdin.end();
        await withTimeout(this.childClosed, HOST_QUERY_TIMEOUT_MS);
      } finally {
        await this.stop();
      }
    });
  }
}

export async function drainNativeQuery(
  session: NativeGraphQuerySession,
  name: NativeQueryName
): Promise<readonly unknown[]> {
  const records: unknown[] = [];
  let cursor = '';
  for (;;) {
    const page = await session.query(name, {
      pageSize: 256,
      maxBytes: 262_144,
      ...(cursor ? { cursor } : {}),
    });
    records.push(...page.records);
    if (page.exhausted) return records;
    if (!page.cursor || page.cursor === cursor) throw new Error('query-cursor');
    cursor = page.cursor;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('query-timeout')), ms);
    work.then(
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

function writeChild(stdin: NodeJS.WritableStream, payload: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stdin.write(payload, (error?: Error | null) => (error ? reject(error) : resolve()));
  });
}
