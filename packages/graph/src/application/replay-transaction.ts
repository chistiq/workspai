import type { GraphCompositionRequest } from './composition-types.js';
import { createHash } from 'node:crypto';

export type ReplayObservationState = {
  readonly inputDigest: string;
  readonly stabilityDigest: string;
  readonly times: ReadonlyMap<string, { readonly time: string; readonly origin: string }>;
};

export interface ReplayStateMaps {
  residentDigests: Map<string, string>;
  residentFingerprints: Map<string, string>;
  scopeGenerationDigests: Map<string, string>;
  scopeMembers: Map<string, Set<string>>;
  observations: Map<string, ReplayObservationState>;
  contentEvaluatedAt: string;
}

export interface ReplayBuildDraft extends ReplayStateMaps {
  prepared: boolean;
}

export interface ReplayPendingMember {
  digest: string;
  partitionId: string;
}

function cloneObservation(value: ReplayObservationState): ReplayObservationState {
  return {
    inputDigest: value.inputDigest,
    stabilityDigest: value.stabilityDigest,
    times: new Map(value.times),
  };
}

export function emptyReplayStateMaps(): ReplayStateMaps {
  return {
    residentDigests: new Map(),
    residentFingerprints: new Map(),
    scopeGenerationDigests: new Map(),
    scopeMembers: new Map(),
    observations: new Map(),
    contentEvaluatedAt: '',
  };
}

function cloneReplayState(source: ReplayStateMaps): ReplayStateMaps {
  const observations = new Map<string, ReplayObservationState>();
  for (const [key, value] of source.observations) {
    observations.set(key, cloneObservation(value));
  }
  return {
    residentDigests: new Map(source.residentDigests),
    residentFingerprints: new Map(source.residentFingerprints),
    scopeGenerationDigests: new Map(source.scopeGenerationDigests),
    scopeMembers: new Map(
      [...source.scopeMembers].map(([scope, members]) => [scope, new Set(members)])
    ),
    observations,
    contentEvaluatedAt: source.contentEvaluatedAt,
  };
}

function replaceCommittedWithDraft(committed: ReplayStateMaps, draft: ReplayBuildDraft): void {
  const next = cloneReplayState(draft);
  committed.residentDigests = next.residentDigests;
  committed.residentFingerprints = next.residentFingerprints;
  committed.scopeGenerationDigests = next.scopeGenerationDigests;
  committed.scopeMembers = next.scopeMembers;
  committed.observations = next.observations;
  committed.contentEvaluatedAt = next.contentEvaluatedAt;
}

export function restoreReplayStateMaps(
  session: {
    residentDigests: Map<string, string>;
    residentFingerprints: Map<string, string>;
    scopeGenerationDigests: Map<string, string>;
    scopeMembers?: Map<string, Set<string>>;
    observations: Map<string, ReplayObservationState>;
    contentEvaluatedAt: string;
    pendingGenerationMembers: Map<string, unknown>;
    activeGenerationScope: string | undefined;
    activeGenerationId: string | undefined;
  },
  source: ReplayStateMaps
): void {
  session.residentDigests.clear();
  session.residentFingerprints.clear();
  session.scopeGenerationDigests.clear();
  session.scopeMembers?.clear();
  session.observations.clear();
  for (const [key, value] of source.residentDigests) session.residentDigests.set(key, value);
  for (const [key, value] of source.residentFingerprints) {
    session.residentFingerprints.set(key, value);
  }
  for (const [key, value] of source.scopeGenerationDigests) {
    session.scopeGenerationDigests.set(key, value);
  }
  for (const [key, value] of source.observations) {
    session.observations.set(key, cloneObservation(value));
  }
  for (const [scope, members] of source.scopeMembers)
    session.scopeMembers?.set(scope, new Set(members));
  session.contentEvaluatedAt = source.contentEvaluatedAt;
  session.pendingGenerationMembers.clear();
  session.activeGenerationScope = undefined;
  session.activeGenerationId = undefined;
}

