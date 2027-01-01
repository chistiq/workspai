import { verifyPackedGraph } from './graph-packed-evidence.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sampleProcessTreeRssAudited } from '../../graph/scripts/process-tree-rss.mjs';

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(cliRoot, '../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspai-primary-package-'));
const modules = path.join(root, 'node_modules');
const installed = path.join(modules, 'workspai');
let passed = false;
const referenceRoots = process.argv.slice(2);
const referenceReports = [];
async function measuredCli(args, cwd, env) {
  const started = performance.now();
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let peakMb = 0;
  let completeSamples = 0;
  let incompleteSamples = 0;
  let terminationReason;
  const sample = () => {
    if (!child.pid) return;
    const observation = sampleProcessTreeRssAudited(child.pid);
    const value = observation.sample;
    if (value.coverage === 'complete') {
      completeSamples++;
      peakMb = Math.max(peakMb, value.mb ?? 0);
    }
    if (value.coverage !== 'exited' && !observation.comparable) incompleteSamples++;
  };
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (stdout.length > 32 * 1024 * 1024) {
      terminationReason = 'harness-stdout-budget';
      child.kill('SIGTERM');
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-65536);
  });
  const timer = setInterval(sample, 20);
  const timeout = setTimeout(() => {
    terminationReason = 'harness-timeout';
    child.kill('SIGTERM');
  }, 300_000);
  sample();
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (status, signal) => {
        clearInterval(timer);
        clearTimeout(timeout);
        if (signal) reject(new Error(`CLI terminated: ${terminationReason ?? signal}`));
        else resolve(status);
      });
    });
    // Streams can finish after exit; wait for close before parsing stdout.
    if (!child.stdout.readableEnded) await new Promise((resolve) => child.once('close', resolve));
    if (code !== 0) throw new Error(`CLI exited ${code}: ${terminationReason ?? stderr}`);
    return {
      value: JSON.parse(stdout),
      wallMs: performance.now() - started,
      sampledTreePeakMb: peakMb || null,
      completeSamples,
      incompleteSamples,
      rssComparable: completeSamples > 0 && incompleteSamples === 0,
      snapshotReads: stderr
        .split(/\r?\n/u)
        .filter((line) => line.startsWith('WORKSPAI_GRAPH_SNAPSHOT_READ '))
        .map((line) => JSON.parse(line.slice('WORKSPAI_GRAPH_SNAPSHOT_READ '.length))),
    };
  } finally {
    clearInterval(timer);
    clearTimeout(timeout);
  }
}

