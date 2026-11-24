import { describe, expect, it, vi } from 'vitest';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createKubernetesTopologyProvider } from '../../src/providers/kubernetes-topology.js';

function request(source: string, locator = 'k8s/deploy.yaml') {
  const identity = vi.fn(async () => {
    throw new Error('TypeScript identity must not run for native Kubernetes projection');
  });
  const input = {
    locator,
    mediaType: 'application/yaml',
    byteLength: Buffer.byteLength(source),
    digest: { algorithm: 'sha256', value: 'ab'.repeat(32) },
  };
  const value: GraphProviderCollectionRequest = {
    scope: { kind: 'project', projectIds: ['project:kubernetes-native'] },
    inputs: [input],
    observedAt: '2026-10-18T00:00:00.000Z',
    resolveIdentity: identity,
    readInput: async () => new TextEncoder().encode(source),
  };
  return { value, identity };
}

describe('Rust-owned Kubernetes topology projection', () => {
  it('projects facts in Rust without invoking TypeScript identity resolution', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    const provider = createKubernetesTopologyProvider({ loadNative: async () => native });
    const test = request(
      'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\n  namespace: prod\n'
    );
    const batch = (await provider.collect(test.value)) as GraphFactBatch;
    expect(test.identity).not.toHaveBeenCalled();
    expect(batch.facts.map((fact) => fact.factType)).toEqual([
      'runtime.kubernetes-resource',
      'runtime.kubernetes-namespace',
    ]);
    expect(batch.facts[0]?.predicate).toBe('deployed-as');
    expect(batch.facts[1]?.predicate).toBe('runs-on');
    expect(batch.processing[0]?.outcome).toBe('processed');
  });

  it('reports Helm templates as unsupported without parsing them as YAML', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    const provider = createKubernetesTopologyProvider({ loadNative: async () => native });
    const test = request(
      'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Values.name }}\n',
      'charts/api/templates/deploy.yaml'
    );
    const batch = (await provider.collect(test.value)) as GraphFactBatch;
    expect(batch.facts).toHaveLength(0);
    expect(batch.unsupportedZones.map((zone) => zone.code)).toContain(
      'graph.kubernetes-templated-unsupported'
    );
    expect(batch.processing[0]?.outcome).toBe('processed');
  });
});
