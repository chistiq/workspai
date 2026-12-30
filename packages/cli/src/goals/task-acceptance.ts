import { constants, createReadStream, realpathSync } from 'node:fs';
import path from 'node:path';
import { access, open, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execa } from 'execa';

import { parseProjectCheckRequest } from '../project-check-declarations.js';
import {
  buildProjectLifecycleContext,
  MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES,
} from '../project-lifecycle-context.js';
import type { ProjectTaskValidation } from '../project-task-validation.js';
import { scopedProjectPath } from '../utils/scoped-project-path.js';
import {
  getVenvPythonPath,
  resolvePythonLifecycleInterpreter,
} from '../utils/platform-capabilities.js';
import { computeWorkspaceKnowledgeGraphInputFingerprint } from '../workspace-knowledge-graph.js';
import type {
  VerifiedGoalCheck,
  VerifiedGoalMeasurement,
  VerifiedGoalScope,
} from '../verified-goal.js';

export type TaskCriterion = {
  id: string;
  expected: string;
  verification:
    | { kind: 'observation' }
    | { kind: 'project-check'; project: string; name: string; path?: string };
};

export type TaskAcceptance = { summary: string; requirements: TaskCriterion[] };

export type TaskCheckReceipt = {
  kind: 'project-check';
  project: string;
  name: string;
  manifest: string;
  cwd: string;
  inputs: string[];
  startedAt: string;
  finishedAt: string;
  exitCode: number | null;
  sourceBefore: string;
  sourceAfter: string | null;
  pythonInterpreterSource?:
    | 'project-venv'
    | 'unit-venv'
    | 'active-project-venv'
    | 'workspace-venv'
    | 'configured'
    | 'declared';
};

const maxInputBytes = 32 * 1024;
const sourceFileLimit = 50_000;
const checkTimeoutMs = 120_000;
const maxExplicitFileBytes = 16 * 1024 * 1024;
const taskCriterionId = /^[a-z][a-z0-9_-]{0,63}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseTaskAcceptance(value: unknown): TaskAcceptance {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== 'summary' && key !== 'requirements') ||
    typeof value.summary !== 'string' ||
    !value.summary.trim() ||
    value.summary.length > 500 ||
    /[\x00-\x1f\x7f]/u.test(value.summary) ||
    !Array.isArray(value.requirements) ||
    value.requirements.length < 1 ||
    value.requirements.length > 16
  ) {
    throw new Error('Task criteria must contain a short summary and 1–16 requirements.');
  }

  const requirements = value.requirements.map((requirement, index): TaskCriterion => {
    const label = `Task criterion ${index + 1}`;
    if (
      !isRecord(requirement) ||
      Object.keys(requirement).some((key) => !['id', 'expected', 'verification'].includes(key)) ||
      typeof requirement.id !== 'string' ||
      !taskCriterionId.test(requirement.id) ||
      typeof requirement.expected !== 'string' ||
      !requirement.expected.trim() ||
      requirement.expected.length > 500 ||
      /[\x00-\x1f\x7f]/u.test(requirement.expected) ||
      !isRecord(requirement.verification)
    ) {
      throw new Error(`${label} must have a valid id, expected outcome, and verification rule.`);
    }

    const verification = requirement.verification;
    if (verification.kind === 'observation') {
      if (Object.keys(verification).length !== 1) {
        throw new Error(`${label} observation verification accepts only the kind field.`);
      }
      return {
        id: requirement.id,
        expected: requirement.expected,
        verification: { kind: 'observation' },
      };
    }

    if (
      verification.kind !== 'project-check' ||
      Object.keys(verification).some((key) => !['kind', 'project', 'name', 'path'].includes(key)) ||
      typeof verification.project !== 'string' ||
      !verification.project.trim() ||
      verification.project.length > 160 ||
      typeof verification.name !== 'string' ||
      !verification.name.trim() ||
      verification.name.length > 100 ||
      (verification.path !== undefined &&
        (typeof verification.path !== 'string' ||
          verification.path.length > 500 ||
          /[\\:\x00-\x1f\x7f]/u.test(verification.path) ||
          verification.path.split('/').some((part) => !part || part === '.' || part === '..')))
    ) {
      throw new Error(
        `${label} has an invalid project-check rule; select a declared check name, not a command or argv.`
      );
    }
    parseProjectCheckRequest(verification.name);
    return {
      id: requirement.id,
      expected: requirement.expected,
      verification: {
        kind: 'project-check',
        project: verification.project,
        name: verification.name,
        ...(typeof verification.path === 'string' ? { path: verification.path } : {}),
      },
    };
  });
  const seen = new Set<string>();
  for (const { id } of requirements) {
    if (seen.has(id)) throw new Error(`Duplicate task criterion id: ${id}`);
    seen.add(id);
  }
  return { summary: value.summary, requirements };
}

