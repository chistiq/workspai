import {
  WORKSPACE_GRAPH_EDGE_KINDS,
  WORKSPACE_GRAPH_EDGE_SOURCES,
  WORKSPACE_GRAPH_CONFIDENCE_LEVELS,
} from './contracts/workspace-dependency-graph-contract.js';
import {
  WORKSPACE_KNOWLEDGE_ENTITY_KINDS,
  WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION,
  WORKSPACE_KNOWLEDGE_RELATION_KINDS,
  WORKSPACE_KNOWLEDGE_DERIVATIONS,
  WORKSPACE_KNOWLEDGE_TRUST_LEVELS,
  WORKSPACE_KNOWLEDGE_CONFIDENCE_LEVELS,
  WORKSPACE_KNOWLEDGE_FRESHNESS_LEVELS,
  type WorkspaceKnowledgeGraph,
} from './contracts/workspace-knowledge-graph-contract.js';
import { WORKSPACE_INTELLIGENCE_ARTIFACTS } from './contracts/workspace-intelligence-runtime-registry.js';

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);
const member = (values: readonly string[], v: unknown): boolean =>
  typeof v === 'string' && values.includes(v);
const presentation = (v: Record<string, unknown>) =>
  member(WORKSPACE_KNOWLEDGE_DERIVATIONS, v.derivation) &&
  member(WORKSPACE_KNOWLEDGE_TRUST_LEVELS, v.trust) &&
  member(WORKSPACE_KNOWLEDGE_CONFIDENCE_LEVELS, v.confidence);

function admissibleTopology(value: unknown): boolean {
  if (
    !object(value) ||
    value.schemaVersion !== 'workspace-dependency-graph.v1' ||
    !text(value.generatedAt) ||
    !Number.isFinite(Date.parse(value.generatedAt)) ||
    !Array.isArray(value.nodes) ||
    value.nodes.length > 100_000 ||
    !Array.isArray(value.edges) ||
    value.edges.length > 1_000_000 ||
    !object(value.stats)
  )
    return false;
  const ids = new Set<string>();
  for (const node of value.nodes) {
    if (
      !object(node) ||
      !text(node.id) ||
      ids.has(node.id) ||
      typeof node.path !== 'string' ||
      (node.runtime !== undefined && !text(node.runtime)) ||
      (node.framework !== undefined && !text(node.framework)) ||
      (node.kind !== undefined && !text(node.kind))
    )
      return false;
    ids.add(node.id);
    const profile = node.operationalProfile;
    if (
      profile !== undefined &&
      (!object(profile) ||
        typeof profile.score !== 'number' ||
        !Number.isFinite(profile.score) ||
        profile.score < 0 ||
        profile.score > 100 ||
        !Array.isArray(profile.reasons) ||
        !profile.reasons.every((reason) => typeof reason === 'string') ||
        !object(profile.centrality) ||
        !['low', 'medium', 'high', 'critical'].includes(String(profile.weight)) ||
        !['normal', 'elevated', 'strict'].includes(String(profile.verificationPriority)))
    )
      return false;
    if (profile !== undefined) {
      const centrality = profile.centrality as Record<string, unknown>;
      for (const key of ['fanIn', 'fanOut', 'reach', 'betweenness'])
        if (
          typeof centrality[key] !== 'number' ||
          !Number.isFinite(centrality[key]) ||
          centrality[key] < 0
        )
          return false;
      if (typeof centrality.isHotspot !== 'boolean') return false;
    }
  }
  const edgeIds = new Set<string>();
  const incident = new Set<string>();
  let inferred = 0,
    contract = 0,
    manual = 0,
    lowConfidence = 0,
    withEvidence = 0;
  for (const edge of value.edges) {
    if (
      !object(edge) ||
      !text(edge.from) ||
      !text(edge.to) ||
      !ids.has(edge.from) ||
      !ids.has(edge.to) ||
      !member(WORKSPACE_GRAPH_EDGE_KINDS, edge.kind) ||
      !member(WORKSPACE_GRAPH_EDGE_SOURCES, edge.source) ||
      !member(WORKSPACE_GRAPH_CONFIDENCE_LEVELS, edge.confidence) ||
      !Array.isArray(edge.evidence) ||
      !edge.evidence.every(
        (entry) =>
          object(entry) &&
          typeof entry.file === 'string' &&
          (entry.detail === undefined || typeof entry.detail === 'string')
      )
    )
      return false;
    const key = JSON.stringify([edge.from, edge.to, edge.kind]);
    if (edgeIds.has(key)) return false;
    edgeIds.add(key);
    incident.add(edge.from);
    incident.add(edge.to);
    if (edge.source === 'inferred') inferred += 1;
    else if (edge.source === 'contract') contract += 1;
    else manual += 1;
    if (edge.confidence === 'low') lowConfidence += 1;
    if (edge.evidence.length > 0) withEvidence += 1;
  }
  const stats = value.stats;
  for (const key of [
    'nodeCount',
    'edgeCount',
    'inferredEdges',
    'contractEdges',
    'manualEdges',
    'authoritativeEdges',
    'lowConfidenceEdges',
    'orphanCount',
    'connectedNodeCount',
    'hotspotCount',
  ])
    if (!count(stats[key])) return false;
  if (typeof stats.density !== 'number' || !Number.isFinite(stats.density) || stats.density < 0)
    return false;
  for (const key of ['edgeCoverageRatio', 'evidenceCoverageRatio'])
    if (
      typeof stats[key] !== 'number' ||
      !Number.isFinite(stats[key]) ||
      stats[key] < 0 ||
      stats[key] > 1
    )
      return false;
  if (
    stats.nodeCount !== ids.size ||
    stats.edgeCount !== value.edges.length ||
    typeof stats.hasCycle !== 'boolean'
  )
    return false;
  if (
    stats.inferredEdges !== inferred ||
    stats.contractEdges !== contract ||
    stats.manualEdges !== manual ||
    stats.authoritativeEdges !== contract + manual ||
    stats.lowConfidenceEdges !== lowConfidence ||
    stats.connectedNodeCount !== incident.size ||
    stats.orphanCount !== ids.size - incident.size ||
    Number(stats.hotspotCount) > ids.size
  )
    return false;
  // The topology producer publishes three decimal places; project identity
  // normalization publishes four. Authenticate either exact representation,
  // rather than rejecting the producer's own persisted snapshot on retrieval.
  const matchesRatio = (observed: unknown, numerator: number, denominator: number) => {
    const ratio = denominator === 0 ? 1 : numerator / denominator;
    return [1_000, 10_000].some(
      (scale) => Math.abs(Number(observed) - Math.round(ratio * scale) / scale) < 1e-9
    );
  };
  if (
    !matchesRatio(stats.edgeCoverageRatio, incident.size, ids.size) ||
    !matchesRatio(stats.evidenceCoverageRatio, withEvidence, value.edges.length) ||
    (ids.size > 1
      ? !matchesRatio(stats.density, value.edges.length, ids.size * (ids.size - 1))
      : stats.density !== 0)
  )
    return false;
  if (
    value.diagnostics !== undefined &&
    (!Array.isArray(value.diagnostics) ||
      !value.diagnostics.every(
        (entry) =>
          object(entry) &&
          text(entry.code) &&
          text(entry.message) &&
          member(['info', 'warning', 'error'], entry.severity)
      ))
  )
    return false;
  return true;
}

