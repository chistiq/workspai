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

export const GIT_HEAD_PROVIDER_ID = 'workspai.graph.provider.git-head';
const GIT_HEAD_LOCATOR = '.git/HEAD';

export function createGitHeadProvider(
  options: HostIdentityNativeOptions = {}
): GraphProviderRuntime {
  const loadNative = hostIdentityNativeLoader(options);
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: GIT_HEAD_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'Git HEAD identity',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['repository', 'branch', 'revision'],
      relationKinds: ['contains'],
      relationSemantics: ['structural'] as const,
      factFamilies: ['git.head'],
      allowedClaims: ['observed'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 5_000, maxFacts: 1, maxInputBytes: 4_096 },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['git-head'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => ({
      contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      status: request.availableInputs.includes(GIT_HEAD_LOCATOR) ? 'applicable' : 'not-applicable',
      matchedInputs: request.availableInputs.includes(GIT_HEAD_LOCATOR) ? ['git-head'] : [],
      missingPermissions: [],
      diagnostics: [],
    }),
    collect: async (request) => {
      const input = request.inputs.find((candidate) => candidate.locator === GIT_HEAD_LOCATOR);
      if (!input) throw new Error('Admitted Git HEAD input is unavailable.');
      const bytes = await request.readInput(input, { maxBytes: 4_096, signal: request.signal });
      const native = await loadNative();
      if (!native?.sourcePipelineCommand) throw new Error('git-head-native-unavailable');
      const compact = projectHostIdentityNative(native, 0, bytes, input, request.scope, manifest);
      const observed = compact?.factCount ?? 0;
      const facts =
        compact && !request.consumeObservedEdgeNativeCompact
          ? materializeNativeCompactFacts(native, compact, input.locator, request.observedAt)
          : [];
      if (compact && request.consumeObservedEdgeNativeCompact)
        noteNativeSourceEdges('projected', manifest.id, compact.factCount);
      const unknown = observed
        ? []
        : [
            {
              code: 'graph.git-head-format-unsupported',
              scope: 'repository',
              reason:
                'Git HEAD is neither an admitted local branch reference nor a detached revision.',
            },
          ];
      return {
        contract: GRAPH_FACT_BATCH_CONTRACT,
        provider: { id: manifest.id, version: manifest.version },
        batchId: encodeFactBatchIdentity(manifest.id, `digest:${input.digest.value}`),
        scope: request.scope,
        inputs: [{ locator: input.locator, digest: input.digest }],
        facts,
        ...(compact && request.consumeObservedEdgeNativeCompact
          ? { nativeCompactBatch: compact }
          : {}),
        diagnostics: [],
        coverage: [{ dimension: 'git-head', observed, expected: 1 }],
        unknownZones: unknown,
        unsupportedZones: [],
        redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
        status: observed === 1 ? 'complete' : 'partial',
        processing: [
          {
            input: { locator: input.locator, digest: input.digest },
            provider: { id: manifest.id, version: manifest.version },
            stage: { id: 'git-head-identity', version: manifest.version },
            outcome: observed === 1 ? 'processed' : 'unsupported',
            ...(observed === 1 ? { outputDigest: input.digest } : {}),
            diagnostics: [],
          },
        ],
      } satisfies GraphFactBatch;
    },
  };
}
