import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { createRepositorySurfacesProvider } from '../../src/providers/repository-surfaces.js';
import { createRepositorySurfacesOracleProvider } from '../support/repository-surfaces-oracle.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
function request(): GraphProviderCollectionRequest {
  const names = [
    'tests/contracts/test_api.proto',
    'test/Dockerfile',
    'src/index.ts',
    'src/a.MEXW64',
    'a.mexΩ',
    'openapi/a.yaml',
    'api/openapi.v2.json',
    'docs/contracts/x.gql',
    'a.graphql',
    'ſwagger.yaml',
    'Jenkinſfile',
    '.github/workflows/ci.yml',
    '.circleci/main.yaml',
    '.buildkite/steps.yml',
    '.tekton/build.yml',
    'prow/test_ci.py',
    'Jenkinsfile',
    '.drone.yml',
    'Dockerfile.',
    'deploy/docker-compose.dev.yaml',
    'deploy/chart.yaml',
    '.devcontainer/Chart.yaml',
    'k8s/a.yml',
    'kubernetes/a.yaml',
    'x.tf',
    'tests/a.mat',
    'TESTS/.env',
    'foo.test.ts',
    'test_foo.py',
    'foo_test.go',
    'foo.spec.ts',
    'a/openapi.json\n',
    'a/openapi.json\n\n',
    'tests/é.proto',
    'contracts/e\u0301.proto',
    'a.mlx',
    'a.mlappinstall',
    'a.mlpkginstall',
    'docs/readme.md',
  ];
  return {
    scope: { kind: 'workspace', workspaceId: 'workspace:surfaces' },
    observedAt: '2026-10-18T00:00:00Z',
    inputs: names.map((locator) => ({
      locator,
      mediaType: 'application/octet-stream',
      byteLength: 1,
      digest: { algorithm: 'sha256', value: sha(locator) },
    })),
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (b) => sha(b),
    }),
    readInput: async () => {
      throw new Error('inventory must not read');
    },
  };
}
it('matches the independent oracle including overlapping surfaces without TS identity work', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('native unavailable');
  const req = request(),
    oracle = (await createRepositorySurfacesOracleProvider().collect(req)) as GraphFactBatch;
  const resolve = vi.fn(() => {
    throw new Error('TS identity rerun');
  });
  const provider = createRepositorySurfacesProvider({ loadNative: async () => native });
  expect(await provider.collect({ ...req, resolveIdentity: resolve })).toEqual(oracle);
  expect(resolve).not.toHaveBeenCalled();
  expect(Object.isFrozen(req.scope)).toBe(false);
  const batches: GraphFactBatch[] = [];
  for await (const b of provider.partitionStream!({
    ...req,
    resolveIdentity: resolve,
    consumeObservedEdgeNativeCompact: true,
  }))
    batches.push(b);
  expect(batches[0]!.coverage).toEqual(oracle.coverage);
  expect(batches[0]!.nativeCompactBatch).toBeUndefined();
  const actual = batches.slice(1).flatMap((b) => {
    expect(b.facts).toHaveLength(0);
    const c = native.canonicalizeFactBatch!(b.nativeCompactBatch!.bytes);
    if (c.status !== 'complete') throw new Error('decode');
    return c.canonical;
  });
  const expected = native.canonicalizeFactBatch!(encodeCompactFactBatch(oracle.facts)!.bytes);
  expect(expected.status).toBe('complete');
  expect(actual.sort()).toEqual(expected.canonical!.slice().sort());
  expect(batches.some((b) => (b.nativeCompactBatch?.factCount ?? 0) > 1)).toBe(true);
});
it('fails closed without native support and obeys cancellation before projection', async () => {
  await expect(
    createRepositorySurfacesProvider({ loadNative: async () => undefined }).collect(request())
  ).rejects.toThrow('repository-surfaces-native-unavailable');
  const controller = new AbortController();
  controller.abort();
  await expect(
    createRepositorySurfacesProvider().collect({ ...request(), signal: controller.signal })
  ).rejects.toThrow('cancelled');
});
