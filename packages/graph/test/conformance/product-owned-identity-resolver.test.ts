import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  createMemoizedIdentityResolver,
  createMemoizedSyncIdentityResolver,
  createProductOwnedMemoizedIdentityResolver,
  createProductOwnedMemoizedSyncIdentityResolver,
} from '../../src/conformance/identity.js';
import { isGraphFactAdmitted } from '../../src/domain/admitted-graph-facts.js';
import { createObservedEdgeFact } from '../../src/providers/observed-edge-fact.js';
import type { GraphDigestPort } from '../../src/ports/index.js';
import type { GraphEntityIdentityInput, GraphScope } from '../../src/contracts/index.js';

function sha256DigestPort(): GraphDigestPort {
  const digestSync = (input: Uint8Array): string =>
    createHash('sha256').update(input).digest('hex');
  return {
    algorithm: 'sha256',
    digest: async (input) => digestSync(input),
    digestSync,
  };
}

/** Async-only digest port — exercises the await branch (no digestSync). */
function asyncOnlyDigestPort(options?: {
  readonly defer?: boolean;
  readonly failTimes?: number;
}): GraphDigestPort & {
  readonly digestCalls: () => number;
  readonly releaseAll: () => void;
} {
  let digestCalls = 0;
  let remainingFailures = options?.failTimes ?? 0;
  const waiters: Array<() => void> = [];
  return {
    algorithm: 'sha256',
    digestCalls: () => digestCalls,
    releaseAll: () => {
      for (const release of waiters.splice(0)) release();
    },
    digest: async (input) => {
      digestCalls += 1;
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error('digest-transient-failure');
      }
      if (options?.defer) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      return createHash('sha256').update(input).digest('hex');
    },
  };
}

function mutableProjectScope(): Extract<GraphScope, { readonly kind: 'project' }> {
  return { kind: 'project', projectIds: ['fixture-project'] };
}

function symbolInput(scope: GraphScope, locator = 'a.ts:function:run'): GraphEntityIdentityInput {
  return {
    namespace: 'workspai',
    kind: 'symbol',
    relativeLocator: locator,
    caseSensitivity: 'sensitive',
    scope,
  };
}

