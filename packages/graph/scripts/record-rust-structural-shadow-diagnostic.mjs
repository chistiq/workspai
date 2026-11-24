#!/usr/bin/env node
/**
 * Structural source shadow diagnostic: SSA2 manifest corpus and/or OpenBot product inventory.
 * G8 blocked — no prepare hook.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createNodeRustWasmGraphNativePort } from '../src/adapters/node/rust-wasm-engine.ts';
import { validateStructuralSourceFixtureManifest } from '../fixtures/rust-structural-source/manifest-contract.ts';
import { routeRustStructuralSourceDiagnostic } from '../src/providers/rust-structural-source-route.ts';
import {
  buildStructuralSourceOracle,
  sameStructuralSourceOracle,
} from '../src/providers/rust-structural-source-oracle.ts';
import { decodeRustStructuralSourceWire } from '../src/providers/rust-structural-source-wire.ts';
import {
  collectOpenBotMatrixInventory,
  EXPECTED_OPENBOT_COMMIT,
  median,
  percentile95,
  readUtf8Strict,
  resolvePortableFile,
  slowestEntries,
  verifyOpenBotReference,
} from './structural-shadow-openbot.mjs';
import {
  measurementIdentity,
  verifyPackagedComposeGraphForMeasurement,
} from './measure-native-composition.mjs';

export const STRUCTURAL_SHADOW_ARTIFACT_SCHEMA =
  'workspai.graph.structural-source-shadow-diagnostic.v2';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(packageRoot, '../..');
const manifestPath = path.join(packageRoot, 'fixtures/rust-structural-source/manifest.ssa2.json');
const wasmUrl = pathToFileURL(path.join(packageRoot, 'dist/native/graph-engine.wasm'));
const workerPath = path.join(packageRoot, 'scripts/structural-shadow-file-worker.mjs');

function parseArgs(argv) {
  const rootFlag = argv.indexOf('--root');
  const artifactFlag = argv.indexOf('--artifact');
  const commitFlag = argv.indexOf('--expected-commit');
  const pairsFlag = argv.indexOf('--pairs');
  const timingPairs = pairsFlag >= 0 ? Number(argv[pairsFlag + 1]) : 3;
  if (!Number.isSafeInteger(timingPairs) || timingPairs < 1 || timingPairs > 9) {
    throw new Error('structural-shadow-pairs');
  }
  return {
    root: rootFlag >= 0 ? argv[rootFlag + 1] : undefined,
    artifact:
      artifactFlag >= 0
        ? argv[artifactFlag + 1]
        : path.join(tmpdir(), 'workspai-structural-shadow-diagnostic.json'),
    expectedCommit: commitFlag >= 0 ? argv[commitFlag + 1] : EXPECTED_OPENBOT_COMMIT,
    timingPairs,
  };
}

function spawnWorker(mode, payload) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', workerPath, mode], {
    cwd: packageRoot,
    env: {
      ...process.env,
      WORKSPAI_STRUCTURAL_SHADOW_PAYLOAD: JSON.stringify(payload),
    },
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.status !== 0) {
    throw new Error(`structural-shadow-worker-${mode}-exit-${String(result.status)}\n${combined}`);
  }
  const line = combined
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) throw new Error(`structural-shadow-worker-${mode}-empty`);
  return JSON.parse(line);
}

function scanMetricsOk(metrics) {
  if (!metrics) return false;
  return (
    metrics.scannerPasses === 1 &&
    metrics.scannerBytesConsumed === metrics.inputBytes &&
    metrics.lexicalBytesDecoded === metrics.inputBytes &&
    (metrics.maskedBytesRevisited ?? 0) === 0 &&
    (metrics.backwardScanBytes ?? 0) === 0 &&
    (metrics.consumerBytesDecoded ?? 0) <= metrics.inputBytes &&
    metrics.sourcePrepassCount === 0 &&
    metrics.retainedCharBufferBytes === 0 &&
    metrics.retainedOffsetBufferBytes === 0 &&
    metrics.retainedMaskedViewBytes === 0 &&
    metrics.maskedOutputBytesAllocated === 0
  );
}

async function runManifestCorpus(native) {
  const manifest = validateStructuralSourceFixtureManifest(
    JSON.parse(readFileSync(manifestPath, 'utf8'))
  );
  let mismatches = 0;
  let rejections = 0;
  let retries = 0;
  const report = [];
  const analyze = native.analyzeStructuralSource;
  for (const item of manifest.cases) {
    if (!analyze) {
      rejections += 1;
      continue;
    }
    const result = analyze.call(native, { source: item.source, language: item.language });
    if (result.status !== 'complete') {
      rejections += 1;
      report.push({ id: item.id, status: result.status, code: result.rejectionCode });
      continue;
    }
    if (result.metrics?.outputRetry) retries += 1;
    const m = result.metrics ?? {};
    const route = routeRustStructuralSourceDiagnostic(
      item.source,
      item.language,
      item.contentDigest,
      native
    );
    if (route.engine !== 'rust-wasm' || !scanMetricsOk(m)) {
      mismatches += 1;
      report.push({
        id: item.id,
        route: route.engine === 'typescript' ? route.reason : 'scan-metrics',
      });
      continue;
    }
    const decoded = decodeRustStructuralSourceWire(result.wire);
    const reference = buildStructuralSourceOracle(item.source, item.language, item.contentDigest);
    if (
      !sameStructuralSourceOracle(reference, {
        truncated: false,
        declarations: decoded.declarations.map((d) => ({ ...d })),
        exportPairs: decoded.exportPairs.map((p) => [p[0], p[1]]),
        callSites: decoded.callSites.map((c) => ({ ...c })),
      })
    ) {
      mismatches += 1;
    }
    report.push({
      id: item.id,
      scannerPasses: m.scannerPasses,
      scannerBytesConsumed: m.scannerBytesConsumed,
      inputBytes: m.inputBytes,
      maskedOutputBytesAllocated: m.maskedOutputBytesAllocated,
      outputRetry: m.outputRetry ?? false,
    });
  }
  return {
    summary: Object.freeze({
      corpus: 'ssa2-fixture-manifest',
      cases: manifest.cases.length,
      mismatches,
      rejections,
      fallbacks: 0,
      outputRetries: retries,
      manifestDigest: createHash('sha256').update(readFileSync(manifestPath)).digest('hex'),
    }),
    report,
  };
}

async function runOpenBotShadow(openBotRoot, expectedCommit, timingPairs) {
  verifyPackagedComposeGraphForMeasurement(packageRoot, repositoryRoot);
  const reference = verifyOpenBotReference(openBotRoot, expectedCommit);
  const identity = measurementIdentity(openBotRoot);
  const wasmBytes = readFileSync(path.join(packageRoot, 'dist/native/graph-engine.wasm'));
  const inventory = await collectOpenBotMatrixInventory(openBotRoot);

  let mismatches = 0;
  let rejections = 0;
  let fallbacks = 0;
  let retries = 0;
  let parityRssPeak = 0;
  let typescriptRssPeak = 0;
  let rustRssPeak = 0;
  const perFile = [];
  const byLanguage = new Map();

  for (let index = 0; index < inventory.files.length; index += 1) {
    const file = inventory.files[index];
    const absolutePath = resolvePortableFile(openBotRoot, file.locator);
    let inputBytes = file.inputBytes;
    try {
      ({ inputBytes } = readUtf8Strict(absolutePath));
    } catch {
      rejections += 1;
      perFile.push(
        Object.freeze({
          locator: file.locator,
          digest: file.digest,
          language: file.language,
          rejection: 'utf8-decode-failed',
        })
      );
      continue;
    }

    const payload = Object.freeze({
      openBotRoot,
      locator: file.locator,
      digest: file.digest,
      language: file.language,
    });

    const parity = spawnWorker('parity', payload);
    parityRssPeak = Math.max(parityRssPeak, parity.rssPeak ?? 0);
    const tsSamples = [];
    const rustSamples = [];
    let rustTimingRetry = false;
    let rustTimingOk = true;
    for (let pair = 0; pair < timingPairs; pair += 1) {
      const timingOrder =
        (index + pair) % 2 === 0 ? ['time-ts', 'time-rust'] : ['time-rust', 'time-ts'];
      for (const mode of timingOrder) {
        const timed = spawnWorker(mode, payload);
        if (mode === 'time-ts') {
          typescriptRssPeak = Math.max(typescriptRssPeak, timed.rssPeak ?? 0);
          if (Number.isFinite(timed.tsWallMs)) tsSamples.push(timed.tsWallMs);
        } else {
          rustRssPeak = Math.max(rustRssPeak, timed.rssPeak ?? 0);
          if (Number.isFinite(timed.rustWallMs)) rustSamples.push(timed.rustWallMs);
          rustTimingRetry ||= Boolean(timed.outputRetry);
          rustTimingOk &&= timed.ok !== false && timed.rejection !== 'worker-crash';
        }
      }
    }
    const tsWallMs = median(tsSamples);
    const rustWallMs = median(rustSamples);

    const fileRetry = Boolean(parity.outputRetry || rustTimingRetry);
    if (fileRetry) retries += 1;
    if (parity.rejection) rejections += 1;
    else if (parity.routeReason) fallbacks += 1;
    else if (!parity.ok) mismatches += 1;
    else if (!rustTimingOk) rejections += 1;

    const langStats = byLanguage.get(file.language) ?? {
      files: 0,
      bytes: 0,
      mismatches: 0,
      rejections: 0,
      fallbacks: 0,
    };
    langStats.files += 1;
    langStats.bytes += inputBytes;
    if (parity.rejection) langStats.rejections += 1;
    else if (parity.routeReason) langStats.fallbacks += 1;
    else if (!parity.ok) langStats.mismatches += 1;
    else if (!rustTimingOk) langStats.rejections += 1;
    byLanguage.set(file.language, langStats);

    perFile.push(
      Object.freeze({
        locator: file.locator,
        digest: file.digest,
        language: file.language,
        inputBytes,
        parity: parity.ok,
        routeReason: parity.routeReason,
        rejection: parity.rejection,
        scannerPasses: parity.metrics?.scannerPasses,
        scannerBytesConsumed: parity.metrics?.scannerBytesConsumed,
        lexicalBytesDecoded: parity.metrics?.lexicalBytesDecoded,
        maskedBytesRevisited: parity.metrics?.maskedBytesRevisited,
        backwardScanBytes: parity.metrics?.backwardScanBytes,
        consumerBytesDecoded: parity.metrics?.consumerBytesDecoded,
        sourcePrepassCount: parity.metrics?.sourcePrepassCount,
        retainedCharBufferBytes: parity.metrics?.retainedCharBufferBytes,
        retainedOffsetBufferBytes: parity.metrics?.retainedOffsetBufferBytes,
        retainedMaskedViewBytes: parity.metrics?.retainedMaskedViewBytes,
        maskedOutputBytesAllocated: parity.metrics?.maskedOutputBytesAllocated,
        outputRetry: fileRetry,
        tsWallMs,
        rustWallMs,
        tsWallSamplesMs: tsSamples,
        rustWallSamplesMs: rustSamples,
      })
    );
  }

  const tsTimes = perFile.map((entry) => entry.tsWallMs).filter(Number.isFinite);
  const rustTimes = perFile.map((entry) => entry.rustWallMs).filter(Number.isFinite);
  const totalBytes = perFile.reduce((sum, entry) => sum + (entry.inputBytes ?? 0), 0);
  const totalLexicalBytesDecoded = perFile.reduce(
    (sum, entry) => sum + (entry.lexicalBytesDecoded ?? 0),
    0
  );
  const totalConsumerBytesDecoded = perFile.reduce(
    (sum, entry) => sum + (entry.consumerBytesDecoded ?? 0),
    0
  );
  const latencyByInputBytes = [
    [0, 1_024, '<1KiB'],
    [1_024, 4_096, '1-4KiB'],
    [4_096, 16_384, '4-16KiB'],
    [16_384, 65_536, '16-64KiB'],
    [65_536, Number.POSITIVE_INFINITY, '>=64KiB'],
  ].map(([lower, upper, label]) => {
    const cohort = perFile.filter((entry) => entry.inputBytes >= lower && entry.inputBytes < upper);
    const typescript = cohort.map((entry) => entry.tsWallMs).filter(Number.isFinite);
    const rust = cohort.map((entry) => entry.rustWallMs).filter(Number.isFinite);
    const typescriptMedian = median(typescript);
    const rustMedian = median(rust);
    return Object.freeze({
      label,
      files: cohort.length,
      inputBytes: cohort.reduce((sum, entry) => sum + entry.inputBytes, 0),
      typescriptMedianMs: typescriptMedian,
      rustMedianMs: rustMedian,
      rustMedianDeltaPct:
        Number.isFinite(typescriptMedian) && typescriptMedian > 0
          ? (rustMedian / typescriptMedian - 1) * 100
          : undefined,
    });
  });

  const aggregate = Object.freeze({
    fileCount: inventory.files.length,
    measuredFiles: perFile.length,
    totalInputBytes: totalBytes,
    decodedBytes: Object.freeze({
      lexical: totalLexicalBytesDecoded,
      consumer: totalConsumerBytesDecoded,
      total: totalLexicalBytesDecoded + totalConsumerBytesDecoded,
      amplification:
        totalBytes > 0 ? (totalLexicalBytesDecoded + totalConsumerBytesDecoded) / totalBytes : 0,
    }),
    mismatches,
    rejections,
    fallbacks,
    outputRetryCount: retries,
    outputRetryRate: inventory.files.length > 0 ? retries / inventory.files.length : 0,
    perLanguage: Object.fromEntries(
      [...byLanguage.entries()].map(([language, stats]) => [language, Object.freeze({ ...stats })])
    ),
    latencyMs: Object.freeze({
      typescript: Object.freeze({
        median: median(tsTimes),
        p95: percentile95(tsTimes),
        max: tsTimes.length ? Math.max(...tsTimes) : undefined,
      }),
      rust: Object.freeze({
        median: median(rustTimes),
        p95: percentile95(rustTimes),
        max: rustTimes.length ? Math.max(...rustTimes) : undefined,
      }),
    }),
    latencyByInputBytes,
    slowestByRustWallMs: slowestEntries(perFile, 'rustWallMs'),
    slowestByTypescriptWallMs: slowestEntries(perFile, 'tsWallMs'),
    timingPairs,
    rssPeakBytes: Object.freeze({
      parity: parityRssPeak,
      typescript: typescriptRssPeak,
      rust: rustRssPeak,
      rustMinusTypescript: rustRssPeak - typescriptRssPeak,
    }),
  });

  const acceptance = Object.freeze({
    pass:
      mismatches === 0 &&
      rejections === 0 &&
      fallbacks === 0 &&
      retries === 0 &&
      perFile.every(
        (entry) =>
          entry.rejection === undefined &&
          entry.parity &&
          entry.scannerPasses === 1 &&
          entry.scannerBytesConsumed === entry.inputBytes &&
          entry.lexicalBytesDecoded === entry.inputBytes &&
          (entry.maskedBytesRevisited ?? 0) === 0 &&
          (entry.backwardScanBytes ?? 0) === 0 &&
          (entry.consumerBytesDecoded ?? 0) <= entry.inputBytes &&
          entry.sourcePrepassCount === 0 &&
          entry.retainedCharBufferBytes === 0 &&
          entry.retainedOffsetBufferBytes === 0 &&
          entry.retainedMaskedViewBytes === 0 &&
          entry.maskedOutputBytesAllocated === 0
      ),
  });

  return Object.freeze({
    schema: STRUCTURAL_SHADOW_ARTIFACT_SCHEMA,
    recordedAt: new Date().toISOString(),
    corpus: 'openbot-product-inventory',
    reference: Object.freeze({
      root: path.resolve(reference.root),
      commit: reference.commit,
      expectedCommit,
    }),
    identity: Object.freeze({
      sourceCommit: identity.sourceCommit,
      referenceCommit: identity.referenceCommit,
      referenceContentDigest: identity.referenceContentDigest,
      sourceTreeDigest: identity.sourceTreeDigest,
      nativeSourceDigest: identity.nativeSourceDigest,
      binaryDigest: identity.binaryDigest,
      wasmSha256: createHash('sha256').update(wasmBytes).digest('hex'),
      wasmByteLength: wasmBytes.byteLength,
    }),
    inventory: Object.freeze({
      schema: inventory.schema,
      fileCount: inventory.fileCount,
    }),
    aggregate,
    acceptance,
    files: perFile,
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const native = await createNodeRustWasmGraphNativePort(wasmUrl);
  const manifestReport = await runManifestCorpus(native);

  let openBotReport;
  if (args.root) {
    openBotReport = await runOpenBotShadow(args.root, args.expectedCommit, args.timingPairs);
  }

  const payload = Object.freeze({
    schema: STRUCTURAL_SHADOW_ARTIFACT_SCHEMA,
    recordedAt: new Date().toISOString(),
    manifest: manifestReport,
    openBot: openBotReport ?? null,
  });

  writeFileSync(args.artifact, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  process.stdout.write(`${readFileSync(args.artifact, 'utf8')}\n`);

  const manifestFail =
    manifestReport.summary.mismatches !== 0 ||
    manifestReport.summary.rejections !== 0 ||
    manifestReport.summary.outputRetries !== 0;
  const openBotFail = openBotReport && !openBotReport.acceptance.pass;
  if (manifestFail || openBotFail) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
