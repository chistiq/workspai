import path from 'path';
import { emitActivityArtifact } from '../activity/activity-runtime.js';
import { randomUUID } from 'node:crypto';
import { copyFile, link, open } from 'node:fs/promises';
import fsExtra from 'fs-extra';
import { assertWorkspaceArtifactContract } from '../contracts/artifact-contract-registry.js';
import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_SUPPLEMENTAL_ARTIFACTS,
} from '../contracts/workspace-intelligence-runtime-registry.js';
import { replaceExistingPathWithTemporary } from './atomic-file-replace.js';
import { ArtifactByteLimitError, writeJsonFrames } from './write-json-frames.js';
import { toLegacyRapidkitArtifactPath, toWorkspaiArtifactPath } from './workspace-paths.js';

function assertWorkspaceContainedPath(workspacePath: string, relativePath: string): string {
  const root = path.resolve(workspacePath);
  const normalized = relativePath.trim();
  if (!normalized || path.isAbsolute(normalized)) {
    throw new Error(`Workspace artifact path must be non-empty and relative: ${relativePath}`);
  }
  const target = path.resolve(root, normalized);
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Workspace artifact path escapes workspace root: ${relativePath}`);
  }
  return target;
}

export function resolveWorkspaceArtifactPath(workspacePath: string, relativePath: string): string {
  return assertWorkspaceContainedPath(workspacePath, toWorkspaiArtifactPath(relativePath));
}

/**
 * Resolve an existing artifact only after its real path and filesystem kind
 * have been proven to remain inside the canonical workspace root.
 */
export async function resolveContainedWorkspaceArtifactPath(
  workspacePath: string,
  relativePath: string,
  kind: 'file' | 'directory' = 'file'
): Promise<string | null> {
  const root = path.resolve(workspacePath);
  const target = resolveWorkspaceArtifactPath(root, relativePath);
  if (!(await fsExtra.pathExists(root)) || !(await fsExtra.pathExists(target))) {
    return null;
  }
  const [realRoot, realTarget, stat] = await Promise.all([
    fsExtra.realpath(root),
    fsExtra.realpath(target),
    fsExtra.stat(target),
  ]);
  const relative = path.relative(realRoot, realTarget);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Workspace artifact resolves outside workspace root: ${relativePath}`);
  }
  const expectedKind = kind === 'file' ? stat.isFile() : stat.isDirectory();
  if (!expectedKind) {
    throw new Error(`Workspace artifact is not a regular ${kind}: ${relativePath}`);
  }
  return realTarget;
}

/**
 * Resolve a portable evidence path from either the workspace itself or one of
 * the adopted external project roots explicitly declared by the canonical
 * workspace contract. External paths never come from the caller: the logical
 * `external/<project>/...` prefix is mapped through `relativePath` and the
 * contract-owned absolute root, then realpath containment and regular-file
 * checks are applied before the path is returned.
 */
