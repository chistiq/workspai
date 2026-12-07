import fs from 'node:fs';
import path from 'node:path';
import type { ProjectLifecycleUnit } from './project-lifecycle-context.js';
import {
  parseDenoLifecycleTasks,
  type PolyglotLifecycleArgvStep,
} from './polyglot-lifecycle-plan.js';
import { detectNodePackageManager } from './utils/node-package-manager.js';
import {
  nodeTestNotice,
  resolveDeclaredNodeLifecycleScript,
} from './utils/node-lifecycle-scripts.js';
import { scopedProjectPath } from './utils/scoped-project-path.js';
import {
  isProjectCheckName,
  projectCheckNamesLimit,
  projectChecksFile,
  readProjectCheckDeclaration,
  type ProjectCheckKind,
  type ProjectCheckRequest,
} from './project-check-declarations.js';

type ValidationCommand = {
  manifest: string;
  cwd: string;
  command: string;
  argvSequence?: PolyglotLifecycleArgvStep[];
  preflight: 'executable-and-inputs' | 'executable';
  provenance: 'manifest-derived' | 'declared-script' | 'declared-target' | 'declared-check';
  workspaceOwner?: { root: string; manifest: string };
  hookScripts?: string[];
  inputs?: string[];
};

type CheckKind = ProjectCheckKind;
const makefileNames = ['GNUmakefile', 'Makefile', 'makefile'];
const smokeScripts = ['test:smoke', 'check:health', 'smoke', 'healthcheck', 'health'];
const smokeTargets = ['test-smoke', 'check-health', 'smoke', 'healthcheck', 'health'];
type ProjectTaskCheck = ValidationCommand & {
  kind: CheckKind;
  effect: 'execute-project-check';
};
export type RequestedProjectCheck = ProjectCheckRequest & {
  status:
    | 'found'
    | 'not-declared'
    | 'ambiguous'
    | 'path-required'
    | 'invalid-declaration'
    | 'missing-inputs';
  manifest?: string;
};

export type ProjectTaskValidation = {
  checks: ProjectTaskCheck[];
  requestedChecks?: RequestedProjectCheck[];
  behavior?: {
    kind: 'ui-observation';
    when: 'requested' | 'relevant-to-task';
    source: string;
    hostAvailability: 'not-observed';
    preview?: ValidationCommand & { effect: 'start-local-process' };
  };
};

export type BrowserObservation = 'requested' | 'if-relevant' | 'off';

const sourceRuntimes: ReadonlyArray<{
  extensions: RegExp;
  runtimes: ProjectLifecycleUnit['runtime'][];
}> = [
  { extensions: /^\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|astro)$/u, runtimes: ['node', 'bun', 'deno'] },
  { extensions: /^\.pyi?$/u, runtimes: ['python'] },
  { extensions: /^\.go$/u, runtimes: ['go'] },
  { extensions: /^\.rs$/u, runtimes: ['rust'] },
  { extensions: /^\.java$/u, runtimes: ['java'] },
  { extensions: /^\.kts?$/u, runtimes: ['kotlin', 'java'] },
  { extensions: /^\.scala$/u, runtimes: ['scala', 'java'] },
  { extensions: /^\.clj[cs]?$/u, runtimes: ['clojure'] },
  { extensions: /^\.(?:cs|fs|vb)$/u, runtimes: ['dotnet'] },
  { extensions: /^\.php$/u, runtimes: ['php'] },
  { extensions: /^\.rb$/u, runtimes: ['ruby'] },
  { extensions: /^\.exs?$/u, runtimes: ['elixir'] },
  { extensions: /^\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/u, runtimes: ['c', 'cpp'] },
];

export function selectProjectLifecycleUnit(units: ProjectLifecycleUnit[], selectedPath?: string) {
  if (selectedPath && makefileNames.includes(path.posix.basename(selectedPath))) return undefined;
  const manifest = units.filter((unit) => unit.manifest === selectedPath);
  if (manifest.length === 1) return { unit: manifest[0], selectedBy: 'exact-manifest' as const };

  const owners = selectedPath
    ? units.filter((unit) => {
        const relative = path.posix.relative(unit.root, selectedPath);
        return relative !== '..' && !relative.startsWith('../') && !path.posix.isAbsolute(relative);
      })
    : units;
  const depth = (unit: ProjectLifecycleUnit) =>
    unit.root === '.' ? 0 : unit.root.split('/').length;
  const maxDepth = owners.reduce((maximum, unit) => Math.max(maximum, depth(unit)), 0);
  const closest = selectedPath ? owners.filter((unit) => depth(unit) === maxDepth) : owners;
  const extension = path.posix.extname(selectedPath ?? '').toLowerCase();
  const family = sourceRuntimes.find(({ extensions }) => extensions.test(extension));
  if (family) {
    const compatible = closest.filter((unit) => family.runtimes.includes(unit.runtime));
    if (compatible.length === 1)
      return { unit: compatible[0], selectedBy: 'source-runtime' as const };
    return undefined;
  }
  return closest.length === 1
    ? { unit: closest[0], selectedBy: 'single-unit' as const }
    : undefined;
}

