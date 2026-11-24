import { expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import {
  projectInfrastructureNative,
  projectKubernetesTopologyNative,
  projectCiWorkflowNative,
} from '../../src/providers/structured-documents-native.js';
import type { GraphNativePort } from '../../src/ports/index.js';
const context = {
  locator: 'Dockerfile',
  scope: { kind: 'project', projectIds: ['wire'] },
  providerId: 'test',
  providerVersion: '1',
  digest: { algorithm: 'sha256', value: 'ab'.repeat(32) },
  inputDigest: { algorithm: 'sha256', value: 'ab'.repeat(32) },
  inputIndex: 0,
  remaining: 20,
};
it('rejects truncated, trailing and forged projection counts and malformed CI plans', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native?.sourcePipelineCommand) throw new Error('bundled native required');
  for (const fixture of [
    {
      project: projectInfrastructureNative,
      source: 'FROM node:24',
      locator: 'Dockerfile',
      op: 37,
      countOffset: 4,
    },
    {
      project: projectKubernetesTopologyNative,
      source: 'apiVersion: v1\nkind: Service\nmetadata: {name: app}',
      locator: 'k8s/service.yml',
      op: 35,
      countOffset: 8,
    },
    {
      project: projectCiWorkflowNative,
      source: 'jobs: {test: {}}',
      locator: '.github/workflows/ci.yml',
      op: 36,
      countOffset: 4,
    },
  ]) {
    let wire: Uint8Array | undefined;
    const record = {
      ...native,
      sourcePipelineCommand: (request: Uint8Array) => {
        const result = native.sourcePipelineCommand!(request);
        if (
          new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(
            8,
            true
          ) === fixture.op
        )
          wire = result.bytes;
        return result;
      },
    } as GraphNativePort;
    const bytes = Buffer.from(fixture.source);
    const c = { ...context, locator: fixture.locator };
    fixture.project(record, bytes, c);
    if (!wire) throw new Error('wire capture required');
    const good = wire;
    const fake = (bad: Uint8Array) =>
      ({
        ...native,
        sourcePipelineCommand: (request: Uint8Array) => {
          if (
            new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(
              8,
              true
            ) !== fixture.op
          )
            return native.sourcePipelineCommand!(request);
          return { status: 'complete', bytes: bad };
        },
      }) as GraphNativePort;
    for (const length of [0, 4, 8, good.length - 1])
      expect(() => fixture.project(fake(good.subarray(0, length)), bytes, c)).toThrow();
    expect(() => fixture.project(fake(new Uint8Array([...good, 0])), bytes, c)).toThrow();
    const forged = good.slice();
    new DataView(forged.buffer).setUint32(fixture.countOffset, 0xffffffff, true);
    expect(() => fixture.project(fake(forged), bytes, c)).toThrow();
  }
  const command = vi.fn(() => ({ status: 'complete' as const, bytes: Buffer.from('CTD1') }));
  expect(() =>
    projectCiWorkflowNative(
      { ...native, sourcePipelineCommand: command },
      Buffer.from('jobs: {}'),
      context
    )
  ).toThrow('ci-plan-wire');
  command.mockClear();
  expect(() =>
    projectInfrastructureNative(
      { ...native, sourcePipelineCommand: command },
      new Uint8Array(4 * 1024 * 1024 + 1),
      context
    )
  ).toThrow('delivery-source-limit');
  expect(command).not.toHaveBeenCalled();
});
