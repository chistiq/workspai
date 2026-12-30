import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import { hashCanonicalJson } from './workspace-model-hash.js';
import {
  hashWorkspaceGraphRecords,
  requireWorkspaceNativePort,
} from './graph-package-workspace-algorithms.js';

export const GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION =
  'workspai.graph-package-compat-renderer.v5' as const;
export const WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_EPOCH =
  'workspai.workspace-knowledge-graph.semantic.v1' as const;
/** Bump the relevant semantic version when engine, provider, ontology or proof-policy behavior changes. */
export const WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_PROFILE = Object.freeze({
  graphEngine: 'workspai.graph-engine.semantic.v4',
  providerProfile: 'workspai.graph-provider-profile.semantic.v2',
  ontology: 'workspai.graph-ontology.semantic.v1',
  proofPolicy: 'workspai.graph-proof-policy.semantic.v1',
});
const CURRENT_SEMANTIC_PROFILE_DIGEST = hashCanonicalJson(
  WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_PROFILE
);
export type WorkspaceKnowledgeGraphScopeGeneration = {
  readonly scopeId: string;
  readonly graphContractId: string;
  readonly graphContractVersion: string;
  readonly inputsDigest: string;
  readonly providerSetDigest: string;
  readonly compositionPolicyDigest: string;
};
export type WorkspaceKnowledgeGraphGeneration = {
  readonly semanticEpoch: typeof WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_EPOCH;
  readonly semanticProfile: typeof WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_PROFILE;
  readonly semanticProfileDigest: string;
  readonly rendererVersion: typeof GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION;
  readonly scopes: readonly WorkspaceKnowledgeGraphScopeGeneration[];
  readonly digest: string;
};
export type WorkspaceKnowledgeGraphIntegrity = {
  readonly algorithm: 'sha256';
  readonly graphDigest: string;
};

export function createWorkspaceKnowledgeGraphGeneration(
  input: readonly WorkspaceKnowledgeGraphScopeGeneration[]
): WorkspaceKnowledgeGraphGeneration {
  const scopes = input
    .map((scope) => Object.freeze({ ...scope }))
    .sort((a, b) => a.scopeId.localeCompare(b.scopeId));
  if (new Set(scopes.map((scope) => scope.scopeId)).size !== scopes.length)
    throw new Error('GRAPH_GENERATION_DUPLICATE_SCOPE');
  const body = {
    semanticEpoch: WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_EPOCH,
    semanticProfile: WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_PROFILE,
    semanticProfileDigest: CURRENT_SEMANTIC_PROFILE_DIGEST,
    rendererVersion: GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION,
    scopes: Object.freeze(scopes),
  } as const;
  return Object.freeze({ ...body, digest: hashCanonicalJson(body) });
}

export function sealWorkspaceKnowledgeGraph<T extends WorkspaceKnowledgeGraph>(graph: T): T {
  const { integrity: _oldIntegrity, ...body } = graph as T & {
    integrity?: WorkspaceKnowledgeGraphIntegrity;
  };
  let graphDigest: string;
  try {
    graphDigest = hashWorkspaceGraphRecords(body, requireWorkspaceNativePort());
  } catch (cause) {
    throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_UNAVAILABLE', { cause });
  }
  if (typeof graphDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(graphDigest))
    throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_UNAVAILABLE');
  return { ...body, integrity: { algorithm: 'sha256', graphDigest } } as T;
}

export function workspaceKnowledgeGraphGenerationIsCurrent(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const generation = value as Record<string, unknown>;
  const profile = generation.semanticProfile;
  if (
    !profile ||
    typeof profile !== 'object' ||
    Array.isArray(profile) ||
    Object.keys(profile).length !==
      Object.keys(WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_PROFILE).length ||
    !Object.entries(WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_PROFILE).every(
      ([key, expected]) => (profile as Record<string, unknown>)[key] === expected
    )
  )
    return false;
  if (
    generation.semanticEpoch !== WORKSPACE_KNOWLEDGE_GRAPH_SEMANTIC_EPOCH ||
    generation.rendererVersion !== GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION ||
    generation.semanticProfileDigest !== CURRENT_SEMANTIC_PROFILE_DIGEST ||
    hashCanonicalJson(generation.semanticProfile) !== CURRENT_SEMANTIC_PROFILE_DIGEST ||
    !Array.isArray(generation.scopes) ||
    generation.scopes.length > 100_000 ||
    typeof generation.digest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(generation.digest)
  )
    return false;
  const scopes = generation.scopes as unknown[];
  const ids = new Set<string>();
  for (const scope of scopes) {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false;
    const record = scope as Record<string, unknown>;
    if (
      typeof record.scopeId !== 'string' ||
      record.scopeId.length === 0 ||
      ids.has(record.scopeId) ||
      typeof record.graphContractId !== 'string' ||
      record.graphContractId.length === 0 ||
      typeof record.graphContractVersion !== 'string' ||
      record.graphContractVersion.length === 0 ||
      !['inputsDigest', 'providerSetDigest', 'compositionPolicyDigest'].every(
        (key) => typeof record[key] === 'string' && /^[a-f0-9]{64}$/u.test(record[key] as string)
      )
    )
      return false;
    ids.add(record.scopeId);
  }
  const { digest, ...body } = generation;
  return hashCanonicalJson(body) === digest;
}
