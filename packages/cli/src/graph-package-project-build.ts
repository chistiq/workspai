import path from 'node:path';
import { existsSync } from 'node:fs';

import {
  CORE_GRAPH_ONTOLOGY_PROFILE,
  GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
  GRAPH_STANDARD_REPO_BUILD_POLICY,
  WORKSPACE_IDENTITY_INPUT_LOCATOR,
  buildRepoGraph,
  createNodeGraphProductHostPorts,
  createIdentityObservingNativePort,
  createScopeContainmentProvider,
  createStandardRepositoryProviders,
  drainNativeQuery,
  NativeGraphQuerySession,
  runWithOwnedGraphProductBuildSession,
  type GraphProductBuildSession,
  type GraphRepoBuildResult,
} from './graph-package-runtime.js';

import type { PackageGraphShadowInput } from './graph-shadow-parity.js';

export interface PreparedPackageProjectBuildContext {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly workspaceId: string;
}

export interface PreparedNativeSourcePipelineMetrics {
  readonly eligibleInputs: number;
  readonly uniqueInputs: number;
  readonly consumers: number;
  readonly nativeExecution: number;
  readonly projectedLocators: number;
  readonly explicitFallback: number;
  readonly rejectedInputs: number;
  readonly typescriptFactProject: number;
  readonly typescriptCallBind: number;
  readonly typescriptIdentityHash: number;
}

export interface PreparedPackageProjectBuildResult {
  readonly status: 'complete' | 'partial' | 'failed' | 'cancelled';
  readonly diagnostics?: readonly { readonly code: string; readonly message: string }[];
  readonly inputFiles: number;
  readonly omittedFiles: number;
  readonly omittedBytes: number;
  readonly providerFacts: number;
  readonly nativeSourcePipeline?: PreparedNativeSourcePipelineMetrics;
  readonly nativeAttempt?: GraphRepoBuildResult['metrics']['nativeAttempt'];
  readonly comparison?: PackageGraphShadowInput;
  readonly semanticBinding?: {
    readonly sourceFixtureDigest: string;
    readonly providerProfileDigest: string;
    readonly graphPolicyDigest: string;
  };
  readonly nativeSnapshot?: {
    readonly snapshotId: string;
    readonly factDigest: string;
    readonly contentDigest: string;
    readonly nodeCount: number;
    readonly edgeCount: number;
    readonly query: 'paged';
    readonly firstPageRecords: number;
    readonly firstPageExhausted: boolean;
  };
}

const PORTABLE_PROJECT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const GRAPH_REPO_SCOPE_PROJECT_ID = /^[a-z0-9][a-z0-9._:/#@+-]{0,511}$/u;
// Caller-owned warm sessions reuse native snapshots without resolving identity
// again. Keep their observed evidence with that same session, never globally by id.
const sessionIdentityRenderings = new WeakMap<
  GraphProductBuildSession,
  {
    readonly values: Map<string, string>;
    bytes: number;
  }
>();

function graphRepoScopeProjectId(id: string): string {
  const normalized = id.normalize('NFC').toLowerCase();
  if (!GRAPH_REPO_SCOPE_PROJECT_ID.test(normalized) || normalized.length > 512) {
    throw new Error('Prepared Graph project context is invalid.');
  }
  return normalized;
}

function bundledReferenceWorkerUrl(): URL | undefined {
  for (const relative of [
    './internal/graph-reference-worker-entry.js',
    './graph-reference-worker-entry.js',
  ]) {
    const candidate = new URL(relative, import.meta.url);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function renderIdentityPreimage(
  input: Uint8Array,
  digest: string
): readonly [string, string] | null {
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(input);
  } catch {
    return null;
  }
  const parts = decoded.split('\0');
  if (parts.length !== 3) return null;
  const [namespace, kind, locator] = parts;
  if (!namespace || !kind || !locator) return null;
  return [
    `entity:${namespace}:${kind}:sha256:${digest}`,
    `entity:${namespace}:${kind}:${encodeURIComponent(locator)}`,
  ];
}

function queryRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      'GRAPH_NATIVE_QUERY_RECORD_INVALID: native query returned a non-object record.'
    );
  }
  return value as Record<string, unknown>;
}

