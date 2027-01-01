import { describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceKnowledgeGraphGeneration,
  sealWorkspaceKnowledgeGraph,
  workspaceKnowledgeGraphGenerationIsCurrent,
} from '../workspace-knowledge-graph-generation.js';
import type { WorkspaceKnowledgeGraph } from '../contracts/workspace-knowledge-graph-contract.js';
import { hashCanonicalJson } from '../workspace-model-hash.js';
import { requireWorkspaceNativePort } from '../graph-package-workspace-algorithms.js';
import * as algorithms from '../graph-package-workspace-algorithms.js';

const scope = {
  scopeId: 'api',
  graphContractId: 'workspai.graph.canonical-graph',
  graphContractVersion: '0.1.0-candidate',
  inputsDigest: 'a'.repeat(64),
  providerSetDigest: 'b'.repeat(64),
  compositionPolicyDigest: 'c'.repeat(64),
};

describe('persisted graph semantic generation', () => {
  it('preserves exact quality ratios through native metadata decoding', () => {
    const graph = {
      entities: [],
      quality: Object.fromEntries(
        Array.from({ length: 119 }, (_, index) => [`ratio-${index}`, 1 / (index + 1)])
      ),
    } as unknown as WorkspaceKnowledgeGraph;
    expect(sealWorkspaceKnowledgeGraph(graph).integrity?.graphDigest).toBe(
      hashCanonicalJson(graph)
    );
  });
  it('never seals an undefined digest returned by a bounded native port', () => {
    const spy = vi
      .spyOn(algorithms, 'hashWorkspaceGraphRecords')
      .mockReturnValue(undefined as unknown as string);
    try {
      expect(() =>
        sealWorkspaceKnowledgeGraph({ entities: [] } as unknown as WorkspaceKnowledgeGraph)
      ).toThrow('GRAPH_WORKSPACE_SNAPSHOT_HASH_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
  });

  it('seals snapshots above the compact command limit entirely in Rust', () => {
    const graph = {
      entities: [],
      padding: 'x'.repeat(25 * 1024 * 1024),
    } as unknown as WorkspaceKnowledgeGraph;
    const sealed = sealWorkspaceKnowledgeGraph(graph);
    expect(sealed.integrity?.graphDigest).toBe(hashCanonicalJson(graph));
  });
  it('fails closed when native snapshot hashing is unavailable instead of repeating it in TypeScript', () => {
    const port = requireWorkspaceNativePort();
    const spy = vi
      .spyOn(algorithms, 'requireWorkspaceNativePort')
      .mockReturnValue({ ...port, sourcePipelineCommand: undefined });
    try {
      expect(() =>
        sealWorkspaceKnowledgeGraph({ entities: [] } as unknown as WorkspaceKnowledgeGraph)
      ).toThrow('GRAPH_WORKSPACE_SNAPSHOT_HASH_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
  });
  it('seals the graph with the Rust canonical JSON digest and omits prior root integrity', () => {
    const graph = {
      schemaVersion: 'workspace-knowledge-graph.v1',
      generatedAt: '2026-10-23T12:00:00.000Z',
      '10': 'ten',
      '2': 'two',
      nested: { integrity: 'nested value', '😀': 'unicode' },
      entities: [],
      relations: [],
      proofs: [],
      providers: [],
      diagnostics: [],
      quality: { entityCount: 0, relationCount: 0, proofCount: 0 },
      integrity: { algorithm: 'sha256', graphDigest: 'f'.repeat(64) },
    } as unknown as WorkspaceKnowledgeGraph;
    const { integrity: _priorIntegrity, ...body } = graph;

    const nativeDigest = requireWorkspaceNativePort().hashWorkspaceSnapshot?.(
      Buffer.from(JSON.stringify(graph), 'utf8')
    );
    const sealed = sealWorkspaceKnowledgeGraph(graph);

    expect(nativeDigest).toBe(hashCanonicalJson(body));
    expect(sealed.integrity?.graphDigest).toBe(hashCanonicalJson(body));
    expect(sealed.integrity?.graphDigest).not.toBe('f'.repeat(64));
  });

  it('preserves escaped text and UTF-16 pairs split between transport frames', () => {
    const graph = {
      entities: [{ id: 'a', nested: { b: 2, a: 1 } }],
      nested: { value: 'a'.repeat(65535) + '🎉\n"\\\ud800z\udfff' },
    } as unknown as WorkspaceKnowledgeGraph;
    expect(sealWorkspaceKnowledgeGraph(graph).integrity?.graphDigest).toBe(
      hashCanonicalJson(graph)
    );
  });

  it('owns its scope records and detects a changed generation body', () => {
    const input = { ...scope };
    const generation = createWorkspaceKnowledgeGraphGeneration([input]);
    input.providerSetDigest = 'd'.repeat(64);
    expect(generation.scopes[0]?.providerSetDigest).toBe('b'.repeat(64));
    expect(workspaceKnowledgeGraphGenerationIsCurrent(generation)).toBe(true);
    expect(workspaceKnowledgeGraphGenerationIsCurrent({ ...generation, scopes: [input] })).toBe(
      false
    );
  });

  it('invalidates the previous engine profile even when its own digests agree', () => {
    const { digest: _digest, ...generation } = createWorkspaceKnowledgeGraphGeneration([scope]);
    const semanticProfile = {
      ...generation.semanticProfile,
      graphEngine: 'workspai.graph-engine.semantic.v4',
    };
    const previous = {
      ...generation,
      semanticProfile,
      semanticProfileDigest: hashCanonicalJson(semanticProfile),
    };
    expect(
      workspaceKnowledgeGraphGenerationIsCurrent({
        ...previous,
        digest: hashCanonicalJson(previous),
      })
    ).toBe(false);
  });

  it.each(['graphEngine', 'providerProfile', 'ontology', 'proofPolicy'] as const)(
    'invalidates an incompatible %s even with internally consistent checksums',
    (key) => {
      const generation = structuredClone(createWorkspaceKnowledgeGraphGeneration([scope]));
      const changed = { ...generation.semanticProfile, [key]: 'unsupported.semantic.epoch' };
      const { digest: _digest, ...body } = generation;
      const next = {
        ...body,
        semanticProfile: changed,
        semanticProfileDigest: hashCanonicalJson(changed),
      };
      expect(
        workspaceKnowledgeGraphGenerationIsCurrent({ ...next, digest: hashCanonicalJson(next) })
      ).toBe(false);
    }
  );

  it.each(['semanticEpoch', 'rendererVersion'])(
    'invalidates an incompatible %s without a source edit',
    (key) => {
      const { digest: _digest, ...body } = createWorkspaceKnowledgeGraphGeneration([scope]);
      const next = { ...body, [key]: 'unsupported.epoch' };
      expect(
        workspaceKnowledgeGraphGenerationIsCurrent({ ...next, digest: hashCanonicalJson(next) })
      ).toBe(false);
    }
  );

  it('rejects missing or malformed metadata without throwing', () => {
    for (const value of [
      undefined,
      null,
      {},
      { semanticProfile: null },
      { ...createWorkspaceKnowledgeGraphGeneration([scope]), semanticProfile: undefined },
    ]) {
      expect(() => workspaceKnowledgeGraphGenerationIsCurrent(value)).not.toThrow();
      expect(workspaceKnowledgeGraphGenerationIsCurrent(value)).toBe(false);
    }
  });
});
