import { describe, expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createIdentityObservingNativePort } from '../../src/conformance/native-identity-observer.js';
import {
  packNativeIdentityBatch,
  decodeNativeIdentityBatch,
} from '../../src/conformance/native-identity-batch.js';
import type { GraphNativePort } from '../../src/ports/index.js';

const empty = new Uint8Array([80, 73, 82, 49, 0, 0, 0, 0]);

describe('native identity evidence for CLI compatibility', () => {
  it('retains prototype methods and their native receiver', () => {
    class Native {
      sourcePipelineCommand() {
        expect(this).toBe(base);
        return { status: 'complete', bytes: empty };
      }
      traverseReachable() {
        expect(this).toBe(base);
        return { status: 'complete' };
      }
    }
    const base = new Native();
    const observed = createIdentityObservingNativePort(base as unknown as GraphNativePort, vi.fn());
    expect(observed.traverseReachable({} as never)).toEqual({ status: 'complete' });
  });
  it('observes actual native identities, including maximally expanded Unicode, without a TS digest', async () => {
    const base = await loadNodeBundledGraphNativePort();
    if (!base) throw new Error('bundled native required');
    const observations = new Map<string, string>();
    const native = createIdentityObservingNativePort(base, (id, rendered) =>
      observations.set(id, rendered)
    );
    const locator = '\u0800'.repeat(4096);
    const result = native.resolveIdentityBatch!(
      packNativeIdentityBatch([
        {
          namespace: 'workspai',
          kind: 'file',
          relativeLocator: locator,
          caseSensitivity: 'sensitive',
          scope: { kind: 'project', projectIds: ['native-observer'] },
        },
      ])
    );
    expect(result.status).toBe('complete');
    const row = decodeNativeIdentityBatch(result.bytes!, 1)[0]!;
    expect(row.status).toBe('accepted');
    if (row.status !== 'accepted') throw new Error('identity required');
    expect(observations.get(row.id)).toBe(`entity:workspai:file:${encodeURIComponent(locator)}`);
    const next = vi.fn();
    createIdentityObservingNativePort(base, next).releaseAllSourcePipelineSessions!();
    expect(next).not.toHaveBeenCalled();
  });

  it('drains after a failed native call and preserves method receiver', () => {
    let captures = 0;
    const base = {
      sourcePipelineCommand(this: unknown, bytes: Uint8Array) {
        expect(this).toBe(base);
        captures += bytes[16] === 0 ? 1 : -1;
        return { status: 'complete', bytes: empty };
      },
      releaseAllSourcePipelineSessions() {
        throw new Error('native-operation-failed');
      },
    } as unknown as GraphNativePort;
    const native = createIdentityObservingNativePort(base, vi.fn());
    expect(() => native.releaseAllSourcePipelineSessions!()).toThrow('native-operation-failed');
    expect(captures).toBe(0);
  });

  it('validates the full captured frame before exposing any entries', () => {
    const observe = vi.fn();
    const malformed = new Uint8Array([...empty, 99]);
    const base = {
      sourcePipelineCommand: vi
        .fn()
        .mockReturnValueOnce({ status: 'complete', bytes: empty })
        .mockReturnValueOnce({ status: 'complete', bytes: malformed }),
      releaseAllSourcePipelineSessions() {},
    } as unknown as GraphNativePort;
    expect(() =>
      createIdentityObservingNativePort(base, observe).releaseAllSourcePipelineSessions!()
    ).toThrow('native-identity-observation-trailing');
    expect(observe).not.toHaveBeenCalled();
  });
});
