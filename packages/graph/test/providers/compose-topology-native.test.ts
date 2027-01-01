import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { resolveGraphEntityIdentity } from '../../src/conformance/identity.js';
import { createComposeTopologyProvider } from '../../src/providers/compose-topology.js';
import { createComposeTopologyOracle } from '../support/compose-topology-oracle.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';

const digestPort = {
  algorithm: 'sha256' as const,
  digest: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
};
function request(documents: Record<string, string>): GraphProviderCollectionRequest {
  const scope = { kind: 'project' as const, projectIds: ['compose-test'] as [string] };
  return {
    scope,
    observedAt: '2026-10-18T00:00:00.000Z',
    inputs: Object.entries(documents).map(([locator, source]) => ({
      locator,
      byteLength: Buffer.byteLength(source),
      mediaType: 'application/yaml',
      digest: {
        algorithm: 'sha256' as const,
        value: createHash('sha256').update(source).digest('hex'),
      },
    })),
    readInput: async (input) => new TextEncoder().encode(documents[input.locator]!),
    resolveIdentity: (identity) => resolveGraphEntityIdentity(identity, digestPort),
  };
}
describe('Rust-owned Compose topology', () => {
  it('matches the independent fact and quality oracle across documents and Unicode ordering', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust engine required');
    const provider = createComposeTopologyProvider({ native });
    const oracle = createComposeTopologyOracle();
    const fail = vi.fn(() => {
      throw new Error('TS semantic identity must not run');
    });
    const cases: Record<string, string>[] = [
      {
        'compose.yaml':
          'services:\n  api:\n    image: nginx:latest\n    depends_on: [db, absent]\n',
        'infra/docker-compose.yml': 'services:\n  db: {}\n',
      },
      {
        'compose.yaml':
          'services:\n  Z: {}\n  a: {}\n  é: {}\n  é: {}\n  api:\n    depends_on: [é, Z, a, é]\n',
      },
      {
        'compose.yaml': 'services:\n  invalid: []\n  api: {}\n',
        'docker-compose.yml': 'services: []\n',
      },
      { 'compose.yaml': 'services: {}\n---\nnull\n' },
      {
        'compose.yaml':
          '\ufeffservices:\n  api:\n    depends_on:\n      db: {condition: service_healthy}\n    image: " ${IMAGE} "\n  db: {}\n',
      },
      { 'compose.yaml': 'name: empty\n' },
      { 'compose.yaml': 'x-default: &defaults\n  image: redis\nservices:\n  cache: *defaults\n' },
    ];
    for (const documents of cases) {
      const req = request(documents);
      const expected = await oracle.collect!(req);
      const actual = await provider.collect!({ ...req, resolveIdentity: fail });
      expect(actual).toEqual(expected);
    }
    expect(fail).not.toHaveBeenCalled();
  });
  it('keeps compact streaming exclusive and emits Rust-decoded facts equivalent to collect', async () => {
    const base = await loadNodeBundledGraphNativePort();
    if (!base?.canonicalizeFactBatch) throw new Error('bundled Rust engine required');
    const materialize = base.canonicalizeFactBatch;
    const decode = vi.fn(() => {
      throw new Error('compact stream must not materialize');
    });
    const provider = createComposeTopologyProvider({
      native: { ...base, canonicalizeFactBatch: decode },
    });
    const req = request({
      'compose.yaml': 'services:\n  api:\n    image: nginx\n    depends_on: [db]\n  db: {}\n',
    });
    const batches: GraphFactBatch[] = [];
    for await (const batch of provider.partitionStream!({
      ...req,
      consumeObservedEdgeNativeCompact: true,
    }))
      batches.push(batch);
    expect(batches.every((batch) => batch.facts.length === 0)).toBe(true);
    const compact = batches.flatMap((batch) =>
      batch.nativeCompactBatch ? [batch.nativeCompactBatch] : []
    );
    expect(compact.reduce((n, item) => n + item.factCount, 0)).toBe(8);
    expect(decode).not.toHaveBeenCalled();
    const facts = (
      (await createComposeTopologyProvider({ native: base }).collect!(req)) as GraphFactBatch
    ).facts;
    const canonical = compact.flatMap((item) => {
      const value = materialize(item.bytes);
      if (value.status !== 'complete') throw new Error('compact decode failed');
      return value.canonical;
    });
    expect(canonical.map((text) => JSON.parse(text).factId)).toEqual(
      facts.map((fact) => fact.factId)
    );
  });
  it('preserves healthy input results when another read fails', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust engine required');
    const req = request({ 'compose.yaml': 'services:\n  api: {}\n', 'docker-compose.yml': '' });
    const read = req.readInput;
    const current = {
      ...req,
      readInput: ((input, options) => {
        if (input.locator === 'docker-compose.yml') throw new Error('unreadable-fixture');
        return read(input, options);
      }) as typeof read,
    };
    const actual = await createComposeTopologyProvider({ native }).collect!(current);
    const expected = await createComposeTopologyOracle().collect!(current);
    expect(actual).toEqual(expected);
  });
  it('chunks projection beyond the compact decoder fact cap without losing ordinals', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust engine required');
    const source =
      'services:\n' +
      Array.from({ length: 2800 }, (_, i) => `  service${String(i).padStart(4, '0')}: {}\n`).join(
        ''
      );
    const req = request({ 'compose.yaml': source });
    const batches: GraphFactBatch[] = [];
    const provider = createComposeTopologyProvider({ native });
    for await (const batch of provider.partitionStream!({
      ...req,
      consumeObservedEdgeNativeCompact: true,
    }))
      batches.push(batch);
    const compacts = batches.flatMap((batch) =>
      batch.nativeCompactBatch ? [batch.nativeCompactBatch] : []
    );
    expect(compacts.length).toBe(17);
    expect(compacts.every((compact) => compact.factCount <= 512)).toBe(true);
    expect(compacts.reduce((n, compact) => n + compact.factCount, 0)).toBe(8400);
    const ids = compacts.flatMap((compact) => compact.factIds);
    const expected = (await createComposeTopologyOracle().collect!(req)) as GraphFactBatch;
    expect(ids).toEqual(expected.facts.map((fact) => fact.factId));
    expect(batches.flatMap((batch) => batch.coverage).reduce((n, row) => n + row.observed, 0)).toBe(
      1
    );
  });
});
