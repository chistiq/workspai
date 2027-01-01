import type { WisDigestReference, WisScopeReference } from '@workspai/shared/contracts';

import {
  detachUint8Array,
  packCompactAdmitRequest,
  unpackCompactAdmitReceipt,
} from '../application/compact-admit-wire.js';
import { canonicalizeGraphValue } from './canonical-value.js';
import { isGraphFactAdmitted } from '../domain/admitted-graph-facts.js';
import type { GraphNativeCompactAdmitResult } from '../ports/index.js';

import {
  GRAPH_CLAIM_AUTHORITIES,
  GRAPH_CLAIM_DERIVATIONS,
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphEntityReference,
  type GraphFactBatch,
  type GraphProviderDetectionRequest,
  type GraphProviderDetectionResult,
  type GraphProviderManifest,
  type GraphValidationIssue,
  type GraphValidationResult,
  type GraphWorkspaceFact,
} from '../contracts/index.js';

export type GraphProviderAdmitOptions = Readonly<{
  /**
   * Required when the batch carries `nativeCompactBatch`. Runs Rust semantic
   * admission (CA1) and binds a receipt to detached bytes.
   */
  readonly admitCompactBatch?: (request: Uint8Array) => GraphNativeCompactAdmitResult;
  /** Exclusive compact-admission stages; semantic validation remains mandatory. */
  readonly noteCompactAdmitPhase?: (phase: 'pack' | 'execute' | 'decode' | 'detach') => void;
}>;

export type GraphProviderOutputAdmission =
  | {
      readonly accepted: true;
      readonly manifest: GraphProviderManifest;
      readonly batch: GraphFactBatch;
      readonly issues: readonly [];
    }
  | {
      readonly accepted: false;
      readonly issues: readonly GraphValidationIssue[];
    };

export interface GraphProviderAdmissionContext {
  readonly provider?: { readonly id: string; readonly version: string };
  readonly batchId?: string;
  readonly locator?: string;
  readonly partitionId?: string;
}

export class GraphProviderAdmissionError extends Error {
  readonly issues: readonly GraphValidationIssue[];
  readonly context: GraphProviderAdmissionContext;

  constructor(
    issues: readonly GraphValidationIssue[],
    context: GraphProviderAdmissionContext = {}
  ) {
    super(issues[0]?.code ?? 'GRAPH_FACT_BATCH_INVALID');
    this.name = 'GraphProviderAdmissionError';
    this.issues = issues;
    this.context = context;
  }
}

const IDENTIFIER = /^[a-z0-9][a-z0-9._:/#@+-]{0,511}$/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const DIGEST_VALUE = /^[a-f0-9]{32,256}$/u;
const MAX_VALIDATION_ISSUES = 100;
const MAX_BATCH_INPUTS = 1_000_000;
const MAX_PROVIDER_FACTS = 10_000_000;
const CLAIM_DERIVATIONS = new Set<string>(GRAPH_CLAIM_DERIVATIONS);
const CLAIM_AUTHORITIES = new Set<string>(GRAPH_CLAIM_AUTHORITIES);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function issue(issues: GraphValidationIssue[], code: string, path: string, message: string): void {
  if (issues.length < MAX_VALIDATION_ISSUES) issues.push({ code, path, message });
}

function scopesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!record(left) || !record(right) || left.kind !== right.kind) return false;
  if (left.kind === 'workspace') return left.workspaceId === right.workspaceId;
  if (left.kind === 'organization') return left.organizationId === right.organizationId;
  if (left.kind === 'project') {
    const leftIds = left.projectIds;
    const rightIds = right.projectIds;
    if (!Array.isArray(leftIds) || !Array.isArray(rightIds) || leftIds.length !== rightIds.length) {
      return false;
    }
    for (let index = 0; index < leftIds.length; index += 1) {
      if (leftIds[index] !== rightIds[index]) return false;
    }
    return true;
  }
  if (left.kind === 'selection') {
    return (
      JSON.stringify(left.projectIds ?? null) === JSON.stringify(right.projectIds ?? null) &&
      JSON.stringify(left.entityIds ?? null) === JSON.stringify(right.entityIds ?? null) &&
      left.selector === right.selector
    );
  }
  return false;
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

function nonEmptyUniqueStrings(value: unknown, maximum = 1_000): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= maximum &&
    value.every(validIdentifier) &&
    new Set(value).size === value.length
  );
}

function validDigest(value: unknown): value is WisDigestReference {
  return (
    record(value) &&
    validIdentifier(value.algorithm) &&
    typeof value.value === 'string' &&
    DIGEST_VALUE.test(value.value)
  );
}

function validScope(value: unknown): value is WisScopeReference {
  if (!record(value) || typeof value.kind !== 'string') return false;
  if (value.kind === 'workspace') return validIdentifier(value.workspaceId);
  if (value.kind === 'project') {
    return (
      Array.isArray(value.projectIds) &&
      value.projectIds.length > 0 &&
      value.projectIds.every(validIdentifier)
    );
  }
  if (value.kind === 'selection') {
    return (
      (Array.isArray(value.projectIds) && value.projectIds.length > 0) ||
      (Array.isArray(value.entityIds) && value.entityIds.length > 0) ||
      (typeof value.selector === 'string' && value.selector.length > 0)
    );
  }
  return value.kind === 'organization' && validIdentifier(value.organizationId);
}

function validPortableLocator(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !value.split('/').includes('..') &&
    !/^[A-Za-z]:/u.test(value)
  );
}

