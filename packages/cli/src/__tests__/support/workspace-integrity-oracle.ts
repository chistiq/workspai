// Frozen pre-migration integrity oracle. Never imported by product code.
import { hashCanonicalJson } from '../../workspace-model-hash.js';

export function workspaceKnowledgeGraphIntegrityMatches(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const graph = value as Record<string, unknown>;
  const integrity = graph.integrity;
  if (!integrity || typeof integrity !== 'object' || Array.isArray(integrity)) return false;
  const entry = integrity as Record<string, unknown>;
  if (
    entry.algorithm !== 'sha256' ||
    typeof entry.graphDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(entry.graphDigest)
  )
    return false;
  const { integrity: _ignored, ...body } = graph;
  return hashCanonicalJson(body) === entry.graphDigest;
}
