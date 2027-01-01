import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  loadPortableIdentifierCodecContract,
  portableIdentifierCodecDigestFromContract,
} from '../contracts/load-portable-identifier-codec.mjs';
import { packagedComposeGraphPath } from './cargo-target-root.mjs';
import { vitestEntry } from './vitest-entry.mjs';
import {
  readBinaryEvidence,
  verifyComposeGraphBuildEvidence,
  verifySidecarMatchesBinary,
} from './native-binary-artifact.mjs';
import { nativeEngineSourceEvidence } from './native-engine-evidence.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(packageRoot, '../..');

function measurementPackageRoot() {
  const override = process.env.WORKSPAI_GRAPH_MEASUREMENT_PACKAGE_ROOT;
  return override ? path.resolve(override) : packageRoot;
}

/** Fail closed: packaged bytes, sidecar, embedded identity, and evidence JSON must agree. */
export function verifyPackagedComposeGraphForMeasurement(
  root = measurementPackageRoot(),
  repoRoot = repositoryRoot
) {
  const packagedPath = packagedComposeGraphPath(root);
  if (!packagedPath || !existsSync(packagedPath)) {
    throw new Error(
      'Packaged compose-graph missing under dist/native; run native:build before measurement'
    );
  }
  verifySidecarMatchesBinary(packagedPath, `${packagedPath}.sha256`);
  const evidence = verifyComposeGraphBuildEvidence(packagedPath, repoRoot);
  const stored = readBinaryEvidence(packagedPath);
  if (!stored) throw new Error('packaged-evidence-json-missing');
  if (stored.sha256 !== evidence.sha256) throw new Error('packaged-evidence-json-digest');
  if (stored.sourceTreeDigest !== evidence.sourceTreeDigest) {
    throw new Error('packaged-evidence-json-source');
  }
  const nativeSource = nativeEngineSourceEvidence();
  if (evidence.sourceTreeDigest !== nativeSource.digest) {
    throw new Error('packaged-binary-source-digest');
  }
  return Object.freeze({ packagedPath, evidence, nativeSource });
}

export const NATIVE_MEASUREMENT_SCHEMA = 'workspai.graph.native-composition-measurement.v1';
export const PORTABLE_IDENTIFIER_CODEC = loadPortableIdentifierCodecContract();

function portableIdentifierCodecDigest() {
  return portableIdentifierCodecDigestFromContract(PORTABLE_IDENTIFIER_CODEC);
}
export const MEASUREMENT_ORDERS = Object.freeze([
  Object.freeze(['typescript', 'rust', 'rust', 'typescript']),
  Object.freeze(['rust', 'typescript', 'typescript', 'rust']),
  Object.freeze(['typescript', 'rust', 'typescript', 'rust']),
]);

export function median(values) {
  const ordered = [...values]
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  if (ordered.length === 0) return undefined;
  const mid = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0 ? (ordered[mid - 1] + ordered[mid]) / 2 : ordered[mid];
}

export function percentile95(values) {
  const ordered = [...values]
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  if (ordered.length === 0) return undefined;
  const index = Math.min(ordered.length - 1, Math.max(0, Math.ceil(0.95 * ordered.length) - 1));
  return ordered[index];
}

function sameIdentity(left, right) {
  return (
    left.sourceCommit === right.sourceCommit &&
    left.referenceCommit === right.referenceCommit &&
    left.referenceDirty === right.referenceDirty &&
    left.referenceRoot === right.referenceRoot &&
    left.referenceClean === right.referenceClean &&
    left.referenceContentDigest === right.referenceContentDigest &&
    left.node === right.node &&
    left.rustc === right.rustc &&
    left.platform === right.platform &&
    left.binaryDigest === right.binaryDigest &&
    left.sourceTreeDigest === right.sourceTreeDigest &&
    left.nativeSourceDigest === right.nativeSourceDigest &&
    left.protocolVersion === right.protocolVersion &&
    left.snapshotFormat === right.snapshotFormat &&
    left.snapshotFormatVersion === right.snapshotFormatVersion &&
    left.portableIdentifierCodecDigest === right.portableIdentifierCodecDigest &&
    left.portableIdentifierCodec?.id === right.portableIdentifierCodec?.id &&
    left.portableIdentifierCodec?.version === right.portableIdentifierCodec?.version &&
    left.workload === right.workload &&
    left.processState === right.processState &&
    left.filesystemCache === right.filesystemCache &&
    left.residentSession === right.residentSession &&
    left.processTreeRssSampler === right.processTreeRssSampler &&
    left.status === right.status &&
    left.fallback === right.fallback &&
    left.truncated === right.truncated &&
    left.factDigest === right.factDigest &&
    left.contentDigest === right.contentDigest
  );
}

