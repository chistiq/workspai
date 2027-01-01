import {
  createWorkspaceKnowledgeGraphGeneration,
  GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION,
} from './workspace-knowledge-graph-generation.js';
import {
  WORKSPACE_KNOWLEDGE_ENTITY_KINDS,
  WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION,
  WORKSPACE_KNOWLEDGE_RELATION_KINDS,
  type WorkspaceKnowledgeEntity,
  type WorkspaceKnowledgeEntityKind,
  type WorkspaceKnowledgeGraph,
  type WorkspaceKnowledgeProof,
  type WorkspaceKnowledgeRelation,
  type WorkspaceKnowledgeRelationKind,
} from './contracts/workspace-knowledge-graph-contract.js';
import type { WorkspaceDependencyGraph } from './contracts/workspace-dependency-graph-contract.js';
import { WORKSPACE_INTELLIGENCE_ARTIFACTS } from './contracts/workspace-intelligence-runtime-registry.js';
import {
  GRAPH_SHADOW_KIND_MAPPINGS,
  GRAPH_SHADOW_RELATION_MAPPINGS,
  projectPackageIdentity,
  parseRenderedPackageIdentity,
} from './graph-shadow-comparison-projection.js';
import type { PackageGraphShadowInput } from './graph-shadow-parity.js';
import { hashCanonicalJson } from './workspace-model-hash.js';
import { withWorkspaceProofLinkSession } from './graph-package-workspace-algorithms.js';

export { GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION } from './workspace-knowledge-graph-generation.js';

const WORKSPACE_ENTITY_KIND_SET = new Set<string>(WORKSPACE_KNOWLEDGE_ENTITY_KINDS);
const WORKSPACE_RELATION_KIND_SET = new Set<string>(WORKSPACE_KNOWLEDGE_RELATION_KINDS);
const MAX_CANONICAL_QUALITY_DETAIL_BYTES = 8 * 1024 * 1024;
const NPM_LIFECYCLE_STAGE = new Map([
  ['build', 'build'],
  ['check', 'verify'],
  ['deploy', 'deploy'],
  ['lint', 'lint'],
  ['release', 'release'],
  ['test', 'test'],
  ['test:coverage', 'test'],
  ['typecheck', 'typecheck'],
  ['verify', 'verify'],
]);

const PACKAGE_KIND_TO_WORKSPACE: Readonly<Record<string, WorkspaceKnowledgeEntityKind>> =
  Object.freeze({
    workspace: 'workspace',
    repository: 'project',
    project: 'project',
    service: 'service',
    api: 'api',
    endpoint: 'endpoint',
    schema: 'schema',
    contract: 'protocol',
    language: 'language',
    package: 'package',
    runtime: 'runtime-unit',
    gate: 'lifecycle-stage',
    module: 'module',
    file: 'file',
    symbol: 'symbol',
    database: 'database',
    queue: 'queue',
    container: 'container',
    deployment: 'deployment',
    pipeline: 'pipeline',
    environment: 'environment',
    document: 'document',
    decision: 'decision',
    test: 'test-suite',
    owner: 'owner',
  });

const PACKAGE_RELATION_TO_WORKSPACE: Readonly<Record<string, WorkspaceKnowledgeRelationKind>> =
  Object.freeze({
    contains: 'contains',
    defines: 'defines',
    imports: 'imports',
    'depends-on': 'depends-on',
    exposes: 'exposes',
    implements: 'implements',
    'uses-language': 'uses-language',
    calls: 'calls',
    'reads-from': 'reads-from',
    'writes-to': 'writes-to',
    produces: 'publishes',
    consumes: 'consumes',
    'deployed-as': 'deploys',
    'runs-on': 'runs-on',
    'routes-to': 'routes-to',
    'documented-by': 'documents',
    'decided-by': 'decided-by',
    'owned-by': 'owns',
    'produced-by': 'generated-by',
    'configured-by': 'configured-by',
  });

