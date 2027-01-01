import {
  GRAPH_IDENTITY_SCHEME,
  type GraphEntityIdentityInput,
  type GraphEntityIdentityNormalization,
  type GraphValidationResult,
} from '../contracts/index.js';
import {
  ownProductNestedValue,
  sealProductOwnedGraphFact,
} from '../domain/admitted-graph-facts.js';
import { GRAPH_LOCATOR_IDENTITY } from './locator-identity-api.js';
import { graphLocatorSurvivesIdentityRendering } from '../domain/locator-identity.js';
import type { GraphDigestPort } from '../ports/index.js';
import type { GraphNativePort } from '../ports/index.js';
import {
  decodeNativeIdentityBatch,
  packNativeIdentityBatch,
  NATIVE_IDENTITY_CHUNK,
} from './native-identity-batch.js';

const TOKEN = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const WINDOWS_DRIVE = /^[A-Za-z]:/u;
/** ASCII printable without `%`: encodeURIComponent/decode round-trip is identity. */
const ASCII_WITHOUT_PERCENT = /^[\x20-\x7e]+$/u;
const textEncoder = new TextEncoder();

const IDENTITY_INPUT_INVALID = Object.freeze({
  accepted: false as const,
  issues: Object.freeze([
    Object.freeze({
      code: 'GRAPH_ENTITY_IDENTITY_INPUT_INVALID' as const,
      path: '/relativeLocator' as const,
      message:
        'Entity identity requires a portable repository-relative locator, an opaque declared locator, and a bounded namespace.',
    }),
  ]),
});

type NormalizedIdentityParts = {
  readonly namespace: string;
  readonly kind: string;
  readonly locator: string;
  readonly scope: GraphEntityIdentityInput['scope'];
};

function rejectInvalidLocator(): GraphValidationResult<GraphEntityIdentityNormalization> {
  return IDENTITY_INPUT_INVALID;
}

function admitLocatorParts(
  input: GraphEntityIdentityInput
): GraphValidationResult<NormalizedIdentityParts> {
  const namespace = input.namespace.normalize('NFC').toLowerCase();
  const kind = input.kind.normalize('NFC').toLowerCase();
  const classified = GRAPH_LOCATOR_IDENTITY.classify(input.relativeLocator, kind);
  if (classified.class === 'unsafe') {
    return rejectInvalidLocator() as GraphValidationResult<NormalizedIdentityParts>;
  }
  let locator = classified.locator;
  if (input.caseSensitivity === 'insensitive' && classified.class === 'portable') {
    locator = locator.toLocaleLowerCase('en-US');
  }
  const portableShapeUnsafe =
    classified.class === 'portable' &&
    (locator.startsWith('/') ||
      WINDOWS_DRIVE.test(locator) ||
      locator.split('/').some((segment) => segment === '..' || segment.length === 0));
  // encodeURIComponent → decode is identity for ASCII without `%`, so a second
  // classify after rendering cannot change class for already-admitted locators.
  const needsSurviveCheck = !ASCII_WITHOUT_PERCENT.test(locator) || locator.includes('%');
  if (
    !TOKEN.test(namespace) ||
    !TOKEN.test(kind) ||
    locator.length === 0 ||
    locator.length > 4096 ||
    locator.includes('\0') ||
    portableShapeUnsafe ||
    (needsSurviveCheck && !graphLocatorSurvivesIdentityRendering(locator, kind))
  ) {
    return rejectInvalidLocator() as GraphValidationResult<NormalizedIdentityParts>;
  }
  return {
    accepted: true,
    value: { namespace, kind, locator, scope: input.scope },
    issues: [],
  };
}

export function normalizeGraphEntityIdentity(
  input: GraphEntityIdentityInput
): GraphValidationResult<GraphEntityIdentityNormalization> {
  const parts = admitLocatorParts(input);
  if (!parts.accepted) return parts as GraphValidationResult<GraphEntityIdentityNormalization>;
  const { namespace, kind, locator, scope } = parts.value;
  return {
    accepted: true,
    value: Object.freeze({
      normalizedLocator: locator,
      reference: Object.freeze({
        id: `entity:${namespace}:${kind}:${encodeURIComponent(locator)}`,
        identityScheme: GRAPH_IDENTITY_SCHEME,
        kind,
        scope,
      }),
    }),
    issues: [],
  };
}

