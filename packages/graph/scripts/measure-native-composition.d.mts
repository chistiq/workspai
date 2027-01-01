import type { ComposeBuildIdentity, NativeBinaryEvidence } from './native-binary-artifact.mjs';

export interface VerifiedMeasurementBinary {
  readonly binaryPath: string;
  readonly evidence: NativeBinaryEvidence;
  readonly buildIdentity: ComposeBuildIdentity;
}
export function verifyPackagedComposeGraphForMeasurement(
  packageRoot?: string,
  repositoryRoot?: string
): VerifiedMeasurementBinary;
export function measurementIdentity(referenceRoot?: string): {
  readonly binaryDigest: string;
  readonly buildIdentity: ComposeBuildIdentity;
  readonly packagedBinaryEvidence?: NativeBinaryEvidence;
  readonly [key: string]: unknown;
};
