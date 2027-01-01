import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { NativePartitionSession } from '../../src/application/native-partition-session.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';
import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import { admitGraphProviderOutput } from '../../src/conformance/index.js';
import { encodeObservedEdgeNativeCompact } from '../../src/providers/observed-edge-native-encode.js';
import {
  assertNativeSourceEdgesCommitted,
  nativeSourceEdgeTelemetry,
  runWithNativeSourceEdgeTelemetry,
} from '../../src/providers/native-source-edge-telemetry.js';
import { requestForFacts } from './fixtures/replay-stream-fixture.js';

it('compact source edges survive ACK→membership→abort, compaction and restart without promoting aborted evidence', async () => {
  const oldJournal = process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
  const oldSnapshot = process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
  const journal = mkdtempSync(join(tmpdir(), 'native-edge-recovery-j-'));
  const snapshot = mkdtempSync(join(tmpdir(), 'native-edge-recovery-s-'));
  process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
  process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
  const native = (await loadNodeBundledGraphNativePort())!;
  const baseRequest = requestForFacts(1);
  const base = baseRequest.sources[0]!;
  const fact = base.batch.facts[0]!;
  const makeSource = (confidence: number) => {
    const input = { ...base.batch.inputs[0]!, mediaType: 'text/plain', byteLength: 1 };
    const compact = encodeObservedEdgeNativeCompact(native, {
      subject: fact.subject,
      scope: fact.scope,
      providerId: base.manifest.id,
      providerVersion: base.manifest.version,
      factType: fact.factType,
      predicate: fact.predicate,
      confidence,
      rows: [
        {
          factId: fact.factId,
          evidenceId: fact.evidence[0]!.id,
          input,
          object: fact.object as typeof fact.subject,
        },
      ],
    });
    const admitted = admitGraphProviderOutput(
      base.manifest,
      { ...base.batch, facts: [], nativeCompactBatch: compact },
      {
        admitCompactBatch: (bytes) => native.admitCompactBatch!(bytes),
      }
    );
    if (!admitted.accepted) throw new Error(JSON.stringify(admitted.issues));
    return {
      ...base,
      manifest: admitted.manifest,
      batch: admitted.batch,
      nativeCompactBatch: compact,
    };
  };
  let session: NativePartitionSession | undefined;
  try {
    session = await NativePartitionSession.open(
      { ...baseRequest, nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT },
      '2026-10-03T00:00:00Z'
    );
    const stage = async (confidence: number, abort: boolean) =>
      runWithNativeSourceEdgeTelemetry(async () => {
        const source = makeSource(confidence);
        await session!.beginBuild();
        session!.enableBuildMembershipBatch();
        await session!.beginProviderGeneration(source);
        await session!.stageProviderGenerationPartition(
          'partition:test:complete-edge',
          source,
          semanticFactCanonical
        );
        await session!.drainTransportForTest();
        await session!.commitProviderGeneration();
        await session!.finalizeStagedProviderMembershipOnWire();
        expect(nativeSourceEdgeTelemetry()[0]?.committed).toBe(0);
        if (abort) {
          await session!.abortBuild();
          const evidence = nativeSourceEdgeTelemetry();
          expect(evidence[0]?.acked).toBe(1);
          expect(evidence[0]?.committed).toBe(0);
          expect(() => assertNativeSourceEdgesCommitted(evidence, true)).toThrow(/commit-coverage/);
          return undefined;
        }
        const result = await session!.commit({ ...baseRequest, sources: [source] });
        assertNativeSourceEdgesCommitted(nativeSourceEdgeTelemetry(), true);
        return result;
      });
    const committed = await stage(1, false);
    expect(committed?.factDigest).toMatch(/^[a-f0-9]{64}$/);
    await stage(0.3, true);
    await session.restartFromDurableJournal();
    await session.beginBuild();
    const recovered = await session.commit();
    expect(recovered.factDigest).toBe(committed!.factDigest);
    await session.compactDurableJournal();
    await session.restartFromDurableJournal();
    await session.beginBuild();
    expect((await session.commit()).factDigest).toBe(committed!.factDigest);
  } finally {
    await session?.close();
    rmSync(journal, { recursive: true, force: true });
    rmSync(snapshot, { recursive: true, force: true });
    if (oldJournal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = oldJournal;
    if (oldSnapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = oldSnapshot;
  }
}, 120_000);
