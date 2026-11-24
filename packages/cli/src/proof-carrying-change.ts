import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import fsExtra from 'fs-extra';

import { emitWorkspaceActivity } from './activity/activity-runtime.js';
import {
  ARCHITECTURE_CHANGE_LEASE_SCHEMA_VERSION,
  ARCHITECTURE_SURPRISE_REPORT_SCHEMA_VERSION,
  CHANGE_OPERATION_RESULT_SCHEMA_VERSION,
  PREDICTED_ARCHITECTURE_CHANGE_SCHEMA_VERSION,
  PROOF_CARRYING_CHANGE_CAPSULE_EXPORT_SCHEMA_VERSION,
  PROOF_CARRYING_CHANGE_LIST_SCHEMA_VERSION,
  PROOF_CARRYING_CHANGE_CAPSULE_VALIDATION_SCHEMA_VERSION,
  PROOF_CARRYING_CHANGE_CAPSULE_SCHEMA_VERSION,
  type ArchitectureChangeLease,
  type ArchitectureSurpriseReport,
  type ChangeOperationResult,
  type PredictedArchitectureChange,
  type ProofCarryingChangeCapsuleExport,
  type ProofCarryingChangeCapsuleValidation,
  type ProofCarryingChangeList,
  type ProofCarryingChangeListEntry,
  type ProofCarryingChangeCapsule,
} from './contracts/proof-carrying-change-contract.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import {
  WORKSPACE_KNOWLEDGE_GRAPH_CHANGE_OVERLAY_SCHEMA_VERSION,
  type WorkspaceKnowledgeGraphChangeOverlay,
} from './contracts/workspace-knowledge-graph-change-overlay-contract.js';
import { WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS } from './contracts/workspace-intelligence-runtime-registry.js';
import type {
  DecisionArtifactReference,
  DecisionDeletedArtifactReference,
  DecisionEffectReceipt,
  DecisionTransaction,
  DecisionVerificationReceipt,
  UnsignedDecisionEvent,
} from './decisions/decision-contract.js';
import { currentDecisionEffectHeadDigest } from './decisions/decision-kernel.js';
import {
  appendDecisionEvent,
  decisionRelativeDirectory,
  readDecisionTransaction,
  type DecisionTransactionRecord,
} from './decisions/decision-store.js';
import { inspectGoalLifecycle, linkGoalChangeTransaction } from './goal-lifecycle.js';
import { resolveGraphProjectScopeId } from './graph-project-identity.js';
import { assertJsonSchemaContract } from './utils/json-schema-contract.js';
import {
  resolveContainedWorkspaceArtifactPath,
  resolvePortableWorkspaceEvidenceCandidatePath,
  writeWorkspaceArtifactJson,
  writeWorkspaceArtifactJsonSet,
} from './utils/artifact-path-compat.js';
import { resolveWorkspaceProjectFilesystemPath } from './utils/workspace-project-paths.js';
import { runWorkspaceIntelligenceChain } from './workspace-intelligence-runner.js';
import { buildWorkspaceKnowledgeGraphChangeOverlay } from './workspace-knowledge-graph-change-overlay.js';
import { readWorkspaceKnowledgeGraphSnapshot } from './workspace-knowledge-graph-snapshot.js';
import { hashCanonicalJson, hashWorkspaceModel } from './workspace-model-hash.js';
import {
  buildWorkspaceVerify,
  evaluateWorkspaceVerifyGate,
  writeWorkspaceVerify,
  type WorkspaceVerify,
} from './workspace-verify.js';
import { WORKSPACE_MODEL_SNAPSHOT_REPORT_PATH } from './workspace-intelligence.js';

type ChangePaths = {
  directory: string;
  lease: string;
  prediction: string;
  actualOverlay: string;
  surprises: string;
  workspaceVerification: string;
  capsule: string;
  privateBaselineGraph: string;
};

type ProofCarryingChangeBaseline = WorkspaceKnowledgeGraph & {
  /** Private byte inventory; never published as canonical Graph evidence. */
  pccArtifactContentHashes?: Record<string, string>;
};

const kernelPorts = { digestCanonical: hashCanonicalJson };
const DELETED_ARTIFACT_TOMBSTONE_SCHEMA_VERSION = 'workspai.deleted-artifact-tombstone.v1' as const;

function assertChangeId(changeId: string): string {
  const normalized = changeId.trim();
  if (!/^change-[a-z0-9][a-z0-9-]{7,95}$/.test(normalized)) {
    throw new Error(`Invalid proof-carrying change id: ${changeId}`);
  }
  return normalized;
}

function pathsFor(changeId: string): ChangePaths {
  const id = assertChangeId(changeId);
  const directory = `.workspai/changes/${id}`;
  return {
    directory,
    lease: `${directory}/lease.json`,
    prediction: `${directory}/predicted-overlay.json`,
    actualOverlay: `${directory}/actual-overlay.json`,
    surprises: `${directory}/architecture-surprises.json`,
    workspaceVerification: `${directory}/verification/workspace-verify.json`,
    capsule: `${directory}/capsule.json`,
    privateBaselineGraph: `${directory}/private/baseline-graph.json`,
  };
}

function actor(kind: 'human' | 'agent' | 'cli' | 'ci' | 'extension', id: string) {
  return { kind, id } as const;
}

function reference(input: {
  role: string;
  artifact: string;
  schemaVersion: string;
  value: string;
  semantics?: DecisionArtifactReference['digest']['semantics'];
}): DecisionArtifactReference {
  return {
    role: input.role,
    artifact: input.artifact,
    schemaVersion: input.schemaVersion,
    digest: {
      algorithm: 'sha256',
      semantics: input.semantics ?? 'canonical-json-v1',
      value: input.value,
    },
  };
}

async function readJson<T>(workspacePath: string, relativePath: string): Promise<T | null> {
  const absolute = await resolveContainedWorkspaceArtifactPath(workspacePath, relativePath);
  if (!absolute) return null;
  return (await fsExtra.readJson(absolute)) as T;
}

async function rawArtifactContentHash(
  workspacePath: string,
  artifact: string
): Promise<string | null> {
  const candidate = await resolvePortableWorkspaceEvidenceCandidatePath(
    workspacePath,
    normalizedArtifactIdentity(artifact)
  );
  if (!candidate) return null;
  const stat = await fsExtra.stat(candidate).catch(() => null);
  if (!stat?.isFile()) return null;
  return createHash('sha256')
    .update(await fsExtra.readFile(candidate))
    .digest('hex');
}

/**
 * A provider may cite a real source file without hashing its bytes because the
 * proof describes a semantic observation rather than file ingestion. PCC
 * baselines still need byte identity: otherwise provider churn can look like a
 * source mutation. Materialize missing hashes only in the private, immutable
 * baseline inventory; the canonical Graph and its proof semantics remain
 * owned by their providers and are not enriched or rewritten here.
 */
async function materializeBaselineArtifactHashes(
  workspacePath: string,
  graph: WorkspaceKnowledgeGraph
): Promise<ProofCarryingChangeBaseline> {
  const hashes = new Map<string, Promise<string | null>>();
  await Promise.all(
    graph.proofs.map(async (proof) => {
      const artifact = normalizedArtifactIdentity(proof.artifact);
      let pending = hashes.get(artifact);
      if (!pending) {
        pending = rawArtifactContentHash(workspacePath, artifact);
        hashes.set(artifact, pending);
      }
      await pending;
    })
  );
  const pccArtifactContentHashes = Object.fromEntries(
    (
      await Promise.all(
        [...hashes.entries()].map(async ([artifact, pending]) => [artifact, await pending] as const)
      )
    ).filter((entry): entry is readonly [string, string] => typeof entry[1] === 'string')
  );
  return { ...graph, pccArtifactContentHashes };
}

async function workspaceIdentityName(workspacePath: string): Promise<string> {
  const contract = await readJson<{ workspace?: { name?: unknown } }>(
    workspacePath,
    WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS.workspaceContract.artifactPath
  );
  const contractName = contract?.workspace?.name;
  if (typeof contractName === 'string' && contractName.trim()) return contractName.trim();
  const manifest = await readJson<{ workspace_name?: unknown; name?: unknown }>(
    workspacePath,
    '.workspai/workspace.json'
  );
  const manifestName = manifest?.workspace_name ?? manifest?.name;
  return typeof manifestName === 'string' && manifestName.trim()
    ? manifestName.trim()
    : path.basename(workspacePath);
}

async function artifactDigestMatches(
  workspacePath: string,
  artifact: DecisionArtifactReference
): Promise<boolean> {
  const candidate = await resolvePortableWorkspaceEvidenceCandidatePath(
    workspacePath,
    artifact.artifact
  );
  if (!candidate) return false;
  const stat = await fsExtra.stat(candidate).catch(() => null);
  if (!stat?.isFile()) return false;
  const absolute = await canonicalArtifactCandidate(candidate);
  if (artifact.digest.semantics === 'raw-bytes-v1') {
    const content = await fsExtra.readFile(absolute);
    return createHash('sha256').update(content).digest('hex') === artifact.digest.value;
  }
  const payload = await fsExtra.readJson(absolute).catch(() => null);
  if (!payload) return false;
  const digest =
    artifact.digest.semantics === 'workspace-model-structural-v1'
      ? hashWorkspaceModel(payload)
      : hashCanonicalJson(payload);
  return digest === artifact.digest.value;
}

function deletedArtifactDigest(artifact: string): string {
  return hashCanonicalJson({
    schemaVersion: DELETED_ARTIFACT_TOMBSTONE_SCHEMA_VERSION,
    artifact: normalizedArtifactIdentity(artifact),
    deleted: true,
  });
}

export function createDeletedArtifactReference(input: {
  artifact: string;
  observedAt?: string;
}): DecisionDeletedArtifactReference {
  const artifact = normalizedArtifactIdentity(input.artifact);
  if (!artifact || artifact === '.' || artifact === '..' || artifact.startsWith('../')) {
    throw new Error(
      `Deleted artifact identity must be a contained relative path: ${input.artifact}`
    );
  }
  return {
    artifact,
    observedAt: input.observedAt ?? new Date().toISOString(),
    digest: {
      algorithm: 'sha256',
      semantics: 'deletion-tombstone-v1',
      value: deletedArtifactDigest(artifact),
    },
  };
}

async function deletedArtifactReferenceMatches(
  workspacePath: string,
  deletedArtifact: DecisionDeletedArtifactReference
): Promise<boolean> {
  if (
    deletedArtifact.digest.algorithm !== 'sha256' ||
    deletedArtifact.digest.semantics !== 'deletion-tombstone-v1' ||
    deletedArtifact.digest.value !== deletedArtifactDigest(deletedArtifact.artifact)
  ) {
    return false;
  }
  const candidate = await resolvePortableWorkspaceEvidenceCandidatePath(
    workspacePath,
    deletedArtifact.artifact
  );
  if (!candidate) return false;
  try {
    await canonicalArtifactCandidate(candidate);
    return !(await fsExtra.pathExists(candidate));
  } catch {
    return false;
  }
}

async function requireLease(
  workspacePath: string,
  changeId: string
): Promise<ArchitectureChangeLease> {
  const lease = await readJson<ArchitectureChangeLease>(workspacePath, pathsFor(changeId).lease);
  if (!lease || lease.schemaVersion !== ARCHITECTURE_CHANGE_LEASE_SCHEMA_VERSION) {
    throw new Error(`Architecture lease is missing or unsupported for ${changeId}.`);
  }
  if (lease.changeId !== changeId)
    throw new Error(`Architecture lease binding failed for ${changeId}.`);
  return lease;
}

async function currentSnapshot(workspacePath: string) {
  const snapshot = await readWorkspaceKnowledgeGraphSnapshot(workspacePath);
  if (snapshot.status === 'miss') {
    throw new Error(
      `A current canonical Model and Graph are required (${snapshot.reason}). ` +
        'Run workspai workspace intelligence run --for-agent generic --strict --json.'
    );
  }
  return snapshot;
}

function architectureGeneration(modelHash: string, graphHash: string, inputHash: string): string {
  return hashCanonicalJson({ modelHash, graphHash, inputHash });
}

function snapshotGeneration(snapshot: Awaited<ReturnType<typeof currentSnapshot>>) {
  const modelHash = hashWorkspaceModel(snapshot.model);
  const graphHash = hashCanonicalJson(snapshot.graph);
  const inputHash = snapshot.graph.source.inputs?.hash;
  if (!inputHash) throw new Error('The canonical Graph has no live input fingerprint.');
  return {
    modelHash,
    graphHash,
    inputHash,
    generation: architectureGeneration(modelHash, graphHash, inputHash),
  };
}

async function assertLeaseStillCurrent(workspacePath: string, lease: ArchitectureChangeLease) {
  const snapshot = await currentSnapshot(workspacePath);
  const generation = snapshotGeneration(snapshot);
  if (generation.generation !== lease.generation) {
    throw new Error(
      `Architecture lease ${lease.changeId} is stale. Expected generation ${lease.generation}, ` +
        `observed ${generation.generation}. Abort or begin a new change from current evidence.`
    );
  }
  return snapshot;
}

function event(
  kind: UnsignedDecisionEvent['kind'],
  payload: UnsignedDecisionEvent['payload'],
  actorKind: Parameters<typeof actor>[0],
  actorId: string,
  occurredAt = new Date().toISOString()
): UnsignedDecisionEvent {
  return { kind, payload, occurredAt, actor: actor(actorKind, actorId) };
}

