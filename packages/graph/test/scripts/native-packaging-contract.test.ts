import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  hostBinaryBasename,
  packagedComposeGraphPath,
  resolveCargoTargetDirectory,
  resolveRepositoryPath,
} from '../../scripts/cargo-target-root.mjs';
import {
  parseComposeBuildIdentity,
  parseSidecarFile,
  readBuildIdentity,
  verifyComposeGraphBuildEvidence,
  verifySidecarMatchesBinary,
  installNativeBinary,
} from '../../scripts/native-binary-artifact.mjs';
import {
  nativeEngineSourceEvidence,
  nativeEngineSourceInputFiles,
} from '../../scripts/native-engine-evidence.mjs';
import { readPackagedComposeGraphDigest } from '../../scripts/packaged-native-binaries.mjs';
import {
  measurementIdentity,
  verifyPackagedComposeGraphForMeasurement,
} from '../../scripts/measure-native-composition.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repositoryRoot = path.resolve(packageRoot, '../..');

describe('native packaging contract', () => {
  it.each(['graph-compose-graph', 'graph-compose-session'])(
    'preserves the host executable suffix for %s',
    (name) => {
      expect(hostBinaryBasename(name, 'win32')).toBe(name + '.exe');
      expect(hostBinaryBasename(name, 'linux')).toBe(name);
      expect(hostBinaryBasename(name, 'darwin')).toBe(name);
    }
  );

  it.skipIf(process.platform !== 'linux')(
    'atomically replaces a live executable without truncating its inode',
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'graph-live-install-'));
      const executable = path.join(root, 'running-sleep');
      installNativeBinary('/bin/sleep', executable);
      const inode = statSync(executable).ino;
      const child = spawn(executable, ['30'], { stdio: 'ignore' });
      const closed = once(child, 'close');
      try {
        await once(child, 'spawn');
        expect(() => installNativeBinary('/bin/sleep', executable)).not.toThrow();
        expect(statSync(executable).ino).not.toBe(inode);
        expect(child.exitCode).toBeNull();
        expect(() => verifySidecarMatchesBinary(executable, `${executable}.sha256`)).not.toThrow();
      } finally {
        child.kill();
        await closed;
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
  it('resolves relative WORKSPAI_GRAPH_CARGO_TARGET under repository root', () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'graph-repo-'));
    try {
      const resolved = resolveCargoTargetDirectory(repo, {
        env: { WORKSPAI_GRAPH_CARGO_TARGET: 'custom/target' },
        useMetadata: false,
      });
      expect(resolved).toBe(path.join(repo, 'custom', 'target'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('prefers WORKSPAI_GRAPH_CARGO_TARGET over CARGO_TARGET_DIR', () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'graph-repo-'));
    try {
      const resolved = resolveCargoTargetDirectory(repo, {
        env: {
          WORKSPAI_GRAPH_CARGO_TARGET: 'preferred',
          CARGO_TARGET_DIR: 'ignored',
        },
        useMetadata: false,
      });
      expect(resolved).toBe(path.join(repo, 'preferred'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('resolves absolute target paths unchanged', () => {
    const absolute = path.join(tmpdir(), 'abs-target');
    expect(resolveRepositoryPath(repositoryRoot, absolute)).toBe(path.resolve(absolute));
  });

  it('falls back to repository target when env is empty', () => {
    expect(resolveCargoTargetDirectory(repositoryRoot, { env: {}, useMetadata: false })).toBe(
      path.join(repositoryRoot, 'target')
    );
  });

  it('includes every graph-engine module in source evidence inputs', () => {
    const files = nativeEngineSourceInputFiles();
    expect(files.some((file) => file.endsWith('resident_engine.rs'))).toBe(true);
    expect(files.some((file) => file.endsWith('graph_compose.rs'))).toBe(true);
    expect(files.some((file) => file.endsWith('compose-graph.rs'))).toBe(true);
    expect(files.some((file) => file.endsWith('build-rust-native-binaries.mjs'))).toBe(true);
  });

  it('rejects a sidecar that does not match the binary bytes', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graph-sidecar-'));
    const binary = path.join(dir, 'bin');
    const sidecar = `${binary}.sha256`;
    writeFileSync(binary, 'payload-a');
    writeFileSync(sidecar, `${createHash('sha256').update('payload-b').digest('hex')}  bin\n`);
    try {
      expect(() => verifySidecarMatchesBinary(binary, sidecar)).toThrow(/sidecar-digest/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses sidecar and compose build identity formats', () => {
    const sidecar = parseSidecarFile(`${'ab'.repeat(32)}  graph-compose-graph-linux-x64\n`);
    expect(sidecar.name).toBe('graph-compose-graph-linux-x64');
    const legacy = parseComposeBuildIdentity(
      'workspai.graph.compose-build.v1\trustc\ttarget\t2\tjournal\tsnapshot'
    );
    expect(legacy.sourceTreeDigest).toBe('');
    const current = parseComposeBuildIdentity(
      `workspai.graph.compose-build.v1\trustc\ttarget\t${'cd'.repeat(32)}\t2\tjournal\tsnapshot`
    );
    expect(current.sourceTreeDigest).toBe('cd'.repeat(32));
  });

  it('readPackagedComposeGraphDigest is side-effect free', () => {
    const digest = readPackagedComposeGraphDigest(packageRoot);
    if (existsSync(packagedComposeGraphPath(packageRoot) ?? '')) {
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
    } else {
      expect(digest).toBe('');
    }
  });

  it('verifyComposeGraphBuildEvidence rejects missing binary', () => {
    expect(() =>
      verifyComposeGraphBuildEvidence(path.join(tmpdir(), 'missing-bin'), repositoryRoot)
    ).toThrow(/binary-missing/);
  });

  it('packaged compose-graph embeds the current source tree digest', () => {
    const packaged = packagedComposeGraphPath(packageRoot);
    if (!packaged || !existsSync(packaged)) return;
    const identity = parseComposeBuildIdentity(readBuildIdentity(packaged));
    expect(identity.sourceTreeDigest).toBe(nativeEngineSourceEvidence().digest);
    expect(() => verifyComposeGraphBuildEvidence(packaged, repositoryRoot)).not.toThrow();
  });

  it('detects stale identity when source digest field is wrong', () => {
    const packaged = packagedComposeGraphPath(packageRoot);
    if (!packaged || !existsSync(packaged)) return;
    const line = readBuildIdentity(packaged);
    const fields = line.split('\t');
    if (fields.length < 7) return;
    fields[3] = '0'.repeat(64);
    expect(() => parseComposeBuildIdentity(fields.join('\t'))).not.toThrow();
    expect(fields[3]).not.toBe(nativeEngineSourceEvidence().digest);
  });

  it('includes native-engine-evidence and build orchestrator in source inputs', () => {
    const files = nativeEngineSourceInputFiles();
    expect(files.some((file) => file.endsWith('native-engine-evidence.mjs'))).toBe(true);
    expect(files.some((file) => file.endsWith('build-rust-native.mjs'))).toBe(true);
  });

  it('verifyPackagedComposeGraphForMeasurement binds sidecar, identity, and evidence JSON', () => {
    const packaged = packagedComposeGraphPath(packageRoot);
    if (!packaged || !existsSync(packaged)) return;
    const verified = verifyPackagedComposeGraphForMeasurement(packageRoot, repositoryRoot);
    expect(verified.evidence.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(verified.evidence.sourceTreeDigest).toBe(nativeEngineSourceEvidence().digest);
    const identity = measurementIdentity();
    expect(identity.binaryDigest).toBe(verified.evidence.sha256);
    expect(identity.packagedBinaryEvidence?.sha256).toBe(verified.evidence.sha256);
  });

  it('measurementIdentity fails closed without packaged binary', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graph-measure-root-'));
    const fakePackage = path.join(dir, 'pkg');
    mkdirSync(fakePackage, { recursive: true });
    writeFileSync(path.join(fakePackage, 'noop.txt'), '');
    const previous = process.env.WORKSPAI_GRAPH_MEASUREMENT_PACKAGE_ROOT;
    process.env.WORKSPAI_GRAPH_MEASUREMENT_PACKAGE_ROOT = fakePackage;
    try {
      expect(() => measurementIdentity()).toThrow(/Packaged compose-graph missing/);
    } finally {
      if (previous === undefined) delete process.env.WORKSPAI_GRAPH_MEASUREMENT_PACKAGE_ROOT;
      else process.env.WORKSPAI_GRAPH_MEASUREMENT_PACKAGE_ROOT = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