function criteriaPathInsideWorkspace(workspaceRoot: string, file: string): string {
  const root = path.resolve(workspaceRoot);
  const requested = path.isAbsolute(file) ? path.resolve(file) : path.resolve(root, file);
  const relative = path.relative(root, requested);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('The task criteria file must be inside the selected workspace.');
  }
  const canonicalRoot = path.resolve(realpathSync(root));
  const canonicalFile = path.resolve(realpathSync(requested));
  const canonicalRelative = path.relative(canonicalRoot, canonicalFile);
  if (
    !canonicalRelative ||
    canonicalRelative === '..' ||
    canonicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(canonicalRelative)
  ) {
    throw new Error('The task criteria file must resolve inside the selected workspace.');
  }
  return canonicalFile;
}

export async function readTaskAcceptance(
  file: string,
  workspaceRoot: string
): Promise<TaskAcceptance> {
  const resolvedFile = criteriaPathInsideWorkspace(workspaceRoot, file);
  const handle = await open(
    resolvedFile,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)
  );
  try {
    if (!(await handle.stat()).isFile())
      throw new Error('The task criteria must be a regular file.');
    const bytes = Buffer.alloc(maxInputBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maxInputBytes) throw new Error('Task criteria must fit within 32 KiB.');
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    } catch {
      throw new Error('Task criteria must be valid UTF-8 JSON.');
    }
    return parseTaskAcceptance(data);
  } finally {
    await handle.close();
  }
}

export function taskProjects(scope: VerifiedGoalScope) {
  if (scope.kind === 'workspace')
    throw new Error('A task goal requires an explicit project or project set.');
  return scope.kind === 'project' ? [scope] : scope.projects;
}

export function validateTaskRequirements(scope: VerifiedGoalScope, requirements: TaskCriterion[]) {
  const parsed = parseTaskAcceptance({ summary: 'Task acceptance', requirements });
  const projects = new Set(taskProjects(scope).map(({ projectName }) => projectName));
  const ids = new Set<string>();
  for (const { id, expected, verification } of parsed.requirements) {
    if (ids.has(id)) throw new Error(`Duplicate task criterion id: ${id}`);
    if (!expected.trim()) throw new Error(`Task criterion ${id} must state an expected outcome.`);
    ids.add(id);
    if (verification.kind !== 'project-check') continue;
    if (!projects.has(verification.project)) {
      throw new Error(`The project for task criterion ${id} is outside the selected scope.`);
    }
    parseProjectCheckRequest(verification.name);
  }
}

export function measureTask(checks: VerifiedGoalCheck[]): VerifiedGoalMeasurement {
  const value = checks.filter(({ status }) => status === 'passed').length;
  return {
    measuredAt: new Date().toISOString(),
    value,
    target: checks.length,
    unit: 'gates',
    status: value === checks.length ? 'satisfied' : 'unsatisfied',
    evidencePaths: [],
    message: `${value}/${checks.length} task criteria verified.`,
  };
}

export function pendingTaskCheck(criterion: TaskCriterion, actual?: string): VerifiedGoalCheck {
  const reason =
    actual ??
    (criterion.verification.kind === 'observation'
      ? 'No CLI-observed check is bound to this requirement.'
      : 'The declared project check has not run.');
  return {
    id: criterion.id,
    label: criterion.id,
    expected: criterion.expected,
    status: 'missing',
    actual: reason,
    message: `${criterion.id}: ${reason}`,
  };
}

async function sourceHash(project: string): Promise<string | null> {
  const fingerprint = await computeWorkspaceKnowledgeGraphInputFingerprint({
    workspacePath: project,
    projects: [],
    projectFileLimit: sourceFileLimit,
    workspaceFileLimit: sourceFileLimit,
  });
  return fingerprint.scopes.every((scope) => !scope.truncated) ? fingerprint.hash : null;
}

type BoundCheck = ProjectTaskValidation['checks'][number];

type PythonInterpreterSource = NonNullable<TaskCheckReceipt['pythonInterpreterSource']>;

function isBarePythonCommand(executable: string): boolean {
  return /^(?:python(?:[0-9]+(?:\.[0-9]+)*)?)(?:\.exe)?$/iu.test(executable);
}

