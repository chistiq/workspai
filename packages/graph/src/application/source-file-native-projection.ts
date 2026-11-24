/**
 * Request-scoped counters / completeness gate for the `source.file`
 * projection→admission slice.
 *
 * Notes are no-ops outside an active session (default product path stays cheap).
 * A build reset cannot erase another concurrent build's collector.
 *
 * Modes:
 * - `optional` (default): no-op when native path was not entered (native counts 0).
 * - `required`: qualification path — eligible > 0 and full native coverage must hold
 *   even when counters are still zero (proves the native path actually ran).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const SOURCE_FILE_NATIVE_PROJECTION_SCHEMA =
  'workspai.graph.source-file-native-projection.v1';

export type SourceFileNativeGateMode = 'optional' | 'required';

export type SourceFileNativeProjectionTelemetry = Readonly<{
  schema: typeof SOURCE_FILE_NATIVE_PROJECTION_SCHEMA;
  eligibleInputCount: number;
  /** SF1/WGF projection produced (pre-transport). */
  nativeProjectionConsumers: number;
  /** Compact frames written to the transport window (pre-ACK). */
  nativeSentConsumers: number;
  /** Transport-ACKed compact ingest (not generation/build commit). */
  nativeIngestConsumers: number;
  /** Promoted after successful generation/build commit. */
  nativeCommittedConsumers: number;
  typescriptProjectionCount: number;
  typescriptAdmissionCount: number;
  compactBytes: number;
}>;

class SourceFileNativeProjectionCollector {
  eligibleInputCount = 0;
  nativeProjectionConsumers = 0;
  nativeSentConsumers = 0;
  nativeIngestConsumers = 0;
  nativeCommittedConsumers = 0;
  typescriptProjectionCount = 0;
  typescriptAdmissionCount = 0;
  compactBytes = 0;

  snapshot(): SourceFileNativeProjectionTelemetry {
    return Object.freeze({
      schema: SOURCE_FILE_NATIVE_PROJECTION_SCHEMA,
      eligibleInputCount: this.eligibleInputCount,
      nativeProjectionConsumers: this.nativeProjectionConsumers,
      nativeSentConsumers: this.nativeSentConsumers,
      nativeIngestConsumers: this.nativeIngestConsumers,
      nativeCommittedConsumers: this.nativeCommittedConsumers,
      typescriptProjectionCount: this.typescriptProjectionCount,
      typescriptAdmissionCount: this.typescriptAdmissionCount,
      compactBytes: this.compactBytes,
    });
  }
}

const storage = new AsyncLocalStorage<SourceFileNativeProjectionCollector>();

export function runWithSourceFileNativeProjectionSession<T>(fn: () => T): T {
  return storage.run(new SourceFileNativeProjectionCollector(), fn);
}

export function sourceFileNativeProjectionTelemetry():
  SourceFileNativeProjectionTelemetry | undefined {
  return storage.getStore()?.snapshot();
}

function requireSafeNonNegInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || !Number.isFinite(value)) {
    throw new SourceFileNativeProjectionGateError(`${label}-invalid`);
  }
  return value;
}

export function noteSourceFileEligibleInputs(count: number): void {
  const current = storage.getStore();
  if (!current) return;
  current.eligibleInputCount += requireSafeNonNegInt(count, 'eligibleInputCount');
}

export function noteSourceFileTypescriptProjection(count = 1): void {
  const current = storage.getStore();
  if (!current) return;
  current.typescriptProjectionCount += requireSafeNonNegInt(count, 'typescriptProjectionCount');
}

export function noteSourceFileTypescriptAdmission(count = 1): void {
  const current = storage.getStore();
  if (!current) return;
  current.typescriptAdmissionCount += requireSafeNonNegInt(count, 'typescriptAdmissionCount');
}

export function noteSourceFileNativeProjection(consumers: number, compactBytes: number): void {
  const current = storage.getStore();
  if (!current) return;
  current.nativeProjectionConsumers += requireSafeNonNegInt(consumers, 'nativeProjectionConsumers');
  current.compactBytes += requireSafeNonNegInt(compactBytes, 'compactBytes');
}

export function noteSourceFileNativeSent(consumers: number): void {
  const current = storage.getStore();
  if (!current) return;
  current.nativeSentConsumers += requireSafeNonNegInt(consumers, 'nativeSentConsumers');
}

