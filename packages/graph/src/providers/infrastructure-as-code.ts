import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphProviderInput,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import { isInfrastructureLocator } from './delivery-locators.js';
import type { GraphNativePort } from '../ports/index.js';
import { projectInfrastructureNative } from './structured-documents-native.js';
import { nativeDeliveryCollection } from './native-delivery-provider.js';

export const INFRASTRUCTURE_AS_CODE_PROVIDER_ID = 'workspai.graph.provider.infrastructure-as-code';

const MAX_BYTES = 4 * 1024 * 1024;

function iacInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => isInfrastructureLocator(input.locator))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createInfrastructureAsCodeProvider(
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
    id: INFRASTRUCTURE_AS_CODE_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'Dockerfile, Terraform and Helm infrastructure',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'container', 'image', 'deployment', 'database', 'queue'],
      relationKinds: ['deployed-as', 'declares', 'requires'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['runtime.dockerfile', 'runtime.terraform', 'runtime.helm-chart'],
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
    supportedInputs: ['infrastructure-as-code'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) =>
        isInfrastructureLocator(locator)
      );
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['infrastructure-as-code'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    ...nativeDeliveryCollection(manifest, loadNative, iacInputs, projectInfrastructureNative, {
      stage: 'infrastructure-as-code',
      coverage: 'infrastructure-documents',
      invalidCode: 'graph.infrastructure-invalid',
      invalidMessage: 'Infrastructure input could not be admitted as a portable runtime surface.',
      unreadableCode: 'graph.infrastructure-unreadable',
      unreadableReason:
        'Infrastructure topology remained unknown because the definition could not be admitted.',
    }),
  };
}
