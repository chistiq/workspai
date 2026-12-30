/** Synchronous transport for the CLI's synchronous workspace graph contracts. */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scopedProjectPath } from './utils/scoped-project-path.js';
import {
  createNodeRustWasmGraphNativePortSync,
  GRAPH_STANDARD_STRUCTURAL_EXTRACTOR_PROFILE,
  type GraphNativePort,
} from './graph-package-runtime.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import { recordGraphConsumerExecution } from './graph-consumer-execution.js';

let port: GraphNativePort | undefined;
export function requireWorkspaceNativePort(): GraphNativePort {
  return (port ??= createNodeRustWasmGraphNativePortSync());
}

const MAX_ROUTE_DECLARATION_BYTES = 256 * 1024;

/** Recover a line for a file-level package proof only from its exact, bounded source. */
export function projectDeclarationLine(
  root: string,
  relative: string,
  name: string,
  contentHash: string
): number | undefined {
  const extension = path.extname(relative).toLowerCase();
  const profile = GRAPH_STANDARD_STRUCTURAL_EXTRACTOR_PROFILE.languages.find((entry) =>
    entry.extensions.includes(extension)
  );
  if (!profile || !/^[a-f0-9]{64}$/u.test(contentHash)) return undefined;
  const file = scopedProjectPath(root, relative);
  if (!file) return undefined;
  try {
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || !stat.size || stat.size > MAX_ROUTE_DECLARATION_BYTES) return undefined;
      const bytes = Buffer.alloc(stat.size + 1);
      const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (size !== stat.size) return undefined;
      const source = bytes.subarray(0, size);
      if (createHash('sha256').update(source).digest('hex') !== contentHash) return undefined;
      const scan = requireWorkspaceNativePort().extractDeclarations?.({
        source: new TextDecoder('utf-8', { fatal: true }).decode(source),
        language: profile.language,
      });
      if (scan?.status !== 'complete') return undefined;
      const matches = scan.declarations.filter((item) => item.name === name);
      return matches.length === 1 && matches[0].line > 0 ? matches[0].line : undefined;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // A changed file or unavailable extractor cannot support a precise line.
    return undefined;
  }
}

export class GraphWorkspaceAlgorithmError extends Error {
  constructor(cause: unknown) {
    super('GRAPH_WORKSPACE_ALGORITHM_FAILED', { cause });
    this.name = 'GraphWorkspaceAlgorithmError';
  }
}

export function executeWorkspaceAlgorithm(request: unknown): unknown {
  try {
    const json = JSON.stringify(request);
    if (json === undefined) throw new Error('GRAPH_WORKSPACE_ALGORITHM_INPUT_INVALID');
    return executeJson(json);
  } catch (error) {
    throw new GraphWorkspaceAlgorithmError(error);
  }
}

/** Rust owns deduplication and stable per-entity proof order across frames. */
export function withWorkspaceProofLinkSession<T>(
  entityCount: number,
  onUpdates: (updates: unknown) => void,
  run: (append: (from: number, to: number, proofs: number[]) => void) => T
): T {
  const ownerKey = randomUUID();
  const opened = executeWorkspaceAlgorithm({
    operation: 'workspace-proof-links-begin',
    ownerKey,
    entityCount,
  }) as { accepted?: unknown };
  if (opened.accepted !== true) throw new Error('GRAPH_PROOF_LINK_BEGIN_RESPONSE');
  try {
    const prefix =
      JSON.stringify({ operation: 'workspace-proof-links-append', ownerKey }).slice(0, -1) +
      ',"links":[';
    const overhead = Buffer.byteLength(prefix) + 2;
    let rows: string[] = [];
    let bytes = overhead;
    const send = () => {
      if (!rows.length) return;
      const result = executeJson(prefix + rows.join(',') + ']}') as {
        accepted?: unknown;
        updates?: unknown;
      };
      if (result.accepted !== true) throw new Error('GRAPH_PROOF_LINK_APPEND_RESPONSE');
      onUpdates(result.updates);
      rows = [];
      bytes = overhead;
    };
    const append = (from: number, to: number, proofs: number[]) => {
      const encoded = JSON.stringify([from, to, proofs]);
      const length = Buffer.byteLength(encoded) + 1;
      if (overhead + length > PROJECT_GRAPH_MAX_SINGLE_ROW_BYTES)
        throw new Error('GRAPH_PROOF_LINK_ROW_LIMIT');
      if (rows.length && bytes + length > 1024 * 1024) send();
      rows.push(encoded);
      bytes += length;
    };
    const result = run((from, to, proofs) => {
      // A high-degree edge may itself carry a long evidence list. Split that
      // list before encoding so both request and two-endpoint updates stay bounded.
      for (let offset = 0; offset < proofs.length; offset += 16 * 1024) {
        append(from, to, proofs.slice(offset, offset + 16 * 1024));
      }
    });
    send();
    return result;
  } finally {
    executeWorkspaceAlgorithm({ operation: 'workspace-proof-links-end', ownerKey });
  }
}

