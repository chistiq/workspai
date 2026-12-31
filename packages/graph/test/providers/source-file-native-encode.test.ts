import {
  encodeSourceFileNativeCompact,
  packSourceFileNativeRequest,
} from '../support/source-file-sf1-transport.js';
import { createRepositoryFilesOracleProvider } from '../support/repository-files-oracle.js';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createHash } from 'node:crypto';

import { buildNodeRepoGraph } from '../../src/adapters/node/index.js';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { admitGraphProviderOutput } from '../../src/conformance/index.js';
import { semanticFactCanonical } from '../../src/application/compose-graph.js';
import {
  GRAPH_NATIVE_INPUT_DISABLED,
  GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
} from '../../src/application/native-input-configuration.js';
import {
  disposeResidentSessions,
  NativePartitionSession,
} from '../../src/application/native-partition-session.js';
import {
  COMPACT_FACT_BATCH_LIMIT,
  encodeCompactFactBatch,
} from '../../src/application/compact-fact-ir.js';
import { createObservedEdgeFact } from '../../src/providers/observed-edge-fact.js';
import { createRepositoryFilesProvider } from '../../src/providers/repository-files.js';
import { resolveGraphEntityIdentity } from '../../src/conformance/identity.js';
import {
  nativeSourceEdgeTelemetry,
  runWithNativeSourceEdgeTelemetry,
} from '../../src/application/native-source-edge-telemetry.js';
import {
  packSourceFileNativeInventoryRequest,
  encodeSourceFileNativeInventoryChunks,
} from '../../src/providers/source-file-native-encode.js';
import {
  assertSourceFileNativePathRequired,
  noteSourceFileEligibleInputs,
  noteSourceFileNativeProjection,
  runWithSourceFileNativeProjectionSession,
  sourceFileNativeProjectionTelemetry,
} from '../../src/providers/source-file-native-projection.js';
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  defineGraphProviderManifest,
  type GraphFactBatch,
  type GraphProviderCollectionRequest,
  type GraphWorkspaceFact,
} from '../../src/contracts/index.js';
import { requestForFacts } from '../application/fixtures/replay-stream-fixture.js';