function validateEntity(
  value: unknown,
  path: string,
  issues: GraphValidationIssue[]
): value is GraphEntityReference {
  if (!record(value)) {
    issue(issues, 'GRAPH_ENTITY_INVALID', path, 'Entity reference must be an object.');
    return false;
  }
  let valid = true;
  if (!validIdentifier(value.id)) {
    issue(
      issues,
      'GRAPH_ENTITY_ID_INVALID',
      `${path}/id`,
      'Entity id must be a portable identifier.'
    );
    valid = false;
  }
  if (
    !record(value.identityScheme) ||
    value.identityScheme.id !== GRAPH_IDENTITY_SCHEME.id ||
    value.identityScheme.version !== GRAPH_IDENTITY_SCHEME.version
  ) {
    issue(
      issues,
      'GRAPH_IDENTITY_SCHEME_UNSUPPORTED',
      `${path}/identityScheme`,
      'Entity must use the current Graph identity scheme.'
    );
    valid = false;
  }
  if (!validIdentifier(value.kind)) {
    issue(issues, 'GRAPH_ENTITY_KIND_INVALID', `${path}/kind`, 'Entity kind must be explicit.');
    valid = false;
  }
  if (!validScope(value.scope)) {
    issue(issues, 'GRAPH_ENTITY_SCOPE_INVALID', `${path}/scope`, 'Entity scope is invalid.');
    valid = false;
  }
  if (Array.isArray(value.aliases)) {
    const aliasIds = new Set<string>();
    for (const [index, alias] of value.aliases.entries()) {
      if (!record(alias) || !validIdentifier(alias.id) || typeof alias.reason !== 'string') {
        issue(
          issues,
          'GRAPH_ENTITY_ALIAS_INVALID',
          `${path}/aliases/${index}`,
          'Alias must carry a portable id and reason.'
        );
        valid = false;
      } else if (aliasIds.has(alias.id) || alias.id === value.id) {
        issue(
          issues,
          'GRAPH_ENTITY_ALIAS_COLLISION',
          `${path}/aliases/${index}/id`,
          'Aliases must be unique and differ from the canonical id.'
        );
        valid = false;
      } else aliasIds.add(alias.id);
    }
  }
  return valid;
}

