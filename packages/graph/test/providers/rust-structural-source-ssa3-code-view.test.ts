import { describe, expect, it } from 'vitest';

import { createNodeRustWasmGraphNativePort } from '../../src/adapters/node/rust-wasm-engine.js';
import {
  decodeRustStructuralSourceWire,
  RUST_STRUCTURAL_SOURCE_WIRE_MAGIC_SSA3,
  RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3,
} from '../../src/providers/rust-structural-source-wire.js';

const engineUrl = new URL('../../dist/native/graph-engine.wasm', import.meta.url);

describe('rust structural source SSA3 compact response', () => {
  it('omits the redundant Node masked source while retaining native calls', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const source = "import { a } from './dep.js';\nexport { x };\nfoo();\n";
    const result = native.analyzeStructuralSource!({ source, language: 'node' });
    expect(result.status).toBe('complete');
    expect(result.wire).toBeDefined();
    expect(new TextDecoder().decode(result.wire!.subarray(0, 4))).toBe(
      RUST_STRUCTURAL_SOURCE_WIRE_MAGIC_SSA3
    );
    const decoded = decodeRustStructuralSourceWire(result.wire!);
    expect(decoded.contractVersion).toBe(RUST_STRUCTURAL_SOURCE_WIRE_VERSION_SSA3);
    expect(decoded.codeView).toBe('');
    expect(decoded.moduleSpecifiers).toEqual(['./dep.js']);
    expect(decoded.callSites.map((site) => site.name)).toContain('foo');
    const foo = decoded.callSites.find((site) => site.name === 'foo');
    expect(foo?.excludeKeyword).toBe(false);
    expect(foo?.excludeCtor).toBe(false);
    expect(foo?.isMember).toBe(false);
  });

  it('does not retain supplementary string literals in the response', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const source = 'const s = "🎉";\nfoo();\n';
    const result = native.analyzeStructuralSource!({ source, language: 'node' });
    expect(result.status).toBe('complete');
    const decoded = decodeRustStructuralSourceWire(result.wire!);
    expect(decoded.codeView).toBe('');
    expect(decoded.moduleSpecifiers).toEqual([]);
    expect(decoded.callSites.map((site) => site.name)).toContain('foo');
  });

  it('marks moduleSpecifiers non-authoritative on unique-cap overflow', async () => {
    const native = await createNodeRustWasmGraphNativePort(engineUrl);
    const lines: string[] = [];
    for (let index = 0; index < 4097; index += 1) {
      lines.push(`import 'pkg-${String(index)}';`);
    }
    const source = `${lines.join('\n')}\n`;
    const result = native.analyzeStructuralSource!({ source, language: 'node' });
    expect(result.status).toBe('complete');
    const decoded = decodeRustStructuralSourceWire(result.wire!);
    expect(decoded.moduleSpecifiers).toBeUndefined();
  });
});
