import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  encodeNativeCompactPartitionFacts,
  partitionCompactWarmKey,
  partitionFingerprintCompactV3,
} from '../../src/application/compact-native-partition.js';
import type { GraphCompositionRequest } from '../../src/application/composition-types.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import {
  NativePartitionSession,
  projectExplicitPartitions,
} from '../../src/application/native-partition-session.js';
import { resolveVerifiedComposeBinary } from '../../src/application/owned-composition.js';
import {
  partitionIdFor,
  requestForFacts,
  verifiedComposeBinaryReady,
} from './fixtures/replay-stream-fixture.js';

const PARTITIONS = Number(process.env.WORKSPAI_GRAPH_BASELINE_PARTITIONS ?? '64');
const ROUNDS = Number(process.env.WORKSPAI_GRAPH_BASELINE_ROUNDS ?? '3');
const OUT =
  process.env.WORKSPAI_GRAPH_BASELINE_OUT ??
  join(tmpdir(), 'workspai-resident-phase-baseline.json');
const packageRoot = join(fileURLToPath(new URL('../..', import.meta.url)));
const repositoryRoot = join(packageRoot, '../..');
const requireFromPackage = createRequire(join(packageRoot, 'package.json'));

function nodeRssBytes(): number | undefined {
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(status);
    return match ? Number(match[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

function median(values: readonly number[]): number | undefined {
  const ordered = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (ordered.length === 0) return undefined;
  const mid = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0 ? (ordered[mid - 1]! + ordered[mid]!) / 2 : ordered[mid];
}

function runGit(args: string[], cwd: string): { status: number; stdout: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? '').trim(),
  };
}

function measurementIdentitySnapshot(): Record<string, unknown> {
  const binary = resolveVerifiedComposeBinary();
  const binaryPath = binary && !('problem' in binary) ? binary.path : undefined;
  let binarySha = '';
  let embeddedSourceTreeDigest = '';
  let nativeSourceTreeDigest = '';
  if (binaryPath && existsSync(binaryPath)) {
    binarySha = createHash('sha256').update(readFileSync(binaryPath)).digest('hex');
    const sidecar = `${binaryPath}.sha256`;
    if (existsSync(sidecar)) {
      binarySha = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0] ?? binarySha;
    }
    try {
      const artifact = requireFromPackage('./scripts/native-binary-artifact.mjs') as {
        readBuildIdentity: (path: string) => string;
        parseComposeBuildIdentity: (line: string) => { sourceTreeDigest?: string };
        nativeSourceTreeDigest: () => string;
      };
      const identity = artifact.parseComposeBuildIdentity(artifact.readBuildIdentity(binaryPath));
      embeddedSourceTreeDigest = identity.sourceTreeDigest ?? '';
      nativeSourceTreeDigest = artifact.nativeSourceTreeDigest();
    } catch {
      // Identity helpers unavailable in this host layout.
    }
  }
  const head = runGit(['rev-parse', 'HEAD'], repositoryRoot);
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  return {
    measuredAt: new Date().toISOString(),
    sourceCommit: head.status === 0 ? head.stdout : '',
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    pid: process.pid,
    loadavg: { load1, load5, load15 },
    binaryPath: binaryPath ? binaryPath.slice(binaryPath.lastIndexOf('/') + 1) : null,
    binarySha256: binarySha || null,
    embeddedSourceTreeDigest: embeddedSourceTreeDigest || null,
    nativeSourceTreeDigest: nativeSourceTreeDigest || null,
    sourceBinaryAligned:
      Boolean(embeddedSourceTreeDigest) && embeddedSourceTreeDigest === nativeSourceTreeDigest,
    warmKeyVersion: 'workspai.graph.compact-warm-key.v1',
    warmKeyImplementation: 'JSON.stringify(fact)',
  };
}

function withChangedPartition(
  request: GraphCompositionRequest,
  partitionIndex: number,
  confidence: number
): GraphCompositionRequest {
  const source = request.sources[0]!;
  const locator = `src/part-${partitionIndex}.ts`;
  return {
    ...request,
    sources: [
      {
        ...source,
        batch: {
          ...source.batch,
          facts: source.batch.facts.map((fact) =>
            fact.partitionOwner?.locator === locator ? { ...fact, confidence } : fact
          ),
        },
      },
    ],
  };
}

async function upsertAll(
  session: NativePartitionSession,
  request: GraphCompositionRequest,
  evaluatedAt: string
): Promise<number> {
  let encoded = 0;
  for (const slice of projectExplicitPartitions(request.sources[0]!)) {
    const id = partitionIdFor(slice);
    encoded += await session.upsertIfChanged(id, slice, semanticFactCanonical, evaluatedAt);
  }
  return encoded;
}

