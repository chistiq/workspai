import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { WisDigestReference, WisEvidenceReference } from '@workspai/shared/contracts';

import {
  GRAPH_CANONICAL_GRAPH_CONTRACT,
  GRAPH_QUALITY_CONTRACT,
  type GraphDerivationLineage,
  type GraphCanonicalGraph,
  type GraphDiagnostic,
  type GraphEdge,
  type GraphEntityAlias,
  type GraphEntityReference,
  type GraphFactFreshness,
  type GraphGeneration,
  type GraphOntologyProfile,
  type GraphOntologyRelationDefinition,
  type GraphProofState,
  type GraphProviderManifest,
  type GraphQualityReport,
  type GraphQualityVerdict,
  type GraphValidationIssue,
  type GraphValidationResult,
  type GraphWorkspaceFact,
} from '../contracts/index.js';
import {
  canonicalizeGraphValue,
  measureCanonicalGraphValueBytes,
} from '../conformance/canonical-value.js';
import { admitGraphProviderOutput } from '../conformance/foundation.js';
import {
  validateCanonicalGraph,
  validateGraphOntologyProfile,
  validateGraphQualityReport,
} from '../conformance/graph.js';
import { assessGraphEvidenceIndependence } from '../conformance/lineage.js';
import {
  admittedFactCanonicalOf,
  isGraphFactAdmitted,
  markAdmittedGraphSnapshot,
  markGraphFactAdmitted,
  ownProductNestedValue,
  rememberAdmittedFactCanonical,
} from '../domain/admitted-graph-facts.js';
import { structurizeUnknownZone } from '../domain/unknown-cause.js';
import { canonicalFactKeysFromNative } from './compact-fact-ir.js';
import {
  GRAPH_NATIVE_INPUT_DISABLED,
  readNativeInputConfigurationFromEnv,
  resolveNativeInputConfiguration,
  type GraphNativeInputConfiguration,
} from './native-input-configuration.js';
import { digestOwnedFactSet } from './owned-fact-set.js';
import { composeThroughResidentSession } from './native-partition-session.js';
import { bindNativeQuerySnapshot } from './native-query-graph-binding.js';
import { attachProductCompositionScope } from './native-compose-diagnostic.js';
import {
  composeOwnedGraph,
  ownedFallbackCode,
  type OwnedCompositionComplete,
} from './owned-composition.js';
import type { GraphExecutionPorts, GraphWorkerTaskResult } from '../ports/index.js';
import { snapshotGraphBuildMemory } from './build-memory.js';
import { recordGraphDataMovement } from './data-movement.js';
import { digestCanonicalGraphInput } from './digest-canonical-graph-input.js';
import {
  compositionSourcesAreIdenticalFacts,
  internedCompositionNode,
  discardStagedCompositionPreparation,
  lastCompositionPreparation,
  lastSessionCompositionAnchor,
  lastSessionFactDigestAnchor,
  rememberInternedCompositionNode,
  rememberSessionFactDigestAnchor,
  stageSessionCompositionPreparation,
} from './locator-fact-shards.js';
import type {
  GraphCompositionDecision,
  GraphCompositionIdentityFreeze,
  GraphCompositionNativeAttempt,
  GraphCompositionNativeRejection,
  GraphCompositionOutput,
  GraphCompositionRequest,
  GraphCompositionResult,
  GraphCompositionSemanticReceipt,
  GraphCompositionSource,
  GraphReferenceCompositionTaskOutput,
} from './composition-types.js';
import {
  GRAPH_COMPOSITION_ORDERING_RULES,
  GRAPH_COMPOSITION_RECEIPT_SCHEMA,
  compositionSemanticReceiptsEqual,
  graphNativeUnaccountedCompositionMs,
} from './composition-types.js';
import {
  mergeShardedCompositionOutputs,
  planGraphCompositionShards,
} from './plan-composition-shards.js';

interface FactRecord {
  readonly fact: GraphWorkspaceFact;
}

interface EdgeCandidate {
  readonly key: string;
  readonly relation: GraphOntologyRelationDefinition;
  readonly from: GraphEntityReference;
  readonly to: GraphEntityReference;
  readonly facts: readonly FactRecord[];
}

type PreparedComposition = GraphReferenceCompositionTaskOutput;

const MAX_COMPOSITION_SOURCES = 10_000;
const MAX_COMPOSITION_FACTS = 10_000_000;
const MAX_COMPOSITION_EDGES = 50_000_000;
const MAX_WORKER_TIMEOUT_MS = 3_600_000;
const MAX_WORKER_OUTPUT_BYTES = 1024 * 1024 * 1024;

export const GRAPH_REFERENCE_COMPOSITION_TASK = Object.freeze({
  id: 'workspai.graph.reference-composition',
  version: '0.1.0-candidate',
});

function issue(code: string, path: string, message: string): GraphValidationIssue {
  return { code, path, message };
}

const utf8 = new TextEncoder();
const COMPACT_GRAPH_VALUE_LIMIT = 64;
const CANONICAL_DIGEST = 'workspai.graph.canonical-json.v1' as const;

/** Per-compose owned measurement; concurrent invocations must not share counters. */
interface OwnedComposeMeasurement {
  factDigestMode: 'off' | 'complete' | 'fallback';
  canonicalBytes: number;
  rustRssBytes: number;
  boundaryBytes: number;
  fallbackReason: string;
  suppressOwnedFactDigest: boolean;
  publicationBytes: number;
  nodeCount: number;
  edgeCount: number;
  rustFacts: number;
  typescriptFacts: number;
  rssKnown: boolean;
  retainedCanonicalBytes: number;
  simultaneousRssBytes: number;
  nativeWallMs: number;
  factCanonicalKeyChars: number;
  factCodeUnitInversions: number;
  factNonAsciiKeys: number;
}

function createOwnedComposeMeasurement(): OwnedComposeMeasurement {
  return {
    factDigestMode: 'off',
    canonicalBytes: 0,
    rustRssBytes: 0,
    boundaryBytes: 0,
    fallbackReason: '',
    suppressOwnedFactDigest: false,
    publicationBytes: 0,
    nodeCount: 0,
    edgeCount: 0,
    rustFacts: 0,
    typescriptFacts: 0,
    rssKnown: false,
    retainedCanonicalBytes: 0,
    simultaneousRssBytes: 0,
    nativeWallMs: 0,
    factCanonicalKeyChars: 0,
    factCodeUnitInversions: 0,
    factNonAsciiKeys: 0,
  };
}

const ownedComposeMeasurement = new AsyncLocalStorage<OwnedComposeMeasurement>();

function ownedCompose(): OwnedComposeMeasurement {
  const store = ownedComposeMeasurement.getStore();
  if (!store) {
    throw new Error('owned-compose-measurement-missing');
  }
  return store;
}

function runWithOwnedComposeMeasurement<T>(fn: () => T): T {
  return ownedComposeMeasurement.run(createOwnedComposeMeasurement(), fn);
}

interface ComposeCanonicalIntern {
  readonly admitted: Set<object>;
  readonly objects: Map<object, string>;
  readonly facts: Map<GraphWorkspaceFact, string>;
  readonly proofs: Map<GraphWorkspaceFact, string>;
  readonly bySignature: Map<string, string>;
}

const composeCanonicalIntern = new AsyncLocalStorage<ComposeCanonicalIntern>();
const admittedCompositionSnapshots = new WeakSet<GraphCompositionSource>();
/** SHA-256 of sealed nativeCompactBatch bytes bound at snapshot admission. */
const sealedCompositionCompactDigests = new WeakMap<GraphCompositionSource, string>();
const snapshotFactCanonicalKeys = new WeakMap<GraphCompositionSource, readonly string[]>();

type MutableNativeCompact = {
  bytes: Uint8Array;
  readonly factCount: number;
  readonly factIds: readonly string[];
  readonly admissionReceipt?: Readonly<{
    readonly contentDigestHex: string;
    readonly factCount: number;
    readonly factIds: readonly string[];
  }>;
};

function compositionCompactPayloads(source: GraphCompositionSource): MutableNativeCompact[] {
  const payloads: MutableNativeCompact[] = [];
  const seen = new WeakSet<object>();
  for (const candidate of [source.nativeCompactBatch, source.batch.nativeCompactBatch]) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    payloads.push(candidate as MutableNativeCompact);
  }
  return payloads;
}

function digestCompactBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Detach TypedArray payloads before freeze. deepFreeze cannot seal ArrayBuffer
 * views; private copies break aliasing with the caller's buffer.
 */
function detachCompositionCompactBytes(source: GraphCompositionSource): void {
  for (const compact of compositionCompactPayloads(source)) {
    if (Object.isFrozen(compact)) continue;
    const detached = new Uint8Array(compact.bytes.byteLength);
    detached.set(compact.bytes);
    compact.bytes = detached;
  }
}

function rememberSealedCompositionCompactDigest(source: GraphCompositionSource): void {
  const payloads = compositionCompactPayloads(source);
  if (payloads.length === 0) {
    sealedCompositionCompactDigests.delete(source);
    return;
  }
  let digestHex: string | undefined;
  for (const compact of payloads) {
    const hex = digestCompactBytes(compact.bytes);
    if (compact.admissionReceipt && compact.admissionReceipt.contentDigestHex !== hex) {
      throw new Error('compact-snapshot-digest-mismatch');
    }
    if (digestHex === undefined) digestHex = hex;
    else if (digestHex !== hex) throw new Error('compact-snapshot-digest-mismatch');
  }
  if (digestHex !== undefined) {
    sealedCompositionCompactDigests.set(source, digestHex);
  }
}

function trustedCompositionSnapshotIntact(source: GraphCompositionSource): boolean {
  const sealed = sealedCompositionCompactDigests.get(source);
  const payloads = compositionCompactPayloads(source);
  if (sealed === undefined) return payloads.length === 0;
  if (payloads.length === 0) return false;
  for (const compact of payloads) {
    const hex = digestCompactBytes(compact.bytes);
    if (hex !== sealed) return false;
    if (compact.admissionReceipt && compact.admissionReceipt.contentDigestHex !== sealed) {
      return false;
    }
  }
  return true;
}

function revokeTrustedCompositionSnapshot(source: GraphCompositionSource): void {
  admittedCompositionSnapshots.delete(source);
  sealedCompositionCompactDigests.delete(source);
}

function compactPayloadEqual(left: MutableNativeCompact, right: MutableNativeCompact): boolean {
  if (left === right) return true;
  if (left.factCount !== right.factCount || left.factIds.length !== right.factIds.length) {
    return false;
  }
  for (let index = 0; index < left.factIds.length; index += 1) {
    if (left.factIds[index] !== right.factIds[index]) return false;
  }
  return digestCompactBytes(left.bytes) === digestCompactBytes(right.bytes);
}

function compositionSourceWithoutTopLevelCompact(
  source: GraphCompositionSource,
  batch: GraphCompositionSource['batch'] = source.batch
): GraphCompositionSource {
  return {
    manifest: source.manifest,
    batch,
    ...(source.partitionOwnership ? { partitionOwnership: source.partitionOwnership } : {}),
    ...(source.streaming ? { streaming: source.streaming } : {}),
    ...(source.semanticSubpartition !== undefined
      ? { semanticSubpartition: source.semanticSubpartition }
      : {}),
  };
}

/**
 * Collapse `source.nativeCompactBatch` into `batch.nativeCompactBatch` so
 * semantic admission and ingest share one owned payload. Reject conflicts.
 */
function canonicalizeCompositionCompactSource(
  source: GraphCompositionSource
): { accepted: true; source: GraphCompositionSource } | { accepted: false; reason: string } {
  const top = source.nativeCompactBatch as MutableNativeCompact | undefined;
  const nested = source.batch.nativeCompactBatch as MutableNativeCompact | undefined;
  if (!top) {
    return { accepted: true, source };
  }
  if (nested) {
    if (!compactPayloadEqual(top, nested)) {
      return {
        accepted: false,
        reason: 'source.nativeCompactBatch conflicts with batch.nativeCompactBatch.',
      };
    }
    return { accepted: true, source: compositionSourceWithoutTopLevelCompact(source) };
  }
  return {
    accepted: true,
    source: compositionSourceWithoutTopLevelCompact(source, {
      ...source.batch,
      nativeCompactBatch: top,
    }),
  };
}

function createComposeCanonicalIntern(): ComposeCanonicalIntern {
  return {
    admitted: new Set(),
    objects: new Map(),
    facts: new Map(),
    proofs: new Map(),
    bySignature: new Map(),
  };
}

function runWithComposeCanonicalIntern<T>(fn: () => T): T {
  return composeCanonicalIntern.run(createComposeCanonicalIntern(), fn);
}

function seedAdmittedFacts(
  sources: readonly GraphCompositionSource[],
  intern = composeCanonicalIntern.getStore()
): void {
  if (!intern) return;
  for (const source of sources) {
    intern.admitted.add(source as object);
    intern.admitted.add(source.batch as object);
    intern.admitted.add(source.manifest as object);
    for (const fact of source.batch.facts) {
      intern.admitted.add(fact as object);
      intern.admitted.add(fact.subject as object);
      intern.admitted.add(fact.scope as object);
      intern.admitted.add(fact.evidence as object);
      intern.admitted.add(fact.provenance as object);
      intern.admitted.add(fact.freshness as object);
      intern.admitted.add(fact.truthLifecycle as object);
      intern.admitted.add(fact.inputDigest as object);
      intern.admitted.add(fact.unknownZones as object);
      if (fact.extensions) intern.admitted.add(fact.extensions as object);
      if (typeof fact.object === 'object' && fact.object !== null) {
        intern.admitted.add(fact.object as object);
      }
    }
  }
}

function markAdmittedCompositionSource(source: GraphCompositionSource): void {
  rememberSealedCompositionCompactDigest(source);
  admittedCompositionSnapshots.add(source);
  // `deepFreeze` marks every visited object while it owns the traversal. Keep
  // the standalone walker only for an already-frozen external source that did
  // not pass through that boundary.
  if (!isGraphFactAdmitted(source)) markAdmittedGraphSnapshot(source);
}

function snapshotCompositionManifest(manifest: GraphProviderManifest): GraphProviderManifest {
  // A fresh shell is not proof of nested ownership. Reuse only sealed product
  // tables and detach borrowed permissions/extensions before freezing.
  return Object.fromEntries(
    Object.entries(manifest).map(([key, value]) => [key, ownProductNestedValue(value)])
  ) as unknown as GraphProviderManifest;
}

export function snapshotAdmittedGraphCompositionSource(
  source: GraphCompositionSource,
  setIsolatePhase?: (phase: 'clone' | 'freeze') => void
): GraphCompositionSource {
  const canonical = canonicalizeCompositionCompactSource(source);
  if (!canonical.accepted) {
    throw new Error('compact-snapshot-location-conflict');
  }
  const owned = canonical.source;
  // Compact-only batches have empty `facts`. `[].every(...)` is vacuously true,
  // which previously forced structuredClone of the entire WGF TypedArray after
  // admission already returned an owned detached envelope. Keep shallow metadata
  // ownership and only re-detach the compact payload.
  if (owned.batch.facts.length === 0 && owned.batch.nativeCompactBatch) {
    setIsolatePhase?.('clone');
    recordGraphDataMovement('cloned');
    const { nativeCompactBatch: compact, ...metadata } = owned.batch;
    // Readonly/frozen outer shells do not transfer nested ownership. Reuse
    // product-sealed control values; detach every other borrowed metadata tree.
    // The opaque WGF bytes are excluded from structuredClone entirely.
    const detachedMetadata = Object.fromEntries(
      Object.entries(metadata).map(([key, value]) => [key, ownProductNestedValue(value)])
    ) as typeof metadata;
    const envelope: GraphCompositionSource = {
      // Admission returns a fresh shallow manifest shell per batch. Its
      // product-sealed capability tables can be reused individually; cloning
      // the shell as one tree would clone those immutable tables every yield.
      manifest: snapshotCompositionManifest(owned.manifest),
      batch: {
        ...detachedMetadata,
        facts: [],
        nativeCompactBatch: {
          ...compact,
          bytes: new Uint8Array(compact.bytes),
          factIds: [...compact.factIds],
          ...(compact.admissionReceipt
            ? { admissionReceipt: ownProductNestedValue(compact.admissionReceipt) }
            : {}),
        },
      },
      ...(owned.partitionOwnership
        ? { partitionOwnership: ownProductNestedValue(owned.partitionOwnership) }
        : {}),
      ...(owned.streaming ? { streaming: owned.streaming } : {}),
      ...(owned.semanticSubpartition !== undefined
        ? { semanticSubpartition: owned.semanticSubpartition }
        : {}),
    };
    setIsolatePhase?.('freeze');
    const snapshot = deepFreeze(envelope);
    recordGraphDataMovement('frozen');
    markAdmittedCompositionSource(snapshot);
    return snapshot;
  }
  const allFactsNeedIsolation = owned.batch.facts.every((fact) => !isGraphFactAdmitted(fact));
  if (allFactsNeedIsolation) {
    // A cold provider batch is one ownership boundary. Clone it once instead
    // of invoking structuredClone separately for the envelope and every fact;
    // the latter amplified allocation and GC on streamed repositories.
    setIsolatePhase?.('clone');
    recordGraphDataMovement('cloned');
    const cloned = structuredClone({
      batch: owned.batch,
      ...(owned.partitionOwnership ? { partitionOwnership: owned.partitionOwnership } : {}),
    });
    const detached = {
      ...cloned,
      manifest: snapshotCompositionManifest(owned.manifest),
    };
    detachCompositionCompactBytes(detached);
    setIsolatePhase?.('freeze');
    const snapshot = deepFreeze(detached);
    recordGraphDataMovement('frozen');
    markAdmittedCompositionSource(snapshot);
    return snapshot;
  }
  setIsolatePhase?.('clone');
  recordGraphDataMovement('cloned');
  const detached = {
    manifest: snapshotCompositionManifest(owned.manifest),
    ...structuredClone({
      batch: { ...owned.batch, facts: [] as GraphWorkspaceFact[] },
      ...(owned.partitionOwnership ? { partitionOwnership: owned.partitionOwnership } : {}),
    }),
  };
  detached.batch.facts = owned.batch.facts.map((fact) => {
    if (isGraphFactAdmitted(fact)) return fact;
    // Restore clone attribution before each unadmitted fact; do not leave the
    // phase stuck on freeze from a prior fact (mixed-ownership profiles).
    setIsolatePhase?.('clone');
    recordGraphDataMovement('cloned');
    const cloned = structuredClone(fact);
    setIsolatePhase?.('freeze');
    const frozen = deepFreeze(cloned);
    recordGraphDataMovement('frozen');
    markGraphFactAdmitted(frozen);
    return frozen;
  });
  detachCompositionCompactBytes(detached);
  setIsolatePhase?.('freeze');
  const snapshot = deepFreeze(detached);
  recordGraphDataMovement('frozen');
  markAdmittedCompositionSource(snapshot);
  return snapshot;
}

export function adoptFrozenGraphCompositionSource(
  source: GraphCompositionSource
): GraphCompositionSource {
  const canonical = canonicalizeCompositionCompactSource(source);
  if (!canonical.accepted) {
    throw new Error('compact-snapshot-location-conflict');
  }
  const owned = canonical.source;
  if (admittedCompositionSnapshots.has(owned)) {
    if (trustedCompositionSnapshotIntact(owned)) return owned;
    revokeTrustedCompositionSnapshot(owned);
  }
  detachCompositionCompactBytes(owned);
  const frozen = deepFreeze(owned);
  recordGraphDataMovement('frozen');
  markAdmittedCompositionSource(frozen);
  return frozen;
}

export function retainOrIsolateGraphCompositionSource(
  source: GraphCompositionSource
): GraphCompositionSource {
  const canonical = canonicalizeCompositionCompactSource(source);
  if (!canonical.accepted) {
    throw new Error('compact-snapshot-location-conflict');
  }
  const owned = canonical.source;
  if (admittedCompositionSnapshots.has(owned)) {
    if (trustedCompositionSnapshotIntact(owned)) return owned;
    revokeTrustedCompositionSnapshot(owned);
  }
  if (
    !owned.batch.nativeCompactBatch &&
    owned.batch.facts.length > 0 &&
    owned.batch.facts.every((fact) => isGraphFactAdmitted(fact))
  ) {
    return adoptFrozenGraphCompositionSource(owned);
  }
  return snapshotAdmittedGraphCompositionSource(owned);
}

