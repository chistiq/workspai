import { it, expect } from 'vitest';
import type { GraphNativePort } from '../../src/ports/index.js';
import { requestForFacts } from '../application/fixtures/replay-stream-fixture.js';
import {
  packObservedEdgeNativeRequest as pack,
  encodeObservedEdgeNativeCompact as encode,
} from '../../src/providers/observed-edge-native-encode.js';
import {
  packSourceFileNativeInventoryRequest as inventory,
  encodeSourceFileNativeInventoryChunks as chunks,
  decodeSourceFileInventoryChunksResponse as decode,
} from '../../src/providers/source-file-native-encode.js';
const { batch } = requestForFacts(1).sources[0]!;
const fact = batch.facts[0]!;
const input = { ...batch.inputs[0]!, mediaType: 'text/plain', byteLength: 4 };
const context = {
  providerId: batch.provider.id,
  providerVersion: batch.provider.version,
  scope: batch.scope,
};
const row = { input, factId: fact.factId, evidenceId: fact.evidence[0]!.id, object: fact.subject };
const request = {
  ...context,
  subject: fact.subject,
  rows: [row],
  confidence: 1,
  factType: 'source.call',
  predicate: 'calls',
};
const files = { ...context, rows: [{ inputIndex: 0, input }] };
const missing = {} as GraphNativePort;

it('preserves observed edge transport versions and rejects unsupported metadata', () => {
  const typed = { ...row, semantics: ['source.call', 'calls'] as const };
  expect(Buffer.from(pack(request, 'inline')).readUInt32LE(4)).toBe(2);
  expect(Buffer.from(pack({ ...request, rows: [typed] }, 'inline')).readUInt32LE(4)).toBe(3);
  expect(Buffer.from(pack(request)).readUInt32LE(4)).toBe(4);
  for (const confidence of [NaN, -1, 1.1])
    expect(() => pack({ ...request, confidence })).toThrow(/confidence/);
  expect(() => pack({ ...request, scope: { bad: Infinity } })).toThrow(/canonical/);
  expect(() => pack({ ...request, rows: [] })).toThrow(/row-limit/);
  expect(() =>
    pack({ ...request, rows: [{ ...row, semantics: ['source.call', 'defines'] }] })
  ).toThrow(/semantics/);
  expect(() => pack({ ...request, rows: [{ ...row, extension: ['value', false] }] })).toThrow(
    /extension-type/
  );
  expect(() => encode(missing, request)).toThrow(/unavailable/);
  for (const rejectionCode of ['adapter-rejected', undefined]) {
    const port = {
      encodeObservedEdgeCompact: () => ({ status: 'failed', rejectionCode }),
    } as unknown as GraphNativePort;
    expect(() => encode(port, request)).toThrow(rejectionCode ?? 'observed-edge-native-failed');
  }
});
it('validates inventory limits and dependency digests before encoding', () => {
  expect(() => inventory({ ...files, rows: [] })).toThrow(/row-limit/);
  expect(() => inventory({ ...files, rows: new Array(129) }, 6)).toThrow(/row-limit/);
  expect(() => inventory({ ...files, scope: { bad: Infinity } })).toThrow(/scope-canonical/);
  const digest = { ...input.digest, weight: NaN };
  expect(() =>
    inventory({ ...files, rows: [{ inputIndex: 0, input: { ...input, digest } }] })
  ).toThrow(/digest-canonical/);
  expect(() => chunks(missing, files)).toThrow(/unavailable/);
  expect(() => chunks(missing, { ...files, rows: [] })).toThrow(/row-limit/);
});
it('rejects repeated IDs across framed inventory partitions', () => {
  const header = Buffer.alloc(16);
  header.write('SFB2');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(2, 8);
  const record = Buffer.alloc(21);
  record.writeUInt32LE(1);
  record[4] = 65;
  record.writeUInt32LE(12, 5);
  for (const expected of [0, 129, 1.5]) expect(() => decode(header, expected)).toThrow(/count/);
  expect(() => decode(header, 2)).toThrow(/bounds/);
  expect(() => decode(Buffer.concat([header, record, record]), 2)).toThrow(/duplicate/);
});
