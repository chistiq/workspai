#!/usr/bin/env node
/**
 * Fresh-process worker: parity (TS vs Rust) or isolated timing (ts | rust).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createNodeRustWasmGraphNativePort } from '../src/adapters/node/rust-wasm-engine.ts';
import {
  buildStructuralSourceOracle,
  sameStructuralSourceOracle,
} from '../src/providers/rust-structural-source-oracle.ts';
import { routeRustStructuralSourceDiagnostic } from '../src/providers/rust-structural-source-route.ts';
import { decodeRustStructuralSourceWire } from '../src/providers/rust-structural-source-wire.ts';
import { readUtf8Strict, resolvePortableFile } from './structural-shadow-openbot.mjs';

const mode = process.argv[2];
const payload = JSON.parse(process.env.WORKSPAI_STRUCTURAL_SHADOW_PAYLOAD ?? 'null');
if (!payload || (mode !== 'parity' && mode !== 'time-ts' && mode !== 'time-rust')) {
  process.stderr.write('invalid structural shadow worker invocation\n');
  process.exit(2);
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmUrl = pathToFileURL(path.join(packageRoot, 'dist/native/graph-engine.wasm'));
const absolutePath = resolvePortableFile(payload.openBotRoot, payload.locator);

function processPeakRssBytes() {
  const value = process.resourceUsage().maxRSS;
  return process.platform === 'darwin' ? value : value * 1024;
}

function observedRssPeakBytes() {
  return Math.max(process.memoryUsage().rss, processPeakRssBytes());
}

let source;
let inputBytes;
try {
  ({ source, inputBytes } = readUtf8Strict(absolutePath));
} catch {
  process.stdout.write(
    `${JSON.stringify({
      ok: false,
      rejection: 'utf8-decode-failed',
      rssPeak: observedRssPeakBytes(),
    })}\n`
  );
  process.exit(0);
}

function oracleFromWire(wire) {
  const decoded = decodeRustStructuralSourceWire(wire);
  return {
    truncated: false,
    declarations: decoded.declarations.map((d) => ({ ...d })),
    exportPairs: decoded.exportPairs.map((p) => [p[0], p[1]]),
    callSites: decoded.callSites.map((c) => ({ ...c })),
  };
}

async function run() {
  const rssStart = observedRssPeakBytes();
  let rssPeak = rssStart;
  const bumpRss = () => {
    rssPeak = Math.max(rssPeak, observedRssPeakBytes());
  };

  if (mode === 'time-ts') {
    const started = performance.now();
    buildStructuralSourceOracle(source, payload.language, payload.digest);
    bumpRss();
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        tsWallMs: performance.now() - started,
        inputBytes,
        rssPeak,
      })}\n`
    );
    return;
  }

  const native = await createNodeRustWasmGraphNativePort(wasmUrl);
  bumpRss();
  const analyze = native.analyzeStructuralSource;
  if (!analyze) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, rejection: 'native-unavailable', rssPeak })}\n`
    );
    return;
  }

  if (mode === 'time-rust') {
    const started = performance.now();
    const result = analyze.call(native, { source, language: payload.language });
    bumpRss();
    if (result.status === 'complete' && result.wire) {
      decodeRustStructuralSourceWire(result.wire);
    }
    const m = result.metrics ?? {};
    process.stdout.write(
      `${JSON.stringify({
        ok: result.status === 'complete',
        rejection: result.rejectionCode ?? result.status,
        rustWallMs: performance.now() - started,
        metrics: result.metrics,
        outputRetry: m.outputRetry ?? false,
        inputBytes,
        rssPeak,
      })}\n`
    );
    return;
  }

  const reference = buildStructuralSourceOracle(source, payload.language, payload.digest);
  bumpRss();
  const result = analyze.call(native, { source, language: payload.language });
  bumpRss();
  if (result.status !== 'complete' || !result.wire) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        rejection: result.rejectionCode ?? result.status,
        fallback: result.status === 'rejected' ? result.rejectionCode : undefined,
        metrics: result.metrics,
        inputBytes,
        rssPeak,
      })}\n`
    );
    return;
  }
  const route = routeRustStructuralSourceDiagnostic(
    source,
    payload.language,
    payload.digest,
    native
  );
  bumpRss();
  const decoded = oracleFromWire(result.wire);
  const parity = sameStructuralSourceOracle(reference, decoded);
  const m = result.metrics ?? {};
  const scanOk =
    m.scannerPasses === 1 &&
    m.scannerBytesConsumed === m.inputBytes &&
    m.lexicalBytesDecoded === m.inputBytes &&
    (m.maskedBytesRevisited ?? 0) === 0 &&
    (m.backwardScanBytes ?? 0) === 0 &&
    (m.consumerBytesDecoded ?? 0) <= m.inputBytes &&
    m.sourcePrepassCount === 0 &&
    m.retainedCharBufferBytes === 0 &&
    m.retainedOffsetBufferBytes === 0 &&
    m.retainedMaskedViewBytes === 0 &&
    m.maskedOutputBytesAllocated === 0;
  process.stdout.write(
    `${JSON.stringify({
      ok: parity && route.engine === 'rust-wasm' && scanOk,
      parity,
      routeReason: route.engine === 'typescript' ? route.reason : undefined,
      metrics: m,
      outputRetry: m.outputRetry ?? false,
      inputBytes,
      rssPeak,
    })}\n`
  );
}

run().catch((error) => {
  process.stdout.write(
    `${JSON.stringify({
      ok: false,
      rejection: 'worker-crash',
      message: error instanceof Error ? error.message : String(error),
      rssPeak: observedRssPeakBytes(),
    })}\n`
  );
});
