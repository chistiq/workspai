/** Workspace membership projection transport. Rust owns fact semantics and canonical fact records. */
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphNativePort } from '../ports/index.js';
import { executeImportCommand, packImportCommand } from '../ports/source-pipeline-wire.js';

const MAX_FACTS = 8_192;
const MAX_BYTES = 24 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export interface WorkspaceFactProjectionInput {
  readonly workspaceId: string;
  readonly providerId: string;
  readonly providerVersion: string;
  readonly scope: unknown;
  readonly projects: readonly {
    readonly projectIdentity: string;
    readonly projectScope: unknown;
    readonly generationId: string;
    readonly artifactRef: string;
    readonly membership: string;
    readonly digest: unknown;
  }[];
}

export interface WorkspaceFactProjection {
  readonly factCount: number;
  readonly factIds: readonly string[];
  readonly canonicalFacts: readonly string[];
}

export function projectWorkspaceFactsNative(
  native: Pick<GraphNativePort, 'sourcePipelineCommand'>,
  input: WorkspaceFactProjectionInput
): WorkspaceFactProjection {
  if (!native.sourcePipelineCommand) throw new Error('workspace-native-unavailable');
  const encoded = canonicalizeGraphValue(input);
  if (!encoded.accepted) throw new Error('workspace-native-input');
  const response = executeImportCommand(
    native as GraphNativePort,
    packImportCommand(0, 51, [encoded.value])
  );
  return decodeWorkspaceFactProjection(response);
}

export interface WorkspaceMergedRecords {
  readonly nodes: readonly Record<string, unknown>[];
  readonly edges: readonly Record<string, unknown>[];
  readonly assertions: readonly Record<string, unknown>[];
  readonly disputes: readonly Record<string, unknown>[];
  readonly unresolved: readonly Record<string, unknown>[];
  readonly ontology: readonly unknown[];
  readonly diagnostics: readonly unknown[];
  readonly conflicts: readonly { readonly field: string; readonly id: string }[];
}

export interface WorkspaceNativeBundleInput {
  readonly nodes: readonly unknown[];
  readonly edges: readonly unknown[];
  readonly assertions: readonly unknown[];
  readonly disputes: readonly unknown[];
  readonly unresolved: readonly unknown[];
  readonly ontology: readonly unknown[];
  readonly diagnostics: readonly unknown[];
  readonly generation: Readonly<Record<string, unknown>>;
  readonly qualityContract: unknown;
  readonly qualities: readonly unknown[];
}

export type WorkspaceNativeBundle =
  | {
      readonly merged: WorkspaceMergedRecords;
      readonly conflicts: readonly { readonly field: string; readonly id: string }[];
      readonly generation?: never;
      readonly quality?: never;
    }
  | {
      readonly merged: WorkspaceMergedRecords;
      readonly conflicts: readonly [];
      readonly generation: Readonly<Record<string, unknown>>;
      readonly quality: Readonly<Record<string, unknown>>;
    };

/** Sends one immutable workspace graph envelope for Rust merge/hash/quality. */
export function buildWorkspaceNativeBundle(
  native: Pick<GraphNativePort, 'sourcePipelineCommand'>,
  input: WorkspaceNativeBundleInput
): WorkspaceNativeBundle {
  if (!native.sourcePipelineCommand) throw new Error('workspace-native-unavailable');
  const idOrder = (records: readonly unknown[]): readonly string[] =>
    records
      .map((record) => {
        if (typeof record !== 'object' || record === null || Array.isArray(record))
          throw new Error('workspace-native-bundle-order');
        const id = (record as Record<string, unknown>).id;
        if (typeof id !== 'string') throw new Error('workspace-native-bundle-order');
        return id;
      })
      .sort((left, right) => left.localeCompare(right));
  const canonicalOrder = (records: readonly unknown[]): readonly string[] =>
    records
      .map((record) => {
        const canonical = canonicalizeGraphValue(record);
        if (!canonical.accepted) throw new Error('workspace-native-bundle-order');
        return canonical.value;
      })
      .sort((left, right) => left.localeCompare(right));
  const envelope = {
    ...input,
    ordering: {
      nodes: idOrder(input.nodes),
      edges: idOrder(input.edges),
      assertions: idOrder(input.assertions),
      disputes: idOrder(input.disputes),
      unresolved: idOrder(input.unresolved),
      ontology: canonicalOrder(input.ontology),
      diagnostics: canonicalOrder(input.diagnostics),
    },
  };
  const encoded = canonicalizeGraphValue(envelope, { maxValues: 2_000_000 });
  if (!encoded.accepted) throw new Error('workspace-native-bundle-input');
  const bytes = executeImportCommand(
    native as GraphNativePort,
    packImportCommand(0, 55, [encoded.value])
  );
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES)
    throw new Error('workspace-native-bundle-size');
  let decoded: unknown;
  try {
    decoded = JSON.parse(utf8.decode(bytes)) as unknown;
  } catch {
    throw new Error('workspace-native-bundle-json');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded))
    throw new Error('workspace-native-bundle-shape');
  const value = decoded as Record<string, unknown>;
  const objectBytes = (entry: unknown): Uint8Array =>
    new TextEncoder().encode(JSON.stringify(entry));
  const merged = decodeWorkspaceMergedRecords(objectBytes(value.merged));
  if (merged.conflicts.length > 0) return Object.freeze({ merged, conflicts: merged.conflicts });
  return Object.freeze({
    merged,
    generation: decodeWorkspaceGeneration(objectBytes(value.generation)),
    quality: decodeWorkspaceQualityAggregate(objectBytes(value.quality)),
    conflicts: Object.freeze([]) as readonly [],
  });
}

