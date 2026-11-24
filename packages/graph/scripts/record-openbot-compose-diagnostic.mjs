#!/usr/bin/env node
/**
 * Records full OpenBot compose diagnostic attribution and balanced diag-off/on overhead.
 * Each sample runs in a fresh vitest process with fresh journal and snapshot roots.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  measurementIdentity,
  median,
  verifyPackagedComposeGraphForMeasurement,
} from './measure-native-composition.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(packageRoot, '../..');

export const COMPOSE_DIAG_ARTIFACT_SCHEMA = 'workspai.graph.native-compose-diagnostic-artifact.v1';

/** Balanced overhead transitions (fresh process per step). */
export const BALANCED_DIAG_OVERHEAD_PAIRS = Object.freeze([
  Object.freeze(['off', 'on']),
  Object.freeze(['on', 'off']),
  Object.freeze(['off', 'on']),
  Object.freeze(['on', 'off']),
]);

const HARNESS_TEST = 'openbot diagnostic harness sample';

function ambientLoadSnapshot() {
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  return Object.freeze({
    load1,
    load5,
    load15,
    recordedAt: new Date().toISOString(),
  });
}

function parseHarnessSample(combined) {
  const line = combined
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('DIAG_OPENBOT_SAMPLE='));
  if (!line) throw new Error('harness-sample-missing');
  return JSON.parse(line.slice('DIAG_OPENBOT_SAMPLE='.length));
}

function harnessEnv(openBotRoot, mode, journalRoot, snapshotRoot, sampleFile, envBase) {
  const env = {
    ...envBase,
    WORKSPAI_GRAPH_OPENBOT_ROOT: openBotRoot,
    WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE: mode,
    WORKSPAI_GRAPH_JOURNAL_ROOT: journalRoot,
    WORKSPAI_GRAPH_SNAPSHOT_ROOT: snapshotRoot,
    WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE_FILE: sampleFile,
  };
  if (mode === 'off') {
    delete env.WORKSPAI_GRAPH_OPENBOT_DIAG;
    delete env.WORKSPAI_GRAPH_OPENBOT_DIAG_STRICT;
  } else {
    env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
    delete env.WORKSPAI_GRAPH_OPENBOT_DIAG_STRICT;
  }
  return env;
}

function runHarnessStep(openBotRoot, mode, envBase) {
  const journalRoot = mkdtempSync(path.join(tmpdir(), 'workspai-diag-artifact-journal-'));
  const snapshotRoot = mkdtempSync(path.join(tmpdir(), 'workspai-diag-artifact-snapshot-'));
  const sampleFile = path.join(journalRoot, 'sample.json');
  const vitestCli = path.resolve(repositoryRoot, 'node_modules', 'vitest', 'vitest.mjs');
  const loadBefore = ambientLoadSnapshot();
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    [
      vitestCli,
      'run',
      'test/application/native-compose-diagnostic.test.ts',
      '-t',
      HARNESS_TEST,
      '--reporter=dot',
      '--pool=forks',
      '--maxWorkers=1',
    ],
    {
      cwd: packageRoot,
      env: harnessEnv(openBotRoot, mode, journalRoot, snapshotRoot, sampleFile, envBase),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }
  );
  const wallMs = Date.now() - started;
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.error || result.status !== 0) {
    throw new Error(
      `harness ${mode} failed: ${String(result.error ?? `exit ${String(result.status)}`)}\n${combined}`
    );
  }
  const sample = existsSync(sampleFile)
    ? JSON.parse(readFileSync(sampleFile, 'utf8'))
    : parseHarnessSample(combined);
  return Object.freeze({
    ...sample,
    harnessWallMs: wallMs,
    loadBeforeRecordedAtCapture: loadBefore.recordedAt,
    journalRoot,
    snapshotRoot,
  });
}

function digestParity(samples) {
  const reference = samples.find((entry) => entry.contentDigest)?.contentDigest ?? '';
  const mismatches = samples.filter(
    (entry) => entry.contentDigest && entry.contentDigest !== reference
  );
  return Object.freeze({
    ok: Boolean(reference) && mismatches.length === 0,
    referenceContentDigest: reference,
    referenceFactDigest: samples.find((entry) => entry.factDigest)?.factDigest ?? '',
    sampleCount: samples.length,
    mismatches: mismatches.map((entry) => ({
      diagOn: entry.diagOn,
      contentDigest: entry.contentDigest,
    })),
  });
}

function summarizeOverhead(pairs) {
  const diagOnMinusOff = pairs
    .map((pair) => pair.diagOnMinusOffMs)
    .filter((value) => Number.isFinite(value));
  const onDeltas = pairs
    .filter((pair) => pair.transition === 'off-on')
    .map((pair) => pair.diagOnMinusOffMs)
    .filter((value) => Number.isFinite(value));
  const offDeltas = pairs
    .filter((pair) => pair.transition === 'on-off')
    .map((pair) => pair.diagOnMinusOffMs)
    .filter((value) => Number.isFinite(value));
  return Object.freeze({
    pairCount: pairs.length,
    medianDiagOnMinusOffMs: median(diagOnMinusOff),
    medianDiagOnOverheadMs: median(onDeltas),
    medianDiagOffOverheadMs: median(offDeltas),
    diagOnMinusOffSamples: diagOnMinusOff,
    onDeltaSamples: onDeltas,
    offDeltaSamples: offDeltas,
  });
}