/**
 * Resolves the canonical portable entity identity without embedding repository
 * paths in the identifier. This is the producer boundary for real repository
 * inputs; evidence retains the normalized locator separately.
 */
function identityCacheKey(input: GraphEntityIdentityInput, scopeKey: string): string {
  return `${input.namespace}\u0000${input.kind}\u0000${input.relativeLocator}\u0000${input.caseSensitivity}\u0000${scopeKey}`;
}

function finalizeIdentityFromParts(
  parts: NormalizedIdentityParts,
  digest: string
): GraphValidationResult<GraphEntityIdentityNormalization> {
  if (!/^[a-f0-9]{64}$/u.test(digest)) {
    return {
      accepted: false,
      issues: [
        {
          code: 'GRAPH_ENTITY_IDENTITY_DIGEST_INVALID',
          path: '/digest',
          message: 'Entity identity requires a lowercase SHA-256 digest.',
        },
      ],
    };
  }
  return {
    accepted: true,
    value: Object.freeze({
      normalizedLocator: parts.locator,
      reference: Object.freeze({
        id: `entity:${parts.namespace}:${parts.kind}:sha256:${digest}`,
        identityScheme: GRAPH_IDENTITY_SCHEME,
        kind: parts.kind,
        scope: parts.scope,
      }),
    }),
    issues: [],
  };
}

/** Sync identity when the digest port exposes `digestSync` (Node product path). */
export function resolveGraphEntityIdentitySync(
  input: GraphEntityIdentityInput,
  digestPort: GraphDigestPort
): GraphValidationResult<GraphEntityIdentityNormalization> {
  if (!digestPort.digestSync) {
    throw new Error('resolveGraphEntityIdentitySync requires digestSync');
  }
  const fast = tryAdmitFastSymbolIdentity(input);
  if (fast) {
    const digest = digestPort.digestSync(textEncoder.encode(`workspai\0symbol\0${fast.locator}`));
    return finalizeIdentityFromPartsTrusted(fast, digest);
  }
  const parts = admitLocatorParts(input);
  if (!parts.accepted) return parts as GraphValidationResult<GraphEntityIdentityNormalization>;
  const digest = digestPort.digestSync(
    textEncoder.encode(`${parts.value.namespace}\0${parts.value.kind}\0${parts.value.locator}`)
  );
  return finalizeIdentityFromParts(parts.value, digest);
}

/**
 * Hot-path admit for the product bulk shape (`workspai` / `symbol` / sensitive /
 * ASCII portable locator). Must stay a strict subset of {@link admitLocatorParts}:
 * any doubt falls through to the full classifier.
 */
function tryAdmitFastSymbolIdentity(
  input: GraphEntityIdentityInput
): NormalizedIdentityParts | null {
  if (input.namespace !== 'workspai' || input.kind !== 'symbol') return null;
  if (input.caseSensitivity !== 'sensitive') return null;
  const locator = input.relativeLocator;
  const length = locator.length;
  if (length === 0 || length > 4096) return null;
  // Reject anything that needs NFC, URI, opaque, or survive-check work.
  if (!ASCII_WITHOUT_PERCENT.test(locator) || locator.includes('%') || locator.includes('\\')) {
    return null;
  }
  if (locator.startsWith('/') || locator.startsWith('./') || WINDOWS_DRIVE.test(locator)) {
    return null;
  }
  if (locator.includes('\0') || locator.includes('//')) return null;
  const segments = locator.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '..') return null;
  }
  return {
    namespace: 'workspai',
    kind: 'symbol',
    locator,
    scope: input.scope,
  };
}

function finalizeIdentityFromPartsTrusted(
  parts: NormalizedIdentityParts,
  digest: string
): GraphValidationResult<GraphEntityIdentityNormalization> {
  // digestSync contract: lowercase hex SHA-256. Skip the unicode RegExp tax.
  if (digest.length !== 64) {
    return finalizeIdentityFromParts(parts, digest);
  }
  for (let i = 0; i < 64; i += 1) {
    const code = digest.charCodeAt(i);
    const hex =
      (code >= 48 && code <= 57) || // 0-9
      (code >= 97 && code <= 102); // a-f
    if (!hex) return finalizeIdentityFromParts(parts, digest);
  }
  return {
    accepted: true,
    value: Object.freeze({
      normalizedLocator: parts.locator,
      reference: Object.freeze({
        id: `entity:${parts.namespace}:${parts.kind}:sha256:${digest}`,
        identityScheme: GRAPH_IDENTITY_SCHEME,
        kind: parts.kind,
        scope: parts.scope,
      }),
    }),
    issues: [],
  };
}

