import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import type { GraphFactBatch, GraphProviderInput } from '../../src/contracts/index.js';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createEcosystemManifestsProvider } from '../../src/providers/ecosystem-manifests.js';

const scope = { kind: 'project' as const, projectIds: ['demo'] as [string] };

function inputOf(locator: string, content: string): GraphProviderInput {
  const bytes = new TextEncoder().encode(content);
  return {
    locator,
    mediaType: 'text/plain',
    byteLength: bytes.byteLength,
    digest: {
      algorithm: 'sha256',
      value: createHash('sha256').update(bytes).digest('hex'),
    },
  };
}

describe('Rust-owned ecosystem manifest provider', () => {
  it('accepts opaque binary plans containing dependency counts beyond the UTF-8 ASCII range', async () => {
    const source = Array.from({ length: 140 }, (_, i) => `package${i}==1.0`).join('\n');
    const input = inputOf('requirements.txt', source);
    const provider = createEcosystemManifestsProvider();
    const batch = (await provider.collect({
      scope,
      inputs: [input],
      observedAt: '2026-10-18T00:00:00.000Z',
      resolveIdentity: async () => {
        throw new Error('no TS identity');
      },
      readInput: async () => new TextEncoder().encode(source),
    })) as GraphFactBatch;
    expect(batch.status).toBe('complete');
    expect(batch.facts).toHaveLength(141);
    expect(batch.unknownZones).toEqual([]);
  });
  it('parses and projects declared dependencies without running TS identity resolution', async () => {
    const cargo = '[package]\nname = "shipping"\n[dependencies]\nactix-web = "4"\n';
    const go =
      'module github.com/example/checkout\nrequire (\n github.com/example/shared v1.2.3\n)\n';
    const inputs = [inputOf('src/shipping/Cargo.toml', cargo), inputOf('src/api/go.mod', go)];
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.sourcePipelineCommand).toBeDefined();
    expect(native?.canonicalizeFactBatch).toBeDefined();
    const resolveIdentity = vi.fn(async () => {
      throw new Error('identity-resolution-must-be-native');
    });
    const provider = createEcosystemManifestsProvider({ native });
    const batch = (await provider.collect({
      scope,
      inputs,
      observedAt: '2026-10-18T12:00:00.000Z',
      resolveIdentity,
      readInput: async (input) =>
        new TextEncoder().encode(input.locator.endsWith('Cargo.toml') ? cargo : go),
    })) as GraphFactBatch;

    expect(batch.status).toBe('complete');
    expect(batch.facts).toHaveLength(4);
    expect(batch.facts.map((fact) => fact.predicate)).toEqual([
      'contains',
      'depends-on',
      'contains',
      'depends-on',
    ]);
    expect(batch.facts.every((fact) => fact.subject.id.length > 0 && 'id' in fact.object)).toBe(
      true
    );
    const goDigest = inputs[1]!.digest.value;
    const cargoDigest = inputs[0]!.digest.value;
    expect(batch.facts.map((fact) => fact.factId)).toEqual([
      `fact:ecosystem-manifest:contains:00000000:${goDigest}`,
      `fact:ecosystem-manifest:dependency:00000000:00000000:${goDigest}`,
      `fact:ecosystem-manifest:contains:00000001:${cargoDigest}`,
      `fact:ecosystem-manifest:dependency:00000001:00000000:${cargoDigest}`,
    ]);
    expect(batch.facts[0]?.subject.id).toBe(batch.facts[2]?.subject.id);
    expect(batch.facts[0]?.object).toMatchObject({ kind: 'package' });
    expect(batch.facts[1]?.subject.id).toBe(
      batch.facts[0]?.object && 'id' in batch.facts[0].object ? batch.facts[0].object.id : ''
    );
    expect(batch.facts[2]?.subject.id).toBe(batch.facts[0]?.subject.id);
    expect(batch.facts[3]?.subject.id).toBe(
      batch.facts[2]?.object && 'id' in batch.facts[2].object ? batch.facts[2].object.id : ''
    );
    expect(batch.facts[0]?.subject.id).toMatch(/^entity:workspai:repository:sha256:[a-f0-9]{64}$/u);
    expect(batch.facts[0]?.object).toMatchObject({ kind: 'package' });
    expect(
      batch.facts[0]?.object && 'id' in batch.facts[0].object ? batch.facts[0].object.id : ''
    ).toMatch(/^entity:go-project:package:sha256:[a-f0-9]{64}$/u);
    expect(batch.facts[0]?.extensions).toMatchObject({
      packageName: 'github.com/example/checkout',
      ecosystem: 'go',
    });
    expect(batch.facts[0]?.provenance.version).toBe('0.1.0-candidate');
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it('fails closed on malformed UTF-8 or malformed manifest content', async () => {
    const input = inputOf('composer.json', '{}');
    const native = await loadNodeBundledGraphNativePort();
    const batch = (await createEcosystemManifestsProvider({ native }).collect({
      scope,
      inputs: [input],
      observedAt: '2026-10-18T12:00:00.000Z',
      resolveIdentity: async () => {
        throw new Error('identity-resolution-must-be-native');
      },
      readInput: async () => new Uint8Array([0xff, 0xfe]),
    })) as GraphFactBatch;

    expect(batch.status).toBe('partial');
    expect(batch.facts).toEqual([]);
    expect(batch.unknownZones[0]?.code).toBe('graph.ecosystem-manifest-unreadable');
  });
});
