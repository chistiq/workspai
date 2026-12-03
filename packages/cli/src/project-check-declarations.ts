import fs from 'node:fs';
import path from 'node:path';

import { scopedProjectPath } from './utils/scoped-project-path.js';

export const projectCheckNamesLimit = 3;
export const projectChecksFile = 'workspai.checks.json';
const checkName = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/u;
const kinds = ['test', 'lint', 'typecheck', 'check', 'build'] as const;
export type ProjectCheckKind = (typeof kinds)[number];
type Runner = 'package-script' | 'make';
export type ProjectCheckRequest = { name: string; runner?: Runner };

export function isProjectCheckName(name: string): boolean {
  return checkName.test(name);
}

export function parseProjectCheckRequest(value: string): ProjectCheckRequest {
  const [runner, name] = value.split('/');
  if (name === undefined && isProjectCheckName(runner)) return { name: runner };
  if (
    (runner === 'make' || runner === 'package-script') &&
    value === `${runner}/${name}` &&
    isProjectCheckName(name)
  ) {
    return { name, runner };
  }
  throw new Error(
    '--check expects a declared name, optionally prefixed with make/ or package-script/.'
  );
}

/** Free text can select names, never argv, a working directory, or permission to run. */
export function requestedProjectChecks(task: string): ProjectCheckRequest[] {
  const mentions: Array<ProjectCheckRequest & { index: number }> = [];
  for (const match of task.matchAll(
    /(?:^|[\s`])((?:npm|pnpm|yarn|bun)\s+run|deno\s+task|composer\s+run-script|make)\s+([A-Za-z0-9][A-Za-z0-9:_-]{0,79})(?![\w:/-]|\.[\w./])/gu
  )) {
    mentions.push({
      name: match[2],
      runner: match[1] === 'make' ? 'make' : 'package-script',
      index: match.index,
    });
  }
  const explicitNames = new Set(mentions.map(({ name }) => name));
  for (const match of task.matchAll(
    /(?:\b(?:run|execute|verify(?:\s+with)?)\s+(?:the\s+)?|(?:\u0627\u062c\u0631\u0627\u06cc|\u0627\u062c\u0631\u0627\s+\u06a9\u0646|\u0628\u0627)\s+)(`?)([A-Za-z0-9][A-Za-z0-9:_-]{0,79})(?![\w:/-]|\.[\w./])\1/giu
  )) {
    const [, quoted, name] = match;
    if ((quoted || /[:-]/u.test(name)) && !explicitNames.has(name)) {
      mentions.push({ name, index: match.index });
    }
  }
  const distinct = new Map<string, ProjectCheckRequest>();
  for (const { name, runner } of mentions.sort((left, right) => left.index - right.index)) {
    const key = runner ? `${runner}/${name}` : name;
    if (!distinct.has(key)) distinct.set(key, runner ? { name, runner } : { name });
  }
  return [...distinct.values()].slice(0, projectCheckNamesLimit);
}

export type AuthoredProjectCheck = {
  kind: ProjectCheckKind;
  executable: string;
  args: string[];
  inputs: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInput(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 160 &&
    !/[\\:\x00-\x1f\x7f]/u.test(value) &&
    value.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

function parseCheck(value: unknown): AuthoredProjectCheck | undefined {
  if (!isRecord(value)) return undefined;
  const { executable, args, inputs, kind = 'check' } = value;
  if (
    Object.keys(value).some((key) => !['kind', 'executable', 'args', 'inputs'].includes(key)) ||
    !kinds.some((candidate) => candidate === kind) ||
    typeof executable !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(executable) ||
    !Array.isArray(args) ||
    args.length > 12 ||
    !args.every((arg) => typeof arg === 'string' && !/[\x00-\x1f\x7f]/u.test(arg)) ||
    Buffer.byteLength(JSON.stringify(args), 'utf8') > 512 ||
    (inputs !== undefined &&
      (!Array.isArray(inputs) || inputs.length > 4 || !inputs.every(isInput)))
  ) {
    return undefined;
  }
  return { kind: kind as ProjectCheckKind, executable, args, inputs: inputs ?? [] };
}

/** Reads only the selected directory's catalog. The caller supplies the verified owner. */
export function readProjectCheckDeclaration(
  root: string,
  cwd: string,
  name: string
):
  | { status: 'found'; manifest: string; check: AuthoredProjectCheck }
  | { status: 'invalid' | 'missing-inputs'; manifest: string }
  | undefined {
  const manifest = path.posix.join(cwd, projectChecksFile);
  const directory = scopedProjectPath(root, cwd);
  const file = directory && scopedProjectPath(directory, projectChecksFile);
  if (!file) return undefined;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return { status: 'invalid', manifest };
    const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      !isRecord(data) ||
      data.schemaVersion !== 'workspai.project-checks.v1' ||
      Object.keys(data).some((key) => key !== 'checks' && key !== 'schemaVersion') ||
      !isRecord(data.checks)
    ) {
      return { status: 'invalid', manifest };
    }
    if (!Object.hasOwn(data.checks, name)) return undefined;
    const check = parseCheck(data.checks[name]);
    if (!check) return { status: 'invalid', manifest };
    if (check.inputs.some((input) => !scopedProjectPath(directory, input))) {
      return { status: 'missing-inputs', manifest };
    }
    return { status: 'found', manifest, check };
  } catch {
    return { status: 'invalid', manifest };
  }
}
