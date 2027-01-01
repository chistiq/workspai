import { describe, it, expect } from 'vitest';
import * as m from '../../src/providers/matrix-source-language.js';
import {
  maskMatrixSourceLiterals as mask,
  maskMatrixSourceLiteralsCached as cached,
  matchAllInMatrixCodeView,
  isMatrixCodeChannelIndex,
} from '../../src/providers/matrix-source-mask.js';

describe('source binding boundaries', () => {
  const source = [
    'import main, { a, type B, c as d, } from "./lib";',
    'import * as mod from "./lib";',
    'import single from "./lib";',
    'import {x} from "foreign";',
    'import {x} from "./missing";',
    'import {} from "./lib";',
    'import { 123 } from "./lib";',
    'export { a, c as d, type B, } from "./lib";',
    'export * from "./lib";',
    'export * from "foreign";',
    'export {x} from "foreign";',
    'export {x} from "./missing";',
    'export {} from "./lib";',
  ].join('\n');
  const path = 'src/client.ts',
    target = 'src/lib/index.ts',
    files = new Set([target]);
  const resolutions = new Map([
    ['./lib', null],
    ['./missing', 'mapped.ts'],
  ]);
  it.each(['node' as const, null])('resolves index imports consistently for %s', (language) => {
    const clauses = m.matrixEcmascriptImportClausesOracle(source, language);
    const bindings = m.extractMatrixImportBindings(path, source, language, files);
    expect(bindings.map((b) => b.localName)).toEqual(['main', 'a', 'd', 'mod', 'single']);
    expect(bindings.every((b) => b.locator === target)).toBe(true);
    expect(m.extractMatrixImportBindingsLineAnchored(path, source, language, files)).toEqual(
      bindings
    );
    expect(m.extractMatrixLocalImportLocatorsLineAnchored(path, source, language, files)).toEqual([
      target,
    ]);
    expect(m.resolveMatrixImportBindingsFromClauses(path, clauses, language, files)).toEqual(
      bindings
    );
    expect(
      m.resolveMatrixImportBindingsFromClauses(path, clauses, language, files, resolutions)
    ).toEqual([{ localName: 'x', exportedName: 'x', locator: 'mapped.ts' }]);
    const exports = m.matrixEcmascriptReexportClausesOracle(source, language);
    const reexports = m.extractMatrixReexportBindings(path, source, language, files);
    expect(reexports.map((b) => b.exportedName).sort()).toEqual(['*', 'a', 'd']);
    expect(m.extractMatrixReexportBindingsLineAnchored(path, source, language, files)).toEqual(
      expect.arrayContaining(reexports)
    );
    expect(m.resolveMatrixReexportBindingsFromClauses(path, exports, language, files)).toEqual(
      reexports
    );
    expect(
      m.resolveMatrixReexportBindingsFromClauses(path, exports, language, files, resolutions)
    ).toEqual([{ sourceExportedName: 'x', exportedName: 'x', locator: 'mapped.ts' }]);
  });
  it('does not mix ECMAScript and Python binding semantics', () => {
    expect(m.matrixEcmascriptImportClausesOracle(source, 'python')).toEqual([]);
    expect(m.matrixEcmascriptReexportClausesOracle(source, 'python')).toEqual([]);
    expect(m.extractMatrixReexportBindings(path, source, 'python', files)).toEqual([]);
    expect(m.extractMatrixReexportBindingsLineAnchored(path, source, 'python', files)).toEqual([]);
    expect(m.resolveMatrixImportBindingsFromClauses(path, [], 'python', files)).toEqual([]);
    expect(m.extractMatrixImportBindings(path, source, 'go', files)).toEqual([]);
    expect(m.extractMatrixImportBindingsLineAnchored(path, source, 'go', files)).toEqual([]);
  });
  it('resolves packages, stars and aliases while omitting unresolved Python imports', () => {
    const py = [
      'from .local import (a, b as c, )',
      'from pkg import *',
      'from .local import *',
      'from missing import lost',
      'from pkg import (123)',
    ].join('\n');
    const root = 'src/a.py',
      available = new Set(['src/local.py', 'pkg/__init__.py']);
    const bindings = m.extractMatrixImportBindings(root, py, 'python', available);
    expect(bindings.map((b) => b.localName)).toEqual(['a', 'c', '*', '*']);
    expect(m.extractMatrixImportBindingsLineAnchored(root, py, 'python', available)).toEqual(
      bindings
    );
    expect(m.extractMatrixLocalImportLocatorsLineAnchored(root, py, 'python', available)).toEqual([
      ...available,
    ]);
    expect(
      m.resolveMatrixPythonImportBindingsFromClauses(
        root,
        m.matrixPythonImportClausesOracle(py),
        available
      )
    ).toEqual(bindings);
  });
  it('accepts literal Python exports only with a position-preserving code view', () => {
    const s = '__all__ = ("x", "y")';
    expect(m.parseMatrixPythonAllNames(s, mask(s, 'python'))).toEqual(['x', 'y']);
    for (const code of ['__all__ = []', '# ' + s, '__all__ = build()'])
      expect(m.parseMatrixPythonAllNames(code, mask(code, 'python'))).toBeUndefined();
    expect(m.parseMatrixPythonAllNames(s, '')).toBeUndefined();
  });
});

describe('lexical masking at token boundaries', () => {
  const tick = String.fromCharCode(96);
  it.each([
    ['node', '/[a/b]hidden/gi; live()'],
    ['node', 'return /hidden\\/x/;live()'],
    ['node', 'const r = /hidden\r\nlive()'],
    ['node', 'const s = "hidden\nlive()'],
    ['node', tick + 'hidden\\$' + '{hidden} ' + '$' + '{({a:live()})}' + tick],
    ['go', tick + 'hidden()' + tick + ';live()'],
    ['ruby', '# hidden()\nlive()'],
    ['python', 'rf"""hidden {{hidden}} {({"k":live()})}"""'],
    ['python', '"hidden\\"more"\nlive()'],
    ['python', '"hidden\nlive()'],
  ] as const)('masks literals and preserves live calls in %s (%s)', (language, s) => {
    const view = mask(s, language);
    expect(view).toHaveLength(s.length);
    expect(view.indexOf('live()')).toBe(s.indexOf('live()'));
    expect(view).not.toContain('hidden');
  });
  it('distinguishes division after expression terminators from regular expressions', () => {
    for (const lhs of ['i++', 'i--', 'box[0]', 'fn()', 'value'])
      expect(mask(lhs + ' / divisor / 2', null)).toContain('divisor');
  });
  it('guards code view offsets and cache digest fallbacks', () => {
    const s = '  "hidden"';
    expect(cached(s, null, 'invalid')).toBe(mask(s, null));
    expect(cached(s, null, 'a'.repeat(64))).toBe(mask(s, null));
    for (const i of [-1, 3, s.length]) expect(isMatrixCodeChannelIndex(s, null, i)).toBe(false);
    expect(matchAllInMatrixCodeView(s, mask(s, null), /\s+/gu)).toHaveLength(1);
    expect(() => matchAllInMatrixCodeView(s, '', /x/gu)).toThrow(/length/);
  });
});
