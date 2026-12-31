import { closeSync, fsyncSync, openSync, statSync } from 'node:fs';

/** Call only after syncing the file itself. Node on Windows cannot flush
 * directory handles. Check the parent there without claiming POSIX durability.
 * Other platforms must propagate open and sync errors to the publisher. */
export function fsyncDirectory(directory: string): void {
  if (process.platform === 'win32') {
    if (!statSync(directory).isDirectory()) throw new Error('graph-parent-not-directory');
    return;
  }
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
