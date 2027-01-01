import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  packagedComposeGraphBasename,
  packagingCargoTargetRoot,
  releaseBinaryPath,
  resolveCargoTargetDirectory,
} from './cargo-target-root.mjs';
import {
  verifyComposeGraphBuildEvidence,
  installNativeBinary,
  writeBinaryEvidence,
} from './native-binary-artifact.mjs';
import { nativeEngineSourceEvidence } from './native-engine-evidence.mjs';
import { sha256File } from './packaged-native-binaries.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(packageRoot, '../..');
const distNative = path.join(packageRoot, 'dist', 'native');

function installHostBinary(sourcePath, destinationPath, sidecarBasename) {
  return installNativeBinary(sourcePath, destinationPath, sidecarBasename);
}

const sourceEvidence = nativeEngineSourceEvidence();
const targetRoot = packagingCargoTargetRoot(repositoryRoot);
const buildEnv = {
  ...process.env,
  CARGO_TARGET_DIR: targetRoot,
  WORKSPAI_GRAPH_NATIVE_SOURCE_DIGEST: sourceEvidence.digest,
};

if (
  process.env.CARGO_TARGET_DIR &&
  resolveCargoTargetDirectory(repositoryRoot, { env: process.env }) !==
    resolveCargoTargetDirectory(repositoryRoot, { env: buildEnv }) &&
  !process.env.WORKSPAI_GRAPH_CARGO_TARGET
) {
  process.stderr.write(
    `native:build: overriding CARGO_TARGET_DIR=${process.env.CARGO_TARGET_DIR} with controlled ${targetRoot}\n`
  );
}

const build = spawnSync(
  'cargo',
  [
    'build',
    '--locked',
    '--release',
    '-p',
    'workspai-graph-engine',
    '--bin',
    'graph-compose-graph',
    '--bin',
    'graph-compose-session',
  ],
  { cwd: repositoryRoot, encoding: 'utf8', env: buildEnv, windowsHide: true }
);
// Node may attach a secondary spawn error even when Cargo completed and
// returned a valid zero status. Fail on the actual child result, while keeping
// signal termination and missing/nonzero status fail-closed.
if (build.signal || build.status !== 0 || (build.error && build.error.code !== 'EPERM')) {
  throw new Error(
    `Rust native compose binaries failed${build.error ? `: ${build.error.message}` : ''}\n${build.stdout ?? ''}\n${build.stderr ?? ''}`.trim()
  );
}

const resolvedTarget = resolveCargoTargetDirectory(repositoryRoot, { env: buildEnv });
if (path.resolve(resolvedTarget) !== path.resolve(targetRoot)) {
  throw new Error(
    `Cargo target directory mismatch: build used ${targetRoot} but resolve returned ${resolvedTarget}`
  );
}

const composeSource = releaseBinaryPath(targetRoot, 'graph-compose-graph');
const sessionSource = releaseBinaryPath(targetRoot, 'graph-compose-session');
if (!existsSync(sessionSource)) {
  throw new Error(`graph-compose-session missing at ${sessionSource}`);
}

const composeEvidence = verifyComposeGraphBuildEvidence(composeSource, repositoryRoot);

const packagedName = packagedComposeGraphBasename();
if (!packagedName) {
  throw new Error(
    `No packaged compose-graph name for ${process.platform}-${process.arch}; skip packaging on this host`
  );
}

const packagedDestination = path.join(distNative, packagedName);
const genericDestination = path.join(distNative, path.basename(composeSource));
const sessionDestination = path.join(distNative, path.basename(sessionSource));

const packagedDigest = installHostBinary(composeSource, packagedDestination, packagedName);
installHostBinary(composeSource, genericDestination, path.basename(genericDestination));
installHostBinary(sessionSource, sessionDestination, path.basename(sessionDestination));
writeBinaryEvidence(packagedDestination, composeEvidence);

const reread = sha256File(packagedDestination);
if (reread !== packagedDigest || reread !== composeEvidence.sha256) {
  throw new Error('Packaged compose-graph digest mismatch after copy');
}

process.stdout.write(
  `Native compose binaries packaged: ${packagedName} sha256=${packagedDigest} source=${sourceEvidence.digest} target=${targetRoot}\n`
);
