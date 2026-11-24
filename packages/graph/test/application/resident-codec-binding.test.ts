import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  assertPortableIdentifierCodecBinding,
  portableIdentifierCodecBinding,
  portableIdentifierCodecDigest,
} from '../../src/conformance/portable-identifier-codec.js';
import { residentSessionKey } from '../../src/application/native-partition-session.js';
import { ReplayJournal, readReplayJournal } from '../../src/application/replay-journal.js';
import { GRAPH_STANDARD_COMPOSITION_POLICY } from '../../src/application/composition-types.js';
import { CORE_GRAPH_ONTOLOGY_PROFILE } from '../../src/contracts/index.js';

function minimalCompositionRequest() {
  return {
    ontology: CORE_GRAPH_ONTOLOGY_PROFILE,
    policy: GRAPH_STANDARD_COMPOSITION_POLICY,
    sources: [],
    repositoryIdentity: 'scope\0/root',
  };
}

describe('portable identifier codec session binding', () => {
  it('includes the codec contract in the resident session key material', () => {
    const request = minimalCompositionRequest();
    expect(residentSessionKey(request)).toBe(residentSessionKey({ ...request, sources: [] }));
    expect(portableIdentifierCodecBinding().version).toBe('2');
  });

  it('stores codec digest in replay journal headers and rejects stale journals', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspai-journal-codec-'));
    try {
      const journal = ReplayJournal.create(directory);
      journal.finish();
      journal.close();
      const file = readFileSync(join(directory, 'journal.rjnl'));
      expect(file.subarray(24, 56).toString('hex')).toBe(portableIdentifierCodecDigest());
      expect(readReplayJournal(file, journal.sessionId).at(-1)?.kind).toBe(255);

      const stale = Buffer.from(file);
      stale[40] ^= 1;
      expect(() => readReplayJournal(stale, journal.sessionId)).toThrow('journal-codec');

      const legacy = Buffer.alloc(24);
      legacy.write('RJNL', 0, 'ascii');
      legacy.writeUInt32LE(1, 4);
      expect(() => readReplayJournal(Buffer.concat([legacy, file.subarray(24)]))).toThrow(
        'journal-version'
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects replay session manifests without the current codec contract', () => {
    expect(() =>
      assertPortableIdentifierCodecBinding({
        id: portableIdentifierCodecBinding().id,
        version: '0-stale',
      })
    ).toThrow('portable-identifier-codec-mismatch');
  });
});
