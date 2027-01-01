import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import { afterAll, describe, expect, it } from 'vitest';
import { captureGraphConsumerExecution } from '../graph-consumer-execution.js';
import { buildWorkspaceModel, writeWorkspaceModelWithGraph } from '../workspace-model.js';
import { buildWorkspaceAgentContext } from '../workspace-context.js';
import { syncWorkspaceAgentGrounding } from '../workspace-agent-sync.js';
import { buildDoctorGraphDiagnosis } from '../utils/doctor-graph-diagnosis.js';
import { invokeMcpToolForTest } from '../workspace-mcp-serve.js';
import { buildProjectKnowledgeGraphReference } from '../workspace-knowledge-graph-projection.js';
import { buildWorkspaceExplain } from '../workspace-explain.js';
import { planGoalPack } from '../goal-pack.js';
import { beginProofCarryingChange } from '../proof-carrying-change.js';
import {
  buildWorkspaceModelSnapshot,
  writeWorkspaceModelSnapshot,
  diffWorkspaceModel,
  buildWorkspaceImpact,
} from '../workspace-intelligence.js';
import { buildWorkspaceVerify } from '../workspace-verify.js';
import { GRAPH_CONSUMER_SURFACE_IDS } from '../graph-package-consumer-adapter.js';
import { disposeResidentSessions } from '../graph-package-runtime.js';

const receipts: Array<Awaited<ReturnType<typeof captureGraphConsumerExecution>>['evidence']> = [];
let root: string | undefined;
let campaignPassed = false;

async function productSourceDigest(): Promise<string> {
  const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
  const files: Array<[string, string]> = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.name === '__tests__') continue;
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (filename.endsWith('.ts'))
        files.push([
          path.relative(sourceRoot, filename).split(path.sep).join('/'),
          await fs.readFile(filename, 'utf8'),
        ]);
    }
  };
  await visit(sourceRoot);
  const digest = createHash('sha256');
  for (const [filename, text] of files.sort(([a], [b]) => a.localeCompare(b)))
    digest.update(`${filename}\0${text}\0`);
  return digest.digest('hex');
}

afterAll(async () => {
  await disposeResidentSessions();
  if (root) await fs.remove(root);
  const artifact = process.env.WORKSPAI_GRAPH_CONSUMER_AUDIT_ARTIFACT;
  if (artifact)
    await fs.outputJson(
      artifact,
      {
        schemaVersion: 'workspai.graph.consumer-execution-audit.v1',
        status: campaignPassed ? 'passed' : 'failed',
        productSourceDigest: await productSourceDigest(),
        observedAt: new Date().toISOString(),
        scope: 'real product entry functions on one isolated fixture; not every command or branch',
        receipts,
        unobservedRegistrySurfaces: GRAPH_CONSUMER_SURFACE_IDS.filter(
          (id) => !receipts.some((receipt) => receipt.consumer === id && receipt.observed)
        ),
      },
      { spaces: 2 }
    );
});

async function observed<T>(consumer: string, run: () => T | Promise<T>): Promise<T> {
  const result = await captureGraphConsumerExecution(consumer, run);
  receipts.push(result.evidence);
  expect(result.evidence.observed, consumer).toBe(true);
  expect(result.evidence.events.every((event) => /^[a-f0-9]{64}$/u.test(event.digest))).toBe(true);
  return result.value;
}

