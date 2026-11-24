import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
  loadNodeBundledGraphNativePort,
} from '../../src/adapters/node/index.js';
import { disposeResidentSessions } from '../../src/application/native-partition-session.js';
import { createSourceLanguageProvider } from '../../src/providers/source-language.js';

it('rejects compact facts in the initial receipt instead of accepting a complete build without ingest', async () => {
  const native = await loadNodeBundledGraphNativePort();
  if (!native) throw new Error('missing native');
  const root = mkdtempSync(join(tmpdir(), 'native-receipt-reject-'));
  const journal = mkdtempSync(join(tmpdir(), 'native-receipt-j-')),
    snapshot = mkdtempSync(join(tmpdir(), 'native-receipt-s-'));
  const session = createGraphProductBuildSession();
  vi.stubEnv('WORKSPAI_GRAPH_COMPOSE_KERNEL', '1');
  vi.stubEnv('WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT', '1');
  vi.stubEnv('WORKSPAI_GRAPH_JOURNAL_ROOT', journal);
  vi.stubEnv('WORKSPAI_GRAPH_SNAPSHOT_ROOT', snapshot);
  try {
    writeFileSync(join(root, 'main.rs'), 'fn main() {}\n');
    const base = createSourceLanguageProvider({ loadNative: async () => native });
    const malformed = {
      ...base,
      async *partitionStream(request: Parameters<NonNullable<typeof base.partitionStream>>[0]) {
        const iterator = base.partitionStream!(request)[Symbol.asyncIterator]();
        try {
          const receipt = await iterator.next(),
            data = await iterator.next();
          if (receipt.done || data.done || !data.value.nativeCompactBatch)
            throw new Error('missing positive compact fixture');
          yield { ...data.value, coverage: receipt.value.coverage };
        } finally {
          await iterator.return?.();
        }
      },
    };
    const result = await buildNodeRepoGraph({
      root,
      session,
      providers: [malformed],
      rustSourceEdgesNative: true,
      rustSourcePipelineNative: false,
    });
    expect(result.status).toBe('failed');
    expect(result.quality.providerFailures).toContainEqual({
      providerId: base.manifest.id,
      code: 'GRAPH_PROVIDER_UNAVAILABLE',
    });
    expect(result.providers.find((p) => p.provider.id === base.manifest.id)?.collection).toBe(
      'invalid'
    );
    expect(
      result.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === 'GRAPH_PROVIDER_COLLECTION_FAILED' &&
          diagnostic.message.includes('partition stream did not emit a receipt')
      )
    ).toBe(true);
  } finally {
    await session.dispose();
    await disposeResidentSessions();
    vi.unstubAllEnvs();
    for (const directory of [root, journal, snapshot])
      rmSync(directory, { recursive: true, force: true });
  }
});
