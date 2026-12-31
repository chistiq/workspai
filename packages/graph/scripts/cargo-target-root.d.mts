export function resolveRepositoryPath(repositoryRoot: string, raw: string): string;
export function resolveCargoTargetDirectory(
  repositoryRoot: string,
  options?: { env?: NodeJS.ProcessEnv; useMetadata?: boolean }
): string;
export function packagingCargoTargetRoot(repositoryRoot: string): string;
export function hostBinaryBasename(binName: string, platform?: string): string;
export function releaseBinaryPath(targetRoot: string, binName: string): string;
export function packagedComposeGraphBasename(platform?: string, arch?: string): string | undefined;
export function packagedComposeGraphPath(
  packageRoot: string,
  platform?: string,
  arch?: string
): string | undefined;