/** Column frames carry opaque host ordinals; Rust builds and publishes the index. */
export function openWorkspaceQueryIndex(request: Record<string, unknown>): unknown {
  const fields = [
    'entities',
    'relations',
    'entityProjects',
    'entityKinds',
    'relationIds',
    'entityProofs',
    'relationProofs',
    'proofIds',
    'entityOrder',
    'order',
  ];
  const expectedRows = Object.fromEntries(
    fields.map((field) => {
      if (!Array.isArray(request[field])) throw new Error('GRAPH_QUERY_INDEX_COLUMN');
      return [field, request[field].length];
    })
  );
  const ownerKey = request.ownerKey;
  const begin = executeWorkspaceAlgorithm({
    operation: 'workspace-query-index-begin',
    ownerKey,
    stringCount: request.stringCount,
    expectedRows,
  }) as { accepted?: unknown };
  if (begin.accepted !== true) throw new Error('GRAPH_QUERY_INDEX_BEGIN_RESPONSE');
  try {
    for (const field of fields) {
      const prefix =
        JSON.stringify({ operation: 'workspace-query-index-append', ownerKey, field }).slice(
          0,
          -1
        ) + ',"rows":[';
      const suffix = ']}';
      const overhead = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
      let rows: string[] = [];
      let bytes = overhead;
      let sent = 0;
      const send = () => {
        if (!rows.length) return;
        const result = executeJson(prefix + rows.join(',') + suffix) as {
          accepted?: unknown;
          rows?: unknown;
        };
        sent += rows.length;
        if (result.accepted !== true || result.rows !== sent)
          throw new Error('GRAPH_QUERY_INDEX_APPEND_RESPONSE');
        rows = [];
        bytes = overhead;
      };
      for (const row of request[field] as unknown[]) {
        const encoded = JSON.stringify(row);
        if (encoded === undefined) throw new Error('GRAPH_QUERY_INDEX_ROW');
        const length = Buffer.byteLength(encoded) + 1;
        if (overhead + length > PROJECT_GRAPH_MAX_SINGLE_ROW_BYTES)
          throw new Error('GRAPH_QUERY_INDEX_ROW_LIMIT');
        if (rows.length && bytes + length > 1024 * 1024) send();
        rows.push(encoded);
        bytes += length;
      }
      send();
    }
    return executeWorkspaceAlgorithm({ operation: 'workspace-query-index-commit', ownerKey });
  } finally {
    executeWorkspaceAlgorithm({ operation: 'workspace-query-index-abort', ownerKey });
  }
}

