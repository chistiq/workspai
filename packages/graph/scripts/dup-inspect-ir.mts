import { loadNodeBundledGraphNativePort } from '../src/adapters/node/index.ts';
import { decodeRustStructuralSourceWire } from '../src/providers/rust-structural-source-wire.ts';
import { scanMatrixCallSites } from '../src/providers/matrix-source-language.ts';
import { maskMatrixSourceLiteralsCached } from '../src/providers/matrix-source-mask.ts';

const sourceIndex =
  'import twin from "./shared/a.ts";\nimport "./shared/b.ts";\ntwin();\n';
const sourceA = 'export function twin() {\n  return 1;\n}\nexport default twin;\n';

const native = await loadNodeBundledGraphNativePort();
if (!native?.analyzeStructuralSource) {
  console.error('no native');
  process.exit(1);
}

for (const [label, source] of [
  ['index', sourceIndex],
  ['a', sourceA],
] as const) {
  const result = native.analyzeStructuralSource({ source, language: 'node' });
  const decoded =
    (result.status === 'complete' || result.status === 'ok') && result.wire
      ? decodeRustStructuralSourceWire(result.wire)
      : null;
  const codeView = maskMatrixSourceLiteralsCached(
    source,
    'node',
    'deadbeef'
  );
  const tsCalls = scanMatrixCallSites(source, 'node', codeView);
  console.log(
    JSON.stringify(
      {
        label,
        status: result.status,
        rustCalls: decoded?.callSites,
        rustImports: decoded?.ecmascriptImportClauses,
        rustDecls: decoded?.declarations,
        rustExports: decoded?.exportPairs,
        tsCalls,
      },
      null,
      2
    )
  );
}