export async function resolvePortableWorkspaceEvidencePath(
  workspacePath: string,
  artifact: string
): Promise<string | null> {
  const normalizedArtifact = artifact.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalizedArtifact || path.isAbsolute(normalizedArtifact)) return null;

  const local = await resolveContainedWorkspaceArtifactPath(workspacePath, normalizedArtifact);
  if (local) return local;

  const canonicalContractPath = WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract;
  for (const relativeContractPath of [
    canonicalContractPath,
    toLegacyRapidkitArtifactPath(canonicalContractPath),
  ]) {
    const contractPath = await resolveContainedWorkspaceArtifactPath(
      workspacePath,
      relativeContractPath
    );
    if (!contractPath) continue;
    let projects: Array<{ relativePath?: unknown; externalPath?: unknown }> = [];
    try {
      const contract = (await fsExtra.readJson(contractPath)) as {
        projects?: Array<{ relativePath?: unknown; externalPath?: unknown }>;
      };
      projects = contract.projects ?? [];
    } catch {
      return null;
    }

    const candidates = projects
      .filter(
        (project): project is { relativePath: string; externalPath: string } =>
          typeof project.relativePath === 'string' &&
          typeof project.externalPath === 'string' &&
          path.isAbsolute(project.externalPath)
      )
      .map((project) => ({
        prefix: project.relativePath.replace(/\\/g, '/').replace(/\/$/, ''),
        root: path.resolve(project.externalPath),
      }))
      .filter(({ prefix }) => normalizedArtifact.startsWith(`${prefix}/`))
      .sort((left, right) => right.prefix.length - left.prefix.length);

    for (const candidate of candidates) {
      const relativeArtifact = normalizedArtifact.slice(candidate.prefix.length + 1);
      const target = path.resolve(candidate.root, relativeArtifact);
      const lexicalRelative = path.relative(candidate.root, target);
      if (
        !lexicalRelative ||
        lexicalRelative === '..' ||
        lexicalRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(lexicalRelative) ||
        !(await fsExtra.pathExists(candidate.root)) ||
        !(await fsExtra.pathExists(target))
      ) {
        continue;
      }
      const [realRoot, realTarget, stat] = await Promise.all([
        fsExtra.realpath(candidate.root),
        fsExtra.realpath(target),
        fsExtra.stat(target),
      ]);
      const realRelative = path.relative(realRoot, realTarget);
      if (
        realRelative === '..' ||
        realRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(realRelative)
      ) {
        throw new Error(`External evidence resolves outside its contracted root: ${artifact}`);
      }
      if (!stat.isFile()) {
        throw new Error(`External evidence is not a regular file: ${artifact}`);
      }
      return realTarget;
    }
    return null;
  }
  return null;
}

async function resolveContainedCandidatePath(
  rootPath: string,
  relativePath: string,
  escapeMessage: string
): Promise<string | null> {
  const root = path.resolve(rootPath);
  const target = path.resolve(root, relativePath);
  const lexicalRelative = path.relative(root, target);
  if (
    !lexicalRelative ||
    lexicalRelative === '..' ||
    lexicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(lexicalRelative) ||
    !(await fsExtra.pathExists(root))
  ) {
    return null;
  }

  const realRoot = await fsExtra.realpath(root);
  let existingAncestor = target;
  while (!(await fsExtra.pathExists(existingAncestor))) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) return null;
    existingAncestor = parent;
  }
  const realAncestor = await fsExtra.realpath(existingAncestor);
  const realRelative = path.relative(realRoot, realAncestor);
  if (
    realRelative === '..' ||
    realRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRelative)
  ) {
    throw new Error(escapeMessage);
  }
  return target;
}

/**
 * Resolve a portable evidence identity whose target may no longer exist.
 * The nearest existing ancestor is realpath-checked, so a missing leaf cannot
 * use an authored symlink parent to escape the workspace or contracted project.
 */
export async function resolvePortableWorkspaceEvidenceCandidatePath(
  workspacePath: string,
  artifact: string
): Promise<string | null> {
  const normalizedArtifact = artifact.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalizedArtifact || path.isAbsolute(normalizedArtifact)) return null;

  const canonicalContractPath = WORKSPACE_SUPPLEMENTAL_ARTIFACTS.workspaceContract;
  for (const relativeContractPath of [
    canonicalContractPath,
    toLegacyRapidkitArtifactPath(canonicalContractPath),
  ]) {
    const contractPath = await resolveContainedWorkspaceArtifactPath(
      workspacePath,
      relativeContractPath
    );
    if (!contractPath) continue;
    let projects: Array<{ relativePath?: unknown; externalPath?: unknown }> = [];
    try {
      const contract = (await fsExtra.readJson(contractPath)) as {
        projects?: Array<{ relativePath?: unknown; externalPath?: unknown }>;
      };
      projects = contract.projects ?? [];
    } catch {
      return null;
    }

    const candidates = projects
      .filter(
        (project): project is { relativePath: string; externalPath: string } =>
          typeof project.relativePath === 'string' &&
          typeof project.externalPath === 'string' &&
          path.isAbsolute(project.externalPath)
      )
      .map((project) => ({
        prefix: project.relativePath.replace(/\\/g, '/').replace(/\/$/, ''),
        root: path.resolve(project.externalPath),
      }))
      .filter(({ prefix }) => normalizedArtifact.startsWith(`${prefix}/`))
      .sort((left, right) => right.prefix.length - left.prefix.length);

    if (candidates.length > 0) {
      for (const candidate of candidates) {
        const relativeArtifact = normalizedArtifact.slice(candidate.prefix.length + 1);
        const resolved = await resolveContainedCandidatePath(
          candidate.root,
          relativeArtifact,
          `External evidence candidate resolves outside its contracted root: ${artifact}`
        );
        if (resolved) return resolved;
      }
      return null;
    }
    break;
  }

  return resolveContainedCandidatePath(
    workspacePath,
    normalizedArtifact,
    `Workspace evidence candidate resolves outside workspace root: ${artifact}`
  );
}

