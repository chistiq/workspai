import fs from 'node:fs';
import path from 'node:path';

import {
  resolveProjectWorkspaceSync,
  type ResolvedProjectWorkspace,
} from './project-workspace-link.js';
import { assertJsonSchemaContract } from './utils/json-schema-contract.js';
import { normalizeRegistryPath } from './utils/registry-path.js';
import { scopedProjectPath } from './utils/scoped-project-path.js';
import {
  readWorkspaceContract,
  WORKSPACE_CONTRACT_PATH,
  type WorkspaceContractProject,
} from './utils/workspace-contract.js';
import { hasWorkspaceRootMarkers } from './utils/workspace-paths.js';

const MAX_SELECTION_CONTRACT_BYTES = 1024 * 1024;
const MAX_SELECTION_CANDIDATES = 6;
const MAX_SELECTION_PROBES = 24;

export type WorkspaceProjectCandidate = { project: string; rootFromWorkspace: string };

/** A workspace's own manifests are setup evidence unless its root is also a verified project. */
export function requiresWorkspaceMemberSelection(
  selectedRoot: string,
  binding: ResolvedProjectWorkspace | null
): boolean {
  if (!hasWorkspaceRootMarkers(selectedRoot)) return false;
  return (
    !binding?.projectPath ||
    normalizeRegistryPath(binding.projectPath) !== normalizeRegistryPath(selectedRoot)
  );
}

export async function workspaceProjectCandidates(
  workspaceRoot: string,
  task: string
): Promise<WorkspaceProjectCandidate[]> {
  const contractPath = scopedProjectPath(workspaceRoot, WORKSPACE_CONTRACT_PATH);
  if (!contractPath) return [];

  try {
    const stat = await fs.promises.stat(contractPath);
    if (!stat.isFile() || stat.size > MAX_SELECTION_CONTRACT_BYTES) return [];
    const { contract } = await readWorkspaceContract({
      workspacePath: workspaceRoot,
      contractPath,
    });
    assertJsonSchemaContract(
      contract,
      'contracts/workspace-contract.v1.json',
      'Workspace contract'
    );

    // Prompt words order known members for display. They cannot select a project.
    const mentioned = new Set(
      task
        .normalize('NFKC')
        .toLowerCase()
        .match(/[\p{L}\p{N}_-]+/gu)
    );
    const named: WorkspaceContractProject[] = [];
    const remaining: WorkspaceContractProject[] = [];
    for (const project of contract.projects) {
      const { slug, relativePath, externalPath } = project;
      if (
        externalPath !== undefined ||
        /^(?:external|\.workspai|\.rapidkit|\.git)(?:\/|$)/iu.test(relativePath) ||
        /[\\:\p{C}]/u.test(relativePath) ||
        relativePath.split('/').some((part) => !part || part === '.' || part === '..') ||
        /\p{C}/u.test(slug) ||
        Buffer.byteLength(slug, 'utf8') > 128 ||
        Buffer.byteLength(relativePath, 'utf8') > 240
      ) {
        continue;
      }
      const group = mentioned.has(slug.normalize('NFKC').toLowerCase()) ? named : remaining;
      group.push(project);
    }
    const candidates = new Map<string, WorkspaceProjectCandidate>();
    for (const { slug, relativePath } of [...named, ...remaining].slice(0, MAX_SELECTION_PROBES)) {
      try {
        const memberRoot = path.join(workspaceRoot, relativePath);
        const physicalRoot = fs.realpathSync(memberRoot);
        if (
          path.relative(workspaceRoot, physicalRoot).split(path.sep).join('/') !== relativePath ||
          !fs.statSync(physicalRoot).isDirectory()
        ) {
          continue;
        }
        const binding = resolveProjectWorkspaceSync({
          startPath: physicalRoot,
          requireProjectMembership: true,
        });
        if (
          binding?.projectPath &&
          normalizeRegistryPath(binding.workspacePath) === normalizeRegistryPath(workspaceRoot) &&
          normalizeRegistryPath(binding.projectPath) === normalizeRegistryPath(physicalRoot)
        ) {
          candidates.set(relativePath, { project: slug, rootFromWorkspace: relativePath });
          if (candidates.size === MAX_SELECTION_CANDIDATES) break;
        }
      } catch {
        // A missing or unreadable member supplies no selection hint.
      }
    }
    return [...candidates.values()];
  } catch {
    return [];
  }
}
