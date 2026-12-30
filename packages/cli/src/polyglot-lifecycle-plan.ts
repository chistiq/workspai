import fs from 'fs';
import path from 'path';
import { parse, type ParseError } from 'jsonc-parser';

import { detectNodePackageManager, type NodePackageManager } from './utils/node-package-manager.js';
import { nodeTestNotice } from './utils/node-lifecycle-scripts.js';
import {
  boundaryOwnsDirectory,
  findNodeWorkspaceOwner,
  nodeWorkspaceBoundaries,
  workspacePatternsFromPackageJson,
  type WorkspaceBoundary,
} from './utils/manifest-workspace-boundaries.js';
import {
  argvPathFrom,
  getDefaultPythonCommand,
  getVenvPipPath,
  getVenvPythonPath,
  portablePathFrom,
  resolvePythonLifecycleInterpreter,
} from './utils/platform-capabilities.js';
import {
  hasProjectBoundaryMarker,
  isInsideProject,
  scopedProjectPath,
} from './utils/scoped-project-path.js';

export const POLYGLOT_LIFECYCLE_PLAN_SCHEMA_VERSION = 'polyglot-lifecycle-plan.v1' as const;

export type PolyglotLifecycleArgvStep = {
  executable: string;
  args: string[];
};

export type PolyglotLifecycleStage = {
  stage: 'init' | 'test' | 'build' | 'start';
  command: string;
  confidence: 'high' | 'medium';
  preflight: 'executable-and-inputs' | 'executable';
  argvSequence?: PolyglotLifecycleArgvStep[];
};

export type PolyglotRuntimeUnit = {
  id: string;
  runtime:
    | 'node'
    | 'bun'
    | 'deno'
    | 'python'
    | 'go'
    | 'rust'
    | 'java'
    | 'kotlin'
    | 'scala'
    | 'clojure'
    | 'dotnet'
    | 'php'
    | 'ruby'
    | 'elixir'
    | 'c'
    | 'cpp';
  ecosystem:
    | 'npm'
    | 'bun'
    | 'deno'
    | 'python'
    | 'go'
    | 'cargo'
    | 'maven'
    | 'gradle'
    | 'sbt'
    | 'clojure-cli'
    | 'nuget'
    | 'composer'
    | 'bundler'
    | 'mix'
    | 'cmake'
    | 'meson';
  role: 'production' | 'tooling' | 'test' | 'example';
  root: string;
  manifest: string;
  stages: PolyglotLifecycleStage[];
  workspaceOwner?: { root: string; manifest: string; packageManager: NodePackageManager };
};

export type PolyglotLifecyclePlan = {
  schemaVersion: typeof POLYGLOT_LIFECYCLE_PLAN_SCHEMA_VERSION;
  projectRoot: '.';
  polyglot: boolean;
  runtimes: string[];
  units: PolyglotRuntimeUnit[];
  taskPathRequired?: true;
};

const SKIP_DIRECTORIES = new Set([
  '.git',
  '.workspai',
  '.rapidkit',
  '.venv',
  'bin',
  'build',
  'dist',
  'node_modules',
  'obj',
  'target',
  'third_party',
  'vendor',
  'fixture',
  'fixtures',
  '__fixtures__',
  'testdata',
]);

function portableRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/') || '.';
}

function goMainPackage(root: string): string | null {
  const candidates = new Set<string>();
  const visit = (directory: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const child = path.join(directory, entry.name);
        if (!SKIP_DIRECTORIES.has(entry.name) && !hasProjectBoundaryMarker(child)) {
          visit(child, depth + 1);
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.go') || entry.name.endsWith('_test.go'))
        continue;
      const file = path.join(directory, entry.name);
      try {
        const contents = fs.readFileSync(file, 'utf8');
        if (/^\s*package\s+main\b/m.test(contents) && /^\s*func\s+main\s*\(/m.test(contents)) {
          candidates.add(portableRelative(root, directory));
        }
      } catch {
        // An unreadable source file cannot prove a runnable package.
      }
    }
  };
  visit(root, 0);
  return candidates.size === 1 ? [...candidates][0] : null;
}

function hasTomlScript(contents: string, section: string, script: string): boolean {
  let active = false;
  for (const line of contents.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/)?.[1]?.trim();
    if (header !== undefined) {
      active = header === section;
      continue;
    }
    if (active && new RegExp(`^\\s*${script}\\s*=`).test(line)) return true;
  }
  return false;
}