function canonical(input: unknown): string {
  if (typeof input === 'string') return JSON.stringify(input);
  if (typeof input === 'number' && Number.isFinite(input)) {
    return JSON.stringify(Object.is(input, -0) ? 0 : input);
  }
  if (typeof input === 'boolean' || input === null) return JSON.stringify(input);
  if (input !== null && typeof input === 'object') {
    const owned = admittedFactCanonicalOf(input);
    if (owned !== undefined) return owned;
    const intern = composeCanonicalIntern.getStore();
    const cached = intern?.objects.get(input);
    if (cached !== undefined) return cached;
    recordGraphDataMovement('canonicalized');
    const result = canonicalizeGraphValue(input);
    if (!result.accepted) throw new Error(result.issues[0]?.message ?? 'Canonicalization failed.');
    if (intern) {
      intern.objects.set(input, result.value);
      if (intern.admitted.has(input) || isGraphFactAdmitted(input)) {
        rememberAdmittedFactCanonical(input, result.value);
      }
    }
    return result.value;
  }
  recordGraphDataMovement('canonicalized');
  const result = canonicalizeGraphValue(input);
  if (!result.accepted) throw new Error(result.issues[0]?.message ?? 'Canonicalization failed.');
  return result.value;
}

function isCompactGraphValue(input: unknown): boolean {
  if (input === null || typeof input !== 'object') return true;
  const pending: unknown[] = [input];
  let seen = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current !== 'object') continue;
    seen += 1;
    if (seen > COMPACT_GRAPH_VALUE_LIMIT) return false;
    if (Array.isArray(current)) {
      if (current.length > COMPACT_GRAPH_VALUE_LIMIT) return false;
      for (const item of current) pending.push(item);
      continue;
    }
    const keys = Object.keys(current);
    if (keys.length > COMPACT_GRAPH_VALUE_LIMIT) return false;
    for (const key of keys) pending.push((current as Record<string, unknown>)[key]);
  }
  return true;
}

function digestReference(value: string): WisDigestReference {
  if (!/^[a-f0-9]{32,256}$/u.test(value)) {
    throw new Error('Graph digest port returned a non-canonical lowercase hexadecimal digest.');
  }
  return Object.freeze({
    algorithm: 'sha256',
    value,
    canonicalization: CANONICAL_DIGEST,
  });
}

function digestNow(
  input: unknown,
  ports: GraphExecutionPorts,
  maxBytes?: number
): WisDigestReference | undefined {
  const sync = ports.digest.digestSync;
  if (!sync || !isCompactGraphValue(input)) return undefined;
  const bytes = utf8.encode(canonical(input));
  recordGraphDataMovement('serialized');
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
    throw new Error('/: byte budget exceeded');
  }
  recordGraphDataMovement('hashed');
  return digestReference(sync(bytes));
}

function proofSliceCanonical(fact: GraphWorkspaceFact): string {
  const intern = composeCanonicalIntern.getStore();
  const cached = intern?.proofs.get(fact);
  if (cached !== undefined) return cached;
  const evidenceSignature = evidenceListSignature(fact.evidence);
  const evidenceText = evidenceSignature
    ? internedCanonical(fact.evidence, evidenceSignature)
    : canonical(fact.evidence);
  const projected: Record<string, unknown> = {
    evidence: fact.evidence,
    factId: fact.factId,
    inputDigest: fact.inputDigest,
  };
  const value = `{"evidence":${evidenceText},"factId":${canonical(fact.factId)},"inputDigest":${canonical(projected.inputDigest)}}`;
  if (intern && intern.admitted.has(fact)) intern.proofs.set(fact, value);
  return value;
}

function digestProofInput(
  facts: readonly FactRecord[],
  ports: GraphExecutionPorts
): WisDigestReference | undefined {
  const sync = ports.digest.digestSync;
  if (!sync) return undefined;
  return digestReference(
    sync(utf8.encode(`[${facts.map(({ fact }) => proofSliceCanonical(fact)).join(',')}]`))
  );
}

function lineageIndex(
  lineages: readonly GraphDerivationLineage[] | undefined
): ReadonlyMap<string, GraphDerivationLineage> {
  const byId = new Map<string, GraphDerivationLineage>();
  for (const lineage of lineages ?? []) {
    if (!byId.has(lineage.factId)) byId.set(lineage.factId, lineage);
  }
  return byId;
}

async function digest(
  input: unknown,
  ports: GraphExecutionPorts,
  maxBytes?: number
): Promise<WisDigestReference> {
  ports.cancellation.throwIfAborted();
  const immediate = digestNow(input, ports, maxBytes);
  if (immediate) return immediate;
  return digestCanonicalGraphInput(input, ports.digest, {
    ...(maxBytes ? { maxBytes } : {}),
    maxValues: MAX_COMPOSITION_EDGES * 16,
    cancellation: ports.cancellation,
  });
}

function scopeKey(entity: GraphEntityReference): string {
  return canonical(entity.scope);
}

function entitySignature(entity: GraphEntityReference): string {
  return `${entity.id}\u0000${entity.kind}\u0000${scopeKey(entity)}`;
}

function sortUnique(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

function rankCanonical<T>(values: readonly T[]): { value: T; index: number; key: string }[] {
  return values
    .map((value, index) => ({ value, index, key: canonical(value) }))
    .sort((left, right) => left.key.localeCompare(right.key) || left.index - right.index);
}

function uniqueCanonical<T>(values: readonly T[]): T[] {
  return [...new Map(rankCanonical(values).map((item) => [item.key, item.value])).values()];
}

function hashCanonicalSequence(
  streamer: { update(chunk: Uint8Array): void },
  keys: readonly { readonly key: string }[]
): void {
  let pending = '[';
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]?.key ?? '';
    if (pending.length > 0 && pending.length + key.length + 1 > 32_768) {
      streamer.update(utf8.encode(pending));
      pending = '';
    }
    if (index > 0) pending += ',';
    pending += key;
  }
  pending += ']';
  streamer.update(utf8.encode(pending));
}

function digestRankedMaterial(
  ranked: readonly { readonly key: string }[],
  ports: GraphExecutionPorts
): WisDigestReference | undefined {
  const sync = ports.digest.digestSync;
  if (!sync) return undefined;
  return digestReference(sync(utf8.encode(`[${ranked.map((item) => item.key).join(',')}]`)));
}

async function digestSortedValues<T>(
  values: readonly T[],
  ports: GraphExecutionPorts
): Promise<WisDigestReference> {
  const ranked = rankCanonical(values);
  const streamer = ports.digest.createStreamingDigest?.();
  if (streamer) {
    hashCanonicalSequence(streamer, ranked);
    recordGraphDataMovement('hashed');
    return digestReference(await streamer.digest());
  }
  recordGraphDataMovement('hashed');
  return (
    digestRankedMaterial(ranked, ports) ??
    (await digest(
      ranked.map((item) => item.value),
      ports
    ))
  );
}

async function streamSortedCanonicalKeys(
  ranked: readonly { readonly key: string }[],
  ports: GraphExecutionPorts
): Promise<WisDigestReference> {
  const streamer = ports.digest.createStreamingDigest?.();
  if (streamer) {
    hashCanonicalSequence(streamer, ranked);
    recordGraphDataMovement('hashed');
    return digestReference(await streamer.digest());
  }
  recordGraphDataMovement('hashed');
  return (
    digestRankedMaterial(ranked, ports) ??
    (await digest(
      ranked.map((item) => JSON.parse(item.key)),
      ports
    ))
  );
}

function mergeSortedFactDigestEntries(
  left: readonly {
    readonly fact: GraphWorkspaceFact;
    readonly key: string;
    readonly index: number;
  }[],
  right: readonly {
    readonly fact: GraphWorkspaceFact;
    readonly key: string;
    readonly index: number;
  }[]
): { fact: GraphWorkspaceFact; key: string; index: number }[] {
  const merged: { fact: GraphWorkspaceFact; key: string; index: number }[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftEntry = left[leftIndex]!;
    const rightEntry = right[rightIndex]!;
    const order = leftEntry.key.localeCompare(rightEntry.key) || leftEntry.index - rightEntry.index;
    if (order <= 0) {
      merged.push(leftEntry);
      leftIndex += 1;
    } else {
      merged.push(rightEntry);
      rightIndex += 1;
    }
  }
  while (leftIndex < left.length) merged.push(left[leftIndex++]!);
  while (rightIndex < right.length) merged.push(right[rightIndex++]!);
  return merged;
}

async function digestFactSet(
  sources: readonly GraphCompositionSource[],
  ports: GraphExecutionPorts,
  nativeInput: GraphNativeInputConfiguration = GRAPH_NATIVE_INPUT_DISABLED
): Promise<WisDigestReference> {
  const facts = sources.flatMap((source) => source.batch.facts);
  const previous = lastSessionFactDigestAnchor();
  if (
    previous &&
    previous.facts.length === facts.length &&
    facts.every((fact, index) => fact === previous.facts[index])
  ) {
    return previous.digest;
  }
  if (
    resolveNativeInputConfiguration(nativeInput).kernelRequested &&
    !ownedCompose().suppressOwnedFactDigest
  ) {
    const owned = await digestOwnedFactSet(facts, semanticFactCanonical);
    if (owned.status === 'complete') {
      ownedCompose().factDigestMode = 'complete';
      ownedCompose().canonicalBytes = owned.canonicalBytes;
      ownedCompose().rustRssBytes = owned.rustRssBytes;
      ownedCompose().boundaryBytes = owned.boundaryBytes;
      ownedCompose().fallbackReason = '';
      ownedCompose().factCanonicalKeyChars = owned.canonicalBytes;
      recordGraphDataMovement('nativeBoundary');
      recordGraphDataMovement('hashed');
      rememberSessionFactDigestAnchor({
        facts: Object.freeze([...facts]),
        sortedEntries: Object.freeze([]),
        digest: owned.digest,
      });
      return owned.digest;
    }
    ownedCompose().factDigestMode = 'fallback';
    ownedCompose().fallbackReason = owned.reason;
    ownedCompose().boundaryBytes = owned.boundaryBytes;
  }
  const keys = factCanonicalKeys(sources, nativeFactCanonicalizer(ports));
  const uniqueKeys = new Set(keys).size === keys.length;
  const indexByFact = new Map(facts.map((fact, index) => [fact, index]));
  let sortedEntries: { fact: GraphWorkspaceFact; key: string; index: number }[];
  if (previous && previous.sortedEntries.length > 0 && uniqueKeys) {
    const kept = previous.sortedEntries.flatMap((entry) => {
      const index = indexByFact.get(entry.fact);
      return index === undefined ? [] : [{ fact: entry.fact, key: entry.key, index }];
    });
    const keptFacts = new Set(kept.map((entry) => entry.fact));
    const added = facts.flatMap((fact, index) =>
      keptFacts.has(fact) ? [] : [{ fact, key: keys[index] ?? semanticFactCanonical(fact), index }]
    );
    added.sort((left, right) => left.key.localeCompare(right.key) || left.index - right.index);
    sortedEntries = mergeSortedFactDigestEntries(kept, added);
  } else {
    sortedEntries = facts
      .map((fact, index) => ({ fact, key: keys[index] ?? semanticFactCanonical(fact), index }))
      .sort((left, right) => left.key.localeCompare(right.key) || left.index - right.index);
  }
  const digest = await streamSortedCanonicalKeys(sortedEntries, ports);
  recordGraphDataMovement('sorted');
  let canonicalKeyChars = 0;
  let codeUnitInversions = 0;
  let nonAsciiKeys = 0;
  const profileCanonicalOrder = process.env.WORKSPAI_GRAPH_PROFILE === '1';
  for (let index = 0; index < sortedEntries.length; index += 1) {
    const key = sortedEntries[index]?.key ?? '';
    canonicalKeyChars += key.length;
    if (!profileCanonicalOrder) continue;
    if (index > 0 && (sortedEntries[index - 1]?.key ?? '') > key) codeUnitInversions += 1;
    for (let charIndex = 0; charIndex < key.length; charIndex += 1) {
      const code = key.charCodeAt(charIndex);
      if (code > 127) {
        nonAsciiKeys += 1;
        break;
      }
    }
  }
  ownedCompose().factCanonicalKeyChars = canonicalKeyChars;
  ownedCompose().factCodeUnitInversions = codeUnitInversions;
  ownedCompose().factNonAsciiKeys = nonAsciiKeys;
  rememberSessionFactDigestAnchor({
    facts: Object.freeze([...facts]),
    sortedEntries: Object.freeze(sortedEntries),
    digest,
  });
  return digest;
}

function deepFreeze<T>(input: T): Readonly<T> {
  const pending: object[] = [];
  const visited = new Set<object>();
  if (typeof input === 'object' && input !== null) pending.push(input);
  while (pending.length > 0) {
    const value = pending.pop();
    if (!value || visited.has(value)) continue;
    visited.add(value);
    // TypedArrays/DataViews cannot be Object.freeze'd (throws). Treat opaque
    // transport payloads (e.g. nativeCompactBatch.bytes) as leaf bytes.
    if (ArrayBuffer.isView(value)) continue;
    if (Object.isFrozen(value) && isGraphFactAdmitted(value)) continue;
    for (const child of Object.values(value)) {
      if (typeof child === 'object' && child !== null) pending.push(child);
    }
    Object.freeze(value);
    markGraphFactAdmitted(value);
  }
  return input;
}

function rememberSnapshotFactCanonicals(
  sources: readonly GraphCompositionSource[],
  keys: readonly string[]
): void {
  let offset = 0;
  for (const source of sources) {
    if (!admittedCompositionSnapshots.has(source)) {
      offset += source.batch.facts.length;
      continue;
    }
    const next = offset + source.batch.facts.length;
    snapshotFactCanonicalKeys.set(source, keys.slice(offset, next));
    offset = next;
  }
}

function nativeFactCanonicalizer(
  ports: GraphExecutionPorts
): ((bytes: Uint8Array) => readonly string[] | undefined) | undefined {
  // Measured on pnpm: digest-identical to TypeScript, but not faster, because the
  // canonical strings still have to return to JavaScript for localeCompare.
  // The kernel stays opt-in until it can hash without that round trip.
  if (process.env.WORKSPAI_GRAPH_FACT_KERNEL !== '1') return undefined;
  const canonicalize = ports.native?.canonicalizeFactBatch;
  const native = ports.native;
  if (!canonicalize || !native) return undefined;
  return (bytes) => {
    try {
      const result = canonicalize.call(native, bytes);
      return result.status === 'complete' ? result.canonical : undefined;
    } catch {
      return undefined;
    }
  };
}

function factCanonicalKeys(
  sources: readonly GraphCompositionSource[],
  canonicalizeNative?: (bytes: Uint8Array) => readonly string[] | undefined
): string[] {
  const cached: string[] = [];
  let complete = true;
  for (const source of sources) {
    const stored = snapshotFactCanonicalKeys.get(source);
    if (!stored || stored.length !== source.batch.facts.length) {
      complete = false;
      break;
    }
    // Argument spread overflows once one provider batch is larger than the engine limit.
    for (const key of stored) cached.push(key);
  }
  if (complete) return cached;
  const facts = sources.flatMap((source) => source.batch.facts);
  const keys = canonicalizeNative
    ? [...canonicalFactKeysFromNative(facts, canonicalizeNative, semanticFactCanonical)]
    : facts.map(semanticFactCanonical);
  if (canonicalizeNative) {
    for (let index = 0; index < facts.length; index += 1) {
      const fact = facts[index];
      const key = keys[index];
      if (fact && key) rememberAdmittedFactCanonical(fact, key);
    }
  }
  rememberSnapshotFactCanonicals(sources, keys);
  return keys;
}

function admitCompositionSources(
  sources: readonly GraphCompositionSource[],
  ports?: GraphExecutionPorts
): GraphValidationResult<readonly GraphCompositionSource[]> {
  const admittedSources: GraphCompositionSource[] = [];
  const admissionIssues: GraphValidationIssue[] = [];
  const admitOptions = ports?.native?.admitCompactBatch
    ? {
        admitCompactBatch: (packed: Uint8Array) => ports.native!.admitCompactBatch!(packed),
      }
    : undefined;
  for (const [index, source] of sources.entries()) {
    const canonical = canonicalizeCompositionCompactSource(source);
    if (!canonical.accepted) {
      admissionIssues.push(
        issue(
          'GRAPH_COMPOSITION_NATIVE_COMPACT_CONFLICT',
          `/sources/${index}/nativeCompactBatch`,
          canonical.reason
        )
      );
      continue;
    }
    const owned = canonical.source;
    if (admittedCompositionSnapshots.has(owned)) {
      if (trustedCompositionSnapshotIntact(owned)) {
        admittedSources.push(owned);
        continue;
      }
      // TypedArray payloads remain mutable after deepFreeze; revoke stale trust.
      revokeTrustedCompositionSnapshot(owned);
    }
    if (
      !owned.batch.nativeCompactBatch &&
      owned.batch.facts.length > 0 &&
      owned.batch.facts.every((fact) => isGraphFactAdmitted(fact))
    ) {
      try {
        admittedSources.push(adoptFrozenGraphCompositionSource(owned));
      } catch {
        admissionIssues.push(
          issue(
            'GRAPH_COMPOSITION_SOURCE_NOT_SNAPSHOTTABLE',
            `/sources/${index}`,
            'Admitted provider output could not be detached into an immutable snapshot.'
          )
        );
      }
      continue;
    }
    recordGraphDataMovement('schemaWalked', owned.batch.facts.length);
    // Admit the batch-owned compact payload only — never a top-level bypass.
    const admission = admitGraphProviderOutput(owned.manifest, owned.batch, admitOptions);
    if (!admission.accepted) {
      admissionIssues.push(
        ...admission.issues.map((item) => ({ ...item, path: `/sources/${index}${item.path}` }))
      );
      continue;
    }
    try {
      admittedSources.push(
        snapshotAdmittedGraphCompositionSource({
          manifest: admission.manifest,
          batch: admission.batch,
        })
      );
    } catch {
      admissionIssues.push(
        issue(
          'GRAPH_COMPOSITION_SOURCE_NOT_SNAPSHOTTABLE',
          `/sources/${index}`,
          'Admitted provider output could not be detached into an immutable snapshot.'
        )
      );
    }
  }
  return admissionIssues.length > 0
    ? { accepted: false, issues: admissionIssues }
    : { accepted: true, value: Object.freeze(admittedSources), issues: [] };
}

async function computeSemanticDigestBundle(
  sources: readonly GraphCompositionSource[],
  ontology: GraphOntologyProfile,
  policy: GraphCompositionRequest['policy'],
  ports: GraphExecutionPorts,
  factSetOverride?: WisDigestReference,
  nativeInput: GraphNativeInputConfiguration = GRAPH_NATIVE_INPUT_DISABLED
) {
  return {
    ontology: await digest(ontology, ports),
    proofPolicies: await digest(
      ontology.relations.map((relation) => relation.proofPolicy),
      ports
    ),
    inputs: await digestSortedValues(
      sources.flatMap((source) => source.batch.inputs),
      ports
    ),
    facts: factSetOverride ?? (await digestFactSet(sources, ports, nativeInput)),
    providers: await digestSortedValues(
      sources.map((source) => source.manifest),
      ports
    ),
    extractors: await digestSortedValues(
      sources.map((source) =>
        Object.freeze({
          id: source.manifest.id,
          version: source.manifest.version,
          contractVersions: source.manifest.contractVersions,
        })
      ),
      ports
    ),
    compositionPolicy: await digest(policy, ports),
    redaction: await digestSortedValues(
      sources.map((source) => source.batch.redaction),
      ports
    ),
    scope: await digestSortedValues(
      sources.map((source) => source.batch.scope),
      ports
    ),
    coverage: await digestSortedValues(
      sources.flatMap((source) => source.batch.coverage),
      ports
    ),
    unknownZones: await digestSortedValues(
      sources.flatMap((source) => source.batch.unknownZones),
      ports
    ),
    unsupportedZones: await digestSortedValues(
      sources.flatMap((source) => source.batch.unsupportedZones),
      ports
    ),
    ordering: await digest(GRAPH_COMPOSITION_ORDERING_RULES, ports),
  };
}