/** Bounded transport; document admission, indexing and publication belong to Rust. */
export function openWorkspaceSearchIndex(
  ownerKey: string,
  documentCount: number,
  documents: Iterable<unknown>
): unknown {
  const opened = executeWorkspaceAlgorithm({
    operation: 'workspace-search-index-begin',
    ownerKey,
    documentCount,
  }) as { accepted?: unknown };
  if (opened.accepted !== true) throw new Error('GRAPH_SEARCH_INDEX_BEGIN_RESPONSE');
  try {
    const prefix =
      JSON.stringify({ operation: 'workspace-search-index-append', ownerKey }).slice(0, -1) +
      ',"documents":[';
    const suffix = ']}';
    let rows: string[] = [];
    let bytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
    let sent = 0;
    const send = () => {
      if (rows.length === 0) return;
      const result = executeJson(prefix + rows.join(',') + suffix) as {
        accepted?: unknown;
        documentCount?: unknown;
      };
      sent += rows.length;
      if (result.accepted !== true || result.documentCount !== sent)
        throw new Error('GRAPH_SEARCH_INDEX_APPEND_RESPONSE');
      rows = [];
      bytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
    };
    for (const document of documents) {
      const encoded = JSON.stringify(document);
      if (encoded === undefined) throw new Error('GRAPH_SEARCH_INDEX_DOCUMENT_INVALID');
      const rowBytes = Buffer.byteLength(encoded) + 1;
      if (rowBytes + Buffer.byteLength(prefix) + Buffer.byteLength(suffix) > 16 * 1024 * 1024)
        throw new Error('GRAPH_SEARCH_INDEX_DOCUMENT_LIMIT');
      if (rows.length > 0 && bytes + rowBytes > 1024 * 1024) send();
      rows.push(encoded);
      bytes += rowBytes;
    }
    send();
    return executeWorkspaceAlgorithm({ operation: 'workspace-search-index-commit', ownerKey });
  } finally {
    executeWorkspaceAlgorithm({ operation: 'workspace-search-index-abort', ownerKey });
  }
}