function queryNodes(records: readonly unknown[]): PackageGraphShadowInput['graph']['nodes'] {
  return records.map((record) => {
    const value = queryRecord(record);
    if (typeof value.id !== 'string' || typeof value.kind !== 'string') {
      throw new Error('GRAPH_NATIVE_QUERY_RECORD_INVALID: native node is missing id or kind.');
    }
    const aliases = Array.isArray(value.aliases)
      ? value.aliases.map((alias) => {
          const item = queryRecord(alias);
          if (typeof item.id !== 'string') {
            throw new Error('GRAPH_NATIVE_QUERY_RECORD_INVALID: native node alias is missing id.');
          }
          return { id: item.id };
        })
      : undefined;
    return { id: value.id, kind: value.kind, ...(aliases ? { aliases } : {}) };
  });
}

function queryEdges(records: readonly unknown[]): PackageGraphShadowInput['graph']['edges'] {
  const digest = (
    value: unknown
  ): { algorithm?: string; canonicalization?: string; value?: string } | undefined => {
    if (value === undefined) return undefined;
    const record = queryRecord(value);
    if (
      record.algorithm !== 'sha256' ||
      typeof record.value !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(record.value)
    )
      throw new Error('GRAPH_NATIVE_QUERY_RECORD_INVALID: invalid proof digest.');
    return {
      algorithm: 'sha256',
      ...(typeof record.canonicalization === 'string'
        ? { canonicalization: record.canonicalization }
        : {}),
      value: record.value,
    };
  };
  const evidence = (item: unknown) => {
    const value = queryRecord(item);
    const artifact = value.artifact === undefined ? undefined : queryRecord(value.artifact);
    const producer = value.producer === undefined ? undefined : queryRecord(value.producer);
    return {
      ...(typeof value.id === 'string' ? { id: value.id } : {}),
      ...(typeof value.sourceKind === 'string' ? { sourceKind: value.sourceKind } : {}),
      ...(typeof value.pointer === 'string' ? { pointer: value.pointer } : {}),
      ...(typeof value.line === 'number' ? { line: value.line } : {}),
      ...(typeof value.column === 'number' ? { column: value.column } : {}),
      ...(typeof value.relativeLocator === 'string'
        ? { relativeLocator: value.relativeLocator }
        : {}),
      ...(value.digest ? { digest: digest(value.digest) } : {}),
      ...(artifact && typeof artifact.id === 'string' && typeof artifact.generationId === 'string'
        ? {
            artifact: {
              id: artifact.id,
              generationId: artifact.generationId,
              ...(typeof artifact.schemaId === 'string' ? { schemaId: artifact.schemaId } : {}),
              ...(typeof artifact.mediaType === 'string' ? { mediaType: artifact.mediaType } : {}),
              ...(typeof artifact.relativeLocator === 'string'
                ? { relativeLocator: artifact.relativeLocator }
                : {}),
            },
          }
        : {}),
      ...(producer && typeof producer.id === 'string'
        ? {
            producer: {
              id: producer.id,
              ...(typeof producer.version === 'string' ? { version: producer.version } : {}),
            },
          }
        : {}),
    };
  };
  return records.map((record) => {
    const value = queryRecord(record);
    const proof = queryRecord(value.proof);
    if (
      typeof value.id !== 'string' ||
      typeof value.from !== 'string' ||
      typeof value.to !== 'string' ||
      typeof value.relation !== 'string' ||
      !Array.isArray(proof.evidence)
    ) {
      throw new Error('GRAPH_NATIVE_QUERY_RECORD_INVALID: native edge is missing relation proof.');
    }
    return {
      id: value.id,
      from: value.from,
      to: value.to,
      relation: value.relation,
      ...(typeof value.state === 'string' ? { state: value.state } : {}),
      ...(Array.isArray(value.facts)
        ? { facts: value.facts.filter((item): item is string => typeof item === 'string') }
        : {}),
      ...(Array.isArray(value.derivations)
        ? {
            derivations: value.derivations.filter(
              (item): item is string => typeof item === 'string'
            ),
          }
        : {}),
      ...(value.freshness
        ? {
            freshness: (() => {
              const freshness = queryRecord(value.freshness);
              if (!['current', 'stale', 'unknown'].includes(String(freshness.status)))
                throw new Error('GRAPH_NATIVE_QUERY_RECORD_INVALID: invalid freshness.');
              return {
                status: freshness.status as 'current' | 'stale' | 'unknown',
                ...(typeof freshness.validUntil === 'string'
                  ? { validUntil: freshness.validUntil }
                  : {}),
                ...(typeof freshness.renewal === 'string' ? { renewal: freshness.renewal } : {}),
              };
            })(),
          }
        : {}),
      proof: {
        ...(proof.inputDigest ? { inputDigest: digest(proof.inputDigest) } : {}),
        ...(typeof proof.state === 'string' ? { state: proof.state } : {}),
        ...(typeof proof.evaluatedAt === 'string' ? { evaluatedAt: proof.evaluatedAt } : {}),
        ...(typeof proof.explanationCode === 'string'
          ? { explanationCode: proof.explanationCode }
          : {}),
        ...(Array.isArray(proof.missingRequirements)
          ? {
              missingRequirements: proof.missingRequirements.filter(
                (item): item is string => typeof item === 'string'
              ),
            }
          : {}),
        ...(proof.policy && typeof proof.policy === 'object' && !Array.isArray(proof.policy)
          ? {
              policy: (() => {
                const policy = proof.policy as Record<string, unknown>;
                if (typeof policy.id !== 'string' || typeof policy.version !== 'string')
                  throw new Error('GRAPH_NATIVE_QUERY_RECORD_INVALID: invalid proof policy.');
                return { id: policy.id, version: policy.version };
              })(),
            }
          : {}),
        ...(Array.isArray(proof.authorities)
          ? { authorities: proof.authorities.filter((item) => typeof item === 'string') }
          : {}),
        ...(Array.isArray(proof.corroborationGroups)
          ? {
              corroborationGroups: proof.corroborationGroups.map((item) => {
                const group = queryRecord(item);
                if (typeof group.root !== 'string' || !Array.isArray(group.evidence))
                  throw new Error(
                    'GRAPH_NATIVE_QUERY_RECORD_INVALID: invalid corroboration group.'
                  );
                return { root: group.root, evidence: group.evidence.map(evidence) };
              }),
            }
          : {}),
        ...(Array.isArray(proof.counterEvidence)
          ? { counterEvidence: proof.counterEvidence.map(evidence) }
          : {}),
        evidence: proof.evidence.map(evidence),
      },
    };
  });
}

