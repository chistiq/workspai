import type { GraphNativePort } from '../ports/index.js';
import type {
  GraphNativeStructuralSourceRequest,
  GraphNativeStructuralSourceResult,
} from '../ports/index.js';
import type { GraphStructuralLanguage } from '../contracts/index.js';
import {
  extractMatrixDeclarations,
  scanMatrixCallSites,
  type MatrixCallSite,
} from './matrix-source-language.js';
import { maskMatrixSourceLiteralsCached } from './matrix-source-mask.js';
import { parseExportNameMap } from './matrix-export-name-map.js';
import {
  decodeRustStructuralSourceWire,
  type DecodedRustStructuralSource,
} from './rust-structural-source-wire.js';

export type {
  GraphNativeStructuralSourceRequest,
  GraphNativeStructuralSourceResult,
} from '../ports/index.js';

export type RustStructuralSourceRoute =
  | {
      readonly engine: 'typescript';
      readonly reason: 'native-unavailable' | 'native-failed' | 'native-mismatch';
    }
  | {
      readonly engine: 'rust-wasm';
      readonly reason: 'parity-qualified';
      readonly decoded: DecodedRustStructuralSource;
    };

type NativeStructural = GraphNativePort & {
  analyzeStructuralSource?: (
    request: GraphNativeStructuralSourceRequest
  ) => GraphNativeStructuralSourceResult;
};

function sameCallSites(left: readonly MatrixCallSite[], right: readonly MatrixCallSite[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (site, index) =>
      site.name === right[index]?.name &&
      site.index === right[index]?.index &&
      site.line === right[index]?.line
  );
}

function parityAgainstTypeScript(
  source: string,
  language: GraphStructuralLanguage | null,
  contentDigest: string,
  decoded: DecodedRustStructuralSource
): boolean {
  const codeView =
    decoded.codeView.length > 0
      ? decoded.codeView
      : maskMatrixSourceLiteralsCached(source, language, contentDigest);
  const referenceCalls = scanMatrixCallSites(source, language, codeView);
  const referenceExports = [...parseExportNameMap(source, codeView).entries()];
  const referenceDecl = extractMatrixDeclarations(source, language, codeView);
  const rustExports = decoded.exportPairs.map(([exported, local]) => [exported, local] as const);
  if (
    rustExports.length !== referenceExports.length ||
    !rustExports.every(
      (pair, index) =>
        pair[0] === referenceExports[index]?.[0] && pair[1] === referenceExports[index]?.[1]
    )
  ) {
    return false;
  }
  const rustCalls: MatrixCallSite[] = decoded.callSites.map((site) => ({
    name: site.name,
    index: site.index,
    line: site.line,
  }));
  if (!sameCallSites(rustCalls, referenceCalls)) return false;
  if (
    decoded.declarations.length !== referenceDecl.length ||
    !decoded.declarations.every((decl, index) => {
      const ref = referenceDecl[index];
      return ref && decl.name === ref.name && decl.detail === ref.detail && decl.line === ref.line;
    })
  ) {
    return false;
  }
  return true;
}

/** Production path: Rust only; fail-closed to TypeScript on any error (no dual exec). */
export function routeRustStructuralSourceProduction(
  source: string,
  language: GraphStructuralLanguage | null,
  native: GraphNativePort | undefined
): RustStructuralSourceRoute {
  const analyze = (native as NativeStructural | undefined)?.analyzeStructuralSource;
  if (!analyze || !native) {
    return { engine: 'typescript', reason: 'native-unavailable' };
  }
  const result = analyze.call(native, { source, language });
  if (result.status === 'rejected' || result.status === 'failed') {
    return { engine: 'typescript', reason: 'native-failed' };
  }
  if (!result.wire) {
    return { engine: 'typescript', reason: 'native-failed' };
  }
  try {
    const decoded = decodeRustStructuralSourceWire(result.wire);
    return { engine: 'rust-wasm', reason: 'parity-qualified', decoded };
  } catch {
    return { engine: 'typescript', reason: 'native-failed' };
  }
}

/** Diagnostic / fixture path: dual-run parity gate (not for per-file production). */
export function routeRustStructuralSourceDiagnostic(
  source: string,
  language: GraphStructuralLanguage | null,
  contentDigest: string,
  native: GraphNativePort | undefined
): RustStructuralSourceRoute {
  const production = routeRustStructuralSourceProduction(source, language, native);
  if (production.engine === 'typescript') return production;
  if (!parityAgainstTypeScript(source, language, contentDigest, production.decoded)) {
    return { engine: 'typescript', reason: 'native-mismatch' };
  }
  return production;
}

/** @deprecated Use routeRustStructuralSourceDiagnostic for parity checks only. */
export function routeRustStructuralSource(
  source: string,
  language: GraphStructuralLanguage | null,
  contentDigest: string,
  native: GraphNativePort | undefined
): RustStructuralSourceRoute {
  return routeRustStructuralSourceDiagnostic(source, language, contentDigest, native);
}
