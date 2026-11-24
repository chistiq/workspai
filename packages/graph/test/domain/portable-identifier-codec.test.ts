import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  encodeFactBatchIdentity,
  encodeGraphPartitionIdentity,
  encodePortableIdentifierPayload,
  encodeProviderCountBatchIdentity,
  isPortableIdentifier,
  GRAPH_PORTABLE_IDENTIFIER_CODEC,
  portableIdentifierCodecDigest,
  PORTABLE_IDENTIFIER_PATTERN,
  providerLocalName,
} from '../../src/conformance/portable-identifier-codec.js';
import { REPOSITORY_FILES_PROVIDER_ID } from '../../src/providers/repository-files.js';

describe('portable identifier codec', () => {
  it('matches foundation identifier admission', () => {
    expect(PORTABLE_IDENTIFIER_PATTERN.source).toBe(/^[a-z0-9][a-z0-9._:/#@+-]{0,511}$/u.source);
  });

  it('rejects legacy escape collisions (A vs -u41, é vs -xc3a9)', () => {
    const upper = encodePortableIdentifierPayload('A');
    const escaped = encodePortableIdentifierPayload('-u41');
    const composed = encodePortableIdentifierPayload('é');
    const escapedUnicode = encodePortableIdentifierPayload('-xc3a9');
    expect(upper).not.toBe(escaped);
    expect(composed).not.toBe(escapedUnicode);
    expect(upper.startsWith('l:')).toBe(true);
    expect(escaped.startsWith('l:')).toBe(true);
  });

  it('distinguishes NFC-composed and decomposed UTF-8 locators', () => {
    const composed = 'é';
    const decomposed = 'e\u0301';
    expect(composed.normalize('NFC')).toBe(decomposed.normalize('NFC'));
    const idComposed = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, composed);
    const idDecomposed = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, decomposed);
    expect(idComposed).not.toBe(idDecomposed);
  });

  it('encodes uppercase and lowercase locators without losing case distinction', () => {
    const upper = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, 'SKILL.md');
    const lower = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, 'skill.md');
    expect(isPortableIdentifier(upper)).toBe(true);
    expect(isPortableIdentifier(lower)).toBe(true);
    expect(upper).not.toBe(lower);
  });

  it('uses typed hash payloads for long keys and h~ legacy shapes', () => {
    const long = 'a/'.repeat(400) + 'file.ts';
    const once = encodePortableIdentifierPayload(long);
    const twice = encodePortableIdentifierPayload(long);
    expect(once).toBe(twice);
    expect(once.startsWith('h:')).toBe(true);
    expect(once.length).toBe(2 + 64);

    const hashLike = encodePortableIdentifierPayload('h~abc');
    const other = encodePortableIdentifierPayload('abc');
    expect(hashLike).not.toBe(other);
  });

  it('covers escape, empty, colon, and percent locators', () => {
    for (const locator of ['%', ':', '', 'batch:foo:h:deadbeef', 'path/with:colon']) {
      const id = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, locator);
      expect(isPortableIdentifier(id)).toBe(true);
      expect(id.length).toBeLessThanOrEqual(512);
    }
    const emptyCount = encodeProviderCountBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, 0);
    expect(isPortableIdentifier(emptyCount)).toBe(true);
  });

  it('enforces maximum length 512 and valid provider slug', () => {
    const slug = providerLocalName(REPOSITORY_FILES_PROVIDER_ID);
    expect(slug).toBe('repository-files');
    const huge = 'x'.repeat(10_000);
    const id = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, huge);
    expect(id.length).toBeLessThanOrEqual(512);
    expect(isPortableIdentifier(id)).toBe(true);
    expect(() => providerLocalName('workspai.graph.provider.')).toThrow();
  });

  it('is deterministic for the same raw UTF-8 key', () => {
    const key = 'docs/SKILL.md';
    expect(encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, key)).toBe(
      encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, key)
    );
  });

  it('encodes provider-version locator sets as portable partition identities', () => {
    const first = encodeGraphPartitionIdentity(REPOSITORY_FILES_PROVIDER_ID, '0.1.0-candidate', [
      'SKILL.md',
      'src/Cafe\u0301.ts',
    ]);
    const reordered = encodeGraphPartitionIdentity(
      REPOSITORY_FILES_PROVIDER_ID,
      '0.1.0-candidate',
      ['src/Cafe\u0301.ts', 'SKILL.md']
    );
    expect(first).toBe(reordered);
    expect(isPortableIdentifier(first)).toBe(true);
    expect(first.startsWith('partition:repository-files:')).toBe(true);
    expect(first).not.toContain('SKILL.md');
    const split = encodeGraphPartitionIdentity(
      REPOSITORY_FILES_PROVIDER_ID,
      '0.1.0-candidate',
      ['SKILL.md', 'src/Cafe\u0301.ts'],
      1
    );
    expect(split).not.toBe(first);
    expect(isPortableIdentifier(split)).toBe(true);
    expect(split.startsWith('partition:repository-files:s1:')).toBe(true);
    expect(split).not.toContain('SKILL.md');
    expect(
      encodeGraphPartitionIdentity(REPOSITORY_FILES_PROVIDER_ID, '0.1.0-candidate', ['SKILL.md'], 0)
    ).toBe(
      encodeGraphPartitionIdentity(REPOSITORY_FILES_PROVIDER_ID, '0.1.0-candidate', ['SKILL.md'])
    );
  });

  it('injects distinct identities across a collision probe set', () => {
    const keys = ['A', '-u41', 'é', '-xc3a9', 'h~abc', '%', '', ':', 'SKILL.md', 'skill.md'];
    const ids = keys.map((key) => encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, key));
    expect(new Set(ids).size).toBe(keys.length);
    for (const id of ids) {
      expect(isPortableIdentifier(id)).toBe(true);
    }
  });

  it('covers reference-repository path shapes without embedding raw locators in batch ids', () => {
    for (const locator of ['CODEOWNERS', 'docs/SKILL.md', 'packages/Foo/Bar.ts', 'src/文件.ts']) {
      const id = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, locator);
      expect(isPortableIdentifier(id)).toBe(true);
      expect(id).not.toContain(locator);
    }
  });

  it('exposes a stable codec digest for session and journal binding', () => {
    expect(portableIdentifierCodecDigest()).toMatch(/^[a-f0-9]{64}$/u);
    expect(portableIdentifierCodecDigest()).toBe(portableIdentifierCodecDigest());
  });

  it('uses versioned domain bytes for hash payloads', () => {
    const raw = 'overflow-key-' + 'z'.repeat(600);
    const id = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, raw);
    expect(id.includes(':h:')).toBe(true);
    const slug = providerLocalName(REPOSITORY_FILES_PROVIDER_ID);
    const expected = createHash('sha256')
      .update(`${GRAPH_PORTABLE_IDENTIFIER_CODEC.id}\0${GRAPH_PORTABLE_IDENTIFIER_CODEC.version}\0`)
      .update(slug, 'utf8')
      .update('\0')
      .update(Buffer.from(raw, 'utf8'))
      .digest('hex');
    expect(id).toBe(`batch:${slug}:h:${expected}`);
  });
});
