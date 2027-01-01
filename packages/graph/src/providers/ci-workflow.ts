import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphProviderInput,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import { isCiWorkflowLocator } from './delivery-locators.js';
import type { GraphNativePort } from '../ports/index.js';
import { projectCiWorkflowNative } from './structured-documents-native.js';
import { nativeDeliveryCollection } from './native-delivery-provider.js';

export const CI_WORKFLOW_PROVIDER_ID = 'workspai.graph.provider.ci-workflow';

const MAX_BYTES = 4 * 1024 * 1024;
function ciInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => isCiWorkflowLocator(input.locator))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createCiWorkflowProvider(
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
    id: CI_WORKFLOW_PROVIDER_ID,
    version: '0.1.1-candidate',
    displayName: 'CI workflow and pipeline topology',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'pipeline', 'command'],
      relationKinds: ['contains'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['delivery.ci-pipeline', 'delivery.ci-job'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 100_000, maxInputBytes: MAX_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['ci-workflows'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) => isCiWorkflowLocator(locator));
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['ci-workflows'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    ...nativeDeliveryCollection(manifest, loadNative, ciInputs, projectCiWorkflowNative, {
      stage: 'ci-workflow',
      coverage: 'ci-workflows',
      invalidCode: 'graph.ci-workflow-invalid',
      invalidMessage: 'CI workflow input could not be admitted as a portable pipeline surface.',
      unreadableCode: 'graph.ci-workflow-unreadable',
      unreadableReason: 'CI topology remained unknown because the workflow could not be admitted.',
    }),
  };
}