function createIdentityScopeKeying(): {
  readonly scopeKeyFor: (scope: object) => string;
} {
  const scopeKeys = new WeakMap<object, string>();
  let scopeSequence = 0;
  return {
    scopeKeyFor: (scope: object): string => {
      const existing = scopeKeys.get(scope);
      if (existing !== undefined) return existing;
      const next = `s${String(++scopeSequence)}`;
      scopeKeys.set(scope, next);
      return next;
    },
  };
}

/**
 * Detach borrowed nested scope (unless already product-admitted), then seal the
 * product-owned reference shell once for cache reuse. Never seals the caller's
 * scope/reference objects in place.
 */
function admitProductOwnedIdentityResult(
  resolved: GraphValidationResult<GraphEntityIdentityNormalization>
): GraphValidationResult<GraphEntityIdentityNormalization> {
  if (!resolved.accepted) return resolved;
  const reference = resolved.value.reference;
  const ownedScope = ownProductNestedValue(reference.scope);
  const ownedAliases = reference.aliases ? ownProductNestedValue(reference.aliases) : undefined;
  const owned = sealProductOwnedGraphFact({
    normalizedLocator: resolved.value.normalizedLocator,
    reference: {
      id: reference.id,
      identityScheme: reference.identityScheme,
      kind: reference.kind,
      scope: ownedScope,
      ...(ownedAliases ? { aliases: ownedAliases } : {}),
    },
  });
  return { accepted: true, value: owned, issues: [] };
}

export function createMemoizedIdentityResolver(
  digestPort: GraphDigestPort
): (
  input: GraphEntityIdentityInput
) => Promise<GraphValidationResult<GraphEntityIdentityNormalization>> {
  const cache = new Map<string, GraphValidationResult<GraphEntityIdentityNormalization>>();
  const { scopeKeyFor } = createIdentityScopeKeying();
  return async (input) => {
    const key = identityCacheKey(input, scopeKeyFor(input.scope as object));
    const hit = cache.get(key);
    if (hit) return hit;
    const resolved = digestPort.digestSync
      ? resolveGraphEntityIdentitySync(input, digestPort)
      : await resolveGraphEntityIdentity(input, digestPort);
    cache.set(key, resolved);
    return resolved;
  };
}

/** Sync memoized resolver for bulk symbol admission on the Node product path. */
export function createMemoizedSyncIdentityResolver(
  digestPort: GraphDigestPort
): (input: GraphEntityIdentityInput) => GraphValidationResult<GraphEntityIdentityNormalization> {
  if (!digestPort.digestSync) {
    throw new Error('createMemoizedSyncIdentityResolver requires digestSync');
  }
  const cache = new Map<string, GraphValidationResult<GraphEntityIdentityNormalization>>();
  const { scopeKeyFor } = createIdentityScopeKeying();
  return (input) => {
    const key = identityCacheKey(input, scopeKeyFor(input.scope as object));
    const hit = cache.get(key);
    if (hit) return hit;
    const resolved = resolveGraphEntityIdentitySync(input, digestPort);
    cache.set(key, resolved);
    return resolved;
  };
}

/**
 * Product-build resolver: memoize + admit references once with owned nested
 * scope. Generic {@link createMemoizedIdentityResolver} stays non-admitting so
 * external collect callers are never sealed in place.
 *
 * Async-only digest ports coalesce in-flight work per key so concurrent
 * identical requests share one hash/seal; rejection clears only that pending
 * entry so a later retry can run again.
 */
