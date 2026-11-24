import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';

import {
  scopeGenerationDigestFromMembers,
  snapshotReplayStateMaps,
  restoreReplayStateMaps,
  ReplayTransactionController,
} from '../../src/application/replay-transaction.js';

const digest = (byte: string) => byte.repeat(64);

describe('transactional replay state', () => {
  it('hashes multichunk membership in native byte order, independent of ICU punctuation ordering', () => {
    const members = [
      'partition:p:s1:l:a',
      'partition:p:s10:l:a',
      'partition:p:s2:l:a',
      'partition:p:l:a',
    ].map((partitionId, index) => ({ partitionId, digest: String(index + 1).repeat(64) }));
    const hash = createHash('sha256');
    for (const member of [...members].sort((a, b) =>
      Buffer.compare(Buffer.from(a.partitionId), Buffer.from(b.partitionId))
    )) {
      hash.update(member.partitionId);
      hash.update('\0');
      hash.update(Buffer.from(member.digest, 'hex'));
      hash.update('\0');
    }
    expect(scopeGenerationDigestFromMembers(members)).toBe(hash.digest('hex'));
    expect(scopeGenerationDigestFromMembers(members.reverse())).toBe(
      scopeGenerationDigestFromMembers(members)
    );
  });
  it('recomputes scope digests after removal including empty membership', () => {
    const replay = new ReplayTransactionController();
    replay.openDraft();
    replay.setPendingMember('partition:a', digest('a'));
    replay.setPendingMember('partition:b', digest('b'));
    replay.applyGenerationCommit('scope');
    replay.commitDraft();
    const snapshot = snapshotReplayStateMaps(replay.committed);
    replay.committed.scopeMembers.get('scope')?.delete('partition:a');
    expect(snapshot.scopeMembers.get('scope')?.has('partition:a')).toBe(true);
    const live = {
      ...replay.committed,
      pendingGenerationMembers: new Map<string, unknown>(),
      activeGenerationScope: undefined,
      activeGenerationId: undefined,
    };
    restoreReplayStateMaps(live, snapshot);
    expect(live.scopeMembers.get('scope')?.has('partition:a')).toBe(true);
    snapshot.scopeMembers.get('scope')?.clear();
    expect(live.scopeMembers.get('scope')?.size).toBe(2);
    replay.openDraft();
    replay.removePartition('partition:a');
    replay.commitDraft();
    expect(replay.committed.scopeGenerationDigests.get('scope')).toBe(
      scopeGenerationDigestFromMembers([{ partitionId: 'partition:b', digest: digest('b') }])
    );
    replay.openDraft();
    replay.removePartition('partition:b');
    replay.commitDraft();
    expect(replay.committed.scopeGenerationDigests.get('scope')).toBe(
      scopeGenerationDigestFromMembers([])
    );
    expect(replay.committed.scopeMembers.get('scope')?.size).toBe(0);
  });

  it('discards an incomplete build without changing committed state', () => {
    const replay = new ReplayTransactionController();
    replay.openDraft();
    replay.setPendingMember('partition:a', digest('a'));
    replay.applyBuildMembership([
      { scopeKey: 'scope', members: [{ partitionId: 'partition:a', digest: digest('a') }] },
    ]);
    replay.markPrepared();
    replay.commitDraft();

    replay.openDraft();
    replay.removePartition('partition:a');
    replay.setPendingMember('partition:b', digest('b'));
    replay.discardDraft();

    expect([...replay.committed.residentDigests]).toEqual([['partition:a', digest('a')]]);
  });

  it('removes stale members when a scope membership is replaced', () => {
    const replay = new ReplayTransactionController();
    replay.openDraft();
    replay.setPendingMember('partition:a', digest('a'));
    replay.setPendingMember('partition:b', digest('b'));
    replay.applyBuildMembership([
      {
        scopeKey: 'scope',
        members: [
          { partitionId: 'partition:a', digest: digest('a') },
          { partitionId: 'partition:b', digest: digest('b') },
        ],
      },
    ]);
    replay.commitDraft();

    replay.openDraft();
    replay.applyBuildMembership([
      { scopeKey: 'scope', members: [{ partitionId: 'partition:a', digest: digest('a') }] },
    ]);
    replay.commitDraft();

    expect([...replay.committed.residentDigests.keys()]).toEqual(['partition:a']);
    expect([...replay.committed.scopeMembers.get('scope')!]).toEqual(['partition:a']);
  });

  it('uses the full declared legacy membership while validating changed members', () => {
    const replay = new ReplayTransactionController();
    replay.openDraft();
    replay.setPendingMember('partition:a', digest('a'));
    replay.setPendingMember('partition:b', digest('b'));
    replay.applyGenerationCommit('scope');
    replay.commitDraft();

    replay.openDraft();
    replay.setPendingMember('partition:b', digest('c'));
    replay.applyGenerationCommit('scope', [
      { partitionId: 'partition:a', digest: digest('a') },
      { partitionId: 'partition:b', digest: digest('c') },
    ]);
    replay.commitDraft();

    expect(replay.committed.residentDigests.get('partition:a')).toBe(digest('a'));
    expect(replay.committed.residentDigests.get('partition:b')).toBe(digest('c'));
  });
});
