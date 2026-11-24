import { describe, expect, it } from 'vitest';

import { renderCanonicalGraphAsWorkspaceKnowledgeGraph } from '../graph-package-compatibility-renderer.js';
import type { PackageGraphShadowInput } from '../graph-shadow-parity.js';
import { hashCanonicalJson } from '../workspace-model-hash.js';

function topology(projectId: string) {
  return {
    schemaVersion: 'workspace-dependency-graph.v1' as const,
    generatedAt: '2026-09-12T00:00:00.000Z',
    nodes: [{ id: projectId, path: '.' }],
    edges: [],
    stats: {
      nodeCount: 1,
      edgeCount: 0,
      inferredEdges: 0,
      contractEdges: 0,
      manualEdges: 0,
      authoritativeEdges: 0,
      lowConfidenceEdges: 0,
      orphanCount: 1,
      connectedNodeCount: 0,
      density: 0,
      edgeCoverageRatio: 0,
      evidenceCoverageRatio: 0,
      hotspotCount: 0,
      hasCycle: false,
    },
  };
}

function packageInput(overrides?: {
  readonly proofState?: string;
  readonly omitProofState?: boolean;
  readonly authorities?: readonly string[];
  readonly locator?: string | null;
  readonly digest?: string;
  readonly extraEdge?: boolean;
  readonly omitProof?: boolean;
}): PackageGraphShadowInput {
  const evidence =
    overrides?.locator === null || overrides?.omitProof
      ? []
      : [
          {
            relativeLocator: overrides?.locator ?? 'src/index.ts',
            digest: { value: overrides?.digest ?? 'd'.repeat(64) },
          },
        ];
  const proof = overrides?.omitProof
    ? { evidence: [] as { relativeLocator?: string; digest?: { value: string } }[] }
    : {
        ...(overrides?.omitProofState ? {} : { state: overrides?.proofState ?? 'supported' }),
        authorities: [...(overrides?.authorities ?? ['observed'])],
        inputDigest: { algorithm: 'sha256', value: overrides?.digest ?? 'd'.repeat(64) },
        evidence,
      };
  return {
    graph: {
      contract: { id: 'workspai.graph.canonical-graph', version: '0.1.0-candidate' },
      generation: {
        inputsDigest: { algorithm: 'sha256', value: 'a'.repeat(64) },
        providerSetDigest: { algorithm: 'sha256', value: 'b'.repeat(64) },
        compositionPolicyDigest: { algorithm: 'sha256', value: 'c'.repeat(64) },
      },
      nodes: [
        { id: 'n-project', kind: 'project' },
        { id: 'n-file', kind: 'file' },
      ],
      edges: [
        {
          id: 'e-contains',
          from: 'n-project',
          to: 'n-file',
          relation: 'contains',
          proof,
        },
        ...(overrides?.extraEdge
          ? [
              {
                id: 'e-duplicate',
                from: 'n-project',
                to: 'n-file',
                relation: 'contains',
                proof: {
                  state: 'verified',
                  authorities: ['verified'],
                  inputDigest: { algorithm: 'sha256', value: 'e'.repeat(64) },
                  evidence: [
                    {
                      relativeLocator: 'src/other.ts',
                      digest: { value: 'e'.repeat(64) },
                    },
                  ],
                },
              },
            ]
          : []),
      ],
      unresolved: [],
      diagnostics: [],
    },
    quality: { unknownZones: [], unsupportedZones: [], coverage: [] },
    identityRenderings: {
      'n-project': 'entity:workspai:project:fixture',
      'n-file': 'entity:workspai:file:src%2Findex.ts',
    },
  };
}

function render(input: PackageGraphShadowInput, bound = false) {
  const modelHash = 'a'.repeat(64);
  const packageInputsDigest = input.graph.generation.inputsDigest.value;
  return renderCanonicalGraphAsWorkspaceKnowledgeGraph({
    projectId: 'fixture',
    workspaceName: 'fixture',
    generatedAt: '2026-09-12T00:00:00.000Z',
    package: input,
    projectTopology: topology('fixture'),
    sourceBinding: bound
      ? {
          status: 'bound',
          modelHash,
          packageInputsDigest,
          bindingDigest: hashCanonicalJson({ modelHash, packageInputsDigest }),
        }
      : { status: 'unbound', modelHash },
  });
}