async function workspacePython(workspaceRoot: string): Promise<string | undefined> {
  const interpreter = getVenvPythonPath(path.join(workspaceRoot, '.venv'));
  const relativeDirectory = path.relative(workspaceRoot, path.dirname(interpreter));
  const scopedDirectory = scopedProjectPath(
    workspaceRoot,
    relativeDirectory.split(path.sep).join('/')
  );
  if (!scopedDirectory) return undefined;
  try {
    if (!(await stat(interpreter)).isFile()) return undefined;
    await access(interpreter, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return interpreter;
  } catch {
    return undefined;
  }
}

export async function resolveTaskCheckPython(input: {
  projectRoot: string;
  workspaceRoot: string;
  cwd: string;
  executable: string;
}): Promise<{ executable: string; source: PythonInterpreterSource } | undefined> {
  if (!isBarePythonCommand(input.executable)) return undefined;
  const local = resolvePythonLifecycleInterpreter({
    unitRoot: input.cwd,
    projectRoot: input.projectRoot,
  });
  if (local.source !== 'system') {
    return {
      executable: local.interpreter,
      source: local.source,
    };
  }
  const workspaceInterpreter = await workspacePython(input.workspaceRoot);
  return workspaceInterpreter
    ? { executable: workspaceInterpreter, source: 'workspace-venv' }
    : { executable: input.executable, source: 'declared' };
}

async function hashExplicitInput(file: string): Promise<string | null> {
  const info = await stat(file);
  if (info.isDirectory()) return sourceHash(file);
  if (!info.isFile() || info.size > maxExplicitFileBytes) return null;
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += chunk.length;
    if (bytes > maxExplicitFileBytes) return null;
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function boundSourceHash(
  root: string,
  projectHash: string | null | undefined,
  binding: { manifest: string; cwd: string; inputs?: string[] }
): Promise<string | null> {
  if (!projectHash) return null;
  const cwd = scopedProjectPath(root, binding.cwd);
  const manifest = scopedProjectPath(root, binding.manifest);
  if (!cwd || !manifest) return null;
  const files = [manifest, ...(binding.inputs ?? []).map((input) => scopedProjectPath(cwd, input))];
  const hash = createHash('sha256').update(projectHash);
  for (const file of files) {
    const value = file && (await hashExplicitInput(file));
    if (!value) return null;
    hash.update(value);
  }
  return hash.digest('hex');
}

async function executeCheck(
  root: string,
  workspaceRoot: string,
  command: BoundCheck,
  name: string,
  project: string,
  sourceBefore: string
): Promise<TaskCheckReceipt> {
  const startedAt = new Date().toISOString();
  const cwd = scopedProjectPath(root, command.cwd);
  let exitCode: number | null = null;
  let pythonInterpreterSource: PythonInterpreterSource | undefined;
  if (cwd && scopedProjectPath(root, command.manifest) && command.argvSequence?.length) {
    const deadline = AbortSignal.timeout(checkTimeoutMs);
    for (const { executable, args } of command.argvSequence) {
      const selectedPython = await resolveTaskCheckPython({
        projectRoot: root,
        workspaceRoot,
        cwd,
        executable,
      });
      if (selectedPython) pythonInterpreterSource = selectedPython.source;
      try {
        const result = await execa(selectedPython?.executable ?? executable, args, {
          cwd,
          reject: false,
          cancelSignal: deadline,
          stdio: 'ignore',
        });
        exitCode = result.exitCode ?? null;
      } catch {
        exitCode = null;
      }
      if (exitCode !== 0) break;
    }
  }
  return {
    kind: 'project-check',
    project,
    name,
    cwd: command.cwd,
    manifest: command.manifest,
    inputs: command.inputs ?? [],
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode,
    sourceBefore,
    sourceAfter: null,
    ...(pythonInterpreterSource ? { pythonInterpreterSource } : {}),
  };
}

export async function verifyTaskRequirements(input: {
  requirements: TaskCriterion[];
  roots: ReadonlyMap<string, string>;
  workspaceRoot: string;
}): Promise<VerifiedGoalCheck[]> {
  const checks: VerifiedGoalCheck[] = [];
  const snapshots = new Map<string, string | null>();
  const receipts = new Map<string, TaskCheckReceipt>();
  for (const criterion of input.requirements) {
    const verification = criterion.verification;
    if (verification.kind === 'observation') {
      checks.push(pendingTaskCheck(criterion));
      continue;
    }
    const { project, name, path: selectedPath } = verification;
    const root = input.roots.get(project);
    if (!root) {
      checks.push(
        pendingTaskCheck(criterion, 'The registered project no longer matches the goal scope.')
      );
      continue;
    }
    if (!snapshots.has(root)) snapshots.set(root, await sourceHash(root).catch(() => null));
    const before = snapshots.get(root);
    if (!before) {
      checks.push(
        pendingTaskCheck(criterion, 'A complete source inventory could not be established.')
      );
      continue;
    }
    const plan = buildProjectLifecycleContext(root, {
      path: selectedPath,
      requireExistingPath: selectedPath !== undefined,
      observation: 'off',
      requestedChecks: [parseProjectCheckRequest(name)],
      maxBytes: MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES,
    });
    const command = 'validation' in plan ? plan.validation?.checks[0] : undefined;
    if (!command?.argvSequence?.length) {
      const status =
        'validation' in plan ? plan.validation?.requestedChecks?.[0]?.status : plan.status;
      checks.push(
        pendingTaskCheck(
          criterion,
          `Declared project check unavailable (${status ?? 'not-declared'}).`
        )
      );
      continue;
    }
    const boundBefore = await boundSourceHash(root, before, command).catch(() => null);
    if (!boundBefore) {
      checks.push(
        pendingTaskCheck(
          criterion,
          'The check declaration or its inputs could not be fingerprinted.'
        )
      );
      continue;
    }
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          project,
          root,
          command.cwd,
          command.manifest,
          command.inputs,
          command.argvSequence,
          boundBefore,
        ])
      )
      .digest('hex');
    let receipt = receipts.get(key);
    if (!receipt) {
      receipt = await executeCheck(root, input.workspaceRoot, command, name, project, boundBefore);
      receipts.set(key, receipt);
    }
    checks.push({ ...pendingTaskCheck(criterion), receipt: { ...receipt, name } });
  }
  if (!receipts.size) return checks;
  const after = new Map<string, string | null>();
  for (const [project, root] of input.roots) {
    if (snapshots.get(root)) after.set(project, await sourceHash(root).catch(() => null));
  }
  return Promise.all(
    checks.map(async (check) => {
      if (!check.receipt) return check;
      const root = input.roots.get(check.receipt.project);
      const receipt = {
        ...check.receipt,
        sourceAfter: root
          ? await boundSourceHash(root, after.get(check.receipt.project), check.receipt).catch(
              () => null
            )
          : null,
      };
      const stable = receipt.sourceBefore === receipt.sourceAfter;
      const status =
        receipt.exitCode === null
          ? 'blocked'
          : receipt.exitCode !== 0
            ? 'failed'
            : stable
              ? 'passed'
              : 'blocked';
      const actual =
        receipt.exitCode === null
          ? 'The declared check did not produce an exit code.'
          : !stable && receipt.exitCode === 0
            ? 'The declared check exited 0, but its source snapshot changed or could not be confirmed.'
            : `The declared check exited ${receipt.exitCode}.`;
      return { ...check, receipt, status, actual, message: `${check.id}: ${actual}` };
    })
  );
}