function semanticReceiptFromBundle(
  architectureEpoch: string,
  bundle: Awaited<ReturnType<typeof computeSemanticDigestBundle>>
): GraphCompositionSemanticReceipt {
  return Object.freeze({
    schema: GRAPH_COMPOSITION_RECEIPT_SCHEMA,
    graphSchema: GRAPH_CANONICAL_GRAPH_CONTRACT,
    architectureEpoch,
    ontologySetDigest: bundle.ontology,
    proofPolicySetDigest: bundle.proofPolicies,
    inputsDigest: bundle.inputs,
    factSetDigest: bundle.facts,
    providerSetDigest: bundle.providers,
    extractorSetDigest: bundle.extractors,
    compositionPolicyDigest: bundle.compositionPolicy,
    redactionPolicyDigest: bundle.redaction,
    scopeDigest: bundle.scope,
    coverageDigest: bundle.coverage,
    unknownZoneDigest: bundle.unknownZones,
    unsupportedZoneDigest: bundle.unsupportedZones,
    orderingRuleDigest: bundle.ordering,
    orderingRuleId: GRAPH_COMPOSITION_ORDERING_RULES.id,
  });
}

export async function compositionQualityDigestMatches(
  quality: GraphQualityReport,
  expected: WisDigestReference,
  ports: GraphExecutionPorts
): Promise<boolean> {
  const actual = await digest(
    {
      integrity: quality.integrity,
      coverage: quality.coverage,
      proofStates: quality.proofStates,
      unknownZones: quality.unknownZones,
      unsupportedZones: quality.unsupportedZones,
      staleZones: quality.staleZones,
      conflicts: quality.conflicts,
      orphans: quality.orphans,
      providerFailures: quality.providerFailures,
    },
    ports
  );
  return actual.algorithm === expected.algorithm && actual.value === expected.value;
}

export async function computeGraphCompositionSemanticReceipt(
  request: Pick<GraphCompositionRequest, 'ontology' | 'sources' | 'policy'>,
  ports: GraphExecutionPorts
): Promise<GraphValidationResult<GraphCompositionSemanticReceipt>> {
  return runWithOwnedComposeMeasurement(() =>
    runWithComposeCanonicalIntern(() =>
      computeGraphCompositionSemanticReceiptWithIntern(request, ports)
    )
  );
}

/**
 * Recomputes every receipt field except the fact-set digest. The fact-set
 * digest may be reused only when the caller proves the current facts are the
 * same admitted frozen objects that bound the previous receipt. That is
 * session-owned snapshot identity, not caller-object caching.
 */
export async function sessionOwnedCompositionReceiptStillBinds(
  request: Pick<GraphCompositionRequest, 'ontology' | 'sources' | 'policy'>,
  previousSources: readonly GraphCompositionSource[],
  previous: GraphCompositionSemanticReceipt,
  ports: GraphExecutionPorts
): Promise<boolean> {
  if (!compositionSourcesAreIdenticalFacts(request.sources, previousSources)) return false;
  return runWithOwnedComposeMeasurement(() =>
    runWithComposeCanonicalIntern(async () => {
      ports.cancellation.throwIfAborted();
      const ontology = validateGraphOntologyProfile(request.ontology);
      if (!ontology.accepted) return false;
      const admitted = admitCompositionSources(request.sources, ports);
      if (!admitted.accepted) return false;
      seedAdmittedFacts(admitted.value);
      const bundle = await computeSemanticDigestBundle(
        admitted.value,
        request.ontology,
        request.policy,
        ports,
        previous.factSetDigest
      );
      return compositionSemanticReceiptsEqual(
        semanticReceiptFromBundle(request.policy.architectureEpoch, bundle),
        previous
      );
    })
  );
}

async function computeGraphCompositionSemanticReceiptWithIntern(
  request: Pick<GraphCompositionRequest, 'ontology' | 'sources' | 'policy'>,
  ports: GraphExecutionPorts
): Promise<GraphValidationResult<GraphCompositionSemanticReceipt>> {
  ports.cancellation.throwIfAborted();
  const ontology = validateGraphOntologyProfile(request.ontology);
  if (!ontology.accepted) return { accepted: false, issues: ontology.issues };
  const admitted = admitCompositionSources(request.sources, ports);
  if (!admitted.accepted) return admitted;
  seedAdmittedFacts(admitted.value);
  const bundle = await computeSemanticDigestBundle(
    admitted.value,
    request.ontology,
    request.policy,
    ports
  );
  return {
    accepted: true,
    value: semanticReceiptFromBundle(request.policy.architectureEpoch, bundle),
    issues: [],
  };
}

function aggregateCoverage(
  sources: readonly GraphCompositionSource[]
): readonly { dimension: string; observed: number; expected?: number }[] {
  const dimensions = new Map<
    string,
    { observed: number; expected: number; hasUnknownExpected: boolean }
  >();
  for (const entry of sources.flatMap((source) => source.batch.coverage)) {
    const aggregate = dimensions.get(entry.dimension) ?? {
      observed: 0,
      expected: 0,
      hasUnknownExpected: false,
    };
    aggregate.observed += entry.observed;
    if (entry.expected === undefined) aggregate.hasUnknownExpected = true;
    else aggregate.expected += entry.expected;
    dimensions.set(entry.dimension, aggregate);
  }
  return Object.freeze(
    [...dimensions.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([dimension, aggregate]) => ({
        dimension,
        observed: aggregate.observed,
        ...(!aggregate.hasUnknownExpected ? { expected: aggregate.expected } : {}),
      }))
  );
}

/**
 * Merge wire partition coverage (observed facts) with receipt source coverage
 * (expected units). Stream receipts often publish observed=0 placeholders that
 * must not dominate quality once partitions have been admitted on the wire.
 */
function mergePartitionAndReceiptCoverage(
  partitionCoverage: ReturnType<typeof aggregateCoverage>,
  receiptCoverage: ReturnType<typeof aggregateCoverage>
): ReturnType<typeof aggregateCoverage> {
  const byDimension = new Map<
    string,
    { observed: number; expected?: number; hasExpected: boolean }
  >();
  for (const entry of receiptCoverage) {
    byDimension.set(entry.dimension, {
      observed: entry.observed,
      expected: entry.expected,
      hasExpected: entry.expected !== undefined,
    });
  }
  for (const entry of partitionCoverage) {
    const current = byDimension.get(entry.dimension);
    if (!current) {
      byDimension.set(entry.dimension, {
        observed: entry.observed,
        expected: entry.expected,
        hasExpected: entry.expected !== undefined,
      });
      continue;
    }
    // Prefer non-placeholder observed from wire partitions.
    if (entry.observed > 0 || current.observed === 0) {
      current.observed = entry.observed;
    }
    if (
      entry.expected !== undefined &&
      (!current.hasExpected || (current.expected === 0 && entry.expected > 0))
    ) {
      current.expected = entry.expected;
      current.hasExpected = true;
    }
  }
  return Object.freeze(
    [...byDimension.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([dimension, aggregate]) => ({
        dimension,
        observed: aggregate.observed,
        ...(aggregate.hasExpected ? { expected: aggregate.expected } : {}),
      }))
  );
}

function projectedFreshness(
  freshness: GraphWorkspaceFact['freshness']
): GraphWorkspaceFact['freshness'] {
  if (freshness.validUntil === undefined && freshness.renewal === undefined) {
    const keys = Object.keys(freshness);
    if (keys.length === 1 && keys[0] === 'status') return freshness;
  }
  return {
    status: freshness.status,
    ...(freshness.renewal ? { renewal: freshness.renewal } : {}),
  };
}

function semanticFact(fact: GraphWorkspaceFact): unknown {
  return {
    factId: fact.factId,
    factType: fact.factType,
    subject: fact.subject,
    predicate: fact.predicate,
    object: fact.object,
    scope: fact.scope,
    evidence: fact.evidence,
    provenance: fact.provenance,
    derivation: fact.derivation,
    authority: fact.authority,
    confidence: fact.confidence,
    freshness: projectedFreshness(fact.freshness),
    truthLifecycle: fact.truthLifecycle,
    inputDigest: fact.inputDigest,
    unknownZones: fact.unknownZones,
    ...(fact.extensions ? { extensions: fact.extensions } : {}),
  };
}

function internedCanonical(value: unknown, signature: string): string {
  const intern = composeCanonicalIntern.getStore();
  const cached = intern?.bySignature.get(signature);
  if (cached !== undefined) return cached;
  const text = canonical(value);
  intern?.bySignature.set(signature, text);
  return text;
}

function evidenceListSignature(evidence: readonly object[]): string | undefined {
  let signature = `ev:${evidence.length}`;
  for (const item of evidence) {
    const record = item as {
      id?: unknown;
      sourceKind?: unknown;
      relativeLocator?: unknown;
      digest?: { algorithm?: unknown; value?: unknown };
    };
    const keys = Object.keys(item);
    if (
      keys.length !== 4 ||
      typeof record.id !== 'string' ||
      typeof record.sourceKind !== 'string' ||
      typeof record.relativeLocator !== 'string' ||
      !record.digest ||
      typeof record.digest !== 'object'
    ) {
      return undefined;
    }
    const digestKeys = Object.keys(record.digest);
    if (
      digestKeys.length !== 2 ||
      typeof record.digest.algorithm !== 'string' ||
      typeof record.digest.value !== 'string'
    ) {
      return undefined;
    }
    signature += `\0${record.id}\0${record.sourceKind}\0${record.relativeLocator}\0${record.digest.algorithm}\0${record.digest.value}`;
  }
  return signature;
}

function repeatedStructureSignature(key: string, value: unknown): string | undefined {
  if (
    key === 'evidence' &&
    Array.isArray(value) &&
    value.every((item) => item && typeof item === 'object')
  ) {
    return evidenceListSignature(value);
  }
  if (!value || typeof value !== 'object') return undefined;
  if (key === 'unknownZones' && Array.isArray(value) && value.length === 0) return 'uz';
  const keys = Object.keys(value);
  if (key === 'freshness') {
    const freshness = value as { status?: unknown; renewal?: unknown };
    if (keys.length === 1 && keys[0] === 'status' && typeof freshness.status === 'string') {
      return `fr\0${freshness.status}`;
    }
    if (
      keys.length === 2 &&
      typeof freshness.status === 'string' &&
      typeof freshness.renewal === 'string' &&
      keys.includes('status') &&
      keys.includes('renewal')
    ) {
      return `fr\0${freshness.status}\0${freshness.renewal}`;
    }
    return undefined;
  }
  if (key === 'truthLifecycle') {
    const lifecycle = value as { invalidatedBy?: unknown };
    if (
      keys.length !== 1 ||
      keys[0] !== 'invalidatedBy' ||
      !Array.isArray(lifecycle.invalidatedBy)
    ) {
      return undefined;
    }
    if (!lifecycle.invalidatedBy.every((item) => typeof item === 'string')) return undefined;
    return `lc\0${lifecycle.invalidatedBy.join('\0')}`;
  }
  if (key === 'provenance') {
    const provenance = value as { id?: unknown; version?: unknown };
    if (
      keys.length === 2 &&
      typeof provenance.id === 'string' &&
      typeof provenance.version === 'string' &&
      keys.includes('id') &&
      keys.includes('version')
    ) {
      return `pv\0${provenance.id}\0${provenance.version}`;
    }
  }
  return undefined;
}

function directEntityCanonical(value: object): string | undefined {
  const entity = value as {
    id?: unknown;
    identityScheme?: unknown;
    kind?: unknown;
    scope?: unknown;
    aliases?: unknown;
  };
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    typeof entity.id !== 'string' ||
    typeof entity.kind !== 'string' ||
    !entity.identityScheme ||
    typeof entity.identityScheme !== 'object' ||
    !entity.scope ||
    typeof entity.scope !== 'object'
  ) {
    return undefined;
  }
  return `{"id":${JSON.stringify(entity.id)},"identityScheme":${canonical(entity.identityScheme)},"kind":${JSON.stringify(entity.kind)},"scope":${canonical(entity.scope)}}`;
}

function directExtensionCanonical(value: object): string | undefined {
  const record = value as { symbolName?: unknown };
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === 'symbolName' && typeof record.symbolName === 'string') {
    return `{"symbolName":${JSON.stringify(record.symbolName)}}`;
  }
  return undefined;
}

function canonicalFactField(key: string, value: unknown): string {
  if (
    (key === 'subject' || key === 'object') &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const entity = directEntityCanonical(value);
    if (entity) return entity;
  }
  if (key === 'extensions' && value && typeof value === 'object' && !Array.isArray(value)) {
    const extension = directExtensionCanonical(value);
    if (extension) return extension;
  }
  const signature = repeatedStructureSignature(key, value);
  return signature ? internedCanonical(value, signature) : canonical(value);
}