function ambientLoadSnapshot() {
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  return Object.freeze({
    load1,
    load5,
    load15,
    recordedAt: new Date().toISOString(),
  });
}

function sampleLoadBefore(sample) {
  return Number(sample.loadBefore1 ?? sample.load1);
}

function sampleStageAccountingBlocker(sample) {
  if (sample.mode !== 'rust') return '';
  const stages = [
    sample.ownedIngestMs,
    sample.ownedDigestMs,
    sample.ownedEdgeMs,
    sample.ownedPublishMs,
  ];
  if (stages.some((value) => !Number.isFinite(value))) return 'stage-metrics-unknown';
  const unaccounted = sample.nativeUnaccountedCompositionMs;
  if (!Number.isFinite(unaccounted)) return 'stage-accounting-unknown';
  if (unaccounted < 0) return 'stage-accounting-negative';
  return '';
}

function sampleComparableBlocker(sample) {
  if (sample.sampleCaptureFailed || (sample.vitestExitCode ?? 0) !== 0) {
    return 'process-failure';
  }
  if (sample.mode === 'rust' && sample.fallback) return 'rust-fallback';
  const phase = sample.rejection?.phase ?? 'none';
  if (phase !== 'none' && phase !== '') return `native-rejection:${phase}`;
  if (sample.mode === 'rust' && sample.processTreeRssKnown === false) return 'rss-unknown';
  if (sample.mode === 'rust' && sample.processTreeRssBytes == null) return 'rss-unknown';
  const stageBlocker = sampleStageAccountingBlocker(sample);
  if (stageBlocker) return stageBlocker;
  return '';
}

export function samplesComparable(samples) {
  const reasons = [];
  if (!Array.isArray(samples) || samples.length < 2) {
    reasons.push('at-least-two-samples');
  } else {
    for (const sample of samples) {
      const blocker = sampleComparableBlocker(sample);
      if (blocker) reasons.push(blocker);
    }
    const first = samples[0];
    for (const sample of samples.slice(1)) {
      if (!sameIdentity(first, sample)) reasons.push('identity-or-output');
    }
    if (
      samples.some(
        (sample) =>
          sample.referenceClean === false ||
          (sample.referenceDirty && sample.referenceDirty !== '0')
      )
    ) {
      reasons.push('reference-dirty');
    }
    for (const sample of samples.slice(1)) {
      const loadDelta = Math.abs(sampleLoadBefore(first) - sampleLoadBefore(sample));
      if (!Number.isFinite(loadDelta) || loadDelta > 1) {
        reasons.push('ambient-load');
        break;
      }
    }
    const modes = new Set(samples.map((sample) => sample.mode));
    if (!modes.has('typescript') || !modes.has('rust')) {
      reasons.push('missing-mode');
    }
  }
  const unique = [...new Set(reasons)];
  return {
    comparable: unique.length === 0,
    rejection: unique.join(','),
    reasons: unique,
  };
}

