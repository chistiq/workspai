import { describe, expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import type { GraphFactBatch } from '../../src/contracts/index.js';
import { createPythonProjectManifestProvider } from '../../src/providers/python-project-manifest.js';

describe('Python project script projection in Rust', () => {
  it('does not run the TypeScript TOML parser, identity resolver, or fact projection', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const provider = createPythonProjectManifestProvider({ native });
    const source = new TextEncoder().encode(
      '[project]\nname = "sample"\n[project.scripts]\nserve = "app:main"\nworker = "app:worker"\n'
    );
    const scope = { kind: 'project' as const, projectIds: ['demo'] as [string] };
    const batch = (await provider.collect({
      scope,
      inputs: [
        {
          locator: 'pyproject.toml',
          mediaType: 'text/plain',
          byteLength: source.byteLength,
          digest: { algorithm: 'sha256', value: 'a'.repeat(64) },
        },
      ],
      observedAt: '2026-10-18T12:00:00.000Z',
      resolveIdentity: async () => {
        throw new Error('TypeScript identity path must not run');
      },
      readInput: async () => source,
    })) as GraphFactBatch;

    expect(batch.status).toBe('complete');
    expect(batch.facts.map((fact) => fact.factType)).toEqual([
      'manifest.python-script',
      'manifest.python-script',
    ]);
    expect(batch.facts.map((fact) => fact.factId)).toEqual([
      `fact:python-script:00000000:00000000:${'a'.repeat(64)}`,
      `fact:python-script:00000000:00000001:${'a'.repeat(64)}`,
    ]);
    expect(batch.facts.every((fact) => fact.evidence[0]?.sourceKind === 'package-manifest')).toBe(
      true
    );
    expect(batch.facts.every((fact) => fact.subject.kind === 'repository')).toBe(true);
    expect(batch.facts.every((fact) => fact.object.kind === 'api')).toBe(true);
  });
});
