import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { createNativeGovernanceProvider } from './native-governance-provider.js';
export const ARCHITECTURE_DECISIONS_PROVIDER_ID = 'workspai.graph.provider.architecture-decisions';
const MAX_BYTES = 2 * 1024 * 1024;
export function createArchitectureDecisionsProvider(
  options: { loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: ARCHITECTURE_DECISIONS_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'Architecture decision records',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'decision'],
      relationKinds: ['decided-by'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['governance.decision'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 20_000, maxInputBytes: MAX_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['architecture-decisions'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };
  return createNativeGovernanceProvider(
    manifest,
    {
      profile: 1,
      stage: 'architecture-decisions',
      supportedInput: 'architecture-decisions',
      invalidCode: 'graph.architecture-decision-invalid',
      invalidMessage:
        'Architecture decision could not be admitted as a portable governance surface.',
      unreadableCode: 'graph.architecture-decision-unreadable',
      unreadableReason:
        'Architecture decisions remained unknown because the document could not be admitted.',
      truncatedCode: 'graph.architecture-decision-truncated',
      truncatedReason: 'Architecture-decision facts exceeded the provider output budget.',
    },
    options
  );
}
