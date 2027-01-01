/**
 * Session inventory reuse is a host optimization, not cryptographic content
 * proof. Fingerprints include mtime/ctime/size/inode/device/mode captured with
 * the stable read that produced each digest. Equal fingerprints authorize
 * skipping a reread on the same repository identity and inventory policy only.
 * Content digests remain the published identity of admitted inputs.
 */
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphFileInventoryRequest, GraphFileInventoryResult } from '../ports/index.js';

import {
  compareInventoryMembership,
  inventoryMembershipIsComplete,
} from './inventory-membership.js';

export const GRAPH_SESSION_INVENTORY_SNAPSHOT_SCHEMA =
  'workspai.graph.session-inventory-snapshot.v2' as const;

export type GraphInventoryLocatorFingerprint = Readonly<{
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly byteLength: number;
  readonly ino: string;
  readonly dev: string;
  readonly mode: number;
}>;

export type GraphSessionInventoryPolicyBound = Readonly<{
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  readonly maxDepth: number;
  readonly maxDirectoryEntries: number;
  readonly excludedDirectories: readonly string[];
  readonly sensitiveFiles: 'omit-known';
}>;

/** Remembered complete inventory from a published session generation. */
export type GraphSessionInventorySnapshot = Readonly<{
  readonly schema: typeof GRAPH_SESSION_INVENTORY_SNAPSHOT_SCHEMA;
  /** Realpath (or unresolved root) identity; never published as graph identity. */
  readonly repositoryIdentity: string;
  readonly policy: GraphSessionInventoryPolicyBound;
  readonly inputs: readonly GraphProviderInput[];
  readonly membershipLocators: readonly string[];
  readonly locatorFingerprints: Readonly<Record<string, GraphInventoryLocatorFingerprint>>;
  readonly omittedFiles: number;
  readonly omittedBytes: number;
  readonly omittedFileAccounting?: GraphFileInventoryResult['omittedFileAccounting'];
  readonly omittedByteAccounting?: GraphFileInventoryResult['omittedByteAccounting'];
  readonly omittedSubtrees: GraphFileInventoryResult['omittedSubtrees'];
  readonly unknownZones: GraphFileInventoryResult['unknownZones'];
  readonly unsupportedZones: GraphFileInventoryResult['unsupportedZones'];
}>;

export function inventoryPolicyBoundFromRequest(
  request: Pick<
    GraphFileInventoryRequest,
    | 'maxFiles'
    | 'maxTotalBytes'
    | 'maxFileBytes'
    | 'maxDepth'
    | 'maxDirectoryEntries'
    | 'excludedDirectories'
    | 'sensitiveFiles'
  >
): GraphSessionInventoryPolicyBound {
  return Object.freeze({
    maxFiles: request.maxFiles,
    maxTotalBytes: request.maxTotalBytes,
    maxFileBytes: request.maxFileBytes,
    maxDepth: request.maxDepth,
    maxDirectoryEntries: request.maxDirectoryEntries,
    excludedDirectories: Object.freeze(
      [...request.excludedDirectories].map((name) => name.normalize('NFC')).sort()
    ),
    sensitiveFiles: request.sensitiveFiles,
  });
}

export function inventoryPolicyBoundsEqual(
  left: GraphSessionInventoryPolicyBound,
  right: GraphSessionInventoryPolicyBound
): boolean {
  return (
    left.maxFiles === right.maxFiles &&
    left.maxTotalBytes === right.maxTotalBytes &&
    left.maxFileBytes === right.maxFileBytes &&
    left.maxDepth === right.maxDepth &&
    left.maxDirectoryEntries === right.maxDirectoryEntries &&
    left.sensitiveFiles === right.sensitiveFiles &&
    left.excludedDirectories.length === right.excludedDirectories.length &&
    left.excludedDirectories.every((name, index) => name === right.excludedDirectories[index])
  );
}

export function locatorFingerprintsEqual(
  left: GraphInventoryLocatorFingerprint,
  right: GraphInventoryLocatorFingerprint
): boolean {
  return (
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.byteLength === right.byteLength &&
    left.ino === right.ino &&
    left.dev === right.dev &&
    left.mode === right.mode
  );
}

