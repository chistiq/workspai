/** Bounded transport for Rust-owned classification and balanced sampling. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';
const LANGUAGES = new Set([
  'node',
  'python',
  'go',
  'java',
  'dotnet',
  'rust',
  'c-cpp',
  'objective-c-matlab',
  'php',
  'ruby',
  'swift',
  'elixir',
  'kotlin',
]);
export function selectImportInventoryNative(
  native: GraphNativePort,
  profile: 'ecmascript' | 'language' | 'structural',
  sample: boolean,
  locators: readonly string[]
) {
  if (locators.length > 100_000) throw new Error('import-inventory-input-budget');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 15, [
      profile === 'ecmascript' ? 0 : profile === 'language' ? 1 : 2,
      sample ? 1 : 0,
      locators.length,
      ...locators,
    ])
  );
  if (
    bytes.length < 16 ||
    bytes.length > 4 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'PIN1'
  )
    throw new Error('import-inventory-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const word = () => {
    if (at + 4 > bytes.length) throw new Error('import-inventory-truncated');
    const n = view.getUint32(at, true);
    at += 4;
    return n;
  };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const language = () => {
    const n = word();
    if (n > 32 || at + n > bytes.length) throw new Error('import-inventory-language');
    const value = decoder.decode(bytes.subarray(at, at + n));
    at += n;
    if (
      !LANGUAGES.has(value) ||
      (profile === 'ecmascript' ? value !== 'node' : profile === 'language' && value === 'node')
    )
      throw new Error('import-inventory-language');
    return value;
  };
  const eligibleCount = word(),
    count = word(),
    matchedCount = word();
  if (
    eligibleCount > locators.length ||
    count > eligibleCount ||
    matchedCount > 13 ||
    matchedCount > count ||
    count > (bytes.length - at) / 8
  )
    throw new Error('import-inventory-count');
  const matched: string[] = [];
  for (let i = 0; i < matchedCount; i++) {
    const value = language();
    if (matched.includes(value)) throw new Error('import-inventory-language');
    matched.push(value);
  }
  const selected: { index: number; language: string }[] = [];
  let previous = -1;
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const index = word(),
      value = language();
    if (index <= previous || index >= locators.length || !matched.includes(value))
      throw new Error('import-inventory-index');
    selected.push({ index, language: value });
    previous = index;
    seen.add(value);
  }
  if (
    at !== bytes.length ||
    seen.size !== matched.length ||
    (eligibleCount > 0 && count === 0) ||
    (!sample && count !== eligibleCount)
  )
    throw new Error('import-inventory-incomplete');
  return { eligibleCount, selected, matched };
}
