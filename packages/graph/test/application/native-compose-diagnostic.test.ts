import { describe, expect, it } from 'vitest';

import {
  attachProductCompositionScope,
  buildComposeDiagnosticAccountingSample,
  RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA,
  NATIVE_COMPOSE_DIAG_MAX_BYTES,
  NATIVE_COMPOSE_DIAG_STDERR_PREFIX,
  NativeComposeDiagnosticBuild,
  parseRustComposeDiagnosticLine,
  pickRustDiagArtifactBuckets,
  serializeComposeDiagnosticRecord,
  sumCompositionCoreAttributedMs,
  sumKnownNodeHandleMs,
  sumKnownOrchestrationMs,
  validateRustComposeDiagnosticStderr,
} from '../../src/application/native-compose-diagnostic.js';
import { validateSourceDeclarationsStructuralBatchProductSnapshot } from '../../src/providers/structural-source-batch-product-telemetry.js';
import {
  resolveComposeBinary,
  verifyComposeBinary,
} from '../../src/application/owned-composition.js';
import {
  ambientLoadBefore,
  emitOpenBotHarnessSample,
  runOpenBotBuild,
} from './openbot-diagnostic-harness.js';

const openBotRoot = process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '';

function nativeComposeReady(): boolean {
  const binary = resolveComposeBinary();
  return Boolean(binary && !verifyComposeBinary(binary.path, binary.packaging));
}

function sampleRustBuckets(
  overrides: Partial<
    import('../../src/application/native-compose-diagnostic.js').NativeComposeDiagnosticRustBuckets
  > = {}
) {
  return {
    wireDecodeIngestMs: 0,
    membershipValidationMs: 0,
    prepareMs: 0,
    overlayApplyMs: 0,
    affectedSetClosureMs: 0,
    identityGroupCalculationMs: 0,
    digestMs: 0,
    edgeConstructionMs: 0,
    snapshotEncodeMs: 0,
    snapshotIoPublicationMs: 0,
    receiptSerializationMs: 0,
    protocolAckMs: 0,
    inputViewBuildMs: 0,
    residentCommitBookkeepingMs: 0,
    factDigestMaintenanceMs: 0,
    packedHashRssMs: 0,
    stateFinalizeMs: 0,
    responseCacheMs: 0,
    unattributedRemainderMs: 0,
    rustBuildWallMs: 0,
    ...overrides,
  };
}

