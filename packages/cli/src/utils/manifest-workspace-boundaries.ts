import fs from 'node:fs';
import path from 'node:path';

export type WorkspaceBoundary = {
  root: string;
  patterns: string[];
  exclusions: string[];
};

export function workspacePatternsFromPackageJson(manifest: string): string[] {
  try {
    const payload = JSON.parse(fs.readFileSync(manifest, 'utf8')) as {
      workspaces?: unknown;
    };
    if (Array.isArray(payload.workspaces)) {
      return payload.workspaces.filter((value): value is string => typeof value === 'string');
    }
    if (
      payload.workspaces &&
      typeof payload.workspaces === 'object' &&
      !Array.isArray(payload.workspaces)
    ) {
      const packages = (payload.workspaces as { packages?: unknown }).packages;
      return Array.isArray(packages)
        ? packages.filter((value): value is string => typeof value === 'string')
        : [];
    }
  } catch {
    // A malformed package manifest cannot safely claim workspace ownership.
  }
  return [];
}

function workspacePatternsFromPnpm(manifest: string): string[] {
  if (!fs.existsSync(manifest)) return [];
  try {
    const contents = fs.readFileSync(manifest, 'utf8');
    const inline = contents.match(/^packages\s*:\s*\[([^\]]*)\]/m)?.[1];
    if (inline !== undefined) {
      return [...inline.matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1] ?? '');
    }
    const packagesBlock = contents.match(/^packages\s*:\s*\n((?:^[ \t]+-.*\n?)*)/m)?.[1] ?? '';
    return [...packagesBlock.matchAll(/^[ \t]+-[ \t]+["']?([^"'#\n]+?)["']?[ \t]*$/gm)].map(
      (entry) => (entry[1] ?? '').trim()
    );
  } catch {
    return [];
  }
}

function globPatternMatches(value: string, pattern: string): boolean {
  const normalized = pattern.replace(/^\.\//, '').replace(/\/$/, '');
  let expression = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index] ?? '';
    if (character === '*' && normalized[index + 1] === '*') {
      expression += '.*';
      index += 1;
    } else if (character === '*') {
      expression += '[^/]*';
    } else if (character === '?') {
      expression += '[^/]';
    } else {
      expression += character.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`${expression}$`).test(value);
}

export function boundaryOwnsDirectory(boundary: WorkspaceBoundary, directory: string): boolean {
  const local = path.relative(boundary.root, directory);
  if (!local || local === '..' || local.startsWith(`..${path.sep}`) || path.isAbsolute(local)) {
    return false;
  }
  const relative = local.split(path.sep).join('/');
  const included = boundary.patterns.some(
    (pattern) => !pattern.startsWith('!') && globPatternMatches(relative, pattern)
  );
  if (!included) return false;
  return !boundary.exclusions.some((pattern) => globPatternMatches(relative, pattern));
}

export function nodeWorkspaceBoundaries(manifests: string[]): WorkspaceBoundary[] {
  return manifests
    .filter((manifest) => path.basename(manifest) === 'package.json')
    .map((manifest) => {
      const root = path.dirname(manifest);
      const declaredPatterns = [
        ...workspacePatternsFromPackageJson(manifest),
        ...workspacePatternsFromPnpm(path.join(root, 'pnpm-workspace.yaml')),
      ];
      return {
        root,
        patterns: declaredPatterns.filter((pattern) => !pattern.startsWith('!')),
        exclusions: declaredPatterns
          .filter((pattern) => pattern.startsWith('!'))
          .map((pattern) => pattern.slice(1)),
      };
    })
    .filter((boundary) => boundary.patterns.length > 0);
}

export function findNodeWorkspaceOwner(
  boundaries: WorkspaceBoundary[],
  directory: string
): WorkspaceBoundary | undefined {
  return boundaries
    .filter((boundary) => boundaryOwnsDirectory(boundary, directory))
    .sort((left, right) => right.root.length - left.root.length)[0];
}
