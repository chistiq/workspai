import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { encodeNativeCompactPartitionUpsert } from '../../src/application/compact-native-partition.js';
import { selectCompactJournalFrames } from '../../src/application/journal-compaction.js';
import type { ReplayFrame } from '../../src/application/replay-journal.js';
import { GRAPH_IDENTITY_SCHEME, type GraphWorkspaceFact } from '../../src/contracts/index.js';

const BEGIN = 1;
const UPSERT = 2;
const BUILD_BEGIN = 20;
const BUILD_PREPARE = 22;
const BUILD_FINALIZE = 23;

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['app'] as [string] };

function frame(kind: number, payload: Buffer): ReplayFrame {
  const payloadDigest = createHash('sha256').update(payload).digest('hex');
  return {
    sequence: 0,
    kind,
    payload,
    payloadDigest,
    chainDigest: '00'.repeat(32),
  };
}

function compactFact(id: string, locator: string): GraphWorkspaceFact {
  return {
    factId: id,
    factType: 'source.import',
    subject: {
      id: `file:${locator}`,
      identityScheme: GRAPH_IDENTITY_SCHEME,
      kind: 'file',
      scope,
    },
    predicate: 'imports',
    object: {
      id: `module:${id}`,
      identityScheme: GRAPH_IDENTITY_SCHEME,
      kind: 'module',
      scope,
    },
    scope,
    evidence: [
      {
        id: `evidence:${id}`,
        sourceKind: 'source-file',
        relativeLocator: locator,
        digest,
      },
    ],
    provenance: { id: 'stream-provider', version: '1' },
    derivation: 'extracted',
    authority: 'observed',
    confidence: 1,
    freshness: { status: 'current' },
    truthLifecycle: { invalidatedBy: ['input-change'] },
    observedAt: '2026-09-22T00:00:00.000Z',
    inputDigest: digest,
    unknownZones: [],
    partitionOwner: { locator, observationOrigin: 'build-clock' },
  };
}

describe('journal compaction PM4 upserts', () => {
  it('accepts PM4 partition upserts when selecting compact frames', () => {
    const facts = [
      compactFact('fact:0', 'src/a.ts'),
      compactFact('fact:1', 'src/b.ts'),
      compactFact('fact:2', 'src/c.ts'),
    ];
    const wire = encodeNativeCompactPartitionUpsert(
      'partition:pm4',
      facts,
      JSON.stringify({ semanticDigest: 'cd'.repeat(32) }),
      'stream-provider',
      'identity',
      digest.value
    );
    expect(wire.wire.subarray(0, 4).toString('ascii')).toBe('PM4\0');

    const selected = selectCompactJournalFrames([
      frame(BEGIN, Buffer.from('session')),
      frame(BUILD_BEGIN, Buffer.alloc(0)),
      frame(UPSERT, wire.wire),
      frame(BUILD_PREPARE, Buffer.from('prepare')),
      frame(BUILD_FINALIZE, Buffer.alloc(0)),
    ]);

    const upserts = selected.filter((entry) => entry.kind === UPSERT);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.payload.subarray(0, 4).toString('ascii')).toBe('PM4\0');
    expect(upserts[0]!.payload.equals(wire.wire)).toBe(true);
  });

  it('rejects unknown upsert magics with journal-compact-upsert', () => {
    const bad = Buffer.concat([
      Buffer.from('PM9\0'),
      Buffer.from([3, 0, 0, 0]),
      Buffer.from('bad'),
    ]);
    expect(() =>
      selectCompactJournalFrames([
        frame(BEGIN, Buffer.from('session')),
        frame(BUILD_BEGIN, Buffer.alloc(0)),
        frame(UPSERT, bad),
        frame(BUILD_PREPARE, Buffer.from('prepare')),
        frame(BUILD_FINALIZE, Buffer.alloc(0)),
      ])
    ).toThrow('journal-compact-upsert');
  });

  it('still accepts legacy PM2 upserts', () => {
    const text = (value: string) => {
      const body = Buffer.from(value, 'utf8');
      const out = Buffer.allocUnsafe(4 + body.byteLength);
      out.writeUInt32LE(body.byteLength, 0);
      body.copy(out, 4);
      return out;
    };
    const pm2 = Buffer.concat([
      Buffer.from('PM2\0'),
      text('partition:pm2'),
      text('provider'),
      text('identity'),
      text(digest.value),
      text('{}'),
      Buffer.from([0, 0, 0, 0]),
    ]);
    const selected = selectCompactJournalFrames([
      frame(BEGIN, Buffer.from('session')),
      frame(BUILD_BEGIN, Buffer.alloc(0)),
      frame(UPSERT, pm2),
      frame(BUILD_PREPARE, Buffer.from('prepare')),
      frame(BUILD_FINALIZE, Buffer.alloc(0)),
    ]);
    expect(selected.some((entry) => entry.kind === UPSERT)).toBe(true);
  });
});