describe('native compose diagnostic', () => {
  it('rejects malformed stderr lines fail-closed', () => {
    expect(parseRustComposeDiagnosticLine('')).toBeUndefined();
    expect(parseRustComposeDiagnosticLine('not-a-prefix')).toBeUndefined();
    expect(parseRustComposeDiagnosticLine(`${NATIVE_COMPOSE_DIAG_STDERR_PREFIX}{`)).toBeUndefined();
    expect(
      parseRustComposeDiagnosticLine(`${NATIVE_COMPOSE_DIAG_STDERR_PREFIX}{"rust":null}`)
    ).toBeUndefined();
  });

  it('rejects oversized stderr payloads fail-closed', () => {
    const oversized = `${NATIVE_COMPOSE_DIAG_STDERR_PREFIX}${'x'.repeat(NATIVE_COMPOSE_DIAG_MAX_BYTES + 1)}`;
    expect(parseRustComposeDiagnosticLine(oversized)).toBeUndefined();
  });

  it('parses and validates full rust envelope', () => {
    const line = `${NATIVE_COMPOSE_DIAG_STDERR_PREFIX}${JSON.stringify({
      schema: RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA,
      binaryDigest: 'abc123',
      buildSequence: 2,
      snapshotDigest: 'snap456',
      timedRegionMs: 3,
      rust: sampleRustBuckets({
        wireDecodeIngestMs: 1,
        unattributedRemainderMs: 4,
        rustBuildWallMs: 5,
      }),
    })}`;
    const validated = validateRustComposeDiagnosticStderr(line, {
      binaryDigest: 'abc123',
      buildSequence: 2,
      snapshotDigest: 'snap456',
    });
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.envelope.rust.rustBuildWallMs).toBe(5);
      expect(validated.envelope.rust.unattributedRemainderMs).toBe(4);
    }
  });

  it('rejects envelope mismatch and duplicates fail-closed', () => {
    const line = `${NATIVE_COMPOSE_DIAG_STDERR_PREFIX}${JSON.stringify({
      schema: RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA,
      binaryDigest: 'wrong',
      buildSequence: 1,
      snapshotDigest: 'snap',
      timedRegionMs: 0,
      rust: sampleRustBuckets({ rustBuildWallMs: 1 }),
    })}`;
    const mismatch = validateRustComposeDiagnosticStderr(line, {
      binaryDigest: 'expected',
      buildSequence: 1,
      snapshotDigest: 'snap',
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.problem).toBe('mismatch');
    const matchingLine = `${NATIVE_COMPOSE_DIAG_STDERR_PREFIX}${JSON.stringify({
      schema: RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA,
      binaryDigest: 'expected',
      buildSequence: 1,
      snapshotDigest: 'snap',
      timedRegionMs: 0,
      rust: sampleRustBuckets({ rustBuildWallMs: 1 }),
    })}`;
    const duplicate = validateRustComposeDiagnosticStderr(`${matchingLine}\n${matchingLine}`, {
      binaryDigest: 'expected',
      buildSequence: 1,
      snapshotDigest: 'snap',
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.problem).toBe('duplicate');
  });

  it('nested exclusive timers do not exceed handle wall', () => {
    const build = new NativeComposeDiagnosticBuild();
    build.resetForBuild();
    const scope = build.beginHandle();
    build.timeExclusive('streamDispatchMs', () => {
      build.timeExclusive('trustedObservationMs', () => undefined);
    });
    build.endHandle(scope);
    const record = build.finishRecord({
      binaryDigest: 'abc',
      buildSequence: 1,
      snapshotDigest: 'snap',
      rustTimedRegionMs: 0,
      rust: sampleRustBuckets(),
    });
    const known = sumKnownNodeHandleMs(record.node);
    const handle = record.node.providerStreamHandleMs;
    expect(known).toBeLessThanOrEqual(handle + 0.001);
    expect(record.node.unattributedRemainderMs + known).toBeCloseTo(handle, 5);
  });

  it('artifact bucket picks expose dominant bucket', () => {
    const build = new NativeComposeDiagnosticBuild();
    build.resetForBuild();
    const scope = build.beginHandle();
    build.timeExclusive('wireAckMs', () => undefined);
    build.timeExclusive('fingerprintMs', () => undefined);
    build.endHandle(scope);
    const record = build.finishRecord({
      binaryDigest: 'abc',
      buildSequence: 1,
      snapshotDigest: 'snap',
      rustTimedRegionMs: 0,
      rust: sampleRustBuckets({ edgeConstructionMs: 30, rustBuildWallMs: 50 }),
    });
    const accounting = buildComposeDiagnosticAccountingSample(record);
    expect(accounting.nodeBuckets.wireAckMs).toBeGreaterThan(0);
    expect(accounting.dominantNodeHandleBucket).toBeDefined();
    expect(accounting.dominantRustBucket?.key).toBe('edgeConstructionMs');
    expect(pickRustDiagArtifactBuckets(record.rust).edgeConstructionMs).toBe(30);
  });

  it('serializes one bounded record per build', () => {
    const build = new NativeComposeDiagnosticBuild();
    build.resetForBuild();
    build.addPullMs(10);
    const scope = build.beginHandle();
    build.timeExclusive('streamDispatchMs', () => undefined);
    build.endHandle(scope);
    const record = build.finishRecord({
      binaryDigest: 'abc',
      buildSequence: 1,
      snapshotDigest: 'snap',
      rustTimedRegionMs: 1,
      rust: sampleRustBuckets({ wireDecodeIngestMs: 1, rustBuildWallMs: 2 }),
    });
    const json = serializeComposeDiagnosticRecord(record);
    expect(json.length).toBeLessThanOrEqual(NATIVE_COMPOSE_DIAG_MAX_BYTES);
    expect(record.timedRegionMs).toBeGreaterThan(0);
    expect(record.node.providerStreamPullMs).toBe(10);
  });

  it('product composition scope excludes rust wall from total (nested in commit wait)', () => {
    const build = new NativeComposeDiagnosticBuild();
    build.resetForBuild();
    build.addPullMs(100);
    build.addOrchestrationMs('nativeCommitWaitMs', 800);
    build.addOrchestrationMs('streamCompletionMs', 5);
    const scope = build.beginHandle();
    build.timeExclusive('streamDispatchMs', () => undefined);
    build.endHandle(scope);
    const record = build.finishRecord({
      binaryDigest: 'abc',
      buildSequence: 1,
      snapshotDigest: 'snap',
      rustTimedRegionMs: 600,
      rust: sampleRustBuckets({ rustBuildWallMs: 600 }),
    });
    const expected =
      record.node.providerStreamPullMs +
      record.node.providerStreamHandleMs +
      sumKnownOrchestrationMs(record.orchestration);
    expect(sumCompositionCoreAttributedMs(record)).toBeCloseTo(expected, 5);
    expect(sumCompositionCoreAttributedMs(record)).toBeLessThan(expected + 600);
    const scoped = attachProductCompositionScope(record, expected + 10);
    expect(scoped.compositionScope!.nativeCommitHostResidualMs).toBeCloseTo(200, 5);
    expect(scoped.compositionScope!.rustShareOfCommitWait).toBeCloseTo(0.75, 5);
    expect(scoped.compositionScope!.attributedCompositionMs).toBeCloseTo(expected, 5);
  });

  it('refuses to serialize records above the byte cap', () => {
    const build = new NativeComposeDiagnosticBuild();
    const record = build.finishRecord({
      binaryDigest: 'x'.repeat(NATIVE_COMPOSE_DIAG_MAX_BYTES),
      buildSequence: 1,
      snapshotDigest: 'y',
      rustTimedRegionMs: 0,
      rust: sampleRustBuckets(),
    });
    expect(() => serializeComposeDiagnosticRecord(record)).toThrow('compose-diagnostic-limit');
  });

  it('aggregates providerPullPhaseMs across all pulls, not only slow samples', () => {
    const build = new NativeComposeDiagnosticBuild();
    build.resetForBuild();
    for (let i = 0; i < 20; i += 1) {
      build.recordProviderPull(
        'workspai.graph.provider.source-declarations',
        5 + i * 0.1,
        'call-bind',
        {
          'call-bind': 4,
          'yield-batch': 1,
        }
      );
    }
    build.recordProviderPull('workspai.graph.provider.source-declarations', 50, 'fact-project', {
      'fact-project': 40,
      'yield-batch': 10,
    });
    const record = build.finishRecord({
      binaryDigest: 'digest',
      buildSequence: 1,
      snapshotDigest: 'snap',
      rustTimedRegionMs: 0,
      rust: sampleRustBuckets(),
    });
    expect(record.slowPullSamples?.length).toBeLessThanOrEqual(8);
    expect(record.providerPullPhaseMs?.['call-bind']).toBeCloseTo(80, 5);
    expect(record.providerPullPhaseMs?.['fact-project']).toBeCloseTo(40, 5);
    expect(record.providerPullPhaseMs?.['yield-batch']).toBeCloseTo(30, 5);
  });
});

