import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildWorkspaceKnowledgeGraph as compatibilityBuild } from '../workspace-knowledge-graph.js';
import { resolveWorkspaceKnowledgeGraphForConsumer as packageBuild } from '../graph-package-consumer-adapter.js';

const sourceRoot = fileURLToPath(new URL('..', import.meta.url));

describe('production graph authority', () => {
  it('keeps the old public entrypoint on the independent producer', () => {
    expect(compatibilityBuild).toBe(packageBuild);
  });

  it('routes all product graph builds through the control-plane adapter', async () => {
    const violations: string[] = [];
    async function visit(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name === '__tests__') continue;
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) await visit(filename);
        else if (filename.endsWith('.ts')) {
          const relative = path.relative(sourceRoot, filename);
          if (
            relative === 'graph-package-primary.ts' ||
            relative === 'graph-package-consumer-adapter.ts'
          )
            continue;
          const source = await readFile(filename, 'utf8');
          if (
            source.includes("from './graph-package-primary.js'") ||
            source.includes("from '../graph-package-primary.js'") ||
            source.includes("import('./graph-package-primary.js')") ||
            source.includes("import('../graph-package-primary.js')")
          ) {
            violations.push(relative);
          }
        }
      }
    }
    await visit(sourceRoot);
    expect(violations).toEqual([]);
  });

  it('keeps compatibility graph queries behind one replaceable query boundary', async () => {
    const violations: string[] = [];
    async function visit(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name === '__tests__') continue;
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) await visit(filename);
        else if (filename.endsWith('.ts')) {
          const relative = path.relative(sourceRoot, filename);
          if (
            relative === 'workspace-knowledge-graph-query.ts' ||
            relative === 'graph-package-query-adapter.ts'
          )
            continue;
          const source = await readFile(filename, 'utf8');
          if (source.includes('workspace-knowledge-graph-query.js')) violations.push(relative);
        }
      }
    }
    await visit(sourceRoot);
    expect(violations).toEqual([]);
  });

  it('keeps the frozen composer out of product imports', async () => {
    const violations: string[] = [];
    async function visit(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name === '__tests__') continue;
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) await visit(filename);
        else if (filename.endsWith('.ts')) {
          const relative = path.relative(sourceRoot, filename);
          // This explicitly invoked development comparator is not a bundle entry.
          if (relative === 'graph-real-workspace-shadow.ts') continue;
          if ((await readFile(filename, 'utf8')).includes('workspace-knowledge-graph-oracle'))
            violations.push(relative);
        }
      }
    }
    await visit(sourceRoot);
    expect(violations).toEqual([]);
    const facade = await readFile(path.join(sourceRoot, 'workspace-knowledge-graph.ts'), 'utf8');
    expect(facade).not.toContain('class KnowledgeGraphState');
    expect(facade).not.toContain('async function buildWorkspaceKnowledgeGraph(');
  });
});