export function resolveLegacyWorkspaceArtifactPath(
  workspacePath: string,
  relativePath: string
): string {
  return assertWorkspaceContainedPath(workspacePath, toLegacyRapidkitArtifactPath(relativePath));
}

async function ensureArtifactParentIsContained(
  workspacePath: string,
  artifactPath: string
): Promise<void> {
  const root = path.resolve(workspacePath);
  await fsExtra.ensureDir(root);
  const parent = path.dirname(artifactPath);
  await fsExtra.ensureDir(parent);
  const [realRoot, realParent] = await Promise.all([
    fsExtra.realpath(root),
    fsExtra.realpath(parent),
  ]);
  const relative = path.relative(realRoot, realParent);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Workspace artifact parent resolves outside workspace root: ${parent}`);
  }
}

async function assertExistingArtifactIsContained(
  workspacePath: string,
  artifactPath: string
): Promise<void> {
  const root = path.resolve(workspacePath);
  const [realRoot, realArtifact] = await Promise.all([
    fsExtra.realpath(root),
    fsExtra.realpath(artifactPath),
  ]);
  const relative = path.relative(realRoot, realArtifact);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Workspace artifact resolves outside workspace root: ${artifactPath}`);
  }
}

function isIgnorableArtifactFsyncError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    process.platform === 'win32' && (code === 'EPERM' || code === 'EINVAL' || code === 'ENOSYS')
  );
}

export function isWorkspaceArtifactLockContentionError(
  error: unknown,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

async function removeWorkspaceArtifactLock(lockPath: string): Promise<void> {
  const attempts = process.platform === 'win32' ? 6 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fsExtra.remove(lockPath);
      return;
    } catch (error) {
      lastError = error;
      if (!isWorkspaceArtifactLockContentionError(error) || attempt === attempts - 1) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt));
    }
  }
  throw lastError;
}

const inProcessArtifactLockTails = new Map<string, Promise<void>>();

async function withInProcessArtifactLock<T>(
  lockPath: string,
  operation: () => Promise<T>
): Promise<T> {
  const previous = inProcessArtifactLockTails.get(lockPath) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => turn);
  inProcessArtifactLockTails.set(lockPath, tail);

  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (inProcessArtifactLockTails.get(lockPath) === tail) {
      inProcessArtifactLockTails.delete(lockPath);
    }
  }
}

async function syncFileHandleForArtifact(handle: Awaited<ReturnType<typeof open>>): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    if (!isIgnorableArtifactFsyncError(error)) {
      throw error;
    }
  }
}

