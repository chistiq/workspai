export interface ComposeBuildIdentity {
  readonly schema: string;
  readonly rustc: string;
  readonly target: string;
  readonly sourceTreeDigest: string;
  readonly protocol: string | number;
  readonly [key: string]: unknown;
}
export interface NativeBinaryEvidence extends ComposeBuildIdentity {
  readonly sha256: string;
}
export const NATIVE_BINARY_EVIDENCE_SCHEMA: string;
export function installNativeBinary(
  sourcePath: string,
  destinationPath: string,
  sidecarBasename?: string
): string;
export function parseSidecarFile(contents: string): {
  readonly digest: string;
  readonly name: string;
};
export function readSidecarDigest(sidecarPath: string): string;
export function verifySidecarMatchesBinary(binaryPath: string, sidecarPath: string): string;
export function readBuildIdentity(binaryPath: string): string;
export function parseComposeBuildIdentity(line: string): ComposeBuildIdentity;
export function verifyComposeGraphBuildEvidence(
  binaryPath: string,
  repositoryRoot: string,
  options?: Record<string, unknown>
): NativeBinaryEvidence;
export function evidencePathForBinary(binaryPath: string): string;
export function readBinaryEvidence(binaryPath: string): NativeBinaryEvidence;