export function decodeWorkspaceMergedRecords(bytes: Uint8Array): WorkspaceMergedRecords {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > 32 * 1024 * 1024
  )
    throw new Error('workspace-native-merge-size');
  let decoded: unknown;
  try {
    decoded = JSON.parse(utf8.decode(bytes)) as unknown;
  } catch {
    throw new Error('workspace-native-merge-json');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded))
    throw new Error('workspace-native-merge-shape');
  const value = decoded as Record<string, unknown>;
  const fields = ['nodes', 'edges', 'assertions', 'disputes', 'unresolved'] as const;
  const output = {} as Record<(typeof fields)[number], readonly Record<string, unknown>[]>;
  for (const field of fields) {
    const records = value[field];
    if (
      !Array.isArray(records) ||
      records.length > 200_000 ||
      records.some(
        (record) =>
          typeof record !== 'object' ||
          record === null ||
          Array.isArray(record) ||
          typeof (record as Record<string, unknown>).id !== 'string'
      )
    )
      throw new Error('workspace-native-merge-records');
    const ids = new Set<string>();
    for (const record of records as Record<string, unknown>[]) {
      const id = record.id as string;
      if (ids.has(id)) throw new Error('workspace-native-merge-duplicate-id');
      ids.add(id);
    }
    const sorted = [...(records as Record<string, unknown>[])].sort((left, right) =>
      (left.id as string).localeCompare(right.id as string)
    );
    output[field] = Object.freeze(sorted);
  }
  const canonicalFields = ['ontology', 'diagnostics'] as const;
  const canonicalOutput = {} as Record<(typeof canonicalFields)[number], readonly unknown[]>;
  for (const field of canonicalFields) {
    const records = value[field];
    if (!Array.isArray(records) || records.length > 200_000)
      throw new Error('workspace-native-merge-canonical-records');
    const keyed = records.map((record) => {
      const canonical = canonicalizeGraphValue(record);
      if (!canonical.accepted) throw new Error('workspace-native-merge-canonical-value');
      return { record, key: canonical.value };
    });
    const unique = new Set(keyed.map(({ key }) => key));
    if (unique.size !== keyed.length) throw new Error('workspace-native-merge-canonical-duplicate');
    canonicalOutput[field] = Object.freeze(
      keyed.sort((left, right) => left.key.localeCompare(right.key)).map(({ record }) => record)
    );
  }
  if (
    !Array.isArray(value.conflicts) ||
    value.conflicts.length > 200_000 ||
    value.conflicts.some(
      (conflict) =>
        typeof conflict !== 'object' ||
        conflict === null ||
        Array.isArray(conflict) ||
        !fields.includes((conflict as Record<string, unknown>).field as (typeof fields)[number]) ||
        typeof (conflict as Record<string, unknown>).id !== 'string'
    )
  )
    throw new Error('workspace-native-merge-conflicts');
  return Object.freeze({
    ...output,
    ...canonicalOutput,
    conflicts: Object.freeze(value.conflicts as { field: string; id: string }[]),
  });
}

export function decodeWorkspaceQualityAggregate(
  bytes: Uint8Array
): Readonly<Record<string, unknown>> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES)
    throw new Error('workspace-native-quality-size');
  let decoded: unknown;
  try {
    decoded = JSON.parse(utf8.decode(bytes)) as unknown;
  } catch {
    throw new Error('workspace-native-quality-json');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded))
    throw new Error('workspace-native-quality-shape');
  const value = decoded as Record<string, unknown>;
  const arrayKeys = [
    'coverage',
    'unknownZones',
    'unsupportedZones',
    'staleZones',
    'conflicts',
    'orphans',
    'providerFailures',
    'releaseClaims',
  ] as const;
  if (
    !value.contract ||
    typeof value.contract !== 'object' ||
    !value.generation ||
    typeof value.generation !== 'object' ||
    !['pass', 'attention', 'blocked'].includes(value.integrity as string) ||
    !['pass', 'blocked'].includes(value.determinism as string) ||
    value.incrementalEquivalence !== 'not-assessed' ||
    !value.proofStates ||
    typeof value.proofStates !== 'object' ||
    Array.isArray(value.proofStates)
  )
    throw new Error('workspace-native-quality-fields');
  for (const key of arrayKeys) {
    if (!Array.isArray(value[key]) || value[key].length > 200_000)
      throw new Error('workspace-native-quality-array');
  }
  const proofStates = value.proofStates as Record<string, unknown>;
  const expectedProofStates = [
    'supported',
    'corroborated',
    'verified',
    'disputed',
    'insufficient',
    'unresolved',
  ];
  if (
    Object.keys(proofStates).length !== expectedProofStates.length ||
    expectedProofStates.some(
      (state) => !Number.isSafeInteger(proofStates[state]) || (proofStates[state] as number) < 0
    )
  )
    throw new Error('workspace-native-quality-proof-states');
  return Object.freeze(value);
}

