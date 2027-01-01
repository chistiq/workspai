import { NATIVE_COMPACT_INPUT_PROTOCOL } from './compact-native-partition.js';

/** Decision contract (recovery slice):
 * - `sourceInputDigest` (`aggregateInputDigest`): provider input bytes/locators; observation store key half.
 * - `observationStabilityDigest`: extraction-stable material with run clocks stripped from fact `observedAt`; gates observation rewrite only.
 * - `semanticFingerprint` (Node `partitionFingerprintCompactV3` / legacy canonical): partition encode/skip metadata on the wire; must converge with Rust authoritative semantic fingerprint (returned on commit).
 * - Wire payload digest (`residentDigests`): exact upsert body bytes; dedupes identical frames independent of fingerprint map drift.
 */
export type GraphNativeQualificationMode =
  'legacy-only' | 'allow-legacy-fallback' | 'strict-compact';

export interface GraphNativeInputConfiguration {
  /** Resident compose-graph child requested for this build. */
  readonly kernelRequested: boolean;
  /** PM4/WGF1 partition bodies requested when every fact in a partition is compact-supported. */
  readonly compactProtocolRequested: boolean;
  /** Required compact protocol version when `compactProtocolRequested` is true. */
  readonly protocolVersion: string;
  /** When false, a partition that cannot encode compact must fail instead of PM2 canonical facts. */
  readonly legacyFallbackAllowed: boolean;
  readonly qualificationMode: GraphNativeQualificationMode;
}

export const GRAPH_NATIVE_INPUT_LEGACY_PROTOCOL = Object.freeze({
  id: 'workspai.graph.native-partition-legacy',
  version: '0',
});

export const GRAPH_NATIVE_INPUT_DISABLED: GraphNativeInputConfiguration = Object.freeze({
  kernelRequested: false,
  compactProtocolRequested: false,
  protocolVersion: '0',
  legacyFallbackAllowed: true,
  qualificationMode: 'legacy-only',
});

export const GRAPH_NATIVE_INPUT_KERNEL_LEGACY: GraphNativeInputConfiguration = Object.freeze({
  kernelRequested: true,
  compactProtocolRequested: false,
  protocolVersion: '0',
  legacyFallbackAllowed: true,
  qualificationMode: 'allow-legacy-fallback',
});

export const GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT: GraphNativeInputConfiguration =
  Object.freeze({
    kernelRequested: true,
    compactProtocolRequested: true,
    protocolVersion: NATIVE_COMPACT_INPUT_PROTOCOL.version,
    legacyFallbackAllowed: false,
    qualificationMode: 'strict-compact',
  });

export function resolveNativeInputConfiguration(
  configured: GraphNativeInputConfiguration | undefined
): GraphNativeInputConfiguration {
  return configured ?? GRAPH_NATIVE_INPUT_DISABLED;
}

/** Read process env once at an outer CLI/product boundary; never mutates `process.env`. */
export function readNativeInputConfigurationFromEnv(): GraphNativeInputConfiguration {
  const kernelRequested = process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL === '1';
  if (!kernelRequested) {
    return GRAPH_NATIVE_INPUT_DISABLED;
  }
  const compactEnv = process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT;
  const compactProtocolRequested = compactEnv === '1';
  if (compactProtocolRequested) {
    return GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT;
  }
  return GRAPH_NATIVE_INPUT_KERNEL_LEGACY;
}

export function compactProtocolRequested(config: GraphNativeInputConfiguration): boolean {
  return config.kernelRequested && config.compactProtocolRequested;
}

export function nativeInputConfigurationDigest(config: GraphNativeInputConfiguration): string {
  return [
    config.kernelRequested ? '1' : '0',
    config.compactProtocolRequested ? '1' : '0',
    config.protocolVersion,
    config.legacyFallbackAllowed ? '1' : '0',
    config.qualificationMode,
  ].join('\0');
}

/** Pool/session identity: compact vs legacy isolation only (not live kernel env toggles). */
export function nativeSessionIsolationDigest(config: GraphNativeInputConfiguration): string {
  return [
    config.compactProtocolRequested ? '1' : '0',
    config.protocolVersion,
    config.legacyFallbackAllowed ? '1' : '0',
    config.qualificationMode,
  ].join('\0');
}

/** Stable resident session key material when the request did not ask for a kernel child. */
export function residentSessionNativeInputConfiguration(
  configured: GraphNativeInputConfiguration | undefined
): GraphNativeInputConfiguration {
  if (configured?.kernelRequested) {
    return configured;
  }
  if (configured?.compactProtocolRequested) {
    return GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT;
  }
  return GRAPH_NATIVE_INPUT_KERNEL_LEGACY;
}