function listManifests(root: string, maxDepth: number): string[] {
  const manifests: string[] = [];
  const visit = (directory: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name) && !hasProjectBoundaryMarker(target)) {
          visit(target, depth + 1);
        }
        continue;
      }
      if (
        entry.isFile() &&
        ([
          'package.json',
          'deno.json',
          'deno.jsonc',
          'pyproject.toml',
          'go.mod',
          'Cargo.toml',
          'pom.xml',
          'build.gradle',
          'build.gradle.kts',
          'build.sbt',
          'deps.edn',
          'composer.json',
          'Gemfile',
          'mix.exs',
          'CMakeLists.txt',
          'meson.build',
        ].includes(entry.name) ||
          /\.(?:cs|fs|vb)proj$/i.test(entry.name))
      ) {
        manifests.push(target);
      }
    }
  };
  visit(root, 0);
  return manifests;
}

function listAncestorManifests(root: string, sourcePath: string): string[] {
  const manifests: string[] = [];
  let directory = fs.statSync(sourcePath).isDirectory() ? sourcePath : path.dirname(sourcePath);
  while (isInsideProject(root, directory)) {
    manifests.push(...listManifests(directory, 0));
    if (path.relative(root, directory) === '') break;
    directory = path.dirname(directory);
  }
  return manifests;
}

/** Check the selected directory only; never discover sibling projects to infer intent. */
export function hasRootLifecycleManifest(root: string): boolean {
  return listManifests(root, 0).length > 0;
}

/**
 * Early agent kits emitted a second, empty runtime manifest at the project
 * root in addition to the real manifest under agents/primary. That shell has
 * no executable code or dependencies, but treating it as a lifecycle unit
 * causes duplicate restore/build commands in upgraded workspaces.
 *
 * Only suppress the exact Workspai-generated legacy shape. A user-authored or
 * subsequently expanded root manifest remains a first-class lifecycle unit.
 */
function isLegacyAgentKitShellManifest(projectRoot: string, manifest: string): boolean {
  if (path.dirname(manifest) !== projectRoot) return false;

  let metadata: Record<string, unknown>;
  let contents: string;
  try {
    metadata = JSON.parse(
      fs.readFileSync(path.join(projectRoot, '.workspai', 'project.json'), 'utf8')
    ) as Record<string, unknown>;
    contents = fs.readFileSync(manifest, 'utf8').replace(/\r\n/g, '\n').trim();
  } catch {
    return false;
  }
  if (metadata.generated_by !== 'workspai') return false;

  const kit = String(metadata.kit ?? metadata.kit_name ?? '');
  if (kit === 'agent.microsoft.python' && path.basename(manifest) === 'pyproject.toml') {
    const name = typeof metadata.name === 'string' ? metadata.name : '';
    const legacy = [
      '[project]',
      `name = ${JSON.stringify(name)}`,
      'version = "0.1.0"',
      'requires-python = ">=3.10"',
      'dependencies = []',
      '',
      '[tool.uv]',
      'package = false',
    ].join('\n');
    return (
      name.length > 0 &&
      contents === legacy &&
      fs.existsSync(path.join(projectRoot, 'agents', 'primary', 'pyproject.toml'))
    );
  }

  if (kit === 'agent.microsoft.dotnet' && /\.(?:cs|fs|vb)proj$/iu.test(manifest)) {
    const legacy = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      '    <TargetFramework>net8.0</TargetFramework>',
      '    <ImplicitUsings>enable</ImplicitUsings>',
      '    <Nullable>enable</Nullable>',
      '  </PropertyGroup>',
      '</Project>',
    ].join('\n');
    return (
      contents === legacy &&
      fs.existsSync(path.join(projectRoot, 'agents', 'primary', 'Primary.csproj'))
    );
  }

  return false;
}

/**
 * Test repositories frequently embed runtime fixtures that describe the input
 * under test, not executable lifecycle units. Treating each nested fixture as
 * a real project creates unsafe install plans and overwhelms project-level
 * orchestration with false positives.
 */
function isNestedTestFixtureManifest(projectRoot: string, manifest: string): boolean {
  const segments = portableRelative(projectRoot, manifest).toLowerCase().split('/');
  const testIndex = segments.findIndex((segment) =>
    [
      'test',
      'tests',
      'spec',
      'specs',
      'e2e',
      'integration',
      'integration-tests',
      'eval',
      'evals',
      'bench',
      'benchmark',
      'benchmarks',
      'benchmark-app',
      'benchmark-apps',
    ].includes(segment)
  );
  if (testIndex < 0) return false;
  // A direct tests manifest may be the actual test harness. Anything nested
  // below that boundary is overwhelmingly fixture input.
  return segments.length - testIndex > 2;
}

