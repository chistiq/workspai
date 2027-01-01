import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import fsExtra from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  registerProjectInWorkspace,
  registerProjectInWorkspaceStrict,
  registerWorkspace,
  registerWorkspaceStrict,
  syncWorkspaceProjects,
} from '../workspace';
import {
  getLegacyWorkspaceRegistryDirectory,
  getWorkspaceRegistryDirectory,
} from '../utils/platform-capabilities.js';
import { normalizeRegistryPath } from '../utils/registry-path.js';

const createdPaths: string[] = [];
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalAppData = process.env.APPDATA;

async function makeTempDir(prefix: string): Promise<string> {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  createdPaths.push(dirPath);
  return dirPath;
}

async function isolatedRegistry() {
  const home = await makeTempDir('workspai-registry-lock-');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (process.platform === 'win32') process.env.APPDATA = home;
  const directory = getWorkspaceRegistryDirectory();
  return {
    home,
    lock: path.join(directory, 'workspaces.json.lock'),
    registry: path.join(directory, 'workspaces.json'),
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = originalAppData;

  while (createdPaths.length > 0) {
    const target = createdPaths.pop();
    if (target) {
      await fsExtra.rm(target, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  }
});

describe('workspace registry', () => {
  it('registers and syncs a cloned workspace that has no machine-local registry entry', async () => {
    const homePath = await makeTempDir('rapidkit-registry-cloned-home-');
    const workspacePath = await makeTempDir('rapidkit-registry-cloned-workspace-');
    const projectPath = path.join(workspacePath, 'api');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    await fsExtra.ensureDir(path.join(projectPath, '.workspai'));
    await fsExtra.writeJson(path.join(projectPath, '.workspai', 'project.json'), {
      schemaVersion: 'workspai-project-v1',
      name: 'api',
    });

    const result = await syncWorkspaceProjects(workspacePath, true);

    expect(result).toMatchObject({
      workspacePath: normalizeRegistryPath(workspacePath),
      workspaceFound: true,
      added: [normalizeRegistryPath(projectPath)],
    });
    const canonical = await fsExtra.readJson(
      path.join(getWorkspaceRegistryDirectory(), 'workspaces.json')
    );
    const legacy = await fsExtra.readJson(
      path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json')
    );
    expect(canonical).toEqual(legacy);
    expect(canonical.workspaces).toEqual([
      expect.objectContaining({
        name: path.basename(workspacePath),
        path: normalizeRegistryPath(workspacePath),
        projects: [
          {
            name: 'api',
            path: normalizeRegistryPath(projectPath),
          },
        ],
      }),
    ]);
  });

  it('reconciles archived workspace projects out of the shared registry', async () => {
    const homePath = await makeTempDir('rapidkit-registry-prune-home-');
    const workspacePath = await makeTempDir('rapidkit-registry-prune-workspace-');
    const projectPath = path.join(workspacePath, 'api');
    const archivePath = path.join(workspacePath, '.workspai', 'archive', 'projects', 'api');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    await fsExtra.outputJson(path.join(projectPath, '.workspai', 'project.json'), {
      schemaVersion: 'workspai-project-v1',
      name: 'api',
    });
    await syncWorkspaceProjects(workspacePath, true);
    await fsExtra.move(projectPath, archivePath);

    await syncWorkspaceProjects(workspacePath, true);

    const canonical = await fsExtra.readJson(
      path.join(getWorkspaceRegistryDirectory(), 'workspaces.json')
    );
    expect(canonical.workspaces[0].projects).toEqual([]);
  });

  it('migrates a legacy-only registry into the canonical registry without losing entries', async () => {
    const homePath = await makeTempDir('rapidkit-registry-home-');
    const existingWorkspacePath = path.join(homePath, 'workspaces', 'legacy-workspace');
    const newWorkspacePath = path.join(homePath, 'workspaces', 'new-workspace');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    const legacyFile = path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json');
    await fsExtra.ensureDir(path.dirname(legacyFile));
    await fsExtra.writeJson(legacyFile, {
      workspaces: [
        {
          name: 'legacy-workspace',
          path: normalizeRegistryPath(existingWorkspacePath),
          mode: 'full',
          projects: [],
        },
      ],
    });

    await registerWorkspace(newWorkspacePath, 'new-workspace');

    const canonicalFile = path.join(getWorkspaceRegistryDirectory(), 'workspaces.json');
    const canonical = await fsExtra.readJson(canonicalFile);
    const legacy = await fsExtra.readJson(legacyFile);
    expect(canonical).toEqual(legacy);
    expect(canonical.workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'legacy-workspace' }),
        expect.objectContaining({ name: 'new-workspace' }),
      ])
    );
  });

  it('preserves concurrent CLI registrations in both registry files', async () => {
    for (let round = 0; round < 5; round += 1) {
      const homePath = await makeTempDir(`rapidkit-registry-concurrent-home-${round}-`);
      process.env.HOME = homePath;
      process.env.USERPROFILE = homePath;
      if (process.platform === 'win32') process.env.APPDATA = homePath;

      const workspacePaths = Array.from({ length: 8 }, (_, index) => {
        return path.join(homePath, 'workspaces', `workspace-${index}`);
      });
      await Promise.all(
        workspacePaths.map((workspacePath, index) => {
          return registerWorkspaceStrict(workspacePath, `workspace-${index}`);
        })
      );

      const canonical = await fsExtra.readJson(
        path.join(getWorkspaceRegistryDirectory(), 'workspaces.json')
      );
      const legacy = await fsExtra.readJson(
        path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json')
      );
      expect(canonical).toEqual(legacy);
      expect(canonical.workspaces).toHaveLength(workspacePaths.length);
      expect(canonical.workspaces.map((workspace: { path: string }) => workspace.path)).toEqual(
        expect.arrayContaining(workspacePaths.map(normalizeRegistryPath))
      );
    }
  });

  it('retries a transient sharing violation only while creating the exclusive lock', async () => {
    const { home, lock } = await isolatedRegistry();
    const open = fs.open.bind(fs);
    let attempts = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      if (String(target) === lock && flags === 'wx' && ++attempts === 1) {
        throw Object.assign(new Error('pending delete'), { code: 'EPERM' });
      }
      return open(target, flags, mode);
    });
    await registerWorkspaceStrict(path.join(home, 'workspace'), 'workspace');
    expect(attempts).toBe(2);
    expect(await fsExtra.pathExists(lock)).toBe(false);
    for (const directory of [
      getWorkspaceRegistryDirectory(),
      getLegacyWorkspaceRegistryDirectory(),
    ]) {
      const registry = await fsExtra.readJson(path.join(directory, 'workspaces.json'));
      expect(registry.workspaces).toEqual([expect.objectContaining({ name: 'workspace' })]);
    }
  });

  it('surfaces a persistent permission failure without publishing either registry', async () => {
    const { home, lock, registry } = await isolatedRegistry();
    const denied = Object.assign(new Error('denied'), { code: 'EPERM' });
    const open = fs.open.bind(fs);
    let attempts = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      if (String(target) === lock && flags === 'wx') {
        attempts++;
        throw denied;
      }
      return open(target, flags, mode);
    });
    await expect(registerWorkspaceStrict(home, 'workspace')).rejects.toBe(denied);
    expect(attempts).toBe(8);
    expect(await fsExtra.pathExists(registry)).toBe(false);
    expect(
      await fsExtra.pathExists(path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json'))
    ).toBe(false);
  });

  it('checks the owner again when retrying release after a sharing violation', async () => {
    const { home, lock } = await isolatedRegistry();
    const unlink = fs.unlink.bind(fs);
    const successor = { pid: process.pid, lockId: 'next-owner' };
    let attempts = 0;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (String(target) === lock && ++attempts === 1) {
        await fs.writeFile(lock, JSON.stringify(successor));
        throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
      }
      return unlink(target);
    });
    await registerWorkspaceStrict(home, 'workspace');
    expect(attempts).toBe(1);
    expect(await fsExtra.readJson(lock)).toEqual(successor);
  });

  it('releases an incomplete lock after a failed write and allows a fresh attempt', async () => {
    const { home, lock, registry } = await isolatedRegistry();
    const open = fs.open.bind(fs);
    const failure = Object.assign(new Error('full disk'), { code: 'ENOSPC' });
    let inject = true;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      if (String(target) === lock && flags === 'wx' && inject) {
        inject = false;
        await handle.writeFile('{');
        vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(failure);
      }
      return handle;
    });
    await expect(registerWorkspaceStrict(home, 'workspace')).rejects.toBe(failure);
    expect(await fsExtra.pathExists(lock)).toBe(false);
    expect(await fsExtra.pathExists(registry)).toBe(false);
    await registerWorkspaceStrict(home, 'workspace');
    expect((await fsExtra.readJson(registry)).workspaces).toHaveLength(1);
  });

  it('recovers a stale incomplete lock left by a terminated writer', async () => {
    const { home, lock, registry } = await isolatedRegistry();
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(lock, '{');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    await registerWorkspaceStrict(home, 'workspace');
    expect(await fsExtra.pathExists(lock)).toBe(false);
    expect((await fsExtra.readJson(registry)).workspaces).toHaveLength(1);
  });

  it('retries transient Windows replace errors during registry publication', async () => {
    const homePath = await makeTempDir('rapidkit-registry-transient-home-');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    const canonicalFile = path.join(getWorkspaceRegistryDirectory(), 'workspaces.json');
    const rename = fs.rename.bind(fs);
    const move = fsExtra.move.bind(fsExtra);
    let injectedRenameFailures = 0;
    let injectedMoveFailures = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (injectedRenameFailures < 2 && destination.toString() === canonicalFile) {
        injectedRenameFailures += 1;
        throw Object.assign(new Error('injected transient replace failure'), {
          code: injectedRenameFailures === 1 ? 'EPERM' : 'EACCES',
        });
      }
      return rename(source, destination);
    });
    vi.spyOn(fsExtra, 'move').mockImplementation(async (source, destination, options) => {
      if (injectedMoveFailures < 1 && destination.toString() === canonicalFile) {
        injectedMoveFailures += 1;
        throw Object.assign(new Error('injected busy replace failure'), { code: 'EBUSY' });
      }
      return move(source, destination, options);
    });

    await registerWorkspaceStrict(path.join(homePath, 'workspaces', 'recovered'), 'recovered');

    expect(injectedRenameFailures).toBeGreaterThanOrEqual(1);
    expect(injectedMoveFailures).toBe(1);
    const canonical = await fsExtra.readJson(canonicalFile);
    expect(canonical.workspaces).toEqual([
      expect.objectContaining({
        name: 'recovered',
        path: normalizeRegistryPath(path.join(homePath, 'workspaces', 'recovered')),
      }),
    ]);
  });

  it('fails closed when overwrite hits a durable error after a transient rename', async () => {
    const homePath = await makeTempDir('rapidkit-registry-durable-replace-home-');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    const canonicalFile = path.join(getWorkspaceRegistryDirectory(), 'workspaces.json');
    const rename = fs.rename.bind(fs);
    const move = fsExtra.move.bind(fsExtra);
    let moveAttempts = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (destination.toString() === canonicalFile) {
        throw Object.assign(new Error('injected transient rename'), { code: 'EPERM' });
      }
      return rename(source, destination);
    });
    vi.spyOn(fsExtra, 'move').mockImplementation(async (source, destination, options) => {
      if (destination.toString() === canonicalFile) {
        moveAttempts += 1;
        throw Object.assign(new Error('injected durable replace failure'), { code: 'ENOSPC' });
      }
      return move(source, destination, options);
    });

    await expect(
      registerWorkspaceStrict(path.join(homePath, 'workspaces', 'full'), 'full')
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(moveAttempts).toBe(1);
  });

  it('pins registry paths before waiting even if process environment changes', async () => {
    const homePath = await makeTempDir('rapidkit-registry-pinned-home-');
    const driftHomePath = await makeTempDir('rapidkit-registry-drift-home-');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    const canonicalFile = path.join(getWorkspaceRegistryDirectory(), 'workspaces.json');
    const legacyFile = path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json');
    const workspacePaths = Array.from({ length: 12 }, (_, index) =>
      path.join(homePath, 'workspaces', `pinned-${index}`)
    );
    const registrations = workspacePaths.map((workspacePath, index) =>
      registerWorkspaceStrict(workspacePath, `pinned-${index}`)
    );

    process.env.HOME = driftHomePath;
    process.env.USERPROFILE = driftHomePath;
    if (process.platform === 'win32') process.env.APPDATA = driftHomePath;
    await Promise.all(registrations);

    const canonical = await fsExtra.readJson(canonicalFile);
    const legacy = await fsExtra.readJson(legacyFile);
    expect(canonical).toEqual(legacy);
    expect(canonical.workspaces).toHaveLength(workspacePaths.length);
    expect(canonical.workspaces.map((workspace: { path: string }) => workspace.path)).toEqual(
      expect.arrayContaining(workspacePaths.map(normalizeRegistryPath))
    );
  });

  it('fails closed without changing either registry when an imported registry is corrupt', async () => {
    const homePath = await makeTempDir('rapidkit-registry-corrupt-home-');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    const canonicalFile = path.join(getWorkspaceRegistryDirectory(), 'workspaces.json');
    const legacyFile = path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json');
    const canonicalPreimage = '{invalid-json\n';
    const legacyPreimage = `${JSON.stringify({
      workspaces: [
        {
          name: 'preserved',
          path: normalizeRegistryPath(path.join(homePath, 'workspaces', 'preserved')),
          mode: 'full',
          projects: [],
        },
      ],
    })}\n`;
    await fsExtra.ensureDir(path.dirname(canonicalFile));
    await fsExtra.ensureDir(path.dirname(legacyFile));
    await fsExtra.writeFile(canonicalFile, canonicalPreimage);
    await fsExtra.writeFile(legacyFile, legacyPreimage);

    await expect(
      registerWorkspaceStrict(path.join(homePath, 'workspaces', 'recovered'), 'recovered')
    ).rejects.toThrow(`Workspace registry is invalid: ${canonicalFile}`);

    expect(await fsExtra.readFile(canonicalFile, 'utf8')).toBe(canonicalPreimage);
    expect(await fsExtra.readFile(legacyFile, 'utf8')).toBe(legacyPreimage);
  });

  it('restores exact preimages when the legacy write fails after the canonical write', async () => {
    const homePath = await makeTempDir('rapidkit-registry-rollback-home-');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    const canonicalFile = path.join(getWorkspaceRegistryDirectory(), 'workspaces.json');
    const legacyFile = path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json');
    const canonicalPreimage = Buffer.from('{\n  "workspaces": []\n}\n');
    const legacyPreimage = Buffer.from('{"workspaces":[]}\n');
    await fsExtra.ensureDir(path.dirname(canonicalFile));
    await fsExtra.ensureDir(path.dirname(legacyFile));
    await fsExtra.writeFile(canonicalFile, canonicalPreimage);
    await fsExtra.writeFile(legacyFile, legacyPreimage);

    const rename = fs.rename.bind(fs);
    let failureInjected = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (!failureInjected && destination.toString() === legacyFile) {
        failureInjected = true;
        throw Object.assign(new Error('injected legacy write failure'), { code: 'EIO' });
      }
      return rename(source, destination);
    });

    await expect(
      registerWorkspaceStrict(path.join(homePath, 'workspaces', 'new'), 'new')
    ).rejects.toThrow('injected legacy write failure');

    expect(failureInjected).toBe(true);
    expect(await fsExtra.readFile(canonicalFile)).toEqual(canonicalPreimage);
    expect(await fsExtra.readFile(legacyFile)).toEqual(legacyPreimage);
    expect(
      await fsExtra.pathExists(path.join(getWorkspaceRegistryDirectory(), 'workspaces.json.lock'))
    ).toBe(false);
  });

  it('upserts registered project paths when an adopted project is re-linked', async () => {
    const homePath = await makeTempDir('rapidkit-registry-home-');
    const workspacePath = path.join(homePath, 'workspaces', 'default-workspace');
    const oldProjectPath = path.join(homePath, 'projects', 'web-old');
    const newProjectPath = path.join(homePath, 'projects', 'web-new');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') {
      process.env.APPDATA = homePath;
    }

    await registerWorkspace(workspacePath, 'default-workspace');
    await registerProjectInWorkspace(workspacePath, 'web', oldProjectPath);
    await registerProjectInWorkspace(workspacePath, 'web', newProjectPath);

    const registry = await fsExtra.readJson(
      path.join(getWorkspaceRegistryDirectory(), 'workspaces.json')
    );
    const legacyRegistry = await fsExtra.readJson(
      path.join(getLegacyWorkspaceRegistryDirectory(), 'workspaces.json')
    );
    expect(registry.workspaces).toEqual([
      expect.objectContaining({
        name: 'default-workspace',
        path: normalizeRegistryPath(workspacePath),
        projects: [
          {
            name: 'web',
            path: normalizeRegistryPath(newProjectPath),
          },
        ],
      }),
    ]);
    expect(legacyRegistry).toEqual(registry);
  });

  it('fails strict project registration when the workspace is absent', async () => {
    const homePath = await makeTempDir('rapidkit-registry-strict-project-home-');
    process.env.HOME = homePath;
    process.env.USERPROFILE = homePath;
    if (process.platform === 'win32') process.env.APPDATA = homePath;

    await expect(
      registerProjectInWorkspaceStrict(
        path.join(homePath, 'missing-workspace'),
        'web',
        path.join(homePath, 'web')
      )
    ).rejects.toThrow('Workspace is not registered');
  });
});