export function createProductOwnedMemoizedIdentityResolver(
  digestPort: GraphDigestPort
): (
  input: GraphEntityIdentityInput
) => Promise<GraphValidationResult<GraphEntityIdentityNormalization>> {
  const cache = new Map<string, GraphValidationResult<GraphEntityIdentityNormalization>>();
  const inflight = new Map<
    string,
    Promise<GraphValidationResult<GraphEntityIdentityNormalization>>
  >();
  const { scopeKeyFor } = createIdentityScopeKeying();
  return (input) => {
    const key = identityCacheKey(input, scopeKeyFor(input.scope as object));
    const hit = cache.get(key);
    if (hit) return Promise.resolve(hit);
    const pending = inflight.get(key);
    if (pending) return pending;

    let settle!: (value: GraphValidationResult<GraphEntityIdentityNormalization>) => void;
    let fail!: (error: unknown) => void;
    const work = new Promise<GraphValidationResult<GraphEntityIdentityNormalization>>(
      (resolve, reject) => {
        settle = resolve;
        fail = reject;
      }
    );
    inflight.set(key, work);

    void (async () => {
      try {
        const resolved = digestPort.digestSync
          ? resolveGraphEntityIdentitySync(input, digestPort)
          : await resolveGraphEntityIdentity(input, digestPort);
        const owned = admitProductOwnedIdentityResult(resolved);
        cache.set(key, owned);
        settle(owned);
      } catch (error) {
        fail(error);
      } finally {
        if (inflight.get(key) === work) inflight.delete(key);
      }
    })();

    return work;
  };
}

/** Sync product-build counterpart of {@link createProductOwnedMemoizedIdentityResolver}. */
export function createProductOwnedMemoizedSyncIdentityResolver(
  digestPort: GraphDigestPort
): (input: GraphEntityIdentityInput) => GraphValidationResult<GraphEntityIdentityNormalization> {
  if (!digestPort.digestSync) {
    throw new Error('createProductOwnedMemoizedSyncIdentityResolver requires digestSync');
  }
  const cache = new Map<string, GraphValidationResult<GraphEntityIdentityNormalization>>();
  const { scopeKeyFor } = createIdentityScopeKeying();
  return (input) => {
    const key = identityCacheKey(input, scopeKeyFor(input.scope as object));
    const hit = cache.get(key);
    if (hit) return hit;
    const resolved = resolveGraphEntityIdentitySync(input, digestPort);
    const owned = admitProductOwnedIdentityResult(resolved);
    cache.set(key, owned);
    return owned;
  };
}

async function sha256Hex(digestPort: GraphDigestPort, bytes: Uint8Array): Promise<string> {
  return digestPort.digestSync ? digestPort.digestSync(bytes) : digestPort.digest(bytes);
}

