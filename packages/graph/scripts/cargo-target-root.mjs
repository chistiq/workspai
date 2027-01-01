import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * Resolve a path from env relative to the repository root, not `process.cwd()`.
 */
export function resolveRepositoryPath(repositoryRoot, raw) {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(repositoryRoot, trimmed);
}

/**
 * Resolve the Cargo target directory for the workspace.
 *
 * Precedence: `WORKSPAI_GRAPH_CARGO_TARGET`, then `CARGO_TARGET_DIR`, then
 * `cargo metadata`, then `<repositoryRoot>/target`.
 */
export function resolveCargoTargetDirectory(repositoryRoot, options = {}) {
  const env = options.env ?? process.env;
  const override = resolveRepositoryPath(repositoryRoot, env.WORKSPAI_GRAPH_CARGO_TARGET);
  if (override) return override;
  const cargoDir = resolveRepositoryPath(repositoryRoot, env.CARGO_TARGET_DIR);
  if (cargoDir) return cargoDir;
  if (options.useMetadata !== false) {
    const metadata = spawnSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env,
    });
    if (metadata.status === 0 && metadata.stdout) {
      const parsed = JSON.parse(metadata.stdout);
      if (typeof parsed.target_directory === 'string' && parsed.target_directory.length > 0) {
        return path.resolve(parsed.target_directory);
      }
    }
  }
  return path.join(repositoryRoot, 'target');
}

/** Default controlled target for packaging (repo `target/` unless overridden). */
export function packagingCargoTargetRoot(repositoryRoot) {
  const override = resolveRepositoryPath(repositoryRoot, process.env.WORKSPAI_GRAPH_CARGO_TARGET);
  if (override) return override;
  return path.join(repositoryRoot, 'target');
}

export function hostBinaryBasename(binName, platform = process.platform) {
  return platform === 'win32' ? binName + '.exe' : binName;
}

/** Host release binary path for one crate bin target. */
export function releaseBinaryPath(targetRoot, binName) {
  return path.join(targetRoot, 'release', hostBinaryBasename(binName));
}

/** Basename of the packaged compose-graph binary for this host. */
export function packagedComposeGraphBasename(platform = process.platform, arch = process.arch) {
  const archName = arch === 'x64' || arch === 'arm64' ? arch : undefined;
  if (!archName) return undefined;
  if (platform === 'linux') return `graph-compose-graph-linux-${archName}`;
  if (platform === 'darwin') return `graph-compose-graph-darwin-${archName}`;
  if (platform === 'win32') return `graph-compose-graph-win32-${archName}.exe`;
  return undefined;
}

export function packagedComposeGraphPath(
  packageRoot,
  platform = process.platform,
  arch = process.arch
) {
  const basename = packagedComposeGraphBasename(platform, arch);
  if (!basename) return undefined;
  return path.join(packageRoot, 'dist', 'native', basename);
}