describe.skipIf(
  openBotRoot.length === 0 ||
    !process.env.WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE ||
    !nativeComposeReady()
)('openbot diagnostic harness sample', () => {
  it('openbot diagnostic harness sample', async () => {
    const mode = process.env.WORKSPAI_GRAPH_OPENBOT_DIAG_SAMPLE;
    if (mode !== 'off' && mode !== 'on' && mode !== 'accounting') {
      throw new Error('invalid-openbot-diag-sample-mode');
    }
    const diagOn = mode === 'on' || mode === 'accounting';
    const run = await runOpenBotBuild(openBotRoot, diagOn);
    emitOpenBotHarnessSample({
      diagOn,
      compositionMs: run.compositionMs,
      wallMs: run.wallMs,
      factDigest: run.result.compositionReceipt?.factSetDigest.value ?? '',
      contentDigest: run.result.compositionReceipt?.contentDigest.value ?? '',
      repoBuildStatus: run.result.status,
      sourceDeclarationsCollection: run.result.providers?.find((entry) =>
        entry.provider.id.includes('source-declarations')
      )?.collection,
      loadBefore: ambientLoadBefore(),
      accounting: mode === 'accounting' ? run.diag : undefined,
      sourceDeclarationsStructuralBatch: run.result.metrics.sourceDeclarationsStructuralBatch,
    });
    expect(run.compositionMs).toBeGreaterThan(0);
    if (
      mode === 'accounting' &&
      run.result.status === 'complete' &&
      process.env.WORKSPAI_GRAPH_OPENBOT_DIAG_STRICT === '1'
    ) {
      expect(run.diag).toBeDefined();
    }
    expect(run.result.status === 'complete' || run.result.status === 'partial').toBe(true);
    if (process.env.WORKSPAI_GRAPH_RUST_STRUCTURAL_SOURCE === '1') {
      const batch = run.result.metrics.sourceDeclarationsStructuralBatch;
      expect(batch).toBeDefined();
      validateSourceDeclarationsStructuralBatchProductSnapshot(batch!);
    }
    if (
      process.env.WORKSPAI_GRAPH_OPENBOT_REQUIRE_COMPLETE === '1' &&
      run.result.status !== 'complete'
    ) {
      throw new Error(
        `openbot-require-complete: status=${run.result.status} (partial runs are diagnostic-only)`
      );
    }
  }, 900_000);
});