function packageComparisonInput(
  result: {
    readonly graph?: PackageGraphShadowInput['graph'];
    readonly quality: {
      readonly unknownZones: PackageGraphShadowInput['quality']['unknownZones'];
      readonly unsupportedZones: PackageGraphShadowInput['quality']['unsupportedZones'];
      readonly omittedSubtrees?: PackageGraphShadowInput['quality']['omittedSubtrees'];
      readonly graph?: {
        readonly coverage: PackageGraphShadowInput['quality']['coverage'];
        readonly staleZones?: PackageGraphShadowInput['quality']['staleZones'];
        readonly conflicts?: PackageGraphShadowInput['quality']['conflicts'];
        readonly providerFailures?: PackageGraphShadowInput['quality']['providerFailures'];
      };
    };
    readonly compositionSources?: readonly {
      readonly batch: {
        readonly facts: readonly {
          readonly evidence: readonly { readonly relativeLocator?: string }[];
        }[];
      };
    }[];
  },
  identityRenderings: ReadonlyMap<string, string>
): PackageGraphShadowInput | undefined {
  if (!result.graph) return undefined;
  const rendered = Object.fromEntries(
    result.graph.nodes.map((node) => {
      const identity = identityRenderings.get(node.id);
      if (!identity)
        throw new Error('Canonical Graph identity was not observed at its digest port.');
      return [node.id, identity];
    })
  );
  return {
    graph: result.graph,
    quality: {
      unknownZones: result.quality.unknownZones,
      unsupportedZones: result.quality.unsupportedZones,
      coverage: result.quality.graph?.coverage ?? [],
      ...(result.quality.graph?.staleZones
        ? {
            staleZones: result.quality.graph.staleZones.map(({ scope, reason }) => ({
              scope,
              reason,
            })),
          }
        : {}),
      ...(result.quality.graph?.conflicts
        ? { conflicts: result.quality.graph.conflicts.map(({ id, factIds }) => ({ id, factIds })) }
        : {}),
      ...(result.quality.graph?.providerFailures
        ? {
            providerFailures: result.quality.graph.providerFailures.map(({ providerId, code }) => ({
              providerId,
              code,
            })),
          }
        : {}),
      omittedSubtrees: result.quality.omittedSubtrees,
    },
    evidenceLocators: [
      ...new Set(
        (result.compositionSources ?? []).flatMap((source) =>
          source.batch.facts.flatMap((fact) =>
            fact.evidence.flatMap((evidence) =>
              evidence.relativeLocator ? [evidence.relativeLocator] : []
            )
          )
        )
      ),
    ].sort((left, right) => left.localeCompare(right)),
    identityRenderings: rendered,
  };
}