export function noteSourceFileNativeIngest(consumers: number): void {
  const current = storage.getStore();
  if (!current) return;
  current.nativeIngestConsumers += requireSafeNonNegInt(consumers, 'nativeIngestConsumers');
}

export function noteSourceFileNativeCommitted(consumers: number): void {
  const current = storage.getStore();
  if (!current) return;
  current.nativeCommittedConsumers += requireSafeNonNegInt(consumers, 'nativeCommittedConsumers');
}

export class SourceFileNativeProjectionGateError extends Error {
  readonly code = 'source-file-native-projection-gate';
  constructor(message: string) {
    super(message);
    this.name = 'SourceFileNativeProjectionGateError';
  }
}

function gate(condition: boolean, message: string): void {
  if (!condition) throw new SourceFileNativeProjectionGateError(message);
}

function gateSafeNonNegInt(value: number, label: string): void {
  gate(Number.isSafeInteger(value) && value >= 0 && Number.isFinite(value), `${label}-invalid`);
}

function assertNativeCoverage(telemetry: SourceFileNativeProjectionTelemetry): void {
  gate(telemetry.eligibleInputCount > 0, 'eligible-empty');
  gate(telemetry.nativeProjectionConsumers === telemetry.eligibleInputCount, 'projection-coverage');
  gate(telemetry.nativeSentConsumers === telemetry.eligibleInputCount, 'sent-coverage');
  gate(telemetry.nativeIngestConsumers === telemetry.eligibleInputCount, 'ingest-coverage');
  gate(telemetry.nativeCommittedConsumers === telemetry.eligibleInputCount, 'commit-coverage');
  gate(
    telemetry.nativeProjectionConsumers === telemetry.nativeIngestConsumers,
    'projection-ingest-mismatch'
  );
  gate(telemetry.typescriptProjectionCount === 0, 'typescript-projection-rerun');
  gate(telemetry.typescriptAdmissionCount === 0, 'typescript-admission-rerun');
  gate(telemetry.compactBytes > 0, 'compact-empty');
}

/**
 * Fail-closed completeness gate for a frozen per-build snapshot.
 *
 * - `optional`: early-return when native path was not entered (native counts 0).
 * - `required`: native path must have run with full coverage (qualification).
 */
export function assertSourceFileNativePathComplete(
  telemetry: SourceFileNativeProjectionTelemetry,
  mode: SourceFileNativeGateMode = 'optional'
): void {
  gate(telemetry.schema === SOURCE_FILE_NATIVE_PROJECTION_SCHEMA, 'schema-mismatch');
  gateSafeNonNegInt(telemetry.eligibleInputCount, 'eligibleInputCount');
  gateSafeNonNegInt(telemetry.nativeProjectionConsumers, 'nativeProjectionConsumers');
  gateSafeNonNegInt(telemetry.nativeSentConsumers, 'nativeSentConsumers');
  gateSafeNonNegInt(telemetry.nativeIngestConsumers, 'nativeIngestConsumers');
  gateSafeNonNegInt(telemetry.nativeCommittedConsumers, 'nativeCommittedConsumers');
  gateSafeNonNegInt(telemetry.typescriptProjectionCount, 'typescriptProjectionCount');
  gateSafeNonNegInt(telemetry.typescriptAdmissionCount, 'typescriptAdmissionCount');
  gateSafeNonNegInt(telemetry.compactBytes, 'compactBytes');
  gate(mode === 'optional' || mode === 'required', 'mode-invalid');

  if (mode === 'required') {
    assertNativeCoverage(telemetry);
    return;
  }

  if (
    telemetry.nativeProjectionConsumers === 0 &&
    telemetry.nativeSentConsumers === 0 &&
    telemetry.nativeIngestConsumers === 0 &&
    telemetry.nativeCommittedConsumers === 0
  ) {
    return;
  }

  assertNativeCoverage(telemetry);
}

/** Qualification entry: native path must have executed for this build. */
export function assertSourceFileNativePathRequired(
  telemetry: SourceFileNativeProjectionTelemetry
): void {
  assertSourceFileNativePathComplete(telemetry, 'required');
}

/** @deprecated Use assertSourceFileNativePathComplete on a session snapshot. */
export function assertSourceFileNativePathExclusive(
  telemetry?: SourceFileNativeProjectionTelemetry
): void {
  const snapshot = telemetry ?? storage.getStore()?.snapshot();
  if (!snapshot) {
    throw new SourceFileNativeProjectionGateError('no-active-session');
  }
  assertSourceFileNativePathComplete(snapshot);
}