export function snapshotReplayStateMaps(source: {
  readonly residentDigests: Map<string, string>;
  readonly residentFingerprints: Map<string, string>;
  readonly scopeGenerationDigests: Map<string, string>;
  readonly scopeMembers?: Map<string, Set<string>>;
  readonly observations: Map<string, ReplayObservationState>;
  readonly contentEvaluatedAt: string;
}): ReplayStateMaps {
  const observations = new Map<string, ReplayObservationState>();
  for (const [key, value] of source.observations) {
    observations.set(key, cloneObservation(value));
  }
  return {
    residentDigests: new Map(source.residentDigests),
    residentFingerprints: new Map(source.residentFingerprints),
    scopeGenerationDigests: new Map(source.scopeGenerationDigests),
    scopeMembers: new Map(
      [...(source.scopeMembers ?? [])].map(([scope, members]) => [scope, new Set(members)])
    ),
    observations,
    contentEvaluatedAt: source.contentEvaluatedAt,
  };
}

export function scopeGenerationDigestFromMembers(
  members: ReadonlyArray<{ readonly partitionId: string; readonly digest: string }>
): string {
  const ordered = [...members].sort((left, right) =>
    left.partitionId < right.partitionId ? -1 : left.partitionId > right.partitionId ? 1 : 0
  );
  const hasher = createHash('sha256');
  for (const member of ordered) {
    hasher.update(member.partitionId);
    hasher.update('\0');
    hasher.update(Buffer.from(member.digest, 'hex'));
    hasher.update('\0');
  }
  return hasher.digest('hex');
}

/**
 * Committed graph metadata plus an optional open build draft during journal replay.
 * Incomplete drafts never merge into committed until BUILD_FINALIZE or legacy COMMIT.
 */
export class ReplayTransactionController {
  readonly committed: ReplayStateMaps = emptyReplayStateMaps();
  private draft: ReplayBuildDraft | undefined;
  private pendingGenerationMembers = new Map<string, ReplayPendingMember>();
  activeGenerationScope: string | undefined;

  hasOpenDraft(): boolean {
    return this.draft !== undefined;
  }

  openDraft(): void {
    this.draft = { ...cloneReplayState(this.committed), prepared: false };
    this.pendingGenerationMembers.clear();
    this.activeGenerationScope = undefined;
  }

  discardDraft(): void {
    this.draft = undefined;
    this.pendingGenerationMembers.clear();
    this.activeGenerationScope = undefined;
  }

  commitDraft(): void {
    if (!this.draft) return;
    replaceCommittedWithDraft(this.committed, this.draft);
    this.discardDraft();
  }

  ensureDraftForInBuildMutation(): ReplayBuildDraft {
    if (!this.draft) this.openDraft();
    return this.draft!;
  }

  mutationTarget(requireDraft = false): ReplayStateMaps {
    if (this.draft) return this.draft;
    if (requireDraft) throw new Error('journal-replay-draft');
    return this.committed;
  }

  markPrepared(): void {
    // Legacy sessions may emit UPSERT/FINGERPRINT before their first explicit
    // BUILD_BEGIN. Preserve their historical immediate state, then create a
    // no-op draft so PREPARE/FINALIZE still forms a replay boundary.
    if (!this.draft) this.openDraft();
    this.draft!.prepared = true;
  }

  setPendingMember(partitionId: string, digest: string): void {
    this.pendingGenerationMembers.set(partitionId, { partitionId, digest });
  }

  clearPendingGeneration(): void {
    this.pendingGenerationMembers.clear();
    this.activeGenerationScope = undefined;
  }

  applyBuildMembership(
    scopes: ReadonlyArray<{
      readonly scopeKey: string;
      readonly members: ReadonlyArray<{ readonly partitionId: string; readonly digest: string }>;
    }>
  ): void {
    const target = this.ensureDraftForInBuildMutation();
    for (const scope of scopes) {
      const ordered = [...scope.members].sort((left, right) =>
        left.partitionId.localeCompare(right.partitionId)
      );
      for (const member of ordered) {
        const pending = this.pendingGenerationMembers.get(member.partitionId);
        if (pending && pending.digest !== member.digest) {
          throw new Error('journal-corrupt');
        }
        target.residentDigests.set(member.partitionId, member.digest);
      }
      const nextMembers = new Set(ordered.map((member) => member.partitionId));
      const previousMembers = target.scopeMembers.get(scope.scopeKey) ?? new Set<string>();
      for (const stale of previousMembers) {
        if (!nextMembers.has(stale)) this.removePartitionFrom(target, stale);
      }
      target.scopeMembers.set(scope.scopeKey, nextMembers);
      target.scopeGenerationDigests.set(scope.scopeKey, scopeGenerationDigestFromMembers(ordered));
    }
    this.pendingGenerationMembers.clear();
    this.activeGenerationScope = undefined;
  }

