import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import contractDocument from '../../contracts/portable-identifier-codec.json';
import {
  GRAPH_PORTABLE_IDENTIFIER_CODEC,
  portableIdentifierCodecDigest,
} from '../../src/conformance/portable-identifier-codec.js';

function digestFromContract(id: string, version: string): string {
  return createHash('sha256').update(`${id}\0${version}\0`).digest('hex');
}

describe('portable identifier codec contract drift', () => {
  it('keeps TypeScript aligned with the shared JSON contract', () => {
    expect(contractDocument).toMatchObject({
      schema: 'workspai.graph.portable-identifier-contract.v1',
    });
    expect(GRAPH_PORTABLE_IDENTIFIER_CODEC).toEqual({
      id: contractDocument.id,
      version: contractDocument.version,
    });
    expect(portableIdentifierCodecDigest()).toBe(
      digestFromContract(contractDocument.id, contractDocument.version)
    );
  });

  it('keeps the measurement loader aligned with the shared JSON contract', async () => {
    // @ts-expect-error shared loader is authored as .mjs for the measurement script
    const loaded = await import('../../contracts/load-portable-identifier-codec.mjs');
    const contract = loaded.loadPortableIdentifierCodecContract();
    const digest = loaded.portableIdentifierCodecDigestFromContract(contract);
    expect(contract).toEqual({
      schema: contractDocument.schema,
      id: contractDocument.id,
      version: contractDocument.version,
    });
    expect(digest).toBe(portableIdentifierCodecDigest());
  });
});