describe('graph consumer product execution evidence', () => {
  it('observes real producer, reader, project, context, doctor, MCP and goal paths', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-consumer-execution-'));
    const workspacePath = root;
    const projectPath = path.join(root, 'api');
    await fs.outputJson(path.join(root, '.workspai-workspace'), { name: 'execution-audit' });
    await fs.outputJson(path.join(root, '.workspai/workspace.json'), { name: 'execution-audit' });
    await fs.outputJson(path.join(projectPath, '.workspai/project.json'), {
      name: 'api',
      runtime: 'node',
      framework: 'node',
    });
    await fs.outputJson(path.join(projectPath, 'package.json'), {
      name: 'api',
      scripts: { test: 'node --test' },
    });
    await fs.outputFile(
      path.join(projectPath, 'index.ts'),
      'export function ping() { return 1; }\nping();\n'
    );
    const now = new Date();
    const model = await observed('model-generation', () =>
      buildWorkspaceModel({ workspacePath, includeAbsolutePaths: true, now })
    );
    const built = await observed('workspace-graph-generation', () =>
      writeWorkspaceModelWithGraph(model, workspacePath)
    );
    expect(
      receipts
        .find((receipt) => receipt.consumer === 'workspace-graph-generation')!
        .events.some((event) => event.operation === 'workspace-project-graph-merge-plan')
    ).toBe(true);
    expect(
      receipts
        .find((receipt) => receipt.consumer === 'workspace-graph-generation')!
        .events.some((event) => event.operation === 'workspace-knowledge-graph-merge')
    ).toBe(false);
    await observed('source-graph', () =>
      buildProjectKnowledgeGraphReference(built.knowledgeGraph, 'api')
    );
    const context = await observed('context-grounding', () =>
      buildWorkspaceAgentContext({ workspacePath, model, now })
    );
    expect(context.knowledgeGraph.available).toBe(true);
    await observed('agent-synchronization', () =>
      syncWorkspaceAgentGrounding({ workspacePath, model, write: false, now })
    );
    await observed('doctor-repair', () =>
      buildDoctorGraphDiagnosis({ workspacePath, projectPath, projectName: 'api', now })
    );
    await observed('explain', () =>
      buildWorkspaceExplain({
        workspacePath,
        model,
        target: { kind: 'project', project: 'api' },
        now,
      })
    );
    for (const [tool, args] of [
      ['getWorkspaceKnowledgeGraph', {}],
      ['queryWorkspaceEntities', { kind: 'symbol' }],
      ['searchWorkspaceGraph', { query: 'ping', limit: 5 }],
      ['getWorkspaceGraphEvidence', { query: 'ping' }],
      ['findWorkspaceGraphPath', { from: 'api', to: 'ping' }],
    ] as const) {
      await observed('mcp', () => invokeMcpToolForTest(workspacePath, tool, args));
    }
    await observed('graph-entities-evidence', () =>
      invokeMcpToolForTest(workspacePath, 'searchWorkspaceGraph', { query: 'ping' })
    );
    const snapshot = await buildWorkspaceModelSnapshot({ workspacePath, model, now });
    const snapshotPath = await writeWorkspaceModelSnapshot(snapshot, workspacePath);
    await observed('diff', () =>
      diffWorkspaceModel({ workspacePath, fromPath: snapshotPath, now })
    );
    await observed('impact', () =>
      buildWorkspaceImpact({ workspacePath, fromPath: snapshotPath, now })
    );
    await observed('verify', () => buildWorkspaceVerify({ workspacePath, now }));
    const goal = await observed('goal-planning', () =>
      planGoalPack({
        startPath: projectPath,
        workspacePath,
        scope: 'project:api',
        intent: 'Improve ping behavior',
        dryRun: false,
      })
    );
    expect(goal.goalPack.sourceBinding.graph.hash).toBeTruthy();
    await observed('proof-carrying-change', () =>
      beginProofCarryingChange({ workspacePath, goalId: goal.goalPack.id })
    );
    campaignPassed = true;
  }, 60_000);

  it('keeps concurrent observations isolated and never treats registration as execution', async () => {
    const empty = await captureGraphConsumerExecution('registered-only', () => 1);
    expect(empty.evidence.observed).toBe(false);
    const [left, right] = await Promise.all([
      captureGraphConsumerExecution('left', async () => {
        await Promise.resolve();
        return 1;
      }),
      captureGraphConsumerExecution('right', async () => {
        await Promise.resolve();
        return 2;
      }),
    ]);
    expect(left.evidence.events).toEqual([]);
    expect(right.evidence.events).toEqual([]);
  });
});
