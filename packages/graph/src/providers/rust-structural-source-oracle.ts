import type { GraphStructuralLanguage } from '../contracts/index.js';
import { extractMatrixDeclarations, scanMatrixCallSites } from './matrix-source-language.js';
import { maskMatrixSourceLiteralsCached } from './matrix-source-mask.js';
import { parseExportNameMap } from './matrix-export-name-map.js';

/** TypeScript matrix reference — sole semantic authority for SSA2 fixtures. */
export type StructuralSourceOracle = Readonly<{
  readonly truncated: false;
  readonly declarations: ReadonlyArray<
    Readonly<{
      readonly name: string;
      readonly detail: 'function' | 'type' | 'value' | 'method';
      readonly line: number;
    }>
  >;
  readonly exportPairs: ReadonlyArray<readonly [exported: string, local: string]>;
  readonly callSites: ReadonlyArray<
    Readonly<{ readonly name: string; readonly index: number; readonly line: number }>
  >;
}>;

export function buildStructuralSourceOracle(
  source: string,
  language: GraphStructuralLanguage | null,
  contentDigest: string
): StructuralSourceOracle {
  const codeView = maskMatrixSourceLiteralsCached(source, language, contentDigest);
  const declarations = extractMatrixDeclarations(source, language, codeView);
  const exportPairs = Object.freeze([...parseExportNameMap(source, codeView).entries()]);
  const callSites = Object.freeze(scanMatrixCallSites(source, language, codeView));
  return Object.freeze({
    truncated: false as const,
    declarations: Object.freeze(
      declarations.map((item) =>
        Object.freeze({ name: item.name, detail: item.detail, line: item.line })
      )
    ),
    exportPairs,
    callSites,
  });
}

export function sameStructuralSourceOracle(
  left: StructuralSourceOracle,
  right: StructuralSourceOracle
): boolean {
  if (left.truncated !== right.truncated) return false;
  if (left.declarations.length !== right.declarations.length) return false;
  if (
    !left.declarations.every(
      (item, index) =>
        item.name === right.declarations[index]?.name &&
        item.detail === right.declarations[index]?.detail &&
        item.line === right.declarations[index]?.line
    )
  ) {
    return false;
  }
  if (left.exportPairs.length !== right.exportPairs.length) return false;
  if (
    !left.exportPairs.every(
      (pair, index) =>
        pair[0] === right.exportPairs[index]?.[0] && pair[1] === right.exportPairs[index]?.[1]
    )
  ) {
    return false;
  }
  if (left.callSites.length !== right.callSites.length) return false;
  return left.callSites.every(
    (site, index) =>
      site.name === right.callSites[index]?.name &&
      site.index === right.callSites[index]?.index &&
      site.line === right.callSites[index]?.line
  );
}
