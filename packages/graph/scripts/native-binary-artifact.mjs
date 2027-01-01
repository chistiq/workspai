import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { nativeEngineSourceEvidence } from './native-engine-evidence.mjs';
import { sha256File } from './packaged-native-binaries.mjs';

export const NATIVE_BINARY_EVIDENCE_SCHEMA = 'workspai.graph.native-binary-evidence.v1';
const COMPOSE_BUILD_IDENTITY_PREFIX = 'workspai.graph.compose-build.v1';
const SOURCE_DIGEST = /^[a-f0-9]{64}$/u;

/** Replace the directory entry; never truncate a currently executing inode. */
export function installNativeBinary(sourcePath, destinationPath, sidecarBasename) {
  mkdirSync(path.dirname(destinationPath), { recursive: true });
  const suffix = `.next-${process.pid}-${randomUUID()}`;
  const stagedBinary = `${destinationPath}${suffix}`;
  const stagedSidecar = `${destinationPath}.sha256${suffix}`;
  try {
    copyFileSync(sourcePath, stagedBinary);
    const digest = sha256File(stagedBinary);
    writeFileSync(
      stagedSidecar,
      `${digest}  ${sidecarBasename ?? path.basename(destinationPath)}\n`,
      { flag: 'wx' }
    );
    renameSync(stagedBinary, destinationPath);
    renameSync(stagedSidecar, `${destinationPath}.sha256`);
    verifySidecarMatchesBinary(destinationPath, `${destinationPath}.sha256`);
    return digest;
  } finally {
    rmSync(stagedBinary, { force: true });
    rmSync(stagedSidecar, { force: true });
  }
}

/** Parse `sha256sum` sidecar: `<hex>  <name>`. */
export function parseSidecarFile(contents) {
  const trimmed = contents.trim();
  if (!trimmed) throw new Error('sidecar-empty');
  const match = /^([a-f0-9]{64})\s+(\S+)\s*$/u.exec(trimmed);
  if (!match) throw new Error('sidecar-format');
  return Object.freeze({ digest: match[1], name: match[2] });
}

export function readSidecarDigest(sidecarPath) {
  return parseSidecarFile(readFileSync(sidecarPath, 'utf8')).digest;
}

export function verifySidecarMatchesBinary(binaryPath, sidecarPath) {
  if (!existsSync(binaryPath)) throw new Error('binary-missing');
  if (!existsSync(sidecarPath)) throw new Error('sidecar-missing');
  const expected = readSidecarDigest(sidecarPath);
  const actual = sha256File(binaryPath);
  if (expected !== actual) throw new Error('sidecar-digest');
  return expected;
}

export function readBuildIdentity(binaryPath) {
  const result = spawnSync(binaryPath, ['identity'], { encoding: 'utf8', maxBuffer: 8 * 1024 });
  // Node can report a secondary EPERM while still returning the child's
  // completed status and identity output under the managed Linux sandbox.
  // Treat status/signal as authoritative; a missing or nonzero status remains
  // a hard failure.
  if (result.signal || result.status !== 0 || (result.error && result.error.code !== 'EPERM')) {
    throw new Error(
      `identity-exit-${result.status ?? 'signal'}${result.error ? `:${result.error.message}` : ''}`
    );
  }
  const line = result.stdout.trim().split('\n')[0]?.trim() ?? '';
  if (!line) throw new Error('identity-empty');
  return line;
}

export function parseComposeBuildIdentity(line) {
  if (!line.startsWith(COMPOSE_BUILD_IDENTITY_PREFIX)) throw new Error('identity-schema');
  const fields = line.split('\t');
  if (fields.length === 6) {
    return Object.freeze({
      schema: fields[0],
      rustc: fields[1],
      target: fields[2],
      sourceTreeDigest: '',
      protocolVersion: fields[3],
      partitionJournal: fields[4],
      snapshotSchema: fields[5],
    });
  }
  if (fields.length < 7) throw new Error('identity-fields');
  return Object.freeze({
    schema: fields[0],
    rustc: fields[1],
    target: fields[2],
    sourceTreeDigest: fields[3],
    protocolVersion: fields[4],
    partitionJournal: fields[5],
    snapshotSchema: fields[6],
  });
}

