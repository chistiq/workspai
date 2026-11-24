/**
 * Read-only, pinned-reference qualification of the package-primary producer
 * and the real CLI query boundary. Run sequentially for performance evidence:
 * node --import tsx packages/cli/scripts/graph-native-consumer-reference.ts ROOT REPORT
 *
 * The frozen TypeScript oracle is a semantic comparator, not a claim about
 * the performance of the former mixed TS/Rust production implementation.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { nativeEngineSourceEvidence } from '../../graph/scripts/native-engine-evidence.mjs';
import { waitForMeasurementEndAck } from '../../graph/scripts/rss-measurement-window.mjs';
import { buildPackagePrimaryWorkspaceKnowledgeGraph } from '../src/graph-package-primary.js';
import { inferWorkspaceDependencyGraph } from '../src/workspace-dependency-graph.js';
import { freezeOwnedGraph } from '../src/graph-owned-immutability.js';
import {
  disposeResidentSessions,
  readNodeWorkspaceSnapshot,
} from '../src/graph-package-runtime.js';
import { writeWorkspaceArtifactJson } from '../src/utils/artifact-path-compat.js';
import { captureGraphConsumerExecution } from '../src/graph-consumer-execution.js';
import * as query from '../src/graph-package-query-adapter.js';
import * as oracle from '../src/__tests__/support/knowledge-search-oracle.js';
import { queryKnowledgePath as referencePath } from '../src/__tests__/support/knowledge-query-oracle.js';

const [rootArgument, output] = process.argv.slice(2);
if (!rootArgument || !output) throw new Error('Expected ROOT REPORT.');
const root = path.resolve(rootArgument);
const name = path.basename(root);
const runStarted = performance.now();
const phase = (phase: string) =>
  console.error(
    JSON.stringify({
      reference: name,
      phase,
      wallMs: performance.now() - runStarted,
      memory: process.memoryUsage(),
    })
  );
async function qualificationSourceDigest(): Promise<string> {
  const digest = createHash('sha256');
  for (const relative of [
    './graph-native-consumer-reference.ts',
    '../src/__tests__/support/knowledge-query-oracle.ts',
    '../src/__tests__/support/knowledge-search-oracle.ts',
    '../../../engineering/graph/run-native-consumer-references.mjs',
  ]) {
    digest.update(relative + '\0');
    digest.update(await readFile(new URL(relative, import.meta.url)));
    digest.update('\0');
  }
  return digest.digest('hex');
}
const expectedSources: Record<string, string[]> = {
  OpenBot: ['package.json', 'server/src/http-server.ts'],
  goose: ['Cargo.toml', 'crates/goose/src/lib.rs'],
  pnpm: ['package.json', 'pnpm-workspace.yaml'],
  xberg: ['Cargo.toml', 'Package.swift'],
  temporal: ['go.mod', 'service/history/history_engine.go'],
  'semantic-kernel': ['python/pyproject.toml', 'dotnet/src/SemanticKernel.Abstractions/Kernel.cs'],
  'agent-framework': [
    'python/pyproject.toml',
    'dotnet/src/Microsoft.Agents.AI.Abstractions/AIAgent.cs',
  ],
  istio: ['go.mod', 'pilot/pkg/model/context.go'],
};
function git(...args: string[]): string {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
function reference() {
  return { commit: git('rev-parse', 'HEAD'), status: git('status', '--porcelain', '-uall') };
}
function distribution(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    samples: samples.length,
    p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}
const before = reference();
const querySource = new URL('../src/workspace-knowledge-graph-query.ts', import.meta.url);
const querySourceDigest = () =>
  readFile(querySource).then((bytes) => createHash('sha256').update(bytes).digest('hex'));
async function productSourceDigest(): Promise<string> {
  const repository = new URL('../../..', import.meta.url);
  const files: Array<{ id: string; file: URL }> = [];
  const visit = async (base: URL, prefix: string): Promise<void> => {
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (entry.name === '__tests__') continue;
      const file = new URL(entry.name + (entry.isDirectory() ? '/' : ''), base);
      const id = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await visit(file, id);
      else if (entry.isFile() && /\.(?:ts|js|mjs|json)$/u.test(entry.name))
        files.push({ id, file });
    }
  };
  for (const directory of [
    'packages/cli/src',
    'packages/graph/src',
    'packages/shared/src',
    'packages/graph/dist',
  ])
    await visit(new URL(directory + '/', repository), directory);
  const hash = createHash('sha256');
  for (const { id, file } of files.sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(id + '\0');
    hash.update(await readFile(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}
assert.equal(
  before.status,
  '',
  'Reference must be clean; use an isolated checkout for dirty repositories.'
);
const temporary = await mkdtemp(path.join(os.tmpdir(), 'workspai-consumer-reference-'));
process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = path.join(temporary, 'journal');
process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = path.join(temporary, 'snapshots');
const report: Record<string, unknown> = {
  schemaVersion: 'workspai.graph.native-consumer-reference.v1',
  reference: { name, ...before },
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  cacheScope:
    'one process; uncontrolled OS file cache; resident queries after first-query index creation',
  performanceSuperiorityClaimed: false,
  nativeSource: nativeEngineSourceEvidence(),
  queryImplementationSha256: await querySourceDigest(),
  productImplementationSha256: await productSourceDigest(),
  qualificationImplementationSha256: await qualificationSourceDigest(),
  pathOracle: 'independent-typescript-bfs',
  pass: false,
};
try {
  phase('start');
  const now = new Date('2026-10-27T00:00:00.000Z');
  const started = performance.now();
  const topology = await inferWorkspaceDependencyGraph({
    workspacePath: root,
    model: { projects: [{ name, path: '.' }] },
    now,
  });
  const built = await captureGraphConsumerExecution('reference-package-producer', () =>
    buildPackagePrimaryWorkspaceKnowledgeGraph({
      workspacePath: root,
      workspace: { name },
      projects: [{ id: name, path: '.' }],
      now,
      projectTopology: topology,
      source: {
        kind: 'workspace-model',
        artifact: '.workspai/reports/workspace-model.json',
        hashAlgorithm: 'sha256',
        hash: 'a'.repeat(64),
      },
    })
  );
  report.buildWallMs = performance.now() - started;
  phase('package-built');
  const graph = freezeOwnedGraph(built.value);
  phase('graph-frozen');
  const entities = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const proofIds = new Set(graph.proofs.map((proof) => proof.id));
  assert(graph.entities.length > 0 && graph.relations.length > 0);
  assert(graph.providers.every((provider) => provider.status !== 'failed'));
  for (const relation of graph.relations) {
    assert(
      entities.has(relation.from) && entities.has(relation.to),
      `Dangling relation ${relation.id}`
    );
    assert(relation.proofIds.length > 0, `Unproved relation ${relation.id}`);
    assert(
      relation.proofIds.every((id) => proofIds.has(id)),
      `Missing relation proof ${relation.id}`
    );
  }
  for (const entity of graph.entities)
    assert(
      entity.proofIds.every((id) => proofIds.has(id)),
      `Missing entity proof ${entity.id}`
    );
  const verifiedSources = [];
  for (const artifact of expectedSources[name] ?? []) {
    const bytes = await readFile(path.join(root, artifact));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const proof = graph.proofs.find(
      (proof) => proof.artifact === artifact && proof.contentHash === digest
    );
    assert(proof, `Expected source proof with current content hash: ${artifact}`);
    verifiedSources.push({ artifact, sha256: digest });
  }
  report.quality = {
    entities: graph.entities.length,
    relations: graph.relations.length,
    proofs: graph.proofs.length,
    completeness: graph.quality.completeness,
    measured: graph.quality,
    verifiedSources,
    diagnosticCodes: [...new Set(graph.diagnostics.map((diagnostic) => diagnostic.code))].sort(),
  };
  report.producerEvidence = built.evidence;
  const pairs = graph.relations
    .filter((relation) => relation.from !== relation.to)
    .slice(0, 12)
    .map((relation) => [relation.from, relation.to] as const);
  const first = await captureGraphConsumerExecution('reference-first-path', () =>
    query.queryKnowledgePath(graph, ...pairs[0]!)
  );
  assert(first.value.found);
  report.firstPathEvidence = first.evidence;
  report.nativeMemoryCharges = {
    queryIndexBytes: first.evidence.events.find(
      (event) => event.operation === 'workspace-query-index-commit'
    )?.retainedBytes,
    proofLinksPeakBytes: Math.max(
      0,
      ...built.evidence.events
        .filter((event) => event.operation === 'workspace-proof-links-append')
        .map((event) => event.retainedBytes ?? 0)
    ),
    limitation:
      'Rust conservative retained-state charges; separate from sampled process-tree RSS and allocator measurements.',
  };
  phase('first-path');
  let semanticComparisons = 0;
  const checked = await captureGraphConsumerExecution('reference-query-parity', () => {
    for (const projectId of [undefined, name, 'nonexistent-project']) {
      for (const [from, to] of pairs) {
        assert.deepEqual(
          query.queryKnowledgePath(graph, from, to, projectId),
          referencePath(graph, from, to, projectId)
        );
        semanticComparisons += 1;
      }
      for (const text of [
        'language dependency build',
        'rust typescript',
        'configuration',
        'no-such-symbol-987654',
      ]) {
        for (const projection of ['full', 'agent'] as const) {
          const options = { query: text, projectId, projection };
          assert.deepEqual(
            query.searchKnowledgeGraph(graph, options),
            oracle.searchKnowledgeGraph(graph, options)
          );
          semanticComparisons += 1;
        }
      }
      for (const target of [graph.entities[0]!.id, graph.relations[0]!.id, 'missing']) {
        assert.deepEqual(
          query.queryKnowledgeEvidence(graph, target, projectId),
          oracle.queryKnowledgeEvidence(graph, target, projectId)
        );
        semanticComparisons += 1;
      }
    }
  });
  phase('semantic-comparisons');
  report.semanticComparisons = semanticComparisons;
  report.queryOperations = [...new Set(checked.evidence.events.map((event) => event.operation))];
  const pathSamples: number[] = [];
  const searchSamples: number[] = [];
  const measured = await captureGraphConsumerExecution(
    'reference-resident-query-performance',
    () => {
      for (let iteration = 0; iteration < 24; iteration += 1) {
        const pair = pairs[iteration % pairs.length]!;
        let start = performance.now();
        query.queryKnowledgePath(graph, ...pair);
        pathSamples.push(performance.now() - start);
        start = performance.now();
        query.searchKnowledgeGraph(graph, {
          query: 'language dependency build',
          projection: 'agent',
        });
        searchSamples.push(performance.now() - start);
      }
    }
  );
  const selectionBytes = measured.evidence.events
    .filter((event) => event.operation === 'workspace-query-select')
    .map((event) => event.requestBytes ?? 0)
    .sort((a, b) => a - b);
  report.resident = {
    path: distribution(pathSamples),
    search: distribution(searchSamples),
    indexReopens: measured.evidence.events.filter(
      (event) => event.operation === 'workspace-query-index-commit'
    ).length,
    selectionRequestBytes: {
      p50: selectionBytes[Math.ceil(selectionBytes.length * 0.5) - 1],
      max: selectionBytes.at(-1),
    },
  };
  assert.equal((report.resident as { indexReopens: number }).indexReopens, 0);
  phase('resident-queries');
  const writeStarted = performance.now();
  const persistedPath = await writeWorkspaceArtifactJson(
    temporary,
    '.workspai/reports/workspace-knowledge-graph.json',
    graph
  );
  const writeMs = performance.now() - writeStarted;
  const persistedBytes = (await stat(persistedPath)).size;
  phase('snapshot-written');
  const readStarted = performance.now();
  const snapshot = await readNodeWorkspaceSnapshot(persistedPath);
  report.persistedRoundtrip = {
    bytes: persistedBytes,
    writeMs,
    readMs: performance.now() - readStarted,
    pass: snapshot?.bodyDigest === graph.integrity?.graphDigest,
    limitation: 'Includes the produced graph retained during reader materialization.',
  };
  assert(snapshot, 'Native snapshot reader rejected the persisted graph.');
  assert.equal(snapshot.bodyDigest, graph.integrity?.graphDigest);
  const restored = snapshot.value as typeof graph;
  assert.equal(restored.entities.length, graph.entities.length);
  assert.equal(restored.relations.length, graph.relations.length);
  assert.equal(restored.proofs.length, graph.proofs.length);
  phase('snapshot-read');
  report.pass = true;
} catch (error) {
  const causes = [];
  let cause = error instanceof Error ? error.cause : undefined;
  while (cause instanceof Error && causes.length < 8) {
    causes.push(cause.message);
    cause = cause.cause;
  }
  report.error =
    error instanceof Error ? { message: error.message, stack: error.stack, causes } : String(error);
  process.exitCode = 1;
} finally {
  await disposeResidentSessions();
  await rm(temporary, { recursive: true, force: true });
  const after = reference();
  report.referenceUnchanged = JSON.stringify(before) === JSON.stringify(after);
  if (!report.referenceUnchanged) {
    report.pass = false;
    process.exitCode = 1;
  }
  report.sourceUnchanged =
    report.qualificationImplementationSha256 === (await qualificationSourceDigest()) &&
    report.queryImplementationSha256 === (await querySourceDigest()) &&
    report.productImplementationSha256 === (await productSourceDigest()) &&
    (report.nativeSource as { digest: string }).digest === nativeEngineSourceEvidence().digest;
  if (!report.sourceUnchanged) {
    report.pass = false;
    process.exitCode = 1;
  }
  await mkdir(path.dirname(path.resolve(output)), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify({
      name,
      pass: report.pass,
      quality: report.quality,
      resident: report.resident,
      error: report.error,
    })
  );
  if (process.send && process.connected) {
    await waitForMeasurementEndAck('reference-consumer');
    process.disconnect();
  }
}
