import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderInput,
  type GraphProviderRuntime,
} from '../contracts/index.js';
import { isPackageJsonLocator } from './delivery-locators.js';
import { warning } from './provider-support.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import type { GraphNativePort } from '../ports/index.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { projectVscodeManifestNative } from './vscode-manifest-native.js';

export const VSCODE_EXTENSION_MANIFEST_PROVIDER_ID =
  'workspai.graph.provider.vscode-extension-manifest';

const MAX_BYTES = 2 * 1024 * 1024;

function manifestInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => isPackageJsonLocator(input.locator))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createVscodeExtensionManifestProvider(
  options: {
    readonly loadNative?: () => Promise<GraphNativePort | undefined>;
    readonly native?: GraphNativePort;
  } = {}
): GraphProviderRuntime {
  const loadNative = options.native
    ? async () => options.native
    : (options.loadNative ??
      (async () => {
        const { loadNodeBundledGraphNativePort } = await import('../adapters/node/index.js');
        return loadNodeBundledGraphNativePort();
      }));
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: VSCODE_EXTENSION_MANIFEST_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'VS Code extension manifest commands',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'package', 'api'],
      relationKinds: ['contains', 'exposes'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['manifest.vscode-extension', 'manifest.vscode-command'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 50_000, maxInputBytes: MAX_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['vscode-extension-manifest'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) => isPackageJsonLocator(locator));
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['vscode-extension-manifest'] : [],
        missingPermissions: [],
        diagnostics: [],
      };
    },
    collect: async (request) => {
      const inputs = manifestInputs(request.inputs);
      const facts: GraphFactBatch['facts'][number][] = [];
      const diagnostics: GraphDiagnostic[] = [];
      const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      const processing: GraphFactBatch['processing'][number][] = [];
      const native = await loadNative();
      if (!native?.sourcePipelineCommand || !native.canonicalizeFactBatch) {
        throw new Error('vscode-manifest-native-unavailable');
      }

      for (const [inputIndex, input] of inputs.entries()) {
        if (request.signal?.aborted) throw new Error('VS Code extension collection was cancelled.');
        let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
        const inputDiagnostics: GraphDiagnostic[] = [];
        try {
          const source = await request.readInput(input, {
            maxBytes: MAX_BYTES,
            signal: request.signal,
          });
          const projected = projectVscodeManifestNative(native, source, {
            locator: input.locator,
            scope: request.scope,
            providerId: manifest.id,
            providerVersion: manifest.version,
            digest: input.digest,
            inputDigest: input.digest,
            inputIndex,
            remaining: manifest.limits.maxFacts - facts.length,
          });
          if (projected.compact) {
            facts.push(
              ...materializeNativeCompactFacts(
                native,
                projected.compact,
                input.locator,
                request.observedAt
              )
            );
          }
          if (projected.truncated) {
            outcome = 'omitted';
            const limit = warning(
              'graph.vscode-command-limit-reached',
              input.locator,
              'VS Code commands exceeded the provider fact budget and were truncated.'
            );
            diagnostics.push(limit);
            inputDiagnostics.push(limit);
            unknownZones.push({
              code: 'graph.vscode-commands-truncated',
              scope: input.locator,
              reason: 'Some declared commands were omitted by the provider resource policy.',
            });
          }
        } catch {
          const failure = warning(
            'graph.vscode-manifest-invalid',
            input.locator,
            'VS Code extension manifest could not be admitted as a portable command surface.'
          );
          diagnostics.push(failure);
          inputDiagnostics.push(failure);
          unknownZones.push({
            code: 'graph.vscode-manifest-unreadable',
            scope: input.locator,
            reason: 'VS Code commands remained unknown because the manifest could not be admitted.',
          });
          outcome = 'failed';
        }
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'vscode-extension-manifest', version: manifest.version },
          outcome,
          ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
          diagnostics: inputDiagnostics,
        });
      }

      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
        scope: request.scope,
        inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
        facts,
        diagnostics,
        coverage: [
          {
            dimension: 'vscode-manifests',
            observed: inputs.length,
            expected: inputs.length,
          },
        ],
        unknownZones,
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status:
          processing.some((entry) => entry.outcome !== 'processed') || unknownZones.length > 0
            ? 'partial'
            : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
  };
}