describe('package Graph compatibility renderer proof honesty', () => {
  it('projects existing package proof without fabricating, upgrading, or deleting it', () => {
    const graph = render(packageInput());
    expect(graph.proofs).toHaveLength(1);
    expect(graph.proofs[0]?.artifact).toBe('src/index.ts');
    expect(graph.proofs[0]?.contentHash).toBe('d'.repeat(64));
    expect(graph.proofs[0]?.confidence).toBe('medium');
    expect(graph.proofs[0]?.trust).toBe('observed');
    expect(JSON.parse(graph.proofs[0]!.detail!)).toMatchObject({ packageProofState: 'supported' });
    expect(graph.relations[0]?.proofIds).toEqual([graph.proofs[0]?.id]);
  });

  it('does not upgrade supported or missing proof to verified or authoritative', () => {
    const supported = render(packageInput({ proofState: 'supported' }));
    expect(supported.proofs[0]?.trust).not.toBe('authoritative');
    expect(supported.proofs[0]?.confidence).not.toBe('high');
    const missing = render(packageInput({ omitProofState: true }));
    expect(missing.proofs[0]?.trust).toBe('ambiguous');
    expect(missing.proofs[0]?.confidence).toBe('low');
    expect(missing.proofs[0]?.trust).not.toBe('authoritative');
  });

  it('does not invent a proof when the package edge has none', () => {
    const graph = render(packageInput({ omitProof: true }));
    expect(graph.proofs).toEqual([]);
    expect(graph.relations).toEqual([]);
    expect(graph.diagnostics.map((item) => item.code)).not.toContain(
      'GRAPH_COMPAT_PROOF_WITHOUT_LOCATOR'
    );
  });

  it('does not silently drop a digest-only proof by inventing a locator', () => {
    const graph = render(packageInput({ locator: null, digest: 'f'.repeat(64) }));
    expect(graph.proofs).toEqual([]);
    expect(graph.diagnostics.map((item) => item.code)).toContain(
      'GRAPH_COMPAT_PROOF_WITHOUT_LOCATOR'
    );
  });

  it('keeps a second package proof instead of collapsing or deleting it', () => {
    const graph = render(packageInput({ extraEdge: true }));
    expect(graph.proofs.map((proof) => proof.artifact).sort()).toEqual([
      'src/index.ts',
      'src/other.ts',
    ]);
    expect(graph.proofs.some((proof) => proof.contentHash === 'e'.repeat(64))).toBe(true);
    expect(graph.proofs.find((proof) => proof.artifact === 'src/other.ts')?.trust).toBe(
      'authoritative'
    );
  });
});

