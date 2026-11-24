import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { createNativeRepositorySurfacesProvider } from './repository-surfaces-native.js';
export const REPOSITORY_SURFACES_PROVIDER_ID = 'workspai.graph.provider.repository-surfaces';
export function createRepositorySurfacesProvider(
  options: { loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: REPOSITORY_SURFACES_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'Repository contracts, runtime and delivery surfaces',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'artifact', 'contract', 'container', 'workflow', 'test'],
      relationKinds: ['declares', 'contains'],
      relationSemantics: ['declarative', 'structural'] as const,
      factFamilies: [
        'artifact.matlab',
        'declaration.contract',
        'declaration.runtime',
        'delivery.workflow',
        'delivery.test',
      ],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 100_000 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['contract-declarations', 'runtime-declarations', 'delivery-surfaces'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return createNativeRepositorySurfacesProvider(manifest, options);
}