export function semanticFactCanonical(fact: GraphWorkspaceFact): string {
  const owned = admittedFactCanonicalOf(fact);
  if (owned !== undefined) return owned;
  const intern = composeCanonicalIntern.getStore();
  const cached = intern?.facts.get(fact);
  if (cached !== undefined) return cached;
  const projected = semanticFact(fact) as Record<string, unknown>;
  const value = `{${Object.keys(projected)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalFactField(key, projected[key])}`)
    .join(',')}}`;
  if (intern && intern.admitted.has(fact)) intern.facts.set(fact, value);
  rememberAdmittedFactCanonical(fact, value);
  return value;
}

function mergeEntityAliases(entities: readonly GraphEntityReference[]): {
  readonly nodes: readonly GraphEntityReference[];
  readonly invalidIds: ReadonlySet<string>;
  readonly resolvedIds: ReadonlyMap<string, string>;
  readonly unresolved: readonly { readonly id: string; readonly candidates: readonly string[] }[];
} {
  const byId = new Map<string, GraphEntityReference[]>();
  for (const entity of entities) {
    const entries = byId.get(entity.id) ?? [];
    entries.push(entity);
    byId.set(entity.id, entries);
  }

  const invalidIds = new Set<string>();
  const unresolved: { id: string; candidates: readonly string[] }[] = [];
  const canonicalById = new Map<string, GraphEntityReference>();
  for (const id of [...byId.keys()].sort()) {
    const variants = byId.get(id) ?? [];
    const signatures = sortUnique(variants.map(entitySignature));
    if (signatures.length !== 1) {
      invalidIds.add(id);
      unresolved.push({
        id: `unresolved:identity:${id}`,
        candidates: variants.map(
          (variant, index) => `candidate:${variant.id}:${variant.kind}:${index + 1}`
        ),
      });
      continue;
    }
    const first = variants[0];
    if (!first) continue;
    const aliasReasons = new Map<string, GraphEntityAlias>();
    for (const variant of variants) {
      for (const alias of variant.aliases ?? []) {
        const previous = aliasReasons.get(alias.id);
        if (previous && previous.reason !== alias.reason) {
          invalidIds.add(id);
          unresolved.push({
            id: `unresolved:alias:${id}:${alias.id}`,
            candidates: sortUnique([previous.reason, alias.reason]),
          });
        } else aliasReasons.set(alias.id, alias);
      }
    }
    if (invalidIds.has(id)) continue;
    const aliases = [...aliasReasons.values()].sort((left, right) =>
      left.id.localeCompare(right.id)
    );
    canonicalById.set(
      id,
      Object.freeze({
        id: first.id,
        identityScheme: first.identityScheme,
        kind: first.kind,
        scope: first.scope,
        ...(aliases.length > 0 ? { aliases: Object.freeze(aliases) } : {}),
      })
    );
  }

  const aliasOwners = new Map<string, Set<string>>();
  for (const node of canonicalById.values()) {
    for (const alias of node.aliases ?? []) {
      const owners = aliasOwners.get(alias.id) ?? new Set<string>();
      owners.add(node.id);
      aliasOwners.set(alias.id, owners);
    }
  }
  for (const [alias, owners] of aliasOwners) {
    if (owners.size <= 1) continue;
    for (const owner of owners) invalidIds.add(owner);
    if (canonicalById.has(alias)) invalidIds.add(alias);
    unresolved.push({
      id: `unresolved:alias-owner:${alias}`,
      candidates: sortUnique([...owners]),
    });
  }

  const resolvedIds = new Map<string, string>();
  for (const start of canonicalById.keys()) {
    if (invalidIds.has(start)) continue;
    const chain: string[] = [];
    const active = new Set<string>();
    let current = start;
    let failed = false;
    while (true) {
      if (active.has(current)) {
        const cycle = [...active];
        for (const member of cycle) invalidIds.add(member);
        unresolved.push({
          id: `unresolved:alias-cycle:${sortUnique(cycle).join(':')}`,
          candidates: sortUnique(cycle),
        });
        failed = true;
        break;
      }
      active.add(current);
      chain.push(current);
      const owners = aliasOwners.get(current);
      const owner = owners?.size === 1 ? [...owners][0] : undefined;
      if (!owner || invalidIds.has(owner)) break;
      const currentEntity = canonicalById.get(current);
      const ownerEntity = canonicalById.get(owner);
      if (
        currentEntity &&
        ownerEntity &&
        (currentEntity.kind !== ownerEntity.kind ||
          scopeKey(currentEntity) !== scopeKey(ownerEntity))
      ) {
        invalidIds.add(current);
        invalidIds.add(owner);
        unresolved.push({
          id: `unresolved:alias-semantics:${current}:${owner}`,
          candidates: sortUnique([current, owner]),
        });
        failed = true;
        break;
      }
      current = owner;
    }
    if (!failed && !invalidIds.has(current)) {
      for (const member of chain) resolvedIds.set(member, current);
    }
  }

  const membersByRoot = new Map<string, string[]>();
  for (const [id, root] of resolvedIds) {
    if (invalidIds.has(id) || invalidIds.has(root)) continue;
    const members = membersByRoot.get(root) ?? [];
    members.push(id);
    membersByRoot.set(root, members);
  }
  const nodes: GraphEntityReference[] = [];
  for (const [root, members] of [...membersByRoot.entries()].sort(([left], [right]) =>
    left.localeCompare(right)
  )) {
    const rootEntity = canonicalById.get(root);
    if (!rootEntity) continue;
    const aliases = new Map<string, GraphEntityAlias>();
    for (const member of members) {
      const memberEntity = canonicalById.get(member);
      if (!memberEntity) continue;
      if (member !== root) aliases.set(member, { id: member, reason: 'canonicalization' });
      for (const alias of memberEntity.aliases ?? []) {
        if (alias.id !== root) aliases.set(alias.id, alias);
      }
    }
    const aliasList =
      aliases.size > 0
        ? Object.freeze(
            [...aliases.values()].sort((left, right) => left.id.localeCompare(right.id))
          )
        : undefined;
    const internKey = `${root}\0${rootEntity.kind}\0${scopeKey(rootEntity)}\0${(aliasList ?? [])
      .map((alias) => `${alias.id}:${alias.reason}`)
      .join(',')}`;
    const interned = internedCompositionNode(internKey);
    if (interned) {
      nodes.push(interned);
      continue;
    }
    const node = Object.freeze({
      id: root,
      identityScheme: rootEntity.identityScheme,
      kind: rootEntity.kind,
      scope: rootEntity.scope,
      ...(aliasList ? { aliases: aliasList } : {}),
    });
    rememberInternedCompositionNode(internKey, node);
    nodes.push(node);
  }

  return {
    nodes: Object.freeze(nodes),
    invalidIds,
    resolvedIds,
    unresolved: Object.freeze(unresolved.sort((left, right) => left.id.localeCompare(right.id))),
  };
}

function collectCompositionRecords(request: GraphCompositionRequest): FactRecord[] {
  const records: FactRecord[] = [];
  for (const source of [...request.sources].sort((left, right) => {
    const leftKey = `${left.manifest.id}\u0000${left.manifest.version}\u0000${left.batch.batchId}`;
    const rightKey = `${right.manifest.id}\u0000${right.manifest.version}\u0000${right.batch.batchId}`;
    return leftKey.localeCompare(rightKey);
  })) {
    for (const fact of [...source.batch.facts].sort((left, right) =>
      left.factId.localeCompare(right.factId)
    )) {
      records.push({ fact });
    }
  }
  return records;
}

function identityFromFreeze(
  freeze: GraphCompositionIdentityFreeze
): ReturnType<typeof mergeEntityAliases> {
  return {
    nodes: freeze.nodes,
    invalidIds: new Set(freeze.invalidIds),
    resolvedIds: new Map(freeze.resolvedIds),
    unresolved: freeze.unresolved,
  };
}

export function freezeGraphCompositionIdentity(
  request: GraphCompositionRequest
): GraphCompositionIdentityFreeze {
  const records = collectCompositionRecords(request);
  const entityResult = mergeEntityAliases(
    records.flatMap(({ fact }) => [
      fact.subject,
      ...('identityScheme' in fact.object ? [fact.object] : []),
    ])
  );
  return {
    nodes: entityResult.nodes,
    resolvedIds: Object.freeze(
      [...entityResult.resolvedIds.entries()].sort(([left], [right]) => left.localeCompare(right))
    ),
    invalidIds: Object.freeze(
      [...entityResult.invalidIds].sort((left, right) => left.localeCompare(right))
    ),
    unresolved: entityResult.unresolved,
  };
}

export function compositionFactOrder(
  request: GraphCompositionRequest
): ReadonlyMap<string, number> {
  const order = new Map<string, number>();
  let index = 0;
  for (const record of collectCompositionRecords(request)) {
    if (!order.has(record.fact.factId)) {
      order.set(record.fact.factId, index);
      index += 1;
    }
  }
  return order;
}

const MAX_PREPARED_FACT_DELTA = 4_096;

function semanticFactsEqual(left: GraphWorkspaceFact, right: GraphWorkspaceFact): boolean {
  const projectedLeft = canonicalizeGraphValue(semanticFact(left));
  const projectedRight = canonicalizeGraphValue(semanticFact(right));
  return (
    projectedLeft.accepted &&
    projectedRight.accepted &&
    projectedLeft.value === projectedRight.value
  );
}

function sameEntityIdentity(left: GraphEntityReference, right: GraphEntityReference): boolean {
  return (
    left.kind === right.kind &&
    left.identityScheme === right.identityScheme &&
    canonical(left.scope) === canonical(right.scope)
  );
}

/**
 * Rebuilds worker preparation from the session's previous preparation when only
 * a bounded set of fact objects changed and entity aliasing is unchanged.
 * Returns undefined whenever that proof is incomplete; the caller then runs the
 * full composition task. The canonical digest still comes from the same edge
 * and node material as a full preparation.
 */
function tryPatchPreparedComposition(
  request: GraphCompositionRequest
): PreparedComposition | undefined {
  const anchor = lastSessionCompositionAnchor();
  const prepared = lastCompositionPreparation();
  if (
    !anchor ||
    !prepared ||
    anchor.lineageDigest.length === 0 ||
    anchor.extractionEnvironmentDigest.length === 0
  ) {
    return undefined;
  }
  const previousSources = anchor.sources;
  if (prepared.unresolved.length > 0 || prepared.diagnostics.length > 0) {
    return undefined;
  }
  if (prepared.nodes.some((node) => (node.aliases?.length ?? 0) > 0)) {
    return undefined;
  }

  const previousById = new Map<string, GraphWorkspaceFact>();
  for (const source of previousSources) {
    for (const fact of source.batch.facts) {
      if (previousById.has(fact.factId)) return undefined;
      previousById.set(fact.factId, fact);
    }
  }
  const currentFacts: GraphWorkspaceFact[] = [];
  const currentIds = new Set<string>();
  for (const source of request.sources) {
    for (const fact of source.batch.facts) {
      if (currentIds.has(fact.factId)) return undefined;
      currentFacts.push(fact);
      currentIds.add(fact.factId);
    }
  }
  const added: GraphWorkspaceFact[] = [];
  for (const fact of currentFacts) {
    const prior = previousById.get(fact.factId);
    if (!prior) {
      added.push(fact);
      continue;
    }
    if (prior === fact) continue;
    if (!semanticFactsEqual(prior, fact)) {
      return undefined;
    }
  }
  const removedIds: string[] = [];
  for (const id of previousById.keys()) {
    if (!currentIds.has(id)) removedIds.push(id);
  }
  if (added.length === 0 && removedIds.length === 0) {
    return prepared;
  }
  if (added.length > MAX_PREPARED_FACT_DELTA || removedIds.length > MAX_PREPARED_FACT_DELTA) {
    return undefined;
  }
  for (const fact of added) {
    if (!('identityScheme' in fact.object)) {
      return undefined;
    }
    if ((fact.subject.aliases?.length ?? 0) > 0 || (fact.object.aliases?.length ?? 0) > 0) {
      return undefined;
    }
  }

  const factKey = new Map<string, string>();
  for (const candidate of prepared.candidates) {
    for (const fact of candidate.facts) factKey.set(fact.factId, candidate.key);
  }
  for (const id of removedIds) {
    if (!factKey.has(id)) {
      return undefined;
    }
  }

  const nodeById = new Map(prepared.nodes.map((node) => [node.id, node]));
  const relations = new Map(
    request.ontology.relations.map((relation) => [relation.kind, relation])
  );
  const dirty = new Set<string>();
  for (const id of removedIds) {
    const key = factKey.get(id);
    if (key) dirty.add(key);
  }
  const extraNodes: GraphEntityReference[] = [];
  const extraIds = new Set<string>();
  for (const fact of added) {
    if (!('identityScheme' in fact.object)) return undefined;
    for (const entity of [fact.subject, fact.object]) {
      const existing = nodeById.get(entity.id);
      if (!existing) {
        if (extraIds.has(entity.id)) continue;
        extraIds.add(entity.id);
        extraNodes.push(
          Object.freeze({
            id: entity.id,
            identityScheme: entity.identityScheme,
            kind: entity.kind,
            scope: entity.scope,
          })
        );
        continue;
      }
      if (!sameEntityIdentity(existing, entity)) {
        return undefined;
      }
    }
    const key = `${fact.subject.id}|${fact.predicate}|${fact.object.id}`;
    if (!relations.has(fact.predicate)) {
      return undefined;
    }
    dirty.add(key);
  }

  const referenced = new Set<string>();
  for (const fact of currentFacts) {
    referenced.add(fact.subject.id);
    if ('identityScheme' in fact.object) referenced.add(fact.object.id);
  }
  const nodes = Object.freeze(
    [...prepared.nodes.filter((node) => referenced.has(node.id)), ...extraNodes].sort(
      (left, right) => left.id.localeCompare(right.id)
    )
  );
  const included = new Set<string>();
  for (const fact of currentFacts) {
    if (!('identityScheme' in fact.object)) continue;
    const key = `${fact.subject.id}|${fact.predicate}|${fact.object.id}`;
    if (dirty.has(key)) included.add(fact.factId);
  }
  const rebuilt =
    included.size === 0
      ? undefined
      : executeGraphReferenceCompositionTask(
          {
            ...request,
            identityFreeze: {
              nodes,
              resolvedIds: Object.freeze(nodes.map((node) => [node.id, node.id] as const)),
              invalidIds: Object.freeze([]),
              unresolved: Object.freeze([]),
            },
          },
          { includedFactIds: included }
        );
  if (rebuilt && (rebuilt.unresolved.length > 0 || rebuilt.diagnostics.length > 0)) {
    return undefined;
  }
  if (rebuilt?.nodes.some((node) => (node.aliases?.length ?? 0) > 0)) {
    return undefined;
  }

  const keptCandidates = prepared.candidates.filter((candidate) => !dirty.has(candidate.key));
  const keptDecisions = prepared.decisions.filter(
    (decision) => !dirty.has(decision.edgeKey) && decision.factIds.every((id) => currentIds.has(id))
  );
  return {
    nodes: rebuilt?.nodes ?? nodes,
    candidates: Object.freeze(
      [...keptCandidates, ...(rebuilt?.candidates ?? [])].sort((left, right) =>
        left.key.localeCompare(right.key)
      )
    ),
    decisions: Object.freeze([...keptDecisions, ...(rebuilt?.decisions ?? [])]),
    diagnostics: Object.freeze([]),
    unresolved: Object.freeze([]),
  };
}

function digestRefEqual(left: WisDigestReference, right: WisDigestReference): boolean {
  return left.algorithm === right.algorithm && left.value === right.value;
}

function derivationLineageDigest(lineages: readonly GraphDerivationLineage[] | undefined): string {
  const ordered = [...(lineages ?? [])]
    .map((lineage) => ({
      factId: lineage.factId,
      derivation: lineage.derivation,
      evidenceRoots: [...lineage.evidenceRoots].sort((left, right) => left.localeCompare(right)),
      parentFactIds: [...lineage.parentFactIds].sort((left, right) => left.localeCompare(right)),
    }))
    .sort(
      (left, right) =>
        left.factId.localeCompare(right.factId) || left.derivation.localeCompare(right.derivation)
    );
  const canonicalized = canonicalizeGraphValue(ordered);
  return canonicalized.accepted ? canonicalized.value : '';
}

function indexAnchorFacts(
  sources: readonly GraphCompositionSource[]
): Map<string, GraphWorkspaceFact> | undefined {
  const byId = new Map<string, GraphWorkspaceFact>();
  for (const source of sources) {
    for (const fact of source.batch.facts) {
      if (byId.has(fact.factId)) return undefined;
      byId.set(fact.factId, fact);
    }
  }
  return byId;
}

function edgeFactsSemanticallyBound(
  factsById: ReadonlyMap<string, GraphWorkspaceFact>,
  candidateFacts: readonly FactRecord[]
): boolean {
  for (const record of candidateFacts) {
    const prior = factsById.get(record.fact.factId);
    if (!prior) return false;
    if (prior !== record.fact && !semanticFactsEqual(prior, record.fact)) return false;
  }
  return true;
}

function sameEdgeFactIds(
  edgeFacts: readonly string[],
  candidateFacts: readonly { readonly fact: { readonly factId: string } }[]
): boolean {
  if (edgeFacts.length !== candidateFacts.length) return false;
  const seen = new Set(edgeFacts);
  if (seen.size !== edgeFacts.length) return false;
  for (const record of candidateFacts) {
    if (!seen.delete(record.fact.factId)) return false;
  }
  return seen.size === 0;
}

export function executeGraphReferenceCompositionTask(
  request: GraphCompositionRequest,
  options?: { readonly includedFactIds?: ReadonlySet<string> }
): PreparedComposition {
  const relations = new Map(
    request.ontology.relations.map((relation) => [relation.kind, relation])
  );
  const entityFamilies = new Map(
    request.ontology.entities.map((entity) => [entity.kind, entity.family])
  );
  const collected = collectCompositionRecords(request);
  const includedFactIds = options?.includedFactIds;
  const records =
    includedFactIds && request.identityFreeze
      ? collected.filter((record) => includedFactIds.has(record.fact.factId))
      : collected;
  const entityResult = request.identityFreeze
    ? identityFromFreeze(request.identityFreeze)
    : mergeEntityAliases(
        records.flatMap(({ fact }) => [
          fact.subject,
          ...('identityScheme' in fact.object ? [fact.object] : []),
        ])
      );
  const candidates = new Map<
    string,
    {
      relation: GraphOntologyRelationDefinition;
      from: GraphEntityReference;
      to: GraphEntityReference;
      facts: FactRecord[];
    }
  >();
  const decisions: GraphCompositionDecision[] = [];
  const diagnostics: GraphDiagnostic[] = [];
  const nodesById = new Map(entityResult.nodes.map((node) => [node.id, node]));

  const factIdCounts = new Map<string, number>();
  for (const { fact } of records)
    factIdCounts.set(fact.factId, (factIdCounts.get(fact.factId) ?? 0) + 1);
  const reportedDuplicateFactIds = new Set<string>();

  for (const record of records) {
    const { fact } = record;
    const baseKey = `${fact.subject.id}|${fact.predicate}|${'identityScheme' in fact.object ? fact.object.id : 'literal'}`;
    if ((factIdCounts.get(fact.factId) ?? 0) > 1) {
      if (!reportedDuplicateFactIds.has(fact.factId)) {
        reportedDuplicateFactIds.add(fact.factId);
        decisions.push({
          edgeKey: `${baseKey}|duplicate:${fact.factId}`,
          state: 'unresolved',
          includedInGraph: false,
          factIds: [fact.factId],
          explanation: {
            code: 'GRAPH_FACT_ID_COLLISION',
            drivers: ['fact identity is not globally unique across admitted batches'],
          },
        });
      }
      continue;
    }
    if (!('identityScheme' in fact.object)) {
      decisions.push({
        edgeKey: baseKey,
        state: 'rejected',
        includedInGraph: false,
        factIds: [fact.factId],
        explanation: {
          code: 'GRAPH_LITERAL_FACT_NOT_EDGE',
          drivers: ['literal facts do not materialize entity-to-entity edges'],
        },
      });
      continue;
    }
    if (
      entityResult.invalidIds.has(fact.subject.id) ||
      entityResult.invalidIds.has(fact.object.id) ||
      !entityResult.resolvedIds.has(fact.subject.id) ||
      !entityResult.resolvedIds.has(fact.object.id)
    ) {
      decisions.push({
        edgeKey: baseKey,
        state: 'unresolved',
        includedInGraph: false,
        factIds: [fact.factId],
        explanation: {
          code: 'GRAPH_EDGE_IDENTITY_UNRESOLVED',
          drivers: ['an endpoint has conflicting canonical identity claims'],
        },
      });
      continue;
    }
    const fromId = entityResult.resolvedIds.get(fact.subject.id);
    const toId = entityResult.resolvedIds.get(fact.object.id);
    const from = fromId ? nodesById.get(fromId) : undefined;
    const to = toId ? nodesById.get(toId) : undefined;
    if (!from || !to) {
      decisions.push({
        edgeKey: baseKey,
        state: 'unresolved',
        includedInGraph: false,
        factIds: [fact.factId],
        explanation: {
          code: 'GRAPH_EDGE_IDENTITY_UNRESOLVED',
          drivers: ['an endpoint did not resolve to a canonical graph node'],
        },
      });
      continue;
    }
    const canonicalEdgeKey = `${from.id}|${fact.predicate}|${to.id}`;
    const relation = relations.get(fact.predicate);
    const subjectFamily = entityFamilies.get(from.kind);
    const objectFamily = entityFamilies.get(to.kind);
    const ontologyFailures = [
      ...(!relation ? ['relation is absent from the active ontology'] : []),
      ...(relation && subjectFamily && !relation.subjectFamilies.includes(subjectFamily)
        ? ['subject family is forbidden by the active ontology']
        : []),
      ...(relation && objectFamily && !relation.objectFamilies.includes(objectFamily)
        ? ['object family is forbidden by the active ontology']
        : []),
      ...(relation && !relation.allowedAuthorities.includes(fact.authority)
        ? ['claim authority is forbidden by the active ontology']
        : []),
    ];
    if (!relation || ontologyFailures.length > 0) {
      decisions.push({
        edgeKey: canonicalEdgeKey,
        state: 'rejected',
        includedInGraph: false,
        factIds: [fact.factId],
        explanation: { code: 'GRAPH_EDGE_ONTOLOGY_REJECTED', drivers: ontologyFailures },
      });
      continue;
    }
    const existing = candidates.get(canonicalEdgeKey);
    if (existing) existing.facts.push(record);
    else candidates.set(canonicalEdgeKey, { relation, from, to, facts: [record] });
  }

  return {
    nodes: entityResult.nodes,
    candidates: Object.freeze(
      [...candidates.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => ({
          key,
          relation: value.relation,
          from: value.from,
          to: value.to,
          facts: Object.freeze(value.facts.map((record) => ({ factId: record.fact.factId }))),
        }))
    ),
    decisions: Object.freeze(decisions),
    diagnostics: Object.freeze(diagnostics),
    unresolved: entityResult.unresolved,
  };
}

function uniqueEvidence(facts: readonly FactRecord[]): readonly WisEvidenceReference[] {
  const evidence = new Map<string, WisEvidenceReference>();
  for (const { fact } of facts) {
    for (const item of fact.evidence) {
      const key = `${item.id}\u0000${item.digest?.algorithm ?? ''}\u0000${item.digest?.value ?? ''}`;
      if (!evidence.has(key)) evidence.set(key, item);
    }
  }
  return Object.freeze(
    [...evidence.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, item]) => item)
  );
}

function evidenceGroups(
  candidate: EdgeCandidate,
  lineageByFactId: ReadonlyMap<string, GraphDerivationLineage>,
  roots: readonly string[]
): readonly { readonly root: string; readonly evidence: readonly WisEvidenceReference[] }[] {
  return Object.freeze(
    roots.map((root) => {
      const records = candidate.facts.filter(({ fact }) => {
        const lineage = lineageByFactId.get(fact.factId);
        return lineage
          ? lineage.evidenceRoots.includes(root)
          : fact.evidence.some((item) => item.id === root);
      });
      return { root, evidence: uniqueEvidence(records) };
    })
  );
}

function aggregateFreshness(facts: readonly FactRecord[]): GraphFactFreshness {
  if (facts.some(({ fact }) => fact.freshness.status === 'stale')) return { status: 'stale' };
  if (facts.some(({ fact }) => fact.freshness.status === 'unknown')) return { status: 'unknown' };
  const validUntil = facts
    .map(({ fact }) => fact.freshness.validUntil)
    .filter((value): value is string => value !== undefined)
    .sort()[0];
  return { status: 'current', ...(validUntil ? { validUntil } : {}) };
}

function meanConfidence(facts: readonly FactRecord[]): number {
  if (facts.length === 0) return 0;
  const value = facts.reduce((total, { fact }) => total + fact.confidence, 0) / facts.length;
  return Number(value.toFixed(6));
}

function assessFactEligibility(
  fact: GraphWorkspaceFact,
  request: GraphCompositionRequest
):
  | { readonly eligible: true }
  | {
      readonly eligible: false;
      readonly state: 'rejected' | 'unresolved';
      readonly code: string;
      readonly drivers: readonly string[];
    } {
  if (fact.freshness.status === 'stale') {
    return {
      eligible: false,
      state: 'rejected',
      code: 'GRAPH_FACT_STALE',
      drivers: ['stale evidence cannot establish current graph truth'],
    };
  }
  if (fact.freshness.status === 'unknown') {
    return {
      eligible: false,
      state: request.policy.unknownFreshness === 'reject' ? 'rejected' : 'unresolved',
      code: 'GRAPH_FACT_FRESHNESS_UNKNOWN',
      drivers: ['claim freshness is unknown'],
    };
  }
  if (fact.confidence < request.policy.minimumConfidence) {
    return {
      eligible: false,
      state: 'rejected',
      code: 'GRAPH_FACT_CONFIDENCE_INSUFFICIENT',
      drivers: ['confidence is below the composition policy floor'],
    };
  }
  if (
    request.policy.inferredClaims === 'reject' &&
    (fact.authority === 'inferred' || fact.derivation === 'inferred')
  ) {
    return {
      eligible: false,
      state: 'rejected',
      code: 'GRAPH_FACT_INFERRED_NOT_AUTHORIZED',
      drivers: ['inferred claims are not authoritative under the active policy'],
    };
  }
  return { eligible: true };
}

function evaluateProof(
  candidate: EdgeCandidate,
  request: GraphCompositionRequest,
  lineageByFactId: ReadonlyMap<string, GraphDerivationLineage>
): { state: GraphProofState; drivers: readonly string[]; roots: readonly string[] } {
  const freshness = aggregateFreshness(candidate.facts);
  const lineages = candidate.facts.map(
    ({ fact }) =>
      lineageByFactId.get(fact.factId) ?? {
        factId: fact.factId,
        derivation: fact.derivation,
        evidenceRoots: fact.evidence.map((item) => item.id),
        parentFactIds: [],
      }
  );
  const independence =
    lineages.length < 2
      ? { rejectedPairs: [] as const }
      : assessGraphEvidenceIndependence(lineages);
  const roots = sortUnique(lineages.flatMap((lineage) => lineage.evidenceRoots));
  if (freshness.status === 'stale')
    return { state: 'insufficient', drivers: ['all graph truth must remain current'], roots };
  if (freshness.status === 'unknown')
    return request.policy.unknownFreshness === 'reject'
      ? {
          state: 'insufficient',
          drivers: ['claim freshness is unknown and policy rejects it'],
          roots,
        }
      : { state: 'unresolved', drivers: ['claim freshness is unknown'], roots };
  if (candidate.facts.every(({ fact }) => fact.confidence < request.policy.minimumConfidence))
    return {
      state: 'insufficient',
      drivers: ['confidence is below the composition policy floor'],
      roots,
    };
  if (
    request.policy.inferredClaims === 'reject' &&
    candidate.facts.every(
      ({ fact }) => fact.authority === 'inferred' || fact.derivation === 'inferred'
    )
  )
    return {
      state: 'insufficient',
      drivers: ['inferred-only claims are not authoritative'],
      roots,
    };
  if (candidate.facts.some(({ fact }) => fact.authority === 'verified'))
    return { state: 'verified', drivers: ['current verified authority'], roots };
  const rejectedPairs = new Set(
    independence.rejectedPairs.flatMap((pair) => [
      `${pair.left}\u0000${pair.right}`,
      `${pair.right}\u0000${pair.left}`,
    ])
  );
  const hasIndependentPair = lineages.some((left, leftIndex) =>
    lineages.some(
      (right, rightIndex) =>
        rightIndex > leftIndex &&
        !rejectedPairs.has(`${left.factId}\u0000${right.factId}`) &&
        left.evidenceRoots.some((leftRoot) =>
          right.evidenceRoots.some((rightRoot) => leftRoot !== rightRoot)
        )
    )
  );
  if (roots.length >= 2 && hasIndependentPair)
    return { state: 'corroborated', drivers: ['independent evidence roots'], roots };
  return { state: 'supported', drivers: ['current evidence-backed claim'], roots };
}

function failure(
  code: 'invalid-input' | 'cancelled' | 'resource-limit' | 'composition-failed',
  issues: readonly GraphValidationIssue[],
  nativeAttempt?: GraphCompositionNativeAttempt
): GraphCompositionResult {
  return { accepted: false, code, issues, ...(nativeAttempt ? { nativeAttempt } : {}) };
}

function validateLineages(request: GraphCompositionRequest): readonly GraphValidationIssue[] {
  if (!request.lineages) return [];
  const issues: GraphValidationIssue[] = [];
  const factIds = new Set(
    request.sources.flatMap((source) => source.batch.facts.map((fact) => fact.factId))
  );
  const lineageIds = request.lineages.map((lineage) => lineage.factId);
  for (const [index, lineage] of request.lineages.entries()) {
    if (
      !factIds.has(lineage.factId) ||
      lineage.evidenceRoots.length === 0 ||
      lineage.evidenceRoots.some((root) => typeof root !== 'string' || root.length === 0) ||
      new Set(lineage.evidenceRoots).size !== lineage.evidenceRoots.length ||
      lineage.parentFactIds.some((parent) => !factIds.has(parent) || parent === lineage.factId) ||
      new Set(lineage.parentFactIds).size !== lineage.parentFactIds.length
    ) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_LINEAGE_INVALID',
          `/lineages/${index}`,
          'Lineage must reference admitted facts with unique evidence roots and valid direct parents.'
        )
      );
    }
  }
  if (new Set(lineageIds).size !== lineageIds.length) {
    issues.push(
      issue(
        'GRAPH_COMPOSITION_LINEAGE_DUPLICATE',
        '/lineages',
        'A fact may have at most one explicit lineage record.'
      )
    );
  }
  const byId = new Map(request.lineages.map((lineage) => [lineage.factId, lineage]));
  const visited = new Set<string>();
  const active = new Set<string>();
  const visit = (factId: string): boolean => {
    if (active.has(factId)) return true;
    if (visited.has(factId)) return false;
    active.add(factId);
    const cyclic = (byId.get(factId)?.parentFactIds ?? []).some((parent) => visit(parent));
    active.delete(factId);
    visited.add(factId);
    return cyclic;
  };
  if (lineageIds.some((factId) => visit(factId))) {
    issues.push(
      issue('GRAPH_COMPOSITION_LINEAGE_CYCLE', '/lineages', 'Lineage ancestry must be acyclic.')
    );
  }
  return issues;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function validateWorkerCompositionOutput(
  input: unknown,
  request: GraphCompositionRequest
): GraphValidationResult<GraphReferenceCompositionTaskOutput> {
  const issues: GraphValidationIssue[] = [];
  if (
    !isRecord(input) ||
    !Array.isArray(input.nodes) ||
    !Array.isArray(input.candidates) ||
    !Array.isArray(input.decisions) ||
    !Array.isArray(input.diagnostics) ||
    !Array.isArray(input.unresolved)
  ) {
    return {
      accepted: false,
      issues: [
        issue(
          'GRAPH_COMPOSITION_WORKER_OUTPUT_INVALID',
          '/workers/output',
          'Composition worker output does not implement the portable task result contract.'
        ),
      ],
    };
  }

  const inputFacts = request.sources.flatMap((source) => source.batch.facts);
  const knownFacts = new Map<string, GraphWorkspaceFact>();
  const duplicateFactIds = new Set<string>();
  for (const fact of inputFacts) {
    if (knownFacts.has(fact.factId)) duplicateFactIds.add(fact.factId);
    else knownFacts.set(fact.factId, fact);
  }
  const assignments = new Map<string, number>();
  const assign = (factId: string, path: string): void => {
    if (!knownFacts.has(factId)) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_FACT_UNKNOWN',
          path,
          'Composition worker output references a fact that was not admitted.'
        )
      );
      return;
    }
    assignments.set(factId, (assignments.get(factId) ?? 0) + 1);
  };

  const nodeOwners = new Map<string, GraphEntityReference[]>();
  for (const [index, value] of input.nodes.entries()) {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.kind !== 'string') {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_NODE_INVALID',
          `/workers/output/nodes/${index}`,
          'Composition worker returned an invalid canonical node candidate.'
        )
      );
      continue;
    }
    const node = value as unknown as GraphEntityReference;
    for (const identity of [node.id, ...(node.aliases ?? []).map((alias) => alias.id)]) {
      const owners = nodeOwners.get(identity) ?? [];
      owners.push(node);
      nodeOwners.set(identity, owners);
    }
  }

  const inputEntities = inputFacts.flatMap((fact) => [
    fact.subject,
    ...('identityScheme' in fact.object ? [fact.object] : []),
  ]);
  const inputEntityIds = new Set(
    inputEntities.flatMap((entity) => [
      entity.id,
      ...(entity.aliases ?? []).map((alias) => alias.id),
    ])
  );
  const unresolvedCandidates = new Set<string>();
  for (const [index, value] of input.unresolved.entries()) {
    if (
      !isRecord(value) ||
      typeof value.id !== 'string' ||
      !Array.isArray(value.candidates) ||
      value.candidates.some((candidate) => typeof candidate !== 'string')
    ) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_UNRESOLVED_INVALID',
          `/workers/output/unresolved/${index}`,
          'Composition worker returned an invalid unresolved identity record.'
        )
      );
      continue;
    }
    for (const candidate of value.candidates as string[]) unresolvedCandidates.add(candidate);
  }
  for (const [index, value] of input.nodes.entries()) {
    if (isRecord(value) && typeof value.id === 'string' && !inputEntityIds.has(value.id)) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_NODE_UNKNOWN',
          `/workers/output/nodes/${index}/id`,
          'Composition worker returned a node that is not derived from admitted facts.'
        )
      );
    }
  }
  for (const [index, entity] of inputEntities.entries()) {
    const owners = nodeOwners.get(entity.id) ?? [];
    if (owners.length === 0 && unresolvedCandidates.has(entity.id)) continue;
    if (
      owners.length !== 1 ||
      owners[0]?.kind !== entity.kind ||
      canonical(owners[0]?.scope) !== canonical(entity.scope) ||
      canonical(owners[0]?.identityScheme) !== canonical(entity.identityScheme)
    ) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_IDENTITY_INVALID',
          `/workers/output/nodes/${index}`,
          'Composition worker did not preserve the unique identity semantics of an admitted entity.'
        )
      );
    }
  }

  for (const [index, value] of input.candidates.entries()) {
    const path = `/workers/output/candidates/${index}`;
    if (
      !isRecord(value) ||
      typeof value.key !== 'string' ||
      !isRecord(value.relation) ||
      !isRecord(value.from) ||
      !isRecord(value.to) ||
      !Array.isArray(value.facts)
    ) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_CANDIDATE_INVALID',
          path,
          'Composition worker returned an invalid edge candidate.'
        )
      );
      continue;
    }
    const candidate = value as unknown as PreparedComposition['candidates'][number];
    const expectedRelation = request.ontology.relations.find(
      (relation) => relation.kind === candidate.relation.kind
    );
    if (
      !expectedRelation ||
      canonical(expectedRelation) !== canonical(candidate.relation) ||
      candidate.key !== `${candidate.from.id}|${candidate.relation.kind}|${candidate.to.id}`
    ) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_CANDIDATE_SEMANTICS_INVALID',
          path,
          'Composition worker changed ontology or canonical edge identity semantics.'
        )
      );
    }
    for (const [factIndex, record] of candidate.facts.entries()) {
      const factPath = `${path}/facts/${factIndex}`;
      if (!isRecord(record) || typeof record.factId !== 'string') {
        issues.push(
          issue(
            'GRAPH_COMPOSITION_WORKER_FACT_INVALID',
            factPath,
            'Composition worker returned an invalid fact record.'
          )
        );
        continue;
      }
      const factId = record.factId;
      const admittedFact = knownFacts.get(factId);
      assign(factId, `${factPath}/factId`);
      if (!admittedFact) {
        issues.push(
          issue(
            'GRAPH_COMPOSITION_WORKER_FACT_MUTATED',
            factPath,
            'Composition worker referenced a fact that was not admitted.'
          )
        );
        continue;
      }
      if ('fact' in record) {
        const embedded = record.fact;
        if (!isRecord(embedded) || canonical(embedded) !== canonical(admittedFact)) {
          issues.push(
            issue(
              'GRAPH_COMPOSITION_WORKER_FACT_MUTATED',
              factPath,
              'Composition worker altered an admitted fact.'
            )
          );
          continue;
        }
      }
      if (
        !('identityScheme' in admittedFact.object) ||
        candidate.relation.kind !== admittedFact.predicate ||
        nodeOwners.get(admittedFact.subject.id)?.length !== 1 ||
        nodeOwners.get(admittedFact.subject.id)?.[0]?.id !== candidate.from.id ||
        nodeOwners.get(admittedFact.object.id)?.length !== 1 ||
        nodeOwners.get(admittedFact.object.id)?.[0]?.id !== candidate.to.id
      ) {
        issues.push(
          issue(
            'GRAPH_COMPOSITION_WORKER_ENDPOINT_INVALID',
            factPath,
            'Composition worker candidate endpoints do not resolve from the admitted fact.'
          )
        );
      }
    }
  }

  for (const [index, value] of input.decisions.entries()) {
    const path = `/workers/output/decisions/${index}`;
    if (
      !isRecord(value) ||
      typeof value.edgeKey !== 'string' ||
      !['accepted', 'disputed', 'rejected', 'unresolved'].includes(String(value.state)) ||
      typeof value.includedInGraph !== 'boolean' ||
      !Array.isArray(value.factIds) ||
      value.factIds.length === 0 ||
      value.factIds.some((factId) => typeof factId !== 'string')
    ) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_DECISION_INVALID',
          path,
          'Composition worker returned an invalid exclusion decision.'
        )
      );
      continue;
    }
    if (value.includedInGraph || !['rejected', 'unresolved'].includes(String(value.state))) {
      issues.push(
        issue(
          'GRAPH_COMPOSITION_WORKER_DECISION_AUTHORITY_INVALID',
          path,
          'Reference worker decisions may only exclude rejected or unresolved fact claims.'
        )
      );
    }
    for (const factId of value.factIds as string[]) assign(factId, `${path}/factIds`);
  }

  for (const factId of knownFacts.keys()) {
    const count = assignments.get(factId) ?? 0;
    if (count !== 1) {
      issues.push(
        issue(
          count === 0
            ? 'GRAPH_COMPOSITION_WORKER_FACT_OMITTED'
            : 'GRAPH_COMPOSITION_WORKER_FACT_DUPLICATED',
          '/workers/output',
          `Composition worker must account for admitted fact ${factId} exactly once.`
        )
      );
    }
    if (duplicateFactIds.has(factId)) {
      const decision = (input.decisions as unknown[]).find(
        (value) =>
          isRecord(value) &&
          Array.isArray(value.factIds) &&
          value.factIds.includes(factId) &&
          value.state === 'unresolved'
      );
      if (!decision) {
        issues.push(
          issue(
            'GRAPH_COMPOSITION_WORKER_COLLISION_NOT_UNRESOLVED',
            '/workers/output/decisions',
            `Colliding fact identity ${factId} must remain unresolved.`
          )
        );
      }
    }
  }

  return issues.length === 0
    ? { accepted: true, value: input as unknown as GraphReferenceCompositionTaskOutput, issues: [] }
    : { accepted: false, issues };
}

function compositionWorkerFailure(
  workerResult: GraphWorkerTaskResult<PreparedComposition>
): GraphCompositionResult | undefined {
  if (workerResult.status === 'cancelled') {
    return failure('cancelled', [
      issue('GRAPH_COMPOSITION_CANCELLED', '', 'Composition worker cancelled before publication.'),
    ]);
  }
  if (workerResult.status === 'resource-limit') {
    return failure(
      'resource-limit',
      workerResult.diagnostics.map((diagnostic) => ({
        code: diagnostic.code,
        path: diagnostic.path,
        message: diagnostic.message,
      }))
    );
  }
  if (workerResult.status !== 'complete' || !workerResult.output) {
    return failure(
      'composition-failed',
      workerResult.diagnostics.length > 0
        ? workerResult.diagnostics.map((diagnostic) => ({
            code: diagnostic.code,
            path: diagnostic.path,
            message: diagnostic.message,
          }))
        : [
            issue(
              'GRAPH_COMPOSITION_WORKER_UNAVAILABLE',
              '/workers',
              `Composition worker returned ${workerResult.status}.`
            ),
          ]
    );
  }
  return undefined;
}

function rehydratePreparedComposition(
  prepared: PreparedComposition,
  knownFacts: ReadonlyMap<string, GraphWorkspaceFact>
): {
  readonly nodes: PreparedComposition['nodes'];
  readonly candidates: readonly EdgeCandidate[];
  readonly decisions: readonly GraphCompositionDecision[];
  readonly diagnostics: PreparedComposition['diagnostics'];
  readonly unresolved: PreparedComposition['unresolved'];
} {
  return {
    nodes: prepared.nodes,
    candidates: Object.freeze(
      prepared.candidates.map((candidate) => ({
        key: candidate.key,
        relation: candidate.relation,
        from: candidate.from,
        to: candidate.to,
        facts: Object.freeze(
          candidate.facts.flatMap((record) => {
            const fact = knownFacts.get(record.factId);
            return fact ? [{ fact }] : [];
          })
        ),
      }))
    ),
    decisions: prepared.decisions,
    diagnostics: prepared.diagnostics,
    unresolved: prepared.unresolved,
  };
}

function admittedPartitionClaims(
  owned: OwnedCompositionComplete,
  normalizedSources: readonly GraphCompositionSource[]
): {
  readonly hasUnknown: boolean;
  readonly coverage: ReturnType<typeof aggregateCoverage>;
  readonly unknownZones: readonly ReturnType<typeof structurizeUnknownZone>[];
  readonly unsupportedZones: readonly ReturnType<typeof structurizeUnknownZone>[];
  readonly staleZones: readonly { readonly scope: string; readonly reason: string }[];
  readonly providerFailures: readonly { readonly providerId: string; readonly code: string }[];
} {
  const records = owned.partitionMetadata;
  if (records && records.length > 0) {
    const parsed: Array<{
      readonly providerId: string;
      readonly metadata: {
        readonly batchStatus: string;
        readonly unknownZones: GraphCompositionSource['batch']['unknownZones'];
        readonly unsupportedZones: GraphCompositionSource['batch']['unsupportedZones'];
        readonly coverage: GraphCompositionSource['batch']['coverage'];
        readonly staleZones: readonly { readonly scope: string; readonly reason: string }[];
      };
    }> = [];
    let metadataUsable = true;
    for (const record of records) {
      try {
        const metadata = JSON.parse(record.metadata) as {
          readonly providerId?: string;
          readonly batchStatus?: string;
          readonly unknownZones?: GraphCompositionSource['batch']['unknownZones'];
          readonly unsupportedZones?: GraphCompositionSource['batch']['unsupportedZones'];
          readonly coverage?: GraphCompositionSource['batch']['coverage'];
          readonly staleZones?: readonly { readonly scope: string; readonly reason: string }[];
        };
        if (
          !Array.isArray(metadata.unknownZones) ||
          !Array.isArray(metadata.unsupportedZones) ||
          !Array.isArray(metadata.coverage) ||
          !Array.isArray(metadata.staleZones) ||
          typeof metadata.batchStatus !== 'string'
        ) {
          metadataUsable = false;
          break;
        }
        parsed.push({
          providerId: record.providerId,
          metadata: {
            batchStatus: metadata.batchStatus,
            unknownZones: metadata.unknownZones,
            unsupportedZones: metadata.unsupportedZones,
            coverage: metadata.coverage,
            staleZones: metadata.staleZones,
          },
        });
      } catch {
        metadataUsable = false;
        break;
      }
    }
    if (metadataUsable && parsed.length > 0) {
      const partitionCoverage = aggregateCoverage(
        parsed.map((entry) => ({
          batch: { coverage: entry.metadata.coverage },
        })) as unknown as readonly GraphCompositionSource[]
      );
      const receiptCoverage = aggregateCoverage(normalizedSources);
      return {
        hasUnknown:
          parsed.some((entry) => entry.metadata.unknownZones.length > 0) ||
          normalizedSources.some((source) => source.batch.unknownZones.length > 0),
        coverage: mergePartitionAndReceiptCoverage(partitionCoverage, receiptCoverage),
        unknownZones: [
          ...normalizedSources.flatMap((source) =>
            source.batch.unknownZones.map((zone) =>
              structurizeUnknownZone(zone, {
                provider: source.manifest.id,
                stage: 'provider-collect',
              })
            )
          ),
          ...parsed.flatMap((entry) =>
            entry.metadata.unknownZones.map((zone) =>
              structurizeUnknownZone(zone, {
                provider: entry.providerId,
                stage: 'provider-collect',
              })
            )
          ),
        ],
        unsupportedZones: [
          ...normalizedSources.flatMap((source) =>
            source.batch.unsupportedZones.map((zone) =>
              structurizeUnknownZone(zone, {
                provider: source.manifest.id,
                stage: 'provider-collect',
              })
            )
          ),
          ...parsed.flatMap((entry) =>
            entry.metadata.unsupportedZones.map((zone) =>
              structurizeUnknownZone(zone, {
                provider: entry.providerId,
                stage: 'provider-collect',
              })
            )
          ),
        ],
        staleZones: parsed.flatMap((entry) => [...entry.metadata.staleZones]),
        providerFailures: [
          ...normalizedSources
            .filter((source) => source.batch.status === 'failed')
            .map((source) => ({
              providerId: source.manifest.id,
              code: 'GRAPH_PROVIDER_BATCH_FAILED',
            })),
          ...parsed
            .filter((entry) => entry.metadata.batchStatus === 'failed')
            .map((entry) => ({
              providerId: entry.providerId,
              code: 'GRAPH_PROVIDER_BATCH_FAILED',
            })),
        ],
      };
    }
  }
  return {
    hasUnknown: normalizedSources.some((source) => source.batch.unknownZones.length > 0),
    coverage: aggregateCoverage(normalizedSources),
    unknownZones: normalizedSources.flatMap((source) =>
      source.batch.unknownZones.map((zone) =>
        structurizeUnknownZone(zone, {
          provider: source.manifest.id,
          stage: 'provider-collect',
        })
      )
    ),
    unsupportedZones: normalizedSources.flatMap((source) =>
      source.batch.unsupportedZones.map((zone) =>
        structurizeUnknownZone(zone, {
          provider: source.manifest.id,
          stage: 'provider-collect',
        })
      )
    ),
    staleZones: normalizedSources.flatMap((source) =>
      source.batch.facts
        .filter((fact) => fact.freshness.status === 'stale')
        .map((fact) => ({ scope: fact.factId, reason: 'fact freshness is stale' }))
    ),
    providerFailures: normalizedSources
      .filter((source) => source.batch.status === 'failed')
      .map((source) => ({
        providerId: source.manifest.id,
        code: 'GRAPH_PROVIDER_BATCH_FAILED',
      })),
  };
}

function ownedNativeMeasurementTimingFields(
  owned: Pick<
    OwnedCompositionComplete,
    'ingestMs' | 'digestMs' | 'edgeMs' | 'publishMs' | 'transport' | 'hostIo' | 'composeDiagnostic'
  >,
  nativeWallMs: number,
  productCompositionWallMs: number = nativeWallMs
): {
  readonly ownedTransport?: OwnedCompositionComplete['transport'];
  readonly ownedNativeUnaccountedCompositionMs?: number;
  readonly ownedComposeDiagnostic?: OwnedCompositionComplete['composeDiagnostic'];
} {
  const unaccounted = graphNativeUnaccountedCompositionMs(
    nativeWallMs,
    owned.ingestMs,
    owned.digestMs,
    owned.edgeMs,
    owned.publishMs,
    owned.hostIo?.providerStreamPullMs ?? 0,
    owned.hostIo?.providerStreamHandleMs ?? 0
  );
  return Object.freeze({
    ...(owned.transport ? { ownedTransport: Object.freeze({ ...owned.transport }) } : {}),
    ...(owned.hostIo ? { ownedHostIo: Object.freeze({ ...owned.hostIo }) } : {}),
    ...(owned.composeDiagnostic
      ? {
          ownedComposeDiagnostic: Object.freeze(
            attachProductCompositionScope(owned.composeDiagnostic, productCompositionWallMs)
          ),
        }
      : {}),
    ...(Number.isFinite(unaccounted) ? { ownedNativeUnaccountedCompositionMs: unaccounted } : {}),
  });
}

async function publishOwnedComposition(
  request: GraphCompositionRequest,
  normalizedSources: readonly GraphCompositionSource[],
  owned: OwnedCompositionComplete,
  ports: GraphExecutionPorts,
  admitMs: number,
  nativeWallMs: number,
  finalizedMetadata?: () => readonly GraphCompositionSource[]
): Promise<GraphCompositionResult | undefined> {
  const finalized = finalizedMetadata?.();
  if (finalized) {
    const binding = (source: GraphCompositionSource) => {
      const result = canonicalizeGraphValue({
        manifest: source.manifest,
        inputs: source.batch.inputs,
        scope: source.batch.scope,
        batchId: source.batch.batchId,
        subpartition: source.semanticSubpartition ?? 0,
      });
      if (!result.accepted) throw new Error('graph-finalized-stream-metadata-binding');
      return result.value;
    };
    const originals = new Map<string, number>();
    for (const source of normalizedSources) {
      const key = binding(source);
      originals.set(key, (originals.get(key) ?? 0) + 1);
    }
    if (
      finalized.length !== normalizedSources.length ||
      finalized.some((source) => {
        const key = binding(source),
          remaining = originals.get(key) ?? 0;
        if (!remaining) return true;
        originals.set(key, remaining - 1);
        return false;
      })
    )
      throw new Error('graph-finalized-stream-metadata-binding');
    normalizedSources = finalized;
  }
  const generationBase = {
    graphSchema: GRAPH_CANONICAL_GRAPH_CONTRACT,
    architectureEpoch: request.policy.architectureEpoch,
    ontologySetDigest: owned.semantic.ontology,
    proofPolicySetDigest: owned.semantic.proofPolicies,
    inputsDigest: owned.semantic.inputs,
    factSetDigest: owned.factDigest,
    providerSetDigest: owned.semantic.providers,
    compositionPolicyDigest: owned.semantic.compositionPolicy,
  };
  const generation: GraphGeneration = {
    reference: {
      id: `generation:${owned.contentDigest.value.slice(0, 32)}`,
      generatedAt: owned.evaluatedAt,
      contentDigest: owned.contentDigest,
      ...(request.previousGeneration ? { parents: [request.previousGeneration.id] } : {}),
    },
    ...generationBase,
  };
  if (!owned.materialized) {
    if (!owned.snapshot) return undefined;
    const claims = admittedPartitionClaims(owned, normalizedSources);
    const nativeQuality: GraphQualityReport = {
      contract: GRAPH_QUALITY_CONTRACT,
      generation: generation.reference,
      integrity:
        owned.snapshot.unresolvedCount > 0 ||
        owned.orphanCount > 0 ||
        owned.proofStates.unresolved > 0 ||
        owned.proofStates.insufficient > 0 ||
        owned.proofStates.disputed > 0 ||
        claims.hasUnknown
          ? 'attention'
          : 'pass',
      determinism: 'pass',
      incrementalEquivalence: 'not-assessed',
      coverage: Object.freeze(
        claims.coverage.map((entry) => ({
          dimension: entry.dimension,
          ...(entry.expected && entry.expected > 0
            ? { ratio: Math.min(1, entry.observed / entry.expected) }
            : {}),
          status: (entry.expected === undefined || entry.observed >= entry.expected
            ? 'pass'
            : 'attention') as GraphQualityVerdict,
        }))
      ),
      proofStates: owned.proofStates,
      unknownZones: Object.freeze(uniqueCanonical(claims.unknownZones)),
      unsupportedZones: Object.freeze(uniqueCanonical(claims.unsupportedZones)),
      staleZones: Object.freeze(uniqueCanonical(claims.staleZones)),
      conflicts: Object.freeze([]),
      orphans: Object.freeze(owned.orphans),
      providerFailures: Object.freeze(uniqueCanonical(claims.providerFailures)),
      releaseClaims: Object.freeze([]),
    };
    if (owned.orphans.length !== owned.orphanCount) {
      ownedCompose().fallbackReason = 'quality:orphans-not-listed';
      return undefined;
    }
    const nativeQualityValidation = validateGraphQualityReport(nativeQuality);
    if (!nativeQualityValidation.accepted) {
      ownedCompose().fallbackReason = `quality:${nativeQualityValidation.issues[0]?.code ?? 'invalid'}`;
      return undefined;
    }
    const nativeQualityDigest = await digest(
      {
        integrity: nativeQuality.integrity,
        coverage: nativeQuality.coverage,
        proofStates: nativeQuality.proofStates,
        unknownZones: nativeQuality.unknownZones,
        unsupportedZones: nativeQuality.unsupportedZones,
        staleZones: nativeQuality.staleZones,
        conflicts: nativeQuality.conflicts,
        orphans: nativeQuality.orphans,
        providerFailures: nativeQuality.providerFailures,
      },
      ports
    );
    ownedCompose().factDigestMode = 'complete';
    ownedCompose().canonicalBytes = owned.canonicalBytes;
    ownedCompose().rustRssBytes = owned.rssKnown ? owned.rustRssBytes : 0;
    ownedCompose().boundaryBytes = owned.boundaryBytes;
    ownedCompose().fallbackReason = '';
    ownedCompose().publicationBytes = owned.packedBytes;
    ownedCompose().nodeCount = owned.snapshot.nodeCount;
    ownedCompose().edgeCount = owned.snapshot.edgeCount;
    ownedCompose().rustFacts = owned.rustFacts;
    ownedCompose().typescriptFacts = 0;
    ownedCompose().rssKnown = owned.rssKnown;
    ownedCompose().retainedCanonicalBytes = owned.retainedCanonicalBytes;
    ownedCompose().simultaneousRssBytes = owned.simultaneousRssKnown
      ? owned.simultaneousRssBytes
      : 0;
    ownedCompose().factCanonicalKeyChars = owned.spillBytes;
    return {
      accepted: true,
      value: Object.freeze({
        representation: 'native-snapshot' as const,
        snapshot: owned.snapshot,
        quality: nativeQuality,
        semanticDigests: {
          ontology: owned.semantic.ontology,
          proofPolicies: owned.semantic.proofPolicies,
          inputs: owned.semantic.inputs,
          facts: owned.factDigest,
          providers: owned.semantic.providers,
          compositionPolicy: owned.semantic.compositionPolicy,
        },
        receipt: Object.freeze({
          schema: GRAPH_COMPOSITION_RECEIPT_SCHEMA,
          graphSchema: GRAPH_CANONICAL_GRAPH_CONTRACT,
          architectureEpoch: request.policy.architectureEpoch,
          ontologySetDigest: owned.semantic.ontology,
          proofPolicySetDigest: owned.semantic.proofPolicies,
          inputsDigest: owned.semantic.inputs,
          factSetDigest: owned.factDigest,
          providerSetDigest: owned.semantic.providers,
          extractorSetDigest: owned.semantic.extractors,
          compositionPolicyDigest: owned.semantic.compositionPolicy,
          redactionPolicyDigest: owned.semantic.redaction,
          scopeDigest: owned.semantic.scope,
          coverageDigest: owned.semantic.coverage,
          unknownZoneDigest: owned.semantic.unknownZones,
          unsupportedZoneDigest: owned.semantic.unsupportedZones,
          orderingRuleDigest: owned.semantic.ordering,
          orderingRuleId: GRAPH_COMPOSITION_ORDERING_RULES.id,
          contentDigest: owned.contentDigest,
          qualityDigest: nativeQualityDigest,
        }),
      }),
      issues: [],
      timings: Object.freeze({
        admitMs,
        workerMs: 0,
        workerValidationMs: 0,
        eligibilityMs: 0,
        semanticDigestMs: owned.digestMs,
        edgeProofMs: owned.edgeMs,
        contentDigestMs: owned.publishMs,
        graphValidationMs: 0,
        qualityDigestMs: 0,
        freezeMs: 0,
        canonicalKeyChars: owned.spillBytes,
        canonicalCodeUnitInversions: 0,
        canonicalNonAsciiKeys: 0,
        ownedFactDigest: 'complete' as const,
        ownedCanonicalBytes: owned.canonicalBytes,
        ownedRustRssBytes: owned.rssKnown ? owned.rustRssBytes : 0,
        ownedBoundaryBytes: owned.boundaryBytes,
        ownedFallbackReason: '',
        ownedNativeRejection: Object.freeze({ phase: 'none' as const }),
        ownedIngestMs: owned.ingestMs,
        ownedDigestMs: owned.digestMs,
        ownedEdgeMs: owned.edgeMs,
        ownedPublishMs: owned.publishMs,
        ownedPartitionCount: owned.partitionCount,
        ownedIncrementalStatsKnown: owned.incrementalStatsKnown,
        ownedEncodedPartitions: owned.encodedPartitions,
        ownedTouchedPartitions: owned.touchedPartitions,
        ownedAffectedFacts: owned.affectedFacts,
        ownedParsedFacts: owned.parsedFacts,
        ownedPublicationBytes: owned.packedBytes,
        ownedNodeCount: owned.snapshot.nodeCount,
        ownedEdgeCount: owned.snapshot.edgeCount,
        ownedRustFacts: owned.rustFacts,
        ownedTypescriptFacts: 0,
        ownedRssKnown: owned.rssKnown,
        ownedSimultaneousRssKnown: owned.simultaneousRssKnown,
        ownedRetainedCanonicalBytes: owned.retainedCanonicalBytes,
        ownedSimultaneousRssBytes: owned.simultaneousRssKnown ? owned.simultaneousRssBytes : 0,
        ...ownedNativeMeasurementTimingFields(owned, nativeWallMs),
        probes: [snapshotGraphBuildMemory('after-owned-composition')],
      }),
    };
  }
  const graphDraft = {
    contract: GRAPH_CANONICAL_GRAPH_CONTRACT,
    graphVersion: GRAPH_CANONICAL_GRAPH_CONTRACT.version,
    generation,
    ontology: [{ id: request.ontology.id, version: request.ontology.version }],
    nodes: owned.nodes,
    edges: owned.edges,
    assertions: [],
    disputes: [],
    unresolved: owned.unresolved,
    diagnostics: [],
  };
  const graphValidation = validateCanonicalGraph(graphDraft, request.ontology);
  if (!graphValidation.accepted) {
    ownedCompose().fallbackReason = `validation:${graphValidation.issues[0]?.code ?? 'invalid'}`;
    return undefined;
  }
  const proofStates: Record<GraphProofState, number> = {
    supported: 0,
    corroborated: 0,
    verified: 0,
    disputed: 0,
    insufficient: 0,
    unresolved: 0,
  };
  for (const edge of owned.edges) proofStates[edge.proof.state] += 1;
  for (const decision of owned.decisions) {
    if (decision.includedInGraph) continue;
    if (decision.state === 'unresolved') proofStates.unresolved += 1;
    else if (decision.state === 'rejected') proofStates.insufficient += 1;
  }
  const connected = new Set(owned.edges.flatMap((edge) => [edge.from, edge.to]));
  const qualityDraft: GraphQualityReport = {
    contract: GRAPH_QUALITY_CONTRACT,
    generation: generation.reference,
    integrity:
      owned.unresolved.length > 0 ||
      normalizedSources.some((source) => source.batch.unknownZones.length > 0) ||
      owned.decisions.some((decision) => decision.state !== 'accepted')
        ? 'attention'
        : 'pass',
    determinism: 'pass',
    incrementalEquivalence: 'not-assessed',
    coverage: Object.freeze(
      aggregateCoverage(normalizedSources).map((entry) => ({
        dimension: entry.dimension,
        ...(entry.expected && entry.expected > 0
          ? { ratio: Math.min(1, entry.observed / entry.expected) }
          : {}),
        status: (entry.expected === undefined || entry.observed >= entry.expected
          ? 'pass'
          : 'attention') as GraphQualityVerdict,
      }))
    ),
    proofStates,
    unknownZones: Object.freeze(
      uniqueCanonical(
        normalizedSources.flatMap((source) =>
          source.batch.unknownZones.map((zone) =>
            structurizeUnknownZone(zone, {
              provider: source.manifest.id,
              stage: 'provider-collect',
            })
          )
        )
      )
    ),
    unsupportedZones: Object.freeze(
      uniqueCanonical(
        normalizedSources.flatMap((source) =>
          source.batch.unsupportedZones.map((zone) =>
            structurizeUnknownZone(zone, {
              provider: source.manifest.id,
              stage: 'provider-collect',
            })
          )
        )
      )
    ),
    staleZones: Object.freeze(
      uniqueCanonical(
        normalizedSources.flatMap((source) =>
          source.batch.facts
            .filter((fact) => fact.freshness.status === 'stale')
            .map((fact) => ({ scope: fact.factId, reason: 'fact freshness is stale' }))
        )
      )
    ),
    conflicts: Object.freeze([]),
    orphans: Object.freeze(owned.nodes.filter((node) => !connected.has(node.id))),
    providerFailures: Object.freeze(
      uniqueCanonical(
        normalizedSources
          .filter((source) => source.batch.status === 'failed')
          .map((source) => ({
            providerId: source.manifest.id,
            code: 'GRAPH_PROVIDER_BATCH_FAILED',
          }))
      )
    ),
    releaseClaims: Object.freeze([]),
  };
  const qualityValidation = validateGraphQualityReport(qualityDraft);
  if (!qualityValidation.accepted) {
    ownedCompose().fallbackReason = `quality:${qualityValidation.issues[0]?.code ?? 'invalid'}`;
    return undefined;
  }
  const qualityDigest = await digest(
    {
      integrity: qualityDraft.integrity,
      coverage: qualityDraft.coverage,
      proofStates: qualityDraft.proofStates,
      unknownZones: qualityDraft.unknownZones,
      unsupportedZones: qualityDraft.unsupportedZones,
      staleZones: qualityDraft.staleZones,
      conflicts: qualityDraft.conflicts,
      orphans: qualityDraft.orphans,
      providerFailures: qualityDraft.providerFailures,
    },
    ports
  );
  const receipt = Object.freeze({
    schema: GRAPH_COMPOSITION_RECEIPT_SCHEMA,
    graphSchema: GRAPH_CANONICAL_GRAPH_CONTRACT,
    architectureEpoch: request.policy.architectureEpoch,
    ontologySetDigest: owned.semantic.ontology,
    proofPolicySetDigest: owned.semantic.proofPolicies,
    inputsDigest: owned.semantic.inputs,
    factSetDigest: owned.factDigest,
    providerSetDigest: owned.semantic.providers,
    extractorSetDigest: owned.semantic.extractors,
    compositionPolicyDigest: owned.semantic.compositionPolicy,
    redactionPolicyDigest: owned.semantic.redaction,
    scopeDigest: owned.semantic.scope,
    coverageDigest: owned.semantic.coverage,
    unknownZoneDigest: owned.semantic.unknownZones,
    unsupportedZoneDigest: owned.semantic.unsupportedZones,
    orderingRuleDigest: owned.semantic.ordering,
    orderingRuleId: GRAPH_COMPOSITION_ORDERING_RULES.id,
    contentDigest: owned.contentDigest,
    qualityDigest,
  });
  const publishedGraph = deepFreeze(graphDraft) as GraphCanonicalGraph;
  if (owned.snapshot) bindNativeQuerySnapshot(publishedGraph, owned.snapshot);
  const probes = [snapshotGraphBuildMemory('after-owned-composition')];
  ownedCompose().factDigestMode = 'complete';
  ownedCompose().canonicalBytes = owned.canonicalBytes;
  ownedCompose().rustRssBytes = owned.rssKnown ? owned.rustRssBytes : 0;
  ownedCompose().boundaryBytes = owned.boundaryBytes;
  ownedCompose().fallbackReason = '';
  ownedCompose().publicationBytes = owned.packedBytes;
  ownedCompose().nodeCount = owned.snapshot?.nodeCount ?? owned.nodes.length;
  ownedCompose().edgeCount = owned.snapshot?.edgeCount ?? owned.edges.length;
  ownedCompose().rustFacts = owned.rustFacts;
  ownedCompose().typescriptFacts = 0;
  ownedCompose().rssKnown = owned.rssKnown;
  ownedCompose().retainedCanonicalBytes = owned.retainedCanonicalBytes;
  ownedCompose().simultaneousRssBytes = owned.simultaneousRssKnown ? owned.simultaneousRssBytes : 0;
  ownedCompose().factCanonicalKeyChars = owned.spillBytes;
  stageSessionCompositionPreparation({
    prepared: {
      nodes: owned.nodes,
      candidates: [],
      decisions: owned.decisions,
      diagnostics: [
        {
          code: 'GRAPH_OWNED_COMPOSITION',
          severity: 'info',
          path: '',
          message: 'Owned composition does not reuse a partial TypeScript preparation.',
        },
      ],
      unresolved: owned.unresolved,
    },
    factSetDigest: owned.factDigest,
    proofPolicyDigest: owned.semantic.proofPolicies,
    lineageDigest: derivationLineageDigest(request.lineages),
  });
  recordGraphDataMovement('nativeBoundary');
  recordGraphDataMovement('hashed');
  return {
    accepted: true,
    value: Object.freeze({
      representation: 'materialized' as const,
      graph: publishedGraph,
      quality: qualityDraft,
      decisions: owned.decisions,
      ...(owned.snapshot ? { snapshot: owned.snapshot } : {}),
      semanticDigests: {
        ontology: owned.semantic.ontology,
        proofPolicies: owned.semantic.proofPolicies,
        inputs: owned.semantic.inputs,
        facts: owned.factDigest,
        providers: owned.semantic.providers,
        compositionPolicy: owned.semantic.compositionPolicy,
      },
      receipt,
    }),
    issues: [],
    timings: Object.freeze({
      admitMs,
      workerMs: 0,
      workerValidationMs: 0,
      eligibilityMs: 0,
      semanticDigestMs: owned.digestMs,
      edgeProofMs: owned.edgeMs,
      contentDigestMs: owned.publishMs,
      graphValidationMs: 0,
      qualityDigestMs: 0,
      freezeMs: 0,
      canonicalKeyChars: owned.spillBytes,
      canonicalCodeUnitInversions: 0,
      canonicalNonAsciiKeys: 0,
      ownedFactDigest: 'complete' as const,
      ownedCanonicalBytes: owned.canonicalBytes,
      ownedRustRssBytes: owned.rssKnown ? owned.rustRssBytes : 0,
      ownedBoundaryBytes: owned.boundaryBytes,
      ownedFallbackReason: '',
      ownedNativeRejection: Object.freeze({ phase: 'none' as const }),
      ownedIngestMs: owned.ingestMs,
      ownedDigestMs: owned.digestMs,
      ownedEdgeMs: owned.edgeMs,
      ownedPublishMs: owned.publishMs,
      ownedPartitionCount: owned.partitionCount,
      ownedIncrementalStatsKnown: owned.incrementalStatsKnown,
      ownedEncodedPartitions: owned.encodedPartitions,
      ownedTouchedPartitions: owned.touchedPartitions,
      ownedAffectedFacts: owned.affectedFacts,
      ownedParsedFacts: owned.parsedFacts,
      ownedPublicationBytes: owned.packedBytes,
      ownedNodeCount: owned.nodes.length,
      ownedEdgeCount: owned.edges.length,
      ownedRustFacts: owned.rustFacts,
      ownedTypescriptFacts: 0,
      ownedRssKnown: owned.rssKnown,
      ownedSimultaneousRssKnown: owned.simultaneousRssKnown,
      ownedRetainedCanonicalBytes: owned.retainedCanonicalBytes,
      ownedSimultaneousRssBytes: owned.simultaneousRssKnown ? owned.simultaneousRssBytes : 0,
      ...ownedNativeMeasurementTimingFields(owned, nativeWallMs),
      probes: Object.freeze(probes.map((probe) => Object.freeze(probe))),
    }),
  };
}

function resolvedNativeInput(
  request: Pick<GraphCompositionRequest, 'nativeInput'>
): import('./native-input-configuration.js').GraphNativeInputConfiguration {
  // Composition API boundary: resolve once from the request, else env. Mid-path
  // helpers must receive this value and must not re-read process.env.
  return resolveNativeInputConfiguration(
    request.nativeInput ?? readNativeInputConfigurationFromEnv()
  );
}

const finalizedRepositoryStreamMetadata = new WeakMap<
  GraphCompositionRequest,
  () => readonly GraphCompositionSource[]
>();

/** Internal repository-build boundary; not part of the public compose request. */
export async function composeGraphWithFinalizedStreamMetadata(
  request: GraphCompositionRequest,
  ports: GraphExecutionPorts,
  finalized: () => readonly GraphCompositionSource[]
): Promise<GraphCompositionResult> {
  finalizedRepositoryStreamMetadata.set(request, finalized);
  try {
    return await composeGraph(request, ports);
  } finally {
    finalizedRepositoryStreamMetadata.delete(request);
  }
}

export async function composeGraph(
  request: GraphCompositionRequest,
  ports: GraphExecutionPorts
): Promise<GraphCompositionResult> {
  return runWithOwnedComposeMeasurement(() =>
    runWithComposeCanonicalIntern(() => composeGraphWithIntern(request, ports))
  );
}

async function composeGraphWithIntern(
  request: GraphCompositionRequest,
  ports: GraphExecutionPorts
): Promise<GraphCompositionResult> {
  try {
    discardStagedCompositionPreparation();
    ownedCompose().factCanonicalKeyChars = 0;
    ownedCompose().factCodeUnitInversions = 0;
    ownedCompose().factNonAsciiKeys = 0;
    ownedCompose().factDigestMode = 'off';
    ownedCompose().canonicalBytes = 0;
    ownedCompose().rustRssBytes = 0;
    ownedCompose().boundaryBytes = 0;
    ownedCompose().fallbackReason = '';
    ownedCompose().suppressOwnedFactDigest = false;
    ownedCompose().publicationBytes = 0;
    ownedCompose().nodeCount = 0;
    ownedCompose().edgeCount = 0;
    ownedCompose().rustFacts = 0;
    ownedCompose().typescriptFacts = 0;
    ownedCompose().rssKnown = false;
    ownedCompose().retainedCanonicalBytes = 0;
    ownedCompose().simultaneousRssBytes = 0;
    ownedCompose().nativeWallMs = 0;
    const nativeRejection: { current: GraphCompositionNativeRejection } = {
      current: { phase: 'none' },
    };
    const nativeStage = {
      ingestMs: 0,
      digestMs: 0,
      edgeMs: 0,
      publishMs: 0,
      partitionCount: 0,
      incrementalStatsKnown: false,
      encodedPartitions: 0,
      touchedPartitions: 0,
      affectedFacts: 0,
      parsedFacts: 0,
      simultaneousRssKnown: false,
      simultaneousRssBytes: 0,
      transport: undefined as OwnedCompositionComplete['transport'],
    };
    ports.cancellation.throwIfAborted();
    const ontology = validateGraphOntologyProfile(request.ontology);
    if (!ontology.accepted) return failure('invalid-input', ontology.issues);
    if (
      typeof request.policy.id !== 'string' ||
      request.policy.id.length === 0 ||
      typeof request.policy.version !== 'string' ||
      request.policy.version.length === 0 ||
      typeof request.policy.architectureEpoch !== 'string' ||
      request.policy.architectureEpoch.length === 0 ||
      !Number.isFinite(request.policy.minimumConfidence) ||
      request.policy.minimumConfidence < 0 ||
      request.policy.minimumConfidence > 1 ||
      !Number.isInteger(request.policy.maxFacts) ||
      request.policy.maxFacts <= 0 ||
      request.policy.maxFacts > MAX_COMPOSITION_FACTS ||
      !Number.isInteger(request.policy.maxEdges) ||
      request.policy.maxEdges <= 0 ||
      request.policy.maxEdges > MAX_COMPOSITION_EDGES ||
      !Number.isInteger(request.policy.workerTimeoutMs) ||
      request.policy.workerTimeoutMs <= 0 ||
      request.policy.workerTimeoutMs > MAX_WORKER_TIMEOUT_MS ||
      !Number.isInteger(request.policy.maxWorkerOutputBytes) ||
      request.policy.maxWorkerOutputBytes <= 0 ||
      request.policy.maxWorkerOutputBytes > MAX_WORKER_OUTPUT_BYTES ||
      !['reject', 'accept-with-evidence'].includes(request.policy.inferredClaims) ||
      !['reject', 'accept-as-unresolved'].includes(request.policy.unknownFreshness) ||
      !Array.isArray(request.policy.functionalRelations) ||
      new Set(request.policy.functionalRelations).size !==
        request.policy.functionalRelations.length ||
      request.policy.functionalRelations.some(
        (relation) => !request.ontology.relations.some((candidate) => candidate.kind === relation)
      )
    ) {
      return failure('invalid-input', [
        issue(
          'GRAPH_COMPOSITION_POLICY_INVALID',
          '/policy',
          'Composition policy bounds are invalid.'
        ),
      ]);
    }

    if (!Array.isArray(request.sources) || request.sources.length > MAX_COMPOSITION_SOURCES) {
      return failure('resource-limit', [
        issue(
          'GRAPH_COMPOSITION_SOURCE_LIMIT',
          '/sources',
          'Composition sources exceed the fixed safety limit.'
        ),
      ]);
    }
    const admitStartedAt = performance.now();
    const admitted = admitCompositionSources(request.sources, ports);
    const admitMs = Math.max(0, Math.round(performance.now() - admitStartedAt));
    if (!admitted.accepted) return failure('invalid-input', admitted.issues);
    seedAdmittedFacts(admitted.value);
    const admittedSources = [...admitted.value];
    // Provider batches can be much larger than the standalone canonical-value
    // budget. Their admitted identity is the deterministic ordering key; the
    // complete payload is still bound by the semantic digests below.
    const normalizedSources = [...admittedSources].sort((left, right) =>
      `${left.manifest.id}\u0000${left.manifest.version}\u0000${left.batch.batchId}`.localeCompare(
        `${right.manifest.id}\u0000${right.manifest.version}\u0000${right.batch.batchId}`
      )
    );
    const sourceIdentities = normalizedSources.map(
      (source) => `${source.manifest.id}@${source.manifest.version}:${source.batch.batchId}`
    );
    if (new Set(sourceIdentities).size !== sourceIdentities.length) {
      return failure('invalid-input', [
        issue(
          'GRAPH_COMPOSITION_SOURCE_DUPLICATE',
          '/sources',
          'Provider batch identities must be globally unique within a composition.'
        ),
      ]);
    }
    const factCount = normalizedSources.reduce(
      (total, source) => total + source.batch.facts.length,
      0
    );
    if (factCount > request.policy.maxFacts) {
      return failure('resource-limit', [
        issue(
          'GRAPH_COMPOSITION_FACT_LIMIT',
          '/sources',
          'Admitted facts exceed the composition policy limit.'
        ),
      ]);
    }

    const nativeInput = resolvedNativeInput(request);
    const normalizedRequest = { ...request, sources: normalizedSources, nativeInput };
    const lineageIssues = validateLineages(normalizedRequest);
    if (lineageIssues.length > 0) return failure('invalid-input', lineageIssues);
    if (nativeInput.kernelRequested) {
      const ownedStartedAt = performance.now();
      const useResidentSession =
        !process.env.WORKSPAI_GRAPH_COMPOSE_FAULT &&
        !process.env.WORKSPAI_GRAPH_CHILD_FAULT &&
        !process.env.WORKSPAI_GRAPH_COMPOSE_BIN;
      const owned = useResidentSession
        ? await composeThroughResidentSession(
            normalizedRequest,
            semanticFactCanonical,
            ports.clock.now().toISOString(),
            ports.cancellation,
            ports.signal,
            {
              materialize:
                request.materializeNativeSnapshot === true ||
                process.env.WORKSPAI_GRAPH_COMPOSE_COMPAT === '1',
            }
          )
        : await composeOwnedGraph(
            normalizedRequest,
            semanticFactCanonical,
            ports.clock.now().toISOString(),
            ports.cancellation,
            ports.signal,
            {
              materialize:
                request.materializeNativeSnapshot === true ||
                process.env.WORKSPAI_GRAPH_COMPOSE_COMPAT === '1',
            }
          );
      if (owned.status === 'complete') {
        nativeStage.ingestMs = owned.ingestMs;
        nativeStage.digestMs = owned.digestMs;
        nativeStage.edgeMs = owned.edgeMs;
        nativeStage.publishMs = owned.publishMs;
        nativeStage.partitionCount = owned.partitionCount;
        nativeStage.incrementalStatsKnown = owned.incrementalStatsKnown;
        nativeStage.encodedPartitions = owned.encodedPartitions;
        nativeStage.touchedPartitions = owned.touchedPartitions;
        nativeStage.affectedFacts = owned.affectedFacts;
        nativeStage.parsedFacts = owned.parsedFacts;
        nativeStage.simultaneousRssKnown = owned.simultaneousRssKnown;
        nativeStage.simultaneousRssBytes = owned.simultaneousRssBytes;
        nativeStage.transport = owned.transport;
      }
      if (owned.status === 'complete') {
        ownedCompose().nativeWallMs = Math.max(0, Math.round(performance.now() - ownedStartedAt));
        const published = await publishOwnedComposition(
          normalizedRequest,
          normalizedSources,
          owned,
          ports,
          admitMs,
          ownedCompose().nativeWallMs,
          finalizedRepositoryStreamMetadata.get(request)
        );
        if (published) {
          return published;
        }
        return failure(
          'composition-failed',
          [
            issue(
              'GRAPH_NATIVE_PUBLICATION_FAILED',
              '/composition',
              'Native snapshot publication failed before the kernel result could be published.'
            ),
          ],
          {
            rejection: {
              phase: 'validation',
              code: ownedCompose().fallbackReason || 'validation',
            },
            boundaryBytes: owned.boundaryBytes,
            rustFacts: owned.rustFacts,
            typescriptFacts: 0,
            ...(owned.transport ? { transport: owned.transport } : {}),
          }
        );
      } else if (owned.kind === 'provider-admission') {
        const rejection: GraphCompositionNativeRejection = {
          phase: 'provider-admission',
          issues: Object.freeze([...owned.issues]),
        };
        nativeRejection.current = rejection;
        return failure('invalid-input', [...owned.issues], {
          rejection,
          boundaryBytes: owned.boundaryBytes,
          rustFacts: owned.rustFacts,
          typescriptFacts: owned.typescriptFacts,
        });
      } else if (owned.code === 'cancelled') {
        return failure(
          'cancelled',
          [
            issue(
              'GRAPH_COMPOSITION_CANCELLED',
              '',
              'Native composition was cancelled before publication.'
            ),
          ],
          {
            rejection: { phase: 'infrastructure', code: owned.code },
            boundaryBytes: owned.boundaryBytes,
            rustFacts: owned.rustFacts,
            typescriptFacts: owned.typescriptFacts,
          }
        );
      } else if (owned.code === 'stream-incomplete') {
        return failure(
          'invalid-input',
          [
            issue(
              'GRAPH_COMPOSITION_STREAM_INCOMPLETE',
              '/sources',
              'Partition streaming stopped before a complete generation was available for fallback.'
            ),
          ],
          {
            rejection: { phase: 'infrastructure', code: owned.code },
            ...(owned.kind === 'infrastructure' && owned.causeCode !== undefined
              ? { causeCode: owned.causeCode }
              : {}),
            boundaryBytes: owned.boundaryBytes,
            rustFacts: owned.rustFacts,
            typescriptFacts: owned.typescriptFacts,
            ...(owned.kind === 'infrastructure' && owned.transport
              ? { transport: owned.transport }
              : {}),
          }
        );
      } else {
        const code = ownedFallbackCode(owned);
        const attempt: GraphCompositionNativeAttempt = {
          rejection: { phase: 'infrastructure', code },
          boundaryBytes: owned.boundaryBytes,
          rustFacts: owned.rustFacts,
          typescriptFacts: owned.typescriptFacts,
          ...(owned.kind === 'infrastructure' && owned.transport
            ? { transport: owned.transport }
            : {}),
        };
        if (normalizedRequest.streamSources) {
          return failure(
            'composition-failed',
            [
              issue(
                'GRAPH_NATIVE_STREAM_COMPOSITION_FAILED',
                '/composition',
                `Native kernel composition failed (${code}); streamed builds do not fall back to a partial graph.`
              ),
            ],
            attempt
          );
        }
        ownedCompose().factDigestMode = 'fallback';
        ownedCompose().fallbackReason = code;
        nativeRejection.current = {
          phase: 'infrastructure',
          code,
        };
        ownedCompose().boundaryBytes = owned.boundaryBytes;
        ownedCompose().rustFacts = owned.rustFacts;
        ownedCompose().typescriptFacts = owned.typescriptFacts;
      }
      ownedCompose().suppressOwnedFactDigest = true;
    }
    const shardPlan =
      ports.workers.serializesTasks === false
        ? { status: 'ready' as const, shards: Object.freeze([normalizedSources]) }
        : planGraphCompositionShards(normalizedSources, request.policy.maxWorkerOutputBytes);
    if (shardPlan.status === 'failed') {
      return failure('resource-limit', [issue(shardPlan.code, '/sources', shardPlan.message)]);
    }

    const executeWorker = (input: GraphCompositionRequest) =>
      ports.workers.execute<GraphCompositionRequest, PreparedComposition>({
        task: GRAPH_REFERENCE_COMPOSITION_TASK,
        input,
        timeoutMs: request.policy.workerTimeoutMs,
        maxOutputBytes: request.policy.maxWorkerOutputBytes,
        ...(ports.signal ? { signal: ports.signal } : {}),
      });

    const workerStartedAt = performance.now();
    let compactOutput: PreparedComposition;
    let durationMs = 0;
    let inputBytes = 0;
    let outputBytes = 0;
    if (shardPlan.shards.length <= 1) {
      const patched = tryPatchPreparedComposition(normalizedRequest);
      if (patched) {
        compactOutput = patched;
        durationMs = 0;
        inputBytes = 0;
        outputBytes = 1;
      } else {
        const workerResult = await executeWorker(normalizedRequest);
        recordGraphDataMovement('workerTransferred');
        const workerFailure = compositionWorkerFailure(workerResult);
        if (workerFailure) return workerFailure;
        compactOutput = workerResult.output as PreparedComposition;
        durationMs = workerResult.metrics.durationMs;
        inputBytes = workerResult.metrics.inputBytes;
        outputBytes = workerResult.metrics.outputBytes;
      }
    } else {
      const freeze = freezeGraphCompositionIdentity(normalizedRequest);
      const freezeBudget = Math.max(1, Math.floor(request.policy.maxWorkerOutputBytes / 2));
      const freezeBytes = measureCanonicalGraphValueBytes(freeze, freezeBudget);
      if (!freezeBytes.accepted) {
        return failure('resource-limit', [
          issue(
            'GRAPH_COMPOSITION_IDENTITY_FREEZE_LIMIT',
            '/sources',
            'Global identity freeze exceeds half of the worker output budget.'
          ),
        ]);
      }
      const shardOutputs: PreparedComposition[] = [];
      for (const shardSources of shardPlan.shards) {
        ports.cancellation.throwIfAborted();
        await ports.scheduler.yield();
        const workerResult = await executeWorker({
          ...normalizedRequest,
          sources: shardSources,
          identityFreeze: freeze,
        });
        recordGraphDataMovement('workerTransferred');
        const workerFailure = compositionWorkerFailure(workerResult);
        if (workerFailure) return workerFailure;
        const shardOutput = workerResult.output as PreparedComposition;
        const measuredShard = measureCanonicalGraphValueBytes(
          shardOutput,
          request.policy.maxWorkerOutputBytes
        );
        if (!measuredShard.accepted) {
          return failure(
            measuredShard.issues[0]?.message.includes('byte budget exceeded')
              ? 'resource-limit'
              : 'composition-failed',
            measuredShard.issues
          );
        }
        if (workerResult.metrics.outputBytes > request.policy.maxWorkerOutputBytes) {
          return failure('resource-limit', [
            issue(
              'GRAPH_COMPOSITION_WORKER_BUDGET_INVALID',
              '/workers',
              'Composition worker metrics or actual output exceed the declared budget.'
            ),
          ]);
        }
        shardOutputs.push(shardOutput);
        durationMs += workerResult.metrics.durationMs;
        inputBytes += workerResult.metrics.inputBytes;
        outputBytes = Math.max(outputBytes, workerResult.metrics.outputBytes);
      }
      compactOutput = mergeShardedCompositionOutputs(
        freeze,
        shardOutputs,
        compositionFactOrder(normalizedRequest)
      );
    }
    const workerMs = Math.max(0, Math.round(performance.now() - workerStartedAt));
    const workerValidationStartedAt = performance.now();
    const probes: { at: string; rssBytes: number; heapUsedBytes: number }[] = [];
    const pushProbe = (at: string): void => {
      const snap = snapshotGraphBuildMemory(at);
      probes.push({ at, rssBytes: snap.rssBytes, heapUsedBytes: snap.heapUsedBytes });
    };
    pushProbe('after-worker');

    const workerOutputValidation = validateWorkerCompositionOutput(
      compactOutput,
      normalizedRequest
    );
    if (!workerOutputValidation.accepted) {
      return failure('composition-failed', workerOutputValidation.issues);
    }
    const compactPrepared = workerOutputValidation.value;
    const sharded = shardPlan.shards.length > 1;
    // In-process Node composition reports inputBytes 0 / outputBytes 1 and never
    // serialized the prepared graph, so the worker JSON byte budget does not apply.
    const inProcessComposition = inputBytes === 0 && outputBytes === 1;
    if (!sharded && !inProcessComposition) {
      const measuredOutput = measureCanonicalGraphValueBytes(
        compactPrepared,
        request.policy.maxWorkerOutputBytes
      );
      if (!measuredOutput.accepted) {
        return failure(
          measuredOutput.issues[0]?.message.includes('byte budget exceeded')
            ? 'resource-limit'
            : 'composition-failed',
          measuredOutput.issues
        );
      }
      if (measuredOutput.value > request.policy.maxWorkerOutputBytes) {
        return failure('resource-limit', [
          issue(
            'GRAPH_COMPOSITION_WORKER_BUDGET_INVALID',
            '/workers',
            'Composition worker metrics or actual output exceed the declared budget.'
          ),
        ]);
      }
    }
    if (
      !Number.isFinite(durationMs) ||
      durationMs < 0 ||
      !Number.isInteger(inputBytes) ||
      inputBytes < 0 ||
      !Number.isInteger(outputBytes) ||
      outputBytes < 0 ||
      outputBytes > request.policy.maxWorkerOutputBytes
    ) {
      return failure('resource-limit', [
        issue(
          'GRAPH_COMPOSITION_WORKER_BUDGET_INVALID',
          '/workers',
          'Composition worker metrics or actual output exceed the declared budget.'
        ),
      ]);
    }
    ports.cancellation.throwIfAborted();
    await ports.scheduler.yield();

    const workerValidationMs = Math.max(
      0,
      Math.round(performance.now() - workerValidationStartedAt)
    );
    const eligibilityStartedAt = performance.now();
    const knownFacts = new Map(
      normalizedSources.flatMap((source) =>
        source.batch.facts.map((fact) => [fact.factId, fact] as const)
      )
    );
    const prepared = rehydratePreparedComposition(compactPrepared, knownFacts);
    const decisions: GraphCompositionDecision[] = [...prepared.decisions];
    const eligibleCandidates: EdgeCandidate[] = [];
    for (const candidate of prepared.candidates) {
      const eligibleFacts: FactRecord[] = [];
      for (const record of candidate.facts) {
        const eligibility = assessFactEligibility(record.fact, normalizedRequest);
        if (eligibility.eligible) eligibleFacts.push(record);
        else {
          decisions.push({
            edgeKey: `${candidate.key}|fact:${record.fact.factId}`,
            state: eligibility.state,
            includedInGraph: false,
            factIds: [record.fact.factId],
            explanation: {
              code: eligibility.code,
              drivers: eligibility.drivers,
            },
          });
        }
      }
      if (eligibleFacts.length > 0) {
        eligibleCandidates.push({ ...candidate, facts: Object.freeze(eligibleFacts) });
      }
    }

    const eligibilityMs = Math.max(0, Math.round(performance.now() - eligibilityStartedAt));
    const lineageByFactId = lineageIndex(normalizedRequest.lineages);
    const semanticStartedAt = performance.now();
    const semanticBundle = await computeSemanticDigestBundle(
      normalizedSources,
      request.ontology,
      request.policy,
      ports,
      undefined,
      resolvedNativeInput(request)
    );
    const semanticDigests = {
      ontology: semanticBundle.ontology,
      proofPolicies: semanticBundle.proofPolicies,
      inputs: semanticBundle.inputs,
      facts: semanticBundle.facts,
      providers: semanticBundle.providers,
      compositionPolicy: semanticBundle.compositionPolicy,
    };
    const semanticDigestMs = Math.max(0, Math.round(performance.now() - semanticStartedAt));
    pushProbe('after-semantic-digest');

    const proofStartedAt = performance.now();
    const lineageDigest = derivationLineageDigest(normalizedRequest.lineages);
    const sessionAnchor = lastSessionCompositionAnchor();
    const boundAnchor =
      sessionAnchor &&
      sessionAnchor.lineageDigest.length > 0 &&
      sessionAnchor.lineageDigest === lineageDigest &&
      digestRefEqual(sessionAnchor.receipt.proofPolicySetDigest, semanticDigests.proofPolicies)
        ? sessionAnchor
        : undefined;
    const previousFactsById = boundAnchor ? indexAnchorFacts(boundAnchor.sources) : undefined;
    const previousEdgesByKey = new Map<string, GraphEdge>();
    if (boundAnchor?.graph && previousFactsById) {
      for (const edge of boundAnchor.graph.edges) {
        if (edge.state !== 'accepted') continue;
        previousEdgesByKey.set(`${edge.from}|${edge.relation}|${edge.to}`, edge);
      }
    }
    const reusedEdges = new Map<string, GraphEdge>();
    for (const candidate of eligibleCandidates) {
      const previous = previousEdgesByKey.get(candidate.key);
      if (
        previousFactsById &&
        previous &&
        sameEdgeFactIds(previous.facts, candidate.facts) &&
        edgeFactsSemanticallyBound(previousFactsById, candidate.facts)
      ) {
        reusedEdges.set(candidate.key, previous);
      }
    }
    const functional = new Set(request.policy.functionalRelations);
    const poisonedSlots = new Set<string>();
    for (const candidate of eligibleCandidates) {
      if (reusedEdges.has(candidate.key) || !functional.has(candidate.relation.kind)) continue;
      poisonedSlots.add(`${candidate.from.id}|${candidate.relation.kind}`);
    }
    if (poisonedSlots.size > 0) {
      for (const candidate of eligibleCandidates) {
        if (!reusedEdges.has(candidate.key) || !functional.has(candidate.relation.kind)) continue;
        if (poisonedSlots.has(`${candidate.from.id}|${candidate.relation.kind}`)) {
          reusedEdges.delete(candidate.key);
        }
      }
    }
    const evaluatedProofs = new Map(
      eligibleCandidates.flatMap((candidate) =>
        reusedEdges.has(candidate.key)
          ? []
          : [[candidate.key, evaluateProof(candidate, normalizedRequest, lineageByFactId)] as const]
      )
    );
    const competing = new Map<string, EdgeCandidate[]>();
    for (const candidate of eligibleCandidates) {
      if (!functional.has(candidate.relation.kind)) continue;
      const proof = evaluatedProofs.get(candidate.key);
      if (!proof || proof.state === 'insufficient' || proof.state === 'unresolved') continue;
      const key = `${candidate.from.id}|${candidate.relation.kind}`;
      const entries = competing.get(key) ?? [];
      entries.push(candidate);
      competing.set(key, entries);
    }

    const edges: GraphEdge[] = [];
    const disputes: { id: string; factIds: readonly string[] }[] = [];
    const evaluatedAt = ports.clock.now().toISOString();
    for (const candidate of eligibleCandidates) {
      ports.cancellation.throwIfAborted();
      const reused = reusedEdges.get(candidate.key);
      if (reused) {
        edges.push(reused);
        decisions.push({
          edgeKey: candidate.key,
          state: reused.state,
          includedInGraph: true,
          factIds: reused.facts,
          explanation: reused.explanation,
        });
        continue;
      }
      const proof = evaluatedProofs.get(candidate.key);
      if (!proof) throw new Error(`Proof evaluation is missing for ${candidate.key}.`);
      const competitors = competing.get(`${candidate.from.id}|${candidate.relation.kind}`) ?? [];
      const conflict = competitors.length > 1;
      const evidence = uniqueEvidence(candidate.facts);
      const factIds = sortUnique(candidate.facts.map(({ fact }) => fact.factId));
      const proofInput = candidate.facts.map(({ fact }) => ({
        factId: fact.factId,
        inputDigest: fact.inputDigest,
        evidence: fact.evidence,
      }));
      const edgeDigest = digestNow(candidate.key, ports) ?? (await digest(candidate.key, ports));
      const proofInputDigest =
        digestProofInput(candidate.facts, ports) ??
        digestNow(proofInput, ports) ??
        (await digest(proofInput, ports));
      const state = conflict
        ? 'disputed'
        : proof.state === 'insufficient'
          ? 'rejected'
          : proof.state === 'unresolved'
            ? 'unresolved'
            : 'accepted';
      const includedInGraph = state === 'accepted' || state === 'disputed';
      const drivers = conflict
        ? ['functional relation has multiple current targets', ...proof.drivers]
        : proof.drivers;
      decisions.push({
        edgeKey: candidate.key,
        state,
        includedInGraph,
        factIds,
        explanation: {
          code: conflict
            ? 'GRAPH_EDGE_FUNCTIONAL_CONFLICT'
            : `GRAPH_EDGE_${proof.state.toUpperCase()}`,
          drivers: Object.freeze([...drivers]),
        },
      });
      if (conflict) {
        disputes.push({
          id: `dispute:${edgeDigest.value.slice(0, 24)}`,
          factIds: sortUnique(
            competitors.flatMap((entry) => entry.facts.map(({ fact }) => fact.factId))
          ),
        });
      }
      if (!includedInGraph) continue;
      const counterEvidence = conflict
        ? uniqueEvidence(
            competitors
              .filter((entry) => entry.key !== candidate.key)
              .flatMap((entry) => entry.facts)
          )
        : [];
      edges.push({
        id: `edge:${edgeDigest.value.slice(0, 32)}`,
        relation: candidate.relation.kind,
        semantics: candidate.relation.semantics,
        from: candidate.from.id,
        to: candidate.to.id,
        state,
        facts: factIds,
        derivations: sortUnique(
          candidate.facts.map(({ fact }) => fact.derivation)
        ) as GraphEdge['derivations'],
        proof: {
          policy: candidate.relation.proofPolicy,
          state: conflict ? 'disputed' : proof.state,
          evidence,
          authorities: sortUnique(
            candidate.facts.map(({ fact }) => fact.authority)
          ) as GraphEdge['proof']['authorities'],
          corroborationGroups: evidenceGroups(candidate, lineageByFactId, proof.roots),
          counterEvidence,
          missingRequirements: proof.state === 'insufficient' ? proof.drivers : [],
          evaluatedAt,
          inputDigest: proofInputDigest,
          explanationCode: conflict
            ? 'GRAPH_EDGE_FUNCTIONAL_CONFLICT'
            : `GRAPH_EDGE_${proof.state.toUpperCase()}`,
        },
        freshness: aggregateFreshness(candidate.facts),
        confidence: meanConfidence(candidate.facts),
        explanation: {
          code: conflict ? 'GRAPH_EDGE_FUNCTIONAL_CONFLICT' : 'GRAPH_EDGE_ACCEPTED',
          drivers: Object.freeze([...drivers]),
        },
      });
      if (edges.length > request.policy.maxEdges) {
        return failure('resource-limit', [
          issue(
            'GRAPH_COMPOSITION_EDGE_LIMIT',
            '/policy/maxEdges',
            'Materialized edges exceed the composition policy limit.'
          ),
        ]);
      }
    }

    const edgeProofMs = Math.max(0, Math.round(performance.now() - proofStartedAt));
    pushProbe('after-edge-proof');
    recordGraphDataMovement('indexed', Math.max(1, edges.length));
    edges.sort((left, right) => left.id.localeCompare(right.id));
    decisions.sort((left, right) => left.edgeKey.localeCompare(right.edgeKey));
    const uniqueDisputes = [
      ...new Map(disputes.map((item) => [canonical(item.factIds), item])).values(),
    ].sort((left, right) => left.id.localeCompare(right.id));
    const generatedAt = evaluatedAt;
    const generationBase = {
      graphSchema: GRAPH_CANONICAL_GRAPH_CONTRACT,
      architectureEpoch: request.policy.architectureEpoch,
      ontologySetDigest: semanticDigests.ontology,
      proofPolicySetDigest: semanticDigests.proofPolicies,
      inputsDigest: semanticDigests.inputs,
      factSetDigest: semanticDigests.facts,
      providerSetDigest: semanticDigests.providers,
      compositionPolicyDigest: semanticDigests.compositionPolicy,
    };
    const graphPayload = {
      graphVersion: GRAPH_CANONICAL_GRAPH_CONTRACT.version,
      generation: generationBase,
      ontology: [{ id: request.ontology.id, version: request.ontology.version }],
      nodes: prepared.nodes,
      edges,
      assertions: [],
      disputes: uniqueDisputes,
      unresolved: prepared.unresolved,
      diagnostics: prepared.diagnostics,
    };
    const contentStartedAt = performance.now();
    const contentDigest = await digest(
      {
        ...graphPayload,
        edges: graphPayload.edges.map((edge) => {
          const proof = {
            policy: edge.proof.policy,
            state: edge.proof.state,
            evidence: edge.proof.evidence,
            corroborationGroups: edge.proof.corroborationGroups,
            counterEvidence: edge.proof.counterEvidence,
            missingRequirements: edge.proof.missingRequirements,
            inputDigest: edge.proof.inputDigest,
            explanationCode: edge.proof.explanationCode,
          };
          return {
            ...edge,
            proof,
            freshness: {
              status: edge.freshness.status,
              ...(edge.freshness.renewal ? { renewal: edge.freshness.renewal } : {}),
            },
          };
        }),
      },
      ports
    );
    const contentDigestMs = Math.max(0, Math.round(performance.now() - contentStartedAt));
    pushProbe('after-content-digest');
    const generation: GraphGeneration = {
      reference: {
        id: `generation:${contentDigest.value.slice(0, 32)}`,
        generatedAt,
        contentDigest,
        ...(request.previousGeneration ? { parents: [request.previousGeneration.id] } : {}),
      },
      ...generationBase,
    };
    const graphDraft = {
      contract: GRAPH_CANONICAL_GRAPH_CONTRACT,
      ...graphPayload,
      generation,
    };

    const proofStates: Record<GraphProofState, number> = {
      supported: 0,
      corroborated: 0,
      verified: 0,
      disputed: 0,
      insufficient: 0,
      unresolved: 0,
    };
    for (const edge of edges) proofStates[edge.proof.state] += 1;
    for (const decision of decisions) {
      if (decision.includedInGraph) continue;
      if (decision.state === 'unresolved') proofStates.unresolved += 1;
      else if (decision.state === 'rejected') proofStates.insufficient += 1;
    }
    const connected = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
    const qualityDraft: GraphQualityReport = {
      contract: GRAPH_QUALITY_CONTRACT,
      generation: generation.reference,
      integrity:
        prepared.unresolved.length > 0 ||
        uniqueDisputes.length > 0 ||
        normalizedSources.some((source) => source.batch.unknownZones.length > 0) ||
        decisions.some((decision) => decision.state !== 'accepted')
          ? 'attention'
          : 'pass',
      determinism: 'pass',
      incrementalEquivalence: 'not-assessed',
      coverage: Object.freeze(
        aggregateCoverage(normalizedSources).map((entry) => ({
          dimension: entry.dimension,
          ...(entry.expected && entry.expected > 0
            ? { ratio: Math.min(1, entry.observed / entry.expected) }
            : {}),
          status: (entry.expected === undefined || entry.observed >= entry.expected
            ? 'pass'
            : 'attention') as GraphQualityVerdict,
        }))
      ),
      proofStates,
      unknownZones: Object.freeze(
        uniqueCanonical(
          normalizedSources.flatMap((source) =>
            source.batch.unknownZones.map((zone) =>
              structurizeUnknownZone(zone, {
                provider: source.manifest.id,
                stage: 'provider-collect',
              })
            )
          )
        )
      ),
      unsupportedZones: Object.freeze(
        uniqueCanonical(
          normalizedSources.flatMap((source) =>
            source.batch.unsupportedZones.map((zone) =>
              structurizeUnknownZone(zone, {
                provider: source.manifest.id,
                stage: 'provider-collect',
              })
            )
          )
        )
      ),
      staleZones: Object.freeze(
        uniqueCanonical(
          normalizedSources.flatMap((source) =>
            source.batch.facts
              .filter((fact) => fact.freshness.status === 'stale')
              .map((fact) => ({ scope: fact.factId, reason: 'fact freshness is stale' }))
          )
        )
      ),
      conflicts: Object.freeze(uniqueDisputes),
      orphans: Object.freeze(prepared.nodes.filter((node) => !connected.has(node.id))),
      providerFailures: Object.freeze(
        uniqueCanonical(
          normalizedSources
            .filter((source) => source.batch.status === 'failed')
            .map((source) => ({
              providerId: source.manifest.id,
              code: 'GRAPH_PROVIDER_BATCH_FAILED',
            }))
        )
      ),
      releaseClaims: Object.freeze([]),
    };

    const graphValidationStartedAt = performance.now();
    const graphValidation = validateCanonicalGraph(graphDraft, request.ontology);
    if (!graphValidation.accepted) return failure('composition-failed', graphValidation.issues);
    const qualityValidation = validateGraphQualityReport(qualityDraft);
    if (!qualityValidation.accepted) return failure('composition-failed', qualityValidation.issues);
    const graphValidationMs = Math.max(0, Math.round(performance.now() - graphValidationStartedAt));
    const qualityDigestStartedAt = performance.now();
    const qualityDigest = await digest(
      {
        integrity: qualityDraft.integrity,
        coverage: qualityDraft.coverage,
        proofStates: qualityDraft.proofStates,
        unknownZones: qualityDraft.unknownZones,
        unsupportedZones: qualityDraft.unsupportedZones,
        staleZones: qualityDraft.staleZones,
        conflicts: qualityDraft.conflicts,
        orphans: qualityDraft.orphans,
        providerFailures: qualityDraft.providerFailures,
      },
      ports
    );
    const qualityDigestMs = Math.max(0, Math.round(performance.now() - qualityDigestStartedAt));
    const freezeStartedAt = performance.now();
    const receipt = Object.freeze({
      ...semanticReceiptFromBundle(request.policy.architectureEpoch, semanticBundle),
      contentDigest: graphDraft.generation.reference.contentDigest,
      qualityDigest,
    });
    const published = deepFreeze({
      representation: 'materialized' as const,
      graph: graphDraft,
      quality: qualityDraft,
      decisions,
      semanticDigests,
      receipt,
    } satisfies GraphCompositionOutput);
    stageSessionCompositionPreparation({
      prepared: compactPrepared,
      factSetDigest: receipt.factSetDigest,
      proofPolicyDigest: receipt.proofPolicySetDigest,
      lineageDigest,
    });
    const freezeMs = Math.max(0, Math.round(performance.now() - freezeStartedAt));
    pushProbe('after-freeze');

    return {
      accepted: true,
      value: published,
      issues: [],
      timings: Object.freeze({
        admitMs,
        workerMs,
        workerValidationMs,
        eligibilityMs,
        semanticDigestMs,
        edgeProofMs,
        contentDigestMs,
        graphValidationMs,
        qualityDigestMs,
        freezeMs,
        canonicalKeyChars: ownedCompose().factCanonicalKeyChars,
        canonicalCodeUnitInversions: ownedCompose().factCodeUnitInversions,
        canonicalNonAsciiKeys: ownedCompose().factNonAsciiKeys,
        ownedFactDigest: ownedCompose().factDigestMode,
        ownedCanonicalBytes: ownedCompose().canonicalBytes,
        ownedRustRssBytes: ownedCompose().rustRssBytes,
        ownedBoundaryBytes: ownedCompose().boundaryBytes,
        ownedFallbackReason: ownedCompose().fallbackReason,
        ownedNativeRejection: nativeRejection.current,
        ownedIngestMs: nativeStage.ingestMs,
        ownedDigestMs: nativeStage.digestMs,
        ownedEdgeMs: nativeStage.edgeMs,
        ownedPublishMs: nativeStage.publishMs,
        ownedPartitionCount: nativeStage.partitionCount,
        ownedIncrementalStatsKnown: nativeStage.incrementalStatsKnown,
        ownedEncodedPartitions: nativeStage.encodedPartitions,
        ownedTouchedPartitions: nativeStage.touchedPartitions,
        ownedAffectedFacts: nativeStage.affectedFacts,
        ownedParsedFacts: nativeStage.parsedFacts,
        ownedPublicationBytes: ownedCompose().publicationBytes,
        ownedNodeCount: ownedCompose().nodeCount,
        ownedEdgeCount: ownedCompose().edgeCount,
        ownedRustFacts: ownedCompose().rustFacts,
        ownedTypescriptFacts: ownedCompose().typescriptFacts,
        ownedRssKnown: ownedCompose().rssKnown,
        ownedSimultaneousRssKnown: nativeStage.simultaneousRssKnown,
        ownedRetainedCanonicalBytes: ownedCompose().retainedCanonicalBytes,
        ownedSimultaneousRssBytes: nativeStage.simultaneousRssKnown
          ? nativeStage.simultaneousRssBytes
          : ownedCompose().simultaneousRssBytes,
        ...ownedNativeMeasurementTimingFields(
          {
            ingestMs: nativeStage.ingestMs,
            digestMs: nativeStage.digestMs,
            edgeMs: nativeStage.edgeMs,
            publishMs: nativeStage.publishMs,
            transport: nativeStage.transport,
          },
          ownedCompose().nativeWallMs
        ),
        probes: Object.freeze(probes.map((probe) => Object.freeze(probe))),
      }),
    };
  } catch (error) {
    discardStagedCompositionPreparation();
    if (ports.cancellation.aborted) {
      return failure('cancelled', [
        issue('GRAPH_COMPOSITION_CANCELLED', '', 'Composition was cancelled before publication.'),
      ]);
    }
    return failure('composition-failed', [
      issue(
        'GRAPH_COMPOSITION_FAILED',
        '',
        error instanceof Error ? error.message : 'Graph composition failed.'
      ),
    ]);
  }
}
