import { describe, expect, it } from 'vitest';

import type { GraphNativePort } from '../../src/ports/index.js';
import { routeRustStructuralSourceProduction } from '../../src/providers/rust-structural-source-route.js';

describe('rust structural source route provenance', () => {
  it('maps missing native method to native-unavailable', () => {
    const route = routeRustStructuralSourceProduction('foo();\n', 'node', undefined);
    expect(route).toEqual({ engine: 'typescript', reason: 'native-unavailable' });
  });

  it('maps rejected native status to native-failed', () => {
    const native = {
      analyzeStructuralSource: () =>
        Object.freeze({
          status: 'rejected' as const,
          rejectionCode: 'GRAPH_NATIVE_SOURCE_LIMIT_EXCEEDED',
          diagnostics: Object.freeze([]),
        }),
    } as unknown as GraphNativePort;
    const route = routeRustStructuralSourceProduction('foo();\n', 'node', native);
    expect(route.engine).toBe('typescript');
    expect(route.reason).toBe('native-failed');
  });

  it('maps failed native status to native-failed', () => {
    const native = {
      analyzeStructuralSource: () =>
        Object.freeze({
          status: 'failed' as const,
          rejectionCode: 'GRAPH_NATIVE_ENGINE_TRAPPED',
          diagnostics: Object.freeze([]),
        }),
    } as unknown as GraphNativePort;
    const route = routeRustStructuralSourceProduction('foo();\n', 'node', native);
    expect(route.reason).toBe('native-failed');
  });
});
