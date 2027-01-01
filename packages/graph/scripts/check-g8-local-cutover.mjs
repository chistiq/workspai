import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hostBinaryBasename } from './cargo-target-root.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const json = (file) => JSON.parse(read(file));

export function auditLocalCutover() {
  const failures = [];
  const decision = json('packages/graph/governance/g8-local-replacement.v1.json');
  if (
    decision.schemaVersion !== 'workspai.graph.local-replacement-decision.v1' ||
    decision.scope !== 'independent-worktree' ||
    decision.authorization !== 'explicit-user-instruction' ||
    decision.packagePrimary !== true ||
    decision.runtimeMode !== 'package-primary-local' ||
    decision.graphAuthority !== 'independent-rust-graph' ||
    decision.silentFallback !== 'prohibited' ||
    decision.npmPublication !== 'prohibited' ||
    decision.remoteMatrixAdmission !== false
  )
    failures.push('Invalid local replacement authority or publication boundary');
  for (const file of [
    'packages/cli/src/index.ts',
    'packages/cli/src/workspace-model.ts',
    'packages/cli/src/utils/workspace-contract.ts',
  ]) {
    const source = read(file);
    if (
      !source.includes('graph-package-consumer-adapter.js') ||
      /import\(['"][^'"]*workspace-knowledge-graph\.js['"]\)/u.test(source)
    )
      failures.push(`${file}: production generator must use the graph consumer control adapter`);
  }
  const primary = read(decision.producer);
  if (
    !primary.includes('buildPreparedProjectPackageGraph(') ||
    !primary.includes('primary: true') ||
    !primary.includes('GRAPH_PACKAGE_PRIMARY_INPUT_DRIFT') ||
    /\breturn\s+buildWorkspaceKnowledgeGraph\(/u.test(primary)
  )
    failures.push('Primary producer missing strict Rust execution or input-drift boundary');
  const adapter = read('packages/cli/src/graph-package-consumer-adapter.ts');
  if (
    !adapter.includes('GRAPH_CONSUMER_PACKAGE_PRIMARY = true as const') ||
    !adapter.includes("from './graph-package-primary.js'")
  )
    failures.push('Consumer adapter still advertises or calls the previous producer');
  const manifest = json('packages/graph/package.json');
  if (!manifest.private || manifest.scripts.prepublishOnly !== 'node scripts/refuse-publish.mjs')
    failures.push('Local cutover must not authorize npm publication');
  const registry = json('independent-packages.json').packages.find(
    (entry) => entry.name === '@workspai/graph'
  );
  if (registry?.cliRuntimeIntegration !== 'package-primary-local')
    failures.push('Registry missing local primary mode');
  for (const name of ['graph-engine.wasm', hostBinaryBasename('graph-compose-graph')]) {
    const file = path.join(root, 'packages/graph/dist/native', name);
    if (!fs.existsSync(file) || !fs.existsSync(`${file}.sha256`)) {
      failures.push(`Missing offline native artifact: ${name}`);
      continue;
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (fs.readFileSync(`${file}.sha256`, 'utf8').trim().split(/\s/u)[0] !== actual)
      failures.push(`Native digest mismatch: ${name}`);
  }
  return {
    schemaVersion: 'workspai.graph.local-cutover-audit.v1',
    stage: 'G8',
    authorizedRuntimeMode: 'package-primary-local',
    currentGraphAuthority: 'independent-rust-graph',
    nextStageAuthorized: false,
    runtimeMode: 'package-primary-local',
    status: failures.length ? 'invalid' : 'local-primary',
    admitted: false,
    remoteMatrixAdmission: false,
    npmPublication: 'prohibited',
    failures,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = auditLocalCutover();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.failures.length) process.exitCode = 1;
}