export function fingerprintFromStats(stat: {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly ino: bigint | number;
  readonly dev: bigint | number;
  readonly mode: number;
}): GraphInventoryLocatorFingerprint {
  return Object.freeze({
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    byteLength: stat.size,
    ino: String(stat.ino),
    dev: String(stat.dev),
    mode: stat.mode,
  });
}

export function freezeSessionInventorySnapshot(
  inventory: GraphFileInventoryResult,
  binding: {
    readonly repositoryIdentity: string;
    readonly policy: GraphSessionInventoryPolicyBound;
  }
): GraphSessionInventorySnapshot | undefined {
  if (!inventoryMembershipIsComplete(inventory)) return undefined;
  if (inventory.status !== 'complete') return undefined;
  if (!binding.repositoryIdentity.trim()) return undefined;
  const fingerprints = inventory.locatorFingerprints;
  if (!fingerprints || inventory.inputs.length === 0) return undefined;
  for (const input of inventory.inputs) {
    if (!fingerprints[input.locator]) return undefined;
    if (input.byteLength > binding.policy.maxFileBytes) return undefined;
  }
  const totalBytes = inventory.inputs.reduce((sum, input) => sum + input.byteLength, 0);
  if (
    inventory.inputs.length > binding.policy.maxFiles ||
    totalBytes > binding.policy.maxTotalBytes
  ) {
    return undefined;
  }
  return Object.freeze({
    schema: GRAPH_SESSION_INVENTORY_SNAPSHOT_SCHEMA,
    repositoryIdentity: binding.repositoryIdentity,
    policy: binding.policy,
    inputs: Object.freeze(inventory.inputs.map((input) => Object.freeze({ ...input }))),
    membershipLocators: Object.freeze([...(inventory.membershipLocators ?? [])]),
    locatorFingerprints: Object.freeze({ ...fingerprints }),
    omittedFiles: inventory.omittedFiles,
    omittedBytes: inventory.omittedBytes,
    ...(inventory.omittedFileAccounting
      ? { omittedFileAccounting: inventory.omittedFileAccounting }
      : {}),
    ...(inventory.omittedByteAccounting
      ? { omittedByteAccounting: inventory.omittedByteAccounting }
      : {}),
    omittedSubtrees: inventory.omittedSubtrees ?? Object.freeze([]),
    unknownZones: inventory.unknownZones,
    unsupportedZones: inventory.unsupportedZones,
  });
}

export function sessionInventoryReuseEligible(
  prior: GraphSessionInventorySnapshot,
  request: GraphFileInventoryRequest,
  repositoryIdentity: string
): boolean {
  if (prior.schema !== GRAPH_SESSION_INVENTORY_SNAPSHOT_SCHEMA) return false;
  if (prior.repositoryIdentity !== repositoryIdentity) return false;
  if (!inventoryPolicyBoundsEqual(prior.policy, inventoryPolicyBoundFromRequest(request))) {
    return false;
  }
  if (request.onlyLocators !== undefined || request.membershipProbe === true) return false;
  return true;
}

export function sessionInventoryMembershipUnchanged(
  prior: readonly string[],
  probe: GraphFileInventoryResult
): boolean {
  if (!inventoryMembershipIsComplete(probe)) return false;
  const comparison = compareInventoryMembership(prior, probe.membershipLocators ?? []);
  return comparison.added.length === 0 && comparison.removed.length === 0;
}

/** True when merged admitted inputs still satisfy the current inventory budgets. */
export function mergedInputsSatisfyInventoryBudgets(
  inputs: readonly GraphProviderInput[],
  policy: GraphSessionInventoryPolicyBound
): boolean {
  if (inputs.length > policy.maxFiles) return false;
  let total = 0;
  for (const input of inputs) {
    if (input.byteLength > policy.maxFileBytes) return false;
    total += input.byteLength;
    if (total > policy.maxTotalBytes) return false;
  }
  return true;
}