export function summarizeSamples(samples) {
  const verdict = samplesComparable(samples);
  const byMode = (mode, field) =>
    samples.filter((sample) => sample.mode === mode).map((sample) => sample[field]);
  return {
    comparable: verdict.comparable,
    rejection: verdict.rejection,
    admitted: false,
    qualified: false,
    typescript: {
      wallMs: {
        median: median(byMode('typescript', 'wallMs')),
        p95: percentile95(byMode('typescript', 'wallMs')),
      },
      compositionMs: {
        median: median(byMode('typescript', 'compositionMs')),
        p95: percentile95(byMode('typescript', 'compositionMs')),
      },
      processTreeRssBytes: {
        median: median(byMode('typescript', 'processTreeRssBytes')),
        p95: percentile95(byMode('typescript', 'processTreeRssBytes')),
      },
    },
    rust: {
      wallMs: {
        median: median(byMode('rust', 'wallMs')),
        p95: percentile95(byMode('rust', 'wallMs')),
      },
      compositionMs: {
        median: median(byMode('rust', 'compositionMs')),
        p95: percentile95(byMode('rust', 'compositionMs')),
      },
      nativeCoreCompositionMs: {
        median: median(byMode('rust', 'nativeCoreCompositionMs')),
        p95: percentile95(byMode('rust', 'nativeCoreCompositionMs')),
      },
      hostIoProviderStreamPullMs: {
        median: median(byMode('rust', 'hostIoProviderStreamPullMs')),
        p95: percentile95(byMode('rust', 'hostIoProviderStreamPullMs')),
      },
      ownedBoundaryBytes: {
        median: median(byMode('rust', 'ownedBoundaryBytes')),
        p95: percentile95(byMode('rust', 'ownedBoundaryBytes')),
      },
      processTreeRssBytes: {
        median: median(byMode('rust', 'processTreeRssBytes')),
        p95: percentile95(byMode('rust', 'processTreeRssBytes')),
      },
      ingestMs: {
        median: median(byMode('rust', 'ownedIngestMs')),
        p95: percentile95(byMode('rust', 'ownedIngestMs')),
      },
      digestMs: {
        median: median(byMode('rust', 'ownedDigestMs')),
        p95: percentile95(byMode('rust', 'ownedDigestMs')),
      },
      edgeMs: {
        median: median(byMode('rust', 'ownedEdgeMs')),
        p95: percentile95(byMode('rust', 'ownedEdgeMs')),
      },
      publishMs: {
        median: median(byMode('rust', 'ownedPublishMs')),
        p95: percentile95(byMode('rust', 'ownedPublishMs')),
      },
      nativeUnaccountedCompositionMs: {
        median: median(byMode('rust', 'nativeUnaccountedCompositionMs')),
        p95: percentile95(byMode('rust', 'nativeUnaccountedCompositionMs')),
      },
      transportAckCount: {
        median: median(byMode('rust', 'transportAckCount')),
        p95: percentile95(byMode('rust', 'transportAckCount')),
      },
      transportControlFrames: {
        median: median(byMode('rust', 'transportControlFrameCount')),
        p95: percentile95(byMode('rust', 'transportControlFrameCount')),
      },
      transportPayloadBytes: {
        median: median(byMode('rust', 'transportPayloadBytes')),
        p95: percentile95(byMode('rust', 'transportPayloadBytes')),
      },
      transportFramedBytes: {
        median: median(byMode('rust', 'transportFramedBytes')),
        p95: percentile95(byMode('rust', 'transportFramedBytes')),
      },
    },
  };
}

function command(binary, args, cwd) {
  const result = spawnSync(binary, args, { cwd, encoding: 'utf8' });
  return {
    status: result.status,
    stdout: (result.stdout ?? '').trim(),
  };
}

function sourceTreeEvidence() {
  const listed = command(
    'git',
    [
      'ls-files',
      '-co',
      '--exclude-standard',
      '--',
      'packages/graph',
      'crates/graph-engine',
      'Cargo.toml',
      'Cargo.lock',
    ],
    repositoryRoot
  );
  if (listed.status !== 0) throw new Error('measurement-source-files');
  const files = [...new Set(listed.stdout.split('\n').filter(Boolean))]
    .filter((id) => existsSync(path.join(repositoryRoot, id)))
    .sort();
  const inputs = files.map((id) => ({
    id,
    sha256: createHash('sha256')
      .update(readFileSync(path.join(repositoryRoot, id)))
      .digest('hex'),
  }));
  return {
    scope: 'graph-package-and-native-engine-working-tree',
    inputCount: inputs.length,
    digest: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
  };
}

