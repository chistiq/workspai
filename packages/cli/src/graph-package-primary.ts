import {
  createWorkspaceKnowledgeGraphGeneration,
  sealWorkspaceKnowledgeGraph,
} from './workspace-knowledge-graph-generation.js';
import { normalizeGraphProjects } from './graph-project-identity.js';
import path from 'node:path';
import { stat } from 'node:fs/promises';
import type { BuildWorkspaceKnowledgeGraphOptions } from './workspace-knowledge-graph.js';
import {
  computeWorkspaceKnowledgeGraphInputFingerprint,
  resolveWorkspaceGraphScopes,
  knowledgeEntityId,
  isWorkspaceGraphManifest,
  workspaceKnowledgeGraphIncludesInput,
} from './workspace-knowledge-graph.js';
import type {
  WorkspaceKnowledgeEntity,
  WorkspaceKnowledgeGraph,
} from './contracts/workspace-knowledge-graph-contract.js';
import { WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION } from './contracts/workspace-knowledge-graph-contract.js';
import { buildPreparedProjectPackageGraph } from './graph-package-project-build.js';
import { renderCanonicalGraphAsWorkspaceKnowledgeGraph } from './graph-package-compatibility-renderer.js';
import { hashCanonicalJson } from './workspace-model-hash.js';
import { resolveWorkspaceProjectFilesystemPath } from './utils/workspace-project-paths.js';
import {
  executeWorkspaceAlgorithm,
  mergeWorkspaceKnowledgeRecords,
} from './graph-package-workspace-algorithms.js';
import { createNodeGraphFileSource } from './graph-package-runtime.js';
import { scopedProjectPath } from './utils/scoped-project-path.js';
import { recordGraphConsumerExecution } from './graph-consumer-execution.js';
export { GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION } from './workspace-knowledge-graph-generation.js';

const TEST_SOURCE_LIMIT = 2 * 1024 * 1024;
const TEST_SOURCE_DIRECTORIES = new Set([
  'test',
  'tests',
  'spec',
  'specs',
  'e2e',
  'integration',
  'integration-tests',
  'integration_tests',
  '__tests__',
]);
const NON_TEST_SOURCE_DIRECTORIES = new Set([
  'fixture',
  'fixtures',
  '__fixtures__',
  'testdata',
  'examples',
  'samples',
  'worked',
]);
type TestSourceReferences = {
  language: string | null;
  identifiers: string[];
  truncated: boolean;
};

function isTestSource(artifact: string): boolean {
  const segments = artifact.toLowerCase().split('/');
  const name = segments.pop()!;
  if (segments.some((segment) => NON_TEST_SOURCE_DIRECTORIES.has(segment))) return false;
  if (
    !/\.(?:[cm]?[jt]sx?|py|go|rs|[ch]|cc|cpp|cxx|hh|hpp|hxx|m|mm|java|cs|kt|kts|php|rb|swift|exs?)$/u.test(
      name
    )
  )
    return false;
  return (
    segments.some((segment) => TEST_SOURCE_DIRECTORIES.has(segment)) ||
    /(?:\.test|\.spec|_test)\.[a-z0-9]+$/u.test(name) ||
    /^(?:test_.+|tests?|specs?)\.[a-z0-9]+$/u.test(name) ||
    /(?:tests?|specs?)\.(?:cs|java|kts?)$/u.test(name)
  );
}

async function readTestSourceReferences(graph: WorkspaceKnowledgeGraph, root: string) {
  const candidates = graph.entities.filter(
    ({ kind, attributes }) =>
      kind === 'file' &&
      typeof attributes.artifact === 'string' &&
      isTestSource(attributes.artifact)
  );
  const locators = new Set(candidates.map(({ attributes }) => attributes.artifact as string));
  const digests = new Map<string, string>();
  for (const { artifact, contentHash } of graph.proofs) {
    if (locators.has(artifact) && contentHash && /^[a-f0-9]{64}$/u.test(contentHash))
      digests.set(artifact, contentHash);
  }
  const source = createNodeGraphFileSource();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const results = new Map<string, TestSourceReferences>();
  let remainingBytes = 32 * 1024 * 1024;
  let truncated = 0;
  const ordered = [...locators].sort();
  for (const locator of ordered.slice(0, 2000)) {
    const digest = digests.get(locator);
    const physical = digest && scopedProjectPath(root, locator);
    if (!digest || !physical) continue;

    let text: string;
    try {
      const info = await stat(physical);
      if (!info.isFile() || info.size > Math.min(TEST_SOURCE_LIMIT, remainingBytes)) continue;
      remainingBytes -= info.size;
      text = decoder.decode(
        await source.read(
          root,
          {
            locator,
            mediaType: 'text/plain',
            byteLength: info.size,
            digest: { algorithm: 'sha256', value: digest },
          },
          { maxBytes: TEST_SOURCE_LIMIT }
        )
      );
    } catch {
      // The file remains discoverable, but there is no current lexical evidence.
      continue;
    }
    const result = executeWorkspaceAlgorithm({
      operation: 'workspace-test-source-references',
      locator,
      source: text,
    }) as TestSourceReferences;
    if (result.language !== null) {
      results.set(locator, result);
      if (result.truncated) truncated += 1;
    }
  }
  const omitted = locators.size - results.size;
  return { results, omitted, truncated };
}

