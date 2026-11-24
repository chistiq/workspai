import { AsyncLocalStorage } from 'node:async_hooks';
export type NativeSourceEdgeStage = 'projected' | 'sent' | 'acked' | 'committed' | 'typescript';
export interface NativeSourceEdgeCounts {
  readonly providerId: string;
  projected: number;
  sent: number;
  acked: number;
  committed: number;
  typescript: number;
}
const ackObserver = new AsyncLocalStorage<(providerId: string, count: number) => void>();
/** Deterministic test fault boundary: ACK observed, FINALIZE not yet sent. */
export function runWithNativeSourceEdgeAckObserverForTest<T>(
  observer: (providerId: string, count: number) => void,
  fn: () => T
): T {
  return ackObserver.run(observer, fn);
}
const storage = new AsyncLocalStorage<Map<string, NativeSourceEdgeCounts>>();
export function runWithNativeSourceEdgeTelemetry<T>(fn: () => T): T {
  return storage.run(new Map(), fn);
}
export function noteNativeSourceEdges(
  stage: NativeSourceEdgeStage,
  providerId: string,
  count: number
): void {
  const current = storage.getStore();
  if (!current) return;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('native-source-edge-count');
  if (count === 0) return;
  let row = current.get(providerId);
  if (!row) {
    if (current.size >= 128) throw new Error('native-source-edge-provider-limit');
    row = { providerId, projected: 0, sent: 0, acked: 0, committed: 0, typescript: 0 };
    current.set(providerId, row);
  }
  const next = row[stage] + count;
  if (!Number.isSafeInteger(next)) throw new Error('native-source-edge-count-overflow');
  row[stage] = next;
  if (stage === 'acked') ackObserver.getStore()?.(providerId, count);
}
export function nativeSourceEdgeTelemetry(): readonly Readonly<NativeSourceEdgeCounts>[] {
  return Object.freeze(
    [...(storage.getStore()?.values() ?? [])].map((row) => Object.freeze({ ...row }))
  );
}
export function assertNativeSourceEdgesCommitted(
  rows: readonly Readonly<NativeSourceEdgeCounts>[],
  required = false
): void {
  let nativeCount = 0;
  for (const row of rows) {
    for (const stage of ['projected', 'sent', 'acked', 'committed', 'typescript'] as const) {
      if (!Number.isSafeInteger(row[stage]) || row[stage] < 0)
        throw new Error('native-source-edge-count');
    }
    if (row.projected > 0) nativeCount += 1;
    if (row.typescript !== 0 && (required || row.projected > 0)) {
      throw new Error('native-source-edge-typescript-rerun');
    }
    if (
      row.projected !== row.sent ||
      row.projected !== row.acked ||
      row.projected !== row.committed
    ) {
      throw new Error('native-source-edge-commit-coverage');
    }
  }
  if (required && nativeCount === 0) throw new Error('native-source-edge-no-projection');
}