/** Hash the admitted object through bounded frames; Rust orders and hashes it. */
export function hashWorkspaceGraphRecords(
  graph: object,
  nativePort: GraphNativePort = requireWorkspaceNativePort()
): string {
  const execute = (request: unknown): unknown => executeJson(JSON.stringify(request), nativePort);
  const ownerKey = randomUUID();
  const arrays = new Map<string, unknown[]>();
  const expectedRows: Record<string, number> = {};
  const texts = new Map<string, string>();
  const expectedStrings: Record<string, number> = {};
  const ancestors = new WeakSet<object>();
  const pack = (value: unknown, path: string[], depth: number): unknown => {
    if (depth > 64) throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_DEPTH');
    if (typeof value === 'string') {
      const field = JSON.stringify(path);
      texts.set(field, value);
      expectedStrings[field] = value.length;
      return '';
    }
    if (Array.isArray(value)) {
      const field = JSON.stringify(path);
      arrays.set(field, value);
      expectedRows[field] = value.length;
      return [];
    }
    if (
      value !== null &&
      typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ) {
      if (ancestors.has(value)) throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_CYCLE');
      ancestors.add(value);
      try {
        return Object.fromEntries(
          Object.entries(value)
            .filter(([key, entry]) => !(depth === 0 && key === 'integrity') && entry !== undefined)
            .map(([key, entry]) => [key, pack(entry, [...path, key], depth + 1)])
        );
      } finally {
        ancestors.delete(value);
      }
    }
    return value;
  };
  const metadata = pack(graph, [], 0);
  const opened = execute({
    operation: 'workspace-snapshot-hash-begin',
    ownerKey,
    metadata,
    expectedRows,
    expectedStrings,
  }) as { accepted?: unknown; order?: unknown };
  try {
    if (opened.accepted !== true || !Array.isArray(opened.order))
      throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_UNAVAILABLE');
    const seen = new Set<string>();
    for (const field of opened.order) {
      if (typeof field !== 'string' || seen.has(field) || (!arrays.has(field) && !texts.has(field)))
        throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_LAYOUT');
      seen.add(field);
      const text = texts.get(field);
      if (text !== undefined) {
        for (let offset = 0; offset < text.length; offset += 64 * 1024) {
          const part = text.slice(offset, offset + 64 * 1024);
          const result = execute({
            operation: 'workspace-snapshot-hash-text',
            ownerKey,
            field,
            text: part,
          }) as { accepted?: unknown; units?: unknown };
          if (result.accepted !== true || result.units !== offset + part.length)
            throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_TEXT');
        }
        continue;
      }
      const prefix =
        JSON.stringify({ operation: 'workspace-snapshot-hash-append', ownerKey, field }).slice(
          0,
          -1
        ) + ',"rows":[';
      const suffix = ']}';
      let rows: string[] = [];
      let bytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
      let sent = 0;
      const send = () => {
        if (!rows.length) return;
        const result = executeJson(prefix + rows.join(',') + suffix, nativePort) as {
          accepted?: unknown;
          rows?: unknown;
        };
        sent += rows.length;
        if (result.accepted !== true || result.rows !== sent)
          throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_APPEND');
        rows = [];
        bytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
      };
      for (const row of arrays.get(field) ?? []) {
        const encoded = JSON.stringify(row) ?? 'null';
        const length = Buffer.byteLength(encoded) + 1;
        if (
          length + Buffer.byteLength(prefix) + Buffer.byteLength(suffix) >
          PROJECT_GRAPH_MAX_SINGLE_ROW_BYTES
        )
          throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_ROW_LIMIT');
        if (rows.length && bytes + length > 1024 * 1024) send();
        rows.push(encoded);
        bytes += length;
      }
      send();
    }
    for (const [field, rows] of arrays)
      if (rows.length && !seen.has(field)) throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_LAYOUT');
    for (const [field, text] of texts)
      if (text.length && !seen.has(field)) throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_LAYOUT');
    const result = execute({
      operation: 'workspace-snapshot-hash-finish',
      ownerKey,
    }) as { digest?: unknown };
    if (typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(result.digest))
      throw new Error('GRAPH_WORKSPACE_SNAPSHOT_HASH_UNAVAILABLE');
    return result.digest;
  } finally {
    execute({ operation: 'workspace-snapshot-hash-abort', ownerKey });
  }
}

type KnowledgeRecordFamily = 'entities' | 'relations' | 'proofs';
export type NativeKnowledgeMergeResult = Pick<WorkspaceKnowledgeGraph, KnowledgeRecordFamily> & {
  collisions: Array<{ field: string; id: string }>;
  counts: Record<KnowledgeRecordFamily, { count: number; proofCoveredCount: number }>;
  execution: { topologyProjected: boolean; materializedInputRows: number };
};

/** Decode Rust's selection plan without round-tripping the retained fact bodies. */
export function mergeWorkspaceKnowledgeRecords(
  input: Pick<WorkspaceKnowledgeGraph, KnowledgeRecordFamily>,
  topology: unknown
): NativeKnowledgeMergeResult {
  const result = withWorkspaceKnowledgeGraphSession(
    { ...input, providers: [], diagnostics: [] } as unknown as WorkspaceKnowledgeGraph,
    (handle) =>
      executeWorkspaceAlgorithm({
        operation: 'workspace-project-graph-merge-plan',
        handle,
        topology,
      }),
    { purpose: 'merge' }
  ) as Omit<NativeKnowledgeMergeResult, KnowledgeRecordFamily> & {
    selected: Record<KnowledgeRecordFamily, number[]>;
    appended: Pick<WorkspaceKnowledgeGraph, KnowledgeRecordFamily>;
  };
  if (!result || !result.selected || !result.appended || !Array.isArray(result.collisions))
    throw new Error('GRAPH_PACKAGE_PRIMARY_NATIVE_MERGE_INVALID');
  const decode = <T>(field: KnowledgeRecordFamily, records: readonly T[]): T[] => {
    const positions = result.selected[field];
    const appended = result.appended[field];
    if (!Array.isArray(positions) || !Array.isArray(appended))
      throw new Error('GRAPH_PACKAGE_PRIMARY_NATIVE_MERGE_INVALID');
    let previous = -1;
    const selected: T[] = positions.map((position) => {
      if (!Number.isSafeInteger(position) || position <= previous || position >= records.length)
        throw new Error('GRAPH_PACKAGE_PRIMARY_NATIVE_MERGE_INVALID');
      previous = position;
      return records[position] as T;
    });
    return selected.concat(appended as T[]);
  };
  return {
    entities: decode('entities', input.entities),
    relations: decode('relations', input.relations),
    proofs: decode('proofs', input.proofs),
    counts: result.counts,
    collisions: result.collisions,
    execution: result.execution,
  };
}

