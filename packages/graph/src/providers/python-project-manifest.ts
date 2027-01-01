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
import { isPythonProjectManifestLocator } from './delivery-locators.js';
import { warning } from './provider-support.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import type { GraphNativePort } from '../ports/index.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { projectPythonScriptsNative } from './python-scripts-native.js';

export const PYTHON_PROJECT_MANIFEST_PROVIDER_ID =
  'workspai.graph.provider.python-project-manifest';

const MAX_BYTES = 2 * 1024 * 1024;

function manifestInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => isPythonProjectManifestLocator(input.locator))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createPythonProjectManifestProvider(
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
    id: PYTHON_PROJECT_MANIFEST_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Python project manifest scripts',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'api'],
      relationKinds: ['exposes'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['manifest.python-script'],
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
    supportedInputs: ['python-project-manifest'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const applicable = request.availableInputs.some((locator) =>
        isPythonProjectManifestLocator(locator)
      );
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: applicable ? 'applicable' : 'not-applicable',
        matchedInputs: applicable ? ['python-project-manifest'] : [],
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
        throw new Error('python-manifest-native-unavailable');
      }

      for (const [inputIndex, input] of inputs.entries()) {
        if (request.signal?.aborted) throw new Error('Python manifest collection was cancelled.');
        let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
        const inputDiagnostics: GraphDiagnostic[] = [];
        try {
          const source = await request.readInput(input, {
            maxBytes: MAX_BYTES,
            signal: request.signal,
          });
          const projected = projectPythonScriptsNative(native, source, {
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
              'graph.python-manifest-script-limit-reached',
              input.locator,
              'Declared Python scripts exceeded the provider fact budget and were truncated.'
            );
            diagnostics.push(limit);
            inputDiagnostics.push(limit);
            unknownZones.push({
              code: 'graph.python-manifest-scripts-truncated',
              scope: input.locator,
              reason: 'Some declared Python scripts were omitted by the provider resource policy.',
            });
          }
        } catch {
          const failure = warning(
            'graph.python-manifest-invalid',
            input.locator,
            'Python project manifest could not be admitted as a portable script surface.'
          );
          diagnostics.push(failure);
          inputDiagnostics.push(failure);
          unknownZones.push({
            code: 'graph.python-manifest-unreadable',
            scope: input.locator,
            reason:
              'Python console scripts remained unknown because the manifest could not be admitted.',
          });
          outcome = 'failed';
        }
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'python-project-manifest', version: manifest.version },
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
            dimension: 'python-manifests',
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
