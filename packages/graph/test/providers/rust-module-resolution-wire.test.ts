import { describe, expect, it } from 'vitest';

import {
  decodeModuleResolveBatchResponse,
  encodeModuleResolveBatchRequest,
} from '../../src/providers/rust-module-resolution-wire.js';

describe('rust module resolve batch wire', () => {
  it('round-trips request bytes and decodes hit/miss response shape', () => {
    const request = encodeModuleResolveBatchRequest({
      available: ['src/lib.ts', 'src/pkg/index.ts'],
      queries: [
        { language: 'node', fromLocator: 'src/app.ts', specifier: './lib.js' },
        { language: 'node', fromLocator: 'src/app.ts', specifier: 'express' },
      ],
    });
    expect(Buffer.from(request.subarray(0, 4)).toString('utf8')).toBe('MRBR');
    expect(request.byteLength).toBeGreaterThan(16);

    // Synthetic response: hit src/lib.ts, then miss.
    const hit = Buffer.from('src/lib.ts', 'utf8');
    const response = Buffer.alloc(16 + 1 + 4 + hit.byteLength + 1 + 4);
    response.write('MRBB', 0, 'utf8');
    response.writeUInt32LE(1, 4);
    response.writeUInt32LE(2, 8);
    response.writeUInt32LE(0, 12);
    let cursor = 16;
    response[cursor] = 1;
    cursor += 1;
    response.writeUInt32LE(hit.byteLength, cursor);
    cursor += 4;
    hit.copy(response, cursor);
    cursor += hit.byteLength;
    response[cursor] = 0;
    cursor += 1;
    response.writeUInt32LE(0, cursor);
    const decoded = decodeModuleResolveBatchResponse(new Uint8Array(response), 2);
    expect(decoded).toEqual(['src/lib.ts', null]);
  });
});
