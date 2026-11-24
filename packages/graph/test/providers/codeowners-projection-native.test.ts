import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { resolveGraphEntityIdentitySync } from '../../src/conformance/identity.js';
import type {
  GraphEntityIdentityInput,
  GraphFactBatch,
  GraphWorkspaceFact,
} from '../../src/contracts/index.js';
import {
  createCodeownersProvider,
  CODEOWNERS_PROVIDER_ID,
} from '../../src/providers/codeowners.js';
import {
  decodeCodeownersProjection,
  projectCodeownersNative,
} from '../../src/providers/codeowners-native.js';
import { createCodeownersOracleProvider } from '../support/codeowners-oracle.js';
import {
  nativeSourceEdgeTelemetry,
  runWithNativeSourceEdgeTelemetry,
} from '../../src/application/native-source-edge-telemetry.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const observedAt = '2026-10-18T00:00:00.000Z';
const digestPort = {
  algorithm: 'sha256' as const,
  digest: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
  digestSync: (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
};
const scope = () => ({
  kind: 'project' as const,
  projectIds: ['codeowners-fixture'] as [string, ...string[]],
});
function input(locator: string, byteLength = 1) {
  return { locator, digest, byteLength, mediaType: 'text/plain' };
}
function reference(
  namespace: string,
  kind: string,
  locator: string,
  currentScope: GraphEntityIdentityInput['scope'],
  insensitive = false
) {
  const result = resolveGraphEntityIdentitySync(
    {
      namespace,
      kind,
      relativeLocator: locator,
      caseSensitivity: insensitive ? 'insensitive' : 'sensitive',
      scope: currentScope,
    },
    digestPort
  );
  if (!result.accepted) throw new Error('independent oracle identity rejected');
  return result.value.reference;
}
async function nativePort() {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('bundled Rust graph engine is required');
  return native;
}
function request(source: string, files: readonly string[]) {
  const bytes = new TextEncoder().encode(source);
  const currentScope = scope();
  const resolveIdentity = vi.fn(() => {
    throw new Error('TypeScript CODEOWNERS identity must not rerun');
  });
  return {
    scope: currentScope,
    observedAt,
    inputs: [input('CODEOWNERS', bytes.byteLength), ...files.map((locator) => input(locator))],
    readInput: async () => bytes,
    resolveIdentity,
    signal: undefined,
  };
}

describe('Rust-owned CODEOWNERS identity and WGF projection', () => {
  it('rejects injected non-JSON typed extensions at the native decode boundary', async () => {
    const native = await nativePort();
    const result = projectCodeownersNative(
      native,
      new TextEncoder().encode('\n'.repeat(122) + '* @owner\n'),
      ['src/a.ts'],
      {
        locator: 'CODEOWNERS',
        scope: scope(),
        providerId: CODEOWNERS_PROVIDER_ID,
        providerVersion: '0.1.0-candidate',
        digest,
        inputIndex: 0,
        remaining: 100,
      }
    );
    const bytes = result.chunks[0]!.bytes.slice();
    const decode = native.canonicalizeFactBatch!;
    const valid = decode(bytes);
    expect(valid.status).toBe('complete');
    if (valid.status !== 'complete') throw new Error('canonical decode failed');
    expect(JSON.parse(valid.canonical[0]!).extensions['workspai.graph.codeowners.line']).toBe(123);
    let at = 8;
    const uint = () => {
      let n = 0,
        shift = 0,
        byte: number;
      do {
        byte = bytes[at++]!;
        n += (byte & 127) * 2 ** shift;
        shift += 7;
      } while (byte >= 128);
      return n;
    };
    uint();
    const count = uint();
    let replaced = false;
    for (let i = 0; i < count; i++) {
      const length = uint();
      if (new TextDecoder().decode(bytes.subarray(at, at + length)) === '123') {
        bytes.set(new TextEncoder().encode('NaN'), at);
        replaced = true;
      }
      at += length;
    }
    expect(replaced).toBe(true);
    expect(decode(bytes).status).not.toBe('complete');
  });
  it('preserves ICU owner order and numeric extensions for non-ASCII emails', async () => {
    const native = await nativePort();
    const current = request(
      '* é@example.com Z@example.com a@example.com é@example.com @team/core\n',
      ['src/a.ts']
    );
    const product = await createCodeownersProvider({ native }).collect!(current as never);
    const expected = await createCodeownersOracleProvider().collect!({
      ...current,
      resolveIdentity: (input: GraphEntityIdentityInput) =>
        Promise.resolve(resolveGraphEntityIdentitySync(input, digestPort)),
    } as never);
    expect(product).toEqual(expected);
    expect(current.resolveIdentity).not.toHaveBeenCalled();
  });
  it('matches an independent legacy fact oracle and preserves caller ownership', async () => {
    const native = await nativePort();
    const source =
      '* @Zed @alice @team/core owner@example.com\n/src/private/ @security\ninvalid-rule\n';
    const current = request(source, ['src/private/key.ts', 'src/a.ts', 'README.md']);
    const provider = createCodeownersProvider({ native });
    const collected = (await provider.collect!(current as never)) as GraphFactBatch;
    const expected: GraphWorkspaceFact[] = [];
    const selected = [
      {
        file: 'README.md',
        line: 1,
        pattern: '*',
        owners: ['@Zed', '@alice', '@team/core', 'owner@example.com'],
      },
      {
        file: 'src/a.ts',
        line: 1,
        pattern: '*',
        owners: ['@Zed', '@alice', '@team/core', 'owner@example.com'],
      },
      { file: 'src/private/key.ts', line: 2, pattern: '/src/private/', owners: ['@security'] },
    ];
    for (const { file, line, pattern, owners } of selected) {
      for (const owner of [...owners].sort((a, b) => a.localeCompare(b))) {
        const kind = owner.startsWith('@') && owner.includes('/') ? 'team' : 'owner';
        expected.push({
          factId: `fact:codeowners:00000000:${String(expected.length).padStart(8, '0')}:${digest.value}`,
          factType: 'ownership.codeowners',
          subject: reference('workspai', 'file', file, current.scope),
          predicate: 'owned-by',
          object: reference(
            'codeowners',
            kind,
            `${kind}s/${encodeURIComponent(owner)}`,
            current.scope,
            true
          ),
          scope: current.scope,
          evidence: [
            {
              id: `evidence:codeowners:00000000:line:${line}`,
              sourceKind: 'ownership-declaration',
              relativeLocator: 'CODEOWNERS',
              digest,
            },
          ],
          provenance: { id: CODEOWNERS_PROVIDER_ID, version: '0.1.0-candidate' },
          derivation: 'extracted',
          authority: 'declared',
          confidence: 1,
          freshness: { status: 'current' },
          truthLifecycle: { invalidatedBy: ['input-change', 'deletion', 'provider-change'] },
          observedAt,
          partitionOwner: { locator: 'CODEOWNERS', observationOrigin: 'build-clock' },
          inputDigest: digest,
          unknownZones: [],
          extensions: {
            'workspai.graph.codeowners.rule': pattern,
            'workspai.graph.codeowners.line': line,
          },
        });
      }
    }
    expect(collected.facts).toEqual(expected);
    expect(collected.status).toBe('partial');
    expect(collected.unknownZones).toEqual([
      {
        code: 'graph.codeowners-rule-invalid',
        scope: 'CODEOWNERS#L3',
        reason: 'The CODEOWNERS rule could not be represented by the portable matcher.',
      },
    ]);
    expect(current.resolveIdentity).not.toHaveBeenCalled();
    expect(Object.isFrozen(current.scope)).toBe(false);
    current.scope.projectIds.push('caller-mutation');
    expect(collected.facts[0]!.scope).toEqual({
      kind: 'project',
      projectIds: ['codeowners-fixture'],
    });
    expect(Object.isFrozen(collected.facts[0])).toBe(true);
  });

  it('streams bounded WGF chunks without materializing facts or rerunning the TS resolver', async () => {
    const native = await nativePort();
    const decode = vi.fn(() => {
      throw new Error('native compact stream must not materialize');
    });
    const port = { ...native, canonicalizeFactBatch: decode };
    const provider = createCodeownersProvider({ native: port });
    const current = {
      ...request(
        '* @team/core\n',
        Array.from({ length: 513 }, (_, n) => `src/${String(n).padStart(4, '0')}.ts`)
      ),
      consumeObservedEdgeNativeCompact: true,
    };
    await runWithNativeSourceEdgeTelemetry(async () => {
      const batches: GraphFactBatch[] = [];
      for await (const batch of provider.partitionStream!(current as never)) batches.push(batch);
      expect(batches.map((batch) => batch.nativeCompactBatch?.factCount ?? 0)).toEqual([0, 512, 1]);
      expect(batches.every((batch) => batch.facts.length === 0)).toBe(true);
      expect(nativeSourceEdgeTelemetry()).toEqual([
        {
          providerId: CODEOWNERS_PROVIDER_ID,
          projected: 513,
          sent: 0,
          acked: 0,
          committed: 0,
          typescript: 0,
        },
      ]);
      const first = batches[1]!.nativeCompactBatch!;
      expect(first.factIds[0]).toContain(':00000000:00000000:');
      expect(batches[2]!.nativeCompactBatch!.factIds[0]).toContain(':00000000:00000512:');
    });
    expect(current.resolveIdentity).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it('materializes collect even when the compact consumer flag is supplied', async () => {
    const provider = createCodeownersProvider({ native: await nativePort() });
    const current = {
      ...request('* @owner\n', ['src/a.ts']),
      consumeObservedEdgeNativeCompact: true,
    };
    const result = (await provider.collect!(current as never)) as GraphFactBatch;
    expect(result.facts).toHaveLength(1);
    expect(result.nativeCompactBatch).toBeUndefined();
    expect(current.resolveIdentity).not.toHaveBeenCalled();
  });

  it('rejects wire inconsistencies and fails closed on exhausted fact budgets', async () => {
    const native = await nativePort();
    const context = { inputIndex: 0, digest, remaining: 250_000 };
    const invalid = new Uint8Array(16);
    invalid.set(new TextEncoder().encode('CWP1'));
    new DataView(invalid.buffer).setUint32(12, 1, true);
    expect(() => decodeCodeownersProjection(invalid, context)).toThrow(
      'codeowners-projection-count'
    );
    expect(() => decodeCodeownersProjection(new Uint8Array([...invalid, 0]), context)).toThrow();
    expect(() =>
      projectCodeownersNative(native, new TextEncoder().encode('* @owner\n'), ['src/a.ts'], {
        ...context,
        locator: 'CODEOWNERS',
        scope: scope(),
        providerId: CODEOWNERS_PROVIDER_ID,
        providerVersion: '0.1.0-candidate',
        remaining: 0,
      })
    ).toThrow();
    expect(() =>
      projectCodeownersNative(native, new Uint8Array(2 * 1024 * 1024 + 1), [], {
        ...context,
        locator: 'CODEOWNERS',
        scope: scope(),
        providerId: CODEOWNERS_PROVIDER_ID,
        providerVersion: '0.1.0-candidate',
      })
    ).toThrow('codeowners-input-limit');
  });
});
