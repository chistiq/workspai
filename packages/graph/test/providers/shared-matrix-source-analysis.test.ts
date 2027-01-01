import { describe, expect, it } from 'vitest';

import type {
  GraphProviderCollectionRequest,
  GraphProviderInput,
} from '../../src/contracts/index.js';
import { SharedMatrixSourceAnalysisSession } from '../../src/providers/shared-matrix-source-analysis.js';

const scope = { kind: 'project' as const, projectIds: ['test-project'] as [string] };

function input(locator: string, digest: string): GraphProviderInput {
  return {
    locator,
    mediaType: 'text/plain',
    byteLength: 8,
    digest: { algorithm: 'sha256', value: digest },
  };
}

function collectionRequest(
  session: SharedMatrixSourceAnalysisSession,
  reads: Map<string, Uint8Array>
): GraphProviderCollectionRequest {
  return {
    scope,
    inputs: [],
    observedAt: '2026-01-01T00:00:00.000Z',
    resolveIdentity: async () => ({ accepted: false as const, issues: [] }),
    readInput: async (file) => {
      const bytes = reads.get(file.locator) ?? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      reads.set(file.locator, bytes);
      return bytes;
    },
    sharedSourceAnalysis: session,
  };
}

describe('SharedMatrixSourceAnalysisSession', () => {
  it('evicts LRU entries when derived growth exceeds the byte budget', async () => {
    const session = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 96 });
    const reads = new Map<string, Uint8Array>();
    const request = collectionRequest(session, reads);

    await session.readMatrixDecoded(request, input('a.ts', 'a'.repeat(64)), { maxBytes: 32 });
    await session.readMatrixDecoded(request, input('b.ts', 'b'.repeat(64)), { maxBytes: 32 });
    expect(session.statsSnapshot().entryCount).toBe(2);

    const decoded = await session.readMatrixDecoded(request, input('a.ts', 'a'.repeat(64)), {
      maxBytes: 32,
    });
    session.matrixStructuralCodeView(input('a.ts', 'a'.repeat(64)), decoded);
    session.matrixExportPairs(input('a.ts', 'a'.repeat(64)), decoded);
    session.matrixCallSites(input('a.ts', 'a'.repeat(64)), decoded);

    const stats = session.statsSnapshot();
    expect(stats.retainedBytes).toBeLessThanOrEqual(96);
    expect(stats.entryCount).toBeLessThanOrEqual(2);
  });

  it('does not cache a single entry larger than the byte budget', async () => {
    const session = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 16 });
    const reads = new Map<string, Uint8Array>([['big.ts', new Uint8Array(32)]]);
    const request = collectionRequest(session, reads);
    await session.readMatrixDecoded(request, input('big.ts', 'c'.repeat(64)), { maxBytes: 64 });
    expect(session.statsSnapshot().entryCount).toBe(0);
    expect(session.statsSnapshot().retainedBytes).toBe(0);
  });

  it('refreshes LRU order on repeated hits', async () => {
    const session = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 40 });
    const reads = new Map<string, Uint8Array>();
    const request = collectionRequest(session, reads);
    await session.readMatrixDecoded(request, input('a.ts', 'a'.repeat(64)), { maxBytes: 16 });
    await session.readMatrixDecoded(request, input('b.ts', 'b'.repeat(64)), { maxBytes: 16 });
    await session.readMatrixDecoded(request, input('a.ts', 'a'.repeat(64)), { maxBytes: 16 });
    await session.readMatrixDecoded(request, input('c.ts', 'c'.repeat(64)), { maxBytes: 16 });
    const stats = session.statsSnapshot();
    expect(stats.retainedBytes).toBeLessThanOrEqual(40);
    expect(stats.hits).toBeGreaterThan(0);
  });

  it('releases retained bytes on release()', async () => {
    const session = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 128 });
    const reads = new Map<string, Uint8Array>();
    const request = collectionRequest(session, reads);
    await session.readMatrixDecoded(request, input('a.ts', 'a'.repeat(64)), { maxBytes: 16 });
    expect(session.statsSnapshot().retainedBytes).toBeGreaterThan(0);
    const hitsBefore = session.statsSnapshot().hits;
    const missesBefore = session.statsSnapshot().misses;
    const avoidedBefore = session.statsSnapshot().avoidedInputReads;
    session.release();
    expect(session.statsSnapshot()).toEqual({
      hits: hitsBefore,
      misses: missesBefore,
      retainedBytes: 0,
      avoidedInputReads: avoidedBefore,
      entryCount: 0,
      moduleSpecifierPublishCount: 0,
      moduleSpecifierLookupHitCount: 0,
      moduleSpecifierLookupMissCount: 0,
    });
  });

  it('rolls back matrixDecoded when decoded growth exceeds the byte budget', async () => {
    const session = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 96 });
    const reads = new Map<string, Uint8Array>([['a.ts', Buffer.from('a'.repeat(64))]]);
    const request = collectionRequest(session, reads);
    const file = input('a.ts', 'a'.repeat(64));
    // Raw 64B fits; retaining decoded text would push footprint to 128B.
    const decoded = await session.readMatrixDecoded(request, file, { maxBytes: 64 });
    expect(decoded.text.length).toBe(64);
    const stats = session.statsSnapshot();
    expect(stats.entryCount).toBe(1);
    expect(stats.retainedBytes).toBeLessThanOrEqual(96);
    // Rejected growth must not leave decoded text cached under-accounted.
    expect(stats.retainedBytes).toBe(64);
    // Second read still works (ephemeral or re-decode); accounting stays honest.
    await session.readMatrixDecoded(request, file, { maxBytes: 64 });
    expect(session.statsSnapshot().retainedBytes).toBeLessThanOrEqual(96);
    expect(session.statsSnapshot().retainedBytes).toBe(64);
  });

  it('rolls back strictUtf8Text when growth exceeds the byte budget', async () => {
    const session = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 96 });
    const payload = 'b'.repeat(64);
    const reads = new Map<string, Uint8Array>([['b.ts', Buffer.from(payload)]]);
    const request = collectionRequest(session, reads);
    const file = input('b.ts', 'b'.repeat(64));
    const text = await session.readStrictUtf8Text(request, file, { maxBytes: 64 });
    expect(text).toBe(payload);
    expect(session.statsSnapshot().retainedBytes).toBe(64);
    expect(session.statsSnapshot().retainedBytes).toBeLessThanOrEqual(96);
  });

  it('accounts moduleSpecifiers in the byte budget and drops them on eviction', async () => {
    const session = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 96 });
    const reads = new Map<string, Uint8Array>();
    const request = collectionRequest(session, reads);
    const file = input('a.ts', 'a'.repeat(64));
    await session.readMatrixDecoded(request, file, { maxBytes: 32 });
    const huge = 'x'.repeat(1000);
    session.rememberModuleSpecifiers(file, [huge], true);
    // 1000-byte specifier cannot fit in a 96-byte budget alongside the raw slot.
    expect(session.ecmascriptModuleSpecifiers(file)).toBeUndefined();
    expect(session.ecmascriptComputedModuleCall(file)).toBeUndefined();
    const stats = session.statsSnapshot();
    expect(stats.retainedBytes).toBeLessThanOrEqual(96);
    expect(stats.moduleSpecifierPublishCount).toBe(0);

    // Small list fits and is accounted.
    const smallSession = new SharedMatrixSourceAnalysisSession({ maxRetainedBytes: 256 });
    const smallRequest = collectionRequest(smallSession, reads);
    const small = input('b.ts', 'b'.repeat(64));
    await smallSession.readMatrixDecoded(smallRequest, small, { maxBytes: 32 });
    smallSession.rememberModuleSpecifiers(small, ['./ok'], false);
    expect(smallSession.ecmascriptComputedModuleCall(small)).toBe(false);
    expect(smallSession.ecmascriptModuleSpecifiers(small)).toEqual(['./ok']);
    expect(smallSession.statsSnapshot().retainedBytes).toBeGreaterThan(0);
    expect(smallSession.statsSnapshot().retainedBytes).toBeLessThanOrEqual(256);
    expect(smallSession.statsSnapshot().moduleSpecifierPublishCount).toBe(1);

    // Force eviction via a second entry + growth.
    await smallSession.readMatrixDecoded(smallRequest, input('c.ts', 'c'.repeat(64)), {
      maxBytes: 200,
    });
    const after = smallSession.statsSnapshot();
    expect(after.retainedBytes).toBeLessThanOrEqual(256);
  });
});
