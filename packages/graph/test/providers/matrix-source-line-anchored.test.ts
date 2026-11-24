import { describe, expect, it } from 'vitest';

import {
  extractMatrixImportBindings,
  extractMatrixImportBindingsLineAnchored,
  extractMatrixReexportBindings,
  extractMatrixReexportBindingsLineAnchored,
} from '../../src/providers/matrix-source-language.js';
import { maskMatrixSourceLiterals } from '../../src/providers/matrix-source-mask.js';

describe('matrix line-anchored import/re-export (native structural)', () => {
  const locator = 'src/decoy.ts';
  const available = new Set(['src/real.ts']);

  it('preserves a named import after side-effect and type-only imports', () => {
    for (const prefix of [
      "import 'styles.css';\n",
      "import 'styles.css'\n",
      "import type { Skip } from './types';\n",
    ]) {
      const source = prefix + "import {\n ok as valid\n} from './real.ts';\n";
      expect(extractMatrixImportBindings(locator, source, 'node', available)).toEqual([
        { locator: 'src/real.ts', localName: 'valid', exportedName: 'ok' },
      ]);
    }
  });

  it('ignores import-like text inside strings and comments', () => {
    const source = [
      '// import { ghost } from "./real.ts";',
      'const s = "import { ghost } from \\"./real.ts\\"";',
      'import { ok } from "./real.ts";',
      '',
    ].join('\n');
    const masked = maskMatrixSourceLiterals(source, 'node');
    const maskedBindings = extractMatrixImportBindings(locator, source, 'node', available, masked);
    const lineBindings = extractMatrixImportBindingsLineAnchored(
      locator,
      source,
      'node',
      available
    );
    expect(maskedBindings.some((b) => b.localName === 'ghost')).toBe(false);
    expect(lineBindings.some((b) => b.localName === 'ok')).toBe(true);
    expect(lineBindings.some((b) => b.localName === 'ghost')).toBe(false);
  });

  it('ignores re-export decoys unless line-anchored at column zero', () => {
    const source = [
      '/* export * from "./real.ts"; */',
      'const t = `export * from "./real.ts"`;',
      'export * from "./real.ts";',
      '',
    ].join('\n');
    const masked = maskMatrixSourceLiterals(source, 'node');
    const maskedRe = extractMatrixReexportBindings(locator, source, 'node', available, masked);
    const lineRe = extractMatrixReexportBindingsLineAnchored(locator, source, 'node', available);
    expect(maskedRe.length).toBeLessThanOrEqual(1);
    expect(lineRe.length).toBe(1);
    expect(lineRe[0]?.exportedName).toBe('*');
  });
});