async function replaceArtifactAtomically(
  workspacePath: string,
  primaryPath: string,
  writeTemporary: (temporaryPath: string) => Promise<void>,
  markChanged?: () => void
): Promise<void> {
  await ensureArtifactParentIsContained(workspacePath, primaryPath);
  const parent = path.dirname(primaryPath);
  const temporaryPrefix = `${path.basename(primaryPath)}.`;
  const now = Date.now();
  for (const name of await fsExtra.readdir(parent)) {
    if (!name.startsWith(temporaryPrefix) || !name.endsWith('.tmp')) continue;
    const candidate = path.join(parent, name);
    const stat = await fsExtra.stat(candidate).catch(() => null);
    if (stat && now - stat.mtimeMs > 30_000) {
      await fsExtra.remove(candidate).catch(() => undefined);
    }
  }
  const temporaryPath = `${primaryPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeTemporary(temporaryPath);
    const temporaryHandle = await open(temporaryPath, 'r');
    try {
      await syncFileHandleForArtifact(temporaryHandle);
    } finally {
      await temporaryHandle.close();
    }
    const testDelayMs = Number(process.env.WORKSPAI_TEST_ATOMIC_WRITE_DELAY_MS ?? 0);
    if (Number.isFinite(testDelayMs) && testDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(testDelayMs, 30_000)));
    }
    await replaceExistingPathWithTemporary(temporaryPath, primaryPath, markChanged);
  } finally {
    await fsExtra.remove(temporaryPath).catch(() => undefined);
  }
}

export async function withWorkspaceArtifactLock<T>(
  workspacePath: string,
  relativePath: string,
  operation: () => Promise<T>,
  options: { timeoutMs?: number; staleAfterMs?: number } = {}
): Promise<T> {
  const artifactPath = resolveWorkspaceArtifactPath(workspacePath, relativePath);
  await ensureArtifactParentIsContained(workspacePath, artifactPath);
  const lockPath = `${artifactPath}.lock`;
  return withInProcessArtifactLock(lockPath, () =>
    withWorkspaceArtifactFileLock(lockPath, relativePath, operation, options)
  );
}

async function withWorkspaceArtifactFileLock<T>(
  lockPath: string,
  relativePath: string,
  operation: () => Promise<T>,
  options: { timeoutMs?: number; staleAfterMs?: number }
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const staleAfterMs = options.staleAfterMs ?? 30_000;
  const startedAt = Date.now();
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  while (!handle) {
    try {
      handle = await open(lockPath, 'wx');
      await handle.writeFile(
        `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`
      );
      await syncFileHandleForArtifact(handle);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const contention = code === 'EEXIST' || isWorkspaceArtifactLockContentionError(error);
      if (!contention) {
        if (handle) {
          await handle.close().catch(() => undefined);
          handle = undefined;
          await removeWorkspaceArtifactLock(lockPath).catch(() => undefined);
        }
        throw error;
      }
      if (handle) {
        await handle.close().catch(() => undefined);
        handle = undefined;
        await removeWorkspaceArtifactLock(lockPath).catch(() => undefined);
      }
      const [stat, lock] = await Promise.all([
        fsExtra.stat(lockPath).catch(() => null),
        fsExtra.readJson(lockPath).catch(() => null),
      ]);
      const ownerPid = Number(lock?.pid);
      const hasOwnerPid = Number.isInteger(ownerPid) && ownerPid > 0;
      let ownerAlive = false;
      if (hasOwnerPid) {
        try {
          process.kill(ownerPid, 0);
          ownerAlive = true;
        } catch (ownerError) {
          ownerAlive = (ownerError as NodeJS.ErrnoException).code === 'EPERM';
        }
      }
      const expiredUnknownOwner =
        !hasOwnerPid && Boolean(stat && Date.now() - stat.mtimeMs > staleAfterMs);
      if ((hasOwnerPid && !ownerAlive) || expiredUnknownOwner) {
        await removeWorkspaceArtifactLock(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Timed out waiting for workspace artifact lock: ${relativePath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  try {
    return await operation();
  } finally {
    await handle.close().catch(() => undefined);
    await removeWorkspaceArtifactLock(lockPath);
  }
}

export async function firstExistingWorkspaceArtifactPath(
  workspacePath: string,
  relativePath: string,
  options: { preserveReadErrors?: boolean } = {}
): Promise<string | null> {
  const candidates = [
    resolveWorkspaceArtifactPath(workspacePath, relativePath),
    resolveLegacyWorkspaceArtifactPath(workspacePath, relativePath),
  ];

  for (const candidate of candidates) {
    let exists: boolean;
    if (options.preserveReadErrors) {
      try {
        await fsExtra.stat(candidate);
        exists = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        exists = false;
      }
    } else {
      exists = await fsExtra.pathExists(candidate);
    }
    if (exists) {
      await assertExistingArtifactIsContained(workspacePath, candidate);
      return candidate;
    }
  }

  return null;
}

// Graph snapshots are machine data. Keep indentation out of the byte budget
// and reject oversized replacements while the previous snapshot can be restored.
async function writeArtifactFrames(temporaryPath: string, relativePath: string, payload: unknown) {
  const normalized = path.posix.normalize(toWorkspaiArtifactPath(relativePath.trim()));
  if (normalized !== WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph)
    return writeJsonFrames(temporaryPath, payload);
  const { GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES } = await import('../graph-package-runtime.js');
  try {
    await writeJsonFrames(temporaryPath, payload, {
      compact: true,
      maxBytes: GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES,
    });
  } catch (error) {
    if (error instanceof ArtifactByteLimitError) {
      const guidance =
        GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES < 2 * 1024 ** 3
          ? 'Reduce graph scope or use a Node heap of at least 8 GiB for snapshots up to 2 GiB.'
          : 'Reduce graph scope and retry.';
      throw new Error(
        `Workspace graph snapshot exceeds the ${GRAPH_WORKSPACE_SNAPSHOT_MAX_BYTES} byte limit. ${guidance}`,
        { cause: error }
      );
    }
    throw error;
  }
}

export async function writeWorkspaceArtifactJson(
  workspacePath: string,
  relativePath: string,
  payload: unknown
): Promise<string> {
  assertWorkspaceArtifactContract(relativePath, payload);
  const primaryPath = resolveWorkspaceArtifactPath(workspacePath, relativePath);

  await replaceArtifactAtomically(workspacePath, primaryPath, (temporaryPath) =>
    writeArtifactFrames(temporaryPath, relativePath, payload)
  );

  emitActivityArtifact({ workspacePath, relativePath });

  return primaryPath;
}

export async function writeWorkspaceArtifactJsonSet(
  workspacePath: string,
  lockRelativePath: string,
  artifacts: readonly { relativePath: string; payload: unknown }[]
): Promise<string[]> {
  return writeWorkspaceArtifactJsonSetAcrossRoots(
    workspacePath,
    lockRelativePath,
    artifacts.map((artifact) => ({
      rootPath: workspacePath,
      ...artifact,
    }))
  );
}

/**
 * Publish one logical artifact revision across the workspace root and any
 * project roots. All targets are validated against their own containment root,
 * serialized under the workspace lock, and restored to their exact preimages
 * when any replacement fails.
 */
export async function writeWorkspaceArtifactJsonSetAcrossRoots(
  workspacePath: string,
  lockRelativePath: string,
  artifacts: readonly { rootPath: string; relativePath: string; payload: unknown }[],
  beforePublish?: () => Promise<void>
): Promise<string[]> {
  if (artifacts.length === 0) return [];
  const normalized = artifacts.map((artifact) => ({
    ...artifact,
    rootPath: path.resolve(artifact.rootPath),
    path: resolveWorkspaceArtifactPath(artifact.rootPath, artifact.relativePath),
  }));
  const duplicate = normalized.find(
    (artifact, index) =>
      normalized.findIndex((candidate) => candidate.path === artifact.path) !== index
  );
  if (duplicate)
    throw new Error(`Duplicate workspace artifact transaction target: ${duplicate.relativePath}`);
  for (const artifact of normalized) {
    assertWorkspaceArtifactContract(artifact.relativePath, artifact.payload);
  }

  return withWorkspaceArtifactLock(workspacePath, lockRelativePath, async () => {
    await beforePublish?.();
    const transactionId = randomUUID();
    const preimages: Array<{
      path: string;
      rootPath: string;
      exists: boolean;
      backupPath: string | null;
      changed: boolean;
      retainBackup: boolean;
    }> = [];
    try {
      for (const artifact of normalized) {
        const exists = await fsExtra.pathExists(artifact.path);
        const preimage = {
          path: artifact.path,
          rootPath: artifact.rootPath,
          exists,
          backupPath: null as string | null,
          changed: false,
          retainBackup: false,
        };
        preimages.push(preimage);
        if (exists) {
          const backupPath = `${artifact.path}.${process.pid}.${transactionId}.rollback`;
          await assertExistingArtifactIsContained(artifact.rootPath, artifact.path);
          try {
            try {
              await link(artifact.path, backupPath);
            } catch {
              // Hard links keep large graph rollback preimages constant-space on
              // supporting filesystems. Copy is the portable cross-device and
              // Windows fallback.
              await copyFile(artifact.path, backupPath);
            }
            preimage.backupPath = backupPath;
          } catch (error) {
            await fsExtra.remove(backupPath).catch(() => undefined);
            throw error;
          }
        }
      }
      for (let index = 0; index < normalized.length; index += 1) {
        const artifact = normalized[index];
        await replaceArtifactAtomically(
          artifact.rootPath,
          artifact.path,
          (temporaryPath) =>
            writeArtifactFrames(temporaryPath, artifact.relativePath, artifact.payload),
          () => {
            preimages[index].changed = true;
          }
        );
        const failAfter = Number(process.env.WORKSPAI_TEST_FAIL_ARTIFACT_SET_AFTER ?? 0);
        if (Number.isInteger(failAfter) && failAfter === index + 1) {
          throw new Error(`Injected artifact-set failure after ${failAfter} write(s).`);
        }
      }
      for (const artifact of normalized) {
        emitActivityArtifact({
          workspacePath: artifact.rootPath,
          relativePath: artifact.relativePath,
        });
      }
      return normalized.map((artifact) => artifact.path);
    } catch (error) {
      const failures: Error[] = [];
      for (const preimage of preimages.slice().reverse()) {
        if (!preimage.changed) continue;
        try {
          if (!preimage.exists) {
            await ensureArtifactParentIsContained(preimage.rootPath, preimage.path);
            await fsExtra.unlink(preimage.path).catch((unlinkError: NodeJS.ErrnoException) => {
              if (unlinkError.code !== 'ENOENT') throw unlinkError;
            });
          } else if (preimage.backupPath) {
            await assertExistingArtifactIsContained(preimage.rootPath, preimage.backupPath);
            // The preimage already lives beside the primary. A rename restores
            // it without allocating another copy of a potentially large graph.
            await fsExtra.rename(preimage.backupPath, preimage.path);
          }
        } catch (restoreError) {
          preimage.retainBackup = preimage.backupPath !== null;
          failures.push(
            new Error(
              preimage.retainBackup
                ? `Could not restore ${preimage.path}; recovery copy kept at ${preimage.backupPath}.`
                : `Could not remove newly published artifact ${preimage.path}.`,
              { cause: restoreError }
            )
          );
        }
      }
      if (failures.length > 0) {
        const cause = error instanceof Error ? error.message : String(error);
        throw new AggregateError(
          [error, ...failures],
          `Workspace artifact transaction failed and rollback was incomplete. Publish error: ${cause}\n${failures.map((failure) => failure.message).join('\n')}`,
          { cause: error }
        );
      }
      throw error;
    } finally {
      await Promise.all(
        preimages.map((preimage) =>
          preimage.backupPath && !preimage.retainBackup
            ? fsExtra.remove(preimage.backupPath).catch(() => undefined)
            : Promise.resolve()
        )
      );
    }
  });
}

export async function writeWorkspaceArtifactText(
  workspacePath: string,
  relativePath: string,
  payload: string
): Promise<string> {
  const primaryPath = resolveWorkspaceArtifactPath(workspacePath, relativePath);

  await replaceArtifactAtomically(workspacePath, primaryPath, (temporaryPath) =>
    fsExtra.writeFile(temporaryPath, payload, 'utf-8')
  );

  emitActivityArtifact({ workspacePath, relativePath });

  return primaryPath;
}
