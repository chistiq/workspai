import type {
  GraphEntityReference,
  GraphProviderCollectionRequest,
  GraphProviderInput,
  GraphUnknownZone,
  GraphWorkspaceFact,
} from '../contracts/index.js';
import {
  ownProductNestedValue,
  sealProductOwnedGraphFact,
} from '../domain/admitted-graph-facts.js';

const CURRENT_FRESHNESS = Object.freeze({ status: 'current' as const });
const DEFAULT_TRUTH_LIFECYCLE = Object.freeze({
  invalidatedBy: Object.freeze(['input-change', 'deletion'] as const),
});
const EMPTY_UNKNOWN_ZONES = Object.freeze([] as GraphUnknownZone[]);
const EVIDENCE_CACHE_LIMIT = 50_000;
const evidenceCache = new Map<string, GraphWorkspaceFact['evidence']>();
const provenanceCache = new Map<string, GraphWorkspaceFact['provenance']>();

function sharedEvidence(input: {
  readonly evidenceId: string;
  readonly sourceKind: string;
  readonly locator: string;
  readonly digest: GraphProviderInput['digest'];
}): GraphWorkspaceFact['evidence'] {
  const key = `${input.evidenceId}\0${input.sourceKind}\0${input.locator}\0${input.digest.algorithm}\0${input.digest.value}`;
  const cached = evidenceCache.get(key);
  if (cached) return cached;
  // Digest may be a borrowed caller object — own it before freezing into the
  // shared evidence entry so cache population cannot freeze caller aliases.
  const digest = ownProductNestedValue(input.digest);
  const evidence = Object.freeze([
    Object.freeze({
      id: input.evidenceId,
      sourceKind: input.sourceKind,
      relativeLocator: input.locator,
      digest,
    }),
  ]);
  if (evidenceCache.size >= EVIDENCE_CACHE_LIMIT) evidenceCache.clear();
  evidenceCache.set(key, evidence);
  return evidence;
}

function sharedProvenance(provider: {
  readonly id: string;
  readonly version: string;
}): GraphWorkspaceFact['provenance'] {
  const key = `${provider.id}\0${provider.version}`;
  const cached = provenanceCache.get(key);
  if (cached) return cached;
  const provenance = Object.freeze({ id: provider.id, version: provider.version });
  provenanceCache.set(key, provenance);
  return provenance;
}

function ownUnknownZones(
  zones: readonly GraphUnknownZone[] | undefined
): GraphWorkspaceFact['unknownZones'] {
  if (!zones || zones.length === 0) return EMPTY_UNKNOWN_ZONES;
  return zones.map((zone) => ownProductNestedValue(zone));
}

function ownExtensions(
  extensions: Readonly<Record<string, unknown>> | undefined
): Readonly<Record<string, unknown>> | undefined {
  if (!extensions) return undefined;
  return ownProductNestedValue(extensions);
}

export function createObservedEdgeFact(input: {
  readonly factId: string;
  readonly factType: string;
  readonly subject: GraphEntityReference;
  readonly predicate: string;
  readonly object: GraphEntityReference;
  readonly request: GraphProviderCollectionRequest;
  readonly source: GraphProviderInput;
  readonly provider: { readonly id: string; readonly version: string };
  readonly evidenceId: string;
  readonly sourceKind: string;
  readonly derivation: GraphWorkspaceFact['derivation'];
  readonly authority: GraphWorkspaceFact['authority'];
  readonly confidence: number;
  readonly unknownZones?: readonly GraphUnknownZone[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}): GraphWorkspaceFact {
  // Ownership boundary: reuse only nested values already product-admitted and
  // frozen. Borrowed mutable (or merely frozen-but-unadmitted) caller trees are
  // detached before seal so GraphQL/collect callers can keep mutating aliases.
  const evidence = sharedEvidence({
    evidenceId: input.evidenceId,
    sourceKind: input.sourceKind,
    locator: input.source.locator,
    digest: input.source.digest,
  });
  const inputDigest = evidence[0]?.digest;
  if (!inputDigest) {
    throw new Error('observed-edge-fact-evidence-digest');
  }
  const ownedExtensions = ownExtensions(input.extensions);
  return sealProductOwnedGraphFact({
    factId: input.factId,
    factType: input.factType,
    subject: ownProductNestedValue(input.subject),
    predicate: input.predicate,
    object: ownProductNestedValue(input.object),
    scope: ownProductNestedValue(input.request.scope),
    evidence,
    provenance: sharedProvenance(input.provider),
    derivation: input.derivation,
    authority: input.authority,
    confidence: input.confidence,
    freshness: CURRENT_FRESHNESS,
    truthLifecycle: DEFAULT_TRUTH_LIFECYCLE,
    observedAt: input.request.observedAt,
    partitionOwner: {
      locator: input.source.locator,
      observationOrigin: 'build-clock',
    },
    inputDigest,
    unknownZones: ownUnknownZones(input.unknownZones),
    ...(ownedExtensions ? { extensions: ownedExtensions } : {}),
  });
}

export function extensionOf(locator: string): string {
  const name = locator.slice(locator.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
}