/**
 * Builds the package Graph for a prepared project without publishing workspace
 * artifacts. The primary arm requires the resident Rust compact kernel; neither
 * arm falls back to the legacy CLI composer.
 *
 * Call-path ownership (one CLI command / request):
 *
 * | surface | session owner | builds / session | cache lifetime | reusable work | current benefit |
 * | standalone inspect | Graph CLI owned session via buildNodeRepoGraph | 1 | command | inventory+extract+compose | full-build path |
 * | query | none (reads an already built graph) | 0 | none | n/a | no rebuild |
 * | workspace graph shadow | this wrapper owns a session | 1 package build | command | full package build | no same-session warm |
 * | package primary | local replacement decision | 1 per project | command | Rust extraction and composition | installed CLI producer |
 * | prepared project build | this wrapper, or a caller-owned session | 1 | command | full package build | share only when the caller owns multiple related builds |
 * | incremental build | caller-owned session from the base build | 1+ | command | locator shards + skip-reread | product incremental path |
 * | repeated consumers in one command | caller must pass one owned session | N | command | extraction environment reuse | only when N>1 and environment matches |
 * | installed CLI execution | command process | typically 1 | process | none across processes | improve cold/full build, not synthetic warm |
 *
 * A daemon or on-disk cache is not introduced. Caller-owned sessions are never
 * disposed here. Owned sessions are disposed on success, failure, cancellation,
 * and thrown errors.
 */
