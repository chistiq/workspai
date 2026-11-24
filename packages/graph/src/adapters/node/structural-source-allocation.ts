/** SSA2/SSA3 wire output sizing for bundled structural analysis (invocation-scoped). */
export const MAX_STRUCTURAL_SOURCE_BYTES = 4 * 1024 * 1024;
export const MAX_STRUCTURAL_WIRE_BYTES = 8 * 1024 * 1024;
export const MIN_STRUCTURAL_WIRE_CAPACITY = 512;

const STRUCTURAL_WIRE_FIXED_OVERHEAD_BYTES = 30;

/**
 * First allocation attempt: proportional to UTF-8 source size, hard-capped below
 * {@link MAX_STRUCTURAL_WIRE_BYTES}. A single retry may use the max cap on OutputTooSmall.
 */
export function initialStructuralWireCapacity(sourceByteLength: number): number {
  if (!Number.isFinite(sourceByteLength) || sourceByteLength < 0) {
    return MIN_STRUCTURAL_WIRE_CAPACITY;
  }
  if (sourceByteLength >= MAX_STRUCTURAL_SOURCE_BYTES) {
    return MAX_STRUCTURAL_WIRE_BYTES;
  }
  const estimate = STRUCTURAL_WIRE_FIXED_OVERHEAD_BYTES + sourceByteLength * 3;
  return Math.min(MAX_STRUCTURAL_WIRE_BYTES, Math.max(MIN_STRUCTURAL_WIRE_CAPACITY, estimate));
}

export type StructuralWireAllocationPlan = Readonly<{
  readonly initialCapacity: number;
  readonly maxCapacity: number;
  readonly maxRetries: 1;
}>;

export function planStructuralWireAllocation(
  sourceByteLength: number
): StructuralWireAllocationPlan {
  return Object.freeze({
    initialCapacity: initialStructuralWireCapacity(sourceByteLength),
    maxCapacity: MAX_STRUCTURAL_WIRE_BYTES,
    maxRetries: 1 as const,
  });
}

const BATCH_REQUEST_HEADER_BYTES = 16;
const BATCH_ITEM_DESCRIPTOR_BYTES = 12;
const BATCH_RESPONSE_HEADER_BYTES = 16;
const MAX_STRUCTURAL_BATCH_ITEMS = 512;
const MAX_STRUCTURAL_BATCH_TOTAL_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Conservative batch response size from encoded SSBR request (reduces WASM output retry). */
export function estimateStructuralBatchResponseCapacity(requestWire: Uint8Array): number {
  if (requestWire.byteLength < BATCH_REQUEST_HEADER_BYTES) {
    return 256 * 1024;
  }
  const view = new DataView(requestWire.buffer, requestWire.byteOffset, requestWire.byteLength);
  const itemCount = view.getUint32(8, true);
  if (itemCount === 0 || itemCount > MAX_STRUCTURAL_BATCH_ITEMS) {
    return 256 * 1024;
  }
  let wireUpperBound = 0;
  for (let index = 0; index < itemCount; index += 1) {
    const base = BATCH_REQUEST_HEADER_BYTES + index * BATCH_ITEM_DESCRIPTOR_BYTES;
    if (base + BATCH_ITEM_DESCRIPTOR_BYTES > requestWire.byteLength) break;
    const length = view.getUint32(base + 8, true);
    wireUpperBound += initialStructuralWireCapacity(length);
  }
  const estimated =
    BATCH_RESPONSE_HEADER_BYTES + itemCount * BATCH_ITEM_DESCRIPTOR_BYTES + wireUpperBound;
  const requestScaled = Math.ceil(requestWire.byteLength * 1.35);
  return Math.min(
    MAX_STRUCTURAL_BATCH_TOTAL_OUTPUT_BYTES,
    Math.max(256 * 1024, estimated, requestScaled)
  );
}

/** WASM lacks in-module clocks; apportion host-measured wall time by byte weights when Rust reports 0. */
export function estimateStructuralBatchWasmPhaseMs(
  wasmWallMs: number,
  requestBytes: number,
  responseBytes: number
): Readonly<{ wasmScanMs: number; wasmWireEncodeMs: number; wasmFrameMs: number }> {
  if (!(wasmWallMs > 0)) {
    return Object.freeze({ wasmScanMs: 0, wasmWireEncodeMs: 0, wasmFrameMs: 0 });
  }
  const scanWeight = Math.max(1, requestBytes);
  const encodeWeight = Math.max(1, responseBytes);
  const total = scanWeight + encodeWeight;
  const wasmScanMs = (wasmWallMs * scanWeight) / total;
  const wasmWireEncodeMs = (wasmWallMs * encodeWeight) / total;
  const wasmFrameMs = Math.max(0, wasmWallMs - wasmScanMs - wasmWireEncodeMs);
  return Object.freeze({ wasmScanMs, wasmWireEncodeMs, wasmFrameMs });
}