export function recordOpenBotComposeDiagnosticArtifact(openBotRoot, artifactPath) {
  verifyPackagedComposeGraphForMeasurement(packageRoot, repositoryRoot);
  const identity = measurementIdentity(openBotRoot);
  const loadAtRecord = ambientLoadSnapshot();
  const executionOrder = [];
  const overheadSamples = [];
  const overheadPairs = [];
  const subprocessEnvBase = { ...process.env };
  delete subprocessEnvBase.WORKSPAI_GRAPH_OPENBOT_DIAG;
  delete subprocessEnvBase.WORKSPAI_GRAPH_OPENBOT_DIAG_STRICT;
  delete subprocessEnvBase.WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE;

  for (const [from, to] of BALANCED_DIAG_OVERHEAD_PAIRS) {
    executionOrder.push(`overhead:${from}`);
    const fromSample = runHarnessStep(openBotRoot, from, subprocessEnvBase);
    overheadSamples.push(fromSample);
    executionOrder.push(`overhead:${to}`);
    const toSample = runHarnessStep(openBotRoot, to, subprocessEnvBase);
    overheadSamples.push(toSample);
    const transition = `${from}-${to}`;
    const diagOnMs = from === 'on' ? fromSample.compositionMs : toSample.compositionMs;
    const diagOffMs = from === 'off' ? fromSample.compositionMs : toSample.compositionMs;
    overheadPairs.push(
      Object.freeze({
        transition,
        fromDiagOn: from === 'on',
        toDiagOn: to === 'on',
        fromCompositionMs: fromSample.compositionMs,
        toCompositionMs: toSample.compositionMs,
        deltaCompositionMs: toSample.compositionMs - fromSample.compositionMs,
        diagOnMinusOffMs: diagOnMs - diagOffMs,
        fromLoadBefore: fromSample.loadBefore,
        toLoadBefore: toSample.loadBefore,
      })
    );
  }

  executionOrder.push('attribution:diag-on');
  const attributionRun = runHarnessStep(openBotRoot, 'accounting', subprocessEnvBase);
  if (!attributionRun.accounting) throw new Error('attribution-accounting-missing');

  const allDigestSamples = [...overheadSamples, attributionRun];
  const parity = digestParity(allDigestSamples);
  if (!parity.ok) throw new Error('digest-parity-failed');

  const payload = Object.freeze({
    schema: COMPOSE_DIAG_ARTIFACT_SCHEMA,
    recordedAt: new Date().toISOString(),
    openBotRoot,
    binaryDigest: identity.binaryDigest,
    sourceCommit: identity.sourceCommit,
    referenceCommit: identity.referenceCommit,
    referenceRoot: identity.referenceRoot,
    referenceClean: identity.referenceClean,
    referenceDirty: identity.referenceDirty,
    referenceContentDigest: identity.referenceContentDigest,
    loadAtRecord,
    executionOrder: Object.freeze([...executionOrder]),
    attribution: Object.freeze({
      compositionMs: attributionRun.compositionMs,
      factDigest: attributionRun.factDigest,
      contentDigest: attributionRun.contentDigest,
      loadBefore: attributionRun.loadBefore,
      accounting: attributionRun.accounting,
    }),
    overhead: Object.freeze({
      pairs: overheadPairs,
      summary: summarizeOverhead(overheadPairs),
    }),
    digestParity: parity,
    identity,
  });

  const resolvedPath =
    artifactPath ??
    path.join(
      tmpdir(),
      `workspai-compose-diagnostic-artifact-${createHash('sha256').update(JSON.stringify(payload.executionOrder)).digest('hex').slice(0, 12)}.json`
    );
  writeFileSync(
    resolvedPath,
    `${JSON.stringify({ ...payload, artifactPath: resolvedPath }, null, 2)}\n`,
    'utf8'
  );
  process.stdout.write(`DIAG_ACCOUNTING=${JSON.stringify(attributionRun.accounting)}\n`);
  process.stdout.write(`${JSON.stringify({ ...payload, artifactPath: resolvedPath }, null, 2)}\n`);
  return resolvedPath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const openBotRoot = process.argv[2] ?? process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '';
  const artifactFlag = process.argv.indexOf('--artifact');
  const artifactPath = artifactFlag >= 0 ? process.argv[artifactFlag + 1] : undefined;
  if (!openBotRoot) {
    process.stderr.write(
      'usage: record-openbot-compose-diagnostic.mjs <openbot-root> [--artifact <path>]\n'
    );
    process.exitCode = 2;
  } else {
    try {
      recordOpenBotComposeDiagnosticArtifact(openBotRoot, artifactPath);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
