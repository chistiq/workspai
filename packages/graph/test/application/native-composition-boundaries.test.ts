import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { requestForFacts } from './fixtures/replay-stream-fixture.js';
import {
  encodeBuildMembershipTableForTest as encodeTable,
  decodeBuildMembershipTableForTest as decodeTable,
  composeThroughResidentSession,
} from '../../src/application/native-partition-session.js';
import {
  composeOwnedGraph,
  composeBinaryFileName,
  semanticDigests,
  requireVerifiedComposeBinary,
  ownedFallbackCode,
  ownedProviderAdmissionFallback,
  parseQuality,
  snapshotPackaging,
  headerPayload,
} from '../../src/application/owned-composition.js';
import { GRAPH_STANDARD_REPO_BUILD_POLICY } from '../../src/application/index.js';
import { reusedProviderSourcesSatisfyCurrentBoundary as reuse } from '../../src/application/extraction-environment.js';
import { createPackageJsonProvider } from '../../src/providers/index.js';

const request = requestForFacts(2);
const source = request.sources[0]!;
const { manifest, batch } = source;
const root = batch.facts[0]!.subject;
const current = { ...createPackageJsonProvider(), manifest };
const inputs = batch.inputs.map((i) => ({ ...i, byteLength: 10, mediaType: 'text/plain' }));
const policy = { ...GRAPH_STANDARD_REPO_BUILD_POLICY, redactionProfile: batch.redaction.policy };
const build = { scope: batch.scope, providers: [current], policy };
const fixtures = { request: build, inputs, sources: [source] };
const denied = { ...manifest, permissions: { ...manifest.permissions, process: 'allow' as const } };
const corrupt = { ...manifest, limits: { ...manifest.limits, maxFacts: -1 } };
const cases: [string, unknown][] = [
  ['EMPTY', { sources: [] }],
  ['NONDETERMINISTIC', { request: { ...build, providers: [{}] } }],
  [
    'NONDETERMINISTIC',
    { sources: [{ ...source, manifest: { ...manifest, determinism: 'variable' } }] },
  ],
  [
    'MANIFEST_NOT_SNAPSHOTTABLE',
    { sources: [{ ...source, manifest: { ...manifest, fn: () => 1 } }] },
  ],
  ['MANIFEST_INVALID', { sources: [{ ...source, manifest: corrupt }] }],
  ['PERMISSION_DENIED', { sources: [{ ...source, manifest: denied }] }],
  ['IDENTITY_MISSING', { request: { ...build, providers: [] } }],
  ['CURRENT_MANIFEST_INVALID', { request: { ...build, providers: [{ manifest: corrupt }] } }],
  [
    'CURRENT_MANIFEST_INVALID',
    { request: { ...build, providers: [{ manifest: { ...manifest, fn: () => 1 } }] } },
  ],
  ['PERMISSION_DENIED', { request: { ...build, providers: [{ manifest: denied }] } }],
  [
    'REDACTION_MISMATCH',
    { request: { ...build, policy: { ...policy, redactionProfile: 'different' } } },
  ],
  ['SCOPE_MISMATCH', { request: { ...build, scope: { kind: 'workspace', workspaceId: 'other' } } }],
  [
    'FACT_LIMIT',
    {
      request: {
        ...build,
        providers: [{ manifest: { ...manifest, limits: { ...manifest.limits, maxFacts: 1 } } }],
      },
    },
  ],
  ['INPUT_DRIFT', { inputs: [] }],
  [
    'INPUT_DRIFT',
    { inputs: inputs.map((i) => ({ ...i, digest: { ...i.digest, value: 'ff'.repeat(32) } })) },
  ],
  [
    'INPUT_BYTE_LIMIT',
    {
      request: {
        ...build,
        providers: [
          { manifest: { ...manifest, limits: { ...manifest.limits, maxInputBytes: 19 } } },
        ],
      },
    },
  ],
  [
    'INPUT_BYTE_LIMIT',
    {
      request: {
        ...build,
        policy: { ...policy, limits: { ...policy.limits, maxProviderReadBytes: 19 } },
      },
    },
  ],
  ['FACT_NOT_ADMITTED', {}],
];
it.each(cases)('revalidates the cached provider boundary for %s', (reason, overrides) => {
  expect(reuse({ ...fixtures, ...(overrides as Partial<typeof fixtures>) })).toEqual({
    ok: false,
    reason: 'GRAPH_PROVIDER_REUSE_' + reason,
  });
});