function validateFact(
  value: unknown,
  path: string,
  manifest: GraphProviderManifest,
  issues: GraphValidationIssue[],
  capabilitySets: {
    readonly factFamilies: ReadonlySet<string>;
    readonly relationKinds: ReadonlySet<string>;
    readonly entityKinds: ReadonlySet<string>;
  }
): value is GraphWorkspaceFact {
  if (record(value) && isGraphFactAdmitted(value)) {
    return true;
  }
  if (!record(value)) {
    issue(issues, 'GRAPH_FACT_INVALID', path, 'Fact must be an object.');
    return false;
  }
  let valid = validateEntity(value.subject, `${path}/subject`, issues);
  if (
    !validIdentifier(value.factId) ||
    !validIdentifier(value.factType) ||
    !validIdentifier(value.predicate)
  ) {
    issue(
      issues,
      'GRAPH_FACT_IDENTITY_INVALID',
      path,
      'Fact id, type and predicate must be portable identifiers.'
    );
    valid = false;
  }
  if (typeof value.factType === 'string' && !capabilitySets.factFamilies.has(value.factType)) {
    issue(
      issues,
      'GRAPH_FACT_FAMILY_NOT_DECLARED',
      `${path}/factType`,
      'Provider manifest does not authorize this fact family.'
    );
    valid = false;
  }
  if (typeof value.predicate === 'string' && !capabilitySets.relationKinds.has(value.predicate)) {
    issue(
      issues,
      'GRAPH_RELATION_NOT_DECLARED',
      `${path}/predicate`,
      'Provider manifest does not authorize this relation kind.'
    );
    valid = false;
  }
  if (
    record(value.subject) &&
    typeof value.subject.kind === 'string' &&
    !capabilitySets.entityKinds.has(value.subject.kind)
  ) {
    issue(
      issues,
      'GRAPH_ENTITY_KIND_NOT_DECLARED',
      `${path}/subject/kind`,
      'Provider manifest does not authorize this entity kind.'
    );
    valid = false;
  }
  if (
    !record(value.object) ||
    (!('identityScheme' in value.object) && !('value' in value.object))
  ) {
    issue(
      issues,
      'GRAPH_FACT_OBJECT_INVALID',
      `${path}/object`,
      'Fact object must be an entity or explicit literal.'
    );
    valid = false;
  } else if ('identityScheme' in value.object) {
    valid = validateEntity(value.object, `${path}/object`, issues) && valid;
    if (
      typeof value.object.kind === 'string' &&
      !capabilitySets.entityKinds.has(value.object.kind)
    ) {
      issue(
        issues,
        'GRAPH_ENTITY_KIND_NOT_DECLARED',
        `${path}/object/kind`,
        'Provider manifest does not authorize this entity kind.'
      );
      valid = false;
    }
  } else {
    const literalKind = value.object.kind;
    const literalValue = value.object.value;
    const literalValid =
      (literalKind === 'null' && literalValue === null) ||
      (literalKind === 'string' && typeof literalValue === 'string') ||
      (literalKind === 'boolean' && typeof literalValue === 'boolean') ||
      (literalKind === 'number' &&
        typeof literalValue === 'number' &&
        Number.isFinite(literalValue));
    if (!literalValid) {
      issue(
        issues,
        'GRAPH_FACT_LITERAL_INVALID',
        `${path}/object`,
        'Literal kind and finite JSON value must agree.'
      );
      valid = false;
    }
  }
  if (
    !validScope(value.scope) ||
    !scopesEqual(value.scope, (value.subject as Record<string, unknown> | undefined)?.scope)
  ) {
    issue(
      issues,
      'GRAPH_FACT_SCOPE_MISMATCH',
      `${path}/scope`,
      'Fact and subject scopes must be identical.'
    );
    valid = false;
  }
  if (!Array.isArray(value.evidence) || value.evidence.length === 0) {
    issue(
      issues,
      'GRAPH_FACT_EVIDENCE_REQUIRED',
      `${path}/evidence`,
      'A graph-affecting fact requires evidence.'
    );
    valid = false;
  } else {
    for (const [index, evidence] of value.evidence.entries()) {
      if (
        !record(evidence) ||
        !validIdentifier(evidence.id) ||
        !validIdentifier(evidence.sourceKind) ||
        !validDigest(evidence.digest)
      ) {
        issue(
          issues,
          'GRAPH_FACT_EVIDENCE_INVALID',
          `${path}/evidence/${index}`,
          'Evidence identity, source kind and content digest are required.'
        );
        valid = false;
      }
      if (
        record(evidence) &&
        evidence.relativeLocator !== undefined &&
        !validPortableLocator(evidence.relativeLocator)
      ) {
        issue(
          issues,
          'GRAPH_EVIDENCE_LOCATOR_NON_PORTABLE',
          `${path}/evidence/${index}/relativeLocator`,
          'Evidence locators must be portable relative paths.'
        );
        valid = false;
      }
    }
  }
  if (
    !record(value.provenance) ||
    value.provenance.id !== manifest.id ||
    value.provenance.version !== manifest.version
  ) {
    issue(
      issues,
      'GRAPH_FACT_PROVENANCE_MISMATCH',
      `${path}/provenance`,
      'Fact provenance must match its admitted batch provider.'
    );
    valid = false;
  }
  if (
    !CLAIM_DERIVATIONS.has(String(value.derivation)) ||
    !CLAIM_AUTHORITIES.has(String(value.authority))
  ) {
    issue(
      issues,
      'GRAPH_FACT_CLAIM_SEMANTICS_INVALID',
      path,
      'Derivation and authority must be independently declared.'
    );
    valid = false;
  }
  if (value.derivation === 'inferred' && value.authority === 'verified') {
    issue(
      issues,
      'GRAPH_INFERRED_FACT_CANNOT_BE_VERIFIED',
      `${path}/authority`,
      'Inferred facts cannot claim verified authority.'
    );
    valid = false;
  }
  if (
    typeof value.confidence !== 'number' ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1
  ) {
    issue(
      issues,
      'GRAPH_FACT_CONFIDENCE_INVALID',
      `${path}/confidence`,
      'Confidence must be a finite number between zero and one.'
    );
    valid = false;
  }
  if (typeof value.observedAt !== 'string' || !ISO_TIMESTAMP.test(value.observedAt)) {
    issue(
      issues,
      'GRAPH_FACT_TIMESTAMP_INVALID',
      `${path}/observedAt`,
      'observedAt must be a UTC RFC3339 timestamp.'
    );
    valid = false;
  }
  if (value.partitionOwner !== undefined) {
    const owner = value.partitionOwner;
    if (
      !record(owner) ||
      typeof owner.locator !== 'string' ||
      owner.locator.length === 0 ||
      owner.locator.includes('\0') ||
      !['source', 'provider', 'build-clock'].includes(String(owner.observationOrigin))
    ) {
      issue(
        issues,
        'GRAPH_FACT_PARTITION_OWNER_INVALID',
        `${path}/partitionOwner`,
        'Partition ownership requires an explicit locator and observation origin.'
      );
      valid = false;
    }
  }
  if (!validDigest(value.inputDigest)) {
    issue(
      issues,
      'GRAPH_FACT_INPUT_DIGEST_INVALID',
      `${path}/inputDigest`,
      'Fact input digest is required.'
    );
    valid = false;
  }
  if (
    !record(value.freshness) ||
    !['current', 'stale', 'unknown'].includes(String(value.freshness.status)) ||
    (value.freshness.validUntil !== undefined &&
      (typeof value.freshness.validUntil !== 'string' ||
        !ISO_TIMESTAMP.test(value.freshness.validUntil))) ||
    (value.freshness.renewal !== undefined &&
      (typeof value.freshness.renewal !== 'string' || value.freshness.renewal.length === 0))
  ) {
    issue(
      issues,
      'GRAPH_FACT_FRESHNESS_INVALID',
      `${path}/freshness`,
      'Fact freshness state is required.'
    );
    valid = false;
  }
  if (!Array.isArray(value.unknownZones)) {
    issue(
      issues,
      'GRAPH_FACT_UNKNOWNS_INVALID',
      `${path}/unknownZones`,
      'Unknown zones must be explicit, including an empty array.'
    );
    valid = false;
  }
  if (
    !record(value.truthLifecycle) ||
    !Array.isArray(value.truthLifecycle.invalidatedBy) ||
    value.truthLifecycle.invalidatedBy.length === 0 ||
    value.truthLifecycle.invalidatedBy.some(
      (entry) => !['input-change', 'deletion', 'expiry', 'provider-change'].includes(String(entry))
    ) ||
    new Set(value.truthLifecycle.invalidatedBy).size !== value.truthLifecycle.invalidatedBy.length
  ) {
    issue(
      issues,
      'GRAPH_FACT_LIFECYCLE_REQUIRED',
      `${path}/truthLifecycle`,
      'Fact invalidation lifecycle is required.'
    );
    valid = false;
  }
  return valid;
}

