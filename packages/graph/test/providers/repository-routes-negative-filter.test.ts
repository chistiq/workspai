import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  mayContainLiteralRouteShape,
  observeLiteralRoutesForOracle,
} from '../support/repository-routes-oracle.js';

const OPENBOT = process.env.WORKSPAI_GRAPH_OPENBOT_ROOT ?? '/tmp/workspai-openbot-clean-ba3ab6e4';
const EXTS = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.ts',
  '.tsx',
  '.py',
  '.go',
  '.java',
  '.cs',
  '.ex',
  '.exs',
  '.kt',
  '.kts',
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === 'dist' || name === 'build') continue;
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(path, out);
    else {
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
      if (EXTS.has(ext)) out.push(path);
    }
  }
  return out;
}

function extension(locator: string): string {
  const basename = locator.slice(locator.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  return dot <= 0 ? '' : basename.slice(dot).toLowerCase();
}

describe('repository-routes negative filter soundness', () => {
  it.skipIf(!existsSync(OPENBOT))(
    'never skips a file the oracle would observe as non-empty',
    () => {
      const root = OPENBOT;
      const files = walk(root);
      expect(files.length).toBeGreaterThan(100);
      let skipped = 0;
      let scanned = 0;
      for (const file of files) {
        const source = readFileSync(file, 'utf8');
        // Product observes the syntax view; for soundness vs full oracle we must
        // still ensure filter false ⇒ oracle empty on the same string the filter sees.
        // syntaxView is internal; prove on raw source first, then on a space-neutral
        // check: if filter says no on raw source, oracle on raw must be empty.
        const ext = extension(file);
        const maybe = mayContainLiteralRouteShape(source, ext);
        if (!maybe) {
          skipped += 1;
          const oracle = observeLiteralRoutesForOracle(source, ext);
          expect(
            oracle.routes.length +
              oracle.provenDynamic +
              oracle.unprovenRouteShaped +
              oracle.extraCandidates,
            file
          ).toBe(0);
        } else {
          scanned += 1;
        }
      }
      expect(skipped).toBeGreaterThan(0);
      expect(scanned).toBeGreaterThan(0);
    }
  );
});

it.each([
  ['.go', 'package main\nimport "net/http"\nfunc main(){ http.\n HandleFunc("/health", handler) }'],
  ['.ts', "client.\n get('/health', handler);"],
])('does not drop multiline selector routes or unknown evidence (%s)', (ext, source) => {
  const observation = observeLiteralRoutesForOracle(source, ext);
  expect(observation.routes.length + observation.unprovenRouteShaped).toBeGreaterThan(0);
  expect(mayContainLiteralRouteShape(source, ext)).toBe(true);
});
