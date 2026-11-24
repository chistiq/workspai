import { createHash } from 'node:crypto';

import portableIdentifierCodecContract from '../../contracts/portable-identifier-codec.json';

const PORTABLE_IDENTIFIER_CODEC_CONTRACT_SCHEMA = 'workspai.graph.portable-identifier-contract.v1';

if (
  portableIdentifierCodecContract.schema !== PORTABLE_IDENTIFIER_CODEC_CONTRACT_SCHEMA ||
  typeof portableIdentifierCodecContract.id !== 'string' ||
  typeof portableIdentifierCodecContract.version !== 'string'
) {
  throw new Error('PORTABLE_IDENTIFIER_CODEC_CONTRACT');
}

/**
 * Canonical encoding for portable graph identifiers (batch ids, partition keys,
 * transport handles). Output matches foundation semantic admission:
 * `^[a-z0-9][a-z0-9._:/#@+-]{0,511}$`.
 *
 * The codec is collision-resistant overall (long keys use SHA-256). The `l:`
 * base32hex path is injective among keys that fit under the length cap.
 * Original locators remain on batch inputs and fact evidence.
 */
export const GRAPH_PORTABLE_IDENTIFIER_CODEC = Object.freeze({
  id: portableIdentifierCodecContract.id,
  version: portableIdentifierCodecContract.version,
});

const HASH_DOMAIN = Buffer.from(
  `${GRAPH_PORTABLE_IDENTIFIER_CODEC.id}\0${GRAPH_PORTABLE_IDENTIFIER_CODEC.version}\0`,
  'utf8'
);

/** Stable digest for session keys, journals, and measurement identity. */
export function portableIdentifierCodecDigest(): string {
  return createHash('sha256').update(HASH_DOMAIN).digest('hex');
}

export function portableIdentifierCodecBinding(): {
  readonly id: string;
  readonly version: string;
} {
  return {
    id: GRAPH_PORTABLE_IDENTIFIER_CODEC.id,
    version: GRAPH_PORTABLE_IDENTIFIER_CODEC.version,
  };
}

export function assertPortableIdentifierCodecBinding(binding: {
  readonly id?: string;
  readonly version?: string;
}): void {
  const expected = portableIdentifierCodecBinding();
  if (binding.id !== expected.id || binding.version !== expected.version) {
    throw new Error('portable-identifier-codec-mismatch');
  }
}

export const PORTABLE_IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9._:/#@+-]{0,511}$/u;

const MAX_IDENTIFIER_LENGTH = 512;
const LITERAL_PREFIX = 'l:';
const HASH_PREFIX = 'h:';
const HASH_HEX_LENGTH = 64;
const BASE32HEX_ALPHABET = '0123456789abcdefghijklmnopqrstuv';

export function isPortableIdentifier(value: string): boolean {
  return PORTABLE_IDENTIFIER_PATTERN.test(value);
}

function encodeBase32Hex(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32HEX_ALPHABET[(value >> bits) & 31]!;
    }
  }
  if (bits > 0) {
    out += BASE32HEX_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return out;
}

function rawUtf8Bytes(raw: string): Buffer {
  return Buffer.from(raw, 'utf8');
}

function domainHash(slug: string, rawUtf8: Buffer): string {
  return createHash('sha256')
    .update(HASH_DOMAIN)
    .update(slug, 'utf8')
    .update('\0')
    .update(rawUtf8)
    .digest('hex');
}

function encodePayload(raw: string, slug: string, maxPayloadLength: number): string {
  const rawUtf8 = rawUtf8Bytes(raw);
  const literalPayload = `${LITERAL_PREFIX}${encodeBase32Hex(rawUtf8)}`;
  // base32hex alphabet is a subset of the portable-identifier charset, so the
  // literal path does not need a second regex probe on every encode.
  if (literalPayload.length <= maxPayloadLength && literalPayload.length > LITERAL_PREFIX.length) {
    return literalPayload;
  }
  if (maxPayloadLength < HASH_PREFIX.length + HASH_HEX_LENGTH) {
    throw new Error('PORTABLE_IDENTIFIER_CODEC_LENGTH');
  }
  const hashPayload = `${HASH_PREFIX}${domainHash(slug, rawUtf8)}`;
  if (!isPortableIdentifier(`probe:${hashPayload}`)) {
    throw new Error('PORTABLE_IDENTIFIER_CODEC_INTERNAL');
  }
  return hashPayload;
}

/**
 * Encodes an arbitrary UTF-8 string into the portable identifier alphabet
 * (`l:` base32hex of raw bytes, or `h:` SHA-256 over the versioned domain).
 */
export function encodePortableIdentifierPayload(raw: string, maxBody = 488): string {
  return encodePayload(raw, 'payload', maxBody);
}

const providerSlugCache = new Map<string, string>();

export function providerLocalName(providerId: string): string {
  const cached = providerSlugCache.get(providerId);
  if (cached !== undefined) return cached;
  const prefix = 'workspai.graph.provider.';
  const rest = providerId.startsWith(prefix) ? providerId.slice(prefix.length) : providerId;
  const slug = rest.replace(/\./g, '-');
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/u.test(slug)) {
    throw new Error('PORTABLE_IDENTIFIER_CODEC_PROVIDER_SLUG');
  }
  providerSlugCache.set(providerId, slug);
  return slug;
}

export function encodeFactBatchIdentity(providerId: string, localKey: string): string {
  return encodeProviderScopedIdentity('batch', providerId, localKey);
}

function encodeProviderScopedIdentity(
  kind: 'batch' | 'partition',
  providerId: string,
  localKey: string,
  semanticSubpartition = 0
): string {
  if (!Number.isInteger(semanticSubpartition) || semanticSubpartition < 0) {
    throw new Error('PORTABLE_IDENTIFIER_CODEC_SUBPARTITION');
  }
  const slug = providerLocalName(providerId);
  const span = semanticSubpartition > 0 ? `s${semanticSubpartition}:` : '';
  const prefix = `${kind}:${slug}:${span}`;
  const remaining = MAX_IDENTIFIER_LENGTH - prefix.length;
  if (remaining <= HASH_PREFIX.length + HASH_HEX_LENGTH) {
    throw new Error('PORTABLE_IDENTIFIER_CODEC_PROVIDER');
  }
  const payload = encodePayload(localKey, slug, remaining);
  const id = `${prefix}${payload}`;
  if (!isPortableIdentifier(id)) {
    throw new Error('PORTABLE_IDENTIFIER_CODEC_INTERNAL');
  }
  return id;
}

export function encodeGraphPartitionIdentity(
  providerId: string,
  providerVersion: string,
  locators: readonly string[],
  semanticSubpartition = 0
): string {
  return encodeProviderScopedIdentity(
    'partition',
    providerId,
    `${providerVersion}\0${[...locators].sort().join('\0')}`,
    semanticSubpartition
  );
}

/** Shared batch naming for count-only provider receipts (no raw locator in the key). */
export function encodeProviderCountBatchIdentity(providerId: string, inputCount: number): string {
  return encodeFactBatchIdentity(providerId, `count:${inputCount}`);
}
