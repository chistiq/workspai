import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { createNativeGovernanceProvider } from './native-governance-provider.js';
export const DOCUMENTATION_SURFACES_PROVIDER_ID = 'workspai.graph.provider.documentation-surfaces';
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
export function createDocumentationSurfacesProvider(
  options: { loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: DOCUMENTATION_SURFACES_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'Authored documentation surfaces',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'document'],
      relationKinds: ['documented-by'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['governance.document'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 10_000, maxInputBytes: MAX_DOCUMENT_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['documentation-surfaces'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };
  return createNativeGovernanceProvider(
    manifest,
    {
      profile: 0,
      stage: 'documentation-surfaces',
      supportedInput: 'documentation-surfaces',
      invalidCode: 'graph.documentation-invalid',
      invalidMessage: 'Documentation input could not be admitted as a portable document surface.',
      unreadableCode: 'graph.documentation-unreadable',
      unreadableReason:
        'Document identity remained unknown because the file could not be admitted.',
      truncatedCode: 'graph.documentation-truncated',
      truncatedReason: 'Documentation facts exceeded the provider output budget.',
    },
    options
  );
}
