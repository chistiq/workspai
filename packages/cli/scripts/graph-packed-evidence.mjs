import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  NATIVE_BINARY_EVIDENCE_SCHEMA,
  parseComposeBuildIdentity,
  readBuildIdentity,
  verifySidecarMatchesBinary,
} from '../../graph/scripts/native-binary-artifact.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeEngineSourceEvidence } from '../../graph/scripts/native-engine-evidence.mjs';
import { packagedComposeGraphBasename } from '../../graph/scripts/cargo-target-root.mjs';
import { sha256File } from '../../graph/scripts/packaged-native-binaries.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = path.join(root, 'artifacts');
const systems = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };
const hex = /^[a-f0-9]{64}$/u;
const gitSha = /^[a-f0-9]{40}$/u;
const filename = (system) => 'graph-packed-cli-' + system + '.json';

function localBinding() {
  return {
    cliVersion: JSON.parse(fs.readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8'))
      .version,
    sourceTreeDigest: nativeEngineSourceEvidence().digest,
  };
}

function metadata(env) {
  const {
    WORKSPAI_ADMISSION_SOURCE_COMMIT: sourceCommit,
    GITHUB_SHA: testedCommit,
    GITHUB_RUN_ID: runId,
  } = env;
  if (!gitSha.test(sourceCommit) || !gitSha.test(testedCommit) || !/^[1-9][0-9]*$/u.test(runId)) {
    throw new Error('Packed Graph evidence requires the source commit, tested commit and run ID.');
  }
  return { sourceCommit, testedCommit, runId, ...localBinding() };
}

function writeReport(name, report) {
  fs.mkdirSync(directory, { recursive: true });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Unsafe evidence directory.');
  fs.writeFileSync(path.join(directory, name), JSON.stringify(report, null, 2) + '\n', {
    flag: 'wx',
  });
}

/** Record only the installed files and observed smoke results, never a build-directory path. */
export function verifyPackedGraph({
  installed,
  packageSha256,
  primaryProof,
  symbolCount,
  retain = false,
}) {
  const system = systems[process.platform];
  const base = packagedComposeGraphBasename();
  if (!base || !system || (retain && system !== process.env.RUNNER_OS))
    throw new Error('Unexpected packaged Graph host.');
  const native = path.join(installed, 'dist', 'native');
  const file = path.join(native, base);
  const evidence = JSON.parse(fs.readFileSync(file + '.evidence.json', 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
  const binding = retain ? metadata(process.env) : localBinding();
  const identity = readBuildIdentity(file);
  const nativeSha256 = verifySidecarMatchesBinary(file, file + '.sha256');
  if (
    manifest.name !== 'workspai' ||
    manifest.version !== binding.cliVersion ||
    evidence.schema !== NATIVE_BINARY_EVIDENCE_SCHEMA ||
    evidence.buildIdentity !== identity ||
    !isDeepStrictEqual(evidence.identity, parseComposeBuildIdentity(identity)) ||
    !hex.test(packageSha256) ||
    evidence.sourceTreeDigest !== binding.sourceTreeDigest ||
    evidence.identity.sourceTreeDigest !== binding.sourceTreeDigest ||
    evidence.sha256 !== nativeSha256 ||
    evidence.identity.protocolVersion !== '2' ||
    primaryProof.status !== 'passed' ||
    primaryProof.privateGraphInstalled !== false ||
    primaryProof.producer !== 'independent-rust-graph' ||
    !Number.isSafeInteger(symbolCount) ||
    symbolCount < 1
  ) {
    throw new Error('Installed Graph evidence disagrees with the verified CLI build.');
  }
  const wasm = path.join(native, 'graph-engine.wasm');
  const wasmSha256 = sha256File(wasm);
  if (fs.readFileSync(wasm + '.sha256', 'utf8').trim() !== wasmSha256)
    throw new Error('Invalid installed WASM digest.');
  if (!retain) return;
  writeReport(filename(system), {
    schemaVersion: 'workspai.packed-graph.v1',
    ...binding,
    system,
    arch: process.arch,
    packageSha256,
    wasmSha256,
    nativeSha256: evidence.sha256,
    producer: primaryProof.producer,
    rendererVersion: primaryProof.rendererVersion,
    symbolCount,
  });
}

export function verifyPackedGraphMatrix(reports, binding) {
  const platforms = Object.values(systems);
  if (reports.length !== platforms.length) throw new Error('Expected three packed CLI reports.');
  const rows = platforms.map((system) => {
    const report = reports.find((r) => r?.system === system);
    if (
      !report ||
      report.schemaVersion !== 'workspai.packed-graph.v1' ||
      Object.entries(binding).some(([key, value]) => report[key] !== value) ||
      report.producer !== 'independent-rust-graph' ||
      !['x64', 'arm64'].includes(report.arch) ||
      ![report.packageSha256, report.wasmSha256, report.nativeSha256].every(
        (v) => typeof v === 'string' && hex.test(v)
      ) ||
      typeof report.rendererVersion !== 'string' ||
      !/^workspai\.graph-package-compat-renderer\.v\d+$/u.test(report.rendererVersion) ||
      !Number.isSafeInteger(report.symbolCount) ||
      report.symbolCount < 1
    ) {
      throw new Error('Invalid or missing packed CLI evidence for ' + system);
    }
    const { arch, packageSha256, wasmSha256, nativeSha256, rendererVersion, symbolCount } = report;
    return { system, arch, packageSha256, wasmSha256, nativeSha256, rendererVersion, symbolCount };
  });
  for (const key of ['rendererVersion', 'symbolCount']) {
    if (new Set(rows.map((row) => row[key])).size !== 1) throw new Error('Inconsistent ' + key);
  }
  if (new Set(rows.map((row) => row.nativeSha256)).size !== rows.length)
    throw new Error('Repeated host binary.');
  return { schemaVersion: 'workspai.packed-graph-matrix.v1', ...binding, platforms: rows };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = path.join(directory, 'packed-graph-reports');
  if (
    fs.lstatSync(directory).isSymbolicLink() ||
    fs.lstatSync(input).isSymbolicLink() ||
    fs.readdirSync(input).length !== 3
  ) {
    throw new Error('Invalid packed Graph matrix directory.');
  }
  const reports = Object.values(systems).map((system) => {
    const file = path.join(input, filename(system));
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16384) throw new Error('Invalid packed Graph report.');
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (report.system !== system) throw new Error('Packed Graph platform mismatch.');
    return report;
  });
  writeReport(
    'graph-packed-verified.json',
    verifyPackedGraphMatrix(reports, metadata(process.env))
  );
}
