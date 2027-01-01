import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphProviderInput,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import { isKubernetesLocator } from './delivery-locators.js';
import type { GraphNativePort } from '../ports/index.js';
import { projectKubernetesTopologyNative } from './structured-documents-native.js';
import { nativeDeliveryCollection } from './native-delivery-provider.js';

export const KUBERNETES_TOPOLOGY_PROVIDER_ID = 'workspai.graph.provider.kubernetes-topology';

const MAX_BYTES = 4 * 1024 * 1024;
const RECORDED_INTERACTION_PATH = /(?:^|\/)(?:cassettes?|recordings?|snapshots?)(?:\/|$)/iu;

function kubernetesInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter(
      (input) =>
        isKubernetesLocator(input.locator) && !RECORDED_INTERACTION_PATH.test(input.locator)
    )
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createKubernetesTopologyProvider(
  options: { loadNative?: () => Promise<GraphNativePort | undefined> } = {}
): GraphProviderRuntime {
  const loadNative =
    options.loadNative ??
    (async () => {
      const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
      return loadNodeBundledGraphNativePort();
    });
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: KUBERNETES_TOPOLOGY_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'Kubernetes resource topology',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'deployment', 'service', 'environment'],
      relationKinds: ['contains', 'deployed-as', 'runs-on'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['runtime.kubernetes-resource', 'runtime.kubernetes-namespace'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 250_000, maxInputBytes: MAX_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['kubernetes-manifests'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) => isKubernetesLocator(locator));
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['kubernetes-manifests'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    ...nativeDeliveryCollection(
      manifest,
      loadNative,
      kubernetesInputs,
      projectKubernetesTopologyNative,
      {
        stage: 'kubernetes-topology',
        coverage: 'kubernetes-documents',
        processedCoverage: true,
        invalidCode: 'graph.kubernetes-invalid',
        invalidMessage: 'Kubernetes input could not be admitted as a portable manifest surface.',
        unreadableCode: 'graph.kubernetes-unreadable',
        unreadableReason:
          'Kubernetes topology remained unknown because the manifest could not be admitted.',
        unsupported: {
          code: 'graph.kubernetes-templated-unsupported',
          reason: 'Helm/Go templated manifests are outside the portable Kubernetes surface.',
        },
      }
    ),
  };
}
