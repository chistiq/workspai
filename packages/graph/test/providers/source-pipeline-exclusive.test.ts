import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { runWithRustSourcePipelineFlag } from '../../src/application/rust-source-pipeline-env.js';
import {
  nativeSourcePipelineTelemetry,
  runWithNativeSourcePipelineTelemetry,
} from '../../src/application/native-source-pipeline-telemetry.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createSourceDeclarationsProvider } from '../../src/providers/source-declarations.js';
import { createSourceDeclarationsOracleProvider } from '../support/source-declarations-oracle.js';
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
function request(contents: Record<string, string | Uint8Array>): GraphProviderCollectionRequest {
  return {
    scope: { kind: 'project', projectIds: ['exclusive'] },
    observedAt: '2026-10-16T00:00:00Z',
    inputs: Object.entries(contents).map(([locator, body]) => ({
      locator,
      byteLength: Buffer.byteLength(body),
      mediaType: 'text/plain',
      digest: { algorithm: 'sha256', value: sha(body) },
    })),
    readInput: async (input) => {
      const value = contents[input.locator]!;
      return typeof value === 'string' ? Buffer.from(value) : value;
    },
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (bytes) => sha(bytes),
    }),
  };
}
it('cannot re-enable TS compute with the obsolete opt-out; borrowed scopes stay mutable', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const req = request({
    'src/a.ts': 'export function run() {}\nrun();',
    'README.md': 'not source',
  });
  const identity = vi.fn(() => {
    throw new Error('TS identity rerun');
  });
  const forbidden = vi.fn(() => {
    throw new Error('legacy structural rerun');
  });
  const provider = createSourceDeclarationsProvider({
    native: { ...native, extractDeclarations: forbidden, analyzeStructuralSourceBatch: forbidden },
  });
  await runWithNativeSourcePipelineTelemetry(async () => {
    const batch = (await runWithRustSourcePipelineFlag(false, () =>
      provider.collect({ ...req, resolveIdentity: identity })
    )) as GraphFactBatch;
    expect(batch.facts.length).toBeGreaterThan(0);
    expect(identity).not.toHaveBeenCalled();
    expect(forbidden).not.toHaveBeenCalled();
    expect(nativeSourcePipelineTelemetry()).toMatchObject({
      eligibleInputs: 1,
      consumers: 1,
      nativeExecution: 1,
      projectedLocators: 1,
      typescriptIdentityHash: 0,
      typescriptFactProject: 0,
    });
    expect(Object.isFrozen(batch.facts[0])).toBe(true);
    expect(Object.isFrozen(req.scope)).toBe(false);
    if (req.scope.kind !== 'project') throw new Error('fixture scope');
    (req.scope.projectIds as string[]).push('caller-change');
    expect(batch.facts[0]!.scope).toEqual({ kind: 'project', projectIds: ['exclusive'] });
  });
});
it('isolates read failures and preserves latin1 diagnostics without hiding unreadable inputs', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const req = request({
    'a.ts': 'export function a() {}',
    'b.ts': Buffer.from('// caf\xe9\nexport function b() {}', 'latin1'),
    'c.ts': 'unreadable',
  });
  const readInput: GraphProviderCollectionRequest['readInput'] = async (input, options) => {
    if (input.locator === 'c.ts') throw Error('read failed');
    return req.readInput(input, options);
  };
  const oracle = (await runWithRustSourcePipelineFlag(false, () =>
    createSourceDeclarationsOracleProvider().collect({ ...req, readInput })
  )) as GraphFactBatch;
  await runWithNativeSourcePipelineTelemetry(async () => {
    const actual = (await createSourceDeclarationsProvider({ native }).collect({
      ...req,
      readInput,
      resolveIdentity: () => {
        throw new Error('TS identity rerun');
      },
    })) as GraphFactBatch;
    expect(actual.status).toBe('partial');
    expect(actual.facts).toEqual(oracle.facts);
    expect(actual.diagnostics).toEqual(oracle.diagnostics);
    expect(actual.unknownZones).toEqual(oracle.unknownZones);
    expect(actual.processing.find((row) => row.input.locator === 'c.ts')).toMatchObject({
      outcome: 'failed',
    });
    expect(nativeSourcePipelineTelemetry()).toMatchObject({
      eligibleInputs: 3,
      rejectedInputs: 1,
      consumers: 2,
      projectedLocators: 2,
      explicitFallback: 0,
    });
  });
});
it('releases the Rust session on an engine rejection and never invokes a TS fallback', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const release = vi.fn(native.releaseSourcePipelineSession!);
  const provider = createSourceDeclarationsProvider({
    native: {
      ...native,
      releaseSourcePipelineSession: release,
      sourcePipelineCommand: (wire) =>
        new DataView(wire.buffer, wire.byteOffset, wire.byteLength).getUint32(8, true) === 1
          ? { status: 'failed', rejectionCode: 'TEST_NATIVE_REJECT' }
          : native.sourcePipelineCommand!(wire),
    },
  });
  const identity = vi.fn(() => {
    throw new Error('TS fallback');
  });
  await expect(
    provider.collect({
      ...request({ 'a.ts': 'export function a() {}' }),
      resolveIdentity: identity,
    })
  ).rejects.toThrow('TEST_NATIVE_REJECT');
  expect(release).toHaveBeenCalledTimes(1);
  expect(identity).not.toHaveBeenCalled();
  await expect(
    createSourceDeclarationsProvider({ loadNative: async () => undefined }).collect(
      request({ 'a.ts': '' })
    )
  ).rejects.toThrow('source-pipeline-native-unavailable');
});
