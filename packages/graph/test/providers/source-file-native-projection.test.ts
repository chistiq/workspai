import { describe, expect, it } from 'vitest';

import {
  assertSourceFileNativePathComplete,
  assertSourceFileNativePathRequired,
  noteSourceFileEligibleInputs,
  noteSourceFileNativeCommitted,
  noteSourceFileNativeIngest,
  noteSourceFileNativeProjection,
  noteSourceFileNativeSent,
  noteSourceFileTypescriptProjection,
  runWithSourceFileNativeProjectionSession,
  sourceFileNativeProjectionTelemetry,
  type SourceFileNativeProjectionTelemetry,
} from '../../src/providers/source-file-native-projection.js';

function nativeComplete(
  overrides: Partial<SourceFileNativeProjectionTelemetry> = {}
): SourceFileNativeProjectionTelemetry {
  return {
    schema: 'workspai.graph.source-file-native-projection.v1',
    eligibleInputCount: 2,
    nativeProjectionConsumers: 2,
    nativeSentConsumers: 2,
    nativeIngestConsumers: 2,
    nativeCommittedConsumers: 2,
    typescriptProjectionCount: 0,
    typescriptAdmissionCount: 0,
    compactBytes: 64,
    ...overrides,
  };
}

describe('source.file native projection request-scoped gate', () => {
  it('is a no-op outside a session (default product path stays cheap)', () => {
    expect(sourceFileNativeProjectionTelemetry()).toBeUndefined();
    expect(() => noteSourceFileTypescriptProjection(1)).not.toThrow();
    expect(sourceFileNativeProjectionTelemetry()).toBeUndefined();
  });

  it('isolates concurrent sessions so one reset cannot erase another', async () => {
    const left = runWithSourceFileNativeProjectionSession(async () => {
      noteSourceFileEligibleInputs(1);
      noteSourceFileNativeProjection(1, 8);
      noteSourceFileNativeSent(1);
      noteSourceFileNativeIngest(1);
      noteSourceFileNativeCommitted(1);
      noteSourceFileTypescriptProjection(1);
      await Promise.resolve();
      return sourceFileNativeProjectionTelemetry();
    });
    const right = runWithSourceFileNativeProjectionSession(async () => {
      noteSourceFileEligibleInputs(2);
      noteSourceFileNativeProjection(2, 16);
      noteSourceFileNativeSent(2);
      noteSourceFileNativeIngest(2);
      noteSourceFileNativeCommitted(2);
      await Promise.resolve();
      return sourceFileNativeProjectionTelemetry();
    });
    const [leftSnap, rightSnap] = await Promise.all([left, right]);
    expect(leftSnap?.typescriptProjectionCount).toBe(1);
    expect(rightSnap?.typescriptProjectionCount).toBe(0);
    expect(rightSnap?.nativeIngestConsumers).toBe(2);
    expect(() => assertSourceFileNativePathComplete(leftSnap!)).toThrow(
      /typescript-projection-rerun/
    );
    expect(() => assertSourceFileNativePathComplete(rightSnap!)).not.toThrow();
  });

  it('required gate rejects ACKed facts that were never committed', () => {
    expect(() =>
      assertSourceFileNativePathRequired(
        nativeComplete({
          nativeCommittedConsumers: 0,
        })
      )
    ).toThrow(/commit-coverage/);
  });

  it('rejects projection without matching ingest coverage', () => {
    expect(() =>
      assertSourceFileNativePathComplete(
        nativeComplete({ nativeProjectionConsumers: 2, nativeIngestConsumers: 0 })
      )
    ).toThrow(/ingest-coverage/);
  });

  it('rejects native path with TS re-projection', () => {
    expect(() =>
      assertSourceFileNativePathComplete(nativeComplete({ typescriptProjectionCount: 1 }))
    ).toThrow(/typescript-projection-rerun/);
  });

  it('rejects eligible/projection mismatch', () => {
    expect(() =>
      assertSourceFileNativePathComplete(
        nativeComplete({
          eligibleInputCount: 3,
          nativeProjectionConsumers: 2,
          nativeIngestConsumers: 2,
        })
      )
    ).toThrow(/projection-coverage/);
  });

  it('accepts a complete native-owned snapshot (optional mode)', () => {
    expect(() => assertSourceFileNativePathComplete(nativeComplete())).not.toThrow();
  });

  it('optional mode allows eligible>0 with native zero (TS path / native off)', () => {
    expect(() =>
      assertSourceFileNativePathComplete(
        nativeComplete({
          eligibleInputCount: 2,
          nativeProjectionConsumers: 0,
          nativeSentConsumers: 0,
          nativeIngestConsumers: 0,
          nativeCommittedConsumers: 0,
          typescriptProjectionCount: 2,
          compactBytes: 0,
        })
      )
    ).not.toThrow();
  });

  it('required mode rejects eligible>0 with native zero (qualification)', () => {
    expect(() =>
      assertSourceFileNativePathRequired(
        nativeComplete({
          eligibleInputCount: 2,
          nativeProjectionConsumers: 0,
          nativeSentConsumers: 0,
          nativeIngestConsumers: 0,
          nativeCommittedConsumers: 0,
          typescriptProjectionCount: 2,
          compactBytes: 0,
        })
      )
    ).toThrow(/projection-coverage|eligible-empty/);
  });

  it('required mode accepts a complete native-owned snapshot', () => {
    expect(() => assertSourceFileNativePathRequired(nativeComplete())).not.toThrow();
  });

  it('rejects negative note increments in an active session', () => {
    runWithSourceFileNativeProjectionSession(() => {
      expect(() => noteSourceFileEligibleInputs(-1)).toThrow(/eligibleInputCount-invalid/);
      expect(() => noteSourceFileTypescriptProjection(-1)).toThrow(
        /typescriptProjectionCount-invalid/
      );
      expect(() => noteSourceFileNativeProjection(-1, 8)).toThrow(
        /nativeProjectionConsumers-invalid/
      );
    });
  });
});