/** Product identity control: all normalization and SHA computation is Rust-owned. */
export function createProductOwnedNativeIdentityResolver(
  native: Pick<GraphNativePort, 'resolveIdentityBatch'>
) {
  if (!native.resolveIdentityBatch) throw new Error('native-identity-unavailable');
  type Result = GraphValidationResult<GraphEntityIdentityNormalization>;
  const cache = new Map<string, Result>();
  const { scopeKeyFor } = createIdentityScopeKeying();
  const ownedScopes = new WeakMap<object, GraphEntityIdentityInput['scope']>();
  const counts = {
    nativeUniqueInputs: 0,
    nativeConsumers: 0,
    rejectedConsumers: 0,
    typescriptFallbackConsumers: 0,
    batchCalls: 0,
    cacheHits: 0,
  };
  const capture = (input: GraphEntityIdentityInput): GraphEntityIdentityInput => {
    let scope = ownedScopes.get(input.scope as object);
    if (!scope) {
      scope = sealProductOwnedGraphFact(ownProductNestedValue(input.scope));
      ownedScopes.set(input.scope as object, scope);
      ownedScopes.set(scope as object, scope);
    }
    return {
      namespace: input.namespace,
      kind: input.kind,
      relativeLocator: input.relativeLocator,
      caseSensitivity: input.caseSensitivity,
      scope,
    };
  };
  const keyFor = (input: GraphEntityIdentityInput) =>
    identityCacheKey(input, scopeKeyFor(input.scope as object));
  const lookup = (input: GraphEntityIdentityInput) => {
    const scope = ownedScopes.get(input.scope as object);
    if (!scope) return undefined;
    const result = cache.get(keyFor({ ...input, scope }));
    if (result) {
      counts.cacheHits++;
      if (result.accepted) counts.nativeConsumers++;
      else counts.rejectedConsumers++;
    }
    return result;
  };
  const resolveNow = (inputs: readonly GraphEntityIdentityInput[]): Result[] => {
    const out: Result[] = [];
    const pending: { input: GraphEntityIdentityInput; key: string; indexes: number[] }[] = [];
    const keys = new Map<string, number>();
    for (const [i, input] of inputs.entries()) {
      const key = keyFor(input),
        hit = cache.get(key);
      if (hit) {
        out[i] = hit;
        counts.cacheHits++;
        if (hit.accepted) counts.nativeConsumers++;
        else counts.rejectedConsumers++;
        continue;
      }
      // UTF-8 cannot represent lone surrogates. Reject at the wire boundary;
      // never silently substitute characters or execute a TS semantic fallback.
      if (
        [input.namespace, input.kind, input.relativeLocator].some((s) => /[\uD800-\uDFFF]/u.test(s))
      ) {
        out[i] = IDENTITY_INPUT_INVALID;
        counts.rejectedConsumers++;
        continue;
      }
      const existing = keys.get(key);
      if (existing !== undefined) pending[existing]!.indexes.push(i);
      else {
        keys.set(key, pending.length);
        pending.push({ input, key, indexes: [i] });
      }
    }
    for (let start = 0; start < pending.length; start += NATIVE_IDENTITY_CHUNK) {
      const chunk = pending.slice(start, start + NATIVE_IDENTITY_CHUNK);
      const reply = native.resolveIdentityBatch!(
        packNativeIdentityBatch(chunk.map((e) => e.input))
      );
      counts.batchCalls++;
      if (reply.status !== 'complete' || !reply.bytes)
        throw new Error(reply.rejectionCode ?? 'native-identity-failed');
      const rows = decodeNativeIdentityBatch(reply.bytes, chunk.length);
      // Validate the entire response before publishing any result from this chunk.
      if (rows.some((r) => r.status === 'unsupported'))
        throw new Error('native-identity-unsupported');
      for (const [i, row] of rows.entries()) {
        const entry = chunk[i]!;
        const result: Result =
          row.status === 'accepted'
            ? admitProductOwnedIdentityResult({
                accepted: true,
                value: {
                  normalizedLocator: row.normalizedLocator,
                  reference: {
                    id: row.id,
                    identityScheme: GRAPH_IDENTITY_SCHEME,
                    kind: row.kind,
                    scope: entry.input.scope,
                  },
                },
                issues: [],
              })
            : IDENTITY_INPUT_INVALID;
        if (result.accepted) {
          counts.nativeUniqueInputs++;
          counts.nativeConsumers += entry.indexes.length;
        } else counts.rejectedConsumers += entry.indexes.length;
        cache.set(entry.key, result);
        for (const index of entry.indexes) out[index] = result;
      }
    }
    return out;
  };
  let queued: {
    input: GraphEntityIdentityInput;
    resolve: (result: Result) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const resolveScalar = (input: GraphEntityIdentityInput): Promise<Result> => {
    const hit = lookup(input);
    if (hit) return Promise.resolve(hit);
    const owned = capture(input);
    return new Promise((resolve, reject) => {
      queued.push({ input: owned, resolve, reject });
      if (queued.length !== 1) return;
      queueMicrotask(() => {
        const current = queued;
        queued = [];
        try {
          const results = resolveNow(current.map((e) => e.input));
          current.forEach((e, i) => e.resolve(results[i]!));
        } catch (error) {
          for (const entry of current) entry.reject(error);
        }
      });
    });
  };
  return {
    stats: () => ({ ...counts }),
    lookup,
    resolveScalar,
    resolveSync: (input: GraphEntityIdentityInput) => resolveNow([capture(input)])[0]!,
    resolve: async (inputs: readonly GraphEntityIdentityInput[]) => resolveNow(inputs.map(capture)),
  };
}

export async function resolveGraphEntityIdentity(
  input: GraphEntityIdentityInput,
  digestPort: GraphDigestPort
): Promise<GraphValidationResult<GraphEntityIdentityNormalization>> {
  const parts = admitLocatorParts(input);
  if (!parts.accepted) return parts as GraphValidationResult<GraphEntityIdentityNormalization>;
  const digest = await sha256Hex(
    digestPort,
    textEncoder.encode(`${parts.value.namespace}\0${parts.value.kind}\0${parts.value.locator}`)
  );
  return finalizeIdentityFromParts(parts.value, digest);
}
