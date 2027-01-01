/** Frozen migration oracle; never imported by the product provider path. */
import { noteNativeSourceEdges } from '../../src/providers/native-source-edge-telemetry.js';
import {
  BoundedSemanticBuffer,
  SemanticRecordLimitError,
  SEMANTIC_PARTITION_BYTE_LIMIT,
} from '../../src/application/partition-producer.js';
import type { GraphWorkspaceFact } from '../../src/contracts/index.js';
import type { GraphNativePort } from '../../src/ports/index.js';
import { createObservedEdgeFact } from '../../src/providers/observed-edge-fact.js';
type ObservedEdgeFactInput = Parameters<typeof createObservedEdgeFact>[0];
import { encodeObservedEdgeNativeCompact } from '../../src/providers/observed-edge-native-encode.js';

type NativeEdge = Readonly<{ nativeProjection: true; input: ObservedEdgeFactInput }>;
export type ProjectedObservedEdge = GraphWorkspaceFact | NativeEdge;
export function projectObservedEdge(
  input: ObservedEdgeFactInput,
  native: boolean
): ProjectedObservedEdge {
  if (!native) noteNativeSourceEdges('typescript', input.provider.id, 1);
  return native ? { nativeProjection: true, input } : createObservedEdgeFact(input);
}
export function isNativeObservedEdge(value: ProjectedObservedEdge): value is NativeEdge {
  return 'nativeProjection' in value;
}

/** Owns one bounded homogeneous descriptor group, not a JS fact graph. */
export class ObservedEdgeBuffer {
  private readonly legacy: BoundedSemanticBuffer;
  private rows: NativeEdge[] = [];
  private bytes = 0;
  private sequence = 0;
  constructor(private readonly identity: { providerId: string; sourceLocator: string }) {
    this.legacy = new BoundedSemanticBuffer(identity);
  }
  get nextSubpartition(): number {
    return this.sequence;
  }
  private drain(): readonly ProjectedObservedEdge[] {
    const rows = this.rows;
    this.rows = [];
    this.bytes = 0;
    this.sequence += 1;
    return rows;
  }
  push(fact: ProjectedObservedEdge): readonly ProjectedObservedEdge[] | undefined {
    if (!isNativeObservedEdge(fact)) {
      if (this.rows.length) throw new Error('observed-edge-native-mixed-buffer');
      const flush = this.legacy.push(fact);
      if (flush) this.sequence += 1;
      return flush;
    }
    const input = fact.input;
    // Conservative UTF-8/framing upper bound, including common context per row.
    // No GraphWorkspaceFact, evidence tree, clone or freeze is materialized.
    const estimate =
      512 +
      4 *
        (input.factId.length +
          input.evidenceId.length +
          input.source.locator.length +
          input.subject.id.length +
          input.object.id.length +
          JSON.stringify(input.subject.identityScheme).length +
          JSON.stringify(input.subject.scope).length +
          JSON.stringify(input.object.identityScheme).length +
          JSON.stringify(input.object.scope).length +
          JSON.stringify(input.source.digest).length +
          JSON.stringify(input.request.scope).length +
          JSON.stringify(input.extensions ?? {}).length +
          input.provider.id.length +
          input.provider.version.length);
    if (estimate > SEMANTIC_PARTITION_BYTE_LIMIT) {
      throw new SemanticRecordLimitError({
        ...this.identity,
        factId: input.factId,
        encodedBytes: estimate,
        limitBytes: SEMANTIC_PARTITION_BYTE_LIMIT,
      });
    }
    const prior = this.rows[0]?.input;
    const flush =
      prior &&
      (this.rows.length >= 1024 ||
        this.bytes + estimate > SEMANTIC_PARTITION_BYTE_LIMIT ||
        prior.subject !== input.subject ||
        prior.confidence !== input.confidence)
        ? this.drain()
        : undefined;
    this.rows.push(fact);
    this.bytes += estimate;
    return flush;
  }
  finish(): readonly ProjectedObservedEdge[] | undefined {
    if (this.rows.length) return this.drain();
    const tail = this.legacy.finish();
    if (tail) this.sequence += 1;
    return tail;
  }
}

export function encodeObservedEdgeGroup(
  native: GraphNativePort,
  edges: readonly ProjectedObservedEdge[]
) {
  const first = edges[0];
  if (!first || !isNativeObservedEdge(first)) throw new Error('observed-edge-native-group');
  const context = first.input;
  return encodeObservedEdgeNativeCompact(native, {
    subject: context.subject,
    scope: context.request.scope,
    providerId: context.provider.id,
    providerVersion: context.provider.version,
    factType: context.factType,
    predicate: context.predicate,
    confidence: context.confidence ?? 1,
    rows: edges.map((edge) => {
      if (!isNativeObservedEdge(edge)) throw new Error('observed-edge-native-mixed-group');
      const input = edge.input;
      if (
        input.derivation !== 'extracted' ||
        (input.authority ?? 'observed') !== 'observed' ||
        input.object.kind === 'literal' ||
        (input.unknownZones?.length ?? 0) > 0
      ) {
        throw new Error('observed-edge-native-unsupported');
      }
      const extensions = Object.entries(input.extensions ?? {});
      if (extensions.length > 1) throw new Error('observed-edge-native-extensions');
      return {
        semantics: [input.factType, input.predicate] as const,
        factId: input.factId,
        evidenceId: input.evidenceId,
        input: input.source,
        object: input.object as typeof context.subject,
        ...(extensions[0] ? { extension: extensions[0] as [string, unknown] } : {}),
      };
    }),
  });
}