export function validateGraphProviderManifest(
  input: unknown
): GraphValidationResult<GraphProviderManifest> {
  const issues: GraphValidationIssue[] = [];
  if (!record(input))
    issue(issues, 'GRAPH_PROVIDER_MANIFEST_INVALID', '', 'Provider manifest must be an object.');
  else {
    if (
      !record(input.contract) ||
      input.contract.id !== GRAPH_PROVIDER_MANIFEST_CONTRACT.id ||
      input.contract.version !== GRAPH_PROVIDER_MANIFEST_CONTRACT.version
    )
      issue(
        issues,
        'GRAPH_PROVIDER_CONTRACT_UNSUPPORTED',
        '/contract',
        'Provider manifest contract is unsupported.'
      );
    if (!validIdentifier(input.id) || !validIdentifier(input.version))
      issue(issues, 'GRAPH_PROVIDER_IDENTITY_INVALID', '', 'Provider id and version are required.');
    if (
      typeof input.displayName !== 'string' ||
      input.displayName.length === 0 ||
      input.displayName.length > 200
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DISPLAY_NAME_INVALID',
        '/displayName',
        'Provider display name must be bounded and non-empty.'
      );
    if (!['deterministic', 'seeded', 'nondeterministic'].includes(String(input.determinism)))
      issue(
        issues,
        'GRAPH_PROVIDER_DETERMINISM_INVALID',
        '/determinism',
        'Provider determinism mode must be explicit.'
      );
    if (
      !record(input.capabilities) ||
      !nonEmptyUniqueStrings(input.capabilities.entityKinds) ||
      !nonEmptyUniqueStrings(input.capabilities.relationKinds) ||
      !Array.isArray(input.capabilities.relationSemantics) ||
      input.capabilities.relationSemantics.length === 0 ||
      input.capabilities.relationSemantics.some(
        (entry) => !['structural', 'behavioral', 'declarative', 'derived'].includes(String(entry))
      ) ||
      new Set(input.capabilities.relationSemantics).size !==
        input.capabilities.relationSemantics.length ||
      !nonEmptyUniqueStrings(input.capabilities.factFamilies) ||
      !nonEmptyUniqueStrings(input.capabilities.allowedClaims)
    )
      issue(
        issues,
        'GRAPH_PROVIDER_CAPABILITY_INVALID',
        '/capabilities',
        'Provider must declare at least one fact family.'
      );
    if (
      !record(input.permissions) ||
      !['none', 'read'].includes(String(input.permissions.filesystem)) ||
      !['deny', 'allow'].includes(String(input.permissions.network)) ||
      !['deny', 'allow'].includes(String(input.permissions.process)) ||
      input.permissions.credentials !== 'deny'
    )
      issue(
        issues,
        'GRAPH_PROVIDER_CREDENTIAL_POLICY_INVALID',
        '/permissions/credentials',
        'Foundation providers may not request credentials.'
      );
    if (
      !record(input.limits) ||
      typeof input.limits.maxFacts !== 'number' ||
      !Number.isInteger(input.limits.maxFacts) ||
      input.limits.maxFacts <= 0 ||
      input.limits.maxFacts > MAX_PROVIDER_FACTS ||
      typeof input.limits.maxDurationMs !== 'number' ||
      !Number.isInteger(input.limits.maxDurationMs) ||
      input.limits.maxDurationMs <= 0 ||
      input.limits.maxDurationMs > 3_600_000 ||
      (input.limits.maxInputBytes !== undefined &&
        (!Number.isInteger(input.limits.maxInputBytes) || Number(input.limits.maxInputBytes) <= 0))
    )
      issue(
        issues,
        'GRAPH_PROVIDER_LIMITS_INVALID',
        '/limits',
        'Finite positive provider limits are mandatory.'
      );
    if (
      !nonEmptyUniqueStrings(input.contractVersions) ||
      !nonEmptyUniqueStrings(input.supportedInputs)
    )
      issue(
        issues,
        'GRAPH_PROVIDER_PROTOCOLS_INVALID',
        '',
        'Contract versions and supported inputs must be bounded unique identifiers.'
      );
    if (!['none', 'input', 'native'].includes(String(input.incremental)))
      issue(
        issues,
        'GRAPH_PROVIDER_INCREMENTAL_INVALID',
        '/incremental',
        'Provider incremental capability is invalid.'
      );
    if (
      !Array.isArray(input.identitySchemes) ||
      !input.identitySchemes.some(
        (candidate) =>
          record(candidate) &&
          candidate.id === GRAPH_IDENTITY_SCHEME.id &&
          candidate.version === GRAPH_IDENTITY_SCHEME.version
      )
    )
      issue(
        issues,
        'GRAPH_PROVIDER_IDENTITY_SCHEME_UNSUPPORTED',
        '/identitySchemes',
        'Provider must declare the current canonical identity scheme.'
      );
  }
  return issues.length === 0 && record(input)
    ? {
        accepted: true,
        // Owned shallow freeze — do not freeze the caller object identity.
        value: Object.freeze({
          ...(input as unknown as GraphProviderManifest),
        }),
        issues: [],
      }
    : { accepted: false, issues };
}

export function validateGraphProviderDetectionRequest(
  input: unknown
): GraphValidationResult<GraphProviderDetectionRequest> {
  const issues: GraphValidationIssue[] = [];
  if (!record(input))
    issue(issues, 'GRAPH_PROVIDER_DETECTION_REQUEST_INVALID', '', 'Request must be an object.');
  else {
    if (
      !Array.isArray(input.availableInputs) ||
      input.availableInputs.length > 100_000 ||
      input.availableInputs.some(
        (entry) => typeof entry !== 'string' || entry.length === 0 || entry.length > 4096
      ) ||
      new Set(input.availableInputs).size !== input.availableInputs.length
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_INPUTS_INVALID',
        '/availableInputs',
        'Available inputs must be a bounded unique list.'
      );
    if (!['project', 'workspace'].includes(String(input.scopeKind)))
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_SCOPE_INVALID',
        '/scopeKind',
        'Detection scope must be project or workspace.'
      );
    if (typeof input.networkAllowed !== 'boolean')
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_NETWORK_POLICY_INVALID',
        '/networkAllowed',
        'Detection must receive an explicit network policy.'
      );
  }
  return issues.length === 0
    ? { accepted: true, value: Object.freeze(input as GraphProviderDetectionRequest), issues: [] }
    : { accepted: false, issues };
}

