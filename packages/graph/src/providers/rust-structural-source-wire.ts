import type { GraphStructuralLanguage } from '../contracts/index.js';

/**
 * Decodes opaque SSA2/SSA3 bytes from `GraphNativePort.analyzeStructuralSource`.
 * Do not treat undecoded wire as structural facts.
 */
export const RUST_STRUCTURAL_SOURCE_WIRE_MAGIC = 'SSA2';
export const RUST_STRUCTURAL_SOURCE_WIRE_VERSION = 2;
export const RUST_STRUCTURAL_SOURCE_WIRE_MAGIC_SSA3 = 'SSA3';
/** SSA3 v3: structural IR + code view only. */
export const RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_LEGACY = 3;
/** SSA3 v4: ECMAScript re-export and import clause sections. */
export const RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_CLAUSES = 4;
/** SSA3 v5: Python import clause section. */
export const RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_PYTHON = 5;
/** SSA3 v6: compact Node/Python response without the redundant masked source. */
export const RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_COMPACT = 6;
/** SSA3 v7: declaration visibility/default flags, call lookbehind projection, python __all__. */
export const RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_PROJECTION = 7;
/** SSA3 v8: unique sorted ECMAScript moduleSpecifiers (ESM mask/scan skip). */
export const RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3 = 8;
/** Wire count sentinel: unique-cap overflow; list is not authoritative. */
export const RUST_STRUCTURAL_MODULE_SPECIFIERS_OVERFLOW_SENTINEL = 0xffff_ffff;

export type DecodedEcmascriptReexportClause = Readonly<{
  readonly specifier: string;
  readonly names: ReadonlyArray<
    Readonly<{ readonly exportedName: string; readonly sourceExportedName: string }>
  >;
}>;

export type DecodedEcmascriptImportClause = Readonly<{
  readonly specifier: string;
  readonly names: ReadonlyArray<
    Readonly<{ readonly localName: string; readonly exportedName: string }>
  >;
}>;

export type DecodedRustStructuralSource = Readonly<{
  contractVersion: number;
  truncated: boolean;
  /** Empty when the payload is legacy SSA2 without an embedded matrix code view. */
  codeView: string;
  readonly ecmascriptReexportClauses: readonly DecodedEcmascriptReexportClause[];
  readonly ecmascriptImportClauses: readonly DecodedEcmascriptImportClause[];
  readonly pythonImportClauses: readonly DecodedEcmascriptImportClause[];
  readonly pythonAllNames: readonly string[];
  /**
   * Unique sorted when authoritative. `undefined` when the native section used the
   * overflow sentinel (cap exceeded) — consumers must not treat this as empty.
   */
  readonly moduleSpecifiers: readonly string[] | undefined;
  declarations: ReadonlyArray<
    Readonly<{
      name: string;
      detail: 'function' | 'type' | 'value' | 'method';
      line: number;
      visible?: boolean;
      isDefaultExport?: boolean;
    }>
  >;
  exportPairs: ReadonlyArray<readonly [exported: string, local: string]>;
  callSites: ReadonlyArray<
    Readonly<{
      name: string;
      index: number;
      line: number;
      excludeKeyword?: boolean;
      excludeCtor?: boolean;
      isMember?: boolean;
      receiver?: string;
    }>
  >;
}>;

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function readStringAt(blob: Uint8Array, offset: number, tableLen: number): string {
  if (offset >= tableLen) throw new Error('rust-structural-wire-string-offset');
  let end = offset;
  while (end < tableLen && blob[end] !== 0) end += 1;
  if (end >= tableLen) throw new Error('rust-structural-wire-string-unterminated');
  return new TextDecoder('utf-8', { fatal: true }).decode(blob.subarray(offset, end));
}

function sectionBytes(count: number, recordBytes: number, label: string): number {
  if (!Number.isInteger(count) || count < 0) throw new Error(`${label}-limit`);
  if (recordBytes <= 0 || !Number.isSafeInteger(count * recordBytes)) {
    throw new Error(`${label}-overflow`);
  }
  return count * recordBytes;
}

function declarationDetail(
  kindCode: number
): DecodedRustStructuralSource['declarations'][number]['detail'] {
  if (kindCode === 0) return 'function';
  if (kindCode === 1) return 'type';
  if (kindCode === 2) return 'value';
  if (kindCode === 3) return 'method';
  throw new Error('rust-structural-wire-decl-kind');
}

