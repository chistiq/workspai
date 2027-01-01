import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createNodeGraphFileSource } from '../../src/adapters/node/index.js';
import {
  freezeSessionInventorySnapshot,
  inventoryPolicyBoundFromRequest,
} from '../../src/application/session-inventory-reuse.js';

const temporary: string[] = [];

afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-graph-files-'));
  temporary.push(root);
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'ignored'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"fixture"}\n');
  await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const value = 1;\n');
  await fs.writeFile(path.join(root, 'node_modules', 'ignored', 'index.js'), 'hidden\n');
  return root;
}

describe('Node repository file source', () => {
  it('inventories deterministic content-addressed inputs without excluded trees', async () => {
    const root = await fixture();
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.status).toBe('complete');
    expect(result.omittedFiles).toBe(0);
    expect(result.omittedBytes).toBe(0);
    expect(result.omittedFileAccounting).toBe('unknown-subtrees');
    expect(result.omittedByteAccounting).toBe('unknown-subtrees');
    expect(result.omittedSubtrees).toEqual([
      expect.objectContaining({
        locator: 'node_modules',
        class: 'vendored',
        count: 'not-enumerated',
        bytes: 'not-measured',
        enumeration: 'not-enumerated',
        enumeratedEntryCount: 0,
        evidenceKind: 'universal-dependency-store',
        code: 'graph.repository-vendored-directory',
      }),
    ]);
    expect(result.omittedSubtrees?.[0]?.policyDigest).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(result.inputs.map((input) => input.locator)).toEqual(['package.json', 'src/index.ts']);
    expect(result.inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          locator: 'src/index.ts',
          mediaType: 'text/typescript',
          digest: { algorithm: 'sha256', value: expect.stringMatching(/^[a-f0-9]{64}$/u) },
        }),
      ])
    );
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it('prunes an exact child root before counting files and blocks direct reads of its inputs', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'src', 'api'));
    await fs.writeFile(path.join(root, 'src', 'api', 'main.py'), 'value = 1\n');
    await fs.writeFile(path.join(root, 'src', 'api-old.ts'), 'export const old = true;\n');
    const request = {
      root,
      maxFiles: 3,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const source = createNodeGraphFileSource({ excludedSubtrees: ['src/api'] });
    const result = await source.inventory(request);
    const expected = ['package.json', 'src/api-old.ts', 'src/index.ts'];
    expect(result.inputs.map(({ locator }) => locator)).toEqual(expected);
    expect(result.membershipLocators?.slice().sort()).toEqual(expected);
    expect(result.omittedFiles).toBe(0);
    const full = await createNodeGraphFileSource().inventory({ ...request, maxFiles: 4 });
    const child = full.inputs.find(({ locator }) => locator === 'src/api/main.py')!;
    await expect(source.read(root, child, { maxBytes: 1_000 })).rejects.toThrow(
      'admitted boundary'
    );
  });

  it('emits identical portable locators and digests for the same tree in two checkouts', async () => {
    const left = await fixture();
    const right = await fixture();
    const source = createNodeGraphFileSource();
    const request = {
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const first = await source.inventory({ ...request, root: left });
    const second = await source.inventory({ ...request, root: right });

    expect(left).not.toBe(right);
    expect(
      first.inputs.map((input) => ({
        locator: input.locator,
        digest: input.digest,
        byteLength: input.byteLength,
        mediaType: input.mediaType,
      }))
    ).toEqual(
      second.inputs.map((input) => ({
        locator: input.locator,
        digest: input.digest,
        byteLength: input.byteLength,
        mediaType: input.mediaType,
      }))
    );
    expect(JSON.stringify(first)).not.toContain(left);
    expect(JSON.stringify(second)).not.toContain(right);
  });

  it('reuses inventoried bytes when the live file mutates after hashing', async () => {
    const root = await fixture();
    const source = createNodeGraphFileSource();
    const inventory = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });
    const input = inventory.inputs.find((candidate) => candidate.locator === 'src/index.ts');
    expect(input).toBeDefined();
    if (!input) return;

    await expect(source.read(root, input, { maxBytes: 1_000 })).resolves.toEqual(
      new TextEncoder().encode('export const value = 1;\n')
    );
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const value = 2;\n');
    const cached = await source.read(root, input, { maxBytes: 1_000 });
    expect(cached).toEqual(new TextEncoder().encode('export const value = 1;\n'));
    cached[0] = 9;
    await expect(source.read(root, input, { maxBytes: 1_000 })).resolves.toEqual(
      new TextEncoder().encode('export const value = 1;\n')
    );
    const reinventoried = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });
    const updated = reinventoried.inputs.find((candidate) => candidate.locator === 'src/index.ts');
    expect(updated).toBeDefined();
    if (!updated) return;
    await expect(source.read(root, updated, { maxBytes: 1_000 })).resolves.toEqual(
      new TextEncoder().encode('export const value = 2;\n')
    );
    await expect(
      source.read(root, { ...input, locator: '../outside' }, { maxBytes: 1_000 })
    ).rejects.toThrow('admitted boundary');
  });

  it('returns an honest partial inventory when resource ceilings omit files', async () => {
    const root = await fixture();
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 1,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.status).toBe('partial');
    expect(result.inputs).toHaveLength(1);
    expect(result.omittedFiles).toBe(1);
    expect(result.omittedBytes).toBeGreaterThan(0);
    expect(result.unknownZones).toContainEqual(
      expect.objectContaining({ code: 'graph.repository-budget-truncated' })
    );
  });

  it('reports oversized file content as unknown instead of silently omitting semantics', async () => {
    const root = await fixture();
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 10,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.status).toBe('partial');
    expect(result.unknownZones).toContainEqual(
      expect.objectContaining({ code: 'graph.repository-file-size-truncated' })
    );
  });

  it('omits known sensitive inputs without reading their contents into provider inventory', async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, '.env.production'), 'TOKEN=do-not-ingest\n');
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.status).toBe('complete');
    expect(result.inputs.map((input) => input.locator)).not.toContain('.env.production');
    expect(result.unsupportedZones).toContainEqual(
      expect.objectContaining({ code: 'graph.sensitive-input-omitted' })
    );
    expect(JSON.stringify(result)).not.toContain('do-not-ingest');
  });

  it('reports deep unobserved trees instead of presenting truncated traversal as complete', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'a', 'b'), { recursive: true });
    await fs.writeFile(path.join(root, 'a', 'b', 'hidden.ts'), 'export {};\n');
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 0,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.status).toBe('partial');
    expect(result.inputs.map((input) => input.locator)).not.toContain('a/b/hidden.ts');
    expect(result.unknownZones).toContainEqual(
      expect.objectContaining({ code: 'graph.repository-depth-truncated', scope: 'a' })
    );
    expect(result.omittedSubtrees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          locator: 'a',
          class: 'resource-bounded',
          count: 'not-enumerated',
          bytes: 'not-measured',
          evidenceKind: 'resource-budget',
          enumeration: 'not-enumerated',
          enumeratedEntryCount: 0,
        }),
      ])
    );
  });

  it('bounds oversized directory listings before they can amplify inventory memory', async () => {
    const root = await fixture();
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 1,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.status).toBe('partial');
    expect(result.unknownZones).toContainEqual(
      expect.objectContaining({ code: 'graph.repository-directory-truncated' })
    );
    expect(result.omittedSubtrees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          enumeration: 'partially-enumerated',
          class: 'resource-bounded',
          evidenceKind: 'resource-budget',
          code: 'graph.repository-directory-truncated',
        }),
      ])
    );
  });

  it('admits only repository-local Git HEAD metadata and excludes other Git state', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, '.git'), { recursive: true });
    await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fs.writeFile(
      path.join(root, '.git', 'config'),
      '[remote "origin"]\nurl = https://secret@example.invalid/private.git\n'
    );
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['.git', 'node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.inputs.map((candidate) => candidate.locator)).toContain('.git/HEAD');
    expect(result.inputs.map((candidate) => candidate.locator)).not.toContain('.git/config');
    expect(JSON.stringify(result)).not.toContain('secret@example.invalid');
    const head = result.inputs.find((candidate) => candidate.locator === '.git/HEAD');
    expect(head).toBeDefined();
    if (!head) return;
    await expect(source.read(root, head, { maxBytes: 4_096 })).resolves.toEqual(
      new TextEncoder().encode('ref: refs/heads/main\n')
    );
  });

  it('does not follow or expose Git worktree indirection outside the repository', async () => {
    const root = await fixture();
    const externalGitDirectory = path.join(root, '..', 'private-worktree-metadata');
    await fs.writeFile(path.join(root, '.git'), `gitdir: ${externalGitDirectory}\n`);
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['.git', 'node_modules'],
      sensitiveFiles: 'omit-known',
    });

    expect(result.status).toBe('complete');
    expect(result.inputs.map((candidate) => candidate.locator)).not.toContain('.git');
    expect(result.unsupportedZones).toContainEqual(
      expect.objectContaining({ code: 'graph.git-indirection-unsupported' })
    );
    expect(JSON.stringify(result)).not.toContain(externalGitDirectory);
  });

  it('content-hashes only the requested locators during skip-reread inventory', async () => {
    const root = await fixture();
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
      onlyLocators: ['src/index.ts'],
    });

    expect(result.inputs.map((input) => input.locator)).toEqual(['src/index.ts']);
    expect(result.membershipLocators).toEqual(
      expect.arrayContaining(['package.json', 'src/index.ts'])
    );
    const skipped = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
      onlyLocators: [],
    });
    expect(skipped.inputs).toEqual([]);
    expect(skipped.membershipLocators).toEqual(
      expect.arrayContaining(['package.json', 'src/index.ts'])
    );
    const known = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
      onlyLocators: [],
      knownLocators: ['src/index.ts'],
    });
    expect(known.membershipLocators).toEqual(
      expect.arrayContaining(['package.json', 'src/index.ts'])
    );
    expect(known.inputs.map((input) => input.locator)).toContain('package.json');
    expect(known.inputs.map((input) => input.locator)).not.toContain('src/index.ts');
  });

  it('emits NFC locators for NFD filenames and still reads the admitted bytes', async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, 'src', 'Cafe\u0301.ts'), 'export const cafe = 1;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const bounds = {
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const result = await source.inventory({ ...bounds, root });
    const cafe = result.inputs.find((input) => input.locator.endsWith('Caf\u00e9.ts'));
    expect(cafe?.locator).toBe('src/Caf\u00e9.ts');
    expect(result.inputs.some((input) => input.locator.includes('\u0301'))).toBe(false);
    if (!cafe) throw new Error('NFC cafe locator was not inventoried.');
    const bytes = await source.read(root, cafe, { maxBytes: 1_000 });
    expect(new TextDecoder().decode(bytes)).toBe('export const cafe = 1;\n');
  });

  it('omits NFC-equivalent filenames that collide in one directory', async () => {
    const root = await fixture();
    const src = path.join(root, 'src');
    await fs.writeFile(path.join(src, 'Caf\u00e9.ts'), 'nfc\n', 'utf8');
    await fs.writeFile(path.join(src, 'Cafe\u0301.ts'), 'nfd\n', 'utf8');
    const names = await fs.readdir(src);
    const cafeNames = names.filter((name) => name.normalize('NFC') === 'Caf\u00e9.ts');
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });
    if (new Set(cafeNames).size < 2) {
      expect(cafeNames.map((name) => name.normalize('NFC'))).toEqual(['Caf\u00e9.ts']);
      return;
    }
    expect(result.unknownZones).toContainEqual(
      expect.objectContaining({ code: 'graph.unicode-locator-collision' })
    );
    expect(result.status).toBe('partial');
    expect(result.inputs.some((input) => input.locator.endsWith('Caf\u00e9.ts'))).toBe(false);
  });

  it('keeps symlink and vendored policy omissions bounded-complete instead of truncated', async () => {
    const root = await fixture();
    await fs.symlink(path.join(root, 'src', 'index.ts'), path.join(root, 'src', 'alias.ts'));
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });
    expect(result.status).toBe('complete');
    expect(result.unsupportedZones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'graph.repository-symlink-unsupported' }),
        expect.objectContaining({ code: 'graph.repository-vendored-directory' }),
      ])
    );
    expect(result.unknownZones).toEqual([]);
    expect(result.inputs.map((input) => input.locator)).not.toContain('src/alias.ts');
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it('inventories a symbolic-link directory root by resolving to the real tree', async () => {
    const root = await fixture();
    const linked = path.join(path.dirname(root), `${path.basename(root)}-link`);
    temporary.push(linked);
    await fs.symlink(root, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const source = createNodeGraphFileSource();
    const result = await source.inventory({
      root: linked,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known',
    });
    expect(result.status).toBe('complete');
    expect(result.inputs.map((input) => input.locator)).toEqual(['package.json', 'src/index.ts']);
  });

  it('enumerates membership without hashing known locators', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-graph-membership-'));
    temporary.push(root);
    const known: string[] = [];
    for (let directory = 0; directory < 8; directory += 1) {
      const folder = path.join(root, `d${String(directory)}`);
      await fs.mkdir(folder);
      for (let file = 0; file < 40; file += 1) {
        const locator = `d${String(directory)}/f${String(file)}.txt`;
        await fs.writeFile(path.join(root, locator), 'x\n');
        known.push(locator);
      }
    }
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 1_000,
      maxTotalBytes: 1_000_000,
      maxFileBytes: 1_000,
      maxDepth: 8,
      maxDirectoryEntries: 200,
      excludedDirectories: [] as string[],
      sensitiveFiles: 'omit-known' as const,
    };
    const hashed = await source.inventory(request);
    const membership = await source.inventory({
      ...request,
      onlyLocators: [],
      knownLocators: known,
    });
    expect(hashed.hashedFiles).toBe(320);
    expect(hashed.enumeratedFiles).toBe(320);
    expect(membership.hashedFiles).toBe(0);
    expect(membership.enumeratedFiles).toBe(320);
    expect(membership.membershipLocators).toEqual(
      [...known].sort((left, right) => left.localeCompare(right))
    );
    expect(membership.inventoryMs).toBeGreaterThanOrEqual(0);
    expect(hashed.inventoryMs).toBeGreaterThanOrEqual(0);
  });

  it('reuses a session inventory snapshot after membership probe', async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    expect(full.locatorFingerprints?.['src/index.ts']).toBeDefined();
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    expect(snapshot).toBeDefined();
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(
      reused.diagnostics.some((entry) => entry.code === 'GRAPH_SESSION_INVENTORY_REUSED')
    ).toBe(true);
    expect(reused.inputs.map((input) => input.locator)).toEqual(
      full.inputs.map((input) => input.locator)
    );
    expect(reused.hashedFiles).toBe(0);
    expect(reused.status).toBe('complete');
  });

  it('rejects equal-size content mutation with restored mtime', async () => {
    const root = await fixture();
    const target = path.join(root, 'src', 'index.ts');
    await fs.writeFile(target, 'export const aa = 1;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    const before = full.inputs.find((input) => input.locator === 'src/index.ts');
    expect(before).toBeDefined();
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    const priorStat = await fs.stat(target);
    await fs.writeFile(target, 'export const bb = 1;\n', 'utf8');
    await fs.utimes(target, priorStat.atime, priorStat.mtime);
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    const after = reused.inputs.find((input) => input.locator === 'src/index.ts');
    expect(after?.digest.value).toBeDefined();
    expect(after?.digest.value).not.toBe(before!.digest.value);
    expect((reused.hashedFiles ?? 0) > 0).toBe(true);
  });

  it('does not reuse inventory across different repository roots', async () => {
    const rootA = await fixture();
    const rootB = await fixture();
    await fs.writeFile(path.join(rootA, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
    await fs.writeFile(path.join(rootB, 'src', 'index.ts'), 'export const b = 1;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const bounds = {
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const fullA = await source.inventory({ root: rootA, ...bounds });
    const snapshot = freezeSessionInventorySnapshot(fullA, {
      repositoryIdentity: await fs.realpath(rootA),
      policy: inventoryPolicyBoundFromRequest(bounds),
    });
    const reusedB = await source.inventory({
      root: rootB,
      ...bounds,
      sessionInventoryReuse: snapshot!,
    });
    expect(
      reusedB.diagnostics.some((entry) => entry.code === 'GRAPH_SESSION_INVENTORY_REUSED')
    ).toBe(false);
    const digestA = fullA.inputs.find((input) => input.locator === 'src/index.ts')?.digest.value;
    const digestB = reusedB.inputs.find((input) => input.locator === 'src/index.ts')?.digest.value;
    expect(digestA).toBeDefined();
    expect(digestB).toBeDefined();
    expect(digestB).not.toBe(digestA);
  });

  it('rejects reuse when inventory budgets shrink', async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const value = 12345;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const wide = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(wide);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(wide),
    });
    const narrow = { ...wide, maxFileBytes: 5, maxTotalBytes: 5, maxFiles: 0 };
    const reused = await source.inventory({
      ...narrow,
      sessionInventoryReuse: snapshot!,
    });
    expect(
      reused.diagnostics.some((entry) => entry.code === 'GRAPH_SESSION_INVENTORY_REUSED')
    ).toBe(false);
    expect(reused.status).toBe('partial');
    expect(reused.inputs.some((input) => input.locator === 'src/index.ts')).toBe(false);
  });

  it('drops oversize files from reused inventory instead of keeping stale digests', async () => {
    const root = await fixture();
    const target = path.join(root, 'src', 'index.ts');
    await fs.writeFile(target, 'x'.repeat(20), 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    expect(full.inputs.some((input) => input.locator === 'src/index.ts')).toBe(true);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    await fs.writeFile(target, 'y'.repeat(2000), 'utf8');
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(reused.inputs.some((input) => input.locator === 'src/index.ts')).toBe(false);
    expect(reused.status).toBe('partial');
  });

  it('preserves reread size-limit omission evidence on stale membership-unchanged reuse', async () => {
    const root = await fixture();
    const target = path.join(root, 'src', 'index.ts');
    await fs.writeFile(target, 'x'.repeat(20), 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    expect(full.inputs.some((input) => input.locator === 'src/index.ts')).toBe(true);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    await fs.writeFile(target, 'y'.repeat(2000), 'utf8');
    const fresh = await source.inventory(request);
    expect(fresh.status).toBe('partial');
    expect(fresh.inputs.some((input) => input.locator === 'src/index.ts')).toBe(false);
    expect(fresh.omittedFiles).toBe(1);
    expect(
      fresh.unknownZones.some((zone) => zone.code === 'graph.repository-file-size-truncated')
    ).toBe(true);
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(reused.status).toBe('partial');
    expect(reused.inputs.some((input) => input.locator === 'src/index.ts')).toBe(false);
    expect(reused.omittedFiles).toBe(fresh.omittedFiles);
    expect(
      reused.unknownZones.some((zone) => zone.code === 'graph.repository-file-size-truncated')
    ).toBe(true);
    expect(reused.diagnostics.some((entry) => entry.code === 'GRAPH_FILE_SIZE_LIMIT_OMITTED')).toBe(
      true
    );
  });

  it('does not double-count sensitive omission when a regular file is also edited', async () => {
    const root = await fixture();
    const target = path.join(root, 'src', 'index.ts');
    await fs.writeFile(target, 'export const aa = 1;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
    const prior = await fs.stat(target);
    await fs.writeFile(target, 'export const bb = 1;\n', 'utf8');
    await fs.utimes(target, prior.atime, prior.mtime);
    const fresh = await source.inventory(request);
    expect(fresh.omittedFiles).toBe(1);
    expect(
      fresh.unsupportedZones.some((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toBe(true);
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(reused.omittedFiles).toBe(fresh.omittedFiles);
    expect(reused.omittedBytes).toBe(fresh.omittedBytes);
    expect(
      reused.unsupportedZones.filter((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toHaveLength(1);
    expect(
      fresh.unsupportedZones.filter((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toHaveLength(1);
    expect(reused.inputs.find((input) => input.locator === 'src/index.ts')?.digest.value).toBe(
      fresh.inputs.find((input) => input.locator === 'src/index.ts')?.digest.value
    );
  });

  it('does not double-count combined surface and oversized reread omissions', async () => {
    const root = await fixture();
    const target = path.join(root, 'src', 'index.ts');
    await fs.writeFile(target, 'x'.repeat(20), 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
    await fs.symlink(path.join(root, 'src', 'index.ts'), path.join(root, 'shortcut.ts'));
    await fs.writeFile(target, 'y'.repeat(2000), 'utf8');
    const fresh = await source.inventory(request);
    expect(fresh.omittedFiles).toBe(3);
    expect(fresh.inputs.some((input) => input.locator === 'src/index.ts')).toBe(false);
    expect(
      fresh.unsupportedZones.some((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toBe(true);
    expect(
      fresh.unsupportedZones.some((zone) => zone.code === 'graph.repository-symlink-unsupported')
    ).toBe(true);
    expect(
      fresh.unknownZones.some((zone) => zone.code === 'graph.repository-file-size-truncated')
    ).toBe(true);
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(reused.omittedFiles).toBe(3);
    expect(reused.omittedFiles).toBe(fresh.omittedFiles);
    expect(reused.omittedBytes).toBe(fresh.omittedBytes);
    expect(reused.inputs.some((input) => input.locator === 'src/index.ts')).toBe(false);
    expect(
      reused.unsupportedZones.filter((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toHaveLength(1);
    expect(
      reused.unsupportedZones.filter((zone) => zone.code === 'graph.repository-symlink-unsupported')
    ).toHaveLength(1);
    expect(
      reused.unknownZones.filter((zone) => zone.code === 'graph.repository-file-size-truncated')
    ).toHaveLength(1);
  });

  it('preserves newly observed symlink omission on membership-unchanged reuse', async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    expect(full.omittedFiles).toBe(0);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    await fs.symlink(path.join(root, 'src', 'index.ts'), path.join(root, 'shortcut.ts'));
    const fresh = await source.inventory(request);
    expect(fresh.omittedFiles).toBe(1);
    expect(
      fresh.unsupportedZones.some((zone) => zone.code === 'graph.repository-symlink-unsupported')
    ).toBe(true);
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(
      reused.diagnostics.some((entry) => entry.code === 'GRAPH_SESSION_INVENTORY_REUSED')
    ).toBe(true);
    expect(reused.omittedFiles).toBe(fresh.omittedFiles);
    expect(
      reused.unsupportedZones.some((zone) => zone.code === 'graph.repository-symlink-unsupported')
    ).toBe(true);
    expect(reused.inputs.map((input) => input.locator)).toEqual(
      full.inputs.map((input) => input.locator)
    );
  });

  it('preserves newly observed sensitive-file omission on membership-unchanged reuse', async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
    const fresh = await source.inventory(request);
    expect(fresh.omittedFiles).toBe(1);
    expect(
      fresh.unsupportedZones.some((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toBe(true);
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(reused.omittedFiles).toBe(1);
    expect(
      reused.unsupportedZones.some((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toBe(true);
  });

  it('drops removed omitted-surface evidence on membership-unchanged reuse', async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    await fs.symlink(path.join(root, 'src', 'index.ts'), path.join(root, 'shortcut.ts'));
    await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
    const source = createNodeGraphFileSource();
    const request = {
      root,
      maxFiles: 10,
      maxTotalBytes: 10_000,
      maxFileBytes: 1_000,
      maxDepth: 10,
      maxDirectoryEntries: 100,
      excludedDirectories: ['node_modules'],
      sensitiveFiles: 'omit-known' as const,
    };
    const full = await source.inventory(request);
    expect(full.omittedFiles).toBe(2);
    const snapshot = freezeSessionInventorySnapshot(full, {
      repositoryIdentity: await fs.realpath(root),
      policy: inventoryPolicyBoundFromRequest(request),
    });
    await fs.rm(path.join(root, 'shortcut.ts'));
    await fs.rm(path.join(root, '.env'));
    const fresh = await source.inventory(request);
    expect(fresh.omittedFiles).toBe(0);
    expect(
      fresh.unsupportedZones.some((zone) => zone.code === 'graph.repository-symlink-unsupported')
    ).toBe(false);
    expect(
      fresh.unsupportedZones.some((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toBe(false);
    const reused = await source.inventory({
      ...request,
      sessionInventoryReuse: snapshot!,
    });
    expect(reused.omittedFiles).toBe(0);
    expect(
      reused.unsupportedZones.some((zone) => zone.code === 'graph.repository-symlink-unsupported')
    ).toBe(false);
    expect(
      reused.unsupportedZones.some((zone) => zone.code === 'graph.sensitive-input-omitted')
    ).toBe(false);
    expect(
      reused.diagnostics.some((entry) => entry.code === 'GRAPH_SESSION_INVENTORY_REUSED')
    ).toBe(true);
  });
});
