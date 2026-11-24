import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { requireVerifiedComposeBinary } from '../../application/owned-composition.js';

export const GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024;
const MAX_BYTES = GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES;

class SnapshotInputRejected extends Error {}

/**
 * Authenticate the read buffer in Rust before materializing a JS graph. The
 * native process exits before JSON.parse, so their large allocations do not
 * overlap. The original read buffer is never exposed to the caller.
 */
export async function readNodeWorkspaceSnapshot(
  path: string
): Promise<{ readonly value: unknown; readonly bodyDigest: string } | null> {
  const bytes = await readBoundedSnapshot(path);
  if (!bytes) return null;
  let bodyDigest: string;
  try {
    bodyDigest = await hashNodeWorkspaceSnapshot(bytes);
  } catch (error) {
    if (error instanceof SnapshotInputRejected) return null;
    throw error;
  }
  try {
    return { value: JSON.parse(bytes.toString('utf8')), bodyDigest };
  } catch {
    return null;
  }
}

async function readBoundedSnapshot(path: string): Promise<Buffer | null> {
  try {
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) return null;
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = await file.read(bytes, offset, bytes.length - offset, offset);
        if (read.bytesRead === 0) return null;
        offset += read.bytesRead;
      }
      const extra = await file.read(Buffer.allocUnsafe(1), 0, 1, offset);
      return extra.bytesRead === 0 ? bytes : null;
    } finally {
      await file.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EACCES' || code === 'EPERM') throw error;
    return null;
  }
}

/**
 * Hash the exact bytes parsed by the caller, without a pathname re-read or JS
 * tree canonicalization. Input is borrowed until settlement: the snapshot
 * reader supplies its private read buffer and does not mutate it.
 */
export async function hashNodeWorkspaceSnapshot(bytes: Uint8Array): Promise<string> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES)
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