const PROJECT_GRAPH_FIELDS = [
  'entities',
  'relations',
  'proofs',
  'providers',
  'diagnostics',
] as const;
const PROJECT_GRAPH_CHUNK_TARGET_BYTES = 1024 * 1024;
const PROJECT_GRAPH_MAX_SINGLE_ROW_BYTES = 24 * 1024 * 1024 - 4096;

/**
 * Opens one Rust-owned workspace graph and streams its record families in
 * bounded requests. The resident state is released even when projection or
 * reference generation rejects the graph.
 */
export function withWorkspaceKnowledgeGraphSession<T>(
  graph: WorkspaceKnowledgeGraph,
  execute: (handle: number) => T,
  options: { purpose?: 'projection' | 'merge' } = {}
): T {
  try {
    const source = graph as unknown as Record<string, unknown>;
    const metadata: Record<string, unknown> = {};
    const expectedRows: Record<(typeof PROJECT_GRAPH_FIELDS)[number], number> = {
      entities: 0,
      relations: 0,
      proofs: 0,
      providers: 0,
      diagnostics: 0,
    };
    for (const field of PROJECT_GRAPH_FIELDS) {
      const rows = source[field];
      if (!Array.isArray(rows)) throw new Error('GRAPH_PROJECT_GRAPH_INVALID');
      expectedRows[field] = rows.length;
    }
    for (const [key, value] of Object.entries(source)) {
      if (!(PROJECT_GRAPH_FIELDS as readonly string[]).includes(key)) metadata[key] = value;
    }
    let opened: { handle?: unknown };
    try {
      opened = executeJson(
        JSON.stringify({
          operation: 'workspace-project-graph-open',
          ...(options.purpose ? { purpose: options.purpose } : {}),
          metadata,
          expectedRows,
        })
      ) as { handle?: unknown };
    } catch (cause) {
      throw new Error(
        `GRAPH_PROJECT_GRAPH_SESSION_OPEN_FAILED:${options.purpose ?? 'projection'}:${JSON.stringify(expectedRows)}`,
        { cause }
      );
    }
    const handle = opened?.handle;
    if (!Number.isSafeInteger(handle) || (handle as number) <= 0)
      throw new Error('GRAPH_PROJECT_GRAPH_SESSION_OPEN_FAILED');
    try {
      for (const field of PROJECT_GRAPH_FIELDS) {
        appendProjectGraphRows(handle as number, field, source[field] as unknown[]);
      }
      return execute(handle as number);
    } finally {
      executeJson(JSON.stringify({ operation: 'workspace-project-graph-release', handle }));
    }
  } catch (error) {
    if (error instanceof GraphWorkspaceAlgorithmError) throw error;
    if (error instanceof Error && /^GRAPH_[A-Z0-9_]+(?::|$)/u.test(error.message)) throw error;
    throw new GraphWorkspaceAlgorithmError(error);
  }
}