export function decodeWorkspaceGeneration(bytes: Uint8Array): Readonly<Record<string, unknown>> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES)
    throw new Error('workspace-native-generation-size');
  let decoded: unknown;
  try {
    decoded = JSON.parse(utf8.decode(bytes)) as unknown;
  } catch {
    throw new Error('workspace-native-generation-json');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded))
    throw new Error('workspace-native-generation-shape');
  const generation = decoded as Record<string, unknown>;
  const digestFields = [
    'ontologySetDigest',
    'proofPolicySetDigest',
    'inputsDigest',
    'factSetDigest',
    'providerSetDigest',
    'compositionPolicyDigest',
  ] as const;
  const validDigest = (value: unknown): boolean =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).algorithm === 'sha256' &&
    typeof (value as Record<string, unknown>).value === 'string' &&
    /^[a-f0-9]{64}$/u.test((value as Record<string, unknown>).value as string) &&
    (value as Record<string, unknown>).canonicalization === 'workspai.graph.canonical-json.v1';
  const reference = generation.reference;
  if (
    !generation.graphSchema ||
    typeof generation.graphSchema !== 'object' ||
    typeof generation.architectureEpoch !== 'string' ||
    digestFields.some((field) => !validDigest(generation[field])) ||
    typeof reference !== 'object' ||
    reference === null ||
    Array.isArray(reference)
  )
    throw new Error('workspace-native-generation-fields');
  const referenceValue = reference as Record<string, unknown>;
  if (
    typeof referenceValue.id !== 'string' ||
    !/^generation:[a-f0-9]{32}$/u.test(referenceValue.id) ||
    typeof referenceValue.generatedAt !== 'string' ||
    !validDigest(referenceValue.contentDigest) ||
    !Array.isArray(referenceValue.parents) ||
    referenceValue.parents.some((parent) => typeof parent !== 'string')
  )
    throw new Error('workspace-native-generation-reference');
  return Object.freeze(generation);
}

export function decodeWorkspaceFactProjection(bytes: Uint8Array): WorkspaceFactProjection {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8 || bytes.byteLength > MAX_BYTES)
    throw new Error('workspace-native-response-size');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (utf8.decode(bytes.subarray(0, 4)) !== 'WSF2') throw new Error('workspace-native-magic');
  const factCount = view.getUint32(4, true);
  if (factCount === 0 || factCount > MAX_FACTS) throw new Error('workspace-native-count');
  let at = 8;
  const factIds: string[] = [];
  const canonicalFacts: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < factCount; index += 1) {
    if (at + 4 > bytes.byteLength) throw new Error('workspace-native-truncated');
    const length = view.getUint32(at, true);
    at += 4;
    if (length === 0 || length > 512 || length > bytes.byteLength - at)
      throw new Error('workspace-native-id-length');
    const factId = utf8.decode(bytes.subarray(at, at + length));
    at += length;
    if (!/^[a-z0-9][a-z0-9._:/#@+\-]*$/u.test(factId) || seen.has(factId))
      throw new Error('workspace-native-id');
    seen.add(factId);
    if (at + 4 > bytes.byteLength) throw new Error('workspace-native-truncated');
    const factLength = view.getUint32(at, true);
    at += 4;
    if (factLength === 0 || factLength > MAX_BYTES || factLength > bytes.byteLength - at)
      throw new Error('workspace-native-fact-length');
    const canonicalFact = utf8.decode(bytes.subarray(at, at + factLength));
    at += factLength;
    let parsed: unknown;
    try {
      parsed = JSON.parse(canonicalFact) as unknown;
    } catch {
      throw new Error('workspace-native-fact-json');
    }
    const canonical = canonicalizeGraphValue(parsed);
    if (!canonical.accepted || canonical.value !== canonicalFact) {
      throw new Error('workspace-native-fact-canonical');
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('factId' in parsed) ||
      parsed.factId !== factId
    )
      throw new Error('workspace-native-fact-id-mismatch');
    factIds.push(factId);
    canonicalFacts.push(canonicalFact);
  }
  if (at !== bytes.byteLength) throw new Error('workspace-native-trailing');
  return Object.freeze({
    factCount,
    factIds: Object.freeze(factIds),
    canonicalFacts: Object.freeze(canonicalFacts),
  });
}
