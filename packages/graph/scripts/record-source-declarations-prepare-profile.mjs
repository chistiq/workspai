#!/usr/bin/env node
/**
 * Cold OpenBot source-declarations prepare profile (schema v2, named-only gate).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { hostBinaryBasename } from './cargo-target-root.mjs';
import {
  measurementIdentity,
  verifyPackagedComposeGraphForMeasurement,
} from './measure-native-composition.mjs';
import { validateSourceDeclarationsStructuralBatchProductSnapshot } from '../dist/providers/index.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(packageRoot, '../..');

export const SOURCE_PREPARE_PROFILE_ARTIFACT_SCHEMA =
  'workspai.graph.source-declarations-prepare-profile-artifact.v1';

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

function parsePrepareProfileLine(combined) {
  const line = combined
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE='));
  if (!line) throw new Error('prepare-profile-line-missing');
  return JSON.parse(line.slice('WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE='.length));
}

export function recordSourceDeclarationsPrepareProfileArtifact(openBotRoot, artifactPath) {
  verifyPackagedComposeGraphForMeasurement(packageRoot, repositoryRoot);
  const identity = measurementIdentity(openBotRoot);
  const loadBefore = ambientLoadSnapshot();
  const journalRoot = mkdtempSync(path.join(tmpdir(), 'workspai-prepare-profile-journal-'));
  const snapshotRoot = mkdtempSync(path.join(tmpdir(), 'workspai-prepare-profile-snapshot-'));
  const sampleFile = path.join(journalRoot, 'sample.json');
  const vitestCli = path.resolve(repositoryRoot, 'node_modules', 'vitest', 'vitest.mjs');
  const profileArtifact = mkdtempSync(path.join(tmpdir(), 'workspai-prepare-profile-json-'));
  const profilePath = path.join(profileArtifact, 'profile.json');

  const result = spawnSync(
    process.execPath,
    [
      vitestCli,
      'run',
      'test/application/native-compose-diagnostic.test.ts',
      '-t',
      HARNESS_TEST,
      '--reporter=dot',
      '--pool=threads',
      '--maxWorkers=1',
    ],
    {
      cwd: packageRoot,
      env: {
        ...process.env,
        WORKSPAI_GRAPH_OPENBOT_ROOT: openBotRoot,
        WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE: 'accounting',
        WORKSPAI_GRAPH_JOURNAL_ROOT: journalRoot,
        WORKSPAI_GRAPH_SNAPSHOT_ROOT: snapshotRoot,
        WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE_FILE: sampleFile,
        WORKSPAI_GRAPH_COMPOSE_DIAG: '1',
        WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE: '1',
        WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE_ARTIFACT: profilePath,
        WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE: '1',
        WORKSPAI_GRAPH_OPENBOT_REQUIRE_COMPLETE: '1',
        WORKSPAI_GRAPH_COMPOSE_BIN: path.join(
          packageRoot,
          'dist/native',
          hostBinaryBasename('graph-compose-graph')
        ),
      },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }
  );
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.error || result.status !== 0) {
    throw new Error(
      `prepare-profile harness failed: ${String(result.error ?? `exit ${String(result.status)}`)}\n${combined}`
    );
  }
  if (/Tests\s+\d+\s+skipped/u.test(combined) && !/\d+\s+passed/u.test(combined)) {
    throw new Error(
      'prepare-profile harness skipped (native compose-graph unavailable or WORKSPAI_GRAPH_OPENBOT_ROOT unset)'
    );
  }
  const profile = parsePrepareProfileLine(combined);
  const onDisk = JSON.parse(readFileSync(profilePath, 'utf8'));
  if (onDisk.schema !== profile.schema) throw new Error('prepare-profile-artifact-schema-mismatch');
  const sample = JSON.parse(readFileSync(sampleFile, 'utf8'));
  const structuralBatchProduct = sample.sourceDeclarationsStructuralBatch ?? null;
  if (!structuralBatchProduct) {
    throw new Error('prepare-profile-missing-structural-batch-product');
  }
  validateSourceDeclarationsStructuralBatchProductSnapshot(structuralBatchProduct);

  const repoComplete = sample.repoBuildStatus === 'complete';
  const sourceDeclarationsComplete = sample.sourceDeclarationsCollection === 'complete';
  const collectionFailed = Array.isArray(sample.collectionFailed)
    ? sample.collectionFailed.length > 0
    : false;
  const qualificationEligible =
    identity.referenceClean === true &&
    repoComplete &&
    sourceDeclarationsComplete &&
    !collectionFailed;

  if (!sourceDeclarationsComplete) {
    throw new Error(
      `prepare-profile-requires-source-declarations-complete (repo=${String(sample.repoBuildStatus)}, source-declarations=${String(sample.sourceDeclarationsCollection)})`
    );
  }

  const artifactClass = qualificationEligible ? 'qualification' : 'diagnostic';
  if (!qualificationEligible) {
    process.stderr.write(
      `prepare-profile-artifact-class=diagnostic (referenceClean=${String(identity.referenceClean)}, repo=${String(sample.repoBuildStatus)}; not eligible for parity/performance gates)\n`
    );
  }

  const payload = Object.freeze({
    schema: SOURCE_PREPARE_PROFILE_ARTIFACT_SCHEMA,
    recordedAt: new Date().toISOString(),
    openBotRoot,
    artifactClass,
    qualificationEligible,
    repoBuildStatus: sample.repoBuildStatus,
    sourceDeclarationsCollection: sample.sourceDeclarationsCollection,
    loadBefore,
    profile: onDisk,
    structuralBatchProduct,
    identity: Object.freeze({
      binaryDigest: identity.binaryDigest,
      sourceCommit: identity.sourceCommit,
      referenceCommit: identity.referenceCommit,
      referenceRoot: identity.referenceRoot,
      referenceClean: identity.referenceClean,
      referenceContentDigest: identity.referenceContentDigest,
      sourceTreeDigest: identity.sourceTreeDigest,
      nativeSourceDigest: identity.nativeSourceDigest,
      packagedBinaryEvidence: identity.packagedBinaryEvidence,
    }),
  });

  writeFileSync(artifactPath, `${JSON.stringify({ ...payload, artifactPath }, null, 2)}\n`, 'utf8');
  if (!qualificationEligible) {
    throw new Error(
      `prepare-profile-qualification-blocked: artifactClass=diagnostic referenceClean=${String(identity.referenceClean)} repo=${String(sample.repoBuildStatus)}`
    );
  }
  return artifactPath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const openBotRoot = process.argv[2] ?? process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '';
  const artifactFlag = process.argv.indexOf('--artifact');
  const artifactPath =
    artifactFlag >= 0
      ? process.argv[artifactFlag + 1]
      : path.join(tmpdir(), 'workspai-openbot-prepare-profile-v2.json');
  if (!openBotRoot) {
    process.stderr.write(
      'usage: record-source-declarations-prepare-profile.mjs <openbot-root> [--artifact <path>]\n'
    );
    process.exitCode = 2;
  } else {
    try {
      const resolved = recordSourceDeclarationsPrepareProfileArtifact(openBotRoot, artifactPath);
      process.stdout.write(`${readFileSync(resolved, 'utf8')}\n`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
