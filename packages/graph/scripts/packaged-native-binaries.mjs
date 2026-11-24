import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { packagedComposeGraphBasename } from './cargo-target-root.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function readPackagedComposeGraphDigest(
  root = packageRoot,
  platform = process.platform,
  arch = process.arch
) {
  const packagedName = packagedComposeGraphBasename(platform, arch);
  if (!packagedName) return '';
  const packagedPath = path.join(root, 'dist', 'native', packagedName);
  if (!existsSync(packagedPath)) return '';
  return sha256File(packagedPath);
}