  applyGenerationCommit(
    scopeKey: string | undefined,
    declaredMembers: ReadonlyArray<ReplayPendingMember> = []
  ): void {
    const target = this.ensureDraftForInBuildMutation();
    const committedMembers =
      declaredMembers.length > 0
        ? [...declaredMembers]
        : [...this.pendingGenerationMembers.values()];
    for (const member of committedMembers) {
      const pending = this.pendingGenerationMembers.get(member.partitionId);
      if (pending && pending.digest !== member.digest) throw new Error('journal-corrupt');
      if (!pending && !target.residentDigests.has(member.partitionId)) {
        throw new Error('journal-corrupt');
      }
      target.residentDigests.set(member.partitionId, member.digest);
    }
    if (scopeKey) {
      const nextMembers = new Set(committedMembers.map((member) => member.partitionId));
      const previousMembers = target.scopeMembers.get(scopeKey) ?? new Set<string>();
      for (const stale of previousMembers) {
        if (!nextMembers.has(stale)) this.removePartitionFrom(target, stale);
      }
      target.scopeMembers.set(scopeKey, nextMembers);
      target.scopeGenerationDigests.set(
        scopeKey,
        scopeGenerationDigestFromMembers(committedMembers)
      );
    }
    this.clearPendingGeneration();
  }

  removePartition(partitionId: string): void {
    this.removePartitionFrom(this.mutationTarget(), partitionId);
  }

  private removePartitionFrom(target: ReplayStateMaps, partitionId: string): void {
    target.residentDigests.delete(partitionId);
    target.residentFingerprints.delete(partitionId);
    target.observations.delete(partitionId);
    for (const [scope, members] of target.scopeMembers) {
      if (!members.delete(partitionId)) continue;
      target.scopeGenerationDigests.set(
        scope,
        scopeGenerationDigestFromMembers(
          [...members].flatMap((id) => {
            const digest = target.residentDigests.get(id);
            return digest ? [{ partitionId: id, digest }] : [];
          })
        )
      );
    }
  }

  publishToSession(session: {
    residentDigests: Map<string, string>;
    residentFingerprints: Map<string, string>;
    scopeGenerationDigests: Map<string, string>;
    scopeMembers?: Map<string, Set<string>>;
    observations: Map<string, ReplayObservationState>;
    contentEvaluatedAt: string;
    pendingGenerationMembers: Map<string, unknown>;
    activeGenerationScope: string | undefined;
    activeGenerationId: string | undefined;
  }): void {
    session.residentDigests.clear();
    session.residentFingerprints.clear();
    session.scopeGenerationDigests.clear();
    session.scopeMembers?.clear();
    session.observations.clear();
    for (const [key, value] of this.committed.residentDigests) {
      session.residentDigests.set(key, value);
    }
    for (const [key, value] of this.committed.residentFingerprints) {
      session.residentFingerprints.set(key, value);
    }
    for (const [key, value] of this.committed.scopeGenerationDigests) {
      session.scopeGenerationDigests.set(key, value);
    }
    for (const [key, value] of this.committed.observations) {
      session.observations.set(key, cloneObservation(value));
    }
    for (const [scope, members] of this.committed.scopeMembers)
      session.scopeMembers?.set(scope, new Set(members));
    session.contentEvaluatedAt = this.committed.contentEvaluatedAt;
    session.pendingGenerationMembers.clear();
    session.activeGenerationScope = undefined;
    session.activeGenerationId = undefined;
  }
}

/** Partition ids touched by a source batch (for compaction bookkeeping). */
export function partitionIdsForSource(
  source: GraphCompositionRequest['sources'][number],
  residentPartitionId: (source: GraphCompositionRequest['sources'][number]) => string
): readonly string[] {
  return [residentPartitionId(source)];
}