/** Admission of persisted compatibility data, before any record is dereferenced. */
export function isAdmissibleWorkspaceKnowledgeGraph(
  value: unknown
): value is WorkspaceKnowledgeGraph {
  if (
    !object(value) ||
    value.schemaVersion !== WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION ||
    !text(value.generatedAt) ||
    !Number.isFinite(Date.parse(value.generatedAt)) ||
    !object(value.source) ||
    value.source.kind !== 'workspace-model' ||
    value.source.artifact !== WORKSPACE_INTELLIGENCE_ARTIFACTS.model ||
    value.source.hashAlgorithm !== 'sha256' ||
    !text(value.source.hash) ||
    !/^[a-f0-9]{64}$/u.test(value.source.hash) ||
    !object(value.workspace) ||
    !text(value.workspace.name) ||
    !admissibleTopology(value.projectTopology) ||
    !object(value.quality)
  )
    return false;
  for (const key of ['entities', 'relations', 'proofs', 'providers', 'diagnostics'])
    if (!Array.isArray(value[key]) || value[key].length > 1_000_000) return false;
  // Bound nested work and reject values JSON cannot safely represent. Iterative
  // walking avoids stack exhaustion before the model/source hash boundary.
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let visited = 0;
  while (pending.length) {
    const item = pending.pop();
    if (!item) break;
    if (++visited > 20_000_000 || item.depth > 64) return false;
    if (typeof item.value === 'number' && !Number.isFinite(item.value)) return false;
    if (item.value && typeof item.value === 'object')
      for (const child of Object.values(item.value))
        pending.push({ value: child, depth: item.depth + 1 });
  }
  const graph = value as unknown as WorkspaceKnowledgeGraph;
  const unique = (items: unknown[]): Set<string> | undefined => {
    const ids = new Set<string>();
    for (const item of items) {
      if (!object(item) || !text(item.id) || ids.has(item.id)) return undefined;
      ids.add(item.id);
    }
    return ids;
  };
  const entities = unique(graph.entities),
    proofs = unique(graph.proofs),
    relations = unique(graph.relations);
  if (!entities || !proofs || !relations || !unique(graph.providers)) return false;
  const refs = (v: unknown) =>
    strings(v) && new Set(v).size === v.length && v.every((id) => proofs.has(id));
  for (const e of graph.entities) {
    if (
      !member(WORKSPACE_KNOWLEDGE_ENTITY_KINDS, e.kind) ||
      !text(e.label) ||
      !object(e.identity) ||
      !text(e.identity.key) ||
      !text(e.identity.fingerprint) ||
      !/^[a-f0-9]{64}$/u.test(e.identity.fingerprint) ||
      !member(['workspace', 'project'], e.identity.scope) ||
      !strings(e.identity.aliases) ||
      !object(e.attributes) ||
      !refs(e.proofIds) ||
      (e.projectId !== undefined && !text(e.projectId))
    )
      return false;
    const scalar = (v: unknown) => v === null || ['string', 'boolean', 'number'].includes(typeof v);
    if (!Object.values(e.attributes).every((v) => (Array.isArray(v) ? v.every(scalar) : scalar(v))))
      return false;
  }
  for (const r of graph.relations)
    if (
      !entities.has(r.from) ||
      !entities.has(r.to) ||
      !member(WORKSPACE_KNOWLEDGE_RELATION_KINDS, r.kind) ||
      !presentation(r) ||
      !refs(r.proofIds)
    )
      return false;
  for (const p of graph.proofs)
    if (
      !text(p.provider) ||
      !text(p.artifact) ||
      !text(p.observedAt) ||
      !Number.isFinite(Date.parse(p.observedAt)) ||
      !presentation(p) ||
      !member(WORKSPACE_KNOWLEDGE_FRESHNESS_LEVELS, p.freshness) ||
      (p.contentHash !== undefined && !/^[a-f0-9]{64}$/u.test(p.contentHash)) ||
      (p.pointer !== undefined && typeof p.pointer !== 'string') ||
      (p.line !== undefined && (!count(p.line) || p.line < 1)) ||
      (p.column !== undefined && (!count(p.column) || p.column < 1)) ||
      (p.detail !== undefined && typeof p.detail !== 'string') ||
      /^(?:\/|[A-Za-z]:[\\/])/u.test(p.artifact)
    )
      return false;
  for (const p of graph.providers)
    if (
      !text(p.version) ||
      !member(['passed', 'partial', 'skipped', 'failed'], p.status) ||
      !member(['filesystem-read', 'git-read', 'runtime-probe', 'network'], p.permission) ||
      !count(p.discoveredEntities) ||
      !count(p.discoveredRelations) ||
      !count(p.proofCount) ||
      !strings(p.diagnostics) ||
      (p.inputCoverage !== undefined &&
        (!Array.isArray(p.inputCoverage) ||
          !p.inputCoverage.every(
            (coverage) =>
              object(coverage) &&
              member(['workspace', 'project'], coverage.scope) &&
              text(coverage.scopeId) &&
              member(
                ['complete-inventory', 'adaptive-semantic', 'adaptive-deep', 'derived'],
                coverage.tier
              ) &&
              member(['complete', 'bounded', 'not-applicable'], coverage.status) &&
              count(coverage.eligibleFiles) &&
              count(coverage.suppliedFiles) &&
              (coverage.fileBudget === undefined ||
                (count(coverage.fileBudget) && coverage.fileBudget > 0)) &&
              member(
                ['complete', 'component-language-round-robin-v1', 'derived'],
                coverage.selectionStrategy
              )
          )))
    )
      return false;
  for (const d of graph.diagnostics)
    if (
      !object(d) ||
      !text(d.code) ||
      !member(['info', 'warning', 'error'], d.severity) ||
      !text(d.message) ||
      (d.entityIds !== undefined &&
        (!strings(d.entityIds) || !d.entityIds.every((id) => entities.has(id)))) ||
      (d.relationIds !== undefined &&
        (!strings(d.relationIds) || !d.relationIds.every((id) => relations.has(id))))
    )
      return false;
  const q = graph.quality;
  if (
    q.entityCount !== entities.size ||
    q.relationCount !== relations.size ||
    q.proofCount !== proofs.size ||
    !count(q.conflictCount) ||
    !count(q.unknownCount) ||
    q.portable !== true ||
    q.secretValuesEmitted !== false
  )
    return false;
  for (const n of [
    q.entityProofCoverageRatio,
    q.relationProofCoverageRatio,
    q.providerSuccessRatio,
  ])
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1) return false;
  if (q.bindingCoverage !== undefined) {
    if (!object(q.bindingCoverage)) return false;
    for (const key of [
      'apiImplementation',
      'apiRuntimeRegistration',
      'projectTests',
      'projectDeployment',
      'projectOwnership',
    ]) {
      const coverage = q.bindingCoverage[key as keyof typeof q.bindingCoverage];
      if (
        !object(coverage) ||
        !count(coverage.eligibleCount) ||
        !count(coverage.boundCount) ||
        !count(coverage.unknownCount) ||
        coverage.boundCount + coverage.unknownCount !== coverage.eligibleCount ||
        (coverage.eligibleCount === 0
          ? coverage.coverageRatio !== null
          : typeof coverage.coverageRatio !== 'number' ||
            !Number.isFinite(coverage.coverageRatio) ||
            Math.abs(coverage.coverageRatio - coverage.boundCount / coverage.eligibleCount) > 1e-9)
      )
        return false;
    }
  }
  if (q.completeness !== undefined) {
    const completeness = q.completeness;
    if (
      !object(completeness) ||
      !member(['complete', 'bounded'], completeness.status) ||
      !object(completeness.inventory) ||
      !object(completeness.providers)
    )
      return false;
    const inventory = completeness.inventory,
      providers = completeness.providers;
    for (const key of [
      'scopeCount',
      'completeScopes',
      'boundedScopes',
      'eligibleFiles',
      'indexedFiles',
    ])
      if (!count(inventory[key as keyof typeof inventory])) return false;
    for (const key of ['complete', 'bounded', 'notApplicable', 'failed'])
      if (!count(providers[key as keyof typeof providers])) return false;
    if (
      inventory.completeScopes + inventory.boundedScopes !== inventory.scopeCount ||
      typeof inventory.eligibleFileCountExact !== 'boolean' ||
      providers.complete + providers.bounded + providers.notApplicable + providers.failed !==
        graph.providers.length ||
      (completeness.status === 'complete' &&
        (inventory.boundedScopes > 0 || providers.bounded > 0 || providers.failed > 0))
    )
      return false;
  }
  const inputs = graph.source.inputs;
  if (
    inputs !== undefined &&
    (!object(inputs) ||
      inputs.schemaVersion !== 'workspace-knowledge-graph-inputs.v1' ||
      inputs.strategy !== 'hybrid-git-content-v2' ||
      inputs.hashAlgorithm !== 'sha256' ||
      typeof inputs.hash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(inputs.hash) ||
      !Array.isArray(inputs.scopes) ||
      !inputs.scopes.every(
        (s) =>
          object(s) &&
          member(['workspace', 'project'], s.kind) &&
          text(s.id) &&
          member(['git-worktree-v2', 'content-merkle-v1'], s.strategy) &&
          typeof s.hash === 'string' &&
          /^[a-f0-9]{64}$/u.test(s.hash) &&
          count(s.fileCount) &&
          count(s.fileLimit) &&
          s.fileLimit > 0 &&
          typeof s.truncated === 'boolean' &&
          (s.eligibleFileCount === undefined || count(s.eligibleFileCount)) &&
          (s.eligibleFileCountExact === undefined ||
            typeof s.eligibleFileCountExact === 'boolean') &&
          (s.inventoryMode === undefined ||
            member(['complete', 'emergency-bounded'], s.inventoryMode)) &&
          (s.inventoryStrategy === undefined ||
            member(['git-index-worktree-v1', 'filesystem-bfs-v1'], s.inventoryStrategy)) &&
          (s.selection === undefined ||
            (object(s.selection) &&
              s.selection.strategy === 'component-language-round-robin-v1' &&
              count(s.selection.semanticFileCount) &&
              count(s.selection.deepFileCount) &&
              count(s.selection.semanticFileBudget) &&
              s.selection.semanticFileBudget > 0 &&
              count(s.selection.deepFileBudget) &&
              s.selection.deepFileBudget > 0 &&
              count(s.selection.sourceExtractionFileBudget) &&
              s.selection.sourceExtractionFileBudget > 0))
      ))
  )
    return false;
  if (inputs !== undefined) {
    const scopeIds = new Set<string>();
    const projectScopeIds = new Set<string>();
    let workspaceScopes = 0;
    for (const scope of inputs.scopes) {
      const key = `${scope.kind}:${scope.id}`;
      if (scopeIds.has(key)) return false;
      scopeIds.add(key);
      if (scope.kind === 'workspace') workspaceScopes += 1;
      else projectScopeIds.add(scope.id);
    }
    if (
      workspaceScopes !== 1 ||
      graph.entities.some(
        (entity) => entity.projectId !== undefined && !projectScopeIds.has(entity.projectId)
      )
    )
      return false;
    const topologyIds = new Set(graph.projectTopology.nodes.map((node) => node.id));
    if (
      topologyIds.size !== projectScopeIds.size ||
      [...topologyIds].some((id) => !projectScopeIds.has(id))
    )
      return false;
  }
  return true;
}
