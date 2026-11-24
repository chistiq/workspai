import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createDocumentationSurfacesProvider } from '../../src/providers/documentation-surfaces.js';
import { createArchitectureDecisionsProvider } from '../../src/providers/architecture-decisions.js';
import { createDocumentationSurfacesOracleProvider } from '../support/documentation-surfaces-oracle.js';
import { createArchitectureDecisionsOracleProvider } from '../support/architecture-decisions-oracle.js';
import { packImportCommand } from '../../src/providers/ecmascript-imports-compact-native.js';
import { selectGovernanceInputsNative } from '../../src/providers/native-governance-provider.js';
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
function request(): GraphProviderCollectionRequest {
  const contents: Record<string, string | Uint8Array> = {
    'README.md': '# Hello',
    'notes.md': 'not governed',
    'docs/SECURITY.md': new Uint8Array([0xff]),
    'adrs/1-choix.md': '# Architecture',
    'decisions/README.md': '# Decision',
    'ADR-00.md': '# decision',
    'src/CONTRIBUTING.md': '# fail',
    'adr/unreadable.md': '# fail',
  };
  return {
    scope: { kind: 'workspace', workspaceId: 'workspace:gov' },
    observedAt: '2026-10-17T00:00:00Z',
    inputs: Object.entries(contents).map(([locator, body]) => ({
      locator,
      byteLength: Buffer.byteLength(body),
      mediaType: 'text/plain',
      digest: { algorithm: 'sha256', value: sha(body) },
    })),
    readInput: async (input) => {
      if (input.locator.includes('unreadable') || input.locator.includes('CONTRIBUTING'))
        throw new Error('read failed');
      return Buffer.from(contents[input.locator]!);
    },
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (b) => sha(b),
    }),
  };
}
it.each([
  {
    name: 'documentation',
    factory: createDocumentationSurfacesProvider,
    oracle: createDocumentationSurfacesOracleProvider,
  },
  {
    name: 'decisions',
    factory: createArchitectureDecisionsProvider,
    oracle: createArchitectureDecisionsOracleProvider,
  },
])(
  'projects $name only in Rust, preserving raw document admission and failure evidence',
  async ({ factory, oracle }) => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('missing native');
    const req = request(),
      expected = (await oracle().collect(req)) as GraphFactBatch;
    const identity = vi.fn(() => {
      throw new Error('TS identity rerun');
    });
    const actual = (await factory({ loadNative: async () => native }).collect({
      ...req,
      resolveIdentity: identity,
    })) as GraphFactBatch;
    expect(actual).toEqual({ ...expected, batchId: actual.batchId });
    expect(identity).not.toHaveBeenCalled();
    expect(Object.isFrozen(req.scope)).toBe(false);
    const chunks: GraphFactBatch[] = [];
    for await (const b of factory({ loadNative: async () => native }).partitionStream!({
      ...req,
      resolveIdentity: identity,
      consumeObservedEdgeNativeCompact: true,
    }))
      chunks.push(b);
    expect(chunks[0]!.facts).toHaveLength(0);
    expect(chunks[0]!.nativeCompactBatch).toBeUndefined();
    const rows: string[] = [];
    for (const b of chunks.slice(1)) {
      expect(b.facts).toHaveLength(0);
      if (b.nativeCompactBatch) {
        expect(b.nativeCompactBatch.factCount).toBe(1);
        const c = native.canonicalizeFactBatch!(b.nativeCompactBatch.bytes);
        expect(c.status).toBe('complete');
        rows.push(...c.canonical!);
      }
    }
    const canon = native.canonicalizeFactBatch!(encodeCompactFactBatch(expected.facts)!.bytes);
    expect(rows.sort()).toEqual([...canon.canonical!].sort());
  }
);
it('fails closed without native and validates inventory indices and profile', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  await expect(
    createDocumentationSurfacesProvider({ loadNative: async () => undefined }).collect(request())
  ).rejects.toThrow('governance-native-unavailable');
  const bytes = Buffer.alloc(16);
  bytes.write('GSI1');
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(0, 8);
  bytes.writeUInt32LE(0, 12);
  expect(() =>
    selectGovernanceInputsNative(
      { ...native, sourcePipelineCommand: () => ({ status: 'complete', bytes }) },
      0,
      ['README.md', 'SECURITY.md']
    )
  ).toThrow('governance-inventory-index');
  expect(native.sourcePipelineCommand!(packImportCommand(0, 19, [2, 0])).status).toBe('complete');
  expect(native.sourcePipelineCommand!(packImportCommand(0, 19, [3, 0])).status).toBe('rejected');
  expect(native.sourcePipelineCommand!(packImportCommand(1, 19, [0, 0])).status).toBe('rejected');
  const wire = packImportCommand(0, 19, [0, 1, 'README.md']);
  for (let i = 0; i < wire.length; i++)
    expect(native.sourcePipelineCommand!(wire.subarray(0, i)).status).not.toBe('complete');
});