function word(n: number) {
  const w = Buffer.alloc(4);
  w.writeUInt32LE(n);
  return w;
}
function text(s: string) {
  return Buffer.concat([word(Buffer.byteLength(s)), Buffer.from(s)]);
}
function quality(reasons: string[]) {
  const record = Buffer.concat([
    text(root.id),
    text(root.kind),
    text(JSON.stringify(root.identityScheme)),
    text(JSON.stringify(root.scope)),
    word(reasons.length),
    ...reasons.flatMap((r) => [text('old:' + r), text(r)]),
  ]);
  const header = Buffer.alloc(124);
  header.write('WQRY');
  header.writeUInt32LE(1, 44);
  header.write('a'.repeat(64), 52);
  header.writeUInt32LE(record.length, 120);
  return Buffer.concat([header, record]);
}
describe('composition transport', () => {
  it('round-trips every alias reason and rejects ambiguous or truncated orphan data', () => {
    const reasons = ['move', 'rename', 'canonicalization', 'provider-alias'];
    const frame = quality(reasons);
    expect(parseQuality(frame).orphans[0]!.aliases?.map((a) => a.reason)).toEqual(reasons);
    expect(parseQuality(quality([])).orphans[0]).toEqual(root);
    expect(() => parseQuality(quality(['invalid']))).toThrow('packed-alias-reason');
    for (const i of [0, 44, 52, 116, 120]) {
      const copy = Buffer.from(frame);
      copy[i] = 0;
      if (i === 116) copy[i] = 1;
      expect(() => parseQuality(copy)).toThrow();
    }
    for (let i = 0; i < frame.length; i++)
      expect(() => parseQuality(frame.subarray(0, i))).toThrow();
  });
  it('checks every membership table boundary and rejects trailing data', () => {
    const scopes = [
      {
        generationId: 'g',
        scopeKey: 'scope',
        providerId: 'p',
        previousDigest: 'prior',
        members: [
          { partitionId: 'b', digest: 'bb'.repeat(32) },
          { partitionId: 'a', digest: 'aa'.repeat(32) },
        ],
      },
    ];
    const frame = encodeTable(scopes);
    expect(decodeTable(frame)[0]!.members).toEqual([...scopes[0]!.members].reverse());
    for (let i = 0; i < frame.length; i++)
      expect(() => decodeTable(frame.subarray(0, i))).toThrow('journal-corrupt');
    expect(() => decodeTable(Buffer.concat([frame, word(0)]))).toThrow('journal-corrupt');
  });
  it('rejects noncanonical digest inputs and encodes strict policy flags', () => {
    expect(() =>
      semanticDigests({ ...request, policy: { ...request.policy, minimumConfidence: NaN } })
    ).toThrow();
    expect(() =>
      semanticDigests({
        ...request,
        sources: [
          {
            ...source,
            manifest: corrupt,
            batch: {
              ...batch,
              inputs: [
                {
                  ...batch.inputs[0]!,
                  digest: { ...batch.inputs[0]!.digest, value: NaN as unknown as string },
                },
              ],
            },
          },
        ],
      })
    ).toThrow();
    const strict = {
      ...request,
      policy: {
        ...request.policy,
        inferredClaims: 'reject' as const,
        unknownFreshness: 'reject' as const,
      },
    };
    expect([
      ...headerPayload(strict, semanticDigests(strict), 'now', 'file', 'packed').subarray(28, 30),
    ]).toEqual([1, 1]);
  });
  it('maps provider admission issues and rejects unavailable architectures', () => {
    expect(ownedFallbackCode(ownedProviderAdmissionFallback([], 0, 0, 0))).toBe(
      'GRAPH_FACT_BATCH_INVALID'
    );
    expect(
      ownedFallbackCode(
        ownedProviderAdmissionFallback([{ code: 'invalid', path: '$', message: 'bad' }], 0, 0, 0)
      )
    ).toBe('invalid');
    expect(composeBinaryFileName('linux', 'unsupported')).toBeUndefined();
    for (const name of ['packaged', 'override', 'development'])
      expect(snapshotPackaging(name)).toBe(name);
  });
  afterEach(() => vi.unstubAllEnvs());
  it('fails closed on missing and mismatched explicit binary selections', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graph-binary-boundary-'));
    const path = join(dir, 'absent');
    vi.stubEnv('WORKSPAI_GRAPH_COMPOSE_BIN', path);
    const cancellation = { aborted: false, throwIfAborted() {} };
    try {
      for (const code of ['binary-missing', 'binary-digest']) {
        if (code === 'binary-digest') {
          writeFileSync(path, 'placeholder', { mode: 0o700 });
          writeFileSync(path + '.sha256', 'invalid');
        }
        expect(() => requireVerifiedComposeBinary()).toThrow(code);
        for (const compose of [composeOwnedGraph, composeThroughResidentSession]) {
          const outcome = await compose(request, () => '', '2026-12-01T00:00:00Z', cancellation);
          expect(outcome).toMatchObject({ status: 'fallback', code });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
