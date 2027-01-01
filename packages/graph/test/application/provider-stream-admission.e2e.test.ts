import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CORE_GRAPH_ONTOLOGY_PROFILE,
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  type GraphFactBatch,
} from '../../src/contracts/index.js';
import { admitGraphProviderOutput } from '../../src/conformance/index.js';
import {
  encodeFactBatchIdentity,
  isPortableIdentifier,
} from '../../src/conformance/portable-identifier-codec.js';
import { NativePartitionSession } from '../../src/application/native-partition-session.js';
import { GRAPH_STANDARD_COMPOSITION_POLICY } from '../../src/application/composition-types.js';
import type { GraphProviderCollectionRequest } from '../../src/contracts/provider.js';
import { createCodeownersProvider } from '../../src/providers/codeowners.js';
import {
  createRepositoryFilesProvider,
  REPOSITORY_FILES_PROVIDER_ID,
} from '../../src/providers/repository-files.js';
import { semanticFactCanonical } from '../../src/application/compose-graph.js';

const digest = Object.freeze({
  algorithm: 'sha256' as const,
  value: createHash('sha256').update('fixture').digest('hex'),
});
const scope = Object.freeze({
  kind: 'project' as const,
  projectIds: ['project:admission-e2e'] as [string],
});

function collectionRequest(
  inputs: GraphProviderCollectionRequest['inputs']
): GraphProviderCollectionRequest {
  return {
    scope,
    inputs,
    observedAt: '2026-09-25T00:00:00.000Z',
    resolveIdentity: async (identity) => ({
      accepted: true as const,
      issues: [] as const,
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
    readInput: async () => new TextEncoder().encode('fixture-bytes'),
  };
}

async function admittedStreamBatches(
  provider: ReturnType<typeof createRepositoryFilesProvider>,
  locators: readonly string[]
): Promise<GraphFactBatch[]> {
  if (!provider.partitionStream) throw new Error('partition-stream-missing');
  const inputs = locators.map((locator) => ({
    locator,
    mediaType: 'text/plain',
    byteLength: 7,
    digest,
  }));
  const batches: GraphFactBatch[] = [];
  for await (const batch of provider.partitionStream(collectionRequest(inputs))) {
    const admission = admitGraphProviderOutput(provider.manifest, batch);
    expect(admission.accepted).toBe(true);
    if (!admission.accepted) continue;
    expect(isPortableIdentifier(admission.batch.batchId)).toBe(true);
    for (const locator of locators) {
      if (batch.inputs.some((input) => input.locator === locator)) {
        expect(admission.batch.batchId).not.toContain(locator);
      }
    }
    batches.push(admission.batch);
  }
  return batches;
}

describe('provider stream admission e2e', () => {
  it('admits repository-file partitions for SKILL.md, CODEOWNERS-shaped paths, and Unicode locators', async () => {
    const provider = createRepositoryFilesProvider();
    const locators = ['SKILL.md', 'CODEOWNERS', `src/Cafe\u0301.ts`, 'docs/SKILL.md'] as const;
    const batches = await admittedStreamBatches(provider, locators);
    const perFile = batches.filter((batch) => batch.facts.length > 0);
    expect(perFile.length).toBe(locators.length);
    const ids = new Set(
      locators.map((locator) => encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, locator))
    );
    for (const batch of perFile) {
      expect(ids.has(batch.batchId)).toBe(true);
    }
    const nfc = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, 'Cafe\u0301');
    const composed = encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, 'café');
    expect(nfc).not.toBe(composed);
  });

  it('admits codeowners provider output with a factory batch id', async () => {
    const provider = createCodeownersProvider();
    const batch = (await provider.collect(
      collectionRequest([
        {
          locator: 'CODEOWNERS',
          mediaType: 'text/plain',
          byteLength: 20,
          digest,
        },
      ])
    )) as GraphFactBatch;
    const admission = admitGraphProviderOutput(provider.manifest, batch);
    expect(admission.accepted).toBe(true);
    if (!admission.accepted) return;
    expect(isPortableIdentifier(admission.batch.batchId)).toBe(true);
    expect(admission.batch.batchId).not.toContain('CODEOWNERS');
  });

  it('streams CODEOWNERS facts in collect order without holding every record in one batch', async () => {
    const provider = createCodeownersProvider();
    const codeowners = '* @team/owners\n';
    const request = {
      ...collectionRequest([
        {
          locator: 'CODEOWNERS',
          mediaType: 'text/plain',
          byteLength: codeowners.length,
          digest,
        },
        {
          locator: 'src/a.ts',
          mediaType: 'text/plain',
          byteLength: 1,
          digest,
        },
        {
          locator: 'src/b.ts',
          mediaType: 'text/plain',
          byteLength: 1,
          digest,
        },
      ]),
      readInput: async (input: { readonly locator: string }) =>
        new TextEncoder().encode(input.locator === 'CODEOWNERS' ? codeowners : 'export {};\n'),
    };
    const collected = (await provider.collect(request)) as GraphFactBatch;
    if (!provider.partitionStream) throw new Error('partition-stream-missing');
    const streamed: GraphFactBatch[] = [];
    for await (const batch of provider.partitionStream(request)) streamed.push(batch);
    const receipt = streamed[0];
    expect(receipt?.facts).toEqual([]);
    expect(receipt?.coverage.length).toBeGreaterThan(0);
    const streamedFacts = streamed.flatMap((batch) => batch.facts);
    expect(streamedFacts.map((fact) => fact.factId)).toEqual(
      collected.facts.map((fact) => fact.factId)
    );
    expect(collected.facts.length).toBeGreaterThan(0);
    for (const batch of streamed) {
      const admission = admitGraphProviderOutput(provider.manifest, batch);
      expect(admission.accepted).toBe(true);
    }
  });

  it('rejects raw locator batch ids at admission', () => {
    const provider = createRepositoryFilesProvider();
    const batch: GraphFactBatch = {
      contract: GRAPH_FACT_BATCH_CONTRACT,
      provider: { id: provider.manifest.id, version: provider.manifest.version },
      batchId: 'SKILL.md',
      scope,
      inputs: [{ locator: 'SKILL.md', digest }],
      facts: [],
      diagnostics: [],
      coverage: [],
      unknownZones: [],
      unsupportedZones: [],
      redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
      status: 'complete',
      processing: [],
    };
    const admission = admitGraphProviderOutput(provider.manifest, batch);
    expect(admission.accepted).toBe(false);
  });

  it('rejects resume when schema v2 manifest lacks the current codec contract', async () => {
    const request = {
      ontology: CORE_GRAPH_ONTOLOGY_PROFILE,
      sources: [],
      policy: GRAPH_STANDARD_COMPOSITION_POLICY,
      repositoryIdentity: 'scope\0/root',
    };
    const session = await NativePartitionSession.open(request, '2026-09-25T00:00:00.000Z');
    const directory = await session.abandon();
    const manifestPath = join(directory, 'session.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      schema: string;
      pid: number;
      startTicks: string;
      portableIdentifierCodec: { id: string; version: string };
    };
    expect(manifest.schema).toBe('workspai.graph.replay-session.v2');
    manifest.pid = 999999;
    manifest.startTicks = '1';
    manifest.portableIdentifierCodec = {
      id: manifest.portableIdentifierCodec.id,
      version: '0-stale',
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await expect(NativePartitionSession.resume(directory)).rejects.toThrow(
      'portable-identifier-codec-mismatch'
    );
    rmSync(directory, { recursive: true, force: true });
  });

  it('rejects resume when replay session schema is v1', async () => {
    const request = {
      ontology: CORE_GRAPH_ONTOLOGY_PROFILE,
      sources: [],
      policy: GRAPH_STANDARD_COMPOSITION_POLICY,
      repositoryIdentity: 'scope\0/root',
    };
    const session = await NativePartitionSession.open(request, '2026-09-25T00:00:00.000Z');
    await session.upsert(
      encodeFactBatchIdentity(REPOSITORY_FILES_PROVIDER_ID, 'SKILL.md'),
      [
        {
          factId: 'fact:admission:skill',
          factType: 'source.file',
          subject: {
            id: 'entity:workspai:repository:sha256:abc',
            identityScheme: GRAPH_IDENTITY_SCHEME,
            kind: 'repository',
            scope,
          },
          predicate: 'contains',
          object: {
            id: 'entity:workspai:file:sha256:def',
            identityScheme: GRAPH_IDENTITY_SCHEME,
            kind: 'file',
            scope,
          },
          scope,
          evidence: [],
          provenance: { id: REPOSITORY_FILES_PROVIDER_ID, version: '0.1.0-candidate' },
          derivation: 'observed',
          authority: 'observed',
          confidence: 1,
          freshness: { status: 'current' },
          truthLifecycle: { invalidatedBy: ['input-change'] },
          observedAt: '2026-09-25T00:00:00.000Z',
          partitionOwner: { locator: 'SKILL.md', observationOrigin: 'build-clock' },
          inputDigest: digest,
          unknownZones: [],
        },
      ],
      semanticFactCanonical
    );
    const directory = await session.abandon();
    const manifest = JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')) as {
      schema: string;
      portableIdentifierCodec?: { version: string };
    };
    expect(manifest.schema).toBe('workspai.graph.replay-session.v2');
    expect(manifest.portableIdentifierCodec?.version).toBe('2');
    manifest.schema = 'workspai.graph.replay-session.v1';
    delete manifest.portableIdentifierCodec;
    writeFileSync(join(directory, 'session.json'), JSON.stringify(manifest));
    await expect(NativePartitionSession.resume(directory)).rejects.toThrow('session-manifest');
    rmSync(directory, { recursive: true, force: true });
  });
});