describe('source.file native encode + product path', () => {
  const roots: string[] = [];
  const prior = {
    native: process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE,
    journal: process.env.WORKSPAI_GRAPH_JOURNAL_ROOT,
    snapshot: process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT,
  };

  afterEach(async () => {
    await disposeResidentSessions();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    if (prior.native === undefined) delete process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE;
    else process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = prior.native;
    if (prior.journal === undefined) delete process.env.WORKSPAI_GRAPH_JOURNAL_ROOT;
    else process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = prior.journal;
    if (prior.snapshot === undefined) delete process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT;
    else process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = prior.snapshot;
  });

  it('matches TS oracle compact bytes for one source.file row', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.encodeSourceFileCompact).toBeTypeOf('function');
    const scope = { kind: 'project' as const, projectIds: ['demo'] as [string, ...string[]] };
    const subject = {
      id: 'repository:demo',
      kind: 'repository',
      identityScheme: GRAPH_IDENTITY_SCHEME,
      scope,
    };
    const object = {
      id: 'file:a.ts',
      kind: 'file',
      identityScheme: GRAPH_IDENTITY_SCHEME,
      scope,
    };
    const digest = {
      algorithm: 'sha256' as const,
      value: 'ab'.repeat(32),
    };
    const input = {
      locator: 'a.ts',
      mediaType: 'text/plain',
      byteLength: 1,
      digest,
    };
    const request = {
      subject,
      scope,
      providerId: 'workspai.graph.provider.repository-files',
      providerVersion: '0.1.0-candidate',
      rows: [
        {
          factId: 'fact:repository-file:00000000:' + digest.value,
          evidenceId: 'evidence:repository-file:00000000',
          input,
          object,
        },
      ],
    };
    const packed = packSourceFileNativeRequest(request);
    expect(Buffer.from(packed.subarray(0, 4)).toString('binary')).toBe('SF1\0');
    const encoded = encodeSourceFileNativeCompact(native!, request);
    expect(encoded.factCount).toBe(1);
    expect(Buffer.from(encoded.bytes.subarray(0, 4)).toString('utf8')).toBe('WGF1');

    const oracle = createObservedEdgeFact({
      factId: request.rows[0]!.factId,
      factType: 'source.file',
      subject,
      predicate: 'contains',
      object,
      request: {
        scope,
        inputs: [input],
        observedAt: '2026-01-01T00:00:00.000Z',
        resolveIdentity: async () => ({ accepted: false, issues: [] }),
        readInput: async () => new Uint8Array(),
      },
      source: input,
      provider: {
        id: request.providerId,
        version: request.providerVersion,
      },
      evidenceId: request.rows[0]!.evidenceId,
      sourceKind: 'source-file',
      derivation: 'observed',
      authority: 'observed',
      confidence: 1,
    });
    const tsBatch = encodeCompactFactBatch([oracle]);
    expect(tsBatch).toBeDefined();
    // String-table order may differ; semantic canonical must match.
    const rustCanon = native!.canonicalizeFactBatch!(encoded.bytes);
    const tsCanon = native!.canonicalizeFactBatch!(tsBatch!.bytes);
    expect(rustCanon.status).toBe('complete');
    expect(tsCanon.status).toBe('complete');
    expect(rustCanon.canonical).toEqual(tsCanon.canonical);
  });

  it('native product path yields digest parity without TS source.file facts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspai-sf-native-'));
    roots.push(dir);
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-j-'));
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-s-'));
    roots.push(process.env.WORKSPAI_GRAPH_JOURNAL_ROOT, process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT);

    const off = await buildNodeRepoGraph({
      root: dir,
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    });
    expect(off.status).toBe('complete');
    const offDigest = off.nativeSnapshot?.factDigest.value;
    expect(offDigest).toMatch(/^[a-f0-9]{64}$/);

    // Both modes now execute Rust. Qualification must use a fresh resident store
    // so an unchanged partition skip is not mistaken for a new transport ACK.
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-cold-j-'));
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-cold-s-'));
    roots.push(process.env.WORKSPAI_GRAPH_JOURNAL_ROOT, process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT);
    process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = '1';
    const telemetry = await runWithSourceFileNativeProjectionSession(async () => {
      const on = await buildNodeRepoGraph({
        root: dir,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
      });
      expect(on.status).toBe('complete');
      expect(on.nativeSnapshot?.factDigest.value).toBe(offDigest);
      return sourceFileNativeProjectionTelemetry();
    });
    expect(telemetry).toBeDefined();
    expect(telemetry!.typescriptProjectionCount).toBe(0);
    expect(telemetry!.nativeProjectionConsumers).toBeGreaterThan(0);
    expect(telemetry!.nativeSentConsumers).toBe(telemetry!.nativeProjectionConsumers);
    expect(telemetry!.nativeIngestConsumers).toBe(telemetry!.nativeProjectionConsumers);
    expect(telemetry!.nativeCommittedConsumers).toBe(telemetry!.nativeProjectionConsumers);
    expect(() => assertSourceFileNativePathRequired(telemetry!)).not.toThrow();
  });

  it('preserves multi-chunk digest across obsolete flags, delete and restore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspai-sf-chunks-'));
    roots.push(dir);
    for (let index = 0; index < 260; index++) {
      writeFileSync(join(dir, `f${String(index).padStart(3, '0')}.txt`), `file ${index}\n`);
    }
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-j-'));
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-s-'));
    roots.push(process.env.WORKSPAI_GRAPH_JOURNAL_ROOT, process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT);
    const build = (native: boolean) =>
      buildNodeRepoGraph({
        root: dir,
        nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
        rustSourceFileNative: native,
      });
    const off = await build(false);
    const on = await build(true);
    expect(off.status).toBe('complete');
    expect(on.status).toBe('complete');
    expect(off.nativeSnapshot?.factDigest.value).toMatch(/^[a-f0-9]{64}$/);
    expect(on.nativeSnapshot?.factDigest.value).toBe(off.nativeSnapshot!.factDigest.value);
    const middle = join(dir, 'f128.txt');
    unlinkSync(middle);
    const deletedNative = await build(true);
    const deletedOracle = await build(false);
    expect(deletedNative.status).toBe('complete');
    expect(deletedOracle.status).toBe('complete');
    expect(deletedNative.nativeSnapshot?.factDigest.value).toBe(
      deletedOracle.nativeSnapshot!.factDigest.value
    );
    expect(deletedNative.nativeSnapshot?.factDigest.value).not.toBe(
      off.nativeSnapshot!.factDigest.value
    );
    writeFileSync(middle, 'file 128\n');
    const restored = await build(true);
    expect(restored.status).toBe('complete');
    expect(restored.nativeSnapshot?.factDigest.value).toBe(off.nativeSnapshot!.factDigest.value);
  }, 30_000);

  it('does not count membership ACK as durable commit; abort fails required gate', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.admitCompactBatch).toBeTypeOf('function');
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-j-'));
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-s-'));
    roots.push(process.env.WORKSPAI_GRAPH_JOURNAL_ROOT, process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT);

    const digest = Object.freeze({ algorithm: 'sha256' as const, value: 'a'.repeat(64) });
    const scope = Object.freeze({
      kind: 'project' as const,
      projectIds: ['fixture-project'] as [string],
    });
    const fact: GraphWorkspaceFact = {
      factId: 'fact:source-file:a',
      factType: 'source.file',
      subject: {
        id: 'entity:fixture:repo',
        identityScheme: GRAPH_IDENTITY_SCHEME,
        kind: 'repository',
        scope,
      },
      predicate: 'contains',
      object: {
        id: 'entity:fixture:file-a',
        identityScheme: GRAPH_IDENTITY_SCHEME,
        kind: 'file',
        scope,
      },
      scope,
      evidence: [
        {
          id: 'evidence:fixture:1',
          sourceKind: 'source-file',
          relativeLocator: 'a.ts',
          digest,
        },
      ],
      provenance: {
        id: 'workspai.graph.provider.repository-files',
        version: '0.1.0-candidate',
      },
      derivation: 'observed',
      authority: 'observed',
      confidence: 1,
      freshness: { status: 'current' },
      truthLifecycle: { invalidatedBy: ['input-change', 'deletion'] },
      observedAt: '2026-09-08T12:00:00Z',
      inputDigest: digest,
      unknownZones: [],
    };
    const encoded = encodeCompactFactBatch([fact]);
    expect(encoded).toBeDefined();
    const manifest = defineGraphProviderManifest({
      contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
      id: 'workspai.graph.provider.repository-files',
      version: '0.1.0-candidate',
      displayName: 'Repository files',
      determinism: 'deterministic',
      capabilities: {
        entityKinds: ['repository', 'file'],
        relationKinds: ['contains'],
        relationSemantics: ['structural'],
        factFamilies: ['source.file'],
        allowedClaims: ['observed'],
      },
      permissions: {
        filesystem: 'read',
        network: 'deny',
        process: 'deny',
        credentials: 'deny',
      },
      limits: { maxDurationMs: 1_000, maxFacts: 10 },
      contractVersions: ['0.1.0-candidate'],
      supportedInputs: ['repository-files'],
      incremental: 'input',
      identitySchemes: [GRAPH_IDENTITY_SCHEME],
    });
    const batch: GraphFactBatch = {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: {
        id: 'workspai.graph.provider.repository-files',
        version: '0.1.0-candidate',
      },
      batchId: 'batch:fixture:compact',
      scope,
      inputs: [{ locator: 'a.ts', digest }],
      facts: [],
      nativeCompactBatch: {
        bytes: encoded!.bytes.slice(),
        factCount: 1,
        factIds: ['fact:source-file:a'],
      },
      diagnostics: [],
      coverage: [{ dimension: 'source-files', observed: 1, expected: 1 }],
      unknownZones: [],
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: 'complete',
      processing: [
        {
          input: { locator: 'a.ts', digest },
          provider: {
            id: 'workspai.graph.provider.repository-files',
            version: '0.1.0-candidate',
          },
          stage: { id: 'fixture', version: '0.1.0-candidate' },
          outcome: 'processed',
          outputDigest: digest,
          diagnostics: [],
        },
      ],
    };
    const admitted = admitGraphProviderOutput(manifest, batch, {
      admitCompactBatch: (req) => native!.admitCompactBatch!(req),
    });
    expect(admitted.accepted).toBe(true);
    if (!admitted.accepted) return;

    const request = {
      ...requestForFacts(1),
      nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
    };
    const session = await NativePartitionSession.open(request, '2026-10-03T00:00:00Z');
    try {
      const outcome = await runWithSourceFileNativeProjectionSession(async () => {
        const source = {
          manifest: admitted.manifest,
          batch: admitted.batch,
          streaming: 'bounded' as const,
        };
        noteSourceFileEligibleInputs(1);
        noteSourceFileNativeProjection(1, encoded!.bytes.length);
        await session.beginBuild();
        session.enableBuildMembershipBatch();
        await session.beginProviderGeneration(source);
        await session.stageProviderGenerationPartition(
          'partition:test:sourcefile',
          source,
          semanticFactCanonical,
          '2026-10-03T00:00:00Z'
        );
        await session.drainTransportForTest();
        await session.commitProviderGeneration();
        await session.finalizeStagedProviderMembershipOnWire();
        const afterMembership = sourceFileNativeProjectionTelemetry();
        await session.abortBuild();
        const afterAbort = sourceFileNativeProjectionTelemetry();
        let requiredAccepted = true;
        try {
          assertSourceFileNativePathRequired(afterAbort!);
        } catch {
          requiredAccepted = false;
        }
        return { afterMembership, afterAbort, requiredAccepted };
      });
      expect(outcome.afterMembership?.nativeCommittedConsumers ?? -1).toBe(0);
      expect(outcome.afterAbort?.nativeCommittedConsumers ?? -1).toBe(0);
      expect(outcome.requiredAccepted).toBe(false);
    } finally {
      await session.close();
    }
  }, 180_000);

  function collectionFixture(
    options: { readonly consumeSourceFileNativeCompact?: boolean } = {}
  ): GraphProviderCollectionRequest {
    const digest = {
      algorithm: 'sha256' as const,
      value: createHash('sha256').update('fixture').digest('hex'),
    };
    const scope = { kind: 'project' as const, projectIds: ['demo'] as [string, ...string[]] };
    return {
      scope,
      inputs: [
        {
          locator: 'a.ts',
          mediaType: 'text/plain',
          byteLength: 1,
          digest,
        },
      ],
      observedAt: '2026-01-01T00:00:00.000Z',
      resolveIdentity: async (identity) => ({
        accepted: true,
        issues: [],
        value: {
          reference: {
            id: `entity:workspai:${identity.kind}:sha256:${digest.value}`,
            identityScheme: GRAPH_IDENTITY_SCHEME,
            kind: identity.kind,
            scope,
          },
          normalizedLocator: identity.relativeLocator,
        },
      }),
      readInput: async () => new Uint8Array([1]),
      ...(options.consumeSourceFileNativeCompact
        ? { consumeSourceFileNativeCompact: true as const }
        : {}),
    };
  }

  it('materializes Rust source.file facts on collect without a compact consumer', async () => {
    process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = '1';
    const provider = createRepositoryFilesProvider({
      loadNative: () => loadNodeBundledGraphNativePort(),
    });
    const batch = (await provider.collect(collectionFixture())) as GraphFactBatch;
    expect(batch.facts.length).toBe(1);
    expect(batch.facts[0]?.factType).toBe('source.file');
    expect(batch.nativeCompactBatch).toBeUndefined();
    expect(batch.status).toBe('complete');
  });

  it('emits compact-only only when consumeSourceFileNativeCompact is set', async () => {
    process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = '1';
    const provider = createRepositoryFilesProvider({
      loadNative: () => loadNodeBundledGraphNativePort(),
    });
    if (!provider.partitionStream) throw new Error('partition-stream-missing');
    const batches: GraphFactBatch[] = [];
    for await (const batch of provider.partitionStream(
      collectionFixture({ consumeSourceFileNativeCompact: true })
    )) {
      batches.push(batch);
    }
    const data = batches.find((batch) => batch.nativeCompactBatch || batch.facts.length > 0);
    expect(data?.facts.length).toBe(0);
    expect(data?.nativeCompactBatch?.factCount).toBe(1);
  });

  it('native inventory projection matches canonical TS facts with no host identity calls', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.canonicalizeFactBatch).toBeTypeOf('function');
    const fixture = collectionFixture();
    const digestPort = {
      algorithm: 'sha256' as const,
      digest: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
    };
    const inputs = ['src/a.ts', 'src/e\u0301🎉.ts', 'src/%41.ts'].map((locator) => ({
      ...fixture.inputs[0]!,
      locator,
      digest: { ...fixture.inputs[0]!.digest, canonicalization: 'custom-v1' },
    }));
    const provider = createRepositoryFilesProvider({ loadNative: async () => native });
    process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = '0';
    const legacy = (await createRepositoryFilesOracleProvider().collect({
      ...fixture,
      inputs,
      resolveIdentity: (input) => resolveGraphEntityIdentity(input, digestPort),
    })) as GraphFactBatch;
    process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = '1';
    const wires: Uint8Array[] = [];
    for await (const batch of provider.partitionStream!({
      ...fixture,
      inputs,
      consumeSourceFileNativeCompact: true,
      resolveIdentity: async () => {
        throw new Error('TS identity must not run');
      },
    })) {
      expect(batch.facts).toHaveLength(0);
      if (batch.nativeCompactBatch) wires.push(batch.nativeCompactBatch.bytes);
    }
    expect(wires).toHaveLength(inputs.length);
    const canonical = wires.flatMap((wire) => {
      const result = native!.canonicalizeFactBatch!(wire);
      expect(result.status).toBe('complete');
      return result.canonical!;
    });
    const oracle = native!.canonicalizeFactBatch!(encodeCompactFactBatch(legacy.facts)!.bytes);
    expect(oracle.status).toBe('complete');
    expect(canonical).toEqual(oracle.canonical);
  });

  it('bounds 551 inventory consumers into five native projections with original membership', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fixture = collectionFixture();
    const inputs = Array.from({ length: 551 }, (_, index) => ({
      ...fixture.inputs[0]!,
      locator: `src/f${index}.ts`,
    }));
    let calls = 0;
    const provider = createRepositoryFilesProvider({
      loadNative: async () => ({
        ...native!,
        encodeSourceFileCompact: (request) => {
          calls++;
          return native!.encodeSourceFileCompact!(request);
        },
      }),
    });
    process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = '1';
    const chunks: GraphFactBatch[] = [];
    for await (const batch of provider.partitionStream!({
      ...fixture,
      inputs,
      consumeSourceFileNativeCompact: true,
      resolveIdentity: async () => {
        throw new Error('TS identity must not run');
      },
    })) {
      if (batch.nativeCompactBatch) chunks.push(batch);
    }
    expect(calls).toBe(5);
    expect(chunks).toHaveLength(inputs.length);
    expect(
      chunks.every(
        (batch) => batch.nativeCompactBatch!.factCount === 1 && batch.inputs.length === 1
      )
    ).toBe(true);
    expect(chunks.flatMap((batch) => batch.inputs.map((input) => input.locator))).toEqual(
      inputs.map((input) => input.locator)
    );
    const ids = chunks.flatMap((batch) => batch.nativeCompactBatch!.factIds);
    expect(new Set(ids).size).toBe(inputs.length);
    expect(ids[128]).toBe(`fact:repository-file:00000128:${inputs[128]!.digest.value}`);
    expect(ids[550]).toBe(`fact:repository-file:00000550:${inputs[550]!.digest.value}`);
  });

  it('inventory host framing rejects invalid indices and over-budget locators', () => {
    const fixture = collectionFixture();
    const request = {
      scope: fixture.scope,
      providerId: 'provider:test',
      providerVersion: '1',
      rows: [{ inputIndex: 0, input: fixture.inputs[0]! }],
    };
    for (const inputIndex of [-1, 0.5, Infinity, 0x100000000]) {
      expect(() =>
        packSourceFileNativeInventoryRequest({
          ...request,
          rows: [{ ...request.rows[0]!, inputIndex }],
        })
      ).toThrow('source-file-native-index');
    }
    expect(() =>
      packSourceFileNativeInventoryRequest({
        ...request,
        rows: [{ inputIndex: 0, input: { ...fixture.inputs[0]!, locator: 'src/\uD800.ts' } }],
      })
    ).toThrow('source-file-native-utf16');
    expect(() =>
      packSourceFileNativeInventoryRequest({
        ...request,
        rows: [
          {
            inputIndex: 0,
            input: { ...fixture.inputs[0]!, locator: 'x'.repeat(24 * 1024 * 1024) },
          },
        ],
      })
    ).toThrow('source-file-native-request-budget');
  });

  it('rejects malformed batched native frames before projection evidence', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fixture = collectionFixture();
    const request = {
      scope: fixture.scope,
      providerId: 'provider:test',
      providerVersion: '1',
      rows: [{ inputIndex: 0, input: fixture.inputs[0]! }],
    };
    const result = native!.encodeSourceFileCompact!(
      packSourceFileNativeInventoryRequest(request, 7)
    );
    expect(result.status).toBe('complete');
    const valid = result.bytes!;
    expect(encodeSourceFileNativeInventoryChunks(native!, request)).toHaveLength(1);
    expect(Buffer.from(valid.subarray(0, 4)).toString('ascii')).toBe('SFB2');
    const variants = [valid.slice(0, 15), valid.slice(0, -1), new Uint8Array([...valid, 0])];
    for (const [offset, value] of [
      [0, 0],
      [4, 1],
      [8, 2],
      [12, 1],
      [16, 0xffffffff],
    ]) {
      const bad = valid.slice();
      new DataView(bad.buffer).setUint32(offset!, value!, true);
      variants.push(bad);
    }
    for (const bytes of variants)
      runWithNativeSourceEdgeTelemetry(() => {
        expect(() =>
          encodeSourceFileNativeInventoryChunks(
            {
              ...native!,
              encodeSourceFileCompact: () => ({ status: 'complete', bytes, diagnostics: [] }),
            },
            request
          )
        ).toThrow(/source-file-native-batch/);
        expect(nativeSourceEdgeTelemetry()).toEqual([]);
      });
  });

  it('records actual native source.file projection before transport under the provider key', async () => {
    const native = await loadNodeBundledGraphNativePort();
    const fixture = collectionFixture();
    const request = {
      scope: fixture.scope,
      providerId: 'workspai.graph.provider.repository-files',
      providerVersion: '1',
      rows: [{ inputIndex: 0, input: fixture.inputs[0]! }],
    };
    runWithNativeSourceEdgeTelemetry(() => {
      encodeSourceFileNativeInventoryChunks(native!, request);
      expect(nativeSourceEdgeTelemetry()).toEqual([
        {
          providerId: request.providerId,
          projected: 1,
          sent: 0,
          acked: 0,
          committed: 0,
          typescript: 0,
        },
      ]);
    });
    runWithNativeSourceEdgeTelemetry(() => {
      expect(() =>
        encodeSourceFileNativeInventoryChunks(
          { ...native!, encodeSourceFileCompact: () => ({ status: 'rejected', diagnostics: [] }) },
          request
        )
      ).toThrow();
      expect(nativeSourceEdgeTelemetry()).toEqual([]);
    });
  });

  it('does not drop source.file when flag is on but kernel compact is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspai-sf-kernoff-'));
    roots.push(dir);
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
    process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-j-'));
    process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = mkdtempSync(join(tmpdir(), 'workspai-sf-s-'));
    roots.push(process.env.WORKSPAI_GRAPH_JOURNAL_ROOT, process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT);

    const off = await buildNodeRepoGraph({
      root: dir,
      nativeInput: GRAPH_NATIVE_INPUT_DISABLED,
    });
    expect(off.status).toBe('complete');
    const offFacts = off.providers.reduce((sum, p) => sum + p.factCount, 0);

    process.env.WORKSPAI_GRAPH_NATIVE_SOURCE_FILE = '1';
    const on = await buildNodeRepoGraph({
      root: dir,
      nativeInput: GRAPH_NATIVE_INPUT_DISABLED,
    });
    expect(on.status).toBe('complete');
    const onFacts = on.providers.reduce((sum, p) => sum + p.factCount, 0);
    expect(onFacts).toBe(offFacts);
    expect(onFacts).toBeGreaterThan(0);
  });

  it('rejects SF1 pack over compact fact batch limit before expansion', () => {
    const scope = { kind: 'project' as const, projectIds: ['demo'] as [string, ...string[]] };
    const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
    const row = {
      factId: 'fact:x',
      evidenceId: 'evidence:x',
      input: {
        locator: 'a.ts',
        mediaType: 'text/plain',
        byteLength: 1,
        digest,
      },
      object: {
        id: 'file:a.ts',
        kind: 'file',
        identityScheme: GRAPH_IDENTITY_SCHEME,
        scope,
      },
    };
    expect(() =>
      packSourceFileNativeRequest({
        subject: {
          id: 'repository:demo',
          kind: 'repository',
          identityScheme: GRAPH_IDENTITY_SCHEME,
          scope,
        },
        scope,
        providerId: 'workspai.graph.provider.repository-files',
        providerVersion: '0.1.0-candidate',
        rows: Array.from({ length: COMPACT_FACT_BATCH_LIMIT + 1 }, () => row),
      })
    ).toThrow(/source-file-native-row-limit/);
  });
});
