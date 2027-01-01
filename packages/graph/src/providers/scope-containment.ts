import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphFactBatch,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
import {
  hostIdentityNativeLoader,
  projectHostIdentityNative,
  type HostIdentityNativeOptions,
} from './host-identity-native.js';
import { encodeFactBatchIdentity } from '../conformance/portable-identifier-codec.js';

export const SCOPE_CONTAINMENT_PROVIDER_ID = 'workspai.graph.provider.scope-containment';
export const WORKSPACE_IDENTITY_INPUT_LOCATOR = 'workspai.workspace-identity';

/** Host-only locators must never be classified as repository files. */
export function isHostSuppliedGraphInputLocator(locator: string): boolean {
  return locator === WORKSPACE_IDENTITY_INPUT_LOCATOR;
}

export function createScopeContainmentProvider(
  options: HostIdentityNativeOptions = {}
): GraphProviderRuntime {
  const loadNative = hostIdentityNativeLoader(options);
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: SCOPE_CONTAINMENT_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Host-supplied workspace containment',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['workspace', 'repository'],
      relationKinds: ['contains'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['scope.containment'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 5_000, maxFacts: 1 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['workspace-identity'],
    incremental: 'none' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.includes(WORKSPACE_IDENTITY_INPUT_LOCATOR);
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['workspace-identity'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      if (request.signal?.aborted) throw new Error('Scope containment collection was cancelled.');
      const identityInput = request.inputs.find(
        (input) => input.locator === WORKSPACE_IDENTITY_INPUT_LOCATOR
      );
      const unknownBatch = (reason: string, code: string): GraphFactBatch => ({
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeFactBatchIdentity(manifest.id, 'singleton'),
        scope: request.scope,
        inputs: identityInput
          ? [{ locator: identityInput.locator, digest: identityInput.digest }]
          : request.inputs.slice(0, 1).map((input) => ({
              locator: input.locator,
              digest: input.digest,
            })),
        facts: [],
        diagnostics: [],
        coverage: [{ dimension: 'scope-containment', observed: 0, expected: 1 }],
        unknownZones: [
          {
            code,
            scope: WORKSPACE_IDENTITY_INPUT_LOCATOR,
            reason,
          },
        ],
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: 'partial',
        processing: identityInput
          ? [
              {
                input: { locator: identityInput.locator, digest: identityInput.digest },
                provider: { id: manifest.id, version: manifest.version },
                stage: { id: 'scope-containment', version: manifest.version },
                outcome: 'failed',
                diagnostics: [],
              },
            ]
          : [],
      });
      if (!identityInput) {
        return unknownBatch(
          'Workspace containment is unknown because the host did not supply workspai.workspace-identity evidence.',
          'graph.scope-containment-identity-missing'
        );
      }
      const bytes = await request.readInput(identityInput, {
        maxBytes: 4 * 1024,
        signal: request.signal,
      });
      const native = await loadNative();
      if (!native?.sourcePipelineCommand) throw new Error('scope-containment-native-unavailable');
      const compact = projectHostIdentityNative(
        native,
        1,
        bytes,
        identityInput,
        request.scope,
        manifest
      );
      if (!compact)
        return unknownBatch(
          'Workspace containment is unknown because the host identity document is invalid.',
          'graph.scope-containment-identity-invalid'
        );
      const facts = request.consumeObservedEdgeNativeCompact
        ? []
        : materializeNativeCompactFacts(native, compact, identityInput.locator, request.observedAt);
      if (request.consumeObservedEdgeNativeCompact)
        noteNativeSourceEdges('projected', manifest.id, compact.factCount);

      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeFactBatchIdentity(manifest.id, 'singleton'),
        scope: request.scope,
        inputs: [{ locator: identityInput.locator, digest: identityInput.digest }],
        facts,
        ...(request.consumeObservedEdgeNativeCompact ? { nativeCompactBatch: compact } : {}),
        diagnostics: [],
        coverage: [{ dimension: 'scope-containment', observed: 1, expected: 1 }],
        unknownZones: [],
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: 'complete',
        processing: [
          {
            input: { locator: identityInput.locator, digest: identityInput.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'scope-containment', version: manifest.version },
            outcome: 'processed',
            outputDigest: identityInput.digest,
            diagnostics: [],
          },
        ],
      } satisfies GraphFactBatch;
    },
  };
}
