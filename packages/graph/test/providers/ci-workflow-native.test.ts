import { describe, expect, it, vi } from 'vitest';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createCiWorkflowProvider } from '../../src/providers/ci-workflow.js';

function request(contents: Readonly<Record<string, string>>) {
  const inputs = Object.entries(contents).map(([locator, source]) => ({
    locator,
    mediaType: locator.endsWith('.yml') ? 'application/yaml' : 'text/plain',
    byteLength: Buffer.byteLength(source),
    digest: { algorithm: 'sha256', value: 'ac'.repeat(32) },
  }));
  const resolveIdentity = vi.fn(async () => {
    throw new Error('TypeScript identity must not execute for native CI projection');
  });
  const value: GraphProviderCollectionRequest = {
    scope: { kind: 'project', projectIds: ['project:ci-native'] },
    inputs,
    observedAt: '2026-10-18T00:00:00.000Z',
    resolveIdentity,
    readInput: async (input) => new TextEncoder().encode(contents[input.locator] ?? ''),
  };
  return { value, resolveIdentity };
}

describe('Rust-owned CI workflow projection', () => {
  it('projects workflow jobs and Jenkins stages without TypeScript identity work', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    const provider = createCiWorkflowProvider({ loadNative: async () => native });
    const test = request({
      '.github/workflows/ci.yml': 'jobs:\n  test: {}\n  release: {}\n',
      Jenkinsfile: 'stage(\'Build\') {}\nstage("Test") {}\n',
    });
    const batch = (await provider.collect(test.value)) as GraphFactBatch;
    expect(test.resolveIdentity).not.toHaveBeenCalled();
    expect(batch.status).toBe('complete');
    expect(batch.facts.filter((fact) => fact.factType === 'delivery.ci-pipeline')).toHaveLength(2);
    expect(batch.facts.filter((fact) => fact.factType === 'delivery.ci-job')).toHaveLength(4);
    expect(batch.facts.every((fact) => fact.evidence.length > 0)).toBe(true);
  });
});
