export const SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT = 2_048;

import type { MatrixCallSite } from './matrix-source-language.js';
import type {
  DecodedEcmascriptImportClause,
  DecodedEcmascriptReexportClause,
  DecodedRustStructuralSource,
} from './rust-structural-source-wire.js';

export type SourceFileSyntaxFinding = Readonly<{
  readonly name: string;
  readonly detail: 'function' | 'type' | 'value' | 'method';
  readonly line: number;
  /** When set by Rust projection, host skips line/export visibility heuristics. */
  readonly visible?: boolean;
  /** When set by Rust projection, host skips default-export source scans. */
  readonly isDefaultExport?: boolean;
}>;

export type TypeScriptSourceFileSyntax = Readonly<{
  readonly kind: 'typescript-syntax';
  readonly encodingFallback: boolean;
  readonly generated: boolean;
  readonly codeView: string;
  readonly findings: readonly SourceFileSyntaxFinding[];
  readonly discovered: number;
  readonly truncated: boolean;
  readonly exportPairs: readonly (readonly [string, string])[];
  readonly pythonAllNames: readonly string[] | undefined;
  readonly callSites: readonly MatrixCallSite[];
}>;

export type NativeStructuralSourceFileSyntax = Readonly<{
  readonly kind: 'native-structural-ir';
  readonly encodingFallback: boolean;
  readonly generated: boolean;
  readonly codeView: string;
  readonly findings: readonly SourceFileSyntaxFinding[];
  readonly discovered: number;
  readonly truncated: boolean;
  readonly exportPairs: readonly (readonly [string, string])[];
  readonly pythonAllNames: readonly string[] | undefined;
  readonly callSites: readonly MatrixCallSite[];
  readonly ecmascriptReexportClauses: readonly DecodedEcmascriptReexportClause[];
  readonly ecmascriptImportClauses: readonly DecodedEcmascriptImportClause[];
  readonly pythonImportClauses: readonly DecodedEcmascriptImportClause[];
  /**
   * Unique sorted when native section was complete. `undefined` means overflow /
   * non-authoritative — callers must not publish or treat as empty.
   */
  readonly moduleSpecifiers: readonly string[] | undefined;
}>;

export type SourceFileSyntax = TypeScriptSourceFileSyntax | NativeStructuralSourceFileSyntax;

export function sourceFileSyntaxCodeView(syntax: SourceFileSyntax): string | undefined {
  if (syntax.kind === 'typescript-syntax') return syntax.codeView;
  return syntax.codeView.length > 0 ? syntax.codeView : undefined;
}

export function nativeSyntaxFromDecoded(
  decoded: DecodedRustStructuralSource,
  encodingFallback: boolean,
  generated: boolean,
  pythonAllNames: readonly string[] | undefined
): NativeStructuralSourceFileSyntax {
  const allNames =
    pythonAllNames ?? (decoded.pythonAllNames.length > 0 ? decoded.pythonAllNames : undefined);
  return Object.freeze({
    kind: 'native-structural-ir',
    encodingFallback,
    generated,
    codeView: decoded.codeView,
    findings: Object.freeze(
      decoded.declarations.slice(0, SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT).map((decl) =>
        Object.freeze({
          name: decl.name,
          detail: decl.detail,
          line: decl.line,
          ...(decl.visible !== undefined ? { visible: decl.visible } : {}),
          ...(decl.isDefaultExport !== undefined ? { isDefaultExport: decl.isDefaultExport } : {}),
        })
      )
    ),
    discovered: decoded.declarations.length,
    truncated:
      decoded.truncated || decoded.declarations.length > SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT,
    exportPairs: Object.freeze(
      decoded.exportPairs.map((pair) => Object.freeze([pair[0], pair[1]] as const))
    ),
    pythonAllNames: allNames ? Object.freeze([...allNames]) : undefined,
    callSites: Object.freeze(decoded.callSites.map((site) => Object.freeze({ ...site }))),
    ecmascriptReexportClauses: Object.freeze(decoded.ecmascriptReexportClauses.map((c) => c)),
    ecmascriptImportClauses: Object.freeze(decoded.ecmascriptImportClauses.map((c) => c)),
    pythonImportClauses: Object.freeze(decoded.pythonImportClauses.map((c) => c)),
    moduleSpecifiers:
      decoded.moduleSpecifiers === undefined
        ? undefined
        : Object.freeze([...decoded.moduleSpecifiers]),
  });
}