export async function reviewTaskRequirements(input: {
  requirements: TaskCriterion[];
  roots: ReadonlyMap<string, string>;
  previous: VerifiedGoalCheck[];
}): Promise<VerifiedGoalCheck[]> {
  const history = new Map(input.previous.map((check) => [check.id, check]));
  const checks: VerifiedGoalCheck[] = [];
  const live = new Map<string, string | null>();
  for (const criterion of input.requirements) {
    const old = history.get(criterion.id);
    const receipt = old?.receipt;
    const verification = criterion.verification;
    if (
      !old ||
      !receipt ||
      verification.kind === 'observation' ||
      receipt.project !== verification.project ||
      receipt.name !== verification.name ||
      receipt.sourceBefore !== receipt.sourceAfter ||
      old.expected !== criterion.expected
    ) {
      checks.push(pendingTaskCheck(criterion, 'No reusable evidence exists for this criterion.'));
      continue;
    }
    const root = input.roots.get(receipt.project);
    if (root && !live.has(root)) live.set(root, await sourceHash(root).catch(() => null));
    const current = root
      ? await boundSourceHash(root, live.get(root), receipt).catch(() => null)
      : null;
    checks.push(
      current && current === receipt.sourceAfter
        ? old
        : pendingTaskCheck(
            criterion,
            'The saved receipt no longer matches the current project source.'
          )
    );
  }
  return checks;
}
