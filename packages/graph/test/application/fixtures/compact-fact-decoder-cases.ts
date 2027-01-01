import type { GraphWorkspaceFact } from '../../../src/contracts/index.js';
import { GRAPH_IDENTITY_SCHEME } from '../../../src/contracts/index.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['app'] as [string] };

function entity(id: string, kind: string): GraphWorkspaceFact['subject'] {
  return {
    id,
    identityScheme: GRAPH_IDENTITY_SCHEME,
    kind,
    scope,
  };
}

function baseFact(overrides: Partial<GraphWorkspaceFact> = {}): GraphWorkspaceFact {
  return {
    factId: 'fact:1',
    factType: 'source.static-import',
    subject: entity('file:src/a.ts', 'file'),
    predicate: 'imports',
    object: entity('module:left', 'module'),
    scope,
    evidence: [
      {
        id: 'evidence:1',
        sourceKind: 'source-file',
        relativeLocator: 'src/a "quote".ts',
        digest,
      },
    ],
    provenance: { id: 'workspai.graph.provider.ecmascript-imports', version: '1' },
    derivation: 'extracted',
    authority: 'observed',
    confidence: 0.9,
    freshness: { status: 'current', renewal: 'input-change' },
    truthLifecycle: { invalidatedBy: ['input-change', 'deletion'] },
    observedAt: '2026-09-12T00:00:00.000Z',
    inputDigest: digest,
    unknownZones: [],
    extensions: { moduleSpecifier: './left' },
    ...overrides,
  };
}

export interface CompactFactDecoderCase {
  readonly id: string;
  readonly facts: readonly GraphWorkspaceFact[];
}

/** Semantic scenarios encoded by the TypeScript compact-fact encoder (golden source). */
export const COMPACT_FACT_DECODER_CASES: readonly CompactFactDecoderCase[] = [
  {
    id: 'entity-import-rich',
    facts: [baseFact()],
  },
  {
    id: 'literal-string-object',
    facts: [
      baseFact({
        factId: 'fact:literal',
        predicate: 'annotates',
        object: { kind: 'string', value: 'line\nbreak' },
        extensions: undefined,
        freshness: { status: 'current' },
        truthLifecycle: { invalidatedBy: [] },
        evidence: [
          {
            id: 'evidence:2',
            sourceKind: 'source-file',
            relativeLocator: 'src/b.ts',
            digest: { ...digest, canonicalization: 'workspai.canonical-json.v1' },
          },
        ],
      }),
    ],
  },
  {
    id: 'extensions-wire-order',
    facts: [
      baseFact({
        extensions: { z: '1', a: '2' },
        truthLifecycle: { invalidatedBy: [] },
        evidence: [],
      }),
    ],
  },
  {
    id: 'unicode-combining-subject',
    facts: [
      baseFact({
        subject: entity('file:cafe\u0301.ts', 'file'),
        evidence: [
          {
            id: 'evidence:unicode',
            sourceKind: 'source-file',
            relativeLocator: 'src/caf\u00e9.ts',
            digest,
          },
        ],
      }),
    ],
  },
  {
    id: 'multi-fact-batch',
    facts: [
      baseFact({ factId: 'fact:a' }),
      baseFact({
        factId: 'fact:b',
        predicate: 'exports',
        object: entity('module:right', 'module'),
        extensions: undefined,
        truthLifecycle: { invalidatedBy: ['input-change'] },
      }),
    ],
  },
  {
    id: 'minimal-current-only',
    facts: [
      baseFact({
        extensions: undefined,
        freshness: { status: 'current' },
        truthLifecycle: { invalidatedBy: [] },
        evidence: [],
      }),
    ],
  },
];