async function append(
  workspacePath: string,
  record: DecisionTransactionRecord | null,
  changeId: string,
  next: UnsignedDecisionEvent
): Promise<DecisionTransactionRecord> {
  return appendDecisionEvent({
    workspacePath,
    transactionId: changeId,
    expectedHeadDigest: record?.transaction.eventHeadDigest ?? null,
    event: next,
  });
}

function operationKey(operation: string, targetKind: string, targetId: string): string {
  return `${operation}\u0000${targetKind}\u0000${targetId}`;
}

const AGENT_FRAMEWORK_PLAN_ROLE = 'agent-framework-change-plan';
const AGENT_FRAMEWORK_RUNTIME_STAGES = new Set(['init', 'test', 'build']);

function agentFrameworkRuntimeVerificationPending(input: {
  record: DecisionTransactionRecord;
  lease: ArchitectureChangeLease;
  verify: WorkspaceVerify;
}): boolean {
  const isAgentFramework = input.record.transaction.plans.some(
    (plan) => plan.role === AGENT_FRAMEWORK_PLAN_ROLE
  );
  if (!isAgentFramework) return false;
  const scoped = new Set(input.lease.scope.projects);
  const scopedStages = input.verify.steps.filter((step) => {
    if (step.scope !== 'project' || !step.project || !scoped.has(step.project)) return false;
    const stage = step.id.split('.').at(-1);
    return stage !== undefined && AGENT_FRAMEWORK_RUNTIME_STAGES.has(stage);
  });
  if (scopedStages.some((step) => step.status === 'fail')) return false;
  return scopedStages.length === 0 || scopedStages.some((step) => step.status === 'missing');
}

function changeVerificationCriterion(
  transaction: DecisionTransaction
): 'project-verify' | 'workspace-verify' {
  return transaction.requiredCriteria.includes('project-verify')
    ? 'project-verify'
    : 'workspace-verify';
}

