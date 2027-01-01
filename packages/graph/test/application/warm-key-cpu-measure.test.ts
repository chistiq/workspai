import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  encodeNativeCompactPartitionFacts,
  partitionCompactWarmKey,
  partitionFingerprintCompactV3,
} from '../../src/application/compact-native-partition.js';
import { requestForFacts } from './fixtures/replay-stream-fixture.js';

function scaleFacts(n: number) {
  const base = requestForFacts(1).sources[0]!;
  const template = base.batch.facts[0]!;
  const facts = Array.from({ length: n }, (_, i) => ({
    ...template,
    factId: `fact:${i}`,
    subject: { ...template.subject, id: `file:src/f${i}.ts` },
    object: { ...template.object, id: `module:m${i}` },
    evidence: template.evidence.map((e) => ({
      ...e,
      id: `evidence:${i}`,
      relativeLocator: `src/f${i}.ts`,
    })),
    partitionOwner: { locator: `src/f${i}.ts`, observationOrigin: 'build-clock' as const },
  }));
  return {
    ...base,
    batch: {
      ...base.batch,
      facts,
      inputs: facts.map((f) => ({ locator: f.partitionOwner!.locator, digest: f.inputDigest })),
    },
  };
}

function bench(fn: () => void, rounds: number): { totalMs: number; perCallMs: number } {
  for (let i = 0; i < 10; i += 1) fn();
  const started = performance.now();
  for (let i = 0; i < rounds; i += 1) fn();
  const totalMs = performance.now() - started;
  return { totalMs, perCallMs: totalMs / rounds };
}

describe('warm-key CPU measure', () => {
  it('records JSON.stringify warm-key cost vs encode+fingerprint', () => {
    const results = [1, 50, 200, 1000].map((n) => {
      const source = scaleFacts(n);
      const warmRounds = n >= 1000 ? 40 : 200;
      const warm = bench(() => {
        partitionCompactWarmKey(source);
      }, warmRounds);
      const encodeRounds = n >= 1000 ? 20 : 80;
      const encode = bench(() => {
        const body = encodeNativeCompactPartitionFacts(source.batch.facts);
        partitionFingerprintCompactV3(source, body.compactBatch);
      }, encodeRounds);
      return {
        facts: n,
        warmKeyPerCallMs: Number(warm.perCallMs.toFixed(4)),
        encodeFingerprintPerCallMs: Number(encode.perCallMs.toFixed(4)),
        warmShareOfEncode: Number((warm.perCallMs / encode.perCallMs).toFixed(3)),
      };
    });
    const report = {
      measuredAt: new Date().toISOString(),
      note: 'Local microbench only; not a G8 campaign. Warm key still uses JSON.stringify(fact) (v1); structural rewrite reverted as slower.',
      results,
    };
    const out = join(tmpdir(), 'workspai-warm-key-cpu-measure.json');
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`WARM_KEY_MEASURE ${out}`);
    console.log(JSON.stringify(report, null, 2));
    expect(results[0]!.warmKeyPerCallMs).toBeGreaterThan(0);
  }, 30_000);
});