function reverseShadowKind(kind: string): string {
  for (const [legacy, mapped] of Object.entries(GRAPH_SHADOW_KIND_MAPPINGS)) {
    if (mapped === kind) return legacy;
  }
  return kind;
}

function reverseShadowRelation(relation: string): string {
  for (const [legacy, mapped] of Object.entries(GRAPH_SHADOW_RELATION_MAPPINGS)) {
    if (mapped === relation) return legacy;
  }
  return relation;
}

function workspaceEntityKind(kind: string): WorkspaceKnowledgeEntityKind | undefined {
  const mapped = PACKAGE_KIND_TO_WORKSPACE[kind] ?? reverseShadowKind(kind);
  return WORKSPACE_ENTITY_KIND_SET.has(mapped)
    ? (mapped as WorkspaceKnowledgeEntityKind)
    : undefined;
}

function workspaceRelationKind(relation: string): WorkspaceKnowledgeRelationKind | undefined {
  const mapped = PACKAGE_RELATION_TO_WORKSPACE[relation] ?? reverseShadowRelation(relation);
  return WORKSPACE_RELATION_KIND_SET.has(mapped)
    ? (mapped as WorkspaceKnowledgeRelationKind)
    : undefined;
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : numerator / denominator;
}

type CompatProofPresentation = Pick<
  WorkspaceKnowledgeProof,
  'derivation' | 'trust' | 'confidence' | 'freshness'
>;

/**
 * Compatibility renderer must not fabricate, upgrade, or delete proof.
 * Presentation fields are a conservative workspace-schema translation of the
 * package edge proof that already exists. Missing state is never treated as
 * observed or verified.
 */
function proofPresentation(input: {
  readonly state?: string;
  readonly authorities?: readonly string[];
}): CompatProofPresentation {
  const inferred = input.authorities?.includes('inferred') === true;
  const derivation: WorkspaceKnowledgeProof['derivation'] = inferred ? 'inferred' : 'extracted';
  switch (input.state) {
    case 'verified':
      return { derivation, trust: 'authoritative', confidence: 'high', freshness: 'fresh' };
    case 'corroborated':
      return { derivation, trust: 'corroborated', confidence: 'high', freshness: 'fresh' };
    case 'supported':
      return { derivation, trust: 'observed', confidence: 'medium', freshness: 'fresh' };
    case 'disputed':
      return { derivation, trust: 'ambiguous', confidence: 'low', freshness: 'fresh' };
    case 'insufficient':
      return { derivation, trust: 'observed', confidence: 'low', freshness: 'unknown' };
    case 'unresolved':
      return { derivation, trust: 'ambiguous', confidence: 'low', freshness: 'unknown' };
    default:
      return { derivation, trust: 'ambiguous', confidence: 'low', freshness: 'unknown' };
  }
}

export type GraphPackageCompatibilitySourceBinding =
  | {
      readonly status: 'bound';
      readonly modelHash: string;
      readonly packageInputsDigest: string;
      readonly bindingDigest: string;
    }
  | {
      readonly status: 'unbound';
      readonly modelHash: string;
    };

export interface GraphPackageCompatibilityRenderRequest {
  readonly projectId: string;
  readonly workspaceName: string;
  readonly generatedAt: string;
  readonly package: PackageGraphShadowInput;
  readonly projectTopology: WorkspaceDependencyGraph;
  readonly sourceBinding: GraphPackageCompatibilitySourceBinding;
}

function sourceBindingIsProven(
  binding: GraphPackageCompatibilitySourceBinding,
  packageInputsDigest: string
): binding is Extract<GraphPackageCompatibilitySourceBinding, { status: 'bound' }> {
  if (binding.status !== 'bound') return false;
  if (binding.packageInputsDigest !== packageInputsDigest) return false;
  return (
    binding.bindingDigest ===
    hashCanonicalJson({
      modelHash: binding.modelHash,
      packageInputsDigest: binding.packageInputsDigest,
    })
  );
}

/**
 * Renders a package canonical Graph into the supported workspace-knowledge-graph.v1
 * artifact. Unmapped ontology is omitted with diagnostics; it is never forced into
 * an unsupported schema field. Completeness is bounded whenever anything is omitted
 * or the workspace-model source field is not proven bound to this generation.
 */
