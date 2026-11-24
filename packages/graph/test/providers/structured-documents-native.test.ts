import { describe, expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { parseStructuredDocuments } from '../support/structured-documents-oracle.js';
import { parseStructuredDocumentsNative } from '../../src/providers/structured-documents-native.js';

describe('Rust structured document decoder', () => {
  it('matches the frozen YAML/JSON document oracle for bounded provider inputs', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    const fixtures = [
      {
        locator: 'k8s/service.yaml',
        source: 'apiVersion: v1\nkind: Service\nmetadata:\n  name: café\n---\nkind: Deployment\n',
      },
      { locator: '.github/workflows/ci.json', source: '{"jobs":{"test":{"steps":[]}}}' },
      { locator: 'infra/values.yaml', source: 'name: catalog\nreplicas: 3\nenabled: true\n' },
    ];
    for (const fixture of fixtures) {
      const bytes = new TextEncoder().encode(fixture.source);
      expect(parseStructuredDocumentsNative(native, fixture.locator, bytes)).toEqual(
        parseStructuredDocuments(fixture.source, fixture.locator)
      );
    }
  });

  it('fails closed on malformed YAML and corrupted response framing', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    expect(() =>
      parseStructuredDocumentsNative(
        native,
        'k8s/bad.yaml',
        new TextEncoder().encode('a: 1\na: 2\n')
      )
    ).toThrow();
    expect(() =>
      parseStructuredDocumentsNative(
        {
          ...native,
          sourcePipelineCommand: () => ({ status: 'complete', bytes: new Uint8Array([1, 2, 3]) }),
        },
        'k8s/ok.yaml',
        new TextEncoder().encode('kind: Service\n')
      )
    ).toThrow('structured-document-wire');
  });
});
