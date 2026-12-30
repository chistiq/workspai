import fs from 'node:fs';
import path from 'path';

import { buildPolyglotLifecyclePlan, type PolyglotRuntimeUnit } from './polyglot-lifecycle-plan.js';
import { scopedProjectPath } from './utils/scoped-project-path.js';
import { createUvVerificationResolver } from './project-uv-verification.js';
import { detectNodePackageManager, type NodePackageManager } from './utils/node-package-manager.js';
import { detectPackageFramework } from './utils/backend-framework-contract.js';
import {
  buildProjectTaskValidation,
  type BrowserObservation,
  type ProjectTaskValidation,
} from './project-task-validation.js';
import { projectChecksFile, type ProjectCheckRequest } from './project-check-declarations.js';
import {
  resolveProjectWorkspaceSync,
  type ResolvedProjectWorkspace,
} from './project-workspace-link.js';
import { getVenvPythonPath, portablePathFrom } from './utils/platform-capabilities.js';
import { nodeTestNotice } from './utils/node-lifecycle-scripts.js';

export const PROJECT_LIFECYCLE_CONTEXT_SCHEMA_VERSION =
  'workspai.project-lifecycle-context.v1' as const;
export const DEFAULT_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES = 8 * 1024;
export const MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES = 64 * 1024;

type WorkspacePython = {
  executable: `workspace:${string}`;
  dependencies: 'not-observed';
};

export type ProjectLifecycleUnit = Pick<
  PolyglotRuntimeUnit,
  'id' | 'runtime' | 'ecosystem' | 'role' | 'root' | 'manifest'
> & {
  provenance: 'manifest-derived';
  packageManager?: NodePackageManager;
  framework?: NonNullable<ReturnType<typeof detectPackageFramework>>;
  stages: Array<
    PolyglotRuntimeUnit['stages'][number] & {
      cwd: string;
      ownerManifest?: string;
      setup?: { executable: string; args: string[] };
      focus?: string;
      workspacePython?: WorkspacePython;
    }
  >;
  workspaceOwner?: PolyglotRuntimeUnit['workspaceOwner'];
};

export type ProjectLifecycleContext = {
  schemaVersion: typeof PROJECT_LIFECYCLE_CONTEXT_SCHEMA_VERSION;
  status: 'ready' | 'no-lifecycle-units';
  project: '.';
  selection: { path: string | null; mode: 'all-units' | 'closest-unit'; requiresPath?: true };
  units: ProjectLifecycleUnit[];
  validation?: ProjectTaskValidation;
  finding?: LifecycleFinding;
  omittedUnits: 0;
  budget: { maxBytes: number; usedBytes: number; accounting: 'utf8-json-with-newline' };
};

export type ProjectLifecycleContextFailure = {
  schemaVersion: typeof PROJECT_LIFECYCLE_CONTEXT_SCHEMA_VERSION;
  status: 'insufficient-budget' | 'path-not-mapped';
  project: '.';
  selection: { path: string | null; mode: 'all-units' | 'closest-unit' };
  budget?: { maxBytes: number; requiredBytes: number; accounting: 'utf8-json-with-newline' };
  message: string;
  nextActions: string[];
  finding?: LifecycleFinding;
};

export type LifecycleFinding =
  { code: 'unsupported-manifest'; manifest: string } | { code: 'no-supported-manifest' };

const otherManifestHints: readonly [
  name: RegExp,
  source: RegExp,
  handledBy?: PolyglotRuntimeUnit['runtime'],
][] = [
  [/^pubspec\.yaml$/u, /\.dart$/iu],
  [/^Package\.swift$/u, /\.swift$/iu],
  [/^build\.zig(?:\.zon)?$/u, /\.zig$/iu],
  [/^(?:stack\.yaml|.+\.cabal)$/u, /\.(?:hs|lhs)$/iu],
  [/^project\.clj$/u, /\.clj[cs]?$/iu, 'clojure'],
  [/^(?:setup\.py|requirements\.txt)$/u, /\.pyi?$/iu, 'python'],
];