function readEcmascriptReexportClauses(
  view: DataView,
  stringTable: Uint8Array,
  tableLen: number,
  cursor: number,
  bytes: Uint8Array
): { clauses: DecodedEcmascriptReexportClause[]; cursor: number } {
  if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
  const clauseCount = readU32(view, cursor);
  cursor += 4;
  if (clauseCount > 1024) throw new Error('rust-structural-wire-reexport-limit');
  const clauses: DecodedEcmascriptReexportClause[] = [];
  for (let i = 0; i < clauseCount; i += 1) {
    if (cursor + 8 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
    const specifierIdx = readU32(view, cursor);
    const nameCount = readU32(view, cursor + 4);
    cursor += 8;
    if (nameCount > 512) throw new Error('rust-structural-wire-reexport-name-limit');
    const nameBytes = sectionBytes(nameCount, 8, 'rust-structural-wire-reexport-name');
    if (cursor + nameBytes > bytes.byteLength) {
      throw new Error('rust-structural-wire-reexport-bounds');
    }
    const names: DecodedEcmascriptReexportClause['names'][number][] = [];
    for (let j = 0; j < nameCount; j += 1) {
      const exportedIdx = readU32(view, cursor);
      const sourceIdx = readU32(view, cursor + 4);
      cursor += 8;
      names.push(
        Object.freeze({
          exportedName: readStringAt(stringTable, exportedIdx, tableLen),
          sourceExportedName: readStringAt(stringTable, sourceIdx, tableLen),
        })
      );
    }
    clauses.push(
      Object.freeze({
        specifier: readStringAt(stringTable, specifierIdx, tableLen),
        names: Object.freeze(names),
      })
    );
  }
  return { clauses, cursor };
}

function readEcmascriptImportClauses(
  view: DataView,
  stringTable: Uint8Array,
  tableLen: number,
  cursor: number,
  bytes: Uint8Array
): { clauses: DecodedEcmascriptImportClause[]; cursor: number } {
  if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
  const clauseCount = readU32(view, cursor);
  cursor += 4;
  if (clauseCount > 1024) throw new Error('rust-structural-wire-import-limit');
  const clauses: DecodedEcmascriptImportClause[] = [];
  for (let i = 0; i < clauseCount; i += 1) {
    if (cursor + 8 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
    const specifierIdx = readU32(view, cursor);
    const nameCount = readU32(view, cursor + 4);
    cursor += 8;
    if (nameCount > 512) throw new Error('rust-structural-wire-import-name-limit');
    const nameBytes = sectionBytes(nameCount, 8, 'rust-structural-wire-import-name');
    if (cursor + nameBytes > bytes.byteLength) {
      throw new Error('rust-structural-wire-import-bounds');
    }
    const names: DecodedEcmascriptImportClause['names'][number][] = [];
    for (let j = 0; j < nameCount; j += 1) {
      const localIdx = readU32(view, cursor);
      const exportedIdx = readU32(view, cursor + 4);
      cursor += 8;
      names.push(
        Object.freeze({
          localName: readStringAt(stringTable, localIdx, tableLen),
          exportedName: readStringAt(stringTable, exportedIdx, tableLen),
        })
      );
    }
    clauses.push(
      Object.freeze({
        specifier: readStringAt(stringTable, specifierIdx, tableLen),
        names: Object.freeze(names),
      })
    );
  }
  return { clauses, cursor };
}

export function decodeRustStructuralSourceWire(bytes: Uint8Array): DecodedRustStructuralSource {
  if (bytes.byteLength < 14) throw new Error('rust-structural-wire-too-short');
  const magic = new TextDecoder().decode(bytes.subarray(0, 4));
  const ssa3 = magic === RUST_STRUCTURAL_SOURCE_WIRE_MAGIC_SSA3;
  if (!ssa3 && magic !== RUST_STRUCTURAL_SOURCE_WIRE_MAGIC) {
    throw new Error('rust-structural-wire-magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const contractVersion = readU32(view, 4);
  if (ssa3) {
    if (
      contractVersion !== RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3 &&
      contractVersion !== RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_PROJECTION &&
      contractVersion !== RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_COMPACT &&
      contractVersion !== RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_PYTHON &&
      contractVersion !== RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_CLAUSES &&
      contractVersion !== RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_LEGACY
    ) {
      throw new Error('rust-structural-wire-version');
    }
  } else if (contractVersion !== RUST_STRUCTURAL_SOURCE_WIRE_VERSION) {
    throw new Error('rust-structural-wire-version');
  }
  const truncated = bytes[8] === 1;
  if (bytes[8] !== 0 && bytes[8] !== 1) {
    throw new Error('rust-structural-wire-flags');
  }
  if (bytes[9] !== 0) {
    throw new Error('rust-structural-wire-flags');
  }
  const tableLen = readU32(view, 10);
  let cursor = 14;
  if (cursor + tableLen > bytes.byteLength) throw new Error('rust-structural-wire-table-bounds');
  const stringTable = bytes.subarray(cursor, cursor + tableLen);
  cursor += tableLen;
  if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');

  const projection = contractVersion >= RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_PROJECTION;
  const declCount = readU32(view, cursor);
  cursor += 4;
  const maxDecl = 16_384;
  if (declCount > maxDecl) throw new Error('rust-structural-wire-decl-limit');
  const declBytes = sectionBytes(declCount, 13, 'rust-structural-wire-decl');
  if (cursor + declBytes > bytes.byteLength) throw new Error('rust-structural-wire-decl-bounds');
  const declarations: DecodedRustStructuralSource['declarations'][number][] = [];
  for (let i = 0; i < declCount; i += 1) {
    const line = readU32(view, cursor);
    const kindCode = bytes[cursor + 4] ?? 0;
    const nameIdx = readU32(view, cursor + 5);
    const flags = readU32(view, cursor + 9);
    cursor += 13;
    const detail = declarationDetail(kindCode);
    declarations.push(
      Object.freeze({
        name: readStringAt(stringTable, nameIdx, tableLen),
        detail,
        line,
        ...(projection
          ? {
              visible: (flags & 1) !== 0,
              isDefaultExport: (flags & 2) !== 0,
            }
          : {}),
      })
    );
  }

  if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
  const exportCount = readU32(view, cursor);
  cursor += 4;
  if (exportCount > 8192) throw new Error('rust-structural-wire-export-limit');
  const exportBytes = sectionBytes(exportCount, 8, 'rust-structural-wire-export');
  if (cursor + exportBytes > bytes.byteLength)
    throw new Error('rust-structural-wire-export-bounds');
  const exportPairs: (readonly [string, string])[] = [];
  for (let i = 0; i < exportCount; i += 1) {
    const exportedIdx = readU32(view, cursor);
    const localIdx = readU32(view, cursor + 4);
    cursor += 8;
    exportPairs.push([
      readStringAt(stringTable, exportedIdx, tableLen),
      readStringAt(stringTable, localIdx, tableLen),
    ]);
  }

  if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
  const callCount = readU32(view, cursor);
  cursor += 4;
  if (callCount > 65_536) throw new Error('rust-structural-wire-call-limit');
  const callRecordBytes = projection ? 20 : 12;
  const callBytes = sectionBytes(callCount, callRecordBytes, 'rust-structural-wire-call');
  if (cursor + callBytes > bytes.byteLength) throw new Error('rust-structural-wire-call-bounds');
  const callSites: DecodedRustStructuralSource['callSites'][number][] = [];
  for (let i = 0; i < callCount; i += 1) {
    const nameIdx = readU32(view, cursor);
    const index = readU32(view, cursor + 4);
    const line = readU32(view, cursor + 8);
    if (projection) {
      const flags = readU32(view, cursor + 12);
      const receiverIdx = readU32(view, cursor + 16);
      cursor += 20;
      callSites.push(
        Object.freeze({
          name: readStringAt(stringTable, nameIdx, tableLen),
          index,
          line,
          excludeKeyword: (flags & 1) !== 0,
          excludeCtor: (flags & 2) !== 0,
          isMember: (flags & 4) !== 0,
          ...(receiverIdx !== 0xffff_ffff
            ? { receiver: readStringAt(stringTable, receiverIdx, tableLen) }
            : {}),
        })
      );
    } else {
      cursor += 12;
      callSites.push({ name: readStringAt(stringTable, nameIdx, tableLen), index, line });
    }
  }

  let codeView = '';
  let ecmascriptReexportClauses: DecodedEcmascriptReexportClause[] = [];
  let ecmascriptImportClauses: DecodedEcmascriptImportClause[] = [];
  let pythonImportClauses: DecodedEcmascriptImportClause[] = [];
  const pythonAllNames: string[] = [];
  let moduleSpecifiers: string[] | undefined;
  if (ssa3) {
    if (contractVersion >= RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_CLAUSES) {
      const reexports = readEcmascriptReexportClauses(view, stringTable, tableLen, cursor, bytes);
      cursor = reexports.cursor;
      ecmascriptReexportClauses = reexports.clauses;
      const imports = readEcmascriptImportClauses(view, stringTable, tableLen, cursor, bytes);
      cursor = imports.cursor;
      ecmascriptImportClauses = imports.clauses;
    }
    if (contractVersion >= RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3_PYTHON) {
      const pythonImports = readEcmascriptImportClauses(view, stringTable, tableLen, cursor, bytes);
      cursor = pythonImports.cursor;
      pythonImportClauses = pythonImports.clauses;
    }
    if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
    const codeViewIdx = readU32(view, cursor);
    cursor += 4;
    codeView = readStringAt(stringTable, codeViewIdx, tableLen);
    if (projection) {
      if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
      const allCount = readU32(view, cursor);
      cursor += 4;
      if (allCount > 8192) throw new Error('rust-structural-wire-python-all-limit');
      const allBytes = sectionBytes(allCount, 4, 'rust-structural-wire-python-all');
      if (cursor + allBytes > bytes.byteLength) {
        throw new Error('rust-structural-wire-python-all-bounds');
      }
      for (let i = 0; i < allCount; i += 1) {
        const nameIdx = readU32(view, cursor);
        cursor += 4;
        pythonAllNames.push(readStringAt(stringTable, nameIdx, tableLen));
      }
    }
    if (contractVersion >= RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3) {
      if (cursor + 4 > bytes.byteLength) throw new Error('rust-structural-wire-truncated');
      const specifierCount = readU32(view, cursor);
      cursor += 4;
      if (specifierCount === RUST_STRUCTURAL_MODULE_SPECIFIERS_OVERFLOW_SENTINEL) {
        moduleSpecifiers = undefined;
      } else {
        if (specifierCount > 4096) throw new Error('rust-structural-wire-specifier-limit');
        const specifierBytes = sectionBytes(specifierCount, 4, 'rust-structural-wire-specifier');
        if (cursor + specifierBytes > bytes.byteLength) {
          throw new Error('rust-structural-wire-specifier-bounds');
        }
        const collected: string[] = [];
        for (let i = 0; i < specifierCount; i += 1) {
          const nameIdx = readU32(view, cursor);
          cursor += 4;
          collected.push(readStringAt(stringTable, nameIdx, tableLen));
        }
        moduleSpecifiers = collected;
      }
    }
  }

  if (cursor !== bytes.byteLength) throw new Error('rust-structural-wire-trailing-bytes');

  return Object.freeze({
    contractVersion,
    truncated,
    codeView,
    ecmascriptReexportClauses: Object.freeze(ecmascriptReexportClauses),
    ecmascriptImportClauses: Object.freeze(ecmascriptImportClauses),
    pythonImportClauses: Object.freeze(pythonImportClauses),
    pythonAllNames: Object.freeze(pythonAllNames),
    moduleSpecifiers: moduleSpecifiers === undefined ? undefined : Object.freeze(moduleSpecifiers),
    declarations: Object.freeze(declarations),
    exportPairs: Object.freeze(exportPairs),
    callSites: Object.freeze(callSites),
  });
}

export function matrixLanguageToStructuralAbi(
  language: GraphStructuralLanguage | null
): number | undefined {
  if (language === null) return 255;
  const map: Record<string, number> = {
    node: 0,
    python: 1,
    go: 2,
    java: 3,
    dotnet: 4,
    rust: 5,
    'c-cpp': 6,
    'objective-c-matlab': 7,
    php: 8,
    ruby: 9,
    swift: 10,
    elixir: 11,
    kotlin: 12,
  };
  return map[language];
}
