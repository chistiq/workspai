import { loadavg } from 'node:os';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import {
  buildComposeDiagnosticAccountingSample,
  attachProductCompositionScope,
  type ComposeDiagnosticAccountingSample,
} from '../../src/application/native-compose-diagnostic.js';

import type { SourceDeclarationsStructuralBatchProductSnapshot } from '../../src/providers/structural-source-batch-product-telemetry.js';

export const OPENBOT_DIAG_SAMPLE_PREFIX = 'DIAG_OPENBOT_SAMPLE=';

export type OpenBotDiagnosticHarnessSample = Readonly<{
  diagOn: boolean;
  compositionMs: number;
  wallMs: number;
  factDigest: string;
  contentDigest: string;
  repoBuildStatus: 'complete' | 'partial' | 'failed' | 'cancelled';
  sourceDeclarationsCollection?:
    'complete' | 'partial' | 'invalid' | 'failed' | 'cancelled' | 'not-run';
  loadBefore: Readonly<{
    load1: number;
    load5: number;
    load15: number;
    recordedAt: string;
  }>;
  accounting?: ComposeDiagnosticAccountingSample;
  sourceDeclarationsStructuralBatch?: SourceDeclarationsStructuralBatchProductSnapshot;
}>;

export function ambientLoadBefore(): OpenBotDiagnosticHarnessSample['loadBefore'] {
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  return Object.freeze({
    load1,
    load5,
    load15,
    recordedAt: new Date().toISOString(),
  });
}

export async function runOpenBotBuild(
  openBotRoot: string,
  diagOn: boolean
): Promise<{
  result: Awaited<ReturnType<typeof buildNodeRepoGraph>>;
  wallMs: number;
  compositionMs: number;
  diag: ReturnType<typeof buildComposeDiagnosticAccountingSample> | undefined;
}> {
  await disposeResidentSessions();
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = mkdtempSync(
    join(tmpdir(), `workspai-openbot-diag-journal-${diagOn ? 'on' : 'off'}-`)
  );
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = mkdtempSync(
    join(tmpdir(), `workspai-openbot-diag-snapshot-${diagOn ? 'on' : 'off'}-`)
  );
  process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
  process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
  if (process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE === undefined) {
    process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE = '1';
  }
  if (diagOn) process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
  else delete process.env.WORKSPAI_GRAPH_COMPOSE_DIAG;
  const started = performance.now();
  const result = await buildNodeRepoGraph({ root: openBotRoot });
  const owned = result.metrics.compositionTimings?.ownedComposeDiagnostic;
  const compositionMs = result.metrics.compositionMs ?? 0;
  return {
    result,
    wallMs: performance.now() - started,
    compositionMs,
    diag: owned
      ? buildComposeDiagnosticAccountingSample(attachProductCompositionScope(owned, compositionMs))
      : undefined,
  };
}

export function emitOpenBotHarnessSample(sample: OpenBotDiagnosticHarnessSample): void {
  const sampleFile = process.env.WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE_FILE;
  if (sampleFile) {
    writeFileSync(sampleFile, `${JSON.stringify(sample)}\n`, 'utf8');
  }
  process.stdout.write(`${OPENBOT_DIAG_SAMPLE_PREFIX}${JSON.stringify(sample)}\n`);
}