function commandOwner(unit: ProjectLifecycleUnit) {
  return unit.workspaceOwner
    ? { workspaceOwner: { root: unit.workspaceOwner.root, manifest: unit.workspaceOwner.manifest } }
    : {};
}

function readDeclaredScripts(manifest: string, name: string): Record<string, string> {
  try {
    const contents = fs.readFileSync(manifest, 'utf8');
    if (name === 'deno.json' || name === 'deno.jsonc') {
      return parseDenoLifecycleTasks(contents);
    }
    const parsed: { scripts?: unknown } | null = JSON.parse(contents);
    const scripts = parsed?.scripts;
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return {};
    return Object.fromEntries(
      Object.entries(scripts).flatMap(([script, value]) => {
        if (typeof value === 'string') return [[script, value]];
        if (
          name === 'composer.json' &&
          Array.isArray(value) &&
          value.length > 0 &&
          value.every((step) => typeof step === 'string' && step.trim())
        )
          return [[script, value.join('\n')]];
        return [];
      })
    );
  } catch {
    return {};
  }
}

/** Project-authored command contents stay in the manifest. Only the script key is routed. */
function declaredTaskCommands(root: string, unit: ProjectLifecycleUnit) {
  const name = path.posix.basename(unit.manifest);
  const node = name === 'package.json';
  const deno = name === 'deno.json' || name === 'deno.jsonc';
  if (!node && !deno && name !== 'composer.json') return undefined;
  if (path.posix.dirname(unit.manifest) !== unit.root) return undefined;
  const manifest = scopedProjectPath(root, unit.manifest);
  const managerRoot = scopedProjectPath(root, unit.workspaceOwner?.root ?? unit.root);
  if (
    !manifest ||
    !managerRoot ||
    (unit.workspaceOwner && !scopedProjectPath(root, unit.workspaceOwner.manifest))
  )
    return undefined;
  const scripts = readDeclaredScripts(manifest, name);
  const executable = node
    ? (unit.workspaceOwner?.packageManager ?? detectNodePackageManager(managerRoot))
    : deno
      ? 'deno'
      : 'composer';
  const subcommand = node ? 'run' : deno ? 'task' : 'run-script';
  const isFailureOnlyTest = (name: string) =>
    node && name === 'test' && nodeTestNotice(scripts[name]) !== undefined;
  const declared = (names: readonly string[]) =>
    names.find(
      (name) => Object.hasOwn(scripts, name) && scripts[name].trim() && !isFailureOnlyTest(name)
    );
  const resolve = (name: 'test' | 'lint' | 'build' | 'dev') => {
    const candidates =
      name === 'test' && isFailureOnlyTest(name)
        ? Object.fromEntries(Object.entries(scripts).filter(([key]) => key !== name))
        : scripts;
    const result = resolveDeclaredNodeLifecycleScript(candidates, name);
    return result && declared([result.scriptName]);
  };
  const invocation = (script: string): ValidationCommand => {
    const args = [subcommand, script];
    const hookScripts = node
      ? [`pre${script}`, `post${script}`].filter((name) => declared([name]))
      : [];
    return {
      manifest: unit.manifest,
      cwd: unit.root,
      command: [executable, ...args].join(' '),
      argvSequence: [{ executable, args }],
      preflight: 'executable-and-inputs',
      provenance: 'declared-script',
      ...commandOwner(unit),
      ...(hookScripts.length ? { hookScripts } : {}),
    };
  };
  return {
    checks: {
      test: resolve('test'),
      lint: resolve('lint'),
      typecheck: declared(['typecheck', 'type-check', 'check:types']),
      check: declared(['check', 'validate']),
      build: resolve('build'),
    },
    preview: declared(['preview', 'serve', 'dev', 'start:dev']),
    smoke: declared(smokeScripts),
    has: (name: string) => declared([name]) !== undefined,
    invocation,
  };
}

