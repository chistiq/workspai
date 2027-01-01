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
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import { sealProductOwnedGraphFact } from '../domain/admitted-graph-facts.js';
import type { GraphNativePort } from '../ports/index.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import {
  parsePackageManifestNative,
  projectPackageManifestNative,
} from './package-manifest-native.js';

export const PACKAGE_JSON_PROVIDER_ID = 'workspai.graph.provider.package-json';

const MAX_PACKAGE_JSON_BYTES = 2 * 1024 * 1024;
function packageJsonInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => input.locator === 'package.json' || input.locator.endsWith('/package.json'))
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

function diagnostic(code: string, path: string, message: string): GraphDiagnostic {
  return { code, severity: 'warning', path, message };
}

export function createPackageJsonProvider(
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
    id: PACKAGE_JSON_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Package.json declarations',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'package', 'command'],
      relationKinds: ['contains', 'depends-on', 'declares'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['manifest.package', 'manifest.dependency', 'manifest.script'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: {
      maxDurationMs: 30_000,
      maxFacts: 200_000,
      maxInputBytes: MAX_PACKAGE_JSON_BYTES,
    },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['package.json'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => ({
      contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      status: request.availableInputs.some(
        (locator) => locator === 'package.json' || locator.endsWith('/package.json')
      )
        ? 'applicable'
        : 'not-applicable',
      matchedInputs: request.availableInputs.some(
        (locator) => locator === 'package.json' || locator.endsWith('/package.json')
      )
        ? ['package.json']
        : [],
      missingPermissions: [],
      diagnostics: [],
    }),
    collect: async (request) => {
      const inputs = packageJsonInputs(request.inputs);
      const facts: import('../contracts/index.js').GraphWorkspaceFact[] = [];
      const diagnostics: GraphDiagnostic[] = [];
      const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
      const processing: GraphFactBatch['processing'][number][] = [];
      const native = await loadNative();
      if (!native?.sourcePipelineCommand || !native.canonicalizeFactBatch) {
        throw new Error('package-manifest-native-unavailable');
      }

      for (const [inputIndex, input] of inputs.entries()) {
        if (request.signal?.aborted) throw new Error('Package manifest collection was cancelled.');
        try {
          const bytes = await request.readInput(input, {
            maxBytes: MAX_PACKAGE_JSON_BYTES,
            signal: request.signal,
          });
          const parsed = parsePackageManifestNative(native, bytes);
          const dependencies = [...parsed.dependencies].sort((left, right) =>
            left.localeCompare(right)
          );
          const scripts = [...parsed.scripts].sort((left, right) => left.localeCompare(right));
          const futureManifestFacts = inputs.length - inputIndex - 1;
          const remainingFactBudget = Math.max(
            0,
            manifest.limits.maxFacts - facts.length - futureManifestFacts - 1
          );
          const projected = projectPackageManifestNative(native, parsed.plan, {
            locator: input.locator,
            scope: request.scope,
            providerId: manifest.id,
            providerVersion: manifest.version,
            digest: input.digest,
            inputDigest: input.digest,
            inputIndex,
            remaining: remainingFactBudget,
            dependencies,
            scripts,
          });
          const materialized = materializeNativeCompactFacts(
            native,
            projected.compact,
            input.locator,
            request.observedAt
          );
          if (projected.declaredNameMissing) {
            const [packageFact, ...declarationFacts] = materialized;
            if (!packageFact) throw new Error('package-manifest-package-fact-missing');
            facts.push(
              sealProductOwnedGraphFact({
                ...packageFact,
                unknownZones: [
                  {
                    code: 'graph.package-name-undeclared',
                    scope: input.locator,
                    reason: 'The package manifest does not declare a package name.',
                  },
                ],
              }),
              ...declarationFacts
            );
          } else {
            facts.push(...materialized);
          }
          if (projected.declaredNameMissing) {
            unknownZones.push({
              code: 'graph.package-name-undeclared',
              scope: input.locator,
              reason: 'The package manifest does not declare a package name.',
            });
          }
          if (projected.dependenciesTruncated) {
            diagnostics.push(
              diagnostic(
                'graph.package-dependency-limit-reached',
                input.locator,
                'Package dependencies exceeded the provider fact budget and were truncated.'
              )
            );
            unknownZones.push({
              code: 'graph.package-dependencies-truncated',
              scope: input.locator,
              reason: 'Some declared dependencies were omitted by the provider resource policy.',
            });
          }
          if (projected.scriptsTruncated) {
            diagnostics.push(
              diagnostic(
                'graph.package-script-limit-reached',
                input.locator,
                'Package scripts exceeded the provider fact budget and were truncated.'
              )
            );
            unknownZones.push({
              code: 'graph.package-scripts-truncated',
              scope: input.locator,
              reason:
                'Some declared script identities were omitted by the provider resource policy.',
            });
          }
          const truncated = projected.dependenciesTruncated || projected.scriptsTruncated;
          processing.push({
            input: { locator: input.locator, digest: input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'package-json-declarations', version: manifest.version },
            outcome: truncated ? 'omitted' : 'processed',
            ...(truncated ? {} : { outputDigest: input.digest }),
            diagnostics: diagnostics.filter((entry) => entry.path === input.locator),
          });
        } catch {
          const failure = diagnostic(
            'graph.package-manifest-invalid',
            input.locator,
            'Package manifest could not be parsed within the admitted provider boundary.'
          );
          diagnostics.push(failure);
          unknownZones.push({
            code: 'graph.package-manifest-unreadable',
            scope: input.locator,
            reason: 'Package declarations are unknown because the manifest could not be admitted.',
          });
          processing.push({
            input: { locator: input.locator, digest: input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'package-json-declarations', version: manifest.version },
            outcome: 'failed',
            diagnostics: [failure],
          });
        }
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
          { dimension: 'package-manifests', observed: inputs.length, expected: inputs.length },
        ],
        unknownZones,
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: processing.some(
          (entry) => entry.outcome === 'failed' || entry.outcome === 'omitted'
        )
          ? 'partial'
          : 'complete',
        processing,
      } satisfies GraphFactBatch;
    },
  };
}