function artifactWithinProjectPrefix(artifact: string, prefix: string): boolean {
  const normalizeRelative = (value: string): string | null => {
    const portable = value.trim().replace(/\\/g, '/');
    if (
      !portable ||
      path.posix.isAbsolute(portable) ||
      /^[a-zA-Z]:\//u.test(portable) ||
      portable.startsWith('//')
    ) {
      return null;
    }
    if (portable.split('/').includes('..')) return null;
    const normalized = path.posix.normalize(portable).replace(/^\.\//u, '').replace(/\/$/u, '');
    return !normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')
      ? null
      : normalized;
  };
  const normalizedArtifact = normalizeRelative(artifact);
  const normalizedPrefix = prefix.trim() === '.' ? '.' : normalizeRelative(prefix);
  return Boolean(
    normalizedArtifact &&
    normalizedPrefix &&
    (normalizedPrefix === '.' ||
      normalizedArtifact === normalizedPrefix ||
      normalizedArtifact.startsWith(`${normalizedPrefix}/`))
  );
}

function pathIsWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

async function canonicalArtifactCandidate(candidate: string): Promise<string> {
  let existingAncestor = path.resolve(candidate);
  while (true) {
    try {
      await fsExtra.lstat(existingAncestor);
      break;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) throw new Error(`Cannot resolve artifact: ${candidate}`);
    existingAncestor = parent;
  }
  // lstat retains dangling symlinks; realpath rejects them instead of walking
  // past a broken link and mistaking it for a deleted regular file.
  const realAncestor = await fsExtra.realpath(existingAncestor);
  return path.resolve(realAncestor, path.relative(existingAncestor, path.resolve(candidate)));
}

/**
 * Receipts are immutable history. Only the latest observation of each logical
 * or canonical filesystem artifact describes its current state. Preserve all
 * aliases when replacing an observation so update/delete/recreate sequences
 * cannot resurrect an older receipt through a different project label.
 */
async function projectCurrentArtifactReferences(
  workspacePath: string,
  receipts: Array<{
    artifacts: DecisionArtifactReference[];
    deletedArtifacts?: DecisionDeletedArtifactReference[];
  }>
): Promise<{
  artifacts: DecisionArtifactReference[];
  deletedArtifacts: DecisionDeletedArtifactReference[];
}> {
  type Observation = {
    keys: Set<string>;
    order: number;
    artifact?: DecisionArtifactReference;
    deletedArtifact?: DecisionDeletedArtifactReference;
  };
  const observations = new Map<string, Observation>();
  const filesystemKeys = new Map<string, Promise<string | null>>();
  let order = 0;
  for (const receipt of receipts) {
    const entries = [
      ...receipt.artifacts.map((artifact) => ({ identity: artifact.artifact, artifact })),
      ...(receipt.deletedArtifacts ?? []).map((deletedArtifact) => ({
        identity: deletedArtifact.artifact,
        deletedArtifact,
      })),
    ];
    for (const entry of entries) {
      const identity = path.posix.normalize(normalizedArtifactIdentity(entry.identity));
      if (!filesystemKeys.has(identity)) {
        filesystemKeys.set(
          identity,
          (async () => {
            try {
              const candidate = await resolvePortableWorkspaceEvidenceCandidatePath(
                workspacePath,
                identity
              );
              return candidate
                ? filesystemArtifactIdentity(await canonicalArtifactCandidate(candidate))
                : null;
            } catch {
              // Keep the logical observation. A surviving invalid target is
              // rejected by the mandatory current-effect validation below.
              return null;
            }
          })()
        );
      }
      const filesystemKey = await filesystemKeys.get(identity);
      const keys = new Set([`logical:${identity}`]);
      if (filesystemKey) keys.add(`filesystem:${filesystemKey}`);
      for (const key of [...keys]) {
        for (const priorKey of observations.get(key)?.keys ?? []) keys.add(priorKey);
      }
      const observation: Observation = { ...entry, keys, order: order++ };
      for (const key of keys) observations.set(key, observation);
    }
  }
  const current = [...new Set(observations.values())].sort((a, b) => a.order - b.order);
  return {
    artifacts: current.flatMap((entry) => (entry.artifact ? [entry.artifact] : [])),
    deletedArtifacts: current.flatMap((entry) =>
      entry.deletedArtifact ? [entry.deletedArtifact] : []
    ),
  };
}

async function currentEffectErrors(
  workspacePath: string,
  effects: DecisionEffectReceipt[],
  current: Awaited<ReturnType<typeof projectCurrentArtifactReferences>>
): Promise<string[]> {
  const errors: string[] = [];
  for (const effect of effects) {
    if (effect.status !== 'succeeded') errors.push(`Effect '${effect.id}' is ${effect.status}.`);
    if (!Number.isFinite(Date.parse(effect.observedAt))) {
      errors.push(`Effect '${effect.id}' has an invalid observedAt timestamp.`);
    }
  }
  for (const artifact of current.artifacts) {
    try {
      if (await artifactDigestMatches(workspacePath, artifact)) continue;
    } catch {
      // A retargeted symlink or inaccessible artifact is an invalid effect,
      // never a reason to fall back to a weaker verification path.
    }
    errors.push(`Current effect artifact is missing, corrupt, or unsafe: ${artifact.artifact}`);
  }
  for (const artifact of current.deletedArtifacts) {
    try {
      const candidate = await resolvePortableWorkspaceEvidenceCandidatePath(
        workspacePath,
        artifact.artifact
      );
      if (candidate) await canonicalArtifactCandidate(candidate);
      if (candidate && (await deletedArtifactReferenceMatches(workspacePath, artifact))) continue;
    } catch {
      // Broken or escaping symlinks must not satisfy deletion tombstones.
    }
    errors.push(`Current deletion tombstone is invalid: ${artifact.artifact}`);
  }
  return errors;
}

async function artifactResolvesWithinProject(input: {
  workspacePath: string;
  projectPrefix: string;
  projectRoot: string;
  artifact: string;
}): Promise<boolean> {
  if (!artifactWithinProjectPrefix(input.artifact, input.projectPrefix)) return false;
  const normalizedArtifact = path.posix
    .normalize(input.artifact.trim().replace(/\\/g, '/'))
    .replace(/^\.\//u, '');
  try {
    const [projectRoot, candidate] = await Promise.all([
      fsExtra.realpath(input.projectRoot),
      resolvePortableWorkspaceEvidenceCandidatePath(input.workspacePath, normalizedArtifact),
    ]);
    if (!candidate) return false;
    return pathIsWithinRoot(projectRoot, await canonicalArtifactCandidate(candidate));
  } catch {
    // An artifact that cannot be resolved against the registered project root
    // cannot safely use the project-only verification path.
    return false;
  }
}

async function canUseProjectVerification(input: {
  workspacePath: string;
  record: DecisionTransactionRecord;
  lease: ArchitectureChangeLease;
  projectPrefixes: string[];
  projectRoots: string[];
  changedArtifacts: string[];
  hasStableBaseline: boolean;
  strict: boolean;
}): Promise<boolean> {
  if (
    input.strict ||
    !input.hasStableBaseline ||
    input.record.transaction.requiredCriteria.includes('workspace-verify') ||
    !input.record.transaction.requiredCriteria.includes('project-verify') ||
    input.lease.scope.kind !== 'project' ||
    input.lease.scope.projects.length !== 1 ||
    input.projectPrefixes.length !== 1 ||
    input.projectRoots.length !== 1 ||
    input.record.transaction.effects.length === 0
  ) {
    return false;
  }
  const [prefix] = input.projectPrefixes;
  const [projectRoot] = input.projectRoots;
  if (!prefix || prefix === '.' || !projectRoot) return false;
  let boundedArtifactCount = 0;
  for (const effect of input.record.transaction.effects) {
    if (
      (effect.effectClass !== 'filesystem' && effect.effectClass !== 'command') ||
      effect.status !== 'succeeded' ||
      !Number.isFinite(Date.parse(effect.observedAt))
    ) {
      return false;
    }
    const artifacts = [
      ...effect.artifacts.map((artifact) => artifact.artifact),
      ...(effect.deletedArtifacts ?? []).map((artifact) => artifact.artifact),
    ];
    if (artifacts.length === 0) return false;
    boundedArtifactCount += artifacts.length;
    for (const artifact of artifacts) {
      if (
        !(await artifactResolvesWithinProject({
          workspacePath: input.workspacePath,
          projectPrefix: prefix,
          projectRoot,
          artifact,
        }))
      ) {
        return false;
      }
    }
  }
  if (boundedArtifactCount === 0) return false;
  for (const artifact of input.changedArtifacts) {
    if (
      !(await artifactResolvesWithinProject({
        workspacePath: input.workspacePath,
        projectPrefix: prefix,
        projectRoot,
        artifact,
      }))
    ) {
      return false;
    }
  }
  return true;
}

function actualOperations(overlay: WorkspaceKnowledgeGraphChangeOverlay) {
  const operations: Array<{ operation: string; targetKind: string; targetId: string }> = [];
  for (const [targetKind, group] of [
    ['entity', overlay.entities],
    ['relation', overlay.relations],
    ['proof', overlay.proofs],
  ] as const) {
    operations.push(
      ...group.added.map((item) => ({ operation: 'add', targetKind, targetId: item.id }))
    );
    operations.push(
      ...group.removed.map((item) => ({ operation: 'remove', targetKind, targetId: item.id }))
    );
    operations.push(
      ...group.changed.map((item) => ({ operation: 'change', targetKind, targetId: item.id }))
    );
  }
  operations.push(
    ...overlay.changedArtifacts.map((artifact) => ({
      operation: 'change',
      targetKind: 'artifact',
      targetId: artifact,
    }))
  );
  return operations.sort((left, right) =>
    operationKey(left.operation, left.targetKind, left.targetId).localeCompare(
      operationKey(right.operation, right.targetKind, right.targetId)
    )
  );
}

function artifactCoveredActualOperationKeys(
  overlay: WorkspaceKnowledgeGraphChangeOverlay,
  predicted: Array<{ operation: string; targetKind: string; targetId: string }>
): Set<string> {
  const artifacts = new Set(
    predicted
      .filter((operation) => operation.targetKind === 'artifact')
      .map((operation) => normalizedArtifactIdentity(operation.targetId))
  );
  if (artifacts.size === 0) return new Set();

  const covered = new Set<string>();
  const coveredProofIds = new Set<string>();
  const inspectProof = (operation: string, proof: { id: string; artifact: string }): void => {
    if (!artifacts.has(normalizedArtifactIdentity(proof.artifact))) return;
    coveredProofIds.add(proof.id);
    covered.add(operationKey(operation, 'proof', proof.id));
  };
  overlay.proofs.added.forEach((proof) => inspectProof('add', proof));
  overlay.proofs.removed.forEach((proof) => inspectProof('remove', proof));
  overlay.proofs.changed.forEach((change) => {
    const proof = change.after ?? change.before;
    if (proof) inspectProof('change', proof);
  });

  const coveredEntityIds = new Set<string>();
  const inspectEntity = (operation: string, entity: { id: string; proofIds: string[] }): void => {
    if (!entity.proofIds.some((proofId) => coveredProofIds.has(proofId))) return;
    coveredEntityIds.add(entity.id);
    covered.add(operationKey(operation, 'entity', entity.id));
  };
  overlay.entities.added.forEach((entity) => inspectEntity('add', entity));
  overlay.entities.removed.forEach((entity) => inspectEntity('remove', entity));
  overlay.entities.changed.forEach((change) => {
    const entity = change.after ?? change.before;
    if (entity) inspectEntity('change', entity);
  });

  const inspectRelation = (
    operation: string,
    relation: { id: string; from: string; to: string; proofIds: string[] }
  ): void => {
    if (
      !relation.proofIds.some((proofId) => coveredProofIds.has(proofId)) &&
      !coveredEntityIds.has(relation.from) &&
      !coveredEntityIds.has(relation.to)
    ) {
      return;
    }
    covered.add(operationKey(operation, 'relation', relation.id));
  };
  overlay.relations.added.forEach((relation) => inspectRelation('add', relation));
  overlay.relations.removed.forEach((relation) => inspectRelation('remove', relation));
  overlay.relations.changed.forEach((change) => {
    const relation = change.after ?? change.before;
    if (relation) inspectRelation('change', relation);
  });
  return covered;
}

function buildSurpriseReport(input: {
  changeId: string;
  generatedAt: string;
  prediction: PredictedArchitectureChange | null;
  predictionReference: DecisionArtifactReference | null;
  actual: WorkspaceKnowledgeGraphChangeOverlay;
  actualReference: DecisionArtifactReference;
}): ArchitectureSurpriseReport {
  const predicted =
    input.prediction?.operations.map((operation) => ({
      operation: operation.operation,
      targetKind: operation.targetKind,
      targetId: operation.targetId,
    })) ?? [];
  const actual = actualOperations(input.actual);
  const predictedKeys = new Set(
    predicted.map((item) => operationKey(item.operation, item.targetKind, item.targetId))
  );
  const actualKeys = new Set(
    actual.map((item) => operationKey(item.operation, item.targetKind, item.targetId))
  );
  const artifactCoveredKeys = artifactCoveredActualOperationKeys(input.actual, predicted);
  const matched = actual.filter(
    (item) =>
      predictedKeys.has(operationKey(item.operation, item.targetKind, item.targetId)) ||
      artifactCoveredKeys.has(operationKey(item.operation, item.targetKind, item.targetId))
  );
  const unpredicted = actual.filter(
    (item) =>
      !predictedKeys.has(operationKey(item.operation, item.targetKind, item.targetId)) &&
      !artifactCoveredKeys.has(operationKey(item.operation, item.targetKind, item.targetId))
  );
  const missing = predicted.filter(
    (item) => !actualKeys.has(operationKey(item.operation, item.targetKind, item.targetId))
  );
  const verdict = !input.prediction
    ? 'no-prediction'
    : unpredicted.length === 0 && missing.length === 0 && artifactCoveredKeys.size === 0
      ? 'exact'
      : unpredicted.length === 0
        ? 'within-expectation'
        : 'surprising';
  return {
    schemaVersion: ARCHITECTURE_SURPRISE_REPORT_SCHEMA_VERSION,
    changeId: input.changeId,
    generatedAt: input.generatedAt,
    prediction: input.predictionReference,
    actual: input.actualReference,
    matched,
    unpredicted,
    missing,
    summary: {
      predicted: predicted.length,
      actual: actual.length,
      matched: matched.length,
      unpredicted: unpredicted.length,
      missing: missing.length,
      verdict,
    },
  };
}

async function artifactReferenceIfPresent(input: {
  workspacePath: string;
  relativePath: string;
  role: string;
  schemaVersion: string;
}): Promise<DecisionArtifactReference | null> {
  const payload = await readJson<unknown>(input.workspacePath, input.relativePath);
  return payload
    ? reference({
        role: input.role,
        artifact: input.relativePath,
        schemaVersion: input.schemaVersion,
        value: hashCanonicalJson(payload),
      })
    : null;
}

function capsuleWithoutIntegrity(
  capsule: ProofCarryingChangeCapsule
): Omit<ProofCarryingChangeCapsule, 'integrity'> {
  const { integrity: _integrity, ...content } = capsule;
  return content;
}

function currentVerificationReferences(
  receipts: DecisionVerificationReceipt[]
): DecisionArtifactReference[] {
  const latest = new Map<string, DecisionVerificationReceipt>();
  for (const receipt of receipts) latest.set(receipt.criterionId, receipt);
  // A retry replaces its own criterion. Different criteria remain independent:
  // one verifier cannot hide another verifier's conflicting artifact digest.
  const references = new Map<string, DecisionArtifactReference>();
  for (const receipt of latest.values()) {
    for (const artifact of receipt.artifacts) references.set(hashCanonicalJson(artifact), artifact);
  }
  return [...references.values()];
}

async function buildCapsule(input: {
  workspacePath: string;
  lease: ArchitectureChangeLease;
  record: DecisionTransactionRecord;
}): Promise<ProofCarryingChangeCapsule> {
  const paths = pathsFor(input.lease.changeId);
  const [prediction, actualOverlay, surpriseReport] = await Promise.all([
    artifactReferenceIfPresent({
      workspacePath: input.workspacePath,
      relativePath: paths.prediction,
      role: 'prediction',
      schemaVersion: PREDICTED_ARCHITECTURE_CHANGE_SCHEMA_VERSION,
    }),
    artifactReferenceIfPresent({
      workspacePath: input.workspacePath,
      relativePath: paths.actualOverlay,
      role: 'actual-architecture-overlay',
      schemaVersion: WORKSPACE_KNOWLEDGE_GRAPH_CHANGE_OVERLAY_SCHEMA_VERSION,
    }),
    artifactReferenceIfPresent({
      workspacePath: input.workspacePath,
      relativePath: paths.surprises,
      role: 'architecture-surprises',
      schemaVersion: ARCHITECTURE_SURPRISE_REPORT_SCHEMA_VERSION,
    }),
  ]);
  const transactionReference = reference({
    role: 'decision-transaction',
    artifact: `${decisionRelativeDirectory(input.lease.changeId)}/transaction.json`,
    schemaVersion: input.record.transaction.schemaVersion,
    value: hashCanonicalJson(input.record.transaction),
  });
  const { artifacts: effects, deletedArtifacts } = await projectCurrentArtifactReferences(
    input.workspacePath,
    input.record.transaction.effects
  );
  const verification = currentVerificationReferences(input.record.transaction.verifications);
  const observedOverlay = await readJson<WorkspaceKnowledgeGraphChangeOverlay>(
    input.workspacePath,
    paths.actualOverlay
  );
  const noObservedMutation = observedOverlay ? !actualChanged(observedOverlay) : false;
  const assurances: ProofCarryingChangeCapsule['assurances'] = [
    {
      id: 'intent-bound',
      status: 'passed',
      summary: 'The transaction is hash-bound to its immutable Goal Pack.',
    },
    {
      id: 'baseline-pinned',
      status: 'passed',
      summary: 'The architecture lease pins exact Model, Graph, and live-input identities.',
    },
    {
      id: 'effects-receipted',
      status:
        input.record.transaction.effects.length > 0 &&
        input.record.transaction.effects.every((effect) => effect.status === 'succeeded')
          ? 'passed'
          : input.record.transaction.effects.length === 0 && noObservedMutation
            ? 'passed'
            : input.record.transaction.effects.length === 0
              ? 'pending'
              : 'failed',
      summary:
        input.record.transaction.effects.length === 0 && noObservedMutation
          ? 'Fresh Graph observation proves this was a no-effect change.'
          : `${input.record.transaction.effects.length} typed effect receipt(s) are bound to the transaction ledger.`,
    },
    {
      id: 'architecture-reobserved',
      status: actualOverlay ? 'passed' : 'pending',
      summary: actualOverlay
        ? 'The actual architecture delta was derived from a fresh canonical Graph.'
        : 'No post-effect architecture overlay has been observed yet.',
    },
    {
      id: 'independently-verified',
      status:
        input.record.transaction.state === 'committed'
          ? 'passed'
          : input.record.transaction.verifications.some((receipt) => receipt.status === 'failed')
            ? 'failed'
            : 'pending',
      summary: `${input.record.transaction.verifications.length} independent verification receipt(s) are recorded.`,
    },
  ];
  const surprise = await readJson<ArchitectureSurpriseReport>(input.workspacePath, paths.surprises);
  const remainingUncertainty = [
    ...(input.record.transaction.effects.length === 0 &&
    observedOverlay &&
    actualChanged(observedOverlay)
      ? ['No typed effect receipt explains the observed architecture generation.']
      : []),
    ...(surprise?.summary.unpredicted
      ? [`${surprise.summary.unpredicted} actual architecture operation(s) were not predicted.`]
      : []),
    ...input.record.transaction.blockers.map((blocker) => blocker.details ?? blocker.code),
  ];
  const status: ProofCarryingChangeCapsule['status'] =
    input.record.transaction.state === 'committed'
      ? 'sealed'
      : input.record.transaction.state === 'aborted'
        ? 'aborted'
        : input.record.transaction.state === 'blocked' ||
            input.record.transaction.state === 'awaiting-human'
          ? 'blocked'
          : input.record.transaction.state === 'verifying' &&
              input.record.transaction.verifications.some((receipt) => receipt.status === 'passed')
            ? 'verified'
            : 'open';
  const unsigned: Omit<ProofCarryingChangeCapsule, 'integrity'> = {
    schemaVersion: PROOF_CARRYING_CHANGE_CAPSULE_SCHEMA_VERSION,
    changeId: input.lease.changeId,
    goalId: input.lease.goalId,
    generatedAt: input.record.transaction.updatedAt,
    status,
    workspace: input.lease.workspace,
    scope: input.lease.scope,
    decision: {
      transaction: transactionReference,
      eventHeadDigest: input.record.transaction.eventHeadDigest,
      effectHeadDigest: currentDecisionEffectHeadDigest(input.record.transaction, kernelPorts),
      state: input.record.transaction.state,
      generation: input.record.transaction.generation,
    },
    intent: input.record.transaction.intent,
    baseline: input.lease.baseline,
    prediction,
    actualOverlay,
    surpriseReport,
    effects,
    deletedArtifacts,
    verification,
    assurances,
    remainingUncertainty: [...new Set(remainingUncertainty)],
  };
  return {
    ...unsigned,
    integrity: {
      algorithm: 'sha256',
      semantics: 'canonical-json-v1',
      capsuleDigest: hashCanonicalJson(unsigned),
    },
  };
}

async function publishCapsule(
  workspacePath: string,
  lease: ArchitectureChangeLease,
  record: DecisionTransactionRecord
): Promise<ProofCarryingChangeCapsule> {
  const capsule = await buildCapsule({ workspacePath, lease, record });
  await writeWorkspaceArtifactJson(workspacePath, pathsFor(lease.changeId).capsule, capsule);
  return capsule;
}

function result(input: {
  operation: ChangeOperationResult['operation'];
  lease: ArchitectureChangeLease;
  record: DecisionTransactionRecord;
  capsule: ProofCarryingChangeCapsule;
  nextActions: string[];
}): ChangeOperationResult {
  const paths = pathsFor(input.lease.changeId);
  const payload: ChangeOperationResult = {
    schemaVersion: CHANGE_OPERATION_RESULT_SCHEMA_VERSION,
    operation: input.operation,
    changeId: input.lease.changeId,
    state: input.record.transaction.state,
    capsule: input.capsule,
    artifacts: {
      lease: paths.lease,
      prediction: input.capsule.prediction?.artifact ?? null,
      actualOverlay: input.capsule.actualOverlay?.artifact ?? null,
      surpriseReport: input.capsule.surpriseReport?.artifact ?? null,
      transaction: `${decisionRelativeDirectory(input.lease.changeId)}/transaction.json`,
      events: `${decisionRelativeDirectory(input.lease.changeId)}/events.jsonl`,
      capsule: paths.capsule,
    },
    nextActions: input.nextActions,
  };
  assertJsonSchemaContract(
    payload,
    'contracts/workspace-intelligence/change-operation-result.v1.json',
    'Proof-Carrying Change operation result'
  );
  emitWorkspaceActivity({
    kind: 'operation.completed',
    status:
      input.record.transaction.state === 'blocked' ||
      input.record.transaction.state === 'awaiting-human'
        ? 'blocked'
        : input.record.transaction.state === 'aborted'
          ? 'cancelled'
          : 'succeeded',
    component: 'proof-carrying-change',
    correlationId: input.lease.changeId,
    message: `${input.operation}: ${input.record.transaction.state}`,
    evidenceBindings: [
      {
        kind: 'artifact',
        ref: paths.capsule,
        role: 'output',
        provenance: 'authoritative',
      },
      {
        kind: 'artifact',
        ref: `${decisionRelativeDirectory(input.lease.changeId)}/transaction.json`,
        role: 'subject',
        provenance: 'authoritative',
      },
    ],
    attributes: {
      operation: input.operation,
      changeId: input.lease.changeId,
      goalId: input.lease.goalId,
      decisionState: input.record.transaction.state,
      assurancePassed: input.capsule.assurances.filter((assurance) => assurance.status === 'passed')
        .length,
      assuranceTotal: input.capsule.assurances.length,
    },
  });
  return payload;
}

async function loadChange(workspacePath: string, changeId: string) {
  const lease = await requireLease(workspacePath, changeId);
  const record = await readDecisionTransaction(workspacePath, changeId);
  return { lease, record };
}

export async function beginProofCarryingChange(input: {
  workspacePath: string;
  goalId?: string;
  actorKind?: Parameters<typeof actor>[0];
  actorId?: string;
}): Promise<ChangeOperationResult> {
  const workspacePath = path.resolve(input.workspacePath);
  const inspected = await inspectGoalLifecycle({
    workspacePath,
    goalId: input.goalId,
    validateBindings: true,
  });
  const goal = inspected.goalPack;
  if (!goal || !inspected.active) {
    throw new Error('No active Goal Pack is available, or the named Goal is not active.');
  }
  if (goal.state !== 'ready-to-plan') {
    throw new Error(`Goal ${goal.id} cannot begin a change while its state is ${goal.state}.`);
  }
  const snapshot = await currentSnapshot(workspacePath);
  const generation = snapshotGeneration(snapshot);
  if (
    generation.modelHash !== goal.sourceBinding.model.hash ||
    (goal.sourceBinding.graph.inputHash
      ? generation.inputHash !== goal.sourceBinding.graph.inputHash
      : generation.graphHash !== goal.sourceBinding.graph.hash)
  ) {
    throw new Error(`Goal ${goal.id} is no longer bound to the current architecture generation.`);
  }
  const changeId = `change-${goal.intent.category}-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const paths = pathsFor(changeId);
  const generatedAt = new Date().toISOString();
  const privateBaselineGraph = await materializeBaselineArtifactHashes(
    workspacePath,
    snapshot.graph
  );
  const baselineGraphDigest = hashCanonicalJson(privateBaselineGraph);
  const lease: ArchitectureChangeLease = {
    schemaVersion: ARCHITECTURE_CHANGE_LEASE_SCHEMA_VERSION,
    changeId,
    goalId: goal.id,
    createdAt: generatedAt,
    workspace: goal.workspace,
    scope: {
      kind: goal.scope.kind,
      projects: [...goal.scope.projects],
    },
    baseline: {
      model: reference({
        role: 'baseline-model',
        artifact: goal.sourceBinding.model.artifact,
        schemaVersion: goal.sourceBinding.model.schemaVersion,
        value: goal.sourceBinding.model.hash,
        semantics: 'workspace-model-structural-v1',
      }),
      graph: {
        ...reference({
          role: 'baseline-graph',
          artifact: goal.sourceBinding.graph.artifact,
          schemaVersion: goal.sourceBinding.graph.schemaVersion,
          // A Goal remains usable across a metadata-only Graph refresh when
          // the live input fingerprint is unchanged. In that case the lease
          // must pin the current materialization, not the older canonical JSON
          // digest retained by the immutable Goal Pack.
          value: generation.graphHash,
        }),
        inputHash: generation.inputHash,
      },
    },
    generation: generation.generation,
    semantics: 'optimistic-generation-guard',
    privateMaterialization: {
      artifact: paths.privateBaselineGraph,
      role: 'hash-bound-baseline-cache',
      portable: false,
      authoritative: false,
      digest: {
        algorithm: 'sha256',
        semantics: 'canonical-json-v1',
        value: baselineGraphDigest,
      },
    },
  };
  await writeWorkspaceArtifactJsonSet(workspacePath, paths.lease, [
    { relativePath: paths.privateBaselineGraph, payload: privateBaselineGraph },
    { relativePath: paths.lease, payload: lease },
  ]);
  const actorKind = input.actorKind ?? 'cli';
  const actorId = input.actorId ?? 'workspai-change';
  const goalReference = reference({
    role: 'intent',
    artifact: inspected.active.goalPack,
    schemaVersion: goal.schemaVersion,
    value: hashCanonicalJson(goal),
  });
  const criterionReferences = goal.successCriteria.map((criterion) =>
    reference({
      role: 'success-criterion',
      artifact: criterion.id,
      schemaVersion: 'workspai.goal-success-criterion.v1',
      value: hashCanonicalJson(criterion),
    })
  );
  let record = await append(
    workspacePath,
    null,
    changeId,
    event(
      'created',
      {
        summary: `Begin proof-carrying change for ${goal.id}.`,
        references: [goalReference, ...criterionReferences],
      },
      actorKind,
      actorId,
      generatedAt
    )
  );
  record = await append(
    workspacePath,
    record,
    changeId,
    event(
      'scope-bound',
      { summary: 'Bind immutable Goal scope.', scope: lease.scope },
      actorKind,
      actorId
    )
  );
  record = await append(
    workspacePath,
    record,
    changeId,
    event(
      'evidence-attached',
      {
        summary: 'Attach exact architecture generation and lease.',
        references: [
          lease.baseline.model,
          {
            role: lease.baseline.graph.role,
            artifact: lease.baseline.graph.artifact,
            schemaVersion: lease.baseline.graph.schemaVersion,
            digest: lease.baseline.graph.digest,
          },
          reference({
            role: 'architecture-lease',
            artifact: paths.lease,
            schemaVersion: lease.schemaVersion,
            value: hashCanonicalJson(lease),
          }),
        ],
      },
      actorKind,
      actorId
    )
  );
  await linkGoalChangeTransaction({
    workspacePath,
    goalId: goal.id,
    changeId,
  });
  const capsule = await publishCapsule(workspacePath, lease, record);
  return result({
    operation: 'begin',
    lease,
    record,
    capsule,
    nextActions: [
      `workspai change predict --change ${changeId} --file <prediction.json> --json`,
      `workspai change authorize --change ${changeId} --effects filesystem,command --json`,
    ],
  });
}

export async function recordProofCarryingChangePrediction(input: {
  workspacePath: string;
  changeId: string;
  prediction: PredictedArchitectureChange;
  actorKind?: Parameters<typeof actor>[0];
  actorId?: string;
}): Promise<ChangeOperationResult> {
  const { lease, record: initial } = await loadChange(input.workspacePath, input.changeId);
  await assertLeaseStillCurrent(input.workspacePath, lease);
  if (initial.transaction.state !== 'evidence-ready') {
    throw new Error(
      `Prediction requires evidence-ready state, observed ${initial.transaction.state}.`
    );
  }
  const prediction: PredictedArchitectureChange = {
    ...input.prediction,
    schemaVersion: PREDICTED_ARCHITECTURE_CHANGE_SCHEMA_VERSION,
    changeId: input.changeId,
    goalId: lease.goalId,
    baselineGeneration: lease.generation,
    nonCanonical: true,
    proofEligible: false,
    operations: [...input.prediction.operations].sort((left, right) =>
      operationKey(left.operation, left.targetKind, left.targetId).localeCompare(
        operationKey(right.operation, right.targetKind, right.targetId)
      )
    ),
  };
  await writeWorkspaceArtifactJson(
    input.workspacePath,
    pathsFor(input.changeId).prediction,
    prediction
  );
  const predictionReference = reference({
    role: 'noncanonical-prediction',
    artifact: pathsFor(input.changeId).prediction,
    schemaVersion: prediction.schemaVersion,
    value: hashCanonicalJson(prediction),
  });
  const record = await append(
    input.workspacePath,
    initial,
    input.changeId,
    event(
      'plan-attached',
      {
        summary: 'Attach an explicitly noncanonical architecture prediction.',
        references: [predictionReference],
      },
      input.actorKind ?? 'agent',
      input.actorId ?? 'workspai-agent'
    )
  );
  const capsule = await publishCapsule(input.workspacePath, lease, record);
  return result({
    operation: 'predict',
    lease,
    record,
    capsule,
    nextActions: [
      `workspai change authorize --change ${input.changeId} --effects filesystem,command --json`,
    ],
  });
}

/**
 * Bind a typed, portable execution plan to an evidence-ready PCC transaction.
 *
 * Domain integrations use this boundary instead of treating a broad effect
 * authorization as permission to execute an unrecorded plan. The payload is
 * persisted under the immutable change namespace and its canonical digest is
 * appended to the decision event chain before a human can authorize effects.
 */
export async function attachProofCarryingChangePlan(input: {
  workspacePath: string;
  changeId: string;
  role: string;
  schemaVersion: string;
  contractPath: string;
  payload: unknown;
  actorKind?: Parameters<typeof actor>[0];
  actorId?: string;
}): Promise<{
  changeId: string;
  state: string;
  artifact: string;
  digest: string;
}> {
  const { lease, record: initial } = await loadChange(input.workspacePath, input.changeId);
  await assertLeaseStillCurrent(input.workspacePath, lease);
  if (initial.transaction.state !== 'evidence-ready') {
    throw new Error(
      `Plan attachment requires evidence-ready state, observed ${initial.transaction.state}.`
    );
  }
  const role = input.role.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/.test(role)) {
    throw new Error(`Invalid proof-carrying plan role: ${input.role}`);
  }
  if (!input.schemaVersion.trim()) throw new Error('Plan schema version is required.');
  const contractPath = input.contractPath.replace(/\\/g, '/');
  if (
    !contractPath.startsWith('contracts/') ||
    contractPath.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    throw new Error(
      `Plan contract path must resolve inside the published contract root: ${input.contractPath}`
    );
  }
  if (
    !input.payload ||
    typeof input.payload !== 'object' ||
    (input.payload as { schemaVersion?: unknown }).schemaVersion !== input.schemaVersion
  ) {
    throw new Error('Plan payload schema version does not match its PCC reference.');
  }
  assertJsonSchemaContract(input.payload, contractPath, `${role} plan`);
  const digest = hashCanonicalJson(input.payload);
  const artifact = `${pathsFor(input.changeId).directory}/plans/${role}-${digest}.json`;
  await writeWorkspaceArtifactJson(input.workspacePath, artifact, input.payload);
  const record = await append(
    input.workspacePath,
    initial,
    input.changeId,
    event(
      'plan-attached',
      {
        summary: `Attach ${role} execution plan.`,
        references: [
          reference({
            role,
            artifact,
            schemaVersion: input.schemaVersion,
            value: digest,
          }),
        ],
      },
      input.actorKind ?? 'cli',
      input.actorId ?? 'workspai-plan'
    )
  );
  await publishCapsule(input.workspacePath, lease, record);
  return { changeId: input.changeId, state: record.transaction.state, artifact, digest };
}

export async function authorizeProofCarryingChange(input: {
  workspacePath: string;
  changeId: string;
  effectClasses: DecisionEffectReceipt['effectClass'][];
  grantedBy: string;
  actorKind?: Parameters<typeof actor>[0];
}): Promise<ChangeOperationResult> {
  const { lease, record: initial } = await loadChange(input.workspacePath, input.changeId);
  await assertLeaseStillCurrent(input.workspacePath, lease);
  if (input.effectClasses.length === 0)
    throw new Error('Authorization requires at least one effect class.');
  const record = await append(
    input.workspacePath,
    initial,
    input.changeId,
    event(
      'authorized',
      {
        summary: `Authorize bounded effect classes: ${input.effectClasses.join(', ')}.`,
        authorization: {
          grantedBy: input.grantedBy,
          grant: 'bounded-effects',
          effectClasses: [...new Set(input.effectClasses)].sort(),
        },
      },
      input.actorKind ?? 'human',
      input.grantedBy
    )
  );
  const capsule = await publishCapsule(input.workspacePath, lease, record);
  return result({
    operation: 'authorize',
    lease,
    record,
    capsule,
    nextActions: [
      `workspai change effect record --change ${input.changeId} --file <effect-receipt.json> --json`,
      `workspai change verify --change ${input.changeId} --json`,
    ],
  });
}

export async function resumeProofCarryingChange(input: {
  workspacePath: string;
  changeId: string;
  resumeTo: 'authorized' | 'executing' | 'verifying';
  reason: string;
  actorId: string;
}): Promise<ChangeOperationResult> {
  const { lease, record: initial } = await loadChange(input.workspacePath, input.changeId);
  if (initial.transaction.state !== 'blocked' && initial.transaction.state !== 'awaiting-human') {
    throw new Error(
      `Resume requires blocked or awaiting-human state, observed ${initial.transaction.state}.`
    );
  }
  const record = await append(
    input.workspacePath,
    initial,
    input.changeId,
    event(
      'resumed',
      { summary: input.reason, reason: input.reason, resumeTo: input.resumeTo },
      'human',
      input.actorId
    )
  );
  const capsule = await publishCapsule(input.workspacePath, lease, record);
  return result({
    operation: 'resume',
    lease,
    record,
    capsule,
    nextActions:
      input.resumeTo === 'verifying'
        ? [
            `workspai change verification record --change ${input.changeId} --file <verification-receipt.json> --json`,
          ]
        : [
            `workspai change effect record --change ${input.changeId} --file <effect-receipt.json> --json`,
          ],
  });
}

export async function recordProofCarryingChangeEffect(input: {
  workspacePath: string;
  changeId: string;
  receipt: DecisionEffectReceipt;
  actorKind?: Parameters<typeof actor>[0];
  actorId?: string;
}): Promise<ChangeOperationResult> {
  const { lease, record: initial } = await loadChange(input.workspacePath, input.changeId);
  const liveArtifacts = new Set(
    input.receipt.artifacts.map((artifact) => normalizedArtifactIdentity(artifact.artifact))
  );
  const deletedArtifacts = (input.receipt.deletedArtifacts ?? []).map((artifact) =>
    normalizedArtifactIdentity(artifact.artifact)
  );
  if (new Set(deletedArtifacts).size !== deletedArtifacts.length) {
    throw new Error('Effect receipt contains duplicate deleted-artifact identities.');
  }
  if (deletedArtifacts.some((artifact) => liveArtifacts.has(artifact))) {
    throw new Error('An effect artifact cannot be both present and deleted in one receipt.');
  }
  if (deletedArtifacts.length > 0 && input.receipt.status !== 'succeeded') {
    throw new Error('Only a succeeded effect may carry deleted-artifact tombstones.');
  }
  for (const artifact of input.receipt.artifacts) {
    if (!(await artifactDigestMatches(input.workspacePath, artifact))) {
      throw new Error(`Effect artifact is missing or corrupt: ${artifact.artifact}`);
    }
  }
  for (const deletedArtifact of input.receipt.deletedArtifacts ?? []) {
    if (!(await deletedArtifactReferenceMatches(input.workspacePath, deletedArtifact))) {
      throw new Error(
        `Deleted effect artifact is present, outside the governed scope, or has an invalid tombstone: ${deletedArtifact.artifact}`
      );
    }
  }
  const record = await append(
    input.workspacePath,
    initial,
    input.changeId,
    event(
      'effect-recorded',
      { summary: input.receipt.summary, effect: input.receipt },
      input.actorKind ?? 'agent',
      input.actorId ?? 'workspai-agent'
    )
  );
  const capsule = await publishCapsule(input.workspacePath, lease, record);
  return result({
    operation: 'effect-record',
    lease,
    record,
    capsule,
    nextActions:
      record.transaction.state === 'blocked'
        ? [`workspai change status --change ${input.changeId} --json`]
        : [`workspai change verify --change ${input.changeId} --json`],
  });
}

export async function recordProofCarryingChangeVerification(input: {
  workspacePath: string;
  changeId: string;
  receipt: DecisionVerificationReceipt;
  actorKind?: Parameters<typeof actor>[0];
  actorId?: string;
}): Promise<ChangeOperationResult> {
  const workspacePath = path.resolve(input.workspacePath);
  const { lease, record: initial } = await loadChange(workspacePath, input.changeId);
  if (!initial.transaction.requiredCriteria.includes(input.receipt.criterionId)) {
    throw new Error(
      `Verification criterion '${input.receipt.criterionId}' is outside the immutable Goal contract.`
    );
  }
  const snapshot = await currentSnapshot(workspacePath);
  const changePaths = pathsFor(input.changeId);
  const [actualOverlay, surpriseReport] = await Promise.all([
    readJson<WorkspaceKnowledgeGraphChangeOverlay>(workspacePath, changePaths.actualOverlay),
    readJson<ArchitectureSurpriseReport>(workspacePath, changePaths.surprises),
  ]);
  const verificationCriterion = changeVerificationCriterion(initial.transaction);
  const scopeVerification = initial.transaction.verifications
    .filter((receipt) => receipt.criterionId === verificationCriterion)
    .at(-1);
  if (!actualOverlay || !surpriseReport || scopeVerification?.status !== 'passed') {
    throw new Error(
      `Domain verification can be admitted only after change verify re-observes the Graph and records a passing ${verificationCriterion} receipt.`
    );
  }
  const current = snapshotGeneration(snapshot);
  const effectHeadDigest = currentDecisionEffectHeadDigest(initial.transaction, kernelPorts);
  if (
    input.receipt.target.modelHash !== current.modelHash ||
    input.receipt.target.graphHash !== current.graphHash ||
    input.receipt.target.effectHeadDigest !== effectHeadDigest ||
    scopeVerification.target.modelHash !== current.modelHash ||
    scopeVerification.target.graphHash !== current.graphHash ||
    scopeVerification.target.effectHeadDigest !== effectHeadDigest
  ) {
    throw new Error(
      'Verification receipt does not target the current Model, Graph, and effect head.'
    );
  }
  const effects = await projectCurrentArtifactReferences(
    workspacePath,
    initial.transaction.effects
  );
  const effectErrors = await currentEffectErrors(
    workspacePath,
    initial.transaction.effects,
    effects
  );
  if (effectErrors.length > 0) {
    throw new Error(`Cannot admit verification for invalid effects: ${effectErrors.join('; ')}`);
  }
  for (const artifact of scopeVerification.artifacts) {
    if (!(await artifactDigestMatches(workspacePath, artifact).catch(() => false))) {
      throw new Error(`Scope verification artifact is missing or corrupt: ${artifact.artifact}`);
    }
  }
  for (const artifact of input.receipt.artifacts) {
    if (!(await artifactDigestMatches(workspacePath, artifact))) {
      throw new Error(`Verification artifact is missing or corrupt: ${artifact.artifact}`);
    }
  }
  const actorKind = input.actorKind ?? 'ci';
  const actorId = input.actorId ?? 'workspai-verifier';
  let record = initial;
  if (record.transaction.state === 'blocked') {
    const resumable = record.transaction.blockers.every(
      (blocker) => blocker.code === 'change.verification.criteria_missing'
    );
    if (!resumable) {
      throw new Error(
        'The change is blocked by a condition that a verification receipt cannot resume.'
      );
    }
    record = await append(
      workspacePath,
      record,
      input.changeId,
      event(
        'resumed',
        { summary: 'Resume to admit a missing verification receipt.', resumeTo: 'verifying' },
        actorKind,
        actorId
      )
    );
  } else if (record.transaction.state !== 'verifying') {
    throw new Error(
      `Verification receipt requires verifying or criteria-blocked state; observed ${record.transaction.state}.`
    );
  }
  record = await append(
    workspacePath,
    record,
    input.changeId,
    event(
      'verification-recorded',
      { summary: input.receipt.summary, verification: input.receipt },
      actorKind,
      actorId
    )
  );
  if (record.transaction.state === 'verifying') {
    const satisfied = record.transaction.requiredCriteria.every((criterionId) => {
      const receipts = record.transaction.verifications.filter(
        (receipt) => receipt.criterionId === criterionId
      );
      return receipts.at(-1)?.status === 'passed';
    });
    if (satisfied) {
      record = await append(
        workspacePath,
        record,
        input.changeId,
        event(
          'committed',
          { summary: 'Seal the independently verified proof-carrying change.' },
          actorKind,
          actorId
        )
      );
    }
  }
  const capsule = await publishCapsule(workspacePath, lease, record);
  return result({
    operation: 'verification-record',
    lease,
    record,
    capsule,
    nextActions:
      record.transaction.state === 'committed'
        ? [`workspai change capsule validate --change ${input.changeId} --json`]
        : [`workspai change status --change ${input.changeId} --json`],
  });
}

function verificationArtifactReference(
  artifact: string,
  schemaVersion: string,
  payload: unknown,
  role = 'verification'
): DecisionArtifactReference {
  return reference({ role, artifact, schemaVersion, value: hashCanonicalJson(payload) });
}

function actualChanged(overlay: WorkspaceKnowledgeGraphChangeOverlay): boolean {
  return (
    overlay.summary.entityAdds +
      overlay.summary.entityRemovals +
      overlay.summary.entityChanges +
      overlay.summary.relationAdds +
      overlay.summary.relationRemovals +
      overlay.summary.relationChanges +
      overlay.summary.proofAdds +
      overlay.summary.proofRemovals +
      overlay.summary.proofChanges >
    0
  );
}

function normalizedArtifactIdentity(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function scopeArchitectureOverlay(input: {
  overlay: WorkspaceKnowledgeGraphChangeOverlay;
  scope: ArchitectureChangeLease['scope'];
  projectPrefixes: string[];
  scopedEntityIds: Set<string>;
}): WorkspaceKnowledgeGraphChangeOverlay {
  if (input.scope.kind === 'workspace') return input.overlay;
  const projects = new Set(input.scope.projects);
  const entityInScope = (entity: { projectId?: string }): boolean =>
    Boolean(entity.projectId && projects.has(entity.projectId));
  const entities = {
    added: input.overlay.entities.added.filter(entityInScope),
    removed: input.overlay.entities.removed.filter(entityInScope),
    changed: input.overlay.entities.changed.filter((change) =>
      entityInScope(change.after ?? change.before ?? {})
    ),
  };
  const relationInScope = (relation: { from: string; to: string }): boolean =>
    input.scopedEntityIds.has(relation.from) || input.scopedEntityIds.has(relation.to);
  const relations = {
    added: input.overlay.relations.added.filter(relationInScope),
    removed: input.overlay.relations.removed.filter(relationInScope),
    changed: input.overlay.relations.changed.filter((change) => {
      const relation = change.after ?? change.before;
      return Boolean(relation && relationInScope(relation));
    }),
  };
  const proofIds = new Set([
    ...entities.added.flatMap((entity) => entity.proofIds),
    ...entities.removed.flatMap((entity) => entity.proofIds),
    ...entities.changed.flatMap((change) => [
      ...(change.before?.proofIds ?? []),
      ...(change.after?.proofIds ?? []),
    ]),
    ...relations.added.flatMap((relation) => relation.proofIds),
    ...relations.removed.flatMap((relation) => relation.proofIds),
    ...relations.changed.flatMap((change) => [
      ...(change.before?.proofIds ?? []),
      ...(change.after?.proofIds ?? []),
    ]),
  ]);
  const artifactInScope = (artifact: string): boolean => {
    return input.projectPrefixes.some((prefix) => artifactWithinProjectPrefix(artifact, prefix));
  };
  const proofInScope = (proof: { id: string; artifact: string }): boolean =>
    proofIds.has(proof.id) || artifactInScope(proof.artifact);
  const proofs = {
    added: input.overlay.proofs.added.filter(proofInScope),
    removed: input.overlay.proofs.removed.filter(proofInScope),
    changed: input.overlay.proofs.changed.filter((change) => {
      const proof = change.after ?? change.before;
      return Boolean(proof && proofInScope(proof));
    }),
  };
  const impactedEntityIds = input.overlay.impactedEntityIds.filter((id) =>
    input.scopedEntityIds.has(id)
  );
  const changedArtifacts = input.overlay.changedArtifacts.filter(artifactInScope);
  const destructive = entities.removed.length + relations.removed.length + proofs.removed.length;
  const total =
    destructive +
    entities.added.length +
    entities.changed.length +
    relations.added.length +
    relations.changed.length +
    proofs.added.length +
    proofs.changed.length;
  const risk =
    total === 0
      ? 'none'
      : destructive > 0 || impactedEntityIds.length >= 10
        ? 'high'
        : impactedEntityIds.length >= 5 || total >= 5
          ? 'medium'
          : 'low';
  return {
    ...input.overlay,
    entities,
    relations,
    proofs,
    impactedEntityIds,
    changedArtifacts,
    summary: {
      entityAdds: entities.added.length,
      entityRemovals: entities.removed.length,
      entityChanges: entities.changed.length,
      relationAdds: relations.added.length,
      relationRemovals: relations.removed.length,
      relationChanges: relations.changed.length,
      proofAdds: proofs.added.length,
      proofRemovals: proofs.removed.length,
      proofChanges: proofs.changed.length,
      impactedEntities: impactedEntityIds.length,
      changedArtifacts: changedArtifacts.length,
      risk,
    },
  };
}

function filesystemArtifactIdentity(value: string): string {
  const normalized = path.normalize(path.resolve(value));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Match Graph artifact identities to observed effects by both portable label
 * and canonical filesystem target. Overlapping adopted project scopes may
 * project one physical file under multiple Graph labels; they must not require
 * duplicate effect receipts for the same mutation.
 */
export async function findUncoveredEffectArtifacts(input: {
  workspacePath: string;
  changedArtifacts: string[];
  receiptedArtifacts: string[];
}): Promise<string[]> {
  const receiptedIdentities = new Set(input.receiptedArtifacts.map(normalizedArtifactIdentity));
  const receiptedFilesystemIdentities = new Set<string>();
  for (const artifact of receiptedIdentities) {
    const candidate = await resolvePortableWorkspaceEvidenceCandidatePath(
      input.workspacePath,
      artifact
    );
    if (candidate) receiptedFilesystemIdentities.add(filesystemArtifactIdentity(candidate));
  }

  const uncovered: string[] = [];
  for (const artifact of input.changedArtifacts) {
    const identity = normalizedArtifactIdentity(artifact);
    if (receiptedIdentities.has(identity)) continue;
    const candidate = await resolvePortableWorkspaceEvidenceCandidatePath(
      input.workspacePath,
      identity
    );
    if (candidate && receiptedFilesystemIdentities.has(filesystemArtifactIdentity(candidate))) {
      continue;
    }
    uncovered.push(artifact);
  }
  return uncovered;
}

function artifactIsInsideChangeScope(input: {
  artifact: string;
  scope: ArchitectureChangeLease['scope'];
  projectPrefixes: string[];
  receiptedArtifacts: Set<string>;
}): boolean {
  const artifact = normalizedArtifactIdentity(input.artifact);
  if (input.receiptedArtifacts.has(artifact)) return true;
  if (input.scope.kind === 'workspace') return true;
  return input.projectPrefixes.some((prefix) => artifactWithinProjectPrefix(artifact, prefix));
}

async function artifactContentChanged(input: {
  workspacePath: string;
  artifact: string;
  baseline: ProofCarryingChangeBaseline;
  head: WorkspaceKnowledgeGraph;
}): Promise<boolean> {
  const identity = normalizedArtifactIdentity(input.artifact);
  const signatures = (graph: WorkspaceKnowledgeGraph): string[] | null => {
    const matching = graph.proofs.filter(
      (proof) => normalizedArtifactIdentity(proof.artifact) === identity
    );
    if (matching.length === 0) return [];
    if (matching.some((proof) => !proof.contentHash)) return null;
    return [...new Set(matching.map((proof) => proof.contentHash as string))].sort();
  };
  const before = signatures(input.baseline);
  const after = signatures(input.head);
  const currentHash = await rawArtifactContentHash(input.workspacePath, identity);
  const baselineHash = input.baseline.pccArtifactContentHashes?.[identity];

  // Compare the immutable baseline directly with current bytes when possible.
  // This remains correct even when a provider, entity, or relation disappears
  // from the current Graph. An absent current file is a real deletion.
  if (baselineHash) return currentHash === null || currentHash !== baselineHash;
  if (before && before.length > 0) {
    return currentHash === null || !before.includes(currentHash);
  }

  // A path not present in the baseline but present now is a real addition.
  if (before && before.length === 0) return currentHash !== null || Boolean(after?.length);

  // Old baselines may contain provider proofs without byte identity. Preserve
  // their fail-closed behavior; newly created baselines are materialized above.
  if (before === null || after === null) return true;
  return hashCanonicalJson(before) !== hashCanonicalJson(after);
}

export async function verifyProofCarryingChange(input: {
  workspacePath: string;
  changeId: string;
  strict?: boolean;
  refresh?: boolean;
  actorKind?: Parameters<typeof actor>[0];
  actorId?: string;
}): Promise<ChangeOperationResult> {
  const workspacePath = path.resolve(input.workspacePath);
  const { lease, record: initial } = await loadChange(workspacePath, input.changeId);
  if (initial.transaction.state !== 'authorized' && initial.transaction.state !== 'executing') {
    throw new Error(
      `Verification requires authorized or executing state, observed ${initial.transaction.state}.`
    );
  }
  if (input.refresh !== false) {
    await runWorkspaceIntelligenceChain({ workspacePath, strict: false, agent: 'generic' });
  }
  const snapshot = await currentSnapshot(workspacePath);
  const baseline = await readJson<WorkspaceKnowledgeGraph>(
    workspacePath,
    lease.privateMaterialization.artifact
  );
  if (!baseline || hashCanonicalJson(baseline) !== lease.privateMaterialization.digest.value) {
    throw new Error(
      `The hash-bound baseline materialization is missing or corrupt for ${input.changeId}.`
    );
  }
  const generatedAt = new Date().toISOString();
  const scopedProjects = snapshot.model.projects.filter((project) =>
    lease.scope.projects.includes(
      resolveGraphProjectScopeId(snapshot.graph, project.name, project.path)
    )
  );
  const scopedProjectPrefixes = scopedProjects
    .map((project) => normalizedArtifactIdentity(project.path).replace(/\/$/u, ''))
    .filter(Boolean);
  const overlay = scopeArchitectureOverlay({
    overlay: buildWorkspaceKnowledgeGraphChangeOverlay(
      baseline,
      snapshot.graph,
      new Date(generatedAt)
    ),
    scope: lease.scope,
    projectPrefixes: scopedProjectPrefixes,
    scopedEntityIds: new Set(
      [...baseline.entities, ...snapshot.graph.entities]
        .filter((entity) => entity.projectId && lease.scope.projects.includes(entity.projectId))
        .map((entity) => entity.id)
    ),
  });
  const paths = pathsFor(input.changeId);
  await writeWorkspaceArtifactJson(workspacePath, paths.actualOverlay, overlay);
  const actualReference = verificationArtifactReference(
    paths.actualOverlay,
    overlay.schemaVersion,
    overlay,
    'actual-architecture-overlay'
  );
  const prediction = await readJson<PredictedArchitectureChange>(workspacePath, paths.prediction);
  const predictionReference = prediction
    ? verificationArtifactReference(
        paths.prediction,
        prediction.schemaVersion,
        prediction,
        'noncanonical-prediction'
      )
    : null;
  const surprises = buildSurpriseReport({
    changeId: input.changeId,
    generatedAt,
    prediction,
    predictionReference,
    actual: overlay,
    actualReference,
  });
  await writeWorkspaceArtifactJson(workspacePath, paths.surprises, surprises);
  const surpriseReference = verificationArtifactReference(
    paths.surprises,
    surprises.schemaVersion,
    surprises,
    'architecture-surprises'
  );
  let record = initial;
  const actorKind = input.actorKind ?? 'cli';
  const actorId = input.actorId ?? 'workspai-change-verify';
  const currentEffects = await projectCurrentArtifactReferences(
    workspacePath,
    record.transaction.effects
  );
  const effectErrors = await currentEffectErrors(
    workspacePath,
    record.transaction.effects,
    currentEffects
  );
  if (effectErrors.length > 0) {
    record = await append(
      workspacePath,
      record,
      input.changeId,
      event(
        'blocked',
        {
          summary: 'Current source state does not match the effect ledger.',
          blocker: {
            code: 'change.effect_receipt.invalid',
            actionable: true,
            details: effectErrors.slice(0, 20).join('; '),
          },
        },
        actorKind,
        actorId
      )
    );
    const capsule = await publishCapsule(workspacePath, lease, record);
    return result({
      operation: 'verify',
      lease,
      record,
      capsule,
      nextActions: [
        'Review the current files, then record a new effect receipt for each corrected artifact.',
        `workspai change resume --change ${input.changeId} --to authorized --reason "Reconcile current effects" --json`,
        `workspai change effect record --change ${input.changeId} --file <effect-receipt.json> --json`,
        `workspai change verify --change ${input.changeId} --json`,
      ],
    });
  }
  if (actualChanged(overlay) && record.transaction.effects.length === 0) {
    record = await append(
      workspacePath,
      record,
      input.changeId,
      event(
        'blocked',
        {
          summary: 'Observed architecture change has no typed effect receipt.',
          blocker: {
            code: 'change.effect_receipt.missing',
            actionable: true,
            details: 'Record the actual mutation effect before verification can claim causality.',
          },
        },
        actorKind,
        actorId
      )
    );
    const capsule = await publishCapsule(workspacePath, lease, record);
    return result({
      operation: 'verify',
      lease,
      record,
      capsule,
      nextActions: [
        `workspai change resume --change ${input.changeId} --to authorized --reason "Record missing effect receipt" --json`,
      ],
    });
  }
  const receiptedArtifacts = record.transaction.effects
    .filter((effect) => effect.status === 'succeeded')
    .flatMap((effect) => [
      ...effect.artifacts.map((artifact) => artifact.artifact),
      ...(effect.deletedArtifacts ?? []).map((artifact) => artifact.artifact),
    ]);
  const receiptedArtifactSet = new Set(receiptedArtifacts.map(normalizedArtifactIdentity));
  const scopedChangedArtifacts = (
    await Promise.all(
      overlay.changedArtifacts.map(async (artifact) => ({
        artifact,
        contentChanged: await artifactContentChanged({
          workspacePath,
          artifact,
          baseline,
          head: snapshot.graph,
        }),
      }))
    )
  )
    .filter(
      ({ artifact, contentChanged }) =>
        contentChanged &&
        artifactIsInsideChangeScope({
          artifact,
          scope: lease.scope,
          projectPrefixes: scopedProjectPrefixes,
          receiptedArtifacts: receiptedArtifactSet,
        })
    )
    .map(({ artifact }) => artifact);
  const uncoveredArtifacts = await findUncoveredEffectArtifacts({
    workspacePath,
    // Concurrent work in another registered project is not an unexplained
    // effect of this project-scoped transaction. Shared/workspace mutations
    // remain in scope only when explicitly receipted by this Change.
    changedArtifacts: scopedChangedArtifacts,
    receiptedArtifacts,
  });
  if (uncoveredArtifacts.length > 0) {
    record = await append(
      workspacePath,
      record,
      input.changeId,
      event(
        'blocked',
        {
          summary: 'Observed architecture artifacts are not covered by typed effect receipts.',
          blocker: {
            code: 'change.effect_receipt.coverage_missing',
            actionable: true,
            details: `Uncovered artifacts: ${uncoveredArtifacts.slice(0, 20).join(', ')}`,
          },
        },
        actorKind,
        actorId
      )
    );
    const capsule = await publishCapsule(workspacePath, lease, record);
    return result({
      operation: 'verify',
      lease,
      record,
      capsule,
      nextActions: [
        `workspai change resume --change ${input.changeId} --to authorized --reason "Cover observed artifacts" --json`,
      ],
    });
  }
  const hasStableModelBaseline = await fsExtra.pathExists(
    path.join(workspacePath, WORKSPACE_MODEL_SNAPSHOT_REPORT_PATH)
  );
  const projectScopeName = lease.scope.projects[0];
  const scopedProjectRoots = scopedProjects.map((project) =>
    resolveWorkspaceProjectFilesystemPath(workspacePath, project.path, project)
  );
  const projectVerification = await canUseProjectVerification({
    workspacePath,
    record,
    lease,
    projectPrefixes: scopedProjectPrefixes,
    projectRoots: scopedProjectRoots,
    changedArtifacts: scopedChangedArtifacts,
    hasStableBaseline: hasStableModelBaseline,
    strict: input.strict === true,
  });
  const minimumEvidenceGeneratedAt = record.transaction.effects.reduce<string | undefined>(
    (latest, effect) =>
      !latest || Date.parse(effect.observedAt) > Date.parse(latest) ? effect.observedAt : latest,
    undefined
  );
  const verify = await buildWorkspaceVerify({
    workspacePath,
    ...(minimumEvidenceGeneratedAt ? { minimumEvidenceGeneratedAt } : {}),
    requiredProjects: projectVerification
      ? lease.scope.projects
      : snapshot.model.projects.map((project) => project.name),
    ...(projectVerification && projectScopeName
      ? {
          scope: projectScopeName,
          verificationMode: 'project' as const,
        }
      : {}),
  });
  if (
    !evaluateWorkspaceVerifyGate(verify, { strict: input.strict === true }).passed &&
    agentFrameworkRuntimeVerificationPending({ record, lease, verify })
  ) {
    await writeWorkspaceVerify(verify, workspacePath);
    const capsule = await publishCapsule(workspacePath, lease, record);
    const scopedProject = lease.scope.projects[0];
    return result({
      operation: 'verify',
      lease,
      record,
      capsule,
      nextActions: [
        ...(scopedProject
          ? [
              `workspai workspace run init --workspace ${JSON.stringify(workspacePath)} --scope ${JSON.stringify(scopedProject)} --json`,
              `workspai workspace run test --workspace ${JSON.stringify(workspacePath)} --scope ${JSON.stringify(scopedProject)} --json`,
              `workspai workspace run build --workspace ${JSON.stringify(workspacePath)} --scope ${JSON.stringify(scopedProject)} --json`,
            ]
          : []),
        `workspai change verify --change ${input.changeId} --json`,
      ],
    });
  }
  record = await append(
    workspacePath,
    record,
    input.changeId,
    event(
      'verification-started',
      { summary: 'Begin independent post-effect verification.' },
      actorKind,
      actorId
    )
  );
  const verifyPath = projectVerification
    ? await writeWorkspaceArtifactJson(workspacePath, paths.workspaceVerification, verify)
    : await writeWorkspaceVerify(verify, workspacePath);
  const relativeVerifyPath = path.relative(workspacePath, verifyPath).split(path.sep).join('/');
  const persistedVerify = await readJson<typeof verify>(workspacePath, relativeVerifyPath);
  if (!persistedVerify) {
    throw new Error(`Workspace Verify evidence was not persisted at ${relativeVerifyPath}.`);
  }
  await writeWorkspaceArtifactJson(workspacePath, paths.workspaceVerification, persistedVerify);
  const immutableVerify = await readJson<typeof verify>(workspacePath, paths.workspaceVerification);
  if (!immutableVerify) {
    throw new Error(
      `Change-scoped Workspace Verify evidence was not persisted at ${paths.workspaceVerification}.`
    );
  }
  // Artifact writers attach the active CLI run correlation at persistence time.
  // Bind the receipt to those exact bytes, not the pre-write in-memory value,
  // otherwise a freshly sealed CLI capsule fails its own integrity replay.
  const gate = evaluateWorkspaceVerifyGate(persistedVerify, { strict: input.strict === true });
  const verificationCriterion = changeVerificationCriterion(record.transaction);
  const current = snapshotGeneration(snapshot);
  const workspaceReceipt: DecisionVerificationReceipt = {
    id: `verify-workspace-${hashCanonicalJson({ generatedAt, verify: immutableVerify, gate }).slice(0, 16)}`,
    criterionId: verificationCriterion,
    status: gate.passed ? 'passed' : 'failed',
    summary: gate.passed
      ? `${projectVerification ? 'Project' : 'Workspace'} verification passed in ${gate.mode} mode.`
      : `${projectVerification ? 'Project' : 'Workspace'} verification blocked in ${gate.mode} mode: ${gate.reasons.join('; ')}`,
    target: {
      modelHash: current.modelHash,
      graphHash: current.graphHash,
      effectHeadDigest: currentDecisionEffectHeadDigest(record.transaction, kernelPorts),
    },
    artifacts: [
      verificationArtifactReference(
        paths.workspaceVerification,
        immutableVerify.schemaVersion,
        immutableVerify
      ),
      actualReference,
      surpriseReference,
    ],
    observedAt: generatedAt,
  };
  record = await append(
    workspacePath,
    record,
    input.changeId,
    event(
      'verification-recorded',
      { summary: workspaceReceipt.summary, verification: workspaceReceipt },
      actorKind,
      actorId
    )
  );
  if (record.transaction.state === 'verifying') {
    const missingCriteria = record.transaction.requiredCriteria.filter((criterionId) => {
      const receipts = record.transaction.verifications.filter(
        (receipt) => receipt.criterionId === criterionId
      );
      return receipts.at(-1)?.status !== 'passed';
    });
    if (missingCriteria.length > 0) {
      record = await append(
        workspacePath,
        record,
        input.changeId,
        event(
          'blocked',
          {
            summary: 'Required outcome verification is incomplete.',
            blocker: {
              code: 'change.verification.criteria_missing',
              actionable: true,
              details: `Missing passing receipts: ${missingCriteria.join(', ')}`,
            },
          },
          actorKind,
          actorId
        )
      );
    } else {
      record = await append(
        workspacePath,
        record,
        input.changeId,
        event(
          'committed',
          { summary: 'Seal the independently verified proof-carrying change.' },
          actorKind,
          actorId
        )
      );
    }
  }
  const capsule = await publishCapsule(workspacePath, lease, record);
  return result({
    operation: 'verify',
    lease,
    record,
    capsule,
    nextActions:
      record.transaction.state === 'committed'
        ? [`workspai change capsule validate --change ${input.changeId} --json`]
        : [`workspai change status --change ${input.changeId} --json`],
  });
}

export async function inspectProofCarryingChange(input: {
  workspacePath: string;
  changeId: string;
  operation?: 'status' | 'explain';
}): Promise<ChangeOperationResult> {
  const { lease, record } = await loadChange(input.workspacePath, input.changeId);
  const capsule = await buildCapsule({ workspacePath: input.workspacePath, lease, record });
  const transaction = record.transaction;
  const blockers = new Set(transaction.blockers.map((blocker) => blocker.code));
  const latestReceipt = (criterionId: string) =>
    transaction.verifications.filter((receipt) => receipt.criterionId === criterionId).at(-1);
  const missingCriteria = transaction.requiredCriteria.filter(
    (criterionId) => latestReceipt(criterionId)?.status !== 'passed'
  );
  let recoveryActions: string[] = [];
  if (transaction.state === 'blocked' || transaction.state === 'awaiting-human') {
    if (
      blockers.has('change.effect_receipt.missing') ||
      blockers.has('change.effect_receipt.invalid') ||
      blockers.has('change.effect_receipt.coverage_missing')
    ) {
      recoveryActions = [
        `workspai change resume --change ${input.changeId} --to authorized --reason "Record receipts for observed changes" --json`,
        `workspai change effect record --change ${input.changeId} --file <effect-receipt.json> --json`,
      ];
    } else if (blockers.has('decision.verification.failed')) {
      const scopeVerificationPassed =
        latestReceipt(changeVerificationCriterion(transaction))?.status === 'passed';
      recoveryActions = scopeVerificationPassed
        ? [
            `Resolve the failed criterion, then record a fresh passing receipt.`,
            `workspai change resume --change ${input.changeId} --to verifying --reason "Retry verification after remediation" --json`,
            `workspai change verification record --change ${input.changeId} --file <verification-receipt.json> --json`,
          ]
        : [
            `Resolve the reported Workspace Verify blockers, then rerun verification.`,
            `workspai change resume --change ${input.changeId} --to authorized --reason "Rerun Workspace Verify after remediation" --json`,
            `workspai change verify --change ${input.changeId} --json`,
          ];
    } else if (blockers.has('change.verification.criteria_missing')) {
      const scopeVerificationPassed =
        latestReceipt(changeVerificationCriterion(transaction))?.status === 'passed';
      recoveryActions = scopeVerificationPassed
        ? [
            `Record passing verification receipt(s) for: ${missingCriteria.join(', ') || 'the remaining Goal criteria'}.`,
            `workspai change verification record --change ${input.changeId} --file <verification-receipt.json> --json`,
          ]
        : [
            `Resolve the reported Workspace Verify blockers, then resume and rerun verification.`,
            `workspai change resume --change ${input.changeId} --to authorized --reason "Rerun Workspace Verify after resolving blockers" --json`,
            `workspai change verify --change ${input.changeId} --json`,
          ];
    } else if (
      transaction.state === 'awaiting-human' ||
      blockers.has('decision.verification.inconclusive')
    ) {
      recoveryActions = [
        `Resolve the pending human verification question before resuming this change.`,
        `workspai change explain --change ${input.changeId} --json`,
        `workspai change resume --change ${input.changeId} --to verifying --reason "Human resolved the pending verification question" --json`,
      ];
    } else {
      recoveryActions = [
        `workspai change explain --change ${input.changeId} --json`,
        `This blocker is not automatically resumable; resolve it or start a new Goal/change rather than replaying completed effects.`,
      ];
    }
  }
  return result({
    operation: input.operation ?? 'status',
    lease,
    record,
    capsule,
    nextActions:
      record.transaction.state === 'evidence-ready'
        ? [
            `workspai change authorize --change ${input.changeId} --effects filesystem,command --json`,
          ]
        : record.transaction.state === 'authorized' || record.transaction.state === 'executing'
          ? [`workspai change verify --change ${input.changeId} --json`]
          : recoveryActions,
  });
}

export async function listProofCarryingChanges(input: {
  workspacePath: string;
}): Promise<ProofCarryingChangeList> {
  const workspacePath = path.resolve(input.workspacePath);
  const changesRoot = await resolveContainedWorkspaceArtifactPath(
    workspacePath,
    '.workspai/changes',
    'directory'
  );
  const directoryEntries = changesRoot
    ? await fsExtra.readdir(changesRoot, { withFileTypes: true })
    : [];
  const changeIds = directoryEntries
    .filter((entry) => entry.isDirectory() && /^change-[a-z0-9][a-z0-9-]{7,95}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const entries: ProofCarryingChangeListEntry[] = [];
  let discoveredWorkspaceName: string | null = null;
  for (const changeId of changeIds) {
    try {
      const { lease, record } = await loadChange(workspacePath, changeId);
      discoveredWorkspaceName ??= lease.workspace.name;
      const capsule = await buildCapsule({ workspacePath, lease, record });
      const validation = await validateProofCarryingChangeCapsule({ workspacePath, changeId });
      const transactionBlockers = record.transaction.blockers.map(
        (blocker) => blocker.details ?? blocker.code
      );
      const assuranceBlockers =
        capsule.status === 'blocked'
          ? capsule.assurances
              .filter((assurance) => assurance.status === 'failed')
              .map((assurance) => `${assurance.id}: ${assurance.summary}`)
          : [];
      entries.push({
        changeId,
        goalId: lease.goalId,
        state: record.transaction.state,
        status: capsule.status,
        createdAt: record.transaction.createdAt,
        updatedAt: record.transaction.updatedAt,
        scope: lease.scope,
        assurance: {
          passed: capsule.assurances.filter((assurance) => assurance.status === 'passed').length,
          total: capsule.assurances.length,
        },
        blockers: [...new Set([...transactionBlockers, ...assuranceBlockers])],
        capsuleArtifact: pathsFor(changeId).capsule,
        valid: validation.valid,
        errors: validation.errors,
      });
    } catch (error) {
      entries.push({
        changeId,
        goalId: null,
        state: null,
        status: 'invalid',
        createdAt: null,
        updatedAt: null,
        scope: null,
        assurance: { passed: 0, total: 5 },
        blockers: [],
        capsuleArtifact: pathsFor(changeId).capsule,
        valid: false,
        errors: [error instanceof Error ? error.message : String(error)],
      });
    }
  }
  entries.sort((left, right) => {
    const byUpdated = (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '');
    return byUpdated || left.changeId.localeCompare(right.changeId);
  });
  const payload: ProofCarryingChangeList = {
    schemaVersion: PROOF_CARRYING_CHANGE_LIST_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    workspace: {
      name: discoveredWorkspaceName ?? (await workspaceIdentityName(workspacePath)),
    },
    changes: entries,
    summary: {
      total: entries.length,
      open: entries.filter((entry) => entry.status === 'open' || entry.status === 'verified')
        .length,
      blocked: entries.filter((entry) => entry.status === 'blocked').length,
      sealed: entries.filter((entry) => entry.status === 'sealed').length,
      aborted: entries.filter((entry) => entry.status === 'aborted').length,
      invalid: entries.filter((entry) => !entry.valid).length,
    },
  };
  assertJsonSchemaContract(
    payload,
    'contracts/workspace-intelligence/proof-carrying-change-list.v1.json',
    'Proof-Carrying Change list'
  );
  return payload;
}

export async function abortProofCarryingChange(input: {
  workspacePath: string;
  changeId: string;
  reason: string;
  actorId: string;
}): Promise<ChangeOperationResult> {
  const { lease, record: initial } = await loadChange(input.workspacePath, input.changeId);
  const record = await append(
    input.workspacePath,
    initial,
    input.changeId,
    event('aborted', { summary: input.reason, reason: input.reason }, 'human', input.actorId)
  );
  const capsule = await publishCapsule(input.workspacePath, lease, record);
  return result({ operation: 'abort', lease, record, capsule, nextActions: [] });
}

export type CapsuleValidation = ProofCarryingChangeCapsuleValidation;

export async function validateProofCarryingChangeCapsule(input: {
  workspacePath: string;
  changeId: string;
}): Promise<CapsuleValidation> {
  const paths = pathsFor(input.changeId);
  const capsule = await readJson<ProofCarryingChangeCapsule>(input.workspacePath, paths.capsule);
  if (!capsule) throw new Error(`Proof-carrying change capsule not found: ${input.changeId}`);
  const errors: string[] = [];
  if (capsule.schemaVersion !== PROOF_CARRYING_CHANGE_CAPSULE_SCHEMA_VERSION) {
    errors.push(`Unsupported capsule schema: ${capsule.schemaVersion}`);
  }
  if (capsule.changeId !== input.changeId) errors.push('Capsule change binding does not match.');
  if (hashCanonicalJson(capsuleWithoutIntegrity(capsule)) !== capsule.integrity.capsuleDigest) {
    errors.push('Capsule integrity digest does not match its canonical content.');
  }
  const { lease, record } = await loadChange(input.workspacePath, input.changeId);
  const leaseEvidence = record.transaction.evidence.find(
    (item) => item.role === 'architecture-lease'
  );
  if (!leaseEvidence || leaseEvidence.digest.value !== hashCanonicalJson(lease)) {
    errors.push('Architecture lease does not match the decision-ledger evidence binding.');
  }
  if (
    lease.goalId !== capsule.goalId ||
    lease.generation !==
      hashCanonicalJson({
        modelHash: lease.baseline.model.digest.value,
        graphHash: lease.baseline.graph.digest.value,
        inputHash: lease.baseline.graph.inputHash,
      })
  ) {
    errors.push('Architecture lease identity or generation binding is invalid.');
  }
  if (record.transaction.eventHeadDigest !== capsule.decision.eventHeadDigest) {
    errors.push('Capsule does not bind the current decision event head.');
  }
  if (hashCanonicalJson(record.transaction) !== capsule.decision.transaction.digest.value) {
    errors.push('Decision transaction projection digest does not match the capsule.');
  }
  if (
    capsule.decision.effectHeadDigest !==
      currentDecisionEffectHeadDigest(record.transaction, kernelPorts) ||
    capsule.decision.state !== record.transaction.state ||
    capsule.decision.generation !== record.transaction.generation
  ) {
    errors.push('Capsule decision state or effect head does not match the ledger.');
  }
  const currentEffects = await projectCurrentArtifactReferences(
    input.workspacePath,
    record.transaction.effects
  );
  const currentVerification = currentVerificationReferences(record.transaction.verifications);
  // Older v1 capsules published every historical reference. Keep them readable,
  // while validating the latest state derived independently from the ledger.
  const projectionMatches = (actual: unknown, current: unknown, legacy: unknown): boolean =>
    hashCanonicalJson(actual) === hashCanonicalJson(current) ||
    hashCanonicalJson(actual) === hashCanonicalJson(legacy);
  if (
    !projectionMatches(
      capsule.effects,
      currentEffects.artifacts,
      record.transaction.effects.flatMap((effect) => effect.artifacts)
    ) ||
    !projectionMatches(
      capsule.deletedArtifacts ?? [],
      currentEffects.deletedArtifacts,
      record.transaction.effects.flatMap((effect) => effect.deletedArtifacts ?? [])
    ) ||
    !projectionMatches(
      capsule.verification,
      currentVerification,
      record.transaction.verifications.flatMap((receipt) => receipt.artifacts)
    )
  ) {
    errors.push('Capsule artifact projection does not match its decision-ledger receipts.');
  }
  const baseline = await readJson<WorkspaceKnowledgeGraph>(
    input.workspacePath,
    lease.privateMaterialization.artifact
  );
  if (!baseline || hashCanonicalJson(baseline) !== lease.privateMaterialization.digest.value) {
    errors.push('Hash-bound baseline materialization is missing or corrupt.');
  }
  for (const artifact of [
    capsule.intent,
    capsule.decision.transaction,
    capsule.prediction,
    capsule.actualOverlay,
    capsule.surpriseReport,
    ...currentEffects.artifacts,
    ...currentVerification,
  ].filter((value): value is DecisionArtifactReference => Boolean(value))) {
    if (!(await artifactDigestMatches(input.workspacePath, artifact).catch(() => false))) {
      errors.push(`Referenced artifact is missing or corrupt: ${artifact.artifact}`);
    }
  }
  for (const deletedArtifact of currentEffects.deletedArtifacts) {
    if (
      !(await deletedArtifactReferenceMatches(input.workspacePath, deletedArtifact).catch(
        () => false
      ))
    ) {
      errors.push(
        `Deleted artifact tombstone is invalid or the artifact exists again: ${deletedArtifact.artifact}`
      );
    }
  }
  const validation: CapsuleValidation = {
    schemaVersion: PROOF_CARRYING_CHANGE_CAPSULE_VALIDATION_SCHEMA_VERSION,
    changeId: input.changeId,
    validatedAt: new Date().toISOString(),
    valid: errors.length === 0,
    errors,
    capsule,
  };
  assertJsonSchemaContract(
    validation,
    'contracts/workspace-intelligence/proof-carrying-change-capsule-validation.v1.json',
    'Proof-Carrying Change capsule validation'
  );
  return validation;
}

export async function exportProofCarryingChangeCapsule(input: {
  workspacePath: string;
  changeId: string;
  outputPath: string;
}): Promise<ProofCarryingChangeCapsuleExport> {
  const validation = await validateProofCarryingChangeCapsule(input);
  if (!validation.valid) {
    throw new Error(`Cannot export an invalid capsule: ${validation.errors.join('; ')}`);
  }
  const workspacePath = path.resolve(input.workspacePath);
  const outputPath = path.resolve(workspacePath, input.outputPath);
  const relative = path.relative(workspacePath, outputPath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Capsule export path must remain inside the workspace.');
  }
  const relativeArtifact = relative.split(path.sep).join('/');
  const writtenPath = await writeWorkspaceArtifactJson(
    workspacePath,
    relativeArtifact,
    validation.capsule
  );
  const exported: ProofCarryingChangeCapsuleExport = {
    schemaVersion: PROOF_CARRYING_CHANGE_CAPSULE_EXPORT_SCHEMA_VERSION,
    changeId: input.changeId,
    outputPath: writtenPath,
    validation,
  };
  assertJsonSchemaContract(
    exported,
    'contracts/workspace-intelligence/proof-carrying-change-capsule-export.v1.json',
    'Proof-Carrying Change capsule export'
  );
  return exported;
}

export function validatePredictedArchitectureChangeInput(
  value: unknown
): PredictedArchitectureChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Prediction input must be a JSON object.');
  }
  const candidate = value as Partial<PredictedArchitectureChange>;
  if (!Array.isArray(candidate.operations) || !Array.isArray(candidate.assumptions)) {
    throw new Error('Prediction input requires operations[] and assumptions[].');
  }
  const allowedOperations = new Set(['add', 'remove', 'change']);
  const allowedKinds = new Set(['entity', 'relation', 'proof', 'artifact']);
  const allowedConfidence = new Set(['high', 'medium', 'low']);
  for (const operation of candidate.operations) {
    if (
      !operation ||
      !allowedOperations.has(operation.operation) ||
      !allowedKinds.has(operation.targetKind) ||
      typeof operation.targetId !== 'string' ||
      operation.targetId.trim().length === 0 ||
      typeof operation.rationale !== 'string' ||
      !allowedConfidence.has(operation.confidence)
    ) {
      throw new Error('Prediction contains an invalid operation.');
    }
  }
  const risk = candidate.predictedRisk;
  if (!risk || !['none', 'low', 'medium', 'high'].includes(risk)) {
    throw new Error('Prediction requires predictedRisk: none, low, medium, or high.');
  }
  return {
    schemaVersion: PREDICTED_ARCHITECTURE_CHANGE_SCHEMA_VERSION,
    changeId: candidate.changeId ?? 'change-placeholder',
    goalId: candidate.goalId ?? 'goal-placeholder',
    generatedAt: candidate.generatedAt ?? new Date().toISOString(),
    baselineGeneration: candidate.baselineGeneration ?? 'pending-binding',
    nonCanonical: true,
    proofEligible: false,
    operations: candidate.operations,
    assumptions: candidate.assumptions.filter((item): item is string => typeof item === 'string'),
    predictedRisk: risk,
  };
}

export function validateEffectReceiptInput(value: unknown): DecisionEffectReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Effect receipt input must be a JSON object.');
  }
  const candidate = value as Partial<DecisionEffectReceipt>;
  if (
    typeof candidate.id !== 'string' ||
    !['filesystem', 'command', 'configuration', 'dependency', 'external'].includes(
      String(candidate.effectClass)
    ) ||
    !['succeeded', 'failed', 'uncertain'].includes(String(candidate.status)) ||
    typeof candidate.summary !== 'string' ||
    typeof candidate.observedAt !== 'string' ||
    typeof candidate.idempotencyKey !== 'string' ||
    !Array.isArray(candidate.artifacts)
  ) {
    throw new Error('Effect receipt is missing required typed fields.');
  }
  if (
    candidate.deletedArtifacts !== undefined &&
    (!Array.isArray(candidate.deletedArtifacts) ||
      candidate.deletedArtifacts.some(
        (artifact) =>
          !artifact ||
          typeof artifact.artifact !== 'string' ||
          (artifact.observedAt !== undefined && typeof artifact.observedAt !== 'string') ||
          (artifact.digest !== undefined &&
            (artifact.digest.algorithm !== 'sha256' ||
              artifact.digest.semantics !== 'deletion-tombstone-v1' ||
              typeof artifact.digest.value !== 'string'))
      ))
  ) {
    throw new Error('Effect receipt contains an invalid deleted-artifact tombstone.');
  }
  const receipt = candidate as DecisionEffectReceipt;
  return {
    ...receipt,
    ...(receipt.deletedArtifacts
      ? {
          deletedArtifacts: receipt.deletedArtifacts.map((artifact) =>
            artifact.digest
              ? artifact
              : createDeletedArtifactReference({
                  artifact: artifact.artifact,
                  observedAt: artifact.observedAt ?? receipt.observedAt,
                })
          ),
        }
      : {}),
  };
}

export function validateVerificationReceiptInput(value: unknown): DecisionVerificationReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Verification receipt input must be a JSON object.');
  }
  const candidate = value as Partial<DecisionVerificationReceipt>;
  if (
    typeof candidate.id !== 'string' ||
    typeof candidate.criterionId !== 'string' ||
    !['passed', 'failed', 'inconclusive'].includes(String(candidate.status)) ||
    typeof candidate.summary !== 'string' ||
    typeof candidate.observedAt !== 'string' ||
    !candidate.target ||
    typeof candidate.target.modelHash !== 'string' ||
    typeof candidate.target.graphHash !== 'string' ||
    typeof candidate.target.effectHeadDigest !== 'string' ||
    !Array.isArray(candidate.artifacts)
  ) {
    throw new Error('Verification receipt is missing required typed fields.');
  }
  return candidate as DecisionVerificationReceipt;
}

export function decisionTransactionForCapsule(
  capsule: ProofCarryingChangeCapsule,
  transaction: DecisionTransaction
): boolean {
  return (
    capsule.decision.eventHeadDigest === transaction.eventHeadDigest &&
    capsule.decision.transaction.digest.value === hashCanonicalJson(transaction)
  );
}

export async function assertAppliedProofCarryingChangeCurrent(input: {
  workspacePath: string;
  changeId: string;
  goalId: string;
}): Promise<{ modelHash: string; graphHash: string }> {
  const { lease, record } = await loadChange(input.workspacePath, input.changeId);
  if (lease.goalId !== input.goalId) {
    throw new Error(
      `Proof-carrying change ${input.changeId} is not bound to Goal ${input.goalId}.`
    );
  }
  const pendingStates = new Set(['authorized', 'executing', 'verifying']);
  const blockedPendingVerification =
    record.transaction.state === 'blocked' &&
    record.transaction.blockers.length > 0 &&
    record.transaction.blockers.every(
      (blocker) => blocker.code === 'change.verification.criteria_missing'
    );
  if (!pendingStates.has(record.transaction.state) && !blockedPendingVerification) {
    throw new Error(
      `Proof-carrying change ${input.changeId} is not an applied scaffold pending verification.`
    );
  }
  const filesystemEffects = record.transaction.effects.filter(
    (effect) => effect.effectClass === 'filesystem'
  );
  if (filesystemEffects.length === 0) {
    throw new Error(
      `Proof-carrying change ${input.changeId} has no succeeded filesystem effect receipt.`
    );
  }
  if (
    filesystemEffects.some(
      (effect) => effect.status !== 'succeeded' || effect.artifacts.length === 0
    )
  ) {
    throw new Error(
      `Proof-carrying change ${input.changeId} has incomplete or unsuccessful filesystem effects.`
    );
  }
  const currentEffects = await projectCurrentArtifactReferences(
    input.workspacePath,
    record.transaction.effects
  );
  const effectErrors = await currentEffectErrors(
    input.workspacePath,
    record.transaction.effects,
    currentEffects
  );
  if (effectErrors.length > 0) {
    throw new Error(
      `Proof-carrying change ${input.changeId} no longer matches effect artifacts: ${effectErrors.join('; ')}`
    );
  }

  const agentPlanReference = record.transaction.plans.find(
    (reference) => reference.role === AGENT_FRAMEWORK_PLAN_ROLE
  );
  if (agentPlanReference) {
    const plan = await readJson<Record<string, unknown>>(
      input.workspacePath,
      agentPlanReference.artifact
    );
    if (!plan || hashCanonicalJson(plan) !== agentPlanReference.digest.value) {
      throw new Error(
        `Proof-carrying change ${input.changeId} has a missing or corrupt agent framework plan.`
      );
    }
    const target = plan.target as { artifactPrefix?: unknown } | undefined;
    const prefix =
      typeof target?.artifactPrefix === 'string'
        ? normalizedArtifactIdentity(target.artifactPrefix).replace(/\/$/u, '')
        : '';
    const expectedFiles = Array.isArray(plan.files)
      ? plan.files.flatMap((candidate) => {
          if (!candidate || typeof candidate !== 'object') return [];
          const filePath = (candidate as { path?: unknown }).path;
          if (typeof filePath !== 'string') return [];
          const normalized = normalizedArtifactIdentity(filePath);
          return [prefix ? `${prefix}/${normalized}` : normalized];
        })
      : [];
    const receiptedArtifacts = new Set(
      filesystemEffects.flatMap((effect) =>
        effect.artifacts.map((artifact) => normalizedArtifactIdentity(artifact.artifact))
      )
    );
    const missing = expectedFiles.filter((artifact) => !receiptedArtifacts.has(artifact));
    if (expectedFiles.length === 0 || missing.length > 0) {
      throw new Error(
        `Proof-carrying change ${input.changeId} has a partial filesystem effect receipt.`
      );
    }
  }

  const snapshot = await currentSnapshot(input.workspacePath);
  const current = snapshotGeneration(snapshot);
  const baseline = await readJson<ProofCarryingChangeBaseline>(
    input.workspacePath,
    lease.privateMaterialization.artifact
  );
  if (!baseline || hashCanonicalJson(baseline) !== lease.privateMaterialization.digest.value) {
    throw new Error(
      `Proof-carrying change ${input.changeId} has a missing or corrupt architecture baseline.`
    );
  }
  const overlay = buildWorkspaceKnowledgeGraphChangeOverlay(baseline, snapshot.graph);
  const allowedArtifacts = new Set<string>();
  const changesRoot = await resolveContainedWorkspaceArtifactPath(
    input.workspacePath,
    '.workspai/changes',
    'directory'
  );
  const entries = changesRoot ? await fsExtra.readdir(changesRoot, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^change-[a-z0-9][a-z0-9-]{7,95}$/.test(entry.name)) continue;
    const candidate = await loadChange(input.workspacePath, entry.name).catch(() => null);
    if (!candidate || candidate.record.transaction.createdAt < lease.createdAt) continue;
    const successfulFilesystemEffects = candidate.record.transaction.effects.filter(
      (effect) => effect.effectClass === 'filesystem' && effect.status === 'succeeded'
    );
    if (successfulFilesystemEffects.length === 0) continue;
    for (const effect of successfulFilesystemEffects) {
      for (const artifact of effect.artifacts) {
        if (await artifactDigestMatches(input.workspacePath, artifact)) {
          allowedArtifacts.add(normalizedArtifactIdentity(artifact.artifact));
        }
      }
    }
    const predictionReference = candidate.record.transaction.plans.find(
      (reference) => reference.role === 'noncanonical-prediction'
    );
    if (!predictionReference) continue;
    const prediction = await readJson<PredictedArchitectureChange>(
      input.workspacePath,
      predictionReference.artifact
    );
    if (!prediction || hashCanonicalJson(prediction) !== predictionReference.digest.value) continue;
    for (const operation of prediction.operations) {
      if (operation.targetKind === 'artifact') {
        allowedArtifacts.add(normalizedArtifactIdentity(operation.targetId));
      }
    }
  }
  const unexplained = overlay.changedArtifacts
    .map(normalizedArtifactIdentity)
    .filter((artifact) => !allowedArtifacts.has(artifact));
  if (unexplained.length > 0) {
    throw new Error(
      `Proof-carrying change ${input.changeId} does not explain current architecture artifacts: ${unexplained.slice(0, 3).join(', ')}.`
    );
  }
  return {
    modelHash: current.modelHash,
    graphHash: current.graphHash,
  };
}

export async function assertSealedProofCarryingChangeCurrent(input: {
  workspacePath: string;
  changeId: string;
  goalId: string;
}): Promise<{ modelHash: string; graphHash: string }> {
  const validation = await validateProofCarryingChangeCapsule({
    workspacePath: input.workspacePath,
    changeId: input.changeId,
  });
  if (!validation.valid) {
    throw new Error(`Proof-carrying change ${input.changeId} failed capsule validation.`);
  }
  const { lease, record } = await loadChange(input.workspacePath, input.changeId);
  if (
    lease.goalId !== input.goalId ||
    record.transaction.state !== 'committed' ||
    validation.capsule.status !== 'sealed'
  ) {
    throw new Error(
      `Proof-carrying change ${input.changeId} is not a sealed change for ${input.goalId}.`
    );
  }
  const passing = [...record.transaction.verifications]
    .reverse()
    .find((receipt) => receipt.status === 'passed');
  if (!passing) {
    throw new Error(`Proof-carrying change ${input.changeId} has no passing verification receipt.`);
  }
  return {
    modelHash: passing.target.modelHash,
    graphHash: passing.target.graphHash,
  };
}