function fileMetadataProjection(
  entities: readonly WorkspaceKnowledgeEntity[],
  prefix: string,
  testReferences: ReadonlyMap<string, TestSourceReferences>
) {
  const manifestsByDirectory = new Map<string, string[]>();
  for (const entity of entities) {
    const artifact = entity.attributes.artifact;
    if (typeof artifact !== 'string' || !isWorkspaceGraphManifest(artifact)) continue;
    const directory = path.posix.dirname(artifact);
    const manifests = manifestsByDirectory.get(directory) ?? [];
    const location = path.posix.join(prefix, artifact);
    if (!manifests.includes(location)) manifests.push(location);
    manifestsByDirectory.set(directory, manifests);
  }

  return (entity: WorkspaceKnowledgeEntity): WorkspaceKnowledgeEntity['attributes'] => {
    const attributes = entity.attributes;
    const artifact = attributes.artifact;
    if (typeof artifact !== 'string') return attributes;
    const location = path.posix.join(prefix, artifact);
    let directory = path.posix.dirname(artifact);
    while (directory !== '.' && !manifestsByDirectory.has(directory)) {
      const parent = path.posix.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    const manifests = manifestsByDirectory.get(directory);
    const test = entity.kind === 'file' ? testReferences.get(artifact) : undefined;
    const testFile = entity.kind === 'file' && isTestSource(artifact);
    return {
      ...attributes,
      artifact: location,
      ...(typeof attributes.path === 'string' ? { path: location } : {}),
      ...(testFile ? { role: 'test' } : {}),
      ...(test
        ? {
            language: test.language!,
            referencedIdentifiers: test.identifiers,
            referenceSemantics: 'lexical-only',
          }
        : {}),
      ...(manifests?.length ? { packageManifests: [...manifests].sort() } : {}),
    };
  };
}

/** One production producer. Errors never invoke the previous TypeScript composer. */
export async function buildPackagePrimaryWorkspaceKnowledgeGraph(
  options: BuildWorkspaceKnowledgeGraphOptions
): Promise<WorkspaceKnowledgeGraph> {
  const workspacePath = path.resolve(options.workspacePath);
  const generatedAt = (options.now ?? new Date()).toISOString();
  const resolvedProjects = options.projects.map((project) => {
    const contractProject = options.contract?.projects.find(
      (entry) => entry.slug === project.id || entry.relativePath === project.path
    );
    const absolutePath = project.absolutePath ?? contractProject?.externalPath;
    return {
      ...project,
      absolutePath: resolveWorkspaceProjectFilesystemPath(workspacePath, project.path, {
        ...(absolutePath ? { absolutePath } : {}),
      }),
    };
  });
  const normalizedProjects = normalizeGraphProjects(resolvedProjects, options.projectTopology);
  const projects = normalizedProjects.projects;
  const boundaries = resolveWorkspaceGraphScopes(workspacePath, projects);
  const projectTopology = normalizedProjects.topology;
  const topologyIds = new Set(projectTopology.nodes.map((node) => node.id));
  if (projects.some((project) => !topologyIds.has(project.id)))
    throw new Error('GRAPH_PACKAGE_PRIMARY_TOPOLOGY_ENDPOINT: unknown project.');
  const fingerprintRequest = {
    workspacePath,
    projects,
    projectFileLimit: options.inventoryFileLimitPerProject ?? 100_000,
    workspaceFileLimit: options.inventoryFileLimitPerProject ?? 100_000,
  };
  const before = await computeWorkspaceKnowledgeGraphInputFingerprint(fingerprintRequest);
  const graphs: WorkspaceKnowledgeGraph[] = [];
  const builtScopeIds: string[] = [];
  const missingScopes: string[] = [];
  let boundedTestEvidence = false;
  const workspaceFiles = before.scopes.find((scope) => scope.kind === 'workspace')?.fileCount ?? 0;
  const extractionScopes = projects.map((project) => {
    const boundary = boundaries.projects.get(project.id);
    if (!boundary) throw new Error(`Missing graph boundary for project ${project.id}.`);
    return { ...project, boundary };
  });
  if (
    (workspaceFiles > 0 || projects.length === 0) &&
    !boundaries.workspace.excludedRoots.includes(boundaries.workspace.root)
  ) {
    extractionScopes.push({
      id: `workspace-root-${hashCanonicalJson(options.workspace.name).slice(0, 16)}`,
      path: '.',
      absolutePath: workspacePath,
      boundary: boundaries.workspace,
    });
  }
  for (const project of extractionScopes) {
    try {
      if (!(await stat(project.absolutePath)).isDirectory())
        throw new Error('GRAPH_PACKAGE_PRIMARY_ROOT_NOT_DIRECTORY');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      missingScopes.push(project.id);
      continue;
    }
    const built = await buildPreparedProjectPackageGraph({
      context: {
        projectId: `project-${hashCanonicalJson(project.id).slice(0, 32)}`,
        projectRoot: project.boundary.root,
        workspaceId: `workspace-${hashCanonicalJson(options.workspace.name).slice(0, 24)}`,
      },
      primary: true,
      includeInput: (locator) =>
        // Ignore policy is fingerprinted, but agent grounding also updates it;
        // it is not a source architecture entity.
        path.posix.basename(locator) !== '.gitignore' &&
        workspaceKnowledgeGraphIncludesInput(project.absolutePath, locator),
      excludedProjectRoots: project.boundary.excludedRoots,
    });
    if ((built.status !== 'complete' && built.status !== 'partial') || !built.comparison) {
      throw new Error(
        `GRAPH_PACKAGE_PRIMARY_BUILD_FAILED: ${project.id}: ${built.status}: native=${built.nativeAttempt?.causeCode ?? built.nativeAttempt?.rejection.code ?? 'unavailable'}: ${built.diagnostics?.map((item) => `${item.code}: ${item.message}`).join('; ')}`
      );
    }
    const packageInputsDigest = built.comparison.graph.generation.inputsDigest.value;
    const graph = renderCanonicalGraphAsWorkspaceKnowledgeGraph({
      projectId: project.id,
      workspaceName: options.workspace.name,
      generatedAt,
      package: built.comparison,
      projectTopology,
      sourceBinding: {
        status: 'bound',
        modelHash: options.source.hash,
        packageInputsDigest,
        bindingDigest: hashCanonicalJson({ modelHash: options.source.hash, packageInputsDigest }),
      },
    });
    // Each package has its own proof sequence and repository-relative locators.
    // Namespace at the compatibility boundary, never in the Rust graph itself.
    const isWorkspaceScope = project.boundary === boundaries.workspace;
    const entityIds = new Map(
      graph.entities.map((entity) => [
        entity.id,
        entity.kind === 'workspace'
          ? knowledgeEntityId('workspace', `workspace:${options.workspace.name}`)
          : entity.kind === 'project'
            ? isWorkspaceScope
              ? knowledgeEntityId('workspace', `workspace:${options.workspace.name}`)
              : knowledgeEntityId('project', `project:${project.id}`)
            : `${project.id}:${entity.id}`,
      ])
    );
    const proofIds = new Map(graph.proofs.map((proof) => [proof.id, `${project.id}:${proof.id}`]));
    const relative = path.relative(workspacePath, project.absolutePath).split(path.sep).join('/');
    const prefix = relative === '..' || relative.startsWith('../') ? project.path : relative;
    const scopedProjectEntity = isWorkspaceScope
      ? undefined
      : knowledgeEntityId('project', `project:${project.id}`);
    graph.diagnostics = graph.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      // Keep the v1 consumer code for a structurally unresolved local import.
      ...(diagnostic.code === 'graph.ecmascript-local-import-unresolved'
        ? { code: 'graph.provider.source_structure.unresolved_local_imports' }
        : {}),
      ...(scopedProjectEntity ? { entityIds: [scopedProjectEntity] } : {}),
    }));
    const testReferences = await readTestSourceReferences(graph, project.absolutePath);
    if (testReferences.omitted || testReferences.truncated) {
      boundedTestEvidence = true;
      graph.diagnostics.push({
        code: 'graph.package.test_source_evidence_bounded',
        severity: 'info',
        message: `Lexical test evidence is incomplete for ${testReferences.omitted} file(s) and truncated for ${testReferences.truncated} file(s).`,
        ...(scopedProjectEntity ? { entityIds: [scopedProjectEntity] } : {}),
      });
    }
    graph.proofs = graph.proofs.map((proof) => ({
      ...proof,
      id: proofIds.get(proof.id)!,
      provider: `${project.id}:${proof.provider}`,
      artifact: path.posix.join(prefix, proof.artifact),
    }));
    const projectFileMetadata = fileMetadataProjection(
      graph.entities,
      prefix,
      testReferences.results
    );
    graph.entities = graph.entities
      .filter((entity) => entity.kind !== 'workspace' && entity.kind !== 'project')
      .map((entity) => {
        const { projectId: _scopeProjectId, ...body } = entity;
        return {
          ...body,
          attributes: projectFileMetadata(entity),
          ...(!isWorkspaceScope ? { projectId: project.id } : {}),
          identity: {
            ...entity.identity,
            scope: isWorkspaceScope ? ('workspace' as const) : entity.identity.scope,
          },
          id: entityIds.get(entity.id)!,
          proofIds: entity.proofIds.map((id) => proofIds.get(id)!),
        };
      });
    graph.relations = graph.relations.map((relation) => ({
      ...relation,
      id: `${project.id}:${relation.id}`,
      from: entityIds.get(relation.from)!,
      to: entityIds.get(relation.to)!,
      proofIds: relation.proofIds.map((id) => proofIds.get(id)!),
    }));
    graphs.push(graph);
    builtScopeIds.push(project.id);
  }
  const inputs = await computeWorkspaceKnowledgeGraphInputFingerprint(fingerprintRequest);
  if (hashCanonicalJson(before) !== hashCanonicalJson(inputs)) {
    throw new Error('GRAPH_PACKAGE_PRIMARY_INPUT_DRIFT: workspace changed during graph build.');
  }
  const entities = graphs.flatMap((graph) => graph.entities);
  const relations = graphs.flatMap((graph) => graph.relations);
  const proofs = graphs.flatMap((graph) => graph.proofs);
  const diagnostics = graphs.flatMap((graph) => graph.diagnostics);
  diagnostics.push(
    ...(projectTopology.diagnostics ?? [])
      .filter((item) => item.code === 'graph.package.ambiguous_project_ids')
      .map((item) => ({
        code: item.code,
        severity: item.severity,
        message: item.message,
        ...(item.recommendation ? { recommendation: item.recommendation } : {}),
      }))
  );
  const modelProofId = 'proof:workspace-model';
  proofs.push({
    id: modelProofId,
    provider: 'workspace-model',
    artifact: options.source.artifact,
    observedAt: generatedAt,
    derivation: 'authored',
    trust: 'authoritative',
    confidence: 'high',
    freshness: 'fresh',
  });
  for (const id of missingScopes)
    diagnostics.push({
      code: 'graph.package.project_root_missing',
      severity: 'warning',
      message: `Project ${id} is declared but its root is missing; repository extraction was not run.`,
    });
  const bounded =
    boundedTestEvidence ||
    missingScopes.length > 0 ||
    projects.some((project) => project.duplicateName === true) ||
    inputs.scopes.some((scope) => scope.truncated) ||
    graphs.some((graph) => graph.quality.completeness?.status !== 'complete');
  const providers = graphs.flatMap((graph, index) =>
    graph.providers.map((provider) => ({
      ...provider,
      id: `${builtScopeIds[index]!}:${provider.id}`,
    }))
  );
  for (const id of missingScopes)
    providers.push({
      id: `${id}:workspai.graph.package`,
      version: 'unavailable',
      status: 'failed',
      permission: 'filesystem-read',
      discoveredEntities: 0,
      discoveredRelations: 0,
      proofCount: 0,
      diagnostics: ['graph.package.project_root_missing'],
    });
  const nativeMerge = mergeWorkspaceKnowledgeRecords(
    { entities, relations, proofs },
    {
      generatedAt,
      workspace: options.workspace,
      projects: projects.map((project) => ({
        id: project.id,
        path: project.path,
        ...(project.displayName ? { displayName: project.displayName } : {}),
        ...(project.runtime ? { runtime: project.runtime } : {}),
      })),
      projectTopology,
    }
  );
  if (
    !nativeMerge ||
    !Array.isArray(nativeMerge.entities) ||
    !Array.isArray(nativeMerge.relations) ||
    !Array.isArray(nativeMerge.proofs) ||
    !Array.isArray(nativeMerge.collisions) ||
    !nativeMerge.counts
  )
    throw new Error('GRAPH_PACKAGE_PRIMARY_NATIVE_MERGE_INVALID');
  const collision = nativeMerge.collisions[0];
  if (collision) {
    if (typeof collision.id !== 'string' || typeof collision.field !== 'string')
      throw new Error('GRAPH_PACKAGE_PRIMARY_NATIVE_MERGE_INVALID');
    throw new Error(`GRAPH_PACKAGE_PRIMARY_ID_COLLISION: ${collision.id}`);
  }
  const validateNativeCount = (
    name: 'entities' | 'relations' | 'proofs',
    records: readonly unknown[]
  ) => {
    const count = nativeMerge.counts[name]?.count;
    const proofCoveredCount = nativeMerge.counts[name]?.proofCoveredCount;
    if (
      !Number.isSafeInteger(count) ||
      count !== records.length ||
      !Number.isSafeInteger(proofCoveredCount) ||
      proofCoveredCount < 0 ||
      proofCoveredCount > count
    )
      throw new Error('GRAPH_PACKAGE_PRIMARY_NATIVE_MERGE_INVALID');
    return { count, proofCoveredCount };
  };
  const entityCounts = validateNativeCount('entities', nativeMerge.entities);
  const relationCounts = validateNativeCount('relations', nativeMerge.relations);
  const proofCounts = validateNativeCount('proofs', nativeMerge.proofs);
  // Preserve the published compatibility ordering. Rust performs identity
  // merge and collision detection; locale-sensitive presentation remains here.
  const byId = <T extends { id: string }>(records: T[]) =>
    records.sort((left, right) => left.id.localeCompare(right.id));
  const mergedEntities = byId(nativeMerge.entities);
  const mergedRelations = byId(nativeMerge.relations);
  const mergedProofs = byId(nativeMerge.proofs);
  const completeScopes = inputs.scopes.filter((scope) => !scope.truncated).length;
  const result: WorkspaceKnowledgeGraph = sealWorkspaceKnowledgeGraph({
    schemaVersion: WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION,
    generation: createWorkspaceKnowledgeGraphGeneration(
      graphs.flatMap((graph) => graph.generation?.scopes ?? [])
    ),
    generatedAt,
    source: { ...options.source, inputs },
    workspace: options.workspace,
    projectTopology,
    entities: mergedEntities,
    relations: mergedRelations,
    proofs: mergedProofs,
    providers,
    diagnostics,
    quality: {
      entityCount: entityCounts.count,
      relationCount: relationCounts.count,
      proofCount: proofCounts.count,
      entityProofCoverageRatio: entityCounts.count
        ? entityCounts.proofCoveredCount / entityCounts.count
        : 1,
      relationProofCoverageRatio: relationCounts.count
        ? relationCounts.proofCoveredCount / relationCounts.count
        : 1,
      providerSuccessRatio: providers.length
        ? providers.filter((provider) => provider.status !== 'failed').length / providers.length
        : 1,
      conflictCount: graphs.reduce((n, graph) => n + graph.quality.conflictCount, 0),
      unknownCount: graphs.reduce((n, graph) => n + graph.quality.unknownCount, 0),
      portable: true,
      secretValuesEmitted: false,
      completeness: {
        status: bounded ? 'bounded' : 'complete',
        inventory: {
          scopeCount: inputs.scopes.length,
          completeScopes,
          boundedScopes: inputs.scopes.length - completeScopes,
          eligibleFiles: inputs.scopes.reduce(
            (n, scope) => n + (scope.eligibleFileCount ?? scope.fileCount),
            0
          ),
          indexedFiles: inputs.scopes.reduce((n, scope) => n + scope.fileCount, 0),
          eligibleFileCountExact: inputs.scopes.every(
            (scope) => scope.eligibleFileCountExact !== false
          ),
        },
        providers: {
          complete: providers.filter((p) => p.status === 'passed').length,
          bounded: providers.filter((p) => p.status === 'partial').length,
          notApplicable: 0,
          failed: missingScopes.length,
        },
      },
    },
  });
  const graphDigest = result.integrity?.graphDigest;
  if (!graphDigest) throw new Error('GRAPH_PACKAGE_PRIMARY_INTEGRITY_MISSING');
  recordGraphConsumerExecution({
    boundary: 'package-producer',
    operation: 'build-package-primary-workspace-graph',
    digest: graphDigest,
  });
  return result;
}

export { buildPackagePrimaryWorkspaceKnowledgeGraph as buildWorkspaceKnowledgeGraph };