function literalMakeTargets(contents: string): Set<string> {
  const targets = new Set<string>();
  let blockDepth = 0;
  let continued = false;
  for (const line of contents.split(/\r?\n/u)) {
    const skip = continued || line.startsWith('\t');
    continued = line.endsWith('\\');
    if (skip) continue;
    if (/^\s*(?:(?:override|export|private)\s+)*(?:define|ifeq|ifneq|ifdef|ifndef)\b/u.test(line)) {
      blockDepth += 1;
    } else if (/^\s*(?:endef|endif)\b/u.test(line)) {
      blockDepth = Math.max(0, blockDepth - 1);
    } else if (blockDepth === 0 && !continued) {
      // Recognize literal unconditional rules without evaluating includes, variables or recipes.
      const rule = /^([A-Za-z0-9][A-Za-z0-9_-]*):{1,2}(?![=:])([^#;]*)/u.exec(line);
      if (rule && !/[:=]/u.test(rule[2])) targets.add(rule[1]);
    }
  }
  return targets;
}

function makeTaskCommands(
  root: string,
  boundary: string,
  directory: string,
  explicitManifest?: string
) {
  while (boundary === '.' || directory === boundary || directory.startsWith(`${boundary}/`)) {
    const candidates = explicitManifest
      ? [explicitManifest]
      : makefileNames.map((name) => path.posix.join(directory, name));
    for (const manifest of candidates) {
      const file = scopedProjectPath(root, manifest);
      if (!file) continue;
      try {
        if (!fs.statSync(file).isFile()) continue;
        const targets = literalMakeTargets(fs.readFileSync(file, 'utf8'));
        return {
          targets,
          invocation(target: string): ValidationCommand {
            const args = ['-f', path.posix.basename(manifest), target];
            return {
              manifest,
              cwd: directory,
              command: ['make', ...args].join(' '),
              argvSequence: [{ executable: 'make', args }],
              preflight: 'executable-and-inputs',
              provenance: 'declared-target',
            };
          },
        };
      } catch {
        // An unreadable or concurrently moved declaration cannot support a suggestion.
      }
    }
    if (explicitManifest || directory === boundary) break;
    directory = path.posix.dirname(directory);
  }
  return undefined;
}

const visualSource = /\.(?:[jt]sx|vue|svelte|astro|html?|css|scss|sass|less|svg)$/iu;
const checkOrder: readonly CheckKind[] = ['test', 'lint', 'typecheck', 'check', 'build'];

function resolveRequestedChecks(
  root: string,
  catalogCwd: string | undefined,
  requests: readonly ProjectCheckRequest[],
  selectionRequired: boolean,
  declared: ReturnType<typeof declaredTaskCommands>,
  make: ReturnType<typeof makeTaskCommands>
): Pick<ProjectTaskValidation, 'checks' | 'requestedChecks'> {
  const checks: ProjectTaskCheck[] = [];
  const requestedChecks: RequestedProjectCheck[] = [];
  for (const request of requests) {
    if (selectionRequired) {
      requestedChecks.push({ ...request, status: 'path-required' });
      continue;
    }
    const { name, runner } = request;
    const authored =
      !runner && catalogCwd ? readProjectCheckDeclaration(root, catalogCwd, name) : undefined;
    if (catalogCwd && authored?.status === 'found') {
      const { executable, args, inputs, kind } = authored.check;
      checks.push({
        kind,
        effect: 'execute-project-check',
        cwd: catalogCwd,
        manifest: authored.manifest,
        command: [executable, ...args.map((arg) => JSON.stringify(arg))].join(' '),
        argvSequence: [{ executable, args }],
        preflight: 'executable-and-inputs',
        provenance: 'declared-check',
        ...(inputs.length ? { inputs } : {}),
      });
      requestedChecks.push({ ...request, status: 'found', manifest: authored.manifest });
      continue;
    }
    if (authored) {
      requestedChecks.push({
        ...request,
        status: authored.status === 'invalid' ? 'invalid-declaration' : 'missing-inputs',
        manifest: authored.manifest,
      });
      continue;
    }
    const candidates = [
      ...(runner !== 'make' && declared?.has(name) ? [declared.invocation(name)] : []),
      ...(runner !== 'package-script' && make?.targets.has(name) ? [make.invocation(name)] : []),
    ];
    if (candidates.length === 1) {
      checks.push({ ...candidates[0], kind: 'check', effect: 'execute-project-check' });
      requestedChecks.push({ ...request, status: 'found', manifest: candidates[0].manifest });
    } else {
      requestedChecks.push({
        ...request,
        status: candidates.length ? 'ambiguous' : 'not-declared',
      });
    }
  }
  return { checks, requestedChecks };
}

function derivedBuild(unit: ProjectLifecycleUnit | undefined): ValidationCommand | undefined {
  const build = unit?.stages.find((stage) => stage.stage === 'build');
  if (!unit || !build) return undefined;
  return {
    manifest: build.ownerManifest ?? unit.manifest,
    cwd: build.cwd,
    command: build.command,
    ...(build.argvSequence ? { argvSequence: build.argvSequence } : {}),
    preflight: build.preflight,
    provenance: 'manifest-derived',
    ...commandOwner(unit),
  };
}

export function buildProjectTaskValidation(
  root: string,
  units: ProjectLifecycleUnit[],
  selectedPath?: string,
  options?: {
    observation?: BrowserObservation;
    requestedChecks?: readonly ProjectCheckRequest[];
    requiresPath?: boolean;
    unsupportedRoot?: string;
  }
): ProjectTaskValidation | undefined {
  const resolvedSource = selectedPath ? scopedProjectPath(root, selectedPath) : undefined;
  if (selectedPath && !resolvedSource) return undefined;
  let source: fs.Stats | undefined;
  if (resolvedSource) {
    try {
      source = fs.statSync(resolvedSource);
    } catch {
      return undefined;
    }
  }
  const isFile = source?.isFile() === true;
  const explicitMakefile =
    isFile && selectedPath && makefileNames.includes(path.posix.basename(selectedPath))
      ? selectedPath
      : undefined;
  const explicitCatalog =
    isFile && selectedPath && path.posix.basename(selectedPath) === projectChecksFile
      ? selectedPath
      : undefined;
  const unit = selectProjectLifecycleUnit(units, selectedPath)?.unit;
  const checkNeeded = !unit?.stages.some((stage) => stage.stage === 'test');
  const observation = options?.observation;
  const uiSource =
    observation !== 'off' && isFile && selectedPath && visualSource.test(selectedPath)
      ? selectedPath
      : undefined;
  const manifestAnchor =
    observation === 'requested' || observation === 'if-relevant'
      ? (unit?.manifest ?? explicitMakefile)
      : undefined;
  const requests = (options?.requestedChecks ?? [])
    .filter(({ name }) => isProjectCheckName(name))
    .slice(0, projectCheckNamesLimit);
  if (!requests.length && !checkNeeded && !isFile && !manifestAnchor) return undefined;

  const declared = unit ? declaredTaskCommands(root, unit) : undefined;
  const boundary = unit?.root ?? options?.unsupportedRoot ?? '.';
  const directory = selectedPath
    ? source?.isDirectory()
      ? selectedPath
      : path.posix.dirname(selectedPath)
    : boundary;
  // Avoid borrowing a parent or sibling command when the affected runtime is ambiguous.
  const make =
    unit || units.length === 0 || explicitMakefile
      ? makeTaskCommands(root, boundary, directory, explicitMakefile)
      : undefined;
  const smokeTarget = smokeTargets.find((name) => make?.targets.has(name));
  const smoke = isFile
    ? declared?.smoke
      ? declared.invocation(declared.smoke)
      : smokeTarget
        ? make?.invocation(smokeTarget)
        : undefined
    : undefined;
  const requested = requests.length
    ? resolveRequestedChecks(
        root,
        explicitCatalog
          ? path.posix.dirname(explicitCatalog)
          : explicitMakefile
            ? undefined
            : boundary,
        requests,
        !explicitCatalog &&
          !explicitMakefile &&
          (options?.requiresPath === true || (!unit && units.length > 0)),
        explicitCatalog || explicitMakefile ? undefined : declared,
        explicitCatalog ? undefined : make
      )
    : undefined;
  const checks: ProjectTaskCheck[] = requested?.checks ?? [];
  if (!requested && checkNeeded) {
    const manifestBuild = declared ? undefined : derivedBuild(unit);
    for (const kind of checkOrder) {
      // Aggregate checks often repeat the more specific lint/type checks.
      if (kind === 'check' && checks.length > 0 && !smoke) continue;
      const script = declared?.checks[kind];
      const candidate =
        (kind === 'check' ? smoke : undefined) ??
        (script ? declared?.invocation(script) : undefined) ??
        (make?.targets.has(kind) ? make.invocation(kind) : undefined) ??
        (kind === 'build' ? manifestBuild : undefined);
      if (candidate) checks.push({ ...candidate, kind, effect: 'execute-project-check' });
      if (checks.length === projectCheckNamesLimit) break;
    }
  } else if (!requested && smoke) {
    checks.push({ ...smoke, kind: 'check', effect: 'execute-project-check' });
  }
  const previewTarget = ['preview', 'serve', 'dev'].find((name) => make?.targets.has(name));
  const preview =
    uiSource || manifestAnchor
      ? declared?.preview
        ? declared.invocation(declared.preview)
        : previewTarget
          ? make?.invocation(previewTarget)
          : undefined
      : undefined;
  const observationAnchor =
    uiSource ?? (preview || observation === 'requested' ? manifestAnchor : undefined);
  if (!checks.length && !observationAnchor && !requested) return undefined;
  return {
    checks,
    ...(requested ? { requestedChecks: requested.requestedChecks } : {}),
    ...(observationAnchor
      ? {
          behavior: {
            kind: 'ui-observation',
            when: observation === 'requested' ? 'requested' : 'relevant-to-task',
            source: observationAnchor,
            hostAvailability: 'not-observed',
            ...(preview ? { preview: { ...preview, effect: 'start-local-process' } } : {}),
          },
        }
      : {}),
  };
}
