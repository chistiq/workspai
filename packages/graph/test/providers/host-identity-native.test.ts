import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { resolveGraphEntityIdentity } from '../../src/conformance/identity.js';
import { createGitHeadProvider } from '../../src/providers/git-head.js';
import { createScopeContainmentProvider } from '../../src/providers/scope-containment.js';
import { createGitHeadOracleProvider } from '../support/git-head-oracle.js';
import { createScopeContainmentOracleProvider } from '../support/scope-containment-oracle.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { projectHostIdentityNative } from '../../src/providers/host-identity-native.js';
import type { GraphNativePort } from '../../src/ports/index.js';

const digestPort = {
  algorithm: 'sha256' as const,
  digest: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
};
const scope = { kind: 'project' as const, projectIds: ['host-identity-test'] as [string] };
function request(source: string, mode: 0 | 1): GraphProviderCollectionRequest {
  const bytes = new TextEncoder().encode(source);
  const input = {
    locator: mode === 0 ? '.git/HEAD' : 'workspai.workspace-identity',
    digest: {
      algorithm: 'sha256' as const,
      value: createHash('sha256').update(bytes).digest('hex'),
    },
    mediaType: 'text/plain',
    byteLength: bytes.byteLength,
  };
  return {
    scope,
    inputs: [input],
    observedAt: '2026-10-18T00:00:00.000Z',
    readInput: async () => bytes,
    resolveIdentity: (identity) => resolveGraphEntityIdentity(identity, digestPort),
  };
}

describe('Rust-owned host evidence projection', () => {
  it('matches independent Git and workspace identity oracles without a TS resolver rerun', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust is required');
    const fail = vi.fn(() => {
      throw new Error('TypeScript identity must not run');
    });
    for (const [mode, sources] of [
      [
        0,
        [
          'ref: refs/heads/feature/main\n',
          '\ufeffref: refs/heads/main\r\n',
          'a'.repeat(40),
          'b'.repeat(64),
          'ref: refs/heads/../bad',
          'ref: refs/tags/v1',
        ],
      ],
      [
        1,
        [
          '{"workspaceId":"platform-workspace"}',
          '\ufeff{"workspaceId":"platform-workspace"}',
          '{"workspaceId":"first","workspaceId":"last"}',
          '{"workspaceId":"../unsafe"}',
          '{"workspaceId":"x","extra":1}',
          '{"nested":{"workspaceId":"x"}}',
        ],
      ],
    ] as const) {
      const product =
        mode === 0 ? createGitHeadProvider({ native }) : createScopeContainmentProvider({ native });
      const oracle =
        mode === 0 ? createGitHeadOracleProvider() : createScopeContainmentOracleProvider();
      for (const source of sources) {
        const req = request(source, mode);
        const expected = await oracle.collect!(req);
        const actual = await product.collect!({ ...req, resolveIdentity: fail });
        expect(actual).toEqual(expected);
      }
    }
    expect(fail).not.toHaveBeenCalled();
  });
  it('returns compact bytes without materializing facts for compact consumers', async () => {
    const base = await loadNodeBundledGraphNativePort();
    if (!base) throw new Error('bundled Rust is required');
    const native = {
      ...base,
      canonicalizeFactBatch: vi.fn(() => {
        throw new Error('no materialization');
      }),
    };
    for (const mode of [0, 1] as const) {
      const provider =
        mode === 0 ? createGitHeadProvider({ native }) : createScopeContainmentProvider({ native });
      const req = request(mode === 0 ? 'ref: refs/heads/main' : '{"workspaceId":"w"}', mode);
      const actual = (await provider.collect!({
        ...req,
        consumeObservedEdgeNativeCompact: true,
      })) as GraphFactBatch;
      expect(actual.facts).toEqual([]);
      expect(actual.nativeCompactBatch?.factCount).toBe(1);
      expect(actual.coverage[0]?.observed).toBe(1);
    }
    expect(native.canonicalizeFactBatch).not.toHaveBeenCalled();
  });
  it('rejects malformed responses and oversized raw inputs', () => {
    const req = request('ref: refs/heads/main', 0);
    const native = {
      sourcePipelineCommand: () => ({ status: 'complete', bytes: new Uint8Array(8) }),
    } as unknown as GraphNativePort;
    expect(() =>
      projectHostIdentityNative(native, 0, new Uint8Array(4097), req.inputs[0]!, scope, {
        id: 'x',
        version: '1',
      })
    ).toThrow('source-limit');
    expect(() =>
      projectHostIdentityNative(native, 0, new Uint8Array(), req.inputs[0]!, scope, {
        id: 'x',
        version: '1',
      })
    ).toThrow('host-identity-wire');
  });
});