export function validateGraphProviderDetectionResult(
  input: unknown,
  manifest: GraphProviderManifest
): GraphValidationResult<GraphProviderDetectionResult> {
  const issues: GraphValidationIssue[] = [];
  if (!record(input))
    issue(issues, 'GRAPH_PROVIDER_DETECTION_INVALID', '', 'Detection result must be an object.');
  else {
    if (
      !record(input.contract) ||
      input.contract.id !== GRAPH_PROVIDER_DETECTION_CONTRACT.id ||
      input.contract.version !== GRAPH_PROVIDER_DETECTION_CONTRACT.version
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_CONTRACT_UNSUPPORTED',
        '/contract',
        'Provider detection contract is unsupported.'
      );
    if (
      !record(input.provider) ||
      input.provider.id !== manifest.id ||
      input.provider.version !== manifest.version
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_PROVIDER_MISMATCH',
        '/provider',
        'Detection provider must match the admitted manifest.'
      );
    const matched = Array.isArray(input.matchedInputs) ? input.matchedInputs : [];
    const missing = Array.isArray(input.missingPermissions) ? input.missingPermissions : [];
    const diagnostics = Array.isArray(input.diagnostics) ? input.diagnostics : [];
    if (
      matched.some(
        (entry) => typeof entry !== 'string' || !manifest.supportedInputs.includes(entry)
      ) ||
      new Set(matched).size !== matched.length
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_MATCH_INVALID',
        '/matchedInputs',
        'Matched inputs must be a unique subset of the provider capability envelope.'
      );
    if (
      missing.some(
        (entry) =>
          typeof entry !== 'string' ||
          !['filesystem', 'network', 'process', 'credentials'].includes(entry)
      ) ||
      new Set(missing).size !== missing.length
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_PERMISSION_INVALID',
        '/missingPermissions',
        'Missing permissions must be explicit and unique.'
      );
    if (
      diagnostics.some(
        (entry) =>
          !record(entry) || !validIdentifier(entry.code) || typeof entry.message !== 'string'
      )
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_DIAGNOSTIC_INVALID',
        '/diagnostics',
        'Detection diagnostics require stable codes and messages.'
      );
    if (
      !['applicable', 'not-applicable', 'blocked', 'unknown'].includes(String(input.status)) ||
      (input.status === 'applicable' && (matched.length === 0 || missing.length > 0)) ||
      (input.status === 'not-applicable' && matched.length > 0) ||
      (input.status === 'blocked' && missing.length === 0) ||
      (input.status === 'unknown' && diagnostics.length === 0)
    )
      issue(
        issues,
        'GRAPH_PROVIDER_DETECTION_STATUS_INCONSISTENT',
        '/status',
        'Detection status must agree with matched inputs, missing permissions and diagnostics.'
      );
  }
  return issues.length === 0
    ? { accepted: true, value: Object.freeze(input as GraphProviderDetectionResult), issues: [] }
    : { accepted: false, issues };
}

const COMPACT_FACT_MAGIC0 = 0x57; // W
const COMPACT_FACT_MAGIC1 = 0x47; // G
const COMPACT_FACT_MAGIC2 = 0x46; // F
const COMPACT_FACT_MAGIC3 = 0x31; // 1
const COMPACT_FACT_BATCH_LIMIT = 8_192;
const COMPACT_FACT_MAX_INPUT_BYTES = 24 * 1024 * 1024;

/** Header-only WGF1/WGF2 fact count (no full decode). */
function readCompactFactBatchCount(bytes: Uint8Array): number | undefined {
  if (bytes.byteLength < 12 || bytes.byteLength > COMPACT_FACT_MAX_INPUT_BYTES) return undefined;
  if (
    bytes[0] !== COMPACT_FACT_MAGIC0 ||
    bytes[1] !== COMPACT_FACT_MAGIC1 ||
    bytes[2] !== COMPACT_FACT_MAGIC2 ||
    bytes[3] !== COMPACT_FACT_MAGIC3
  ) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  let offset = 8;
  let count: number | undefined;
  if (version === 1) {
    if (offset + 4 > bytes.byteLength) return undefined;
    count = view.getUint32(offset, true);
  } else if (version === 2) {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      if (offset >= bytes.byteLength) return undefined;
      const byte = bytes[offset++]!;
      if (shift === 28 && (byte & 0xf0) !== 0) return undefined;
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        count = value >>> 0;
        break;
      }
    }
  }
  if (count === undefined || count === 0 || count > COMPACT_FACT_BATCH_LIMIT) return undefined;
  return count;
}

function compactAdmitIssueCode(rejectionCode: string | undefined): string {
  switch (rejectionCode) {
    case 'GRAPH_NATIVE_COMPACT_ADMIT_FAMILY':
      return 'GRAPH_FACT_FAMILY_NOT_DECLARED';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_RELATION':
      return 'GRAPH_RELATION_NOT_DECLARED';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_ENTITY':
      return 'GRAPH_ENTITY_KIND_NOT_DECLARED';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_FACT_ID':
      return 'GRAPH_FACT_BATCH_NATIVE_COMPACT_ID_MISMATCH';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_PROVIDER':
      return 'GRAPH_FACT_PROVENANCE_MISMATCH';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_CLAIM':
      return 'GRAPH_FACT_CLAIM_SEMANTICS_INVALID';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_OWNERSHIP':
      return 'GRAPH_FACT_BATCH_NATIVE_COMPACT_OWNERSHIP';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_SCOPE':
      return 'GRAPH_FACT_SCOPE_MISMATCH';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_DUPLICATE':
      return 'GRAPH_FACT_ID_DUPLICATE';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_COUNT':
      return 'GRAPH_FACT_BATCH_LIMIT_EXCEEDED';
    case 'GRAPH_NATIVE_COMPACT_ADMIT_SEMANTIC':
      return 'GRAPH_FACT_BATCH_NATIVE_COMPACT_SEMANTIC';
    default:
      return 'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID';
  }
}

type OwnedNativeCompactBatch = NonNullable<GraphFactBatch['nativeCompactBatch']>;

/**
 * Validate + semantically admit compact bytes. Returns an owned frozen compact
 * envelope; never assigns onto the caller batch (frozen re-admission safe).
 */
