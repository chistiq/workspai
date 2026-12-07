import fs from 'node:fs';
import path from 'node:path';

import { isInsideProject, scopedProjectPath } from './utils/scoped-project-path.js';

type CommandPlan = { cwd: string; argvSequence?: readonly { executable: string }[] };
type ExecutableBlocker = {
  cwd: string;
  executable: string;
  reason: 'missing-executable' | 'not-executable';
};

function fileState(candidate: string): ExecutableBlocker['reason'] | 'present' | 'unobserved' {
  try {
    if (!fs.statSync(candidate).isFile()) return 'not-executable';
    fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return 'present';
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT':
      case 'ENOTDIR':
        return 'missing-executable';
      case 'EACCES':
      case 'EPERM':
        return 'not-executable';
      default:
        return 'unobserved';
    }
  }
}

function executableLocations(root: string, cwd: string, executable: string): string[] {
  if (
    !executable ||
    Buffer.byteLength(executable, 'utf8') > 160 ||
    /[:\p{C}]/u.test(executable) ||
    path.isAbsolute(executable)
  )
    return [];

  if (/[\\/]/u.test(executable)) {
    const candidate = path.resolve(cwd, executable);
    return isInsideProject(root, candidate) ? [candidate] : [];
  }

  // The host can have a different PATH. Only report an observation from this process.
  const searchPath = process.env.PATH ?? process.env.Path;
  if (!searchPath) return [];
  const directories = searchPath.split(path.delimiter);
  if (directories.length > 64) return [];
  if (process.platform !== 'win32') {
    return directories.map((directory) => path.resolve(cwd, directory, executable));
  }
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter((extension) => /^\.[A-Za-z0-9]+$/u.test(extension));
  if (extensions.length > 16) return [];
  const names = path.extname(executable)
    ? [executable]
    : extensions.map((extension) => `${executable}${extension}`);
  return [cwd, ...directories].flatMap((directory) =>
    names.map((name) => path.resolve(cwd, directory.replace(/^"|"$/gu, ''), name))
  );
}

/** Probe metadata only. Repository executables and dependency imports are never launched. */
export function inspectAgentExecutionPreflight(root: string, commands: readonly CommandPlan[]) {
  const blockers: ExecutableBlocker[] = [];
  const observed = new Set<string>();
  for (const command of commands) {
    const cwd = scopedProjectPath(root, command.cwd);
    if (!cwd) continue;
    for (const { executable } of command.argvSequence ?? []) {
      const key = `${cwd}\0${executable}`;
      if (observed.has(key)) continue;
      observed.add(key);
      const locations = executableLocations(root, cwd, executable);
      let reason: ExecutableBlocker['reason'] | 'unobserved' = 'missing-executable';
      for (const candidate of locations) {
        const state = fileState(candidate);
        if (state === 'present') {
          reason = 'unobserved';
          break;
        }
        if (state === 'unobserved' || (state === 'not-executable' && reason !== 'unobserved'))
          reason = state;
      }
      if (locations.length && reason !== 'unobserved') {
        blockers.push({ cwd: command.cwd, executable, reason });
        if (blockers.length === 4) return { environment: 'cli-process' as const, blockers };
      }
    }
  }
  return blockers.length ? { environment: 'cli-process' as const, blockers } : undefined;
}
