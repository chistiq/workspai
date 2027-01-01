import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderInput,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../contracts/index.js';
import { sealProductOwnedGraphFact } from '../domain/admitted-graph-facts.js';
import { isOpenApiLocator } from './delivery-locators.js';
import { MATRIX_SOURCE_EXTENSIONS } from './matrix-source-language.js';
import { extensionOf } from './observed-edge-fact.js';
import { decodeUtf8, warning } from './provider-support.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import type { GraphNativePort } from '../ports/index.js';
import { parseOpenApiContractNative } from './openapi-contract-native.js';
import {
  adjudicateApiBindingsNative,
  projectApiBindingsNative,
  scanApiBindingsBatchNative,
} from './api-implementation-binding-native.js';

export const API_IMPLEMENTATION_BINDING_PROVIDER_ID =
  'workspai.graph.provider.api-implementation-binding';

const MAX_BYTES = 2 * 1024 * 1024;
export function createApiImplementationBindingProvider(
  options: {
    readonly native?: GraphNativePort;
    readonly loadNative?: () => Promise<GraphNativePort | undefined>;
  } = {}
): GraphProviderRuntime {
  const loadNative = options.native
    ? async () => options.native
    : (options.loadNative ??
      (async () => {
        const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
        return loadNodeBundledGraphNativePort();
      }));
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: API_IMPLEMENTATION_BINDING_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'OpenAPI operation implementation binding',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'endpoint'],
      relationKinds: ['implements'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['contract.api-implementation'],
      allowedClaims: ['observed'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 50_000, maxInputBytes: MAX_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['openapi-contracts', 'source-declarations'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) => isOpenApiLocator(locator));
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? [...manifest.supportedInputs] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const contracts = request.inputs
        .filter((input) => isOpenApiLocator(input.locator))
        .sort((left, right) => left.locator.localeCompare(right.locator));
      const sources = request.inputs
        .filter((input) => MATRIX_SOURCE_EXTENSIONS.has(extensionOf(input.locator)))
        .sort((left, right) => left.locator.localeCompare(right.locator));
      const facts: GraphFactBatch['facts'][number][] = [];
      const diagnostics: GraphDiagnostic[] = [];
      const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      const processing: GraphFactBatch['processing'][number][] = [];
      const contractSources = new Map<
        string,
        {
          input: GraphProviderInput;
          operations: readonly {
            operationId: string;
            title: string;
            method: string;
            route: string;
          }[];
        }
      >();
      const native = contracts.length > 0 ? await loadNative() : undefined;
      if (contracts.length > 0 && !native?.sourcePipelineCommand)
        throw new Error('api-binding-native-unavailable');

      for (const input of contracts) {
        if (request.signal?.aborted)
          throw new Error('API implementation collection was cancelled.');
        try {
          const source = await request.readInput(input, {
            maxBytes: MAX_BYTES,
            signal: request.signal,
          });
          const parsed = parseOpenApiContractNative(native!, input.locator, source);
          contractSources.set(input.locator, { input, operations: parsed.operations });
          processing.push({
            input: { locator: input.locator, digest: input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'api-implementation-binding', version: manifest.version },
            outcome: 'processed',
            outputDigest: input.digest,
            diagnostics: [],
          });
        } catch {
          const failure = warning(
            'graph.api-binding-contract-invalid',
            input.locator,
            'OpenAPI contract could not be admitted for implementation binding.'
          );
          diagnostics.push(failure);
          unknownZones.push({
            code: 'graph.api-binding-contract-unreadable',
            scope: input.locator,
            reason:
              'Implementation binding skipped this contract because it could not be admitted.',
          });
          processing.push({
            input: { locator: input.locator, digest: input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'api-implementation-binding', version: manifest.version },
            outcome: 'failed',
            diagnostics: [failure],
          });
        }
      }

      const operationSpecs = [...contractSources.entries()]
        .flatMap(([contractLocator, contract]) =>
          contract.operations.map((operation) => ({ ...operation, contractLocator }))
        )
        .sort((left, right) =>
          `${left.contractLocator}\u0000${left.operationId}\u0000${left.method}\u0000${left.route}`.localeCompare(
            `${right.contractLocator}\u0000${right.operationId}\u0000${right.method}\u0000${right.route}`
          )
        );
      const sourceLocators = sources.map((input) => input.locator);
      const candidates: { operationIndex: number; sourceIndex: number }[] = [];
      type ReadableSource = {
        readonly sourceIndex: number;
        readonly locator: string;
        readonly source: string;
      };
      type SourceOutcome =
        | { readonly status: 'pending' }
        | { readonly status: 'processed' }
        | { readonly status: 'failed' };
      const sourceOutcomes: SourceOutcome[] = sources.map(() => ({ status: 'pending' }));
      const SCAN_BATCH_BYTES = 8 * 1024 * 1024;
      let scanBatch: ReadableSource[] = [];
      let scanBatchBytes = 0;
      const flushScanBatch = (): void => {
        if (scanBatch.length === 0) return;
        const scans = scanApiBindingsBatchNative(native!, operationSpecs, scanBatch);
        if (scans.length !== scanBatch.length) throw new Error('api-binding-batch-count');
        for (const [index, scan] of scans.entries()) {
          const source = scanBatch[index]!;
          if (!scan.accepted) {
            sourceOutcomes[source.sourceIndex] = { status: 'failed' };
            continue;
          }
          sourceOutcomes[source.sourceIndex] = { status: 'processed' };
          for (const operationIndex of scan.operationIndexes)
            candidates.push({ operationIndex, sourceIndex: source.sourceIndex });
        }
        scanBatch = [];
        scanBatchBytes = 0;
      };
      for (const [sourceIndex, input] of sources.entries()) {
        if (request.signal?.aborted)
          throw new Error('API implementation collection was cancelled.');
        let source: string;
        let sourceBytes: number;
        try {
          const bytes = await request.readInput(input, {
            maxBytes: MAX_BYTES,
            signal: request.signal,
          });
          source = decodeUtf8(bytes);
          sourceBytes = bytes.byteLength;
        } catch {
          sourceOutcomes[sourceIndex] = { status: 'failed' };
          continue;
        }
        if (scanBatch.length > 0 && scanBatchBytes + sourceBytes! > SCAN_BATCH_BYTES)
          flushScanBatch();
        scanBatch.push({ sourceIndex, locator: input.locator, source: source! });
        scanBatchBytes += sourceBytes!;
      }
      flushScanBatch();

      for (const [sourceIndex, input] of sources.entries()) {
        const outcome = sourceOutcomes[sourceIndex];
        if (outcome?.status === 'processed') {
          processing.push({
            input: { locator: input.locator, digest: input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'api-implementation-binding', version: manifest.version },
            outcome: 'processed',
            outputDigest: input.digest,
            diagnostics: [],
          });
          continue;
        }
        if (outcome?.status !== 'failed') throw new Error('api-binding-source-outcome');
        const failure = warning(
          'graph.api-binding-source-unreadable',
          input.locator,
          'A handler candidate could not be admitted for operation-identifier binding.'
        );
        diagnostics.push(failure);
        unknownZones.push({
          code: 'graph.api-binding-source-unreadable',
          scope: input.locator,
          reason: 'A handler candidate could not be admitted for operation-identifier binding.',
        });
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'api-implementation-binding', version: manifest.version },
          outcome: 'failed',
          diagnostics: [failure],
        });
      }

      const adjudication = native
        ? adjudicateApiBindingsNative(native, operationSpecs, sourceLocators, candidates)
        : { matches: [], ambiguous: [], unbound: [] };
      for (const ambiguity of adjudication.ambiguous) {
        const operation = operationSpecs[ambiguity.operationIndex];
        if (!operation) throw new Error('api-binding-adjudication-operation');
        unknownZones.push({
          code: 'graph.api-binding-ambiguous',
          scope: operation.contractLocator,
          reason: `Multiple routed handlers named ${operation.operationId} were observed in ${ambiguity.sourceIndexes
            .map((index) => sourceLocators[index]!)
            .sort((left, right) => left.localeCompare(right))
            .join(', ')}; no implementation edge was selected.`,
        });
      }

      for (const operationIndex of adjudication.unbound) {
        const operation = operationSpecs[operationIndex];
        if (!operation) throw new Error('api-binding-adjudication-operation');
        unknownZones.push({
          code: 'graph.api-binding-unbound',
          scope: operation.contractLocator,
          reason: `No ${operation.method} ${operation.route} registration for handler ${operation.operationId} was observed for this contract.`,
        });
      }

      const orderedMatches = adjudication.matches.map(({ operationIndex, sourceIndex }) => {
        const operation = operationSpecs[operationIndex];
        const file = sources[sourceIndex];
        if (!operation || !file) throw new Error('api-binding-adjudication-owner');
        return { ...operation, file };
      });
      let nativeCompactBatch: GraphFactBatch['nativeCompactBatch'];
      if (orderedMatches.length > 0) {
        const projected = projectApiBindingsNative(
          native!,
          request.scope,
          manifest.id,
          manifest.version,
          orderedMatches.map((match) => ({
            title: match.title,
            method: match.method,
            route: match.route,
            locator: match.file.locator,
            digest: match.file.digest,
          }))
        );
        if (projected.factCount === 0) {
          // Identity rejection follows the existing resolver contract: omit only
          // the unsupported edge, while preserving the provider's other results.
        } else if (request.consumeObservedEdgeNativeCompact) {
          nativeCompactBatch = projected;
        } else {
          if (!native?.canonicalizeFactBatch)
            throw new Error('api-binding-materialization-unavailable');
          const decoded = native.canonicalizeFactBatch(projected.bytes);
          if (decoded.status !== 'complete' || decoded.canonical.length !== orderedMatches.length)
            throw new Error('api-binding-materialization-rejected');
          for (const [index, canonical] of decoded.canonical.entries()) {
            const parsed = JSON.parse(canonical) as GraphWorkspaceFact;
            if (parsed.factId !== projected.factIds[index])
              throw new Error('api-binding-materialization-id');
            const sourceIndex = projected.sourceIndexes[index];
            const owner = sourceIndex === undefined ? undefined : orderedMatches[sourceIndex];
            if (!owner) throw new Error('api-binding-materialization-owner');
            facts.push(
              sealProductOwnedGraphFact({
                ...parsed,
                observedAt: request.observedAt,
                partitionOwner: {
                  locator: owner.file.locator,
                  observationOrigin: 'build-clock',
                },
              })
            );
          }
        }
      }

      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeProviderCountBatchIdentity(manifest.id, contracts.length),
        scope: request.scope,
        inputs: processing.map((entry) => entry.input),
        facts,
        ...(nativeCompactBatch ? { nativeCompactBatch } : {}),
        diagnostics,
        coverage: [
          {
            dimension: 'openapi-operation-bindings',
            observed: nativeCompactBatch?.factCount ?? facts.length,
            expected: [...contractSources.values()].reduce(
              (count, contract) => count + contract.operations.length,
              0
            ),
          },
        ],
        unknownZones,
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: unknownZones.length > 0 ? 'partial' : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
  };
}
