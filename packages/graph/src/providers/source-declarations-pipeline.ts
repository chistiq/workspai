import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { sourcePipelineReadConcurrency } from '../application/rust-source-pipeline-env.js';
/**
 * Retained Rust source pipeline product path for source-declarations.
 * Analyze→index→bind→identity→compact stay in Rust; TS owns I/O and yield.
 */
import { encodeFactBatchIdentity } from '../conformance/portable-identifier-codec.js';
import { GRAPH_FACT_BATCH_CONTRACT } from '../contracts/index.js';
import type {
  GraphFactBatch,
  GraphDiagnostic,
  GraphUnknownZone,
  GraphProviderCollectionRequest,
  GraphProviderInput,
  GraphStructuralLanguage,
  GraphWorkspaceFact,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { decodeMatrixSource } from './matrix-source-language.js';
import {
  createSourcePipelineTelemetry,
  openSourcePipelineSession,
  type SourcePipelineTelemetry,
} from './source-pipeline-native.js';
import { noteNativeSourceEdges } from '../application/native-source-edge-telemetry.js';
import { publishNativeSourcePipelineTelemetry } from '../application/native-source-pipeline-telemetry.js';

const EMPTY = Object.freeze([]) as readonly never[];

export type SourceDeclarationsPipelineResult = {
  readonly batches: AsyncGenerator<GraphFactBatch>;
  readonly telemetry: SourcePipelineTelemetry;
};

export async function mapPipelineReadPool<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let stopped = false;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (stopped || index >= items.length) return;
      try {
        results[index] = await mapper(items[index]!, index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  });
  const settled = await Promise.allSettled(workers);
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return results;
}

