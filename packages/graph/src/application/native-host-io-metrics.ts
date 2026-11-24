/**
 * Per-build Node-side I/O and encoding counters for native composition diagnosis.
 * Each build owns an isolated collector via AsyncLocalStorage; concurrent builds
 * cannot reset or contaminate each other's counters.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface GraphCompositionNativeHostIoStats {
  /** Wall time awaiting lazy provider stream production inside native composition. */
  readonly providerStreamPullMs: number;
  /** Wall time admitting, partitioning, encoding, journaling, and sending yielded batches. */
  readonly providerStreamHandleMs: number;
  readonly partitionEncodeMs: number;
  readonly canonicalizeMs: number;
  readonly spillSerializeMs: number;
  readonly spillWriteMs: number;
  readonly journalHashMs: number;
  readonly journalWriteMs: number;
  readonly journalFsyncMs: number;
  readonly hostWireWriteMs: number;
  readonly ackWaitMs: number;
  readonly membershipTableEncodeMs: number;
  readonly trustedObservationMs: number;
  readonly partitionFingerprintMs: number;
  readonly compactRecordEncodeMs: number;
  /** Rust compact decode on resident child (from session stats when present). */
  readonly rustCompactDecodeMs: number;
  readonly rustCanonicalizeMs: number;
  readonly rustFingerprintMs: number;
  readonly rustWalWriteMs: number;
  readonly rustWalFsyncMs: number;
}

const empty = (): GraphCompositionNativeHostIoStats =>
  Object.freeze({
    providerStreamPullMs: 0,
    providerStreamHandleMs: 0,
    partitionEncodeMs: 0,
    canonicalizeMs: 0,
    spillSerializeMs: 0,
    spillWriteMs: 0,
    journalHashMs: 0,
    journalWriteMs: 0,
    journalFsyncMs: 0,
    hostWireWriteMs: 0,
    ackWaitMs: 0,
    membershipTableEncodeMs: 0,
    trustedObservationMs: 0,
    partitionFingerprintMs: 0,
    compactRecordEncodeMs: 0,
    rustCompactDecodeMs: 0,
    rustCanonicalizeMs: 0,
    rustFingerprintMs: 0,
    rustWalWriteMs: 0,
    rustWalFsyncMs: 0,
  });

export class NativeHostIoCollector {
  private active = false;
  private metrics: GraphCompositionNativeHostIoStats = empty();

  begin(): void {
    this.active = true;
    this.metrics = empty();
  }

  snapshot(): GraphCompositionNativeHostIoStats {
    return Object.freeze({ ...this.metrics });
  }

  add(field: keyof GraphCompositionNativeHostIoStats, ms: number): void {
    if (!this.active || !Number.isFinite(ms) || ms <= 0) return;
    this.metrics = Object.freeze({
      ...this.metrics,
      [field]: this.metrics[field] + Math.round(ms * 1000) / 1000,
    });
  }
}

const storage = new AsyncLocalStorage<NativeHostIoCollector>();

export function createNativeHostIoCollector(): NativeHostIoCollector {
  return new NativeHostIoCollector();
}

export function runWithNativeHostIoCollector<T>(collector: NativeHostIoCollector, fn: () => T): T {
  return storage.run(collector, fn);
}

/** Bind the current async chain to this collector (session beginBuild entry). */
export function bindNativeHostIoCollector(collector: NativeHostIoCollector): void {
  storage.enterWith(collector);
}

export function beginNativeHostIoBuild(): void {
  const collector = storage.getStore();
  if (!collector) return;
  collector.begin();
}

export function snapshotNativeHostIoStats(): GraphCompositionNativeHostIoStats {
  return storage.getStore()?.snapshot() ?? empty();
}

function add(field: keyof GraphCompositionNativeHostIoStats, ms: number): void {
  storage.getStore()?.add(field, ms);
}

export function recordPartitionEncodeMs(ms: number): void {
  add('partitionEncodeMs', ms);
}

export function recordProviderStreamPullMs(ms: number): void {
  add('providerStreamPullMs', ms);
}

export function recordProviderStreamHandleMs(ms: number): void {
  add('providerStreamHandleMs', ms);
}

export function recordCanonicalizeMs(ms: number): void {
  add('canonicalizeMs', ms);
}

export function recordSpillSerializeMs(ms: number): void {
  add('spillSerializeMs', ms);
}

export function recordSpillWriteMs(ms: number): void {
  add('spillWriteMs', ms);
}

export function recordJournalHashMs(ms: number): void {
  add('journalHashMs', ms);
}

export function recordJournalWriteMs(ms: number): void {
  add('journalWriteMs', ms);
}

export function recordJournalFsyncMs(ms: number): void {
  add('journalFsyncMs', ms);
}

export function recordHostWireWriteMs(ms: number): void {
  add('hostWireWriteMs', ms);
}

export function recordAckWaitMs(ms: number): void {
  add('ackWaitMs', ms);
}

export function recordMembershipTableEncodeMs(ms: number): void {
  add('membershipTableEncodeMs', ms);
}

export function recordTrustedObservationMs(ms: number): void {
  add('trustedObservationMs', ms);
}

export function recordPartitionFingerprintMs(ms: number): void {
  add('partitionFingerprintMs', ms);
}

export function recordCompactRecordEncodeMs(ms: number): void {
  add('compactRecordEncodeMs', ms);
}

export function recordRustCompactDecodeMs(ms: number): void {
  add('rustCompactDecodeMs', ms);
}

export function recordRustCanonicalizeMs(ms: number): void {
  add('rustCanonicalizeMs', ms);
}

export function recordRustFingerprintMs(ms: number): void {
  add('rustFingerprintMs', ms);
}

export function recordRustWalWriteMs(ms: number): void {
  add('rustWalWriteMs', ms);
}

export function recordRustWalFsyncMs(ms: number): void {
  add('rustWalFsyncMs', ms);
}