function appendProjectGraphRows(
  handle: number,
  field: (typeof PROJECT_GRAPH_FIELDS)[number],
  rows: unknown[]
): void {
  const prefix = `{"operation":"workspace-project-graph-append","handle":${handle},"field":${JSON.stringify(field)},"rows":[`;
  const suffix = ']}';
  let encodedRows: string[] = [];
  let sentRows = 0;
  let encodedBytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
  const send = () => {
    if (encodedRows.length === 0) return;
    try {
      executeJson(`${prefix}${encodedRows.join(',')}${suffix}`);
    } catch (error) {
      throw new Error(
        `GRAPH_PROJECT_GRAPH_APPEND_FAILED:${field}:${sentRows}:${encodedRows.length}:${encodedBytes}`,
        { cause: error }
      );
    }
    sentRows += encodedRows.length;
    encodedRows = [];
    encodedBytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
  };
  for (const row of rows) {
    if (row === null || typeof row !== 'object')
      throw new Error('GRAPH_PROJECT_GRAPH_SESSION_ROW_INVALID');
    const encoded = JSON.stringify(row);
    if (encoded === undefined) throw new Error('GRAPH_PROJECT_GRAPH_SESSION_ROW_INVALID');
    const rowBytes = Buffer.byteLength(encoded) + (encodedRows.length === 0 ? 0 : 1);
    if (
      rowBytes + Buffer.byteLength(prefix) + Buffer.byteLength(suffix) >
      PROJECT_GRAPH_MAX_SINGLE_ROW_BYTES
    )
      throw new Error('GRAPH_PROJECT_GRAPH_SESSION_ROW_TOO_LARGE');
    if (encodedRows.length > 0 && encodedBytes + rowBytes > PROJECT_GRAPH_CHUNK_TARGET_BYTES)
      send();
    encodedRows.push(encoded);
    encodedBytes += rowBytes;
  }
  send();
}

function executeJson(json: string, nativePort?: GraphNativePort): unknown {
  if (typeof json !== 'string') throw new Error('GRAPH_WORKSPACE_ALGORITHM_INPUT_INVALID');
  const body = Buffer.from(json, 'utf8');
  const operation = /^\{"operation":"([^"]+)"/.exec(json)?.[1];
  const maxBodyBytes =
    operation === 'workspace-knowledge-graph-merge-plan' ||
    operation?.startsWith('workspace-snapshot-hash-') ||
    operation?.startsWith('workspace-query-index-') ||
    operation?.startsWith('workspace-proof-links-') ||
    operation?.startsWith('workspace-project-graph-')
      ? 24 * 1024 * 1024 - 20
      : 16 * 1024 * 1024;
  if (body.byteLength > maxBodyBytes) throw new Error('GRAPH_WORKSPACE_ALGORITHM_INPUT_LIMIT');
  const wire = Buffer.allocUnsafe(20 + body.byteLength);
  wire.write('SP2\0', 0, 'ascii');
  wire.writeUInt32LE(2, 4);
  wire.writeUInt32LE(50, 8);
  wire.writeUInt32LE(0, 12);
  wire.writeUInt32LE(body.byteLength, 16);
  wire.set(body, 20);
  const native = nativePort ?? requireWorkspaceNativePort();
  const response = native.sourcePipelineCommand?.(wire);
  if (response?.status !== 'complete' || !response.bytes)
    throw new Error(
      `GRAPH_WORKSPACE_ALGORITHM_FAILED:${response?.rejectionCode ?? 'unavailable'}:${operation ?? 'unknown-operation'}`
    );
  const value: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(response.bytes)
  );
  if (!(value && typeof value === 'object' && 'error' in value))
    recordGraphConsumerExecution({
      boundary: 'native-workspace-algorithm',
      operation: operation ?? 'workspace-algorithm',
      digest: native.artifactDigest.value,
      requestBytes: wire.byteLength,
      responseBytes: response.bytes.byteLength,
      ...(value &&
      typeof value === 'object' &&
      'retainedBytes' in value &&
      typeof value.retainedBytes === 'number' &&
      Number.isSafeInteger(value.retainedBytes) &&
      value.retainedBytes >= 0
        ? { retainedBytes: value.retainedBytes }
        : {}),
    });
  return value;
}