export async function buildPreparedProjectPackageGraph(input: {
  readonly context: PreparedPackageProjectBuildContext;
  readonly signal?: AbortSignal;
  readonly workerUrl?: URL;
  readonly session?: GraphProductBuildSession;
  /** Production cutover: require the resident Rust compact kernel. */
  readonly primary?: boolean;
  readonly excludedProjectRoots?: readonly string[];
  readonly includeInput?: (locator: string) => boolean;
}): Promise<PreparedPackageProjectBuildResult> {
  if (
    typeof input.context.projectId !== 'string' ||
    typeof input.context.workspaceId !== 'string' ||
    !PORTABLE_PROJECT_ID.test(input.context.projectId) ||
    !PORTABLE_PROJECT_ID.test(input.context.workspaceId) ||
    !path.isAbsolute(input.context.projectRoot)
  ) {
    throw new Error('Prepared Graph project context is invalid.');
  }
  return runWithOwnedGraphProductBuildSession(input.session, async (session) => {
    const basePorts = createNodeGraphProductHostPorts({
      signal: input.signal,
      workerUrl: input.workerUrl ?? bundledReferenceWorkerUrl(),
      hashedContent: session.hashedContent,
    });
    const identityBytes = new TextEncoder().encode(
      JSON.stringify({ workspaceId: input.context.workspaceId })
    );
    const identityDigest = await basePorts.digest.digest(identityBytes);
    const identityInput = {
      locator: WORKSPACE_IDENTITY_INPUT_LOCATOR,
      mediaType: 'application/json',
      byteLength: identityBytes.byteLength,
      digest: { algorithm: 'sha256' as const, value: identityDigest },
    };
    let identityEvidence = sessionIdentityRenderings.get(session);
    if (!identityEvidence) {
      identityEvidence = { values: new Map<string, string>(), bytes: 0 };
      sessionIdentityRenderings.set(session, identityEvidence);
    }
    const identityRenderings = identityEvidence.values;
    const rememberIdentity = (id: string, rendered: string) => {
      const prior = identityRenderings.get(id);
      if (prior !== undefined && prior !== rendered)
        throw new Error('Native identity rendering collision.');
      if (prior === undefined) {
        // Include map/string allocation slack. A fixed 100k row ceiling was
        // smaller than a valid native graph; admission follows retained bytes.
        const bytes = Buffer.byteLength(id, 'utf8') + Buffer.byteLength(rendered, 'utf8') + 128;
        if (bytes > 128 * 1024 * 1024 - identityEvidence.bytes)
          throw new Error('Native identity rendering byte limit.');
        identityEvidence.bytes += bytes;
      }
      identityRenderings.set(id, rendered);
    };
    const native = await basePorts.loadNative?.();
    const observedNative = native
      ? createIdentityObservingNativePort(native, rememberIdentity)
      : undefined;
    const loadNative = async () => observedNative;
    const result = await buildRepoGraph({
      ...(input.primary
        ? {
            nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT,
          }
        : {}),
      root: path.resolve(input.context.projectRoot),
      scope: { kind: 'project', projectIds: [graphRepoScopeProjectId(input.context.projectId)] },
      ontology: CORE_GRAPH_ONTOLOGY_PROFILE,
      providers: Object.freeze([
        ...createStandardRepositoryProviders({ loadNative }),
        createScopeContainmentProvider({ loadNative }),
      ]),
      policy: GRAPH_STANDARD_REPO_BUILD_POLICY,
      ports: {
        ...basePorts,
        native: observedNative,
        loadNative,
        digest: {
          algorithm: 'sha256',
          digest: async (bytes) => {
            const digest = await basePorts.digest.digest(bytes);
            const observation = renderIdentityPreimage(bytes, digest);
            if (observation) rememberIdentity(...observation);
            return digest;
          },
          digestSync: (bytes) => {
            if (!basePorts.digest.digestSync) {
              throw new Error('Graph digest port must implement synchronous SHA-256.');
            }
            const digest = basePorts.digest.digestSync(bytes);
            const observation = renderIdentityPreimage(bytes, digest);
            if (observation) rememberIdentity(...observation);
            return digest;
          },
          createStreamingDigest: () => {
            const inner = basePorts.digest.createStreamingDigest?.();
            if (!inner) {
              throw new Error('Graph digest port must implement streaming SHA-256.');
            }
            return inner;
          },
        },
        fileSource: {
          inventory: async (inventoryRequest) => {
            const inventory = await basePorts.fileSource.inventory(inventoryRequest);
            return {
              ...inventory,
              inputs: [
                ...inventory.inputs.filter(
                  (file) =>
                    (input.includeInput?.(file.locator) ?? true) &&
                    !input.excludedProjectRoots?.some((root) => {
                      const absolute = path.resolve(input.context.projectRoot, file.locator);
                      return absolute === root || absolute.startsWith(`${root}${path.sep}`);
                    })
                ),
                identityInput,
              ],
            };
          },
          read: async (root, fileInput, options) => {
            if (fileInput.locator === WORKSPACE_IDENTITY_INPUT_LOCATOR) {
              if (fileInput.digest.value !== identityDigest) {
                throw new Error('Host workspace identity digest drifted.');
              }
              return identityBytes;
            }
            return basePorts.fileSource.read(root, fileInput, options);
          },
        },
      },
    });
    if (result.nativeSnapshot && !result.graph) {
      if (!result.compositionReceipt) {
        throw new Error(
          'GRAPH_NATIVE_SNAPSHOT_UNMATERIALIZED: native snapshot has no composition receipt.'
        );
      }
      const query = await NativeGraphQuerySession.open(result.nativeSnapshot);
      try {
        const nodes = queryNodes(await drainNativeQuery(query, 'nodes'));
        const edges = queryEdges(await drainNativeQuery(query, 'edges'));
        const unresolved = await drainNativeQuery(query, 'unresolved');
        const evidenceLocators = [
          ...new Set(
            edges.flatMap((edge) =>
              edge.proof.evidence.flatMap((evidence) =>
                evidence.relativeLocator ? [evidence.relativeLocator] : []
              )
            )
          ),
        ].sort((left, right) => left.localeCompare(right));
        const rendered = Object.fromEntries(
          nodes.map((node) => {
            const observed = identityRenderings.get(node.id);
            const alias = node.aliases?.find(
              (candidate) =>
                candidate.id.startsWith('entity:') && !candidate.id.includes(':sha256:')
            );
            const identity = observed ?? alias?.id;
            if (!identity) {
              throw new Error('Canonical Graph identity was not observed at its digest port.');
            }
            return [node.id, identity];
          })
        );
        const receipt = result.compositionReceipt;
        return {
          status: result.status,
          diagnostics: result.diagnostics,
          inputFiles: result.metrics.inputFiles,
          omittedFiles: result.metrics.omittedFiles,
          omittedBytes: result.metrics.omittedBytes,
          providerFacts: result.metrics.providerFacts,
          ...(result.metrics.nativeSourcePipeline
            ? { nativeSourcePipeline: result.metrics.nativeSourcePipeline }
            : {}),
          comparison: {
            graph: {
              contract: {
                id: receipt.graphSchema.id,
                version: receipt.graphSchema.version,
              },
              generation: {
                inputsDigest: receipt.inputsDigest,
                providerSetDigest: receipt.providerSetDigest,
                compositionPolicyDigest: receipt.compositionPolicyDigest,
              },
              nodes,
              edges,
              unresolved,
              disputes: (result.quality.graph?.conflicts ?? []).map(({ id, factIds }) => ({
                id,
                factIds,
              })),
              diagnostics: result.diagnostics.map((diagnostic) => ({ code: diagnostic.code })),
            },
            quality: {
              unknownZones: result.quality.unknownZones.map((zone) => ({
                code: zone.code,
                ...(zone.scope ? { scope: zone.scope } : {}),
              })),
              unsupportedZones: result.quality.unsupportedZones.map((zone) => ({
                code: zone.code,
                ...(zone.scope ? { scope: zone.scope } : {}),
              })),
              coverage: (result.quality.graph?.coverage ?? []).map((entry) => ({
                dimension: entry.dimension,
                status: entry.status,
              })),
              ...(result.quality.graph?.staleZones
                ? {
                    staleZones: result.quality.graph.staleZones.map(({ scope, reason }) => ({
                      scope,
                      reason,
                    })),
                  }
                : {}),
              ...(result.quality.graph?.conflicts
                ? {
                    conflicts: result.quality.graph.conflicts.map(({ id, factIds }) => ({
                      id,
                      factIds,
                    })),
                  }
                : {}),
              ...(result.quality.graph?.providerFailures
                ? {
                    providerFailures: result.quality.graph.providerFailures.map(
                      ({ providerId, code }) => ({ providerId, code })
                    ),
                  }
                : {}),
              ...(result.quality.omittedSubtrees
                ? { omittedSubtrees: result.quality.omittedSubtrees }
                : {}),
            },
            evidenceLocators,
            identityRenderings: rendered,
          },
          semanticBinding: {
            sourceFixtureDigest: `sha256:${receipt.inputsDigest.value}`,
            providerProfileDigest: `sha256:${receipt.providerSetDigest.value}`,
            graphPolicyDigest: `sha256:${receipt.compositionPolicyDigest.value}`,
          },
        };
      } finally {
        await query.close();
      }
    }
    const comparison = packageComparisonInput(result, identityRenderings);
    return {
      status: result.status,
      ...(result.metrics.nativeAttempt ? { nativeAttempt: result.metrics.nativeAttempt } : {}),
      diagnostics: result.diagnostics,
      inputFiles: result.metrics.inputFiles,
      omittedFiles: result.metrics.omittedFiles,
      omittedBytes: result.metrics.omittedBytes,
      providerFacts: result.metrics.providerFacts,
      ...(result.metrics.nativeSourcePipeline
        ? { nativeSourcePipeline: result.metrics.nativeSourcePipeline }
        : {}),
      ...(comparison ? { comparison } : {}),
      ...(result.graph
        ? {
            semanticBinding: {
              sourceFixtureDigest: `sha256:${result.graph.generation.inputsDigest.value}`,
              providerProfileDigest: `sha256:${result.graph.generation.providerSetDigest.value}`,
              graphPolicyDigest: `sha256:${result.graph.generation.compositionPolicyDigest.value}`,
            },
          }
        : {}),
    };
  });
}