export function renderCanonicalGraphAsWorkspaceKnowledgeGraph(
  request: GraphPackageCompatibilityRenderRequest
): WorkspaceKnowledgeGraph {
  if (!request.projectTopology || !Array.isArray(request.projectTopology.nodes)) {
    throw new Error('Compatibility renderer requires a host-supplied project topology.');
  }
  const diagnostics: WorkspaceKnowledgeGraph['diagnostics'] = [];
  const addCanonicalQualityDiagnostic = (kind: string, values: readonly unknown[]): void => {
    if (values.length === 0) return;
    const serialized = JSON.stringify(values);
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_CANONICAL_QUALITY_DETAIL_BYTES) {
      diagnostics.push({
        code: `GRAPH_COMPAT_CANONICAL_${kind.toUpperCase()}`,
        severity: 'warning',
        message: serialized,
      });
      return;
    }
    const sample = values.slice(0, 64);
    diagnostics.push({
      code: `GRAPH_COMPAT_CANONICAL_${kind.toUpperCase()}_BOUNDED`,
      severity: 'warning',
      message: JSON.stringify({
        totalCount: values.length,
        omittedCount: values.length - sample.length,
        completeRecordsDigest: hashCanonicalJson(values),
        sample,
      }),
    });
  };
  for (const code of new Set(request.package.graph.diagnostics.map((item) => item.code))) {
    diagnostics.push({ code, severity: 'info', message: `Independent graph reported ${code}.` });
  }
  addCanonicalQualityDiagnostic('unresolved', request.package.graph.unresolved);
  const conflicts = [
    ...(request.package.graph.disputes ?? []),
    ...(request.package.quality.conflicts ?? []),
  ];
  const conflictsById = new Map(conflicts.map((conflict) => [conflict.id, conflict]));
  addCanonicalQualityDiagnostic('conflicts', [...conflictsById.values()]);
  addCanonicalQualityDiagnostic('coverage', request.package.quality.coverage);
  for (const zone of [
    ...request.package.quality.unknownZones,
    ...request.package.quality.unsupportedZones,
  ]) {
    diagnostics.push({
      code: zone.code,
      severity: 'warning',
      message: `Independent graph reported a bounded or unsupported surface (${zone.code}).`,
    });
  }
  const entities: WorkspaceKnowledgeEntity[] = [];
  const entityIds = new Map<string, number>();
  const proofs: WorkspaceKnowledgeProof[] = [];
  const proofIdsByKey = new Map<string, string>();
  const proofOrdinals = new Map<string, number>();
  let omittedOntology = false;

  const rememberProofs = (edge: PackageGraphShadowInput['graph']['edges'][number]): string[] => {
    const ids = new Set<string>();
    const evidenceEntries = [
      ...edge.proof.evidence.map((evidence) => ({
        evidence,
        role: 'evidence',
        group: null as string | null,
      })),
      ...(edge.proof.counterEvidence ?? []).map((evidence) => ({
        evidence,
        role: 'counter-evidence',
        group: null as string | null,
      })),
      ...(edge.proof.corroborationGroups ?? []).flatMap((group) =>
        group.evidence.map((evidence) => ({
          evidence,
          role: 'corroboration',
          group: group.root,
        }))
      ),
    ];
    if (evidenceEntries.length === 0 && edge.proof.inputDigest) {
      omittedOntology = true;
      diagnostics.push({
        code: 'GRAPH_COMPAT_PROOF_WITHOUT_LOCATOR',
        severity: 'warning',
        message: 'Digest-only proof has no portable evidence locator.',
      });
    }
    const presentation = proofPresentation(edge.proof);
    const canonical = edge.freshness;
    const expiry = canonical?.validUntil ? Date.parse(canonical.validUntil) : undefined;
    presentation.freshness =
      canonical?.status === 'stale' ||
      (expiry !== undefined &&
        (!Number.isFinite(expiry) || expiry <= Date.parse(request.generatedAt)))
        ? 'stale'
        : canonical?.status === 'current'
          ? 'fresh'
          : 'unknown';
    const normalizeEvidence = (evidence: (typeof evidenceEntries)[number]['evidence']) => ({
      ...(evidence.id ? { id: evidence.id } : {}),
      ...(evidence.sourceKind ? { sourceKind: evidence.sourceKind } : {}),
      ...(evidence.relativeLocator ? { relativeLocator: evidence.relativeLocator } : {}),
      ...(evidence.pointer !== undefined ? { pointer: evidence.pointer } : {}),
      ...(evidence.line !== undefined ? { line: evidence.line } : {}),
      ...(evidence.column !== undefined ? { column: evidence.column } : {}),
      ...(evidence.digest ? { digest: evidence.digest } : {}),
      ...(evidence.artifact ? { artifact: evidence.artifact } : {}),
      ...(evidence.producer ? { producer: evidence.producer } : {}),
    });
    const uniqueEvidence = (values: readonly (typeof evidenceEntries)[number]['evidence'][]) =>
      [
        ...new Map(
          values.map((evidence) => {
            const normalized = normalizeEvidence(evidence);
            return [hashCanonicalJson(normalized), normalized] as const;
          })
        ).entries(),
      ]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, evidence]) => evidence);
    const groups = (edge.proof.corroborationGroups ?? [])
      .map((group) => ({
        root: group.root,
        evidence: uniqueEvidence(group.evidence),
      }))
      .sort(
        (a, b) =>
          a.root.localeCompare(b.root) || hashCanonicalJson(a).localeCompare(hashCanonicalJson(b))
      );
    const counterEvidence = uniqueEvidence(edge.proof.counterEvidence ?? []);
    const canonicalProvenance = {
      edgeState: edge.state ?? 'unknown',
      derivations: [...new Set(edge.derivations ?? [])].sort(),
      proofState: edge.proof.state ?? 'unknown',
      authorities: [...new Set(edge.proof.authorities ?? [])].sort(),
      policy: edge.proof.policy ?? null,
      corroborationGroups: groups,
      counterEvidence,
      missingRequirements: [...new Set(edge.proof.missingRequirements ?? [])].sort(),
      evaluatedAt: edge.proof.evaluatedAt ?? null,
      inputDigest: edge.proof.inputDigest ?? null,
      explanationCode: edge.proof.explanationCode ?? null,
      freshness: edge.freshness ?? null,
    };
    evidenceEntries.sort(
      (a, b) =>
        a.role.localeCompare(b.role) ||
        (a.group ?? '').localeCompare(b.group ?? '') ||
        hashCanonicalJson(normalizeEvidence(a.evidence)).localeCompare(
          hashCanonicalJson(normalizeEvidence(b.evidence))
        )
    );
    for (const entry of evidenceEntries) {
      const evidence = entry.evidence;
      const locator = evidence.relativeLocator;
      if (!locator) {
        omittedOntology = true;
        diagnostics.push({
          code: 'GRAPH_COMPAT_PROOF_WITHOUT_LOCATOR',
          severity: 'warning',
          message: `${entry.role} evidence without a portable locator cannot be represented in the compatibility artifact.`,
        });
        continue;
      }
      const digest = evidence.digest?.value ?? edge.proof.inputDigest?.value;
      const body = {
        locator,
        ...presentation,
        packageProofState: edge.proof.state ?? 'unknown',
        canonicalProvenance,
        role: entry.role,
        group: entry.group,
        sourceKind: evidence.sourceKind ?? null,
        evidenceId: evidence.id ?? null,
        digest: digest ?? '',
        pointer: evidence.pointer ?? null,
        line: evidence.line ?? null,
        column: evidence.column ?? null,
        validUntil: canonical?.validUntil ?? null,
        renewal: canonical?.renewal ?? null,
      };
      // A proof's identity names its source claim. Digest, policy evaluation,
      // freshness, and evaluatedAt belong to the mutable proof record, not the
      // identity; otherwise one file edit becomes an unrelated remove/add pair
      // and relation deltas become noisy across generations.
      const identityKey = hashCanonicalJson({
        edgeId: edge.id,
        locator,
        role: entry.role,
        group: entry.group,
        sourceKind: evidence.sourceKind ?? null,
        evidenceId: evidence.id ?? null,
        pointer: evidence.pointer ?? null,
        line: evidence.line ?? null,
        column: evidence.column ?? null,
        producer: evidence.producer ?? null,
      });
      const key = identityKey;
      let id = proofIdsByKey.get(key);
      if (!id) {
        id = `proof:package:${key}`;
        proofIdsByKey.set(key, id);
        proofOrdinals.set(id, proofs.length);
        proofs.push({
          id,
          provider: 'workspai.graph.package',
          artifact: locator,
          observedAt: request.generatedAt,
          ...presentation,
          ...(digest ? { contentHash: digest } : {}),
          ...(evidence.pointer !== undefined ? { pointer: evidence.pointer } : {}),
          ...(evidence.line !== undefined ? { line: evidence.line } : {}),
          ...(evidence.column !== undefined ? { column: evidence.column } : {}),
          detail: JSON.stringify({ ...body, evidence: normalizeEvidence(evidence) }),
        });
      }
      ids.add(id);
    }
    return [...ids];
  };

  for (const node of request.package.graph.nodes) {
    const rendered = request.package.identityRenderings?.[node.id] ?? node.id;
    const portable = parseRenderedPackageIdentity(rendered);
    const scriptAt = portable?.namespace === 'npm-script' ? portable.locator.indexOf(':') : -1;
    const script = scriptAt >= 0 ? portable?.locator.slice(scriptAt + 1) : undefined;
    const stage = script ? NPM_LIFECYCLE_STAGE.get(script) : undefined;
    let kind = stage ? ('lifecycle-stage' as const) : workspaceEntityKind(node.kind);
    if (!kind) {
      omittedOntology = true;
      diagnostics.push({
        code: 'GRAPH_COMPAT_UNMAPPED_KIND',
        severity: 'info',
        message: `Package entity kind ${node.kind} is omitted from workspace-knowledge-graph.v1.`,
      });
      continue;
    }
    const projected = projectPackageIdentity(rendered, node.kind, request.projectId);
    if (projected.status !== 'comparable') {
      omittedOntology = true;
      diagnostics.push({
        code: 'GRAPH_COMPAT_UNSAFE_IDENTITY',
        severity: 'warning',
        message: `Package entity ${node.kind} was omitted because its identity is not portable.`,
      });
      continue;
    }
    if (projected.kind) kind = workspaceEntityKind(projected.kind) ?? kind;
    const externalDependency = kind === 'package' && portable?.locator.startsWith('dependency:');
    if (externalDependency) kind = 'module';
    const entityId = node.id;
    const language = kind === 'language' ? projected.identity.split(':').at(-1) : undefined;
    const label =
      stage && script
        ? script
        : kind === 'project'
          ? request.projectId
          : projected.identity.replace(/^(?:package:npm:|module:|file:|document:)/u, '');
    entityIds.set(node.id, entities.length);
    entities.push({
      id: entityId,
      kind,
      label: language ? `language: ${language}` : label,
      projectId: request.projectId,
      identity: {
        key: projected.identity,
        scope: kind === 'workspace' ? 'workspace' : 'project',
        aliases: (node.aliases ?? []).map((alias) => alias.id),
        fingerprint: hashCanonicalJson({ id: node.id, kind, identity: projected.identity }),
      },
      attributes: {
        packageKind: node.kind,
        renderer: GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION,
        ...(language ? { language } : {}),
        ...(stage ? { stage, mechanism: 'npm-script' } : {}),
        ...(kind === 'module' ? { specifier: label } : {}),
        ...(externalDependency ? { external: true } : {}),
        ...(kind === 'package' ? { name: label } : {}),
        ...(kind === 'file' || kind === 'document' ? { artifact: label, path: label } : {}),
      },
      proofIds: [],
    });
  }

  const relations: WorkspaceKnowledgeRelation[] = [];
  const entitiesById = new Map(entities.map((entity) => [entity.id, entity]));
  withWorkspaceProofLinkSession(
    entities.length,
    (updates) => {
      if (!Array.isArray(updates)) throw new Error('GRAPH_COMPAT_PROOF_LINK_RESPONSE');
      for (const update of updates) {
        if (
          !Array.isArray(update) ||
          update.length !== 2 ||
          !Number.isSafeInteger(update[0]) ||
          !Array.isArray(update[1])
        )
          throw new Error('GRAPH_COMPAT_PROOF_LINK_RESPONSE');
        const entity = entities[update[0] as number];
        if (!entity) throw new Error('GRAPH_COMPAT_PROOF_LINK_ENTITY');
        for (const position of update[1]) {
          if (!Number.isSafeInteger(position) || position < 0 || !proofs[position])
            throw new Error('GRAPH_COMPAT_PROOF_LINK_ORDINAL');
          entity.proofIds.push(proofs[position].id);
        }
      }
    },
    (appendProofLinks) => {
      for (const edge of request.package.graph.edges) {
        const target = entitiesById.get(edge.to);
        const kind =
          edge.relation === 'declares' && target?.attributes.mechanism === 'npm-script'
            ? 'contains'
            : workspaceRelationKind(edge.relation);
        if (!kind) {
          omittedOntology = true;
          diagnostics.push({
            code: 'GRAPH_COMPAT_UNMAPPED_RELATION',
            severity: 'info',
            message: `Package relation ${edge.relation} is omitted from workspace-knowledge-graph.v1.`,
          });
          continue;
        }
        const fromPosition = entityIds.get(edge.from);
        const toPosition = entityIds.get(edge.to);
        if (fromPosition === undefined || toPosition === undefined) {
          omittedOntology = true;
          diagnostics.push({
            code: 'GRAPH_COMPAT_RELATION_ENDPOINT_OMITTED',
            severity: 'info',
            message: `Package relation ${edge.relation} was omitted because an endpoint is not in the v1 projection.`,
          });
          continue;
        }
        const from = entities[fromPosition].id;
        const to = entities[toPosition].id;
        const presentation = proofPresentation({
          state: edge.proof.state,
          authorities: edge.proof.authorities,
        });
        const edgeProofIds = rememberProofs(edge);
        if (edgeProofIds.length === 0) {
          omittedOntology = true;
          diagnostics.push({
            code: 'GRAPH_COMPAT_RELATION_WITHOUT_PROOF',
            severity: 'warning',
            message: `Package relation ${edge.relation} has no portable proof locator and cannot enter the workspace artifact.`,
          });
          continue;
        }
        appendProofLinks(
          fromPosition,
          toPosition,
          edgeProofIds.map((id) => {
            const position = proofOrdinals.get(id);
            if (position === undefined) throw new Error('GRAPH_COMPAT_PROOF_LINK_ORDINAL');
            return position;
          })
        );
        relations.push({
          id: edge.id,
          from,
          to,
          kind,
          derivation: presentation.derivation,
          trust: presentation.trust,
          confidence: presentation.confidence,
          proofIds: edgeProofIds,
        });
      }
    }
  );

  const packageInputsDigest = request.package.graph.generation.inputsDigest.value;
  for (const relation of relations) {
    if (relation.kind === 'defines') {
      const artifact = entitiesById.get(relation.from)?.attributes.artifact;
      const symbol = entitiesById.get(relation.to);
      if (
        symbol?.kind === 'symbol' &&
        typeof artifact === 'string' &&
        relation.proofIds.some((id) => {
          const ordinal = proofOrdinals.get(id);
          return ordinal !== undefined && proofs[ordinal].artifact === artifact;
        })
      ) {
        symbol.attributes.artifact = artifact;
      }
    }
    if (relation.kind !== 'uses-language') continue;
    const language = entitiesById.get(relation.to)?.attributes.language;
    const subject = entitiesById.get(relation.from);
    if (typeof language === 'string' && subject) subject.attributes.language = language;
  }
  const bound = sourceBindingIsProven(request.sourceBinding, packageInputsDigest);
  if (!bound) {
    diagnostics.push({
      code: 'GRAPH_COMPAT_SOURCE_UNBOUND_TO_MODEL',
      severity: 'warning',
      message:
        'workspace-model source.hash is not proven bound to this package Graph generation; the schema field does not authorize the graph.',
    });
  }
  diagnostics.push({
    code: 'GRAPH_COMPAT_SOURCE_KIND_SCHEMA_CONSTRAINT',
    severity: 'info',
    message:
      'workspace-knowledge-graph.v1 requires source.kind workspace-model even when the Graph was composed from repository facts.',
  });

  const unknownFreshnessCount = request.package.graph.edges.filter(
    (edge) => edge.freshness === undefined || edge.freshness.status === 'unknown'
  ).length;
  const staleFreshnessCount = request.package.graph.edges.filter(
    (edge) =>
      edge.freshness?.status === 'stale' ||
      (edge.freshness?.validUntil !== undefined &&
        (!Number.isFinite(Date.parse(edge.freshness.validUntil)) ||
          Date.parse(edge.freshness.validUntil) <= Date.parse(request.generatedAt)))
  ).length;
  const coverageIssueCount = request.package.quality.coverage.filter(
    (item) => item.status !== 'pass'
  ).length;
  const qualityBounded =
    request.package.quality.coverage.some((item) => item.status !== 'pass') ||
    request.package.quality.unknownZones.length > 0 ||
    request.package.quality.unsupportedZones.length > 0 ||
    request.package.graph.unresolved.length > 0 ||
    (request.package.quality.omittedSubtrees?.length ?? 0) > 0 ||
    request.package.graph.edges.some(
      (edge) => edge.state === 'disputed' || edge.proof.state === 'disputed'
    ) ||
    (request.package.quality.staleZones?.length ?? 0) > 0 ||
    conflictsById.size > 0 ||
    unknownFreshnessCount > 0 ||
    staleFreshnessCount > 0 ||
    (request.package.quality.providerFailures?.length ?? 0) > 0;
  if (request.package.graph.unresolved.length > 0)
    diagnostics.push({
      code: 'GRAPH_COMPAT_UNRESOLVED',
      severity: 'warning',
      message: `${request.package.graph.unresolved.length} unresolved canonical records remain.`,
    });
  for (const omission of request.package.quality.omittedSubtrees ?? [])
    diagnostics.push({
      code: 'GRAPH_COMPAT_OMITTED_SUBTREE',
      severity: 'warning',
      message: `Omitted ${omission.locator} (${omission.class}; count=${omission.count}; bytes=${omission.bytes}).`,
    });
  for (const stale of request.package.quality.staleZones ?? [])
    diagnostics.push({
      code: 'GRAPH_COMPAT_STALE_ZONE',
      severity: 'warning',
      message: `Stale canonical evidence in ${stale.scope}: ${stale.reason}.`,
    });
  for (const failure of request.package.quality.providerFailures ?? [])
    diagnostics.push({
      code: 'GRAPH_COMPAT_PROVIDER_FAILURE',
      severity: 'warning',
      message: `Canonical provider ${failure.providerId} reported ${failure.code}.`,
    });
  if (conflictsById.size > 0)
    diagnostics.push({
      code: 'GRAPH_COMPAT_CONFLICTS',
      severity: 'warning',
      message: `${conflictsById.size} canonical conflict record(s) were retained in diagnostics and the graph quality count.`,
    });
  const completeness = omittedOntology || qualityBounded || !bound ? 'bounded' : 'complete';
  const compatibilityOmissionCount = diagnostics.filter((diagnostic) =>
    [
      'GRAPH_COMPAT_UNMAPPED_KIND',
      'GRAPH_COMPAT_UNMAPPED_RELATION',
      'GRAPH_COMPAT_UNSAFE_IDENTITY',
      'GRAPH_COMPAT_PROOF_WITHOUT_LOCATOR',
      'GRAPH_COMPAT_RELATION_ENDPOINT_OMITTED',
      'GRAPH_COMPAT_RELATION_WITHOUT_PROOF',
    ].includes(diagnostic.code)
  ).length;
  const conflictedFactIds = new Set(
    [...conflictsById.values()].flatMap((conflict) => conflict.factIds)
  );

  diagnostics.push({
    code: 'GRAPH_COMPAT_PACKAGE_GENERATION_BOUND',
    severity: 'info',
    message: `Rendered from package Graph generation ${packageInputsDigest}.`,
  });

  return {
    schemaVersion: WORKSPACE_KNOWLEDGE_GRAPH_SCHEMA_VERSION,
    generatedAt: request.generatedAt,
    generation: createWorkspaceKnowledgeGraphGeneration([
      {
        scopeId: request.projectId,
        graphContractId: request.package.graph.contract.id,
        graphContractVersion: request.package.graph.contract.version,
        inputsDigest: request.package.graph.generation.inputsDigest.value,
        providerSetDigest: request.package.graph.generation.providerSetDigest.value,
        compositionPolicyDigest: request.package.graph.generation.compositionPolicyDigest.value,
      },
    ]),
    source: {
      kind: 'workspace-model',
      artifact: WORKSPACE_INTELLIGENCE_ARTIFACTS.model,
      hashAlgorithm: 'sha256',
      hash: request.sourceBinding.modelHash,
    },
    workspace: { name: request.workspaceName },
    projectTopology: request.projectTopology,
    entities,
    relations,
    proofs,
    providers: [
      {
        id: 'workspai.graph.package',
        version: GRAPH_PACKAGE_COMPATIBILITY_RENDERER_VERSION,
        status: completeness === 'complete' ? 'passed' : 'partial',
        permission: 'filesystem-read',
        discoveredEntities: entities.length,
        discoveredRelations: relations.length,
        proofCount: proofs.length,
        diagnostics: diagnostics.map((item) => item.code),
      },
    ],
    quality: {
      entityCount: entities.length,
      relationCount: relations.length,
      proofCount: proofs.length,
      entityProofCoverageRatio: ratio(
        entities.filter((entity) => entity.proofIds.length > 0).length,
        entities.length
      ),
      relationProofCoverageRatio: ratio(
        relations.filter((relation) => relation.proofIds.length > 0).length,
        relations.length
      ),
      providerSuccessRatio: request.package.quality.providerFailures?.length ? 0 : 1,
      conflictCount: new Set([
        ...conflictsById.keys(),
        ...request.package.graph.edges
          .filter(
            (edge) =>
              (edge.state === 'disputed' || edge.proof.state === 'disputed') &&
              !(edge.facts ?? []).some((id) => conflictedFactIds.has(id))
          )
          .map((edge) => edge.id),
      ]).size,
      unknownCount:
        request.package.quality.unknownZones.length +
        request.package.quality.unsupportedZones.length +
        request.package.graph.unresolved.length +
        (request.package.quality.omittedSubtrees?.length ?? 0) +
        (request.package.quality.staleZones?.length ?? 0) +
        (request.package.quality.providerFailures?.length ?? 0) +
        unknownFreshnessCount +
        staleFreshnessCount +
        coverageIssueCount +
        compatibilityOmissionCount +
        (bound ? 0 : 1),
      completeness: {
        status: completeness,
        inventory: {
          scopeCount: 1,
          completeScopes: completeness === 'complete' ? 1 : 0,
          boundedScopes: completeness === 'complete' ? 0 : 1,
          eligibleFiles: request.package.evidenceLocators?.length ?? 0,
          indexedFiles: request.package.evidenceLocators?.length ?? 0,
          eligibleFileCountExact: true,
        },
        providers: {
          complete: completeness === 'complete' ? 1 : 0,
          bounded: completeness === 'complete' ? 0 : 1,
          notApplicable: 0,
          failed: 0,
        },
      },
      portable: true,
      secretValuesEmitted: false,
    },
    diagnostics,
  };
}
