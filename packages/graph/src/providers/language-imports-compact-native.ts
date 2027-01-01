/** Declared-import transport; no TS scanner, resolver or identity projection. */
import { Buffer } from 'node:buffer';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from './ecmascript-imports-compact-native.js';

export function scanLanguageImportsNative(
  native: GraphNativePort,
  source: string,
  language: string
) {
  if (Buffer.byteLength(source, 'utf8') > 8 * 1024 * 1024)
    throw new Error('language-native-source-budget');
  return decodeLanguageImportsScanResponse(
    executeImportCommand(native, packImportCommand(0, 9, [language, source]))
  );
}

export function decodeLanguageImportsScanResponse(bytes: Uint8Array) {
  if (
    bytes.byteLength < 12 ||
    bytes.byteLength > 24 * 1024 * 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'LIS1'
  )
    throw new Error('language-native-scan-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint32(4, true),
    count = view.getUint32(8, true);
  if (flags > 1 || count > 500_000 || count > (bytes.byteLength - 12) / 4)
    throw new Error('language-native-scan-count');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const specifiers: string[] = [],
    seen = new Set<string>();
  let at = 12;
  for (let i = 0; i < count; i++) {
    if (at + 4 > bytes.byteLength) throw new Error('language-native-scan-truncated');
    const length = view.getUint32(at, true);
    at += 4;
    if (at + length > bytes.byteLength) throw new Error('language-native-scan-truncated');
    const value = decoder.decode(bytes.subarray(at, at + length));
    at += length;
    if (seen.has(value)) throw new Error('language-native-scan-duplicate');
    seen.add(value);
    specifiers.push(value);
  }
  if (at !== bytes.byteLength) throw new Error('language-native-scan-trailing');
  return { specifiers, dynamic: flags === 1 };
}