function referenceIdentity(referenceRoot) {
  if (!referenceRoot) {
    return {
      referenceRoot: '',
      referenceCommit: '',
      referenceDirty: '',
      referenceClean: true,
      referenceContentDigest: '',
    };
  }
  const resolved = path.resolve(referenceRoot);
  const commit = command('git', ['rev-parse', 'HEAD'], resolved);
  const dirty = command('git', ['status', '--porcelain'], resolved);
  const dirtyLines = dirty.status === 0 ? dirty.stdout.trim().split('\n').filter(Boolean) : [];
  const referenceDirty = dirty.status === 0 ? String(dirtyLines.length) : '';
  const referenceClean = referenceDirty === '0';
  const tree = command('git', ['rev-parse', 'HEAD^{tree}'], resolved);
  let referenceContentDigest = tree.status === 0 ? tree.stdout : '';
  if (!referenceClean && commit.status === 0) {
    const diff = command('git', ['diff', '--no-ext-diff', 'HEAD'], resolved);
    const staged = command('git', ['diff', '--cached', '--no-ext-diff', 'HEAD'], resolved);
    referenceContentDigest = createHash('sha256')
      .update(commit.stdout)
      .update('\0')
      .update(dirty.stdout)
      .update('\0')
      .update(diff.stdout)
      .update('\0')
      .update(staged.stdout)
      .digest('hex');
  }
  return {
    // Measurement artifacts are portable and must not disclose or bind to a
    // machine-local absolute path. Commit/tree identity provides comparability.
    referenceRoot: path.basename(resolved),
    referenceCommit: commit.status === 0 ? commit.stdout : '',
    referenceDirty,
    referenceClean,
    referenceContentDigest,
  };
}

export function measurementIdentity(referenceRoot) {
  const head = command('git', ['rev-parse', 'HEAD'], repositoryRoot);
  const upstream = command(
    'git',
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    repositoryRoot
  );
  const node = process.version;
  const rustc = command('rustc', ['--version'], repositoryRoot);
  const { evidence, nativeSource } = verifyPackagedComposeGraphForMeasurement(
    measurementPackageRoot(),
    repositoryRoot
  );
  const binaryDigest = evidence.sha256;
  const sourceTree = sourceTreeEvidence();
  const reference = referenceIdentity(referenceRoot);
  return {
    schema: NATIVE_MEASUREMENT_SCHEMA,
    admitted: false,
    qualified: false,
    sourceCommit: head.status === 0 ? head.stdout : '',
    upstream: upstream.status === 0 ? upstream.stdout : '',
    ...reference,
    node,
    rustc: rustc.status === 0 ? rustc.stdout : '',
    platform: `${process.platform}-${process.arch}`,
    binaryDigest,
    buildIdentity: evidence.buildIdentity,
    packagedBinaryEvidence: {
      schema: evidence.schema,
      sha256: evidence.sha256,
      sourceTreeDigest: evidence.sourceTreeDigest,
      buildIdentity: evidence.buildIdentity,
      rustc: evidence.identity.rustc,
      target: evidence.identity.target,
      protocolVersion: evidence.identity.protocolVersion,
    },
    sourceTreeDigest: sourceTree.digest,
    sourceTreeDigestScope: sourceTree.scope,
    sourceTreeInputCount: sourceTree.inputCount,
    nativeSourceDigest: nativeSource.digest,
    nativeSourceDigestScope: nativeSource.scope,
    nativeSourceInputCount: nativeSource.inputCount,
    protocolVersion: 2,
    snapshotFormat: 'WGP2',
    snapshotFormatVersion: 1,
    portableIdentifierCodec: { ...PORTABLE_IDENTIFIER_CODEC },
    portableIdentifierCodecDigest: portableIdentifierCodecDigest(),
    kernelDefault: false,
    compatMaterialization: false,
    tempScratch: path.basename(tmpdir()),
  };
}

