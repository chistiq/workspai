import { createHash } from 'node:crypto';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { packImportCommand } from '../../src/providers/ecmascript-imports-compact-native.js';
import { parsePackageManifestNative } from '../../src/providers/package-manifest-native.js';
import { createPackageJsonProvider } from '../../src/providers/package-json.js';
import type { GraphNativePort } from '../../src/ports/index.js';
import { expect, it, vi } from 'vitest';

it('extracts package declarations through the bundled Rust SP2 operation', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.sourcePipelineCommand) throw new Error('missing bundled SP2 port');
  const result = parsePackageManifestNative(
    native,
    Buffer.from(
      JSON.stringify({
        name: 'demo',
        dependencies: { zeta: '^1', alpha: '^2' },
        devDependencies: { alpha: '^3', beta: '^4' },
        peerDependencies: ['ignored'],
        optionalDependencies: { gamma: '^5' },
        scripts: { test: 'vitest', build: 'tsc' },
      })
    )
  );
  expect(result).toMatchObject({
    declaredName: 'demo',
    dependencies: ['alpha', 'beta', 'gamma', 'zeta'],
    scripts: ['build', 'test'],
  });
});

it('fails closed for malformed JSON, invalid UTF-8, and non-object roots', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.sourcePipelineCommand) throw new Error('missing bundled SP2 port');
  for (const source of [Buffer.from('{'), new Uint8Array([0xff]), Buffer.from('[]')]) {
    expect(() => parsePackageManifestNative(native, source)).toThrow();
  }
});

it('projects package identities and WGF facts in Rust without TS identity callbacks', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled native port');
  const source = Buffer.from(
    JSON.stringify({
      name: 'demo',
      dependencies: { zeta: '^1', alpha: '^2' },
      devDependencies: { alpha: '^3' },
      scripts: { test: 'vitest', build: 'tsc' },
    })
  );
  const digest = createHash('sha256').update(source).digest('hex');
  const resolveIdentity = vi.fn(async () => {
    throw new Error('package manifest repeated identity in TypeScript');
  });
  const request: GraphProviderCollectionRequest = {
    scope: { kind: 'project', projectIds: ['demo'] },
    observedAt: '2026-10-18T00:00:00.000Z',
    inputs: [
      {
        locator: 'package.json',
        mediaType: 'application/json',
        byteLength: source.length,
        digest: { algorithm: 'sha256', value: digest },
      },
    ],
    readInput: async () => source,
    resolveIdentity,
  };
  const batch = (await createPackageJsonProvider({ native }).collect(request)) as GraphFactBatch;
  expect(resolveIdentity).not.toHaveBeenCalled();
  expect(batch.status).toBe('complete');
  expect(batch.facts.map((fact) => fact.factType)).toEqual([
    'manifest.package',
    'manifest.dependency',
    'manifest.dependency',
    'manifest.script',
    'manifest.script',
  ]);
  expect(batch.facts[0]).toMatchObject({
    factId: `fact:package-json:contains:00000000:${digest}`,
    extensions: { packageName: 'demo' },
    predicate: 'contains',
    truthLifecycle: { invalidatedBy: ['input-change', 'deletion'] },
  });
  expect(batch.facts[1]?.object).toMatchObject({
    id: expect.stringContaining('npm-package:package:sha256:'),
  });
  expect(batch.facts[3]?.object).toMatchObject({
    id: expect.stringContaining('npm-script:command:sha256:'),
  });
});

it('preserves the package fact unknown-zone annotation when the manifest has no name', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing bundled native port');
  const source = Buffer.from('{"dependencies":{"left-pad":"1"}}');
  const digest = createHash('sha256').update(source).digest('hex');
  const request: GraphProviderCollectionRequest = {
    scope: { kind: 'project', projectIds: ['demo'] },
    observedAt: '2026-10-18T00:00:00.000Z',
    inputs: [
      {
        locator: 'package.json',
        mediaType: 'application/json',
        byteLength: source.length,
        digest: { algorithm: 'sha256', value: digest },
      },
    ],
    readInput: async () => source,
    resolveIdentity: async () => {
      throw new Error('package manifest identity must stay native');
    },
  };
  const batch = (await createPackageJsonProvider({ native }).collect(request)) as GraphFactBatch;
  expect(batch.status).toBe('complete');
  expect(batch.facts[0]?.unknownZones).toEqual([
    {
      code: 'graph.package-name-undeclared',
      scope: 'package.json',
      reason: 'The package manifest does not declare a package name.',
    },
  ]);
  expect(batch.unknownZones).toContainEqual(
    expect.objectContaining({ code: 'graph.package-name-undeclared' })
  );
});

it('rejects malformed PMD1 response framing', () => {
  const fake = {
    sourcePipelineCommand: () => ({ status: 'complete' as const, bytes: Buffer.from('PMD1') }),
  } as unknown as GraphNativePort;
  expect(() => parsePackageManifestNative(fake, Buffer.from('{}'))).toThrow(
    'package-manifest-wire'
  );
  expect(packImportCommand(0, 22, ['{}'])).toHaveLength(22);
  expect(packImportCommand(0, 23, ['{}'])).toHaveLength(22);
});
