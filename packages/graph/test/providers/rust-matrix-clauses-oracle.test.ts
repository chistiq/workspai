import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import type { GraphStructuralLanguage } from '../../src/contracts/index.js';
import {
  matrixEcmascriptImportClausesOracle,
  matrixEcmascriptReexportClausesOracle,
  matrixPythonImportClausesOracle,
} from '../../src/providers/matrix-source-language.js';
import {
  decodeRustStructuralSourceWire,
  RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3,
} from '../../src/providers/rust-structural-source-wire.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);

type ClauseCase = Readonly<{
  id: string;
  source: string;
  language: GraphStructuralLanguage;
}>;

const NODE_CASES: readonly ClauseCase[] = [
  {
    id: 'import-decoy-in-string',
    source: [
      '// import { ghost } from "./real.ts";',
      'const s = "import { ghost } from \\"./real.ts\\"";',
      'import { ok } from "./real.ts";',
      '',
    ].join('\n'),
    language: 'node',
  },
  {
    id: 'reexport-decoy-in-comment',
    source: [
      '/* export * from "./real.ts"; */',
      'const t = `export * from "./real.ts"`;',
      'export * from "./real.ts";',
      '',
    ].join('\n'),
    language: 'node',
  },
  {
    id: 'multiline-import',
    source: "import {\n first,\n second\n} from './dep';",
    language: 'node',
  },
  {
    id: 'multiline-reexport',
    source: "export {\n first as renamed\n} from './dep';",
    language: 'node',
  },
  {
    id: 'star-reexport',
    source: "export * from './dep';",
    language: 'node',
  },
  {
    id: 'namespace-reexport',
    source: "export * as things from './dep';",
    language: 'node',
  },
];

const PYTHON_CASES: readonly ClauseCase[] = [
  {
    id: 'python-from-import',
    source: 'from pkg.mod import a, b as c\n',
    language: 'python',
  },
  {
    id: 'python-relative-from-import',
    source: 'from .sibling import thing\n',
    language: 'python',
  },
];

function clauseSnapshot(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe('rust matrix clauses vs TypeScript oracle', () => {
  it('SSA3 wire contract is current production version', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const result = native.analyzeStructuralSource!({ source: 'foo();\n', language: 'node' });
    expect(result.status).toBe('complete');
    const decoded = decodeRustStructuralSourceWire(result.wire!);
    expect(decoded.contractVersion).toBe(RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3);
  });

  it('ECMAScript re-export and import clauses match oracle', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    for (const item of NODE_CASES) {
      const result = native.analyzeStructuralSource!({
        source: item.source,
        language: item.language,
      });
      expect(result.status, item.id).toBe('complete');
      const decoded = decodeRustStructuralSourceWire(result.wire!);
      const reexportOracle = matrixEcmascriptReexportClausesOracle(item.source, item.language);
      const importOracle = matrixEcmascriptImportClausesOracle(item.source, item.language);
      expect(clauseSnapshot(decoded.ecmascriptReexportClauses), `${item.id}:reexport`).toEqual(
        clauseSnapshot(reexportOracle)
      );
      expect(clauseSnapshot(decoded.ecmascriptImportClauses), `${item.id}:import`).toEqual(
        clauseSnapshot(importOracle)
      );
      expect(decoded.pythonImportClauses, `${item.id}:python-empty`).toEqual([]);
    }
  });

  it('Python import clauses match oracle on wire v5', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    for (const item of PYTHON_CASES) {
      const result = native.analyzeStructuralSource!({
        source: item.source,
        language: item.language,
      });
      expect(result.status, item.id).toBe('complete');
      const decoded = decodeRustStructuralSourceWire(result.wire!);
      const oracle = matrixPythonImportClausesOracle(item.source);
      expect(clauseSnapshot(decoded.pythonImportClauses), item.id).toEqual(clauseSnapshot(oracle));
      expect(decoded.ecmascriptImportClauses, `${item.id}:ecma-empty`).toEqual([]);
      expect(decoded.ecmascriptReexportClauses, `${item.id}:reexport-empty`).toEqual([]);
    }
  });
});
