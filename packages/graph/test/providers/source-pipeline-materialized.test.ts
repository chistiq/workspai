import { createSourceDeclarationsOracleProvider } from '../support/source-declarations-oracle.js';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { runWithRustSourcePipelineFlag } from '../../src/application/rust-source-pipeline-env.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createSourceDeclarationsProvider } from '../../src/providers/source-declarations.js';

import { createEcmaScriptImportsProvider } from '../../src/providers/ecmascript-imports.js';
import { SharedMatrixSourceAnalysisSession } from '../../src/providers/shared-matrix-source-analysis.js';

const scope = { kind: 'project' as const, projectIds: ['materialized'] as [string] };
const contents = {
  'src/generated/api.ts': '// @generated\nexport function twin() {}\nexport function unused() {}\n',
  'src/app.ts':
    "import { twin } from './generated/api.js';\nexport function run() { return twin(); }\n",
};
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function request(): GraphProviderCollectionRequest {
  return {
    scope,
    observedAt: '2026-10-07T12:00:00.000Z',
    inputs: Object.entries(contents).map(([locator, source]) => ({
      locator,
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(source),
      digest: { algorithm: 'sha256', value: sha(source) },
    })),
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (bytes) => sha(bytes),
    }),
    readInput: async (input) =>
      new TextEncoder().encode(contents[input.locator as keyof typeof contents]),
  };
}
function semanticRows(batch: GraphFactBatch) {
  return batch.facts
    .map((fact) => ({
      factId: fact.factId,
      factType: fact.factType,
      subject: fact.subject,
      predicate: fact.predicate,
      object: fact.object,
      evidence: fact.evidence,
      extensions: fact.extensions,
      confidence: fact.confidence,
    }))
    .sort((a, b) => a.factId.localeCompare(b.factId));
}

describe('SP1 materialized API boundary', () => {
  it('materializes Rust output with generated-target parity and no TS identity calls', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native).toBeDefined();
    const provider = createSourceDeclarationsProvider({ native: native! });
    const legacy = (await runWithRustSourcePipelineFlag(false, () =>
      createSourceDeclarationsOracleProvider({ native: native! }).collect(request())
    )) as GraphFactBatch;
    let identityCalls = 0;
    const nativeRequest = {
      ...request(),
      resolveIdentity: async () => {
        identityCalls++;
        throw new Error('TS identity rerun');
      },
    };
    const result = (await runWithRustSourcePipelineFlag(true, () =>
      provider.collect(nativeRequest)
    )) as GraphFactBatch;
    expect(result.status).toBe('complete');
    expect(result.nativeCompactBatch).toBeUndefined();
    expect(result.facts.length).toBeGreaterThan(0);
    expect(identityCalls).toBe(0);
    expect(semanticRows(result)).toEqual(semanticRows(legacy));
    expect(result.facts.every((fact) => fact.observedAt === nativeRequest.observedAt)).toBe(true);
    expect(
      result.coverage.find((row) => row.dimension === 'source-generated-symbols-indexed')?.observed
    ).toBe(2);
    expect(
      result.coverage.find((row) => row.dimension === 'source-generated-symbols-materialized')
        ?.observed
    ).toBe(1);
  });

  it('retains a bound call after the public SSA raw-call limit', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const provider = createSourceDeclarationsProvider({ native: native! });
    const source = `export function tail() {}\n${'junk();'.repeat(65_537)}\ntail();`;
    const input = {
      locator: 'src/dense.ts',
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(source),
      digest: { algorithm: 'sha256' as const, value: sha(source) },
    };
    const denseRequest = {
      ...request(),
      inputs: [input],
      readInput: async () => new TextEncoder().encode(source),
    };
    const legacy = (await runWithRustSourcePipelineFlag(false, () =>
      createSourceDeclarationsOracleProvider({ native: native! }).collect(denseRequest)
    )) as GraphFactBatch;
    const pipeline = (await runWithRustSourcePipelineFlag(true, () =>
      provider.collect(denseRequest)
    )) as GraphFactBatch;
    expect(pipeline.status).toBe('complete');
    expect(pipeline.facts.filter((fact) => fact.factType === 'source.call')).toHaveLength(1);
    expect(semanticRows(pipeline)).toEqual(semanticRows(legacy));
  });

  it.each([
    ["const emoji = '🎉'; import(name); require('pkg');", true],
    ["// import(name)\nconst decoy = 'require(name)'; require('pkg');", false],
    ['import(`pkg`);', true],
    ['require\ufeff(name);', true],
    ['require\u0085(name);', false],
    ["const marker = '🎉';\n".repeat(500) + "require('tail-package');", false],
    ["import('pkg', options);", true],
    ['require(\'pkg\'); import("other");', false],
  ] as const)(
    'shares Rust computed-module evidence without ESM TS remask: %s',
    async (source, computed) => {
      const native = await loadNodeBundledGraphNativePort();
      const shared = new SharedMatrixSourceAnalysisSession();
      const sd = createSourceDeclarationsProvider({ native: native! });
      const esm = createEcmaScriptImportsProvider();
      const input = {
        locator: 'src/modules.ts',
        mediaType: 'text/plain',
        byteLength: Buffer.byteLength(source),
        digest: { algorithm: 'sha256' as const, value: sha(source) },
      };
      const base = {
        ...request(),
        inputs: [input],
        readInput: async () => new TextEncoder().encode(source),
      };
      const legacy = (await esm.collect(base)) as GraphFactBatch;
      const sharedRequest = { ...base, sharedSourceAnalysis: shared };
      try {
        await runWithRustSourcePipelineFlag(true, () => sd.collect(sharedRequest));
        expect(shared.ecmascriptComputedModuleCall(input)).toBe(computed);
        const remask = vi.spyOn(shared, 'matrixStructuralCodeView').mockImplementation(() => {
          throw new Error('ESM TS remask rerun');
        });
        const result = (await esm.collect(sharedRequest)) as GraphFactBatch;
        expect(remask).not.toHaveBeenCalled();
        expect(semanticRows(result)).toEqual(semanticRows(legacy));
        expect(result.unknownZones).toEqual(legacy.unknownZones);
        expect(result.status).toBe(legacy.status);
      } finally {
        shared.release();
      }
    }
  );

  it('fails closed if native materialization is unavailable', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const provider = createSourceDeclarationsProvider({
      native: { ...native!, canonicalizeFactBatch: undefined },
    });
    await expect(
      runWithRustSourcePipelineFlag(true, () => provider.collect(request()))
    ).rejects.toThrow('native-materialization-decoder-unavailable');
  });
});
