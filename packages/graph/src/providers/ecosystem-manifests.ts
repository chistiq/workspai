/** Rust-owned ecosystem manifest parsing, identity and compact fact projection. */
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
import type { GraphNativePort } from '../ports/index.js';
import { encodeProviderCountBatchIdentity } from '../conformance/portable-identifier-codec.js';
import { materializeNativeCompactFacts } from './native-compact-materialized.js';
import { warning } from './provider-support.js';
import {
  parseEcosystemManifestNative,
  projectEcosystemManifestNative,
} from './ecosystem-manifest-native.js';

export const ECOSYSTEM_MANIFESTS_PROVIDER_ID = 'workspai.graph.provider.ecosystem-manifests';
const MAX_BYTES = 2 * 1024 * 1024;

const MANIFEST_TOKENS = {
  cargo: 'cargo-toml',
  go: 'go-mod',
  cmake: 'cmake-lists',
  composer: 'composer-json',
  maven: 'maven-pom',
  nuget: 'nuget-proj',
  python: 'python-manifest',
  gradle: 'gradle-build',
  ruby: 'gemfile',
  elixir: 'mix-exs',
  dart: 'pubspec-yaml',
  swift: 'package-swift',
  clojure: 'clojure-manifest',
  scala: 'sbt-build',
} as const;
type Ecosystem = keyof typeof MANIFEST_TOKENS;

function ecosystemOf(locator: string): Ecosystem | undefined {
  const name = locator.slice(locator.lastIndexOf('/') + 1);
  if (name === 'Cargo.toml') return 'cargo';
  if (name === 'go.mod') return 'go';
  if (name === 'CMakeLists.txt') return 'cmake';
  if (name === 'composer.json') return 'composer';
  if (name === 'pom.xml') return 'maven';
  if (/\.(?:cs|fs|vb)proj$/iu.test(name)) return 'nuget';
  if (name === 'requirements.txt' || name === 'pyproject.toml') return 'python';
  if (name === 'build.gradle' || name === 'build.gradle.kts') return 'gradle';
  if (name === 'Gemfile') return 'ruby';
  if (name === 'mix.exs') return 'elixir';
  if (name === 'pubspec.yaml') return 'dart';
  if (name === 'Package.swift') return 'swift';
  if (name === 'project.clj' || name === 'deps.edn') return 'clojure';
  if (name === 'build.sbt') return 'scala';
  return undefined;
}

function manifestInputs(inputs: readonly GraphProviderInput[]): GraphProviderInput[] {
  return inputs
    .filter((input) => ecosystemOf(input.locator) !== undefined)
    .sort((left, right) => left.locator.localeCompare(right.locator));
}

export function createEcosystemManifestsProvider(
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
    id: ECOSYSTEM_MANIFESTS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Declared ecosystem manifest dependencies',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'package'],
      relationKinds: ['contains', 'depends-on'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['manifest.package', 'manifest.dependency'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: 200_000, maxInputBytes: MAX_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: Object.values(MANIFEST_TOKENS),
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => {
      const matchedInputs = [
        ...new Set(
          request.availableInputs.flatMap((locator) => {
            const ecosystem = ecosystemOf(locator);
            return ecosystem ? [MANIFEST_TOKENS[ecosystem]] : [];
          })
        ),
      ].sort((left, right) => left.localeCompare(right));
      return {
        contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        status: matchedInputs.length > 0 ? 'applicable' : 'not-applicable',
        matchedInputs,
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
      if (!native?.sourcePipelineCommand || !native.canonicalizeFactBatch)
        throw new Error('ecosystem-manifest-native-unavailable');

      for (const [inputIndex, input] of inputs.entries()) {
        if (request.signal?.aborted)
          throw new Error('Ecosystem manifest collection was cancelled.');
        let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
        const inputDiagnostics: GraphDiagnostic[] = [];
        try {
          const source = await request.readInput(input, {
            maxBytes: MAX_BYTES,
            signal: request.signal,
          });
          const parsed = parseEcosystemManifestNative(native, input.locator, source);
          // Keep the established host locale ordinal contract; Rust verifies this is an exact permutation.
          const dependencies = [...parsed.dependencies].sort((left, right) =>
            left.localeCompare(right)
          );
          const projected = projectEcosystemManifestNative(native, parsed.plan, {
            locator: input.locator,
            scope: request.scope,
            providerId: manifest.id,
            providerVersion: manifest.version,
            digest: input.digest,
            inputDigest: input.digest,
            inputIndex,
            remaining: manifest.limits.maxFacts - facts.length,
            dependencies,
          });
          facts.push(
            ...materializeNativeCompactFacts(
              native,
              projected.compact,
              input.locator,
              request.observedAt
            )
          );
          if (projected.dependenciesTruncated) {
            const item = warning(
              'graph.manifest-dependency-limit-reached',
              input.locator,
              'Declared manifest dependencies exceeded the provider fact budget and were truncated.'
            );
            diagnostics.push(item);
            inputDiagnostics.push(item);
            unknownZones.push({
              code: 'graph.manifest-dependencies-truncated',
              scope: input.locator,
              reason: 'Some declared dependencies were omitted by the provider resource policy.',
            });
            outcome = 'omitted';
          }
        } catch (error) {
          if (request.signal?.aborted) throw error;
          const item = warning(
            'graph.ecosystem-manifest-invalid',
            input.locator,
            'Ecosystem manifest could not be admitted within the declared-dependency boundary.'
          );
          diagnostics.push(item);
          inputDiagnostics.push(item);
          unknownZones.push({
            code: 'graph.ecosystem-manifest-unreadable',
            scope: input.locator,
            reason: 'Declared dependencies are unknown because the manifest could not be admitted.',
          });
          outcome = 'failed';
        }
        processing.push({
          input: { locator: input.locator, digest: input.digest },
          provider: { id: manifest.id, version: manifest.version },
          stage: { id: 'ecosystem-manifests', version: manifest.version },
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
          { dimension: 'ecosystem-manifests', observed: inputs.length, expected: inputs.length },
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
