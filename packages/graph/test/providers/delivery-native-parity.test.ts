import { createHash } from 'node:crypto';
import { encodeCompactFactBatch } from '../../src/application/compact-fact-ir.js';
import { describe, expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createMemoizedIdentityResolver } from '../../src/conformance/identity.js';
import type { GraphFactBatch, GraphProviderCollectionRequest } from '../../src/contracts/index.js';
import { createInfrastructureAsCodeProvider } from '../../src/providers/infrastructure-as-code.js';
import { createCiWorkflowProvider } from '../../src/providers/ci-workflow.js';
import { createKubernetesTopologyProvider } from '../../src/providers/kubernetes-topology.js';
import { createInfrastructureAsCodeOracleProvider } from '../support/infrastructure-as-code-oracle.js';
import { createCiWorkflowOracleProvider } from '../support/ci-workflow-oracle.js';
import { createKubernetesTopologyOracleProvider } from '../support/kubernetes-topology-oracle.js';
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function request(contents: Record<string, string>): GraphProviderCollectionRequest {
  return {
    scope: { kind: 'project', projectIds: ['delivery-native'] },
    observedAt: '2026-10-18T00:00:00.000Z',
    inputs: Object.entries(contents).map(([locator, source]) => ({
      locator,
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(source),
      digest: { algorithm: 'sha256', value: sha(source) },
    })),
    readInput: async (input) => Buffer.from(contents[input.locator]!),
    resolveIdentity: createMemoizedIdentityResolver({
      algorithm: 'sha256',
      digest: async (b) => sha(b),
    }),
  };
}
const cases: {
  name: string;
  native: typeof createInfrastructureAsCodeProvider;
  oracle: typeof createInfrastructureAsCodeOracleProvider;
  contents: Record<string, string>;
}[] = [
  {
    name: 'Dockerfile/Terraform/Helm',
    native: createInfrastructureAsCodeProvider,
    oracle: createInfrastructureAsCodeOracleProvider,
    contents: {
      Dockerfile: '\uFEFFFROM node:24 AS build\nFROM nginx:stable\n',
      'infra/main.tf':
        'resource "aws_db_instance" "main" {}\nresource "aws_sqs_queue" "events" {}\nresource "aws_ecs_service" "api" {}',
      'Chart.yaml': 'name: "checkout with space"\n',
      'empty.tf': '',
      'bad/Chart.yaml': 'name: [\n',
    },
  },
  {
    name: 'CI sorted/deduped job names and stage names',
    native: createCiWorkflowProvider,
    oracle: createCiWorkflowOracleProvider,
    contents: {
      '.github/workflows/ci.yml':
        'jobs:\n  é: {}\n  Z: {}\n  a: {}\n  z: {}\nworkflows:\n  jobs: { release: {} }\nstages: [test, a, " test "]\n',
      Jenkinsfile: 'stage("Test") {}\nstage("Build") {}\nstage("Test") {}',
      'prow/check.sh': '#!/bin/sh',
      'prow/check.py.SH': '#!/bin/sh',
      'prow/CHECK.PY': '# python',
      '.gitlab-ci.yml': 'stages: [build]\nvariables: {}\n.template: {}\nzeta: {}\nalpha: {}\n',
      '.circleci/empty.yml': '{}',
      '.buildkite/bad.yml': 'jobs: [\n',
    },
  },
  {
    name: 'Kubernetes multi-document identity/evidence',
    native: createKubernetesTopologyProvider,
    oracle: createKubernetesTopologyOracleProvider,
    contents: {
      'k8s/resources.yaml':
        'apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: api, namespace: prod }\n---\napiVersion: v1\nkind: Service\nmetadata: { name: api }\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: { name: config }\n',
      'k8s/bad.yml': 'kind: [\n',
      'settings.yaml': 'unrelated: [\n',
    },
  },
];
describe('native delivery projection independent parity', () => {
  it.each(cases)('$name', async (fixture) => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled native engine required');
    const req = request(fixture.contents);
    const expected = (await fixture.oracle().collect(req)) as GraphFactBatch;
    const resolveIdentity = vi.fn(async () => {
      throw new Error('TS identity rerun');
    });
    const actual = (await fixture
      .native({ loadNative: async () => native })
      .collect({ ...req, resolveIdentity })) as GraphFactBatch;
    expect(actual.facts).toEqual(expected.facts);
    expect(actual.status).toBe(expected.status);
    expect(actual.processing).toEqual(expected.processing);
    expect(actual.coverage).toEqual(expected.coverage);
    expect(actual.unknownZones).toEqual(expected.unknownZones);
    expect(actual.diagnostics).toEqual(expected.diagnostics);
    expect(resolveIdentity).not.toHaveBeenCalled();
    const canonicalizeFactBatch = vi.fn(() => {
      throw new Error('native compact was materialized in TS');
    });
    const compactProvider = fixture.native({
      loadNative: async () => ({ ...native, canonicalizeFactBatch }),
    });
    const stream: GraphFactBatch[] = [];
    for await (const batch of compactProvider.partitionStream!({
      ...req,
      resolveIdentity,
      consumeObservedEdgeNativeCompact: true,
    }))
      stream.push(batch);
    expect(stream[0]?.nativeCompactBatch).toBeUndefined();
    expect(stream.every((batch) => batch.facts.length === 0)).toBe(true);
    expect(canonicalizeFactBatch).not.toHaveBeenCalled();
    const canonical = stream.flatMap((batch) =>
      batch.nativeCompactBatch
        ? native.canonicalizeFactBatch!(batch.nativeCompactBatch.bytes).canonical
        : []
    );
    const encodedOracle = encodeCompactFactBatch(expected.facts);
    if (!encodedOracle) throw new Error('oracle encoding required');
    expect(canonical).toEqual(native.canonicalizeFactBatch!(encodedOracle.bytes).canonical);
    expect(resolveIdentity).not.toHaveBeenCalled();
  });
});
