/** Bounded inventory metadata transport; Rust owns exclusion/language classification. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { packImportCommand, executeImportCommand } from './ecmascript-imports-compact-native.js';
export function selectRepositoryInventoryNative(
  native: GraphNativePort,
  locators: readonly string[]
) {
  if (locators.length > 100_000) throw new Error('repository-inventory-budget');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 21, [locators.length, ...locators])
  );
  if (
    bytes.length < 16 ||
    bytes.length > 24 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'RFI1'
  )
    throw new Error('repository-inventory-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    count = view.getUint32(4, true),
    recognized = view.getUint32(8, true),
    supported = view.getUint32(12, true);
  if (
    count > locators.length ||
    supported > recognized ||
    recognized > count ||
    count > (bytes.length - 16) / 12
  )
    throw new Error('repository-inventory-count');
  let at = 16,
    prev = -1,
    observedRecognized = 0,
    observedSupported = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const rows: { index: number; known: boolean; supported: boolean; extension: string }[] = [];
  for (let n = 0; n < count; n++) {
    if (at + 12 > bytes.length) throw new Error('repository-inventory-truncated');
    const index = view.getUint32(at, true),
      flags = view.getUint32(at + 4, true),
      length = view.getUint32(at + 8, true);
    at += 12;
    if (
      index <= prev ||
      index >= locators.length ||
      ![0, 1, 3].includes(flags) ||
      at + length > bytes.length
    )
      throw new Error('repository-inventory-row');
    const extension = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    prev = index;
    observedRecognized += Number((flags & 1) !== 0);
    observedSupported += Number((flags & 2) !== 0);
    rows.push({ index, known: (flags & 1) !== 0, supported: (flags & 2) !== 0, extension });
  }
  if (at !== bytes.length || recognized !== observedRecognized || supported !== observedSupported)
    throw new Error('repository-inventory-trailing');
  return { rows, recognized, supported };
}