function findUnsupportedManifest(
  root: string,
  source: string,
  selected: PolyglotRuntimeUnit[]
): string | undefined {
  const basename = path.posix.basename(source);
  const matchingHints = otherManifestHints.filter(
    ([pattern, extension]) => pattern.test(basename) || extension.test(source)
  );
  const file = scopedProjectPath(root, source);
  if (!file) return undefined;
  try {
    const sourceIsDirectory = fs.statSync(file).isDirectory();
    const hints = sourceIsDirectory ? otherManifestHints : matchingHints;
    if (!hints.length) return undefined;
    let directory = sourceIsDirectory ? source : path.posix.dirname(source);
    for (;;) {
      const liveDirectory = scopedProjectPath(root, directory);
      if (!liveDirectory) return undefined;
      const ownsSupportedUnit = selected.some((unit) => unit.root === directory);
      const names = fs
        .readdirSync(liveDirectory, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
      for (const [pattern, extension, handledBy] of hints) {
        if (handledBy && selected.some(({ runtime }) => runtime === handledBy)) continue;
        const name = names.find(
          (candidate) =>
            pattern.test(candidate) &&
            (path.posix.join(directory, candidate) === source ||
              extension.test(source) ||
              (sourceIsDirectory && !ownsSupportedUnit))
        );
        if (name) return path.posix.join(directory, name);
      }
      if (directory === '.' || ownsSupportedUnit) return undefined;
      directory = path.posix.dirname(directory);
    }
  } catch {
    return undefined;
  }
}

export function projectLifecycleContextByteBudget(value?: string | number): number {
  if (value === undefined) return DEFAULT_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES;
  if (typeof value === 'string' && !/^\d+$/u.test(value)) {
    throw new Error('--max-bytes must be an integer.');
  }
  const bytes = Number(value);
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 1024 ||
    bytes > MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES
  ) {
    throw new Error(
      `--max-bytes must be between 1024 and ${MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES}.`
    );
  }
  return bytes;
}

function normalizeRelativeSelection(value?: string): string | null {
  if (value === undefined) return null;
  if (!value.trim() || path.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value)) {
    throw new Error('--path must be a non-empty project-relative path.');
  }
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//u, '');
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..' || segment === '')) {
    throw new Error('--path must not escape the project or contain empty path segments.');
  }
  return segments.filter((segment) => segment !== '.').join('/') || '.';
}

function selectUnits(
  units: PolyglotRuntimeUnit[],
  selectedPath: string | null
): PolyglotRuntimeUnit[] {
  if (selectedPath === null) return units;
  const exactManifest = units.find(({ manifest }) => manifest === selectedPath);
  if (exactManifest) return [exactManifest];
  const candidates = units.filter((unit) => {
    const root = unit.root === '.' ? '' : unit.root;
    return selectedPath === unit.root || root === '' || selectedPath.startsWith(`${root}/`);
  });
  if (candidates.length === 0) return [];
  const rootLength = (unit: PolyglotRuntimeUnit) => (unit.root === '.' ? 0 : unit.root.length);
  const closestRootLength = Math.max(...candidates.map(rootLength));
  return candidates.filter((unit) => rootLength(unit) === closestRootLength);
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(`${JSON.stringify(value)}\n`, 'utf8');
}