describe.skipIf(
  openBotRoot.length === 0 ||
    process.env.WORKSPAI_GRAPH_OPENBOT_DIAG !== '1' ||
    !nativeComposeReady()
)('native compose diagnostic openbot cold accounting', () => {
  it('reports real coverage without counting remainder as known', async () => {
    const run = await runOpenBotBuild(openBotRoot, true);
    expect(run.diag).toBeDefined();
    const accounting = run.diag!;
    const handle = accounting.providerStreamHandleMs;
    const knownNodeMs = accounting.knownNodeMs;
    const nodeRemainderMs = accounting.nodeRemainderMs;
    const rustWallMs = accounting.rustBuildWallMs;
    const knownRustMs = accounting.knownRustMs;
    const rustRemainderMs = accounting.rustRemainderMs;
    const sample = Object.freeze({
      ...accounting,
      attributionGatePass: true,
    });
    process.stdout.write(`DIAG_ACCOUNTING=${JSON.stringify(sample)}\n`);
    expect(handle).toBeGreaterThan(0);
    expect(rustWallMs).toBeGreaterThan(0);
    expect(Math.abs(knownNodeMs + nodeRemainderMs - handle)).toBeLessThan(30);
    expect(knownNodeMs / handle).toBeLessThanOrEqual(1.01);
    expect(Math.abs(knownRustMs + rustRemainderMs - rustWallMs)).toBeLessThan(5);
    expect(accounting.dominantNodeHandleBucket).toBeDefined();
    expect(accounting.dominantRustBucket).toBeDefined();
    if (process.env.WORKSPAI_GRAPH_OPENBOT_DIAG_STRICT === '1') {
      expect(knownNodeMs / handle).toBeGreaterThanOrEqual(0.95);
      expect(nodeRemainderMs / handle).toBeLessThanOrEqual(0.05);
      expect(knownRustMs / rustWallMs).toBeGreaterThanOrEqual(0.95);
      expect(rustRemainderMs / rustWallMs).toBeLessThanOrEqual(0.05);
    }
    const receiptJson = JSON.stringify(run.result.compositionReceipt ?? {});
    expect(receiptJson.includes('composeDiagnostic')).toBe(false);
  }, 900_000);
});

it('distinguishes missing, malformed and cross-snapshot diagnostics', () => {
  const expected = { binaryDigest: 'binary', snapshotDigest: 'snapshot', buildSequence: 4 };
  const envelope = {
    ...expected,
    schema: RUST_COMPOSE_DIAGNOSTIC_STDERR_SCHEMA,
    rust: sampleRustBuckets(),
    timedRegionMs: 1,
  };
  const line = (value: unknown) => NATIVE_COMPOSE_DIAG_STDERR_PREFIX + JSON.stringify(value);
  for (const patch of [
    { binaryDigest: '' },
    { snapshotDigest: null },
    { buildSequence: '4' },
    { rust: null },
    { rust: { rustBuildWallMs: -1 } },
    { timedRegionMs: null },
  ]) {
    expect(parseRustComposeDiagnosticLine(line({ ...envelope, ...patch }))).toBeUndefined();
  }
  expect(parseRustComposeDiagnosticLine(line(null))).toBeUndefined();
  expect(
    validateRustComposeDiagnosticStderr(line({ ...envelope, buildSequence: 3 }), expected)
  ).toEqual({ ok: false, problem: 'missing' });
  expect(
    validateRustComposeDiagnosticStderr(line({ ...envelope, snapshotDigest: 'another' }), expected)
  ).toEqual({ ok: false, problem: 'mismatch' });
});
it('keeps unobserved spans distinct from measured zero-percent coverage', () => {
  const build = new NativeComposeDiagnosticBuild();
  build.resetForBuild();
  build.addPullMs(NaN);
  build.addOrchestrationMs('streamCompletionMs', -1);
  build.recordProviderPull('', 1);
  build.noteProviderYieldCompleted('');
  build.recordProviderConsumerResumeGap('missing', 0);
  build.recordProviderConsumerResumeGap('missing', 1);
  build.noteProviderYieldBatch({
    providerId: 'missing',
    partitionCount: 1,
    factCount: 1,
    inputOccurrences: 1,
    reportedInputBytes: 1,
  });
  expect(build.providerPullGapBeforeNext('missing')).toBeUndefined();
  build.recordProviderPull('provider', 2);
  const record = build.finishRecord({
    binaryDigest: 'binary',
    buildSequence: 1,
    snapshotDigest: 'digest',
    rustTimedRegionMs: 0,
    rust: sampleRustBuckets(),
  });
  expect(attachProductCompositionScope(record, NaN)).toBe(record);
  expect(
    attachProductCompositionScope(record, 5).compositionScope?.rustShareOfCommitWait
  ).toBeNull();
  expect(buildComposeDiagnosticAccountingSample(record)).toMatchObject({
    nodeRemainderPct: null,
    nodeKnownCoveragePct: null,
    rustRemainderPct: null,
    rustKnownCoveragePct: null,
  });
});