function selfCheck() {
  const base = {
    sourceCommit: 'a',
    referenceCommit: 'b',
    referenceDirty: '0',
    referenceRoot: '/tmp/clean',
    referenceClean: true,
    referenceContentDigest: 'tree',
    node: 'v24',
    binaryDigest: 'abc',
    sourceTreeDigest: 'tree',
    nativeSourceDigest: 'native',
    rustc: 'rustc-test',
    platform: 'linux-x64',
    protocolVersion: 2,
    snapshotFormat: 'WGP2',
    snapshotFormatVersion: 1,
    status: 'partial',
    fallback: '',
    truncated: false,
    factDigest: 'f'.repeat(64),
    contentDigest: 'c'.repeat(64),
    loadBefore1: 1.2,
    load1: 1.2,
  };
  const measureDefaults = {
    rejection: { phase: 'none' },
    vitestExitCode: 0,
    sampleCaptureFailed: false,
    ownedRssKnown: true,
    processTreeRssKnown: true,
    ownedIngestMs: 1,
    ownedDigestMs: 2,
    ownedEdgeMs: 3,
    ownedPublishMs: 4,
    nativeUnaccountedCompositionMs: 10,
  };
  const samples = [
    {
      ...base,
      ...measureDefaults,
      mode: 'typescript',
      wallMs: 100,
      compositionMs: 40,
      processTreeRssBytes: 1000,
    },
    {
      ...base,
      ...measureDefaults,
      mode: 'rust',
      wallMs: 70,
      compositionMs: 20,
      processTreeRssBytes: 700,
    },
    {
      ...base,
      ...measureDefaults,
      mode: 'rust',
      wallMs: 80,
      compositionMs: 22,
      processTreeRssBytes: 720,
      loadBefore1: 1.4,
      load1: 1.4,
    },
    {
      ...base,
      ...measureDefaults,
      mode: 'typescript',
      wallMs: 110,
      compositionMs: 44,
      processTreeRssBytes: 1100,
    },
  ];
  const summary = summarizeSamples(samples);
  if (!summary.comparable) throw new Error(`expected comparable: ${summary.rejection}`);
  if (summary.admitted !== false || summary.qualified !== false)
    throw new Error('admission must stay false');
  if (summary.rust.compositionMs.median !== 21) throw new Error('median');
  const mismatched = summarizeSamples([
    { ...samples[0] },
    { ...samples[1], factDigest: 'd'.repeat(64) },
  ]);
  if (mismatched.comparable || mismatched.rejection !== 'identity-or-output') {
    throw new Error('digest mismatch must be rejected');
  }
  const loaded = summarizeSamples([
    { ...samples[0], referenceClean: true, referenceDirty: '0' },
    { ...samples[1], referenceClean: true, referenceDirty: '0', loadBefore1: 4, load1: 4 },
  ]);
  if (loaded.comparable || loaded.rejection !== 'ambient-load') {
    throw new Error('ambient load mismatch must be rejected');
  }
  const dirtyRef = summarizeSamples([
    { ...samples[0], referenceClean: false, referenceDirty: '3' },
    { ...samples[1], referenceClean: false, referenceDirty: '3' },
  ]);
  if (dirtyRef.comparable || !dirtyRef.rejection.includes('reference-dirty')) {
    throw new Error('reference-dirty must be rejected');
  }
  const fallback = summarizeSamples([
    { ...samples[0] },
    { ...samples[1], fallback: 'binary-missing' },
  ]);
  if (fallback.comparable) throw new Error('fallback must be rejected');
  const rssUnknown = summarizeSamples([
    { ...samples[0], mode: 'rust', processTreeRssKnown: false, processTreeRssBytes: null },
    { ...samples[1], mode: 'rust', processTreeRssKnown: true, processTreeRssBytes: 700 },
  ]);
  if (rssUnknown.comparable || !rssUnknown.rejection.includes('rss-unknown')) {
    throw new Error('rss-unknown must be rejected');
  }
  const processFailure = summarizeSamples([
    { ...samples[0], vitestExitCode: 1 },
    { ...samples[1] },
  ]);
  if (processFailure.comparable || !processFailure.rejection.includes('process-failure')) {
    throw new Error('process-failure must be rejected');
  }
  const missingStage = summarizeSamples([
    { ...samples[0] },
    { ...samples[1], ownedIngestMs: null },
  ]);
  if (missingStage.comparable || !missingStage.rejection.includes('stage-metrics-unknown')) {
    throw new Error('missing native stage metrics must be rejected');
  }
  const negativeAccounting = summarizeSamples([
    { ...samples[0] },
    { ...samples[1], nativeUnaccountedCompositionMs: -1 },
  ]);
  if (
    negativeAccounting.comparable ||
    !negativeAccounting.rejection.includes('stage-accounting-negative')
  ) {
    throw new Error('negative stage accounting must be rejected');
  }
  const identity = measurementIdentity();
  const contract = loadPortableIdentifierCodecContract();
  if (
    identity.admitted !== false ||
    identity.qualified !== false ||
    identity.protocolVersion !== 2 ||
    identity.portableIdentifierCodecDigest !== portableIdentifierCodecDigest() ||
    identity.portableIdentifierCodec.id !== contract.id ||
    identity.portableIdentifierCodec.version !== contract.version
  ) {
    throw new Error('identity envelope');
  }
  if (identity.tempScratch.includes('/') || identity.tempScratch.includes('\\')) {
    throw new Error('portable evidence must not record an absolute temp path');
  }
  process.stdout.write(`${JSON.stringify({ check: 'pass', orders: MEASUREMENT_ORDERS.length })}\n`);
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function linuxProcessTreeRssBytes(rootPid) {
  if (process.platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 0) return undefined;
  const pending = [rootPid];
  const visited = new Set();
  let total = 0;
  while (pending.length > 0) {
    const pid = pending.pop();
    if (!pid || visited.has(pid)) continue;
    visited.add(pid);
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const rss = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(status);
      if (rss) total += Number(rss[1]) * 1024;
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8')
        .trim()
        .split(/\s+/u)
        .filter(Boolean)
        .map(Number);
      pending.push(...children);
    } catch {
      // A short-lived process may disappear between tree discovery and read.
    }
  }
  return total > 0 ? total : undefined;
}