function semanticDigest(graph) {
  const stable = {
    entities: [...graph.entities],
    relations: [...graph.relations],
    proofs: graph.proofs.map(({ observedAt: _time, ...proof }) => proof),
  };
  for (const rows of Object.values(stable)) rows.sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function canonicalArtifactDigest(value) {
  const sort = (entry) =>
    Array.isArray(entry)
      ? entry.map(sort)
      : entry && typeof entry === 'object'
        ? Object.fromEntries(
            Object.keys(entry)
              .sort()
              .map((key) => [key, sort(entry[key])])
          )
        : entry;
  return createHash('sha256')
    .update(JSON.stringify(sort(value)))
    .digest('hex');
}

function assessGraph(graph, repository) {
  const { integrity, ...body } = graph;
  if (
    integrity?.algorithm !== 'sha256' ||
    canonicalArtifactDigest(body) !== integrity.graphDigest ||
    typeof graph.generation?.semanticEpoch !== 'string' ||
    !graph.generation?.scopes?.length
  )
    throw new Error('Reference generation or artifact integrity is missing or inconsistent');
  const ids = new Set(graph.entities.map((entry) => entry.id));
  const proofs = new Set(graph.proofs.map((entry) => entry.id));
  const valid =
    ids.size === graph.entities.length &&
    proofs.size === graph.proofs.length &&
    graph.entities.length > 100 &&
    graph.relations.length > 100 &&
    graph.providers.length > 0 &&
    graph.providers.every(
      (entry) => entry.id.endsWith(':workspai.graph.package') && entry.status !== 'failed'
    ) &&
    graph.relations.every(
      (entry) =>
        ids.has(entry.from) &&
        ids.has(entry.to) &&
        entry.proofIds.length > 0 &&
        entry.proofIds.every((id) => proofs.has(id))
    );
  if (!valid) throw new Error('Reference graph integrity, provenance or non-vacuity failed');
  let verifiedSourceProofs = 0;
  const proofExtensions = {};
  for (const proof of graph.proofs) {
    if (!proof.contentHash || typeof proof.artifact !== 'string') continue;
    const filename = path.resolve(repository, proof.artifact);
    const relative = path.relative(repository, filename);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error(`Proof escaped the isolated reference: ${proof.artifact}`);
    if (!fs.existsSync(filename) || !fs.statSync(filename).isFile()) continue;
    const digest = createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
    if (digest !== proof.contentHash)
      throw new Error(`Proof digest does not match source bytes: ${proof.artifact}`);
    verifiedSourceProofs++;
    const extension = path.extname(filename) || '(none)';
    proofExtensions[extension] = (proofExtensions[extension] ?? 0) + 1;
  }
  if (verifiedSourceProofs < 10) throw new Error('Reference source-proof coverage is vacuous');
  return {
    entities: graph.entities.length,
    relations: graph.relations.length,
    proofs: graph.proofs.length,
    completeness: graph.quality.completeness,
    diagnosticCodes: [...new Set(graph.diagnostics.map((entry) => entry.code))],
    verifiedSourceProofs,
    proofExtensions,
    compatibilitySemanticDigest: semanticDigest(graph),
  };
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.signal || result.status !== 0)
    throw new Error(
      `${command} failed (${result.status}): ${result.error?.message ?? result.stderr ?? ''}`
    );
  return result.stdout;
}
try {
  const npmEntrypoint = process.env.npm_execpath;
  const useEntrypoint = npmEntrypoint && fs.existsSync(npmEntrypoint);
  if (!useEntrypoint && process.platform === 'win32')
    throw new Error('Run check:graph:package-primary through npm on Windows.');
  const npm = useEntrypoint ? process.execPath : 'npm';
  const packed = JSON.parse(
    run(
      npm,
      [
        ...(useEntrypoint ? [npmEntrypoint] : []),
        'pack',
        '--json',
        '--offline',
        '--ignore-scripts',
        '--pack-destination',
        root,
        '--cache',
        path.join(root, 'npm-cache'),
      ],
      { cwd: cliRoot }
    )
  );
  const packageSha256 = createHash('sha256')
    .update(fs.readFileSync(path.join(root, packed[0].filename)))
    .digest('hex');
  fs.mkdirSync(installed, { recursive: true });
  run('tar', [
    '-xzf',
    path.join(root, packed[0].filename),
    '--strip-components=1',
    '-C',
    installed,
  ]);
  // Reuse installed third-party dependencies without granting access to either
  // private workspace package. No network or compiler participates in the probe.
  for (const dependencyRoot of [
    path.join(cliRoot, 'node_modules'),
    path.join(repositoryRoot, 'node_modules'),
  ]) {
    if (!fs.existsSync(dependencyRoot)) continue;
    for (const name of fs.readdirSync(dependencyRoot)) {
      if (name.startsWith('.') || ['@workspai', 'workspai', 'wspai'].includes(name)) continue;
      const destination = path.join(modules, name);
      if (!fs.existsSync(destination))
        fs.symlinkSync(path.join(dependencyRoot, name), destination, 'junction');
    }
  }
  const fixture = path.join(root, 'fixture');
  fs.mkdirSync(fixture);
  fs.writeFileSync(path.join(fixture, 'package.json'), '{"name":"installed-primary"}\n');
  fs.writeFileSync(
    path.join(fixture, 'tsconfig.json'),
    '{ /* fixture compiler paths */ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n'
  );
  fs.mkdirSync(path.join(fixture, 'src'));
  fs.writeFileSync(
    path.join(fixture, 'src/readiness.ts'),
    'export function ready() { return 1; }\n'
  );
  fs.writeFileSync(
    path.join(fixture, 'index.ts'),
    'import { ready } from "@/readiness";\nready();\n'
  );
  fs.mkdirSync(path.join(fixture, 'tests'));
  fs.writeFileSync(path.join(fixture, 'tests/readiness.test.ts'), 'ready();\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{"private":true,"type":"module"}');
  fs.mkdirSync(path.join(root, 'empty-path'));
  const probe = `
    import { buildWorkspaceKnowledgeGraph, GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION } from './node_modules/workspai/dist/internal/graph-package-primary.js';
    import { disposeResidentSessions } from './node_modules/workspai/dist/internal/graph-package-runtime.js';
    try { import.meta.resolve('@workspai/graph'); throw new Error('private-package-visible'); }
    catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
    const graph = await buildWorkspaceKnowledgeGraph({
      workspacePath: ${JSON.stringify(fixture)}, workspace: { name: 'installed-primary' },
      projects: [{ id: 'app', path: '.' }],
      projectTopology: { schemaVersion: 'workspace-dependency-graph.v1', generatedAt: new Date().toISOString(),
        nodes: [{ id: 'app', path: '.' }], edges: [], stats: { nodeCount: 1, edgeCount: 0,
          inferredEdges: 0, contractEdges: 0, manualEdges: 0, authoritativeEdges: 0,
          lowConfidenceEdges: 0, orphanCount: 1, connectedNodeCount: 0, density: 0,
          edgeCoverageRatio: 0, evidenceCoverageRatio: 1, hotspotCount: 0, hasCycle: false } },
      source: { kind: 'workspace-model', artifact: '.workspai/reports/workspace-model.json',
        hashAlgorithm: 'sha256', hash: 'a'.repeat(64) }
    });
    if (!graph.providers.some((provider) => provider.id.endsWith(':workspai.graph.package')))
      throw new Error('package-not-primary');
    if (!graph.proofs.some((proof) => proof.artifact === 'index.ts')) throw new Error('source-proof-missing');
    if (graph.relations.some((relation) => !relation.proofIds.length)) throw new Error('unproven-relation');
    const index = graph.entities.find((entity) => entity.attributes.artifact === 'index.ts');
    const target = graph.entities.find((entity) => entity.kind === 'symbol' && entity.label.includes('ready'));
    if (!index || !target || !graph.relations.some((edge) => edge.kind === 'calls' && edge.from === index.id && edge.to === target.id))
      throw new Error('compiler-path-call-missing');
    if (!graph.entities.some((entity) => entity.attributes.artifact === 'tests/readiness.test.ts' &&
        entity.attributes.referenceSemantics === 'lexical-only' && entity.attributes.referencedIdentifiers?.includes('ready')))
      throw new Error('lexical-test-proof-missing');
    await disposeResidentSessions();
    console.log(JSON.stringify({ status: 'passed', privateGraphInstalled: false,
      producer: 'independent-rust-graph', rendererVersion: GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION,
      nodes: graph.entities.length, edges: graph.relations.length }));
  `;
  fs.writeFileSync(path.join(root, 'probe.mjs'), probe);
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:WORKSPAI_GRAPH_|CARGO|RUST|NODE_OPTIONS|NODE_PATH|PATH$)/iu.test(key)
    )
  );
  environment.PATH = path.join(root, 'empty-path');
  environment.WORKSPAI_GRAPH_READ_DIAGNOSTICS = '1';
  const probeOutput = run(process.execPath, [path.join(root, 'probe.mjs')], {
    cwd: root,
    env: environment,
  });
  const primaryProof = JSON.parse(probeOutput);
  if (typeof primaryProof.rendererVersion !== 'string')
    throw new Error('Installed renderer identity is missing');
  process.stdout.write(probeOutput);
  fs.writeFileSync(path.join(fixture, '.workspai-workspace'), '');
  const cliResult = JSON.parse(
    run(
      process.execPath,
      [
        path.join(installed, 'dist/index.js'),
        'workspace',
        'graph',
        'entities',
        '--kind',
        'symbol',
        '--refresh-graph',
        '--json',
      ],
      { cwd: fixture, env: environment }
    )
  );
  if (
    !Array.isArray(cliResult.entities) ||
    !cliResult.entities.some(
      (entity) =>
        entity.label.includes('ready') &&
        entity.attributes?.renderer === primaryProof.rendererVersion
    )
  )
    throw new Error('Installed CLI command did not use the independent package producer');
  process.stdout.write(
    `${JSON.stringify({ status: 'passed', surface: 'installed-cli-command', symbolCount: cliResult.entities.length })}\n`
  );
  for (const reference of referenceRoots) {
    const sourceRoot = fs.realpathSync(reference);
    const head = run('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot }).trim();
    if (run('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: sourceRoot }).trim())
      throw new Error(`Reference must be clean: ${sourceRoot}`);
    const name = path.basename(sourceRoot);
    const isolated = path.join(root, `reference-${referenceReports.length}`);
    fs.mkdirSync(isolated);
    const archive = path.join(root, `reference-${referenceReports.length}.tar`);
    run('git', ['archive', '--format=tar', `--output=${archive}`, head], { cwd: sourceRoot });
    run('tar', ['-xf', archive, '-C', isolated]);
    fs.writeFileSync(path.join(isolated, '.workspai-workspace'), '');
    const args = [
      path.join(installed, 'dist/index.js'),
      'workspace',
      'graph',
      'entities',
      '--limit',
      '100',
      '--json',
    ];
    const exportPath = path.join(root, `reference-${referenceReports.length}-export.json`);
    const cold = await measuredCli(
      [
        path.join(installed, 'dist/index.js'),
        'workspace',
        'graph',
        'emit',
        '--output',
        exportPath,
        '--refresh-graph',
        '--json',
      ],
      isolated,
      environment
    );
    const graphPath = path.join(isolated, '.workspai/reports/workspace-knowledge-graph.json');
    const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    const persistedGraphDigest = createHash('sha256')
      .update(fs.readFileSync(graphPath))
      .digest('hex');
    const quality = assessGraph(graph, isolated);
    const warm = await measuredCli(args, isolated, environment);
    // An unchanged artifact alone cannot prove reuse: a rejected snapshot can
    // trigger a full in-memory rebuild without rewriting the persisted file.
    if (
      warm.snapshotReads.length !== 1 ||
      warm.snapshotReads[0].status !== 'hit' ||
      warm.snapshotReads[0].integrityAuthority !== 'rust'
    )
      throw new Error(
        `Persisted query did not reuse its snapshot: ${name}: ${JSON.stringify(warm.snapshotReads)}`
      );
    if (
      createHash('sha256').update(fs.readFileSync(graphPath)).digest('hex') !== persistedGraphDigest
    )
      throw new Error(`Persisted query rebuilt or changed the graph artifact: ${name}`);
    const warmQuality = assessGraph(JSON.parse(fs.readFileSync(graphPath, 'utf8')), isolated);
    if (quality.compatibilitySemanticDigest !== warmQuality.compatibilitySemanticDigest)
      throw new Error(`Persisted read changed graph semantics: ${name}`);
    const emittedGraph = JSON.parse(fs.readFileSync(exportPath, 'utf8')).knowledgeGraph;
    const persistedEntitiesById = new Map(graph.entities.map((entity) => [entity.id, entity]));
    if (
      !emittedGraph ||
      semanticDigest(emittedGraph) !== quality.compatibilitySemanticDigest ||
      !warm.value.entities.length ||
      warm.value.entities.some((entry) => {
        const stored = persistedEntitiesById.get(entry.id);
        return !stored || canonicalArtifactDigest(stored) !== canonicalArtifactDigest(entry);
      })
    )
      throw new Error(`Emitted graph, persisted graph and entity query disagree: ${name}`);
    if (
      run('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot }).trim() !== head ||
      run('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: sourceRoot }).trim()
    )
      throw new Error(`Reference drift: ${name}`);
    referenceReports.push({
      name,
      head,
      sourceClean: true,
      isolatedArchive: true,
      persistedArtifactUnchanged: true,
      quality,
      cold: { ...cold, value: undefined },
      persistedRead: { ...warm, value: undefined },
      latencyObjective: {
        maxWallMs: 3000,
        coldBuildMet: cold.wallMs <= 3000,
        persistedReadMet: warm.wallMs <= 3000,
        scope: 'single observed run, not a worst-case or cross-repository guarantee',
      },
      performanceComparison: false,
    });
    const report = {
      schemaVersion: 'workspai.installed-graph-reference.v1',
      measuredAt: new Date().toISOString(),
      packageSha256,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      timingScope:
        'fresh-process public CLI cold emit+persist / bounded persisted entity query; different operations, not resident warm',
      rssScope: 'external 20ms process-tree samples, not an exact allocator high-water mark',
      producer: 'independent-rust-graph',
      privateGraphInstalled: false,
      rustToolchainAvailable: false,
      references: referenceReports,
    };
    fs.writeFileSync(
      path.join(os.tmpdir(), 'workspai-installed-graph-references.json'),
      `${JSON.stringify(report, null, 2)}\n`
    );
    process.stdout.write(`${JSON.stringify(referenceReports.at(-1))}\n`);
  }
  verifyPackedGraph({
    installed,
    packageSha256,
    primaryProof,
    symbolCount: cliResult.entities.length,
    retain: process.env.WORKSPAI_PACKED_GRAPH_EVIDENCE === '1',
  });
  passed = true;
} finally {
  if (passed) fs.rmSync(root, { recursive: true, force: true });
  else process.stderr.write(`Installed primary probe retained at ${root}\n`);
}
