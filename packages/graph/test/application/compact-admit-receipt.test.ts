import { describe, expect, it } from 'vitest';
import { unpackCompactAdmitReceipt } from '../../src/application/compact-admit-wire.js';

function receipt(ids = ['fact:one'], digest = 'a'.repeat(64)): Uint8Array {
  const encoder = new TextEncoder();
  const strings = [digest, ...ids].map((value) => encoder.encode(value));
  const bytes = new Uint8Array(16 + strings.reduce((size, value) => size + 4 + value.length, 0));
  const view = new DataView(bytes.buffer);
  bytes.set([67, 65, 82, 0]);
  view.setUint32(4, 1, true);
  view.setUint32(8, ids.length, true);
  let at = 12;
  for (const [index, value] of strings.entries()) {
    if (index === 1) {
      view.setUint32(at, ids.length, true);
      at += 4;
    }
    view.setUint32(at, value.length, true);
    at += 4;
    bytes.set(value, at);
    at += value.length;
  }
  return bytes;
}

describe('compact admission receipt boundary', () => {
  it('decodes an offset view and owns immutable IDs', () => {
    const encoded = receipt(['fact:one', 'fact:two']);
    const outer = new Uint8Array(encoded.length + 8);
    outer.set(encoded, 4);
    const result = unpackCompactAdmitReceipt(outer.subarray(4, -4));
    expect(result.factIds).toEqual(['fact:one', 'fact:two']);
    expect(Object.isFrozen(result.factIds)).toBe(true);
    outer.fill(0);
    expect(result.contentDigestHex).toBe('a'.repeat(64));
  });

  it('rejects every truncated prefix without exposing RangeError', () => {
    const encoded = receipt();
    for (let length = 0; length < encoded.length; length += 1) {
      try {
        unpackCompactAdmitReceipt(encoded.subarray(0, length));
        throw new Error(`accepted truncated prefix ${length}`);
      } catch (error) {
        expect(error).not.toBeInstanceOf(RangeError);
        expect(String(error)).toContain('compact-admit-receipt-');
      }
    }
  });

  it('rejects forged counts before walking IDs', () => {
    for (const [offset, value] of [
      [8, 0],
      [8, 8193],
      [80, 0xffffffff],
      [80, 2],
    ]) {
      const bytes = receipt();
      new DataView(bytes.buffer).setUint32(offset!, value!, true);
      expect(() => unpackCompactAdmitReceipt(bytes)).toThrow('compact-admit-receipt-count');
    }
  });

  it('rejects malformed UTF-8, invalid digest and duplicate/nonportable IDs', () => {
    const bytes = receipt();
    bytes[88] = 0xff;
    expect(() => unpackCompactAdmitReceipt(bytes)).toThrow();
    for (const digest of ['f'.repeat(63), 'G'.repeat(64)]) {
      expect(() => unpackCompactAdmitReceipt(receipt(['fact:one'], digest))).toThrow(
        'compact-admit-receipt-digest'
      );
    }
    for (const ids of [['fact:one', 'fact:one'], ['UPPER'], ['fact: space']]) {
      expect(() => unpackCompactAdmitReceipt(receipt(ids))).toThrow('compact-admit-receipt-id');
    }
    const trailing = new Uint8Array(bytes.length + 1);
    trailing.set(receipt());
    expect(() => unpackCompactAdmitReceipt(trailing)).toThrow('compact-admit-receipt-trailing');
  });
});
