import fs from 'node:fs/promises';
import path from 'node:path';

import { WORKSPACE_INTELLIGENCE_ARTIFACTS as artifacts } from './contracts/workspace-intelligence-runtime-registry.js';
import { resolveProjectWorkspaceSync } from './project-workspace-link.js';
import { withWorkspaceArtifactLock } from './utils/artifact-path-compat.js';
import { normalizeRegistryPath } from './utils/registry-path.js';
import { inspectWorkspaceKnowledgeGraphInputs } from './workspace-knowledge-graph.js';
import { workspaceModelProjectRoot } from './workspace-knowledge-graph-projection.js';
import {
  isAgentTaskGraphRefreshEligible,
  readWorkspaceKnowledgeGraphSnapshot,
} from './workspace-knowledge-graph-snapshot.js';
import { hashCanonicalJson } from './workspace-model-hash.js';
import {
  buildWorkspaceModel,
  createWorkspaceModelBuildProvenance,
  workspaceModelProjectTopology,
  writeWorkspaceModel,
  type WorkspaceModel,
} from './workspace-model.js';

function modelProjectRoots(workspacePath: string, model: WorkspaceModel): string[] {
  return model.projects
    .map((project) => `${project.name}\0${workspaceModelProjectRoot(workspacePath, project)}`)
    .sort();
}

/** Refresh one verified stale project while retaining the workspace-wide evidence binding. */
export async function refreshAgentTaskGraph(input: {
  workspacePath: string;
  projectPath: string;
  project: string;
}): Promise<boolean> {
  const workspacePath = await fs.realpath(input.workspacePath);
  const projectPath = await fs.realpath(input.projectPath);
  const bound = (): boolean => {
    const membership = resolveProjectWorkspaceSync({
      startPath: projectPath,
      explicitWorkspacePath: workspacePath,
      strict: true,
      requireProjectMembership: true,
    });
    return (
      !!membership?.projectPath &&
      normalizeRegistryPath(membership.projectPath) === normalizeRegistryPath(projectPath) &&
      normalizeRegistryPath(membership.workspacePath) === normalizeRegistryPath(workspacePath)
    );
  };

  return withWorkspaceArtifactLock(workspacePath, artifacts.intelligenceRun, async () => {
    if (!bound()) return false;
    const observed = await readWorkspaceKnowledgeGraphSnapshot(workspacePath, {
      includeInputDiagnostics: true,
      includeRefreshBase: true,
    });
    // Another opted-in request may have published current evidence while waiting.
    if (observed.status === 'hit') return true;
    const base = observed.refreshBase;
    if (!base || !isAgentTaskGraphRefreshEligible(observed, input.project)) return false;
    if (
      base.modelPath !== path.join(workspacePath, artifacts.model) ||
      base.graphPath !== path.join(workspacePath, artifacts.knowledgeGraph)
    ) {
      return false;
    }
    const selected = base.model.projects.filter(({ name }) => name === input.project);
    const topology = workspaceModelProjectTopology(base.model);
    const inputScopes = base.graph.source.inputs?.scopes;
    const observedHash = observed.inputValidation?.findings[0]?.actualHash;
    if (
      selected.length !== 1 ||
      !topology ||
      !inputScopes ||
      !observedHash ||
      normalizeRegistryPath(workspaceModelProjectRoot(workspacePath, selected[0])) !==
        normalizeRegistryPath(projectPath)
    ) {
      return false;
    }
    const peerModels = new Map(
      base.model.projects
        .filter(({ name }) => name !== input.project)
        .map((project) => [
          path
            .relative(workspacePath, workspaceModelProjectRoot(workspacePath, project))
            .split(path.sep)
            .join('/') || '.',
          project,
        ])
    );
    const model = await buildWorkspaceModel({
      workspacePath,
      includeAbsolutePaths: selected[0].absolutePath !== undefined,
      includeEvidence: true,
      observableScanDepth: base.model.discovery?.observableScanDepth,
      reuseProjectModels: peerModels,
      incrementalGraph: {
        previousGraph: topology,
        changedProjectIds: new Set([input.project]),
        structuralChange: false,
      },
    });
    if (
      JSON.stringify(modelProjectRoots(workspacePath, model)) !==
      JSON.stringify(modelProjectRoots(workspacePath, base.model))
    ) {
      return false;
    }

    const peerScopes = (scopes: typeof inputScopes): string =>
      hashCanonicalJson(
        scopes.filter((scope) => scope.kind !== 'project' || scope.id !== input.project)
      );
    const expectedPeers = peerScopes(inputScopes);
    const modelHash = hashCanonicalJson(base.model);
    const graphHash = hashCanonicalJson(base.graph);
    await writeWorkspaceModel(
      {
        ...model,
        build: createWorkspaceModelBuildProvenance({
          mode: 'incremental',
          engineStatus: 'incremental',
        }),
      },
      workspacePath,
      {
        removeLegacyProjectGraphs: false,
        beforePublish: async (graph) => {
          // Guard the transaction under the publication lock shared by every model writer.
          const [currentModel, currentGraph] = await Promise.all([
            fs.readFile(base.modelPath, 'utf8'),
            fs.readFile(base.graphPath, 'utf8'),
          ]);
          const inputs = graph.source.inputs;
          const selectedScope = inputs?.scopes.find(
            ({ kind, id }) => kind === 'project' && id === input.project
          );
          if (
            !bound() ||
            !inputs ||
            selectedScope?.hash !== observedHash ||
            peerScopes(inputs.scopes) !== expectedPeers ||
            hashCanonicalJson(JSON.parse(currentModel)) !== modelHash ||
            hashCanonicalJson(JSON.parse(currentGraph)) !== graphHash
          ) {
            throw new Error('The canonical evidence or refresh scope changed during publication.');
          }
          const live = await inspectWorkspaceKnowledgeGraphInputs({
            workspacePath,
            projects: model.projects.map(({ name, path, absolutePath }) => ({
              id: name,
              path,
              ...(absolutePath ? { absolutePath } : {}),
            })),
            expected: inputs,
            preserveReadErrors: true,
          });
          if (!live.matches) throw new Error('Graph inputs changed during refresh.');
        },
      }
    );
    return true;
  });
}
