import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { projectRepositoryRoutesCompactNative } from '../../src/providers/repository-routes-compact-native.js';
import type { GraphNativeSourceFileCompactResult } from '../../src/ports/index.js';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { sourcePipelineOutputCapacity } from '../../src/adapters/node/source-pipeline-allocation.js';
import {
  packSourcePipelinePut,
  packSourcePipelineBind,
  packSourcePipelineFinalize,
  packSourcePipelineProject,
} from '../../src/providers/source-pipeline-native.js';

describe('retained source pipeline transport allocation', () => {
  it('allocates no output for valid control headers, preserving non-control and malformed plans', () => {
    const put = packSourcePipelinePut(1, 'a'.repeat(64), 'node', '//'.repeat(600_000));
    expect(sourcePipelineOutputCapacity(put)).toBe(0);
    expect(sourcePipelineOutputCapacity(packSourcePipelineFinalize(1))).toBe(0);
    expect(sourcePipelineOutputCapacity(packSourcePipelineProject(1, 'src/a.ts'))).toBe(65_536);
    const subarray = new Uint8Array(put.length + 7);
    subarray.set(put, 7);
    expect(sourcePipelineOutputCapacity(subarray.subarray(7))).toBe(0);
    const malformed = put.slice();
    malformed[4] = 99;
    expect(sourcePipelineOutputCapacity(malformed)).toBeGreaterThan(0);
    expect(sourcePipelineOutputCapacity(new Uint8Array(2))).toBe(65_536);
  });

  it('executes actual WASM controls with zero output allocation and rejects malformed requests', async () => {
    const native = (await loadNodeBundledGraphNativePort())!;
    const handle = native.openSourcePipelineSession!();
    const source = 'export function run() {}\nrun();\n';
    const digest = createHash('sha256').update(source).digest('hex');
    try {
      const controls = [
        packSourcePipelinePut(handle, digest, 'node', source),
        packSourcePipelineBind(handle, 'src/a.ts', {
          contentDigestHex: digest,
          language: 'node',
          scope: { kind: 'project', projectIds: ['alloc'] },
          providerId: 'test',
          providerVersion: '1',
          inputIndex: 0,
          digestAlgorithm: 'sha256',
          digestValue: digest,
          inputDigest: { algorithm: 'sha256', value: digest },
        }),
        packSourcePipelineFinalize(handle),
      ];
      for (const request of controls) {
        const phases: string[] = [];
        const result = native.sourcePipelineCommand!(request, (phase) => phases.push(phase));
        expect(result.status).toBe('complete');
        expect(result.bytes).toHaveLength(0);
        expect(result.sourcePipelineMetrics).toEqual({
          requestBytes: request.length,
          outputAllocationBytes: 0,
          responseCopyBytes: 0,
          outputRetryCount: 0,
        });
        expect(phases).toEqual(['allocate', 'execute', 'copy']);
      }
      const projected = native.sourcePipelineCommand!(
        packSourcePipelineProject(handle, 'src/a.ts')
      );
      expect(projected.status).toBe('complete');
      expect(projected.sourcePipelineMetrics!.outputAllocationBytes).toBeGreaterThan(0);
      expect(projected.sourcePipelineMetrics!.responseCopyBytes).toBe(projected.bytes!.length);
      const invalid = packSourcePipelineFinalize(handle).slice(0, 12);
      expect(native.sourcePipelineCommand!(invalid).status).toBe('rejected');
    } finally {
      native.releaseSourcePipelineSession!(handle);
    }
  });
  it('bounds initial route output independently of source size and copies oversized output once', async () => {
    const native = (await loadNodeBundledGraphNativePort())!;
    const phases: string[] = [];
    let metrics: GraphNativeSourceFileCompactResult['sourcePipelineMetrics'];
    const port = {
      sourcePipelineCommand(
        request: Uint8Array,
        notePhase?: (phase: 'allocate' | 'execute' | 'copy') => void
      ) {
        const result = native.sourcePipelineCommand!(request, notePhase);
        metrics = result.sourcePipelineMetrics;
        return result;
      },
    };
    const project = (source: string) =>
      projectRepositoryRoutesCompactNative(
        port,
        {
          source,
          extension: '.ts',
          input: {
            locator: 'src/routes.ts',
            byteLength: Buffer.byteLength(source),
            mediaType: 'text/plain',
            digest: {
              algorithm: 'sha256',
              value: createHash('sha256').update(source).digest('hex'),
            },
          },
          scope: { kind: 'project', projectIds: ['alloc'] },
          providerId: 'test',
          providerVersion: '1',
          inputIndex: 0,
          remaining: 1000,
        },
        (phase) => phases.push(phase)
      );
    expect(project('// ' + 'x'.repeat(1_000_000)).factCount).toBe(0);
    expect(phases).toEqual(['pack', 'allocate', 'execute', 'copy', 'decode']);
    phases.length = 0;
    expect(metrics!.requestBytes).toBeGreaterThan(1_000_000);
    expect(metrics!.outputAllocationBytes).toBe(65_536);
    expect(metrics!.outputRetryCount).toBe(0);
    const source =
      "import express from 'express'; const app = express();\n" +
      Array.from({ length: 256 }, (_, index) => `app.get('/route-${index}', handler);`).join('\n');
    expect(project(source).factCount).toBe(256);
    expect(phases).toEqual(['pack', 'allocate', 'execute', 'copy', 'decode']);
    expect(metrics!.responseCopyBytes).toBeGreaterThan(65_536);
    expect(metrics!.outputRetryCount).toBe(1);
    expect(metrics!.outputAllocationBytes).toBe(65_536 + metrics!.responseCopyBytes);
  });
});