/** Prefer a named authored check for an explicitly selected test file. */
function focusedNodeCheck(
  root: string,
  unit: PolyglotRuntimeUnit,
  selected: string | null
): ProjectLifecycleUnit['stages'][number] | undefined {
  if (!selected || !/\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(selected)) return undefined;
  const relative = path.posix.relative(unit.root, selected);
  const manifest = scopedProjectPath(root, unit.manifest);
  const testFile = scopedProjectPath(root, selected);
  if (!manifest || !testFile) return undefined;
  try {
    if (!fs.statSync(testFile).isFile()) return undefined;
    const document = JSON.parse(fs.readFileSync(manifest, 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    const matches = Object.entries(document.scripts ?? {}).filter(([name, script]) => {
      if (!/^test:[A-Za-z0-9_-][A-Za-z0-9:_-]*$/u.test(name) || name.endsWith(':')) return false;
      if (typeof script !== 'string' || !/^(?:(?:node|tsx) --test|vitest run)\s+/u.test(script))
        return false;
      const target = script
        .trim()
        .replace(/^(?:(?:node|tsx) --test|vitest run)\s+/u, '')
        .replace(/^\.\//u, '');
      return target === relative && /^[\p{L}\p{N}_./-]+$/u.test(target);
    });
    if (matches.length === 0 && process.platform !== 'win32') {
      const notice = nodeTestNotice(document.scripts?.test);
      const entry = notice?.match(/(?:^|\s)(\.\/[A-Za-z0-9_./-]+) --run <file>(?:[.\s]|$)/u)?.[1];
      const launcher = entry && scopedProjectPath(root, path.posix.join(unit.root, entry));
      if (
        launcher &&
        entry &&
        !entry.split('/').includes('..') &&
        fs.statSync(launcher).isFile() &&
        /^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u.test(relative) &&
        !relative.startsWith('../')
      ) {
        return {
          stage: 'test',
          command: `${entry} --run ${relative}`,
          confidence: 'medium',
          preflight: 'executable-and-inputs',
          argvSequence: [{ executable: entry, args: ['--run', relative] }],
          cwd: unit.root,
          focus: selected,
        };
      }
    }
    if (matches.length !== 1) return undefined;
    const managerRoot = scopedProjectPath(root, unit.workspaceOwner?.root ?? unit.root);
    if (!managerRoot) return undefined;
    const executable = detectNodePackageManager(managerRoot);
    const args = ['run', matches[0][0]];
    return {
      stage: 'test',
      command: [executable, ...args].join(' '),
      confidence: 'high',
      preflight: 'executable-and-inputs',
      argvSequence: [{ executable, args }],
      cwd: unit.root,
      focus: selected,
    };
  } catch {
    return undefined;
  }
}

function focusedPythonCheck(
  root: string,
  unit: PolyglotRuntimeUnit,
  selected: string | null
): (PolyglotRuntimeUnit['stages'][number] & { focus: string }) | undefined {
  if (!selected || !/(?:^|\/)(?:test_[\p{L}\p{N}_-]+|[\p{L}\p{N}_-]+_test)\.py$/u.test(selected))
    return;
  const stage = unit.stages.find(({ stage }) => stage === 'test');
  if (stage?.argvSequence?.length !== 1) return;
  const { executable, args } = stage.argvSequence[0];
  if (args[0] !== '-m') return;
  const relative = path.posix.relative(unit.root, selected);
  if (relative.startsWith('../') || !/^[\p{L}\p{N}_./-]+$/u.test(relative)) return;
  const target = scopedProjectPath(root, selected);
  if (!target || !fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return;
  const focusedArgs =
    args[1] === 'pytest'
      ? ['-m', 'pytest', `./${relative}`]
      : args[1] === 'unittest' && args[2] === 'discover' && relative.startsWith('tests/')
        ? [
            '-m',
            'unittest',
            'discover',
            '-s',
            path.posix.dirname(relative),
            '-p',
            path.posix.basename(relative),
          ]
        : undefined;
  if (!focusedArgs) return;
  return {
    ...stage,
    command: [executable.replaceAll('\\', '/'), ...focusedArgs].join(' '),
    argvSequence: [{ executable, args: focusedArgs }],
    focus: selected,
  };
}

/** Shared environments can supply a test interpreter without owning project setup. */
function workspacePythonForTest(
  root: string,
  unitRoot: string | undefined,
  stage: PolyglotRuntimeUnit['stages'][number],
  binding: ResolvedProjectWorkspace | null | undefined
): WorkspacePython | undefined {
  if (!unitRoot || stage.stage !== 'test' || stage.argvSequence?.length !== 1) return;
  const { executable, args } = stage.argvSequence[0];
  if (args[0] !== '-m' || (args[1] !== 'unittest' && args[1] !== 'pytest')) return;
  try {
    const projectRoot = fs.realpathSync(root);
    const projectVenv = path.join(projectRoot, '.venv');
    if (
      path.relative(getVenvPythonPath(projectVenv), path.resolve(unitRoot, executable)) ||
      fs.lstatSync(projectVenv, { throwIfNoEntry: false }) ||
      fs.lstatSync(path.join(unitRoot, '.venv'), { throwIfNoEntry: false })
    )
      return;
    const workspace =
      binding === undefined
        ? resolveProjectWorkspaceSync({
            startPath: projectRoot,
            strict: true,
            requireProjectMembership: true,
          })
        : binding;
    if (
      !workspace?.projectPath ||
      path.relative(projectRoot, fs.realpathSync(workspace.projectPath))
    )
      return;

    const workspaceRoot = fs.realpathSync(workspace.workspacePath);
    const interpreter = getVenvPythonPath(path.join(workspaceRoot, '.venv'));
    // POSIX virtual environments commonly symlink python to their base interpreter.
    // Validate the containing directory's scope while allowing that final symlink.
    if (
      !scopedProjectPath(workspaceRoot, portablePathFrom(workspaceRoot, path.dirname(interpreter)))
    )
      return;
    if (!fs.statSync(interpreter).isFile()) return;
    fs.accessSync(
      interpreter,
      process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK
    );
    return {
      executable: `workspace:${portablePathFrom(workspaceRoot, interpreter)}`,
      dependencies: 'not-observed',
    };
  } catch {
    return undefined;
  }
}

export function buildProjectLifecycleContext(
  projectPath: string,
  options: {
    path?: string;
    maxBytes?: string | number;
    includeWorkspaceMembers?: boolean;
    requireExistingPath?: boolean;
    observation?: BrowserObservation;
    requestedChecks?: readonly ProjectCheckRequest[];
    workspaceBinding?: ResolvedProjectWorkspace | null;
  } = {}
): ProjectLifecycleContext | ProjectLifecycleContextFailure {
  const selectedPath = normalizeRelativeSelection(options.path);
  const mode = selectedPath === null ? 'all-units' : 'closest-unit';
  const selection = { path: selectedPath, mode } as const;
  const maxBytes = projectLifecycleContextByteBudget(options.maxBytes);
  const verifiedPath =
    selectedPath !== null ? scopedProjectPath(projectPath, selectedPath) : undefined;
  if (options.requireExistingPath && !verifiedPath) {
    return {
      schemaVersion: PROJECT_LIFECYCLE_CONTEXT_SCHEMA_VERSION,
      status: 'path-not-mapped',
      project: '.',
      selection,
      message: 'The selected path is missing or outside the bound project.',
      nextActions: [
        'Use an absolute verified --project root and an existing path within that project.',
      ],
    };
  }
  // Execution plans suppress members owned by a workspace runner to avoid
  // duplicate runs. A targeted read must still discover the closest package.
  const canonicalRoot = verifiedPath ? fs.realpathSync(projectPath) : projectPath;
  const plan = buildPolyglotLifecyclePlan(canonicalRoot, {
    includeWorkspaceMembers: selectedPath !== null || options.includeWorkspaceMembers === true,
    taskContext: { canonicalSourcePath: verifiedPath },
  });
  const effectivePath = verifiedPath
    ? path.relative(canonicalRoot, verifiedPath).split(path.sep).join('/') || '.'
    : selectedPath;
  const scoped = options.requireExistingPath || options.includeWorkspaceMembers;
  const eligible = plan.units.filter(
    (unit) =>
      scopedProjectPath(canonicalRoot, unit.manifest) &&
      (!unit.workspaceOwner || scopedProjectPath(canonicalRoot, unit.workspaceOwner.manifest))
  );
  const selected =
    effectivePath && path.posix.basename(effectivePath) === projectChecksFile
      ? eligible.filter(({ root }) => root === path.posix.dirname(effectivePath))
      : selectUnits(eligible, effectivePath);
  const unsupportedManifest =
    verifiedPath && effectivePath
      ? findUnsupportedManifest(canonicalRoot, effectivePath, selected)
      : selectedPath === null && selected.length === 0
        ? findUnsupportedManifest(canonicalRoot, '.', [])
        : undefined;
  const resolveUv = scoped ? createUvVerificationResolver(canonicalRoot) : undefined;
  const units: ProjectLifecycleUnit[] = (unsupportedManifest ? [] : selected).map((unit) => {
    const uv = unit.runtime === 'python' ? resolveUv?.(unit, effectivePath) : undefined;
    const focused =
      scoped && (unit.runtime === 'node' || unit.runtime === 'bun')
        ? focusedNodeCheck(canonicalRoot, unit, effectivePath)
        : undefined;
    const python =
      scoped && !uv && unit.runtime === 'python'
        ? focusedPythonCheck(canonicalRoot, unit, effectivePath)
        : undefined;
    const unitRoot = scopedProjectPath(canonicalRoot, unit.root);
    const framework = unitRoot ? detectPackageFramework(unitRoot, unit.runtime) : undefined;
    const packageManager =
      unitRoot && (unit.runtime === 'node' || unit.runtime === 'bun')
        ? (unit.workspaceOwner?.packageManager ?? detectNodePackageManager(unitRoot))
        : undefined;
    const stages = unit.stages
      .filter((stage) =>
        stage.stage === 'init' ? !uv : stage.stage === 'test' ? !uv && !focused && !python : true
      )
      .map((stage) => {
        const workspacePython =
          unit.runtime === 'python'
            ? workspacePythonForTest(canonicalRoot, unitRoot, stage, options.workspaceBinding)
            : undefined;
        return { ...stage, cwd: unit.root, ...(workspacePython ? { workspacePython } : {}) };
      });
    const workspacePython = python
      ? workspacePythonForTest(canonicalRoot, unitRoot, python, options.workspaceBinding)
      : undefined;
    const scopedTest =
      uv?.test ??
      focused ??
      (python
        ? { ...python, cwd: unit.root, ...(workspacePython ? { workspacePython } : {}) }
        : undefined);
    return {
      id: unit.id,
      runtime: unit.runtime,
      ecosystem: unit.ecosystem,
      role: unit.role,
      root: unit.root,
      manifest: unit.manifest,
      provenance: 'manifest-derived',
      ...(packageManager ? { packageManager } : {}),
      ...(framework ? { framework } : {}),
      stages: scopedTest ? [...stages, scopedTest] : stages,
      ...(unit.workspaceOwner ? { workspaceOwner: unit.workspaceOwner } : {}),
    };
  });
  const validation =
    (!plan.taskPathRequired || options.requestedChecks?.length) &&
    (selectedPath === null || verifiedPath)
      ? buildProjectTaskValidation(canonicalRoot, units, effectivePath ?? undefined, {
          observation: options.observation,
          requestedChecks: options.requestedChecks,
          requiresPath: plan.taskPathRequired,
          ...(unsupportedManifest
            ? { unsupportedRoot: path.posix.dirname(unsupportedManifest) }
            : {}),
        })
      : undefined;
  const finding: LifecycleFinding | undefined = unsupportedManifest
    ? { code: 'unsupported-manifest', manifest: unsupportedManifest }
    : verifiedPath && !units.length && !validation?.checks.length
      ? { code: 'no-supported-manifest' }
      : undefined;
  if (selectedPath !== null && !units.length && !validation) {
    return {
      schemaVersion: PROJECT_LIFECYCLE_CONTEXT_SCHEMA_VERSION,
      status: 'path-not-mapped',
      project: '.',
      selection,
      ...(finding ? { finding } : {}),
      message: unsupportedManifest
        ? 'The selected path is owned by a manifest without a supported lifecycle adapter.'
        : 'The selected path does not map to a discovered runtime unit; no lifecycle command was inferred.',
      nextActions: [
        unsupportedManifest
          ? 'Inspect the reported manifest and choose a package-local repository check, or explicitly select a check declared in workspai.checks.json.'
          : 'Use a path inside a discovered package, select its manifest, or omit --path to inspect all discovered units.',
      ],
    };
  }
  const context: ProjectLifecycleContext = {
    schemaVersion: PROJECT_LIFECYCLE_CONTEXT_SCHEMA_VERSION,
    status: units.length > 0 || validation?.checks.length ? 'ready' : 'no-lifecycle-units',
    project: '.',
    selection: {
      ...selection,
      path: effectivePath,
      ...(selectedPath === null && plan.taskPathRequired ? { requiresPath: true } : {}),
    },
    units,
    ...(validation ? { validation } : {}),
    ...(finding ? { finding } : {}),
    omittedUnits: 0,
    budget: { maxBytes, usedBytes: 0, accounting: 'utf8-json-with-newline' },
  };
  do {
    const previous = context.budget.usedBytes;
    context.budget.usedBytes = byteLength(context);
    if (context.budget.usedBytes === previous) break;
  } while (true);
  if (context.budget.usedBytes > maxBytes) {
    let requiredBytes = context.budget.usedBytes;
    while (true) {
      const previous = requiredBytes;
      requiredBytes =
        context.budget.usedBytes + String(requiredBytes).length - String(maxBytes).length;
      if (requiredBytes === previous) break;
    }
    return {
      schemaVersion: PROJECT_LIFECYCLE_CONTEXT_SCHEMA_VERSION,
      status: 'insufficient-budget',
      project: '.',
      selection,
      budget: { maxBytes, requiredBytes, accounting: 'utf8-json-with-newline' },
      message: 'The selected lifecycle evidence does not fit; no partial command plan was emitted.',
      nextActions: [
        requiredBytes <= MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES
          ? `Increase --max-bytes to at least ${requiredBytes}, or select a package path with --path.`
          : 'Select a package path with --path; the complete project lifecycle plan exceeds the maximum output budget.',
      ],
    };
  }
  return context;
}