function admitOwnedNativeCompactBatch(
  compact: unknown,
  batch: Record<string, unknown>,
  manifest: GraphProviderManifest,
  issues: GraphValidationIssue[],
  options: GraphProviderAdmitOptions | undefined
): OwnedNativeCompactBatch | undefined {
  if (!record(compact)) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
      '/nativeCompactBatch',
      'nativeCompactBatch must be an object.'
    );
    return undefined;
  }
  const factCount = compact.factCount;
  const factIds = compact.factIds;
  const bytes = compact.bytes;
  if (!Number.isSafeInteger(factCount) || (factCount as number) <= 0) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
      '/nativeCompactBatch/factCount',
      'nativeCompactBatch.factCount must be a positive safe integer.'
    );
    return undefined;
  }
  if ((factCount as number) > manifest.limits.maxFacts) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_LIMIT_EXCEEDED',
      '/nativeCompactBatch/factCount',
      'nativeCompactBatch fact count exceeds provider limits.'
    );
    return undefined;
  }
  if (!Array.isArray(factIds) || factIds.length !== factCount) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
      '/nativeCompactBatch/factIds',
      'nativeCompactBatch.factIds must match factCount.'
    );
    return undefined;
  }
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > COMPACT_FACT_MAX_INPUT_BYTES
  ) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
      '/nativeCompactBatch/bytes',
      'nativeCompactBatch.bytes must be a bounded WGF1 payload.'
    );
    return undefined;
  }
  const wireCount = readCompactFactBatchCount(bytes);
  if (wireCount === undefined) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
      '/nativeCompactBatch/bytes',
      'nativeCompactBatch.bytes is not a valid compact-fact header.'
    );
    return undefined;
  }
  if (wireCount !== factCount) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_COUNT_MISMATCH',
      '/nativeCompactBatch/factCount',
      'Declared nativeCompactBatch.factCount does not match the WGF header count.'
    );
    return undefined;
  }
  const ids = new Set<string>();
  const declaredFactIds: string[] = [];
  for (let index = 0; index < factIds.length; index += 1) {
    if (issues.length >= MAX_VALIDATION_ISSUES) break;
    const factId = factIds[index];
    if (typeof factId !== 'string' || !validIdentifier(factId)) {
      issue(
        issues,
        'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
        `/nativeCompactBatch/factIds/${index}`,
        'nativeCompactBatch fact ids must be valid identifiers.'
      );
      continue;
    }
    if (ids.has(factId)) {
      issue(
        issues,
        'GRAPH_FACT_ID_DUPLICATE',
        `/nativeCompactBatch/factIds/${index}`,
        'nativeCompactBatch fact ids must be unique within a batch.'
      );
    }
    ids.add(factId);
    declaredFactIds.push(factId);
  }
  if (Array.isArray(batch.facts) && batch.facts.length > 0) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_MIXED',
      '/nativeCompactBatch',
      'A batch cannot carry both JS facts and nativeCompactBatch.'
    );
    return undefined;
  }
  // Compact admission is family-agnostic: each encoded fact.factType must be in
  // the manifest capabilities (enforced by Rust CA1). Host only requires that
  // the provider declares at least one fact family.
  if (manifest.capabilities.factFamilies.length === 0) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_FAMILY',
      '/nativeCompactBatch',
      'nativeCompactBatch requires at least one declared fact family.'
    );
    return undefined;
  }
  if (issues.length > 0) return undefined;

  // Never trust caller-supplied admissionReceipt metadata. SHA-256 of bytes alone
  // is not proof of admission under the current manifest/scope/ownership context.
  // Snapshotted sources skip via WeakSet; all other compact batches re-admit in Rust.

  const admit = options?.admitCompactBatch;
  if (!admit) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_ADMIT_UNAVAILABLE',
      '/nativeCompactBatch',
      'nativeCompactBatch requires Rust semantic admission.'
    );
    return undefined;
  }
  options?.noteCompactAdmitPhase?.('pack');
  const scopeCanonical = canonicalizeGraphValue(batch.scope);
  const batchScopeJson = scopeCanonical.accepted ? scopeCanonical.value : '';
  const inputLocators = Array.isArray(batch.inputs)
    ? batch.inputs
        .filter(record)
        .map((entry) => entry.locator)
        .filter((locator): locator is string => typeof locator === 'string')
    : [];
  let packed: Uint8Array;
  try {
    packed = packCompactAdmitRequest({
      providerId: manifest.id,
      providerVersion: manifest.version,
      maxFacts: manifest.limits.maxFacts,
      batchScopeJson,
      declaredFactIds,
      factFamilies: manifest.capabilities.factFamilies,
      relationKinds: manifest.capabilities.relationKinds,
      entityKinds: manifest.capabilities.entityKinds,
      allowedClaims: manifest.capabilities.allowedClaims,
      inputLocators,
      bytes,
    });
  } catch (error) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
      '/nativeCompactBatch',
      error instanceof Error ? error.message : 'compact admit request pack failed'
    );
    return undefined;
  }
  options?.noteCompactAdmitPhase?.('execute');
  const admitted = admit(packed);
  if (admitted.status !== 'complete' || !admitted.receiptBytes) {
    issue(
      issues,
      compactAdmitIssueCode(admitted.rejectionCode),
      '/nativeCompactBatch',
      admitted.diagnostics?.[0]?.message ?? 'Rust semantic admission rejected the compact batch.'
    );
    return undefined;
  }
  options?.noteCompactAdmitPhase?.('decode');
  let receipt;
  try {
    receipt = unpackCompactAdmitReceipt(admitted.receiptBytes);
  } catch (error) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_INVALID',
      '/nativeCompactBatch',
      error instanceof Error ? error.message : 'compact admit receipt invalid'
    );
    return undefined;
  }
  if (receipt.factCount !== factCount) {
    issue(
      issues,
      'GRAPH_FACT_BATCH_NATIVE_COMPACT_COUNT_MISMATCH',
      '/nativeCompactBatch/factCount',
      'Admission receipt fact count does not match the declared count.'
    );
    return undefined;
  }
  options?.noteCompactAdmitPhase?.('detach');
  return Object.freeze({
    bytes: detachUint8Array(bytes),
    factCount,
    factIds: Object.freeze([...declaredFactIds]),
    admissionReceipt: Object.freeze({
      contentDigestHex: receipt.contentDigestHex,
      factCount: receipt.factCount,
      factIds: receipt.factIds,
    }),
  });
}

