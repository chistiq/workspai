import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createNodeGraphFileSource } from '../src/adapters/node/repository-file-source.ts';
import { GRAPH_STANDARD_REPO_BUILD_POLICY } from '../src/application/index.ts';

const openBotRoot =
  process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ??
  '/home/opendesxi/Documents/InWork/Reference/OpenBot';
if (!existsSync(openBotRoot)) process.exit(0);

const policy = GRAPH_STANDARD_REPO_BUILD_POLICY;
const bounds = {
  root: openBotRoot,
  maxFiles: policy.limits.maxFiles,
  maxTotalBytes: policy.limits.maxTotalBytes,
  maxFileBytes: policy.limits.maxFileBytes,
  maxDepth: policy.limits.maxDepth,
  maxDirectoryEntries: policy.limits.maxDirectoryEntries,
  excludedDirectories: policy.excludedDirectories,
  sensitiveFiles: 'omit-known' as const,
};
const source = createNodeGraphFileSource();

const t0 = performance.now();
const full = await source.inventory(bounds);
const fullMs = performance.now() - t0;

const known = full.membershipLocators ?? [];
const t1 = performance.now();
const probe = await source.inventory({
  ...bounds,
  onlyLocators: [],
  knownLocators: known,
  membershipProbe: true,
});
const probeMs = performance.now() - t1;

console.log(
  JSON.stringify(
    {
      fullMs: Math.round(fullMs),
      probeMs: Math.round(probeMs),
      hashedFull: full.hashedFiles,
      hashedProbe: probe.hashedFiles,
      inputsFull: full.inputs.length,
      inputsProbe: probe.inputs.length,
      membership: known.length,
    },
    null,
    2
  )
);