export function nativeSourceTreeDigest() {
  return nativeEngineSourceEvidence().digest;
}

export function hostRustVersionLine(repositoryRoot) {
  const result = spawnSync('rustc', ['-vV'], { cwd: repositoryRoot, encoding: 'utf8' });
  if (result.status !== 0) return '';
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('rustc ')) return line.slice('rustc '.length);
  }
  return '';
}

export function hostRustTargetTriple(repositoryRoot) {
  const result = spawnSync('rustc', ['-vV'], { cwd: repositoryRoot, encoding: 'utf8' });
  if (result.status !== 0) return '';
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('host: ')) return line.slice('host: '.length);
  }
  return '';
}

/**
 * Content-bound proof that the host binary matches current sources and toolchain.
 */
export function verifyComposeGraphBuildEvidence(binaryPath, repositoryRoot, options = {}) {
  const requireEmbeddedSource = options.requireEmbeddedSourceDigest !== false;
  if (!existsSync(binaryPath)) throw new Error('binary-missing');
  const sourceTreeDigest = nativeSourceTreeDigest();
  const identityLine = readBuildIdentity(binaryPath);
  const identity = parseComposeBuildIdentity(identityLine);
  if (requireEmbeddedSource) {
    if (!SOURCE_DIGEST.test(identity.sourceTreeDigest)) {
      throw new Error('identity-source-digest-missing');
    }
    if (identity.sourceTreeDigest !== sourceTreeDigest) {
      throw new Error('identity-source-digest');
    }
  }
  if (identity.protocolVersion !== '2') throw new Error('identity-protocol');
  const expectedTarget = hostRustTargetTriple(repositoryRoot);
  if (expectedTarget && identity.target !== expectedTarget) throw new Error('identity-target');
  const expectedRustc = hostRustVersionLine(repositoryRoot);
  if (expectedRustc && identity.rustc !== expectedRustc) throw new Error('identity-rustc');
  const sha256 = sha256File(binaryPath);
  return Object.freeze({
    schema: NATIVE_BINARY_EVIDENCE_SCHEMA,
    sha256,
    sourceTreeDigest,
    buildIdentity: identityLine,
    identity,
  });
}

/**
 * Fail closed when sources changed but the host binary bytes are unchanged.
 */
export function assertHostBinarySourceBinding(options) {
  const {
    binaryPath,
    repositoryRoot,
    sourceTreeDigest = nativeSourceTreeDigest(),
    previousSourceTreeDigest,
    previousBinaryDigest,
  } = options;
  const evidence = verifyComposeGraphBuildEvidence(binaryPath, repositoryRoot);
  if (
    previousSourceTreeDigest &&
    previousBinaryDigest &&
    sourceTreeDigest !== previousSourceTreeDigest &&
    evidence.sha256 === previousBinaryDigest
  ) {
    throw new Error('binary-stale-after-source-change');
  }
  return evidence;
}

export function evidencePathForBinary(binaryPath) {
  return `${binaryPath}.evidence.json`;
}

export function writeBinaryEvidence(binaryPath, evidence) {
  writeFileSync(evidencePathForBinary(binaryPath), `${JSON.stringify(evidence, null, 2)}\n`);
}

export function readBinaryEvidence(binaryPath) {
  const filePath = evidencePathForBinary(binaryPath);
  if (!existsSync(filePath)) return undefined;
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  if (parsed?.schema !== NATIVE_BINARY_EVIDENCE_SCHEMA) throw new Error('evidence-schema');
  return parsed;
}

export function fingerprintEvidence(evidence) {
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
}
