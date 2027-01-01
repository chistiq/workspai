/**
 * Linux process-tree RSS with explicit coverage. Fail-closed: `complete` only
 * when the root is readable and every discovered live child is readable.
 * Disappeared children (ENOENT after discovery) are tracked separately and do
 * not mark the sample incomplete.
 */
import {
  existsSync as nodeExistsSync,
  readdirSync as nodeReaddirSync,
  readFileSync as nodeReadFileSync,
} from 'node:fs';

export const PROCESS_TREE_RSS_SAMPLER = 'linux-proc-descendant-sum-v2-complete';

/**
 * @typedef {'complete' | 'partial' | 'unsupported' | 'error' | 'exited'} TreeRssCoverage
 * @typedef {{
 *   bytes: number | null;
 *   mb: number | null;
 *   coverage: TreeRssCoverage;
 *   rootReadable: boolean;
 *   discoveredChildren: number;
 *   readableChildren: number;
 *   unreadableLiveChildren: number;
 *   exitedDiscovered: number;
 *   enumerationErrors: number;
 *   observedChildComms: string[];
 * }} TreeRssSample
 * @typedef {{
 *   readFileSync: (path: string, encoding?: string) => string;
 *   readdirSync: (path: string) => string[];
 *   existsSync: (path: string) => boolean;
 * }} TreeRssFs
 */

const defaultFs = {
  readFileSync: nodeReadFileSync,
  readdirSync: nodeReaddirSync,
  existsSync: nodeExistsSync,
};

/**
 * @param {TreeRssFs} fs
 * @param {number} pid
 * @returns {number | undefined}
 */
function readVmRssBytes(fs, pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(status);
    return match ? Number(match[1]) * 1024 : undefined;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * @param {TreeRssFs} fs
 * @param {number} pid
 * @returns {string}
 */
function readComm(fs, pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * @param {TreeRssFs} fs
 * @param {number} pid
 * @returns {{ children: number[]; enumerationError: boolean }}
 */
function listChildren(fs, pid) {
  try {
    const taskDir = `/proc/${pid}/task`;
    if (!fs.existsSync(taskDir)) {
      return { children: [], enumerationError: false };
    }
    /** @type {Set<number>} */
    const found = new Set();
    for (const tid of fs.readdirSync(taskDir)) {
      try {
        const raw = fs.readFileSync(`${taskDir}/${tid}/children`, 'utf8').trim();
        if (!raw) continue;
        for (const token of raw.split(/\s+/u)) {
          const child = Number(token);
          if (Number.isInteger(child) && child > 1) found.add(child);
        }
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code === 'ENOENT') continue;
        return { children: [...found], enumerationError: true };
      }
    }
    return { children: [...found], enumerationError: false };
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ENOENT') return { children: [], enumerationError: false };
    return { children: [], enumerationError: true };
  }
}

/** A kernel-confirmed terminal root is outside the live RSS window. */
function rootHasExited(fs, pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    return /^State:\s+[ZX]\b/mu.test(status);
  } catch (error) {
    return error.code === 'ENOENT' && !fs.existsSync(`/proc/${pid}`);
  }
}

/**
 * @param {number} rootPid
 * @param {TreeRssFs} [fs]
 * @param {string} [platform=process.platform]
 * @returns {TreeRssSample}
 */
export function sampleProcessTreeRss(rootPid, fs = defaultFs, platform = process.platform) {
  if (platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 0) {
    return {
      bytes: null,
      mb: null,
      coverage: 'unsupported',
      rootReadable: false,
      discoveredChildren: 0,
      readableChildren: 0,
      unreadableLiveChildren: 0,
      exitedDiscovered: 0,
      enumerationErrors: 0,
      observedChildComms: [],
    };
  }

  /** @type {number[]} */
  const pending = [rootPid];
  const visited = new Set();
  const discovered = new Set();
  let total = 0;
  let rootReadable = false;
  let readableChildren = 0;
  let unreadableLiveChildren = 0;
  let exitedDiscovered = 0;
  let enumerationErrors = 0;
  /** @type {string[]} */
  const observedChildComms = [];

  try {
    while (pending.length > 0) {
      const pid = pending.pop();
      if (!pid || visited.has(pid)) continue;
      visited.add(pid);

      let rss;
      try {
        rss = readVmRssBytes(fs, pid);
      } catch {
        if (pid === rootPid) {
          return {
            bytes: null,
            mb: null,
            coverage: 'error',
            rootReadable: false,
            discoveredChildren: 0,
            readableChildren: 0,
            unreadableLiveChildren: 0,
            exitedDiscovered: 0,
            enumerationErrors: 1,
            observedChildComms: [],
          };
        }
        // Access errors on a vanished /proc entry are exits, not live unreadable.
        if (!fs.existsSync(`/proc/${pid}`)) {
          exitedDiscovered += 1;
          continue;
        }
        unreadableLiveChildren += 1;
        continue;
      }

      if (rss === undefined) {
        if (pid === rootPid) {
          return {
            bytes: null,
            mb: null,
            coverage: rootHasExited(fs, rootPid) ? 'exited' : 'partial',
            rootReadable: false,
            discoveredChildren: 0,
            readableChildren: 0,
            unreadableLiveChildren: 0,
            exitedDiscovered: 0,
            enumerationErrors: 0,
            observedChildComms: [],
          };
        }
        exitedDiscovered += 1;
        continue;
      }

      total += rss;
      if (pid === rootPid) rootReadable = true;
      else {
        readableChildren += 1;
        const comm = readComm(fs, pid);
        if (comm && !observedChildComms.includes(comm)) observedChildComms.push(comm);
      }

      const listed = listChildren(fs, pid);
      if (listed.enumerationError) enumerationErrors += 1;
      for (const child of listed.children) {
        if (child === rootPid || visited.has(child) || discovered.has(child)) continue;
        discovered.add(child);
        pending.push(child);
      }
    }
  } catch {
    return {
      bytes: null,
      mb: null,
      coverage: 'error',
      rootReadable,
      discoveredChildren: discovered.size,
      readableChildren,
      unreadableLiveChildren,
      exitedDiscovered,
      enumerationErrors: enumerationErrors + 1,
      observedChildComms,
    };
  }

  const discoveredChildren = discovered.size;
  const complete =
    rootReadable && unreadableLiveChildren === 0 && enumerationErrors === 0 && total > 0;
  return {
    bytes: complete ? total : null,
    mb: complete ? Math.round((total / (1024 * 1024)) * 10) / 10 : null,
    coverage: complete ? 'complete' : 'partial',
    rootReadable,
    discoveredChildren,
    readableChildren,
    unreadableLiveChildren,
    exitedDiscovered,
    enumerationErrors,
    observedChildComms,
  };
}

/** Keep the first observation auditable even when an immediate retry succeeds. */
export function sampleProcessTreeRssAudited(pid, sample = sampleProcessTreeRss) {
  const initial = sample(pid);
  const retried = initial.coverage === 'partial';
  const final = retried ? sample(pid) : initial;
  return {
    sample: final,
    initialSample: initial,
    initialPartialSamples: retried ? 1 : 0,
    retrySamples: retried ? 1 : 0,
    comparable: initial.coverage === 'complete' && final.coverage === 'complete',
  };
}
