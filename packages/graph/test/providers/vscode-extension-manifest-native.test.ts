import { describe, expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import type { GraphFactBatch } from '../../src/contracts/index.js';
import { createVscodeExtensionManifestProvider } from '../../src/providers/vscode-extension-manifest.js';

describe('VS Code extension manifest projection in Rust', () => {
  it('classifies, binds and projects commands without TypeScript JSON or identity work', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const provider = createVscodeExtensionManifestProvider({ native });
    const source = new TextEncoder().encode(
      '{"engines":{"vscode":"^1.90.0"},"contributes":{"commands":[{"command":"demo.second"},{"command":"demo.first"},{"title":"no-id"}]}}'
    );
    const batch = (await provider.collect({
      scope: { kind: 'project', projectIds: ['demo'] },
      inputs: [
        {
          locator: 'extensions/demo/package.json',
          mediaType: 'application/json',
          byteLength: source.byteLength,
          digest: { algorithm: 'sha256', value: 'c'.repeat(64) },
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
      'manifest.vscode-extension',
      'manifest.vscode-command',
      'manifest.vscode-command',
    ]);
    expect(batch.facts.map((fact) => fact.factId)).toEqual([
      `fact:vscode-extension:00000000:${'c'.repeat(64)}`,
      `fact:vscode-command:00000000:00000000:${'c'.repeat(64)}`,
      `fact:vscode-command:00000000:00000001:${'c'.repeat(64)}`,
    ]);
    expect(batch.facts.every((fact) => fact.evidence[0]?.sourceKind === 'package-manifest')).toBe(
      true
    );
  });

  it('treats a normal package.json as a processed non-extension input', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const provider = createVscodeExtensionManifestProvider({ native });
    const source = new TextEncoder().encode('{"name":"ordinary-package"}');
    const batch = (await provider.collect({
      scope: { kind: 'project', projectIds: ['demo'] },
      inputs: [
        {
          locator: 'package.json',
          mediaType: 'application/json',
          byteLength: source.length,
          digest: { algorithm: 'sha256', value: 'd'.repeat(64) },
        },
      ],
      observedAt: '2026-10-18T12:00:00.000Z',
      resolveIdentity: async () => {
        throw new Error('no identity should be resolved');
      },
      readInput: async () => source,
    })) as GraphFactBatch;
    expect(batch.status).toBe('complete');
    expect(batch.facts).toEqual([]);
  });
});