async function runSample(root, mode) {
  const loadBefore = ambientLoadSnapshot();
  const sampleStartedAt = new Date().toISOString();
  const journalRoot = mkdtempSync(path.join(tmpdir(), 'workspai-measure-journal-'));
  const snapshotRoot = mkdtempSync(path.join(tmpdir(), 'workspai-measure-snapshot-'));
  const child = spawn(
    process.execPath,
    [vitestEntry, 'run', 'test/application/native-composition-sample.test.ts', '--reporter=dot'],
    {
      cwd: packageRoot,
      env: {
        ...process.env,
        WORKSPAI_GRAPH_MEASURE_ROOT: root,
        WORKSPAI_GRAPH_MEASURE_MODE: mode,
        WORKSPAI_GRAPH_JOURNAL_ROOT: journalRoot,
        WORKSPAI_GRAPH_SNAPSHOT_ROOT: snapshotRoot,
        ...(mode === 'rust'
          ? {
              WORKSPAI_GRAPH_COMPOSE_KERNEL: '1',
              WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT: '1',
            }
          : {
              WORKSPAI_GRAPH_COMPOSE_KERNEL: undefined,
              WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT: undefined,
            }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let stdout = '';
  let stderr = '';
  let spawnError;
  let processTreePeak = 0;
  let processTreeSamples = 0;
  const collect = (current, chunk) => {
    const next = current + chunk.toString('utf8');
    return next.length > 16 * 1024 * 1024 ? next.slice(-16 * 1024 * 1024) : next;
  };
  child.stdout.on('data', (chunk) => {
    stdout = collect(stdout, chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr = collect(stderr, chunk);
  });
  child.once('error', (error) => {
    spawnError = error;
  });
  const sampleTree = () => {
    const rss = linuxProcessTreeRssBytes(child.pid);
    if (rss !== undefined) {
      processTreeSamples += 1;
      processTreePeak = Math.max(processTreePeak, rss);
    }
  };
  sampleTree();
  const poll = setInterval(sampleTree, 20);
  const timeout = setTimeout(() => child.kill('SIGKILL'), 930_000);
  const exitCode = await new Promise((resolve) => {
    child.once('close', (code) => resolve(code ?? 1));
  });
  clearInterval(poll);
  clearTimeout(timeout);
  sampleTree();
  rmSync(journalRoot, { recursive: true, force: true });
  rmSync(snapshotRoot, { recursive: true, force: true });
  const combined = `${stdout}\n${stderr}`;
  const line = combined
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('MEASURE_SAMPLE='));
  if (!line) {
    if (spawnError) {
      throw new Error(`sample-spawn-error: ${spawnError.message}`);
    }
    const detail = stderr.trim() || stdout.trim() || 'sample-line-missing';
    throw new Error(`sample-missing:vitest-exit-${exitCode}:${detail}`);
  }
  let sample;
  try {
    sample = JSON.parse(line.slice('MEASURE_SAMPLE='.length));
  } catch (error) {
    throw new Error(
      `sample-invalid-json:${error instanceof Error ? error.message : 'parse'}:${line.slice(0, 120)}`
    );
  }
  const externalRssKnown = process.platform === 'linux' && processTreeSamples > 0;
  sample = {
    ...sample,
    loadBefore1: loadBefore.load1,
    loadBefore5: loadBefore.load5,
    loadBefore15: loadBefore.load15,
    ambientLoadRecordedAt: loadBefore.recordedAt,
    load1: loadBefore.load1,
    sampleStartedAt,
    sampleEndedAt: new Date().toISOString(),
    processTreeRssKnown: externalRssKnown,
    processTreeRssBytes: externalRssKnown ? processTreePeak : null,
    processTreePeakRssBytes: externalRssKnown ? processTreePeak : null,
    processTreeRssSampler:
      process.platform === 'linux' ? 'linux-proc-descendant-sum-v1' : 'unsupported',
    processTreeRssSamples: processTreeSamples,
  };
  const loadAfter = ambientLoadSnapshot();
  sample = {
    ...sample,
    loadAfter1: loadAfter.load1,
    loadAfter5: loadAfter.load5,
    loadAfter15: loadAfter.load15,
    workloadLoadRecordedAt: loadAfter.recordedAt,
    sampleEndLoad1: sample.sampleEndLoad1 ?? loadAfter.load1,
  };
  if (exitCode !== 0) {
    return {
      ...sample,
      vitestExitCode: exitCode,
      sampleCaptureFailed: false,
    };
  }
  return sample;
}

async function executeCampaign(root) {
  const identity = measurementIdentity(root);
  const requested = Number(argument('--orders') ?? MEASUREMENT_ORDERS.length);
  const orders = MEASUREMENT_ORDERS.slice(0, Number.isFinite(requested) ? requested : 0);
  const samples = [];
  for (const order of orders) {
    for (const mode of order) {
      const measured = await runSample(root, mode);
      samples.push({
        ...measured,
        sourceCommit: identity.sourceCommit,
        referenceCommit: identity.referenceCommit,
        referenceDirty: identity.referenceDirty,
        node: identity.node,
        binaryDigest: identity.binaryDigest,
        rustc: identity.rustc,
        platform: identity.platform,
        sourceTreeDigest: identity.sourceTreeDigest,
        sourceTreeDigestScope: identity.sourceTreeDigestScope,
        sourceTreeInputCount: identity.sourceTreeInputCount,
        nativeSourceDigest: identity.nativeSourceDigest,
        nativeSourceDigestScope: identity.nativeSourceDigestScope,
        nativeSourceInputCount: identity.nativeSourceInputCount,
        protocolVersion: identity.protocolVersion,
        snapshotFormat: identity.snapshotFormat,
        snapshotFormatVersion: identity.snapshotFormatVersion,
        portableIdentifierCodec: identity.portableIdentifierCodec,
        portableIdentifierCodecDigest: identity.portableIdentifierCodecDigest,
      });
    }
  }
  const payload = {
    ...identity,
    orders,
    samples,
    summary: summarizeSamples(samples),
    admitted: false,
    qualified: false,
  };
  const artifactPath = path.join(
    tmpdir(),
    `workspai-native-measure-${createHash('sha256').update(JSON.stringify(payload.samples)).digest('hex').slice(0, 16)}.json`
  );
  writeFileSync(artifactPath, `${JSON.stringify({ ...payload, artifactPath }, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({ ...payload, artifactPath }, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check-harness')) selfCheck();
  else if (process.argv.includes('--execute')) {
    const root = argument('--root');
    if (!root) {
      process.stderr.write('Missing --root\n');
      process.exitCode = 2;
    } else await executeCampaign(root);
  } else {
    process.stderr.write(
      'Usage: node scripts/measure-native-composition.mjs --check-harness | --execute --root <repository> [--orders N]\n'
    );
    process.exitCode = 2;
  }
}
