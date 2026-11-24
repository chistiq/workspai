import { loadavg } from 'node:os';

import { describe, expect, it } from 'vitest';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import { portableIdentifierCodecBinding } from '../../src/conformance/portable-identifier-codec.js';
import { graphNativeUnaccountedCompositionMs } from '../../src/application/composition-types.js';

const root = process.env.WORKSPAI_GRAPH_MEASURE_ROOT ?? '';
const mode = process.env.WORKSPAI_GRAPH_MEASURE_MODE ?? '';

describe.skipIf(root.length === 0 || (mode !== 'typescript' && mode !== 'rust'))(
  'native composition measurement sample',
  () => {
    it('records one fresh build without compatibility materialization', async () => {
      const loadBefore = loadavg();
      const sampleStartedAt = new Date().toISOString();
      if (mode === 'rust') {
        process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
        process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
      } else {
        delete process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL;
        delete process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
      }
      delete process.env.WORKSPAI_GRAPH_COMPOSE_COMPAT;
      const started = Date.now();
      const result = await buildNodeRepoGraph({ root });
      const sampleEndedAt = new Date().toISOString();
      const loadAfter = loadavg();
      const timings = result.metrics.compositionTimings;
      const nativeAttempt = result.metrics.nativeAttempt;
      const nativeRejection = nativeAttempt?.rejection ??
        timings?.ownedNativeRejection ?? { phase: 'none' as const };
      const providerStageMsSum =
        result.metrics.providerTimings?.reduce(
          (total, entry) => total + entry.detectionMs + entry.collectionMs,
          0
        ) ?? 0;
      const rustRssKnown = timings?.ownedRssKnown === true;
      const processTreeRssKnown =
        mode === 'rust' ? timings?.ownedSimultaneousRssKnown === true : true;
      const processTreeRssBytes =
        mode === 'rust'
          ? processTreeRssKnown
            ? (timings?.ownedSimultaneousRssBytes ?? null)
            : null
          : (result.metrics.peakObservedRssBytes ?? null);
      const ownedRustFacts = nativeAttempt?.rustFacts ?? timings?.ownedRustFacts ?? 0;
      const providerFactCount =
        mode === 'rust' && ownedRustFacts > 0 ? ownedRustFacts : result.metrics.providerFacts;
      const transport = timings?.ownedTransport ?? nativeAttempt?.transport;
      const hostIo = timings?.ownedHostIo ?? nativeAttempt?.hostIo;
      const compositionMs = result.metrics.compositionMs ?? 0;
      const nativeUnaccountedCompositionMs =
        mode === 'rust'
          ? graphNativeUnaccountedCompositionMs(
              compositionMs,
              timings?.ownedIngestMs ?? Number.NaN,
              timings?.ownedDigestMs ?? Number.NaN,
              timings?.ownedEdgeMs ?? Number.NaN,
              timings?.ownedPublishMs ?? Number.NaN,
              hostIo?.providerStreamPullMs ?? 0,
              hostIo?.providerStreamHandleMs ?? 0
            )
          : Number.NaN;
      const sample = {
        mode,
        workload: 'full-build',
        processState: 'fresh',
        filesystemCache: 'uncontrolled',
        residentSession: 'new',
        status: result.status,
        wallMs: Date.now() - started,
        compositionMs,
        providerStageMsSum:
          providerStageMsSum + (mode === 'rust' ? (hostIo?.providerStreamPullMs ?? 0) : 0),
        nativeCoreCompositionMs:
          mode === 'rust' ? Math.max(0, compositionMs - (hostIo?.providerStreamPullMs ?? 0)) : null,
        admitMs: timings?.admitMs ?? 0,
        ownedBoundaryBytes: nativeAttempt?.boundaryBytes ?? timings?.ownedBoundaryBytes ?? 0,
        ownedRustFacts,
        ownedTypescriptFacts: nativeAttempt?.typescriptFacts ?? timings?.ownedTypescriptFacts ?? 0,
        ownedIngestMs: timings?.ownedIngestMs ?? null,
        ownedDigestMs: timings?.ownedDigestMs ?? null,
        ownedEdgeMs: timings?.ownedEdgeMs ?? null,
        ownedPublishMs: timings?.ownedPublishMs ?? null,
        ownedPartitionCount: timings?.ownedPartitionCount ?? null,
        ownedIncrementalStatsKnown: timings?.ownedIncrementalStatsKnown ?? false,
        ownedEncodedPartitions: timings?.ownedEncodedPartitions ?? null,
        ownedTouchedPartitions: timings?.ownedTouchedPartitions ?? null,
        ownedAffectedFacts: timings?.ownedAffectedFacts ?? null,
        ownedParsedFacts: timings?.ownedParsedFacts ?? null,
        ownedRustRssBytes: rustRssKnown ? (timings?.ownedRustRssBytes ?? 0) : null,
        ownedSimultaneousRssBytes: processTreeRssKnown
          ? (timings?.ownedSimultaneousRssBytes ?? 0)
          : null,
        ownedRssKnown: rustRssKnown,
        processTreeRssKnown,
        nodePeakObservedRssBytes: result.metrics.peakObservedRssBytes ?? null,
        rustPeakRssBytes: rustRssKnown ? (timings?.ownedRustRssBytes ?? null) : null,
        processLifetimePeakRssBytes: result.metrics.processLifetimePeakRssBytes ?? null,
        processTreeRssBytes,
        factDigest: result.compositionReceipt?.factSetDigest.value ?? '',
        contentDigest: result.compositionReceipt?.contentDigest.value ?? '',
        fallback: timings?.ownedFallbackReason ?? '',
        rejection: nativeRejection,
        portableIdentifierCodec: portableIdentifierCodecBinding(),
        truncated: false,
        nodeCount: result.nativeSnapshot?.nodeCount ?? result.graph?.nodes.length ?? 0,
        edgeCount: result.nativeSnapshot?.edgeCount ?? result.graph?.edges.length ?? 0,
        unresolvedCount:
          result.nativeSnapshot?.unresolvedCount ?? result.graph?.unresolved.length ?? 0,
        providerFactCount,
        inputFileCount: result.metrics.inputFiles,
        materialized: result.graph !== undefined,
        loadBefore1: loadBefore[0] ?? 0,
        loadBefore5: loadBefore[1] ?? 0,
        loadBefore15: loadBefore[2] ?? 0,
        loadAfter1: loadAfter[0] ?? 0,
        loadAfter5: loadAfter[1] ?? 0,
        loadAfter15: loadAfter[2] ?? 0,
        sampleEndLoad1: loadAfter[0] ?? 0,
        load1: loadBefore[0] ?? 0,
        sampleStartedAt,
        sampleEndedAt,
        nativeUnaccountedCompositionMs,
        transportGenerationCount: transport?.generationCount ?? null,
        transportControlFrameCount: transport?.controlFrameCount ?? null,
        transportDataFrameCount: transport?.dataFrameCount ?? null,
        transportAckCount: transport?.ackCount ?? null,
        transportAcknowledgedLogicalFrames:
          transport?.acknowledgedLogicalFrames ?? transport?.ackCount ?? null,
        transportAckWireFrameCount: transport?.ackWireFrameCount ?? null,
        transportFlushFrameCount: transport?.transportFlushFrameCount ?? null,
        transportAckLatencyMs: transport?.ackLatencyMs ?? null,
        transportAckLatencyP95Ms: transport?.ackLatencyP95Ms ?? null,
        transportBlockedMs: transport?.blockedMs ?? null,
        transportCreditBlockedMs: transport?.creditBlockedMs ?? transport?.blockedMs ?? null,
        transportScopeDrainMs: transport?.scopeDrainMs ?? null,
        transportPrepareDrainMs: transport?.prepareDrainMs ?? null,
        transportPeakBytesInFlight: transport?.peakBytesInFlight ?? null,
        transportPayloadBytes: transport?.payloadBytes ?? null,
        transportFramedBytes: transport?.framedBytes ?? null,
        transportSentBytes: transport?.sentBytes ?? null,
        transportDurationMs: transport?.transportDurationMs ?? null,
        hostIoPartitionEncodeMs: hostIo?.partitionEncodeMs ?? null,
        hostIoProviderStreamPullMs: hostIo?.providerStreamPullMs ?? null,
        hostIoProviderStreamHandleMs: hostIo?.providerStreamHandleMs ?? null,
        hostIoCanonicalizeMs: hostIo?.canonicalizeMs ?? null,
        hostIoSpillSerializeMs: hostIo?.spillSerializeMs ?? null,
        hostIoSpillWriteMs: hostIo?.spillWriteMs ?? null,
        hostIoJournalHashMs: hostIo?.journalHashMs ?? null,
        hostIoJournalWriteMs: hostIo?.journalWriteMs ?? null,
        hostIoJournalFsyncMs: hostIo?.journalFsyncMs ?? null,
        hostIoHostWireWriteMs: hostIo?.hostWireWriteMs ?? null,
        hostIoAckWaitMs: hostIo?.ackWaitMs ?? null,
        hostIoMembershipTableEncodeMs: hostIo?.membershipTableEncodeMs ?? null,
        hostIoTrustedObservationMs: hostIo?.trustedObservationMs ?? null,
        hostIoPartitionFingerprintMs: hostIo?.partitionFingerprintMs ?? null,
        vitestExitCode: 0,
        sampleCaptureFailed: false,
      };
      process.stdout.write(`MEASURE_SAMPLE=${JSON.stringify(sample)}\n`);
      expect(result.status === 'complete' || result.status === 'partial').toBe(true);
      if (mode === 'rust' && (timings?.ownedFallbackReason ?? '').length > 0) {
        throw new Error(`native-measure-fallback:${timings?.ownedFallbackReason}`);
      }
    }, 900_000);
  }
);