describe.skipIf(!verifiedComposeBinaryReady())('resident phase baseline (controlled)', () => {
  let journalRoot = '';
  let snapshotRoot = '';
  let previousJournal: string | undefined;
  let previousSnapshot: string | undefined;
  let previousWal: string | undefined;
  let previousDiag: string | undefined;

  beforeEach(() => {
    previousJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    previousSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    previousWal = process.env.WORKSPAI_GRAPH_RUST_WAL;
    previousDiag = process.env.WORKSPAI_GRAPH_COMPOSE_DIAG;
    journalRoot = mkdtempSync(join(tmpdir(), 'workspai-baseline-journal-'));
    snapshotRoot = mkdtempSync(join(tmpdir(), 'workspai-baseline-snapshot-'));
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journalRoot;
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshotRoot;
    process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = '1';
    delete process.env.WORKSPAI_GRAPH_RUST_WAL;
  });

  afterEach(() => {
    if (previousWal === undefined) delete process.env.WORKSPAI_GRAPH_RUST_WAL;
    else process.env.WORKSPAI_GRAPH_RUST_WAL = previousWal;
    if (previousDiag === undefined) delete process.env.WORKSPAI_GRAPH_COMPOSE_DIAG;
    else process.env.WORKSPAI_GRAPH_COMPOSE_DIAG = previousDiag;
    if (previousJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = previousJournal;
    if (previousSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = previousSnapshot;
    rmSync(journalRoot, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  });

  it(`records cold/warm/edit/restart/compact baseline for ${PARTITIONS} partitions × ${ROUNDS} rounds`, async () => {
    const baseRequest = {
      ...requestForFacts(PARTITIONS),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const evaluatedAt = '2026-10-02T00:00:00.000Z';
    const rounds: Array<Record<string, unknown>> = [];

    for (let round = 0; round < ROUNDS; round += 1) {
      const session = await NativePartitionSession.open(baseRequest, evaluatedAt);
      try {
        const rssBefore = nodeRssBytes();

        const coldWall0 = performance.now();
        await session.beginBuild();
        const coldEncoded = await upsertAll(session, baseRequest, evaluatedAt);
        const cold = await session.commit(baseRequest, evaluatedAt);
        const coldWallMs = performance.now() - coldWall0;

        const warmWall0 = performance.now();
        await session.beginBuild();
        const warmEncoded = await upsertAll(session, baseRequest, evaluatedAt);
        const warm = await session.commit(baseRequest, evaluatedAt);
        const warmWallMs = performance.now() - warmWall0;

        const editedRequest = withChangedPartition(baseRequest, 0, 0.42);
        const editWall0 = performance.now();
        await session.beginBuild();
        const editEncoded = await upsertAll(session, editedRequest, evaluatedAt);
        const edit = await session.commit(editedRequest, evaluatedAt);
        const editWallMs = performance.now() - editWall0;

        await session.beginBuild();
        await upsertAll(session, baseRequest, evaluatedAt);
        const restored = await session.commit(baseRequest, evaluatedAt);

        const journalBytesBeforeCompact = session.journalByteLengthForTest();
        const journalRecordsBeforeCompact = session.journalRecordCountForTest();
        const compactFoldWallMs = session.compactDurableJournalReplaceOnlyForTest();
        const journalBytesAfterCompact = session.journalByteLengthForTest();

        const restartWall0 = performance.now();
        await session.restartFromDurableJournal();
        await session.beginBuild();
        const restartEncoded = await upsertAll(session, baseRequest, evaluatedAt);
        const restart = await session.commit(baseRequest, evaluatedAt);
        const restartWallMs = performance.now() - restartWall0;

        const rssAfter = nodeRssBytes();

        rounds.push({
          round,
          cold: {
            wallMs: Number(coldWallMs.toFixed(3)),
            encodedBytes: coldEncoded,
            factDigest: cold.factDigest,
            recomputed: cold.recomputed,
            rustRssBytes: cold.native.rssKnown ? cold.native.rustRssBytes : null,
            ingestMs: cold.native.ingestMs,
            digestMs: cold.native.digestMs,
            edgeMs: cold.native.edgeMs,
            publishMs: cold.native.publishMs,
          },
          warm: {
            wallMs: Number(warmWallMs.toFixed(3)),
            encodedBytes: warmEncoded,
            factDigest: warm.factDigest,
            recomputed: warm.recomputed,
          },
          edit: {
            wallMs: Number(editWallMs.toFixed(3)),
            encodedBytes: editEncoded,
            factDigest: edit.factDigest,
            recomputed: edit.recomputed,
          },
          restored: { factDigest: restored.factDigest },
          compact: {
            foldWallMs: Number(compactFoldWallMs.toFixed(3)),
            journalBytesBefore: journalBytesBeforeCompact,
            journalRecordsBefore: journalRecordsBeforeCompact,
            journalBytesAfter: journalBytesAfterCompact,
          },
          restart: {
            wallMs: Number(restartWallMs.toFixed(3)),
            encodedBytes: restartEncoded,
            factDigest: restart.factDigest,
            recomputed: restart.recomputed,
          },
          nodeRssBytesBefore: rssBefore ?? null,
          nodeRssBytesAfter: rssAfter ?? null,
        });

        expect(warm.factDigest).toBe(cold.factDigest);
        expect(warmEncoded).toBe(0);
        expect(edit.factDigest).not.toBe(cold.factDigest);
        expect(editEncoded).toBeGreaterThan(0);
        expect(restored.factDigest).toBe(cold.factDigest);
        expect(restart.factDigest).toBe(cold.factDigest);
      } finally {
        await session.close();
      }
    }

    const sampleSource = projectExplicitPartitions(baseRequest.sources[0]!)[0]!;
    const warmKeyRounds = 200;
    for (let i = 0; i < 20; i += 1) partitionCompactWarmKey(sampleSource);
    const warmKey0 = performance.now();
    for (let i = 0; i < warmKeyRounds; i += 1) partitionCompactWarmKey(sampleSource);
    const warmKeyPerCallMs = (performance.now() - warmKey0) / warmKeyRounds;
    const encodeRounds = 80;
    for (let i = 0; i < 10; i += 1) {
      const body = encodeNativeCompactPartitionFacts(sampleSource.batch.facts);
      partitionFingerprintCompactV3(sampleSource, body.compactBatch);
    }
    const encode0 = performance.now();
    for (let i = 0; i < encodeRounds; i += 1) {
      const body = encodeNativeCompactPartitionFacts(sampleSource.batch.facts);
      partitionFingerprintCompactV3(sampleSource, body.compactBatch);
    }
    const encodeFingerprintPerCallMs = (performance.now() - encode0) / encodeRounds;

    const coldWalls = rounds.map((r) => (r.cold as { wallMs: number }).wallMs);
    const warmWalls = rounds.map((r) => (r.warm as { wallMs: number }).wallMs);
    const editWalls = rounds.map((r) => (r.edit as { wallMs: number }).wallMs);
    const compactFoldWalls = rounds.map((r) => (r.compact as { foldWallMs: number }).foldWallMs);
    const restartWalls = rounds.map((r) => (r.restart as { wallMs: number }).wallMs);

    const loadBefore = loadavg();
    const identity = measurementIdentitySnapshot();
    const summary: {
      schema: string;
      measuredAt: string;
      admitted: boolean;
      g8: string;
      identity: Record<string, unknown>;
      process: Record<string, unknown>;
      workload: Record<string, unknown>;
      phases: Record<string, unknown>;
      warmKeyMicrobench: Record<string, unknown>;
      bottleneckHypothesis: Array<{ id: string; why: string }>;
      nextIterationCandidate: string;
      rounds: Array<Record<string, unknown>>;
      compactionHistoryScan?: {
        note: string;
        points: Array<{ aborts: number; bytes: number; foldWallMs: number }>;
      };
    } = {
      schema: 'workspai.graph.resident-phase-baseline.v2',
      measuredAt: new Date().toISOString(),
      admitted: false,
      g8: 'BLOCKED',
      identity,
      process: {
        loadBefore: { load1: loadBefore[0], load5: loadBefore[1], load15: loadBefore[2] },
        loadAfter: null,
        filesystemCache: 'uncontrolled',
        residentSession: 'fresh-per-round',
      },
      workload: {
        kind: 'synthetic-compact-partitions',
        partitions: PARTITIONS,
        factsPerPartition: 1,
        rounds: ROUNDS,
        note: 'Kernel resident path only; not OpenBot product inventory. No speedup claim.',
      },
      phases: {
        coldWallMsMedian: median(coldWalls),
        warmWallMsMedian: median(warmWalls),
        editWallMsMedian: median(editWalls),
        compactFoldWallMsMedian: median(compactFoldWalls),
        restartWallMsMedian: median(restartWalls),
        warmEncodedBytesMedian: median(
          rounds.map((r) => (r.warm as { encodedBytes: number }).encodedBytes)
        ),
        restartEncodedBytesMedian: median(
          rounds.map((r) => (r.restart as { encodedBytes: number }).encodedBytes)
        ),
        compactJournalBytesBeforeMedian: median(
          rounds.map((r) => (r.compact as { journalBytesBefore: number }).journalBytesBefore)
        ),
        compactJournalBytesAfterMedian: median(
          rounds.map((r) => (r.compact as { journalBytesAfter: number }).journalBytesAfter)
        ),
        coldRustRssBytesMedian: median(
          rounds
            .map((r) => (r.cold as { rustRssBytes: number | null }).rustRssBytes)
            .filter((v): v is number => typeof v === 'number')
        ),
        nodeRssBytesAfterMedian: median(
          rounds
            .map((r) => r.nodeRssBytesAfter as number | null)
            .filter((v): v is number => typeof v === 'number')
        ),
      },
      warmKeyMicrobench: {
        version: 'workspai.graph.compact-warm-key.v1',
        implementation: 'JSON.stringify(fact)',
        factsPerCall: sampleSource.batch.facts.length,
        warmKeyPerCallMs: Number(warmKeyPerCallMs.toFixed(4)),
        encodeFingerprintPerCallMs: Number(encodeFingerprintPerCallMs.toFixed(4)),
        warmShareOfEncode: Number(
          (warmKeyPerCallMs / Math.max(encodeFingerprintPerCallMs, 1e-9)).toFixed(3)
        ),
        note: 'v1 stringify retained after slower structural rewrite was reverted. Product OpenBot share measured separately.',
      },
      bottleneckHypothesis: [
        {
          id: 'openbot-compose-diag',
          why: 'Next step is product-path cold/warm bucket breakdown before choosing fingerprint-first.',
        },
        {
          id: 'compaction-history-scan',
          why: 'History probe only reached ~195KiB; larger journals required for scan/RSS claims.',
        },
      ],
      nextIterationCandidate: 'openbot-cold-warm-compose-diag',
      rounds,
    };

    writeFileSync(OUT, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`RESIDENT_PHASE_BASELINE ${OUT}`);
    console.log(
      JSON.stringify({ phases: summary.phases, warmKey: summary.warmKeyMicrobench }, null, 2)
    );
    expect(summary.phases.warmWallMsMedian as number).toBeLessThan(
      summary.phases.coldWallMsMedian as number
    );
    expect(summary.phases.warmEncodedBytesMedian).toBe(0);

    // History-length probe: inflate journal with abort builds, measure fold-only cost.
    const histSession = await NativePartitionSession.open(baseRequest, evaluatedAt);
    try {
      await histSession.beginBuild();
      await upsertAll(histSession, baseRequest, evaluatedAt);
      await histSession.commit(baseRequest, evaluatedAt);
      const historyPoints: Array<{ aborts: number; bytes: number; foldWallMs: number }> = [];
      for (const aborts of [0, 8, 24, 48]) {
        for (let i = 0; i < aborts; i += 1) {
          const inflated = withChangedPartition(baseRequest, i % PARTITIONS, 0.1 + (i % 50) / 100);
          await histSession.beginBuild();
          await upsertAll(histSession, inflated, evaluatedAt);
          await histSession.abortBuild();
        }
        const bytes = histSession.journalByteLengthForTest();
        const foldWallMs = histSession.compactDurableJournalReplaceOnlyForTest();
        historyPoints.push({
          aborts,
          bytes,
          foldWallMs: Number(foldWallMs.toFixed(3)),
        });
        await histSession.beginBuild();
        await upsertAll(histSession, baseRequest, evaluatedAt);
        await histSession.commit(baseRequest, evaluatedAt);
      }
      summary.compactionHistoryScan = {
        note: 'Fold-only ms vs abort-inflated journal length; retained image stays O(state).',
        points: historyPoints,
      };
      writeFileSync(OUT, `${JSON.stringify(summary, null, 2)}\n`);
      console.log(
        JSON.stringify({ compactionHistoryScan: summary.compactionHistoryScan }, null, 2)
      );
    } finally {
      await histSession.close();
    }

    const loadAfter = loadavg();
    summary.process.loadAfter = {
      load1: loadAfter[0],
      load5: loadAfter[1],
      load15: loadAfter[2],
    };
    writeFileSync(OUT, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(
      JSON.stringify(
        {
          identity: summary.identity,
          phases: summary.phases,
          warmKey: summary.warmKeyMicrobench,
        },
        null,
        2
      )
    );
  }, 600_000);
});