function declaredDotnetTestProject(contents: string): boolean | undefined {
  const xml = contents.replace(/<!--[^]*?-->/g, '');
  if (/<IsTestProject>\s*false\s*<\/IsTestProject>/i.test(xml)) return false;
  if (
    /<IsTestProject>\s*true\s*<\/IsTestProject>/i.test(xml) ||
    /<PackageReference\s+Include=["']Microsoft\.NET\.Test\.Sdk["']/i.test(xml)
  )
    return true;
  return undefined;
}

function isTargetedDotnetTestProject(
  projectRoot: string,
  manifest: string,
  contents: string
): boolean {
  if (!/\.(?:cs|fs|vb)proj$/i.test(manifest)) return false;
  const segments = portableRelative(projectRoot, manifest).toLowerCase().split('/');
  if (
    segments.some((part) =>
      ['fixture', 'fixtures', '__fixtures__', '__testfixtures__', 'testdata', 'test-data'].includes(
        part
      )
    )
  )
    return false;
  const declared = declaredDotnetTestProject(contents);
  if (declared !== undefined) return declared;

  // MSBuild automatically imports the closest Directory.Build.props. Reads
  // stay inside the selected project and never evaluate arbitrary imports.
  let directory = path.dirname(manifest);
  while (isInsideProject(projectRoot, directory)) {
    const props = path.join(directory, 'Directory.Build.props');
    try {
      fs.lstatSync(props);
      const verified = scopedProjectPath(projectRoot, portableRelative(projectRoot, props));
      if (!verified || !fs.statSync(verified).isFile()) return false;
      return declaredDotnetTestProject(fs.readFileSync(verified, 'utf8')) === true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    if (path.relative(projectRoot, directory) === '') break;
    directory = path.dirname(directory);
  }
  return false;
}

function hasNodeLifecycleEvidence(manifest: string, includeTaskScripts: boolean): boolean {
  if (path.basename(manifest) !== 'package.json') return true;
  try {
    const root = path.dirname(manifest);
    const payload = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Record<string, unknown>;
    const populatedObject = (key: string): boolean => {
      const value = payload[key];
      return Boolean(value && typeof value === 'object' && Object.keys(value).length > 0);
    };
    const scripts =
      payload.scripts && typeof payload.scripts === 'object'
        ? (payload.scripts as Record<string, unknown>)
        : {};
    return (
      ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(
        populatedObject
      ) ||
      ['preinstall', 'install', 'postinstall', 'prepare', 'init', 'test', 'build', 'start'].some(
        (name) => typeof scripts[name] === 'string'
      ) ||
      (includeTaskScripts &&
        Object.values(scripts).some(
          (script) => typeof script === 'string' && script.trim() !== ''
        )) ||
      ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].some((name) =>
        fs.existsSync(path.join(root, name))
      ) ||
      workspacePatternsFromPackageJson(manifest).length > 0 ||
      fs.existsSync(path.join(root, 'pnpm-workspace.yaml'))
    );
  } catch {
    return true;
  }
}

/**
 * A Gradle settings file defines a single multi-project build boundary. Nested
 * build.gradle files inside that boundary are subprojects executed by the root
 * wrapper, not hundreds of independent lifecycle roots. Keeping them as units
 * duplicates work, bypasses the wrapper, and can make fleet plans unsafe.
 */
function isNestedGradleSubproject(projectRoot: string, manifest: string): boolean {
  const name = path.basename(manifest);
  if (name !== 'build.gradle' && name !== 'build.gradle.kts') return false;
  if (path.dirname(manifest) === projectRoot) return false;
  return (
    fs.existsSync(path.join(projectRoot, 'settings.gradle')) ||
    fs.existsSync(path.join(projectRoot, 'settings.gradle.kts'))
  );
}

/**
 * CMake commonly composes nested CMakeLists files through add_subdirectory.
 * Those children share the parent's configure/build directory and must not be
 * executed as independent lifecycle roots. Keep unrelated nested CMake
 * projects independent unless an ancestor explicitly claims them.
 */
function isOwnedCmakeSubproject(projectRoot: string, manifest: string): boolean {
  if (path.basename(manifest) !== 'CMakeLists.txt') return false;
  const childRoot = path.dirname(manifest);
  let ancestor = path.dirname(childRoot);
  while (ancestor.startsWith(`${projectRoot}${path.sep}`) || ancestor === projectRoot) {
    const parentManifest = path.join(ancestor, 'CMakeLists.txt');
    if (fs.existsSync(parentManifest)) {
      try {
        const contents = fs.readFileSync(parentManifest, 'utf8');
        for (const match of contents.matchAll(/add_subdirectory\s*\(\s*["']?([^\s)"']+)/giu)) {
          const declaredChild = match[1];
          if (declaredChild && path.resolve(ancestor, declaredChild) === childRoot) return true;
        }
      } catch {
        // An unreadable parent cannot safely claim ownership of the child.
      }
    }
    if (ancestor === projectRoot) break;
    ancestor = path.dirname(ancestor);
  }
  return false;
}

function quotedArrayValues(contents: string, key: string): string[] {
  const match = contents.match(new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm'));
  if (!match?.[1]) return [];
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1] ?? '');
}

function cargoWorkspaceBoundaries(manifests: string[]): WorkspaceBoundary[] {
  return manifests
    .filter((manifest) => path.basename(manifest) === 'Cargo.toml')
    .map((manifest) => {
      try {
        const contents = fs.readFileSync(manifest, 'utf8');
        if (!/^\s*\[workspace\]\s*$/m.test(contents)) return null;
        return {
          root: path.dirname(manifest),
          patterns: quotedArrayValues(contents, 'members'),
          exclusions: quotedArrayValues(contents, 'exclude'),
        };
      } catch {
        return null;
      }
    })
    .filter((boundary): boundary is WorkspaceBoundary => Boolean(boundary?.patterns.length));
}

function isOwnedWorkspaceMember(
  manifest: string,
  boundaries: WorkspaceBoundary[],
  manifestName: string
): boolean {
  if (path.basename(manifest) !== manifestName) return false;
  const directory = path.dirname(manifest);
  return boundaries.some(
    (boundary) => boundary.root !== directory && boundaryOwnsDirectory(boundary, directory)
  );
}

function quoteLifecycleToken(token: string): string {
  if (/^[A-Za-z0-9_./:@%+,=\\-]+$/.test(token)) {
    return token;
  }
  return `"${token.replace(/(["\\])/g, '\\$1')}"`;
}

function formatArgvSequence(steps: PolyglotLifecycleArgvStep[]): string {
  return steps
    .map((step) =>
      [quoteLifecycleToken(step.executable), ...step.args.map(quoteLifecycleToken)].join(' ')
    )
    .join(' && ');
}

function stage(
  name: PolyglotLifecycleStage['stage'],
  command: string,
  confidence: PolyglotLifecycleStage['confidence'] = 'high',
  argvSequence?: PolyglotLifecycleArgvStep[]
): PolyglotLifecycleStage {
  return {
    stage: name,
    command,
    confidence,
    preflight: 'executable-and-inputs',
    ...(argvSequence && argvSequence.length > 0 ? { argvSequence } : {}),
  };
}

/** Only install a declared validation extra; never invent a pytest dependency. */
function pythonValidationExtra(root: string, contents: string): string | null {
  const sections = contents.matchAll(
    /^\[(project\.optional-dependencies|tool\.setuptools\.dynamic\.optional-dependencies)\]\s*\n([\s\S]*?)(?=^\[|$(?![\s\S]))/gm
  );
  for (const [, section, body] of sections) {
    for (const name of ['test', 'tests', 'testing', 'dev', 'development']) {
      const value = body.match(
        new RegExp(`^${name}\\s*=\\s*(\\[[\\s\\S]*?\\]|\\{[^}]*\\})`, 'm')
      )?.[1];
      if (!value) continue;
      if (
        section === 'project.optional-dependencies' &&
        /["']pytest(?:\[|[<>=~!]|["'])/i.test(value)
      )
        return name;
      if (section.startsWith('tool.setuptools')) {
        const files = [...value.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
        for (const file of files) {
          const candidate = path.resolve(root, file);
          if (!fs.existsSync(candidate)) continue;
          const relative = path.relative(fs.realpathSync(root), fs.realpathSync(candidate));
          if (
            relative === '..' ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
          )
            continue;
          if (
            fs.statSync(candidate).isFile() &&
            fs.statSync(candidate).size < 1024 * 1024 &&
            /^\s*pytest(?:\[|\s|[<>=~!]|$)/im.test(fs.readFileSync(candidate, 'utf8'))
          )
            return name;
        }
      }
    }
  }
  return null;
}

function pythonLifecycleStages(input: {
  projectRoot: string;
  unitRoot: string;
  contents: string;
  poetryManaged: boolean;
}): PolyglotLifecycleStage[] {
  const { unitRoot, contents, poetryManaged } = input;
  const resolution = resolvePythonLifecycleInterpreter({
    unitRoot,
    projectRoot: input.projectRoot,
  });
  const hasStartScript =
    hasTomlScript(contents, 'tool.poetry.scripts', 'start') ||
    hasTomlScript(contents, 'project.scripts', 'start');
  const hasMainModule = fs.existsSync(path.join(unitRoot, 'main.py'));
  const requiresUvLock =
    /^\s*\[tool\.workspai\]\s*$[\s\S]*?^\s*lifecycle-lock-tool\s*=\s*["']uv["']\s*$/m.test(
      contents
    );
  const venvPythonPath = getVenvPythonPath(resolution.venvPath);
  const displayVenvPython = portablePathFrom(unitRoot, venvPythonPath);
  const argvVenvPython = argvPathFrom(unitRoot, venvPythonPath);
  const displayPython = poetryManaged ? getDefaultPythonCommand() : displayVenvPython;
  const testCommand = pythonTestCommand(unitRoot, contents, poetryManaged, displayPython);

  if (poetryManaged) {
    return [
      stage('init', 'poetry install'),
      ...(testCommand ? [stage('test', testCommand)] : []),
      ...(hasMainModule
        ? [stage('build', `${displayPython} -m compileall .`)]
        : /\[build-system\]/.test(contents)
          ? [stage('build', 'poetry build', 'medium')]
          : []),
      ...(hasMainModule
        ? [stage('start', `${displayPython} main.py`)]
        : hasStartScript
          ? [stage('start', 'poetry run start', 'medium')]
          : []),
    ];
  }

  const venvDir = argvPathFrom(unitRoot, resolution.venvPath);
  const pipAvailable =
    resolution.pipAvailable || fs.existsSync(getVenvPipPath(resolution.venvPath));
  const initSteps: PolyglotLifecycleArgvStep[] = [];
  if (!resolution.venvExists) {
    initSteps.push({
      executable: getDefaultPythonCommand(),
      args: ['-m', 'venv', venvDir],
    });
  }
  if (!resolution.venvExists || !pipAvailable) {
    initSteps.push({
      executable: argvVenvPython,
      args: ['-m', 'ensurepip', '--upgrade'],
    });
  }
  const validationExtra = pythonValidationExtra(unitRoot, contents);
  initSteps.push({
    executable: argvVenvPython,
    args: ['-m', 'pip', 'install', '-e', validationExtra ? `.[${validationExtra}]` : '.'],
  });
  if (requiresUvLock) {
    initSteps.push({
      executable: 'uv',
      args: ['lock'],
    });
  }

  const pytestOwned = Boolean(
    testCommand && (testCommand.includes(' -m pytest') || testCommand.includes('pytest'))
  );

  return [
    stage('init', formatArgvSequence(initSteps), 'high', initSteps),
    ...(testCommand
      ? [
          stage('test', testCommand, 'high', [
            {
              executable: argvVenvPython,
              args: pytestOwned ? ['-m', 'pytest'] : ['-m', 'unittest', 'discover', '-s', 'tests'],
            },
          ]),
        ]
      : []),
    ...(hasMainModule
      ? [
          stage('build', `${displayVenvPython} -m compileall .`, 'high', [
            { executable: argvVenvPython, args: ['-m', 'compileall', '.'] },
          ]),
        ]
      : /\[build-system\]/.test(contents)
        ? [
            stage('build', `${displayVenvPython} -m build`, 'medium', [
              { executable: argvVenvPython, args: ['-m', 'build'] },
            ]),
          ]
        : []),
    ...(hasMainModule
      ? [
          stage('start', `${displayVenvPython} main.py`, 'high', [
            { executable: argvVenvPython, args: ['main.py'] },
          ]),
        ]
      : hasStartScript
        ? [stage('start', 'start', 'medium')]
        : []),
  ];
}

function nodeStages(
  contents: string,
  runner: NodePackageManager,
  workspaceOwned: boolean
): PolyglotLifecycleStage[] {
  let scripts: Record<string, unknown> = {};
  try {
    const payload = JSON.parse(contents) as { scripts?: unknown };
    if (payload.scripts && typeof payload.scripts === 'object' && !Array.isArray(payload.scripts)) {
      scripts = payload.scripts as Record<string, unknown>;
    }
  } catch {
    // The install stage remains usable for a malformed scripts object.
  }
  const run = (name: string): string => `${runner} run ${name}`;
  return [
    // Workspace dependency installation belongs to the owning root. A targeted
    // member view must not recommend an independent install or lockfile.
    ...(!workspaceOwned ? [stage('init', `${runner} install`)] : []),
    ...(typeof scripts.test === 'string' && nodeTestNotice(scripts.test) === undefined
      ? [stage('test', run('test'))]
      : []),
    ...(typeof scripts.build === 'string' ? [stage('build', run('build'))] : []),
    ...(typeof scripts.start === 'string' ? [stage('start', run('start'))] : []),
  ];
}

export function parseDenoLifecycleTasks(contents: string): Record<string, string> {
  try {
    const errors: ParseError[] = [];
    const payload: { tasks?: unknown } | null = parse(contents, errors, {
      allowTrailingComma: true,
    });
    if (errors.length || !payload || !Object.hasOwn(payload, 'tasks')) return {};
    const { tasks } = payload;
    if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) return {};
    return Object.fromEntries(
      Object.entries(tasks).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    );
  } catch {
    return {};
  }
}

function pythonTestCommand(
  root: string,
  contents: string,
  poetryManaged: boolean,
  python: string
): string | null {
  const hasTests = fs.existsSync(path.join(root, 'tests'));
  const requirementsDeclarePytest = [
    'requirements.txt',
    'requirements-dev.txt',
    'requirements-test.txt',
  ].some((name) => {
    try {
      return /^\s*pytest(?:\[|\s|[<>=~!])/im.test(fs.readFileSync(path.join(root, name), 'utf8'));
    } catch {
      return false;
    }
  });
  const pytestBacked =
    /\[tool\.pytest(?:\.|\])/i.test(contents) ||
    /["']pytest(?:\[|[<>=~!]|["'])/i.test(contents) ||
    fs.existsSync(path.join(root, 'pytest.ini')) ||
    fs.existsSync(path.join(root, 'conftest.py')) ||
    requirementsDeclarePytest;
  if (pytestBacked) return poetryManaged ? 'poetry run pytest' : `${python} -m pytest`;
  if (!hasTests) return null;
  return poetryManaged
    ? 'poetry run python -m unittest discover -s tests'
    : `${python} -m unittest discover -s tests`;
}

function manifestUnit(
  projectRoot: string,
  manifest: string,
  nodeWorkspaceOwner: WorkspaceBoundary | undefined,
  targeted: boolean
): PolyglotRuntimeUnit | null {
  const name = path.basename(manifest);
  const root = path.dirname(manifest);
  const relativeRoot = portableRelative(projectRoot, root);
  const relativeManifest = portableRelative(projectRoot, manifest);
  const segments = relativeManifest.toLowerCase().split('/');
  const role: PolyglotRuntimeUnit['role'] = segments.some((segment) =>
    [
      'example',
      'examples',
      'sample',
      'samples',
      'worked',
      'eval',
      'evals',
      'bench',
      'benchmark',
      'benchmarks',
      'benchmark-app',
      'benchmark-apps',
    ].includes(segment)
  )
    ? 'example'
    : segments.some((segment) =>
          ['test', 'tests', 'e2e', 'integration', 'integration-tests'].includes(segment)
        )
      ? 'test'
      : segments.some((segment) =>
            ['script', 'scripts', 'tool', 'tools', 'tooling'].includes(segment)
          )
        ? 'tooling'
        : 'production';
  let contents = '';
  try {
    contents = fs.readFileSync(manifest, 'utf8');
  } catch {
    return null;
  }
  if (
    isNestedTestFixtureManifest(projectRoot, manifest) &&
    (!targeted || role !== 'test' || !isTargetedDotnetTestProject(projectRoot, manifest, contents))
  )
    return null;
  let runtime: PolyglotRuntimeUnit['runtime'];
  let ecosystem: PolyglotRuntimeUnit['ecosystem'];
  let stages: PolyglotLifecycleStage[];
  let nodeRunner: NodePackageManager | undefined;
  if (name === 'package.json') {
    nodeRunner = detectNodePackageManager(nodeWorkspaceOwner?.root ?? root);
    runtime = nodeRunner === 'bun' ? 'bun' : 'node';
    ecosystem = nodeRunner === 'bun' ? 'bun' : 'npm';
    stages = nodeStages(contents, nodeRunner, nodeWorkspaceOwner !== undefined);
  } else if (name === 'deno.json' || name === 'deno.jsonc') {
    runtime = 'deno';
    ecosystem = 'deno';
    const tasks = parseDenoLifecycleTasks(contents);
    stages = [
      ...(typeof tasks.test === 'string'
        ? [stage('test', 'deno task test')]
        : [stage('test', 'deno test', 'medium')]),
      ...(typeof tasks.build === 'string' ? [stage('build', 'deno task build')] : []),
      ...(typeof tasks.start === 'string'
        ? [stage('start', 'deno task start')]
        : typeof tasks.dev === 'string'
          ? [stage('start', 'deno task dev', 'medium')]
          : []),
    ];
  } else if (name === 'pyproject.toml') {
    runtime = 'python';
    ecosystem = 'python';
    const poetryManaged = /^\s*\[tool\.poetry\]\s*$/m.test(contents);
    stages = pythonLifecycleStages({
      projectRoot,
      unitRoot: root,
      contents,
      poetryManaged,
    });
  } else if (name === 'go.mod') {
    runtime = 'go';
    ecosystem = 'go';
    const mainPackage = goMainPackage(root);
    stages = [
      stage('init', 'go mod download'),
      stage('test', 'go test ./...'),
      stage('build', 'go build ./...'),
      ...(mainPackage
        ? [stage('start', mainPackage === '.' ? 'go run .' : `go run ./${mainPackage}`)]
        : []),
    ];
  } else if (name === 'Cargo.toml') {
    runtime = 'rust';
    ecosystem = 'cargo';
    stages = [
      stage('init', 'cargo fetch'),
      stage('test', 'cargo test'),
      stage('build', 'cargo build'),
      ...(fs.existsSync(path.join(root, 'src', 'main.rs')) ? [stage('start', 'cargo run')] : []),
    ];
  } else if (name === 'pom.xml') {
    runtime = 'java';
    ecosystem = 'maven';
    const runner = fs.existsSync(path.join(root, 'mvnw')) ? './mvnw' : 'mvn';
    stages = [
      stage('init', `${runner} dependency:go-offline`),
      stage('test', `${runner} test`),
      stage('build', `${runner} package`),
    ];
  } else if (name === 'build.gradle' || name === 'build.gradle.kts') {
    runtime = /(?:kotlin|org\.jetbrains\.kotlin)/i.test(contents) ? 'kotlin' : 'java';
    ecosystem = 'gradle';
    const runner = fs.existsSync(path.join(root, 'gradlew')) ? './gradlew' : 'gradle';
    stages = [
      stage('init', `${runner} dependencies`),
      stage('test', `${runner} test`),
      stage('build', `${runner} build`),
    ];
  } else if (name === 'build.sbt') {
    runtime = 'scala';
    ecosystem = 'sbt';
    stages = [
      stage('init', 'sbt update'),
      stage('test', 'sbt test'),
      stage('build', 'sbt compile'),
    ];
  } else if (name === 'deps.edn') {
    runtime = 'clojure';
    ecosystem = 'clojure-cli';
    stages = [
      stage('init', 'clojure -P'),
      ...(/:test\b/.test(contents) ? [stage('test', 'clojure -X:test', 'medium')] : []),
    ];
  } else if (/\.(?:cs|fs|vb)proj$/i.test(name)) {
    runtime = 'dotnet';
    ecosystem = 'nuget';
    const testProject = declaredDotnetTestProject(contents) ?? role === 'test';
    const projectArg = /^[-@]/u.test(name) ? `./${name}` : name;
    const projectStage = (kind: PolyglotLifecycleStage['stage'], ...args: string[]) => {
      const argv = [{ executable: 'dotnet', args: [...args, projectArg] }];
      return stage(kind, formatArgvSequence(argv), 'high', argv);
    };
    stages = [
      projectStage('init', 'restore'),
      ...(testProject ? [projectStage('test', 'test')] : []),
      projectStage('build', 'build'),
      ...(!testProject &&
      (/<Project\s+Sdk=["']Microsoft\.NET\.Sdk\.Web["']/i.test(contents) ||
        /<OutputType>\s*(?:Exe|WinExe)\s*<\/OutputType>/i.test(contents))
        ? [projectStage('start', 'run', '--project')]
        : []),
    ];
  } else if (name === 'composer.json') {
    runtime = 'php';
    ecosystem = 'composer';
    let scripts: Record<string, unknown> = {};
    try {
      const payload = JSON.parse(contents) as { scripts?: unknown };
      if (
        payload.scripts &&
        typeof payload.scripts === 'object' &&
        !Array.isArray(payload.scripts)
      ) {
        scripts = payload.scripts as Record<string, unknown>;
      }
    } catch {
      // Composer install remains an evidence-backed stage for malformed script metadata.
    }
    stages = [
      stage('init', 'composer install'),
      ...(typeof scripts.test !== 'undefined'
        ? [stage('test', 'composer test')]
        : fs.existsSync(path.join(root, 'vendor', 'bin', 'phpunit')) ||
            fs.existsSync(path.join(root, 'phpunit.xml')) ||
            fs.existsSync(path.join(root, 'phpunit.xml.dist'))
          ? [stage('test', 'vendor/bin/phpunit', 'medium')]
          : []),
      ...(typeof scripts.build !== 'undefined' ? [stage('build', 'composer build')] : []),
      ...(typeof scripts.start !== 'undefined' ? [stage('start', 'composer start')] : []),
    ];
  } else if (name === 'Gemfile') {
    runtime = 'ruby';
    ecosystem = 'bundler';
    const railsExecutable = fs.existsSync(path.join(root, 'bin', 'rails'));
    const rails = railsExecutable || /\bgem\s+['\"]rails['\"]/.test(contents);
    const rspec =
      fs.existsSync(path.join(root, 'spec')) || /\bgem\s+['\"]rspec(?:-rails)?['\"]/.test(contents);
    const railsTests = fs.existsSync(path.join(root, 'test'));
    stages = [
      stage('init', 'bundle install'),
      ...(railsTests && rails
        ? [stage('test', 'bundle exec rails test')]
        : rspec
          ? [stage('test', 'bundle exec rspec')]
          : fs.existsSync(path.join(root, 'Rakefile'))
            ? [stage('test', 'bundle exec rake test', 'medium')]
            : []),
      ...(railsExecutable ? [stage('start', 'bundle exec rails server')] : []),
    ];
  } else if (name === 'mix.exs') {
    runtime = 'elixir';
    ecosystem = 'mix';
    stages = [
      stage('init', 'mix deps.get'),
      stage('test', 'mix test'),
      stage('build', 'mix compile'),
      ...(/(?:phoenix|phx\.server)/i.test(contents) ? [stage('start', 'mix phx.server')] : []),
    ];
  } else if (name === 'CMakeLists.txt') {
    runtime = /(?:\bcxx\b|\bcplusplus\b|\bc\+\+\b)/iu.test(contents) ? 'cpp' : 'c';
    ecosystem = 'cmake';
    stages = [
      stage('init', 'cmake -S . -B build'),
      stage('test', 'ctest --test-dir build --output-on-failure', 'medium'),
      stage('build', 'cmake --build build'),
    ];
  } else if (name === 'meson.build') {
    runtime = /(?:cpp|c\+\+)/iu.test(contents) ? 'cpp' : 'c';
    ecosystem = 'meson';
    stages = [
      stage('init', 'meson setup build'),
      stage('test', 'meson test -C build', 'medium'),
      stage('build', 'meson compile -C build'),
    ];
  } else {
    return null;
  }
  return {
    // Keep the runtime-unit identity canonical: `root` already carries the
    // project-relative directory, so appending the full project-relative
    // manifest duplicated every nested path (for example
    // `rust:native/rust:native/rust/Cargo.toml`). The basename is sufficient
    // within the runtime/root boundary and remains stable across linked and
    // snapshotted workspace layouts.
    id: `${runtime}:${relativeRoot}:${path.basename(relativeManifest)}`,
    runtime,
    ecosystem,
    role,
    root: relativeRoot,
    manifest: relativeManifest,
    stages,
    ...(nodeWorkspaceOwner && nodeRunner
      ? {
          workspaceOwner: {
            root: portableRelative(projectRoot, nodeWorkspaceOwner.root),
            manifest: portableRelative(
              projectRoot,
              path.join(nodeWorkspaceOwner.root, 'package.json')
            ),
            packageManager: nodeRunner,
          },
        }
      : {}),
  };
}

export function buildPolyglotLifecyclePlan(
  projectPath: string,
  options: {
    maxDepth?: number;
    includeExamples?: boolean;
    includeWorkspaceMembers?: boolean;
    taskContext?: { canonicalSourcePath?: string };
  } = {}
): PolyglotLifecyclePlan {
  const projectRoot = path.resolve(projectPath);
  const manifests = options.taskContext?.canonicalSourcePath
    ? listAncestorManifests(projectRoot, options.taskContext.canonicalSourcePath)
    : listManifests(projectRoot, Math.max(0, Math.min(options.maxDepth ?? 4, 12)));
  const nodeBoundaries = nodeWorkspaceBoundaries(manifests);
  const cargoBoundaries = cargoWorkspaceBoundaries(manifests);
  const units = manifests
    .filter((manifest) => !isLegacyAgentKitShellManifest(projectRoot, manifest))
    .filter((manifest) => !isNestedGradleSubproject(projectRoot, manifest))
    .filter((manifest) => !isOwnedCmakeSubproject(projectRoot, manifest))
    .filter((manifest) => hasNodeLifecycleEvidence(manifest, options.taskContext !== undefined))
    .filter(
      (manifest) =>
        options.includeWorkspaceMembers === true ||
        !isOwnedWorkspaceMember(manifest, nodeBoundaries, 'package.json')
    )
    .filter(
      (manifest) =>
        options.includeWorkspaceMembers === true ||
        !isOwnedWorkspaceMember(manifest, cargoBoundaries, 'Cargo.toml')
    )
    .map((manifest) => {
      const owner =
        path.basename(manifest) === 'package.json'
          ? findNodeWorkspaceOwner(nodeBoundaries, path.dirname(manifest))
          : undefined;
      return manifestUnit(
        projectRoot,
        manifest,
        owner,
        Boolean(options.taskContext?.canonicalSourcePath)
      );
    })
    .filter((unit): unit is PolyglotRuntimeUnit => Boolean(unit))
    .filter((unit) => options.includeExamples === true || unit.role !== 'example')
    .sort(
      (left, right) =>
        left.runtime.localeCompare(right.runtime) ||
        left.root.localeCompare(right.root) ||
        left.manifest.localeCompare(right.manifest)
    );
  const runtimes = [...new Set(units.map((unit) => unit.runtime))].sort();
  return {
    schemaVersion: POLYGLOT_LIFECYCLE_PLAN_SCHEMA_VERSION,
    projectRoot: '.',
    polyglot: runtimes.length > 1,
    runtimes,
    units,
    ...(options.taskContext &&
    !options.taskContext.canonicalSourcePath &&
    (nodeBoundaries.length || cargoBoundaries.length)
      ? { taskPathRequired: true }
      : {}),
  };
}