describe('canonical evidence, freshness and quality retention', () => {
  it('keeps counterevidence, corroboration and policy provenance and deduplicates equal records', () => {
    const input = packageInput();
    const edge = input.graph.edges[0]!;
    const counter = {
      id: 'counter',
      sourceKind: 'source',
      relativeLocator: 'src/counter.ts',
      digest: { algorithm: 'sha256', value: 'e'.repeat(64) },
    };
    const group = {
      root: 'independent-root',
      evidence: [{ id: 'other', relativeLocator: 'src/other.ts', pointer: '/route', line: 9 }],
    };
    input.graph.edges = [
      {
        ...edge,
        derivations: ['inferred'],
        proof: {
          ...edge.proof,
          policy: { id: 'proof.policy', version: '3' },
          evaluatedAt: '2026-09-11T00:00:00Z',
          explanationCode: 'conflicting-observations',
          missingRequirements: ['runtime-proof'],
          counterEvidence: [counter],
          corroborationGroups: [group],
        },
      },
    ];
    const graph = render(input);
    expect(graph.proofs.map((proof) => proof.artifact).sort()).toEqual([
      'src/counter.ts',
      'src/index.ts',
      'src/other.ts',
    ]);
    expect(graph.relations[0]!.proofIds).toHaveLength(3);
    const detail = JSON.parse(
      graph.proofs.find((proof) => proof.artifact === 'src/counter.ts')!.detail!
    );
    expect(detail).toMatchObject({
      role: 'counter-evidence',
      evidence: counter,
      canonicalProvenance: {
        policy: { id: 'proof.policy', version: '3' },
        derivations: ['inferred'],
        counterEvidence: [counter],
        corroborationGroups: [group],
        missingRequirements: ['runtime-proof'],
      },
    });
    input.graph.edges = input.graph.edges.map((item) => ({
      ...item,
      proof: {
        ...item.proof,
        evidence: [...item.proof.evidence, ...item.proof.evidence],
        counterEvidence: [counter, counter],
      },
    }));
    expect(render(input).proofs).toEqual(graph.proofs);
  });

  it.each(['unresolved', 'omission', 'provider-failure', 'stale', 'conflict', 'coverage'] as const)(
    'does not erase independent canonical %s quality',
    (dimension) => {
      const input = packageInput();
      input.graph.edges = input.graph.edges.map((edge) => ({
        ...edge,
        freshness: { status: 'current' },
      }));
      expect(render(input, true).quality.completeness?.status).toBe('complete');
      if (dimension === 'unresolved')
        input.graph.unresolved = [{ id: 'u1', candidates: ['n-file'] }];
      if (dimension === 'omission')
        input.quality.omittedSubtrees = [
          { locator: 'vendor', class: 'budget', count: 3, bytes: 1024 },
        ];
      if (dimension === 'provider-failure')
        input.quality.providerFailures = [{ providerId: 'parser', code: 'parse-failed' }];
      if (dimension === 'stale')
        input.quality.staleZones = [{ scope: 'fixture', reason: 'expired' }];
      if (dimension === 'conflict') {
        input.graph.disputes = [{ id: 'c1', factIds: ['fact-1'] }];
        input.quality.conflicts = [{ id: 'c1', factIds: ['fact-1'] }];
        input.graph.edges = input.graph.edges.map((edge) => ({
          ...edge,
          state: 'disputed',
          facts: ['fact-1'],
        }));
      }
      if (dimension === 'coverage')
        input.quality.coverage = [{ dimension: 'source', status: 'blocked' }];
      const graph = render(input, true);
      expect(graph.quality.completeness?.status).toBe('bounded');
      if (dimension === 'conflict') expect(graph.quality.conflictCount).toBe(1);
      else expect(graph.quality.unknownCount).toBeGreaterThan(0);
      if (dimension === 'unresolved')
        expect(
          graph.diagnostics.some(
            (diagnostic) =>
              diagnostic.code === 'GRAPH_COMPAT_CANONICAL_UNRESOLVED' &&
              JSON.parse(diagnostic.message)[0].id === 'u1'
          )
        ).toBe(true);
    }
  );
  it('retains multiple evidence locations and distinguishes authority', () => {
    const input = packageInput();
    const edge = input.graph.edges[0];
    input.graph.edges = [
      {
        ...edge,
        proof: {
          ...edge.proof,
          evidence: [
            ...edge.proof.evidence,
            { relativeLocator: 'src/second.ts', pointer: '/x', line: 4, column: 2 },
          ],
        },
      },
      { ...edge, id: 'inferred', proof: { ...edge.proof, authorities: ['inferred'] } },
    ];
    const graph = render(input);
    expect(graph.relations[0].proofIds).toHaveLength(2);
    expect(graph.proofs).toHaveLength(3);
    expect(graph.proofs.find((p) => p.artifact === 'src/second.ts')).toMatchObject({
      pointer: '/x',
      line: 4,
      column: 2,
    });
    expect(graph.relations[0].proofIds).not.toContain(graph.relations[1].proofIds[0]);
  });
  it.each([
    ['current', 'fresh'],
    ['stale', 'stale'],
    ['unknown', 'unknown'],
  ] as const)('preserves %s freshness independently of proof strength', (status, expected) => {
    for (const state of ['verified', 'supported', 'unresolved']) {
      const input = packageInput({ proofState: state });
      input.graph.edges = input.graph.edges.map((edge) => ({ ...edge, freshness: { status } }));
      expect(render(input).proofs[0].freshness).toBe(expected);
    }
  });
  it('does not promote missing freshness or expired evidence', () => {
    expect(render(packageInput({ proofState: 'verified' })).proofs[0].freshness).toBe('unknown');
    const input = packageInput({ proofState: 'verified' });
    input.graph.edges = input.graph.edges.map((edge) => ({
      ...edge,
      freshness: { status: 'current', validUntil: '2000-01-01T00:00:00Z' },
    }));
    expect(render(input).proofs[0].freshness).toBe('stale');
  });
  it('retains unresolved and omission quality independently', () => {
    const input = packageInput();
    input.graph.unresolved = [{ factId: 'ambiguous' }];
    expect(render(input).quality.unknownCount).toBeGreaterThan(0);
    input.graph.unresolved = [];
    input.quality.omittedSubtrees = [{ locator: 'vendor', class: 'budget', count: 3, bytes: 1024 }];
    const graph = render(input);
    expect(graph.quality.completeness?.status).toBe('bounded');
    expect(graph.diagnostics.some((d) => d.code === 'GRAPH_COMPAT_OMITTED_SUBTREE')).toBe(true);
  });
});