export async function* collectSourceDeclarationsViaPipeline(args: {
  readonly manifest: { readonly id: string; readonly version: string };
  readonly request: GraphProviderCollectionRequest;
  readonly inputs: readonly GraphProviderInput[];
  readonly inputLanguages?: readonly GraphStructuralLanguage[];
  readonly native: GraphNativePort;
  readonly maxSourceBytes: number;
}): AsyncGenerator<GraphFactBatch> {
  const telemetry = createSourcePipelineTelemetry();
  const phases = {
    pack: 'native-source-pack',
    allocate: 'native-source-allocate',
    execute: 'native-source-wasm',
    copy: 'native-source-copy',
    decode: 'native-source-decode',
  } as const;
  const executePhases = {
    put: 'native-source-analyze',
    bind: 'native-source-bind',
    finalize: 'native-source-index',
    project: 'native-source-project',
  } as const;
  const session = openSourcePipelineSession(
    args.native,
    args.request.pullTelemetry
      ? (phase, operation) =>
          args.request.pullTelemetry!.setPhase(
            phase === 'execute' && operation ? executePhases[operation] : phases[phase]
          )
      : undefined
  );
  try {
    const uniqueByDigest = new Map<
      string,
      { digest: string; source: string; language: GraphStructuralLanguage | null }
    >();
    const prepared: {
      input: GraphProviderInput;
      inputIndex: number;
      language: GraphStructuralLanguage | null;
      source: string;
      encodingFallback: boolean;
    }[] = [];
    const readFailures: GraphFactBatch[] = [];

    args.request.pullTelemetry?.setPhase('prepare');
    // Bounded parallel host reads: prepare is I/O-dominated on OpenBot (~280ms).
    const decodedRows = await mapPipelineReadPool(
      args.inputs,
      sourcePipelineReadConcurrency(),
      async (input, inputIndex) => {
        if (args.request.signal?.aborted) throw new Error('cancelled');
        const language = args.inputLanguages?.[inputIndex];
        if (!language) throw new Error('source-pipeline-input-language-missing');
        try {
          const decoded = args.request.sharedSourceAnalysis
            ? await args.request.sharedSourceAnalysis.readMatrixDecoded(args.request, input, {
                maxBytes: args.maxSourceBytes,
              })
            : decodeMatrixSource(
                await args.request.readInput(input, {
                  maxBytes: args.maxSourceBytes,
                  signal: args.request.signal,
                })
              );
          return {
            ok: true as const,
            input,
            inputIndex,
            language,
            source: decoded.text,
            encodingFallback: decoded.encodingFallback,
          };
        } catch (error) {
          if (args.request.signal?.aborted) throw error;
          return { ok: false as const, input };
        }
      }
    );

    for (const result of decodedRows) {
      telemetry.eligibleInputs += 1;
      if (!result.ok) {
        telemetry.rejectedInputs += 1;
        const { input } = result;
        const diagnostics: GraphDiagnostic[] = [
          {
            code: 'graph.source-declaration-invalid',
            severity: 'warning',
            path: input.locator,
            message: 'Source input could not be decoded or analyzed within the admitted boundary.',
          },
        ];
        readFailures.push({
          contract: GRAPH_FACT_BATCH_CONTRACT,
          provider: { id: args.manifest.id, version: args.manifest.version },
          batchId: encodeFactBatchIdentity(args.manifest.id, input.locator),
          scope: args.request.scope,
          inputs: [{ locator: input.locator, digest: input.digest }],
          facts: [],
          diagnostics,
          coverage: [],
          unknownZones: [
            {
              code: 'graph.source-declaration-unreadable',
              scope: input.locator,
              reason: 'Declarations are unknown because the source input could not be admitted.',
            },
          ],
          unsupportedZones: [],
          redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
          status: 'partial',
          processing: [
            {
              input: { locator: input.locator, digest: input.digest },
              provider: { id: args.manifest.id, version: args.manifest.version },
              stage: { id: 'source-declarations', version: args.manifest.version },
              outcome: 'failed',
              diagnostics,
            },
          ],
        });
        continue;
      }
      const row = result;
      const digest = row.input.digest.value;
      const analysisKey = `${row.language}\0${digest}`;
      if (!uniqueByDigest.has(analysisKey)) {
        uniqueByDigest.set(analysisKey, {
          digest,
          source: row.source,
          language: row.language,
        });
        telemetry.uniqueInputs += 1;
      }
      prepared.push(row);
      telemetry.consumers += 1;
    }

    // put/bind/finalize/project are native encode work, not host prepare I/O.
    args.request.pullTelemetry?.setPhase('native-source-edge-encode');
    for (const entry of uniqueByDigest.values()) {
      session.put(entry.digest, entry.language, entry.source);
      telemetry.nativeExecution += 1;
    }

    for (const entry of prepared) {
      session.bind(entry.input.locator, {
        contentDigestHex: entry.input.digest.value,
        language: entry.language,
        scope: args.request.scope,
        providerId: args.manifest.id,
        providerVersion: args.manifest.version,
        inputIndex: entry.inputIndex,
        digestAlgorithm: entry.input.digest.algorithm,
        digestValue: entry.input.digest.value,
        inputDigest: entry.input.digest,
      });
    }

    if (prepared.length > 0) session.finalize();
    for (const batch of readFailures) yield batch;

    for (const entry of prepared) {
      if (args.request.signal?.aborted) throw new Error('cancelled');
      args.request.pullTelemetry?.setPhase('native-source-edge-encode');
      let projected: ReturnType<typeof session.project>;
      try {
        projected = session.project(entry.input.locator);
      } finally {
        args.request.pullTelemetry?.setPhase('yield-batch');
      }
      if (entry.language === 'node' && projected.moduleSpecifiers !== undefined) {
        args.request.sharedSourceAnalysis?.rememberModuleSpecifiers(
          entry.input,
          projected.moduleSpecifiers,
          projected.computedModuleCall
        );
      }
      telemetry.projectedLocators += 1;
      if (args.request.consumeObservedEdgeNativeCompact)
        noteNativeSourceEdges('projected', args.manifest.id, projected.factCount);
      // Zero TS re-exec evidence for the migrated unit.
      telemetry.typescriptFactProject = 0;
      telemetry.typescriptCallBind = 0;
      telemetry.typescriptIdentityHash = 0;
      if (
        projected.quality.externalCalls === undefined ||
        projected.quality.excludedCalls === undefined
      )
        throw new Error('source-pipeline-call-coverage-unavailable');
      const diagnostics: GraphDiagnostic[] = entry.encodingFallback
        ? [
            {
              code: 'graph.source-declaration-encoding-fallback',
              severity: 'warning',
              path: entry.input.locator,
              message:
                'Source was admitted with a latin1 fallback after UTF-8 rejected the bytes; declarations remain observed under that encoding.',
            },
          ]
        : [];
      const unknownZones: GraphUnknownZone[] = [];
      const {
        ambiguousCalls,
        generated,
        analysisTruncated,
        indexedSymbols,
        discoveredSymbols,
        emittedSymbols,
        emittedCalls,
        truncatedCalls,
      } = projected.quality;
      for (const [code, omitted, scannerTruncated] of [
        [
          'graph.source-declarations-truncated',
          discoveredSymbols - indexedSymbols,
          analysisTruncated,
        ],
        ['graph.source-calls-truncated', truncatedCalls, false],
      ] as const) {
        if (omitted === 0 && !scannerTruncated) continue;
        const reason = scannerTruncated
          ? `${String(omitted)} source items exceeded the native per-file extraction limit, and the bounded Rust scanner reached its output ceiling; omitted source remains unknown.`
          : `${String(omitted)} source items exceeded the native per-file extraction limit; omitted items remain unknown.`;
        diagnostics.push({ code, severity: 'warning', path: entry.input.locator, message: reason });
        unknownZones.push({ code, scope: entry.input.locator, reason });
      }
      if (ambiguousCalls > 0) {
        unknownZones.push({
          code: 'graph.source-call-ambiguous',
          scope: entry.input.locator,
          reason: `${String(ambiguousCalls)} call sites have ambiguous native targets.`,
        });
      }
      const coverage = [
        { dimension: 'source-calls-external', observed: projected.quality.externalCalls },
        { dimension: 'source-calls-excluded', observed: projected.quality.excludedCalls },
        { dimension: 'source-calls-truncated', observed: projected.quality.truncatedCalls },
        { dimension: 'source-native-scan-truncated', observed: Number(analysisTruncated) },
        {
          dimension: generated ? 'source-generated-symbols-indexed' : 'source-declaration-symbols',
          observed: generated ? indexedSymbols : emittedSymbols,
          expected: discoveredSymbols,
        },
        ...(generated
          ? [
              {
                dimension: 'source-generated-symbols-materialized',
                observed: emittedSymbols,
                expected: indexedSymbols,
              },
            ]
          : []),
        {
          dimension: 'source-declaration-calls',
          observed: emittedCalls,
          expected: emittedCalls + truncatedCalls + ambiguousCalls,
        },
      ];
      const status = unknownZones.length > 0 ? ('partial' as const) : ('complete' as const);
      const processing = {
        input: { locator: entry.input.locator, digest: entry.input.digest },
        provider: { id: args.manifest.id, version: args.manifest.version },
        stage: { id: 'source-declarations', version: args.manifest.version },
        outcome: 'processed' as const,
        outputDigest: entry.input.digest,
        diagnostics,
      };
      if (projected.factCount === 0) {
        yield {
          contract: GRAPH_FACT_BATCH_CONTRACT,
          provider: { id: args.manifest.id, version: args.manifest.version },
          batchId: encodeFactBatchIdentity(args.manifest.id, entry.input.locator),
          scope: args.request.scope,
          inputs: [{ locator: entry.input.locator, digest: entry.input.digest }],
          facts: EMPTY as unknown as GraphFactBatch['facts'],
          diagnostics,
          coverage,
          unknownZones,
          unsupportedZones: EMPTY as unknown as GraphFactBatch['unsupportedZones'],
          redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
          status,
          processing: [processing],
        };
        continue;
      }
      // Materialized API consumers decode native results; they never recompute
      // declarations, bindings, identities or facts in TypeScript.
      let facts: GraphWorkspaceFact[] = [];
      if (!args.request.consumeObservedEdgeNativeCompact) {
        facts = materializeNativeCompactFacts(
          args.native,
          {
            bytes: projected.bytes,
            factCount: projected.factCount,
            factIds: projected.factIds,
          },
          entry.input.locator,
          args.request.observedAt
        );
      }
      yield {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: args.manifest.id, version: args.manifest.version },
        batchId: encodeFactBatchIdentity(args.manifest.id, entry.input.locator),
        scope: args.request.scope,
        inputs: [{ locator: entry.input.locator, digest: entry.input.digest }],
        facts,
        ...(args.request.consumeObservedEdgeNativeCompact
          ? {
              nativeCompactBatch: {
                bytes: projected.bytes,
                factCount: projected.factCount,
                factIds: projected.factIds,
              },
            }
          : {}),
        diagnostics,
        coverage,
        unknownZones,
        unsupportedZones: EMPTY as unknown as GraphFactBatch['unsupportedZones'],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status,
        processing: [processing],
      };
    }
    publishNativeSourcePipelineTelemetry(sourcePipelineTelemetrySnapshot(telemetry));
  } finally {
    session.release();
  }
}

export function sourcePipelineTelemetrySnapshot(
  telemetry: SourcePipelineTelemetry
): Readonly<SourcePipelineTelemetry> {
  return Object.freeze({ ...telemetry });
}