function ownAdmittedFactBatch(
  input: Record<string, unknown>,
  ownedNativeCompact: OwnedNativeCompactBatch | undefined
): GraphFactBatch {
  // Shallow-owned envelope: freeze the returned object only. Caller input stays
  // mutable/unfrozen; compact bytes are detached into the owned payload.
  return Object.freeze({
    ...input,
    ...(ownedNativeCompact !== undefined ? { nativeCompactBatch: ownedNativeCompact } : {}),
  }) as GraphFactBatch;
}

export function validateGraphFactBatch(
  input: unknown,
  manifest: GraphProviderManifest,
  options?: GraphProviderAdmitOptions
): GraphValidationResult<GraphFactBatch> {
  const issues: GraphValidationIssue[] = [];
  let ownedNativeCompact: OwnedNativeCompactBatch | undefined;
  if (!record(input))
    issue(issues, 'GRAPH_FACT_BATCH_INVALID', '', 'Fact batch must be an object.');
  else {
    if (
      !record(input.contract) ||
      input.contract.id !== GRAPH_FACT_BATCH_CONTRACT.id ||
      input.contract.version !== GRAPH_FACT_BATCH_CONTRACT.version
    )
      issue(
        issues,
        'GRAPH_FACT_BATCH_CONTRACT_UNSUPPORTED',
        '/contract',
        'Fact batch contract is unsupported.'
      );
    if (
      !record(input.provider) ||
      input.provider.id !== manifest.id ||
      input.provider.version !== manifest.version
    )
      issue(
        issues,
        'GRAPH_FACT_BATCH_PROVIDER_MISMATCH',
        '/provider',
        'Batch provider must match the admitted manifest.'
      );
    if (!validIdentifier(input.batchId) || !validScope(input.scope))
      issue(issues, 'GRAPH_FACT_BATCH_IDENTITY_INVALID', '', 'Batch id and scope are required.');
    if (
      !Array.isArray(input.inputs) ||
      input.inputs.length === 0 ||
      input.inputs.length > MAX_BATCH_INPUTS
    )
      issue(
        issues,
        'GRAPH_FACT_BATCH_INPUTS_REQUIRED',
        '/inputs',
        'At least one content-addressed input is required.'
      );
    else
      for (const [index, candidate] of input.inputs.slice(0, MAX_BATCH_INPUTS).entries())
        if (issues.length >= MAX_VALIDATION_ISSUES) break;
        else if (
          !record(candidate) ||
          !validPortableLocator(candidate.locator) ||
          !validDigest(candidate.digest)
        )
          issue(
            issues,
            'GRAPH_FACT_BATCH_INPUT_INVALID',
            `/inputs/${index}`,
            'Inputs require a portable locator and digest.'
          );
    if (
      Array.isArray(input.inputs) &&
      new Set(input.inputs.filter(record).map((entry) => String(entry.locator))).size !==
        input.inputs.length
    )
      issue(
        issues,
        'GRAPH_FACT_BATCH_INPUT_DUPLICATE',
        '/inputs',
        'Input locators must be unique within a batch.'
      );
    if (!Array.isArray(input.facts))
      issue(issues, 'GRAPH_FACT_BATCH_FACTS_INVALID', '/facts', 'Facts must be an array.');
    else {
      const compact = input.nativeCompactBatch;
      const compactCount =
        compact && typeof compact === 'object'
          ? Number((compact as { factCount?: unknown }).factCount)
          : 0;
      const admittedFactCount = Math.max(
        input.facts.length,
        Number.isFinite(compactCount) ? compactCount : 0
      );
      if (admittedFactCount > manifest.limits.maxFacts)
        issue(
          issues,
          'GRAPH_FACT_BATCH_LIMIT_EXCEEDED',
          compact && compactCount > input.facts.length ? '/nativeCompactBatch/factCount' : '/facts',
          'Fact count exceeds provider limits.'
        );
      if (compact !== undefined) {
        ownedNativeCompact = admitOwnedNativeCompactBatch(
          compact,
          input,
          manifest,
          issues,
          options
        );
      }
      const capabilitySets = {
        factFamilies: new Set(manifest.capabilities.factFamilies),
        relationKinds: new Set(manifest.capabilities.relationKinds),
        entityKinds: new Set(manifest.capabilities.entityKinds),
      };
      const ids = new Set<string>();
      const factLimit = Math.min(input.facts.length, manifest.limits.maxFacts);
      for (let index = 0; index < factLimit; index += 1) {
        if (issues.length >= MAX_VALIDATION_ISSUES) break;
        const fact = input.facts[index];
        validateFact(fact, `/facts/${index}`, manifest, issues, capabilitySets);
        if (record(fact) && typeof fact.factId === 'string') {
          if (ids.has(fact.factId))
            issue(
              issues,
              'GRAPH_FACT_ID_DUPLICATE',
              `/facts/${index}/factId`,
              'Fact ids must be unique within a batch.'
            );
          ids.add(fact.factId);
        }
      }
    }
    for (const field of ['diagnostics', 'coverage', 'unknownZones', 'unsupportedZones'])
      if (!Array.isArray(input[field]))
        issue(
          issues,
          'GRAPH_FACT_BATCH_DIMENSION_MISSING',
          `/${field}`,
          'FactBatch result dimensions must be explicit.'
        );
    if (
      Array.isArray(input.diagnostics) &&
      input.diagnostics.some(
        (entry) =>
          !record(entry) ||
          !validIdentifier(entry.code) ||
          !['info', 'warning', 'error'].includes(String(entry.severity)) ||
          typeof entry.path !== 'string' ||
          typeof entry.message !== 'string'
      )
    )
      issue(
        issues,
        'GRAPH_FACT_BATCH_DIAGNOSTIC_INVALID',
        '/diagnostics',
        'Diagnostics require stable code, severity, path and message fields.'
      );
    if (
      Array.isArray(input.coverage) &&
      input.coverage.some(
        (entry) =>
          !record(entry) ||
          !validIdentifier(entry.dimension) ||
          !Number.isInteger(entry.observed) ||
          Number(entry.observed) < 0 ||
          (entry.expected !== undefined &&
            (!Number.isInteger(entry.expected) || Number(entry.expected) < 0))
      )
    )
      issue(
        issues,
        'GRAPH_FACT_BATCH_COVERAGE_INVALID',
        '/coverage',
        'Coverage counts must be explicit non-negative integers.'
      );
    for (const field of ['unknownZones', 'unsupportedZones'])
      if (
        Array.isArray(input[field]) &&
        input[field].some(
          (entry) =>
            !record(entry) ||
            !validIdentifier(entry.code) ||
            typeof entry.scope !== 'string' ||
            entry.scope.length === 0 ||
            typeof entry.reason !== 'string' ||
            entry.reason.length === 0
        )
      )
        issue(
          issues,
          'GRAPH_FACT_BATCH_ZONE_INVALID',
          `/${field}`,
          'Unknown and unsupported zones require code, scope and reason.'
        );
    if (
      !record(input.redaction) ||
      typeof input.redaction.policy !== 'string' ||
      !Number.isInteger(input.redaction.redacted) ||
      Number(input.redaction.redacted) < 0 ||
      !Number.isInteger(input.redaction.omitted) ||
      Number(input.redaction.omitted) < 0
    )
      issue(
        issues,
        'GRAPH_FACT_BATCH_REDACTION_INVALID',
        '/redaction',
        'Redaction accounting is required.'
      );
    if (!['complete', 'partial', 'failed', 'cancelled'].includes(String(input.status)))
      issue(issues, 'GRAPH_FACT_BATCH_STATUS_INVALID', '/status', 'FactBatch status is invalid.');
    if (
      !Array.isArray(input.processing) ||
      !Array.isArray(input.inputs) ||
      input.processing.length !== input.inputs.length
    )
      issue(
        issues,
        'GRAPH_INPUT_ACCOUNTING_INCOMPLETE',
        '/processing',
        'Every input needs exactly one processing record.'
      );
    else {
      const expectedInputs = new Map(
        input.inputs.filter(record).map((candidate) => {
          const digest = candidate.digest;
          const digestKey =
            record(digest) &&
            typeof digest.algorithm === 'string' &&
            typeof digest.value === 'string'
              ? `${digest.algorithm}\0${digest.value}`
              : '';
          return [candidate.locator, digestKey] as const;
        })
      );
      const accounted = new Set<string>();
      for (const [index, processing] of input.processing.entries()) {
        const processingDigest =
          record(processing) && record(processing.input) ? processing.input.digest : undefined;
        const processingDigestKey =
          record(processingDigest) &&
          typeof processingDigest.algorithm === 'string' &&
          typeof processingDigest.value === 'string'
            ? `${processingDigest.algorithm}\0${processingDigest.value}`
            : '';
        if (
          !record(processing) ||
          !record(processing.input) ||
          typeof processing.input.locator !== 'string' ||
          expectedInputs.get(processing.input.locator) !== processingDigestKey ||
          accounted.has(processing.input.locator) ||
          !record(processing.provider) ||
          processing.provider.id !== manifest.id ||
          processing.provider.version !== manifest.version ||
          !record(processing.stage) ||
          !validIdentifier(processing.stage.id) ||
          !validIdentifier(processing.stage.version) ||
          ![
            'processed',
            'unchanged',
            'excluded',
            'unsupported',
            'omitted',
            'failed',
            'deleted',
          ].includes(String(processing.outcome)) ||
          !Array.isArray(processing.diagnostics) ||
          (['processed', 'unchanged'].includes(String(processing.outcome)) &&
            !validDigest(processing.outputDigest)) ||
          (processing.outcome === 'unchanged' && !validDigest(processing.priorDigest))
        )
          issue(
            issues,
            'GRAPH_INPUT_ACCOUNTING_MISMATCH',
            `/processing/${index}/input`,
            'Processing records must map one-to-one to declared inputs.'
          );
        else accounted.add(processing.input.locator);
      }
    }
    if (
      input.status === 'complete' &&
      Array.isArray(input.processing) &&
      input.processing.some(
        (entry) => record(entry) && ['failed', 'omitted'].includes(String(entry.outcome))
      )
    )
      issue(
        issues,
        'GRAPH_COMPLETE_BATCH_HAS_GAPS',
        '/status',
        'A complete batch cannot contain failed or omitted inputs.'
      );
  }
  if (issues.length > 0) return { accepted: false, issues };
  if (!record(input)) return { accepted: false, issues };
  if (input.nativeCompactBatch !== undefined && ownedNativeCompact === undefined) {
    return { accepted: false, issues };
  }
  return {
    accepted: true,
    value: ownAdmittedFactBatch(input, ownedNativeCompact),
    issues: [],
  };
}

/** The only supported provider-to-composer boundary: manifest and facts are admitted together. */
export function admitGraphProviderOutput(
  manifestInput: unknown,
  batchInput: unknown,
  options?: GraphProviderAdmitOptions
): GraphProviderOutputAdmission {
  const manifestResult = validateGraphProviderManifest(manifestInput);
  if (!manifestResult.accepted) return { accepted: false, issues: manifestResult.issues };
  const batchResult = validateGraphFactBatch(batchInput, manifestResult.value, options);
  if (!batchResult.accepted) return { accepted: false, issues: batchResult.issues };
  return {
    accepted: true,
    manifest: manifestResult.value,
    batch: batchResult.value,
    issues: [],
  };
}