describe('product-owned identity resolver', () => {
  it('seals sync references once and reuses the same admitted identity', () => {
    const scope = mutableProjectScope();
    const resolve = createProductOwnedMemoizedSyncIdentityResolver(sha256DigestPort());
    const first = resolve(symbolInput(scope));
    const second = resolve(symbolInput(scope));
    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    if (!first.accepted || !second.accepted) return;
    expect(second.value.reference).toBe(first.value.reference);
    expect(isGraphFactAdmitted(first.value.reference)).toBe(true);
    expect(Object.isFrozen(first.value.reference)).toBe(true);
    expect(Object.isFrozen(scope)).toBe(false);
    expect(() => {
      scope.projectIds.push('extra');
    }).not.toThrow();
    expect(first.value.reference.scope).not.toBe(scope);
    if (first.value.reference.scope.kind === 'project') {
      expect(first.value.reference.scope.projectIds).toEqual(['fixture-project']);
    }
  });

  it('seals async references with the same ownership rules as sync', async () => {
    const scope = mutableProjectScope();
    const resolve = createProductOwnedMemoizedIdentityResolver(sha256DigestPort());
    const first = await resolve(symbolInput(scope, 'b.ts:function:run'));
    const second = await resolve(symbolInput(scope, 'b.ts:function:run'));
    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    if (!first.accepted || !second.accepted) return;
    expect(second.value).toBe(first.value);
    expect(isGraphFactAdmitted(first.value.reference)).toBe(true);
    expect(Object.isFrozen(scope)).toBe(false);
  });

  it('keeps generic memoized resolvers from admitting or freezing caller scope', async () => {
    const scope = mutableProjectScope();
    const asyncResolve = createMemoizedIdentityResolver(sha256DigestPort());
    const syncResolve = createMemoizedSyncIdentityResolver(sha256DigestPort());
    const asyncResult = await asyncResolve(symbolInput(scope, 'c.ts:function:run'));
    const syncResult = syncResolve(symbolInput(scope, 'd.ts:function:run'));
    expect(asyncResult.accepted).toBe(true);
    expect(syncResult.accepted).toBe(true);
    if (!asyncResult.accepted || !syncResult.accepted) return;
    expect(isGraphFactAdmitted(asyncResult.value.reference)).toBe(false);
    expect(isGraphFactAdmitted(syncResult.value.reference)).toBe(false);
    expect(asyncResult.value.reference.scope).toBe(scope);
    expect(syncResult.value.reference.scope).toBe(scope);
    expect(Object.isFrozen(scope)).toBe(false);
    expect(() => {
      scope.projectIds.push('generic-extra');
    }).not.toThrow();
  });

  it('lets createObservedEdgeFact reuse admitted resolver references without re-cloning', () => {
    const scope = mutableProjectScope();
    const resolve = createProductOwnedMemoizedSyncIdentityResolver(sha256DigestPort());
    const file = resolve({
      namespace: 'workspai',
      kind: 'file',
      relativeLocator: 'reuse.ts',
      caseSensitivity: 'sensitive',
      scope,
    });
    const symbol = resolve(symbolInput(scope, 'reuse.ts:function:main'));
    expect(file.accepted).toBe(true);
    expect(symbol.accepted).toBe(true);
    if (!file.accepted || !symbol.accepted) return;

    const source = {
      locator: 'reuse.ts',
      mediaType: 'text/typescript',
      byteLength: 1,
      digest: { algorithm: 'sha256' as const, value: 'e'.repeat(64) },
    };
    const first = createObservedEdgeFact({
      factId: 'fact:reuse:1',
      factType: 'source.declaration',
      subject: file.value.reference,
      predicate: 'defines',
      object: symbol.value.reference,
      request: {
        scope: file.value.reference.scope,
        inputs: [source],
        observedAt: '2026-10-02T00:00:00.000Z',
        resolveIdentity: async () => ({ accepted: false, issues: [] }),
        readInput: async () => new Uint8Array(),
      },
      source,
      provider: { id: 'workspai.graph.provider.source-declarations', version: '0.0.0-test' },
      evidenceId: 'evidence:reuse',
      sourceKind: 'source-file',
      derivation: 'extracted',
      authority: 'observed',
      confidence: 0.7,
    });
    const second = createObservedEdgeFact({
      factId: 'fact:reuse:2',
      factType: 'source.declaration',
      subject: file.value.reference,
      predicate: 'defines',
      object: symbol.value.reference,
      request: {
        scope: file.value.reference.scope,
        inputs: [source],
        observedAt: '2026-10-02T00:00:00.000Z',
        resolveIdentity: async () => ({ accepted: false, issues: [] }),
        readInput: async () => new Uint8Array(),
      },
      source,
      provider: { id: 'workspai.graph.provider.source-declarations', version: '0.0.0-test' },
      evidenceId: 'evidence:reuse',
      sourceKind: 'source-file',
      derivation: 'extracted',
      authority: 'observed',
      confidence: 0.7,
    });
    expect(first.subject).toBe(file.value.reference);
    expect(first.object).toBe(symbol.value.reference);
    expect(second.subject).toBe(file.value.reference);
    expect(second.object).toBe(symbol.value.reference);
    expect(first.scope).toBe(file.value.reference.scope);
  });

  it('isolates product resolver caches across resolver instances', () => {
    const scope = mutableProjectScope();
    const a = createProductOwnedMemoizedSyncIdentityResolver(sha256DigestPort());
    const b = createProductOwnedMemoizedSyncIdentityResolver(sha256DigestPort());
    const left = a(symbolInput(scope, 'iso.ts:function:run'));
    const right = b(symbolInput(scope, 'iso.ts:function:run'));
    expect(left.accepted).toBe(true);
    expect(right.accepted).toBe(true);
    if (!left.accepted || !right.accepted) return;
    expect(left.value.reference).not.toBe(right.value.reference);
    expect(left.value.reference.id).toBe(right.value.reference.id);
    expect(isGraphFactAdmitted(left.value.reference)).toBe(true);
    expect(isGraphFactAdmitted(right.value.reference)).toBe(true);
  });

  it('coalesces concurrent async-only resolves for the same key', async () => {
    const scope = mutableProjectScope();
    const port = asyncOnlyDigestPort({ defer: true });
    const resolve = createProductOwnedMemoizedIdentityResolver(port);
    const input = symbolInput(scope, 'concurrent.ts:function:run');

    const firstPromise = resolve(input);
    const secondPromise = resolve(input);
    // Both are waiting on the same deferred digest before any settle.
    expect(port.digestCalls()).toBe(1);
    port.releaseAll();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    if (!first.accepted || !second.accepted) return;
    expect(second.value.reference).toBe(first.value.reference);
    expect(isGraphFactAdmitted(first.value.reference)).toBe(true);
    expect(port.digestCalls()).toBe(1);
    expect(Object.isFrozen(scope)).toBe(false);
  });

  it('retries after an async-only digest failure once the in-flight entry clears', async () => {
    const scope = mutableProjectScope();
    const port = asyncOnlyDigestPort({ failTimes: 1 });
    const resolve = createProductOwnedMemoizedIdentityResolver(port);
    const input = symbolInput(scope, 'retry.ts:function:run');

    await expect(resolve(input)).rejects.toThrow('digest-transient-failure');
    expect(port.digestCalls()).toBe(1);

    const recovered = await resolve(input);
    expect(recovered.accepted).toBe(true);
    if (!recovered.accepted) return;
    expect(isGraphFactAdmitted(recovered.value.reference)).toBe(true);
    expect(port.digestCalls()).toBe(2);

    const cached = await resolve(input);
    expect(cached.accepted).toBe(true);
    if (!cached.accepted) return;
    expect(cached.value.reference).toBe(recovered.value.reference);
    expect(port.digestCalls()).toBe(2);
  });
});
