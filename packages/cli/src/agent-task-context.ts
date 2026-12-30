import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hasRootLifecycleManifest } from './polyglot-lifecycle-plan.js';
import { findContainingGitRoot } from './utils/git-worktree.js';
import { normalizeRegistryPath } from './utils/registry-path.js';
import { isFilesystemReadDenied } from './utils/filesystem-read-errors.js';
import { taskContextRetry } from './agent-task-recovery.js';
import { MAX_AGENT_TASK_BYTES } from './agent-task-input.js';
import type { AgentTaskRecovery, AgentTaskRequest } from './agent-task-recovery.js';
import {
  requiresWorkspaceMemberSelection,
  workspaceProjectCandidates,
  type WorkspaceProjectCandidate,
} from './agent-project-selection.js';
import {
  buildAgentTaskRoute,
  buildRouteRefusal,
  DEFAULT_AGENT_TASK_ROUTE_MAX_BYTES,
  type AgentTaskRouteResult,
} from './agent-task-route.js';
import {
  AGENT_CONTINUATION_GUIDANCE,
  AGENT_VERIFICATION_GUIDANCE,
} from './agent-output-guidance.js';

import { buildAgentBootstrapView, MAX_AGENT_BOOTSTRAP_BYTES } from './agent-bootstrap-view.js';
import {
  buildProjectLifecycleContext,
  MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES,
} from './project-lifecycle-context.js';
import { parseProjectCheckRequest, requestedProjectChecks } from './project-check-declarations.js';
import { parseAgentTaskHints, type AgentTaskHints } from './agent-task-hints.js';
import type { BrowserObservation } from './project-task-validation.js';
import {
  buildAgentBootstrapReceipt,
  normalizeAgentEntryHost,
  PROJECT_AGENT_ENTRY_RELATIVE_PATH,
} from './project-agent-entry.js';
import {
  ProjectWorkspaceResolutionError,
  resolveProjectWorkspaceSync,
} from './project-workspace-link.js';
import type {
  ProjectWorkspaceResolutionErrorCode,
  ProjectWorkspaceResolutionSource,
} from './project-workspace-link.js';
import { resolveManagedDefaultImportWorkspacePath } from './utils/workspace-paths.js';
import { assertJsonSchemaContract } from './utils/json-schema-contract.js';
import {
  isAgentTaskGraphRefreshEligible,
  projectSourceGraphAfterPeerDrift,
  readWorkspaceKnowledgeGraphSnapshot,
} from './workspace-knowledge-graph-snapshot.js';
import type { WorkspaceKnowledgeGraphSnapshotResult } from './workspace-knowledge-graph-snapshot.js';
import type { WorkspaceGraphInputValidation } from './workspace-knowledge-graph.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import {
  buildWorkspaceGraphSearchView,
  MAX_GRAPH_SEARCH_BYTES,
} from './workspace-graph-search-view.js';
import type {
  WorkspaceGraphSearchBudgetFailure,
  WorkspaceGraphSearchView,
} from './workspace-graph-search-view.js';
import type { AgentBootstrapBudgetFailure, AgentBootstrapView } from './agent-bootstrap-view.js';
import type {
  ProjectLifecycleContext,
  ProjectLifecycleContextFailure,
} from './project-lifecycle-context.js';
import { buildTaskOperationalSkill } from './workspace-operational-skills.js';
import { hasProjectBoundaryMarker, scopedProjectPath } from './utils/scoped-project-path.js';

export const AGENT_TASK_CONTEXT_SCHEMA_VERSION = 'workspai.agent-task-context.v1' as const;
export const DEFAULT_AGENT_TASK_CONTEXT_MAX_BYTES = 32 * 1024;
export const MAX_AGENT_TASK_CONTEXT_MAX_BYTES = 128 * 1024;

type ContextUnavailable = {
  status: 'unavailable';
  reason: string;
  nextAction: string;
  userAction?:
    | {
        kind: 'request-project-graph-access';
        status: 'requires-consent' | 'workspace-choice-unverified';
        managedDefaultOption: '--workspace-default';
        explicitWorkspaceOption: '--workspace';
        message: string;
      }
    | {
        kind: 'request-filesystem-read';
        status: 'requires-consent';
        target: 'project-workspace-evidence';
        retry: 'same-command';
        message: string;
      };
  inputValidation?: WorkspaceGraphInputValidation;
};

export type AgentTaskWorkspaceResolution =
  | {
      status: 'resolved';
      source: ProjectWorkspaceResolutionSource;
      managedDefault: boolean;
    }
  | { status: 'unmanaged'; source: 'none'; managedDefault: false }
  | {
      status: 'blocked';
      source: 'none';
      managedDefault: false;
      reason:
        | Exclude<ProjectWorkspaceResolutionErrorCode, 'project.workspace.unlinked'>
        | 'resolution-failed';
    };

export type AgentTaskContext = {
  schemaVersion: typeof AGENT_TASK_CONTEXT_SCHEMA_VERSION;
  status: 'ready' | 'partial';
  task: { text: string; use: 'retrieval-query'; authority: 'user-request' };
  scope: {
    project: string;
    projectPath: string;
    workspace: string | null;
    binding: 'canonical-project-member' | 'not-workspai-managed' | 'resolution-blocked';
    workspaceResolution: AgentTaskWorkspaceResolution;
  };
  selection: {
    source: 'explicit-project' | 'working-directory';
    verifiedBy: 'canonical-membership' | 'root-evidence' | 'explicit-directory';
  };
  grounding: AgentBootstrapView | AgentBootstrapBudgetFailure | ContextUnavailable;
  graph: WorkspaceGraphSearchView | WorkspaceGraphSearchBudgetFailure | ContextUnavailable;
  lifecycle: ProjectLifecycleContext | ProjectLifecycleContextFailure;
  skill: ReturnType<typeof buildTaskOperationalSkill>;
  execution: {
    cwdBase: 'canonical-project-root';
    sourceReadsChangeCwd: false;
    workspaceLocator: {
      prefix: 'workspace:';
      base: 'canonical-workspace-root';
      resolveCommand: 'workspai project workspace status --json';
      resolveCommandCwd: '.';
      pathField: 'workspacePath';
    } | null;
  };
  delivery?: {
    status: 'prepared';
    hostLoading: 'not-observed';
    modelCompliance: 'not-observed';
  };
  operatingRules: string[];
  nextActions: string[];
  budget: { maxBytes: number; usedBytes: number; accounting: 'utf8-json-with-newline' };
  integrity: { algorithm: 'sha256'; payloadHash: string };
};

export type AgentTaskContextBudgetFailure = {
  schemaVersion: typeof AGENT_TASK_CONTEXT_SCHEMA_VERSION;
  status: 'insufficient-budget';
  budget: { maxBytes: number; requiredBytes: number; accounting: 'utf8-json-with-newline' };
  message: string;
  nextActions: string[];
  recovery: AgentTaskRecovery[];
};

export type AgentTaskContextSelectionRequired = {
  schemaVersion: typeof AGENT_TASK_CONTEXT_SCHEMA_VERSION;
  status: 'project-selection-required';
  selection: {
    reason:
      | 'workspace-root'
      | 'unverified-working-directory'
      | 'path-not-found'
      | 'nested-project-boundary';
    source: 'explicit-project' | 'working-directory';
    path?: string;
  };
  candidates?: WorkspaceProjectCandidate[];
  message: string;
  nextActions: string[];
  recovery: AgentTaskRecovery[];
};

export function agentTaskContextByteBudget(
  value?: string | number,
  view: 'full' | 'route' | 'capabilities' = 'full'
): number {
  const minimum = view === 'full' ? 8192 : 1024;
  if (value === undefined) {
    if (view === 'capabilities') return 24 * 1024;
    return view === 'route'
      ? DEFAULT_AGENT_TASK_ROUTE_MAX_BYTES
      : DEFAULT_AGENT_TASK_CONTEXT_MAX_BYTES;
  }
  if (typeof value === 'string' && !/^\d+$/u.test(value)) {
    throw new Error('--max-bytes must be an integer.');
  }
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes < minimum || bytes > MAX_AGENT_TASK_CONTEXT_MAX_BYTES) {
    throw new Error(
      `--max-bytes must be between ${minimum} and ${MAX_AGENT_TASK_CONTEXT_MAX_BYTES}.`
    );
  }
  return bytes;
}

function wireBytes(value: unknown): number {
  return Buffer.byteLength(`${JSON.stringify(value)}\n`, 'utf8');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function comparableLocalPath(value: string): string {
  let resolved = path.resolve(value);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // The resolved workspace is expected to exist, but retain a lexical fallback
    // so an inaccessible default path never becomes a fatal context error.
  }
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved;
}

function describeWorkspaceResolution(
  resolution: ReturnType<typeof resolveProjectWorkspaceSync>,
  error: ProjectWorkspaceResolutionError | null,
  unexpectedFailure: boolean
): AgentTaskWorkspaceResolution {
  if (resolution) {
    let managedDefault = false;
    try {
      managedDefault =
        comparableLocalPath(resolution.workspacePath) ===
        comparableLocalPath(resolveManagedDefaultImportWorkspacePath());
    } catch {
      // This is descriptive metadata only; resolution itself remains authoritative.
    }
    return { status: 'resolved', source: resolution.source, managedDefault };
  }
  if (!unexpectedFailure && error?.code === 'project.workspace.unlinked') {
    return { status: 'unmanaged', source: 'none', managedDefault: false };
  }
  return {
    status: 'blocked',
    source: 'none',
    managedDefault: false,
    reason:
      error?.code && error.code !== 'project.workspace.unlinked' ? error.code : 'resolution-failed',
  };
}

function safeFailureCategory(
  error: unknown
): 'permission-denied' | 'artifact-missing' | 'validation-failed' {
  if (isFilesystemReadDenied(error)) return 'permission-denied';
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT') return 'artifact-missing';
  }
  return 'validation-failed';
}

function graphReadAccessFailure(): ContextUnavailable {
  return {
    status: 'unavailable',
    reason:
      'Project Graph evidence could not be read (permission-denied); no Graph results were returned.',
    nextAction:
      'If Graph is needed, request host read permission for the existing project workspace binding, then retry the same command. Do not select another workspace or refresh evidence to recover access. Otherwise use native project tools.',
    userAction: {
      kind: 'request-filesystem-read',
      status: 'requires-consent',
      target: 'project-workspace-evidence',
      retry: 'same-command',
      message:
        'Ask once for host read access to the workspace evidence and validation inputs selected by the original command or .workspai/workspace-link.local.json. After approval retry unchanged; membership, integrity and freshness checks still apply. Never adopt, relink or switch to the default workspace to bypass denied access.',
    },
  };
}

function failureBudget(
  maxBytes: number,
  requiredBytes: number,
  request: AgentTaskRequest,
  limitedComponents: string[] = []
): AgentTaskContextBudgetFailure {
  const componentLimited = limitedComponents.length > 0;
  const canIncrease = !componentLimited && requiredBytes <= MAX_AGENT_TASK_CONTEXT_MAX_BYTES;
  const retryOption = canIncrease ? `--max-bytes ${requiredBytes}` : '--limit 1';
  const recovery: AgentTaskRecovery[] = canIncrease
    ? [taskContextRetry(request, { maxBytes: requiredBytes })]
    : limitedComponents.length === 1 && limitedComponents[0] === 'graph' && request.limit > 1
      ? [taskContextRetry(request, { limit: 1 })]
      : [
          ...(limitedComponents.includes('lifecycle') && request.path === undefined
            ? [
                {
                  kind: 'select-path' as const,
                  requiredOption: '--path' as const,
                  message:
                    'Select a verified project-relative source or manifest for the task. Do not guess a package or use a byte count as --limit.',
                },
              ]
            : []),
          {
            kind: 'native' as const,
            message:
              'Use targeted native evidence and disclose unavailable Workspai context. Increasing the packet budget alone cannot satisfy this request.',
          },
        ];
  const failure: AgentTaskContextBudgetFailure = {
    schemaVersion: AGENT_TASK_CONTEXT_SCHEMA_VERSION,
    status: 'insufficient-budget',
    budget: {
      maxBytes,
      requiredBytes,
      accounting: 'utf8-json-with-newline',
    },
    message: componentLimited
      ? 'A required component exceeds its maximum view budget; no partial task packet was emitted.'
      : 'The complete task context does not fit; no partial packet was emitted.',
    nextActions: [
      recovery[0]?.command
        ? `Use recovery[0].command from its declared cwd base with ${retryOption}. Do not change the project, task or host.`
        : recovery[0]?.kind === 'select-workspace'
          ? recovery[0].message
          : 'Follow the structured recovery action once, or continue with targeted native evidence. --limit is a match count from 1 to 12; --max-bytes is a UTF-8 byte budget.',
    ],
    recovery,
  };
  if (wireBytes(failure) > maxBytes) {
    const message = `Repeat the original request with ${retryOption}. Keep the same scope, task input and host.`;
    failure.nextActions = [message];
    failure.recovery = [{ kind: 'retry', message }];
  }
  assertJsonSchemaContract(
    failure,
    'contracts/workspace-intelligence/agent-task-context.v1.json',
    'Agent task context budget refusal'
  );
  return failure;
}

/** Include decimal-width changes in both budget fields, so one retry is sufficient. */
function requiredPacketBytes(context: AgentTaskContext, extraComponentBytes = 0): number {
  let required = wireBytes(context) + extraComponentBytes;
  while (true) {
    const measured =
      wireBytes({
        ...context,
        budget: { ...context.budget, maxBytes: required, usedBytes: required },
      }) + extraComponentBytes;
    if (measured === required) return required;
    required = measured;
  }
}

function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function validateSourcePath(selectedPath: string): void {
  if (
    !selectedPath.trim() ||
    /\p{Cc}/u.test(selectedPath) ||
    path.win32.isAbsolute(selectedPath) ||
    /^[A-Za-z]:/u.test(selectedPath)
  ) {
    throw new Error('--path must be a non-empty project-relative path.');
  }
}

function pathInsideProject(projectPath: string, selectedPath?: string): string | undefined {
  if (selectedPath === undefined) return undefined;
  const normalized = selectedPath.replaceAll('\\', '/');
  const absolute = path.resolve(projectPath, normalized);
  const relative = path.relative(projectPath, absolute);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('--path must remain inside the selected project.');
  }
  const realProjectPath = fs.realpathSync(projectPath);
  let existingAncestor = absolute;
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) break;
    existingAncestor = parent;
  }
  if (!isPathWithin(realProjectPath, fs.realpathSync(existingAncestor))) {
    throw new Error('--path must not escape the selected project through a symbolic link.');
  }
  return relative.split(path.sep).join('/') || '.';
}

/**
 * Assemble a bounded task packet from canonical Workspai identity,
 * scoped Graph evidence, and the closest manifest-derived lifecycle plan.
 * Missing Workspai metadata is disclosed and never blocks native project work.
 */
type AgentTaskContextInput = {
  projectPath: string;
  projectSelected?: boolean;
  task: string;
  taskStdin?: boolean;
  hints?: AgentTaskHints;
  forAgent?: string;
  path?: string;
  /** Explicit workspace root supplied by the user; membership is validated and no link is written. */
  canonicalWorkspacePath?: string;
  /** Require the verified host binding to survive normal workspace resolution. */
  expectedWorkspacePath?: string;
  /** Resolve only the configured managed default, after user consent, then validate membership. */
  managedDefaultWorkspace?: boolean;
  /** Explicit consent to update canonical Graph evidence for a scoped stale snapshot. */
  refreshIfStale?: boolean;
  limit?: number;
  maxBytes?: string | number;
};

type FullResult =
  AgentTaskContext | AgentTaskContextBudgetFailure | AgentTaskContextSelectionRequired;

export function buildAgentTaskContext(
  input: AgentTaskContextInput & { view: 'route' }
): Promise<AgentTaskRouteResult>;
export function buildAgentTaskContext(
  input: AgentTaskContextInput & { view?: 'full' }
): Promise<FullResult>;
export function buildAgentTaskContext(
  input: AgentTaskContextInput & { view?: 'full' | 'route' }
): Promise<FullResult | AgentTaskRouteResult>;
export async function buildAgentTaskContext(
  input: AgentTaskContextInput & { view?: 'full' | 'route' }
): Promise<FullResult | AgentTaskRouteResult> {
  if (!input.projectPath.trim()) throw new Error('--project must select an existing directory.');
  if (input.forAgent !== undefined && !input.forAgent.trim()) {
    throw new Error('--for-agent requires a host identifier.');
  }
  const forAgent = normalizeAgentEntryHost(input.forAgent);
  if (input.path !== undefined) validateSourcePath(input.path);
  const selectedProjectPath = fs.realpathSync(path.resolve(input.projectPath));
  if (!fs.statSync(selectedProjectPath).isDirectory()) {
    throw new Error('--project must select an existing directory.');
  }
  const task = input.task.trim();
  if (!task) throw new Error('--task must contain a non-empty request.');
  if (Buffer.byteLength(task, 'utf8') > MAX_AGENT_TASK_BYTES) {
    throw new Error(`--task must not exceed ${MAX_AGENT_TASK_BYTES} UTF-8 bytes.`);
  }
  if (task.includes('\u0000')) throw new Error('--task must not contain NUL characters.');
  if (
    (input.canonicalWorkspacePath !== undefined && input.managedDefaultWorkspace === true) ||
    (input.canonicalWorkspacePath !== undefined &&
      (typeof input.canonicalWorkspacePath !== 'string' ||
        !input.canonicalWorkspacePath.trim() ||
        input.canonicalWorkspacePath.length > 2000 ||
        /[\0\r\n]/.test(input.canonicalWorkspacePath) ||
        !path.isAbsolute(input.canonicalWorkspacePath)))
  ) {
    throw new Error(
      'Supply either --workspace with an absolute canonical root or --workspace-default, not both.'
    );
  }
  const hints = parseAgentTaskHints(input.hints);
  const view = input.view ?? 'full';
  const observation: BrowserObservation | undefined =
    hints?.browser === undefined
      ? view === 'route'
        ? 'if-relevant'
        : undefined
      : hints.browser
        ? 'requested'
        : 'off';
  const limit = input.limit ?? (view === 'route' ? 4 : 8);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 12) {
    throw new Error(
      '--limit must be an integer between 1 and 12 (Graph matches, not bytes). Use --max-bytes for the UTF-8 byte budget.'
    );
  }
  const maxBytes = agentTaskContextByteBudget(input.maxBytes, view);
  const selectionSource =
    input.projectSelected === false ? 'working-directory' : 'explicit-project';
  const request: AgentTaskRequest = {
    task,
    taskStdin: input.taskStdin,
    ...(hints ? { retainHints: true } : {}),
    forAgent,
    project: '.',
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.managedDefaultWorkspace
      ? { workspaceChoice: 'managed-default' as const }
      : input.canonicalWorkspacePath
        ? { workspaceChoice: 'explicit' as const }
        : {}),
    limit,
    maxBytes,
  };
  const selectionRequired = (
    reason: AgentTaskContextSelectionRequired['selection']['reason'],
    message: string,
    recovery: AgentTaskRecovery[],
    candidates?: WorkspaceProjectCandidate[]
  ): AgentTaskContextSelectionRequired | AgentTaskRouteResult => {
    if (view === 'route') {
      return buildRouteRefusal({
        status: 'project-selection-required',
        reason,
        recovery:
          reason === 'nested-project-boundary'
            ? [
                {
                  kind: 'select-project',
                  requiredOption: '--project',
                  message:
                    'Confirm the nested project is the user target. Use its verified root and a project-relative source path when known. Preserve an approved workspace choice for a registered target. Use scoped native tools for an unregistered nested repository.',
                },
              ]
            : recovery,
        maxBytes,
        candidates,
      });
    }
    const failure: AgentTaskContextSelectionRequired = {
      schemaVersion: AGENT_TASK_CONTEXT_SCHEMA_VERSION,
      status: 'project-selection-required',
      selection: {
        reason,
        source: selectionSource,
        ...(input.path === undefined ? {} : { path: input.path }),
      },
      message,
      nextActions: recovery.map((action) => action.message),
      recovery,
      ...(candidates?.length ? { candidates } : {}),
    };
    // Echoes are optional. A long or JSON-escaped path must never make a
    // refusal exceed the same wire limit as a successful response.
    if (wireBytes(failure) > maxBytes) delete failure.selection.path;
    if (wireBytes(failure) > maxBytes) {
      const instruction = 'Confirm the project root and retry with --project and a scoped --path.';
      failure.recovery = [
        { kind: 'select-project', requiredOption: '--project', message: instruction },
      ];
      failure.nextActions = [instruction];
    }
    assertJsonSchemaContract(
      failure,
      'contracts/workspace-intelligence/agent-task-context.v1.json',
      'Agent task project selection'
    );
    return failure;
  };

  let grounding: AgentTaskContext['grounding'];
  let graph: AgentTaskContext['graph'];
  let validatedRouteGraph: WorkspaceKnowledgeGraph | undefined;
  let graphSnapshotMiss:
    Extract<WorkspaceKnowledgeGraphSnapshotResult, { status: 'miss' }> | undefined;
  let canRetryScopedGraphRefresh = false;
  let projectName = path.basename(selectedProjectPath);
  let projectRelativePathForContext = '.';
  let workspaceName: string | null = null;
  let binding: AgentTaskContext['scope']['binding'] = 'not-workspai-managed';
  const nextActions: string[] = [];

  let resolution: ReturnType<typeof resolveProjectWorkspaceSync> = null;
  let resolutionError: ProjectWorkspaceResolutionError | null = null;
  let unexpectedResolutionFailure = false;
  let resolutionReadDenied = false;
  try {
    resolution = resolveProjectWorkspaceSync({
      startPath: selectedProjectPath,
      explicitWorkspacePath:
        input.canonicalWorkspacePath ??
        (input.managedDefaultWorkspace ? resolveManagedDefaultImportWorkspacePath() : undefined),
      strict: true,
      requireProjectMembership: true,
    });
  } catch (error) {
    resolutionReadDenied = isFilesystemReadDenied(error);
    if (error instanceof ProjectWorkspaceResolutionError) resolutionError = error;
    else unexpectedResolutionFailure = true;
  }
  if (
    input.expectedWorkspacePath !== undefined &&
    (!resolution?.projectPath ||
      normalizeRegistryPath(resolution.workspacePath) !==
        normalizeRegistryPath(input.expectedWorkspacePath) ||
      normalizeRegistryPath(resolution.projectPath) !== normalizeRegistryPath(selectedProjectPath))
  ) {
    throw new Error('The selected project binding changed before preparing task context.');
  }
  if (requiresWorkspaceMemberSelection(selectedProjectPath, resolution)) {
    return selectionRequired(
      'workspace-root',
      'The selected directory is a workspace root. Choose a registered member for a project task.',
      [
        {
          kind: 'select-project',
          requiredOption: '--project',
          message:
            'Match the user target to a registered member. Resolve its path from the selected workspace root and pass it with --project. For workspace-level work, use the workspace entry and commands.',
        },
      ],
      await workspaceProjectCandidates(selectedProjectPath, task)
    );
  }
  const workspaceResolution = describeWorkspaceResolution(
    resolution,
    resolutionError,
    unexpectedResolutionFailure
  );
  if (workspaceResolution.status === 'blocked') binding = 'resolution-blocked';
  const projectPath = resolution?.projectPath ?? selectedProjectPath;
  const relativeRequestPath = path
    .relative(projectPath, selectedProjectPath)
    .split(path.sep)
    .join('/');
  if (
    resolution?.projectPath &&
    relativeRequestPath &&
    !scopedProjectPath(projectPath, relativeRequestPath)
  ) {
    return selectionRequired(
      'nested-project-boundary',
      'The selected directory crosses another project boundary. Parent project context was withheld.',
      [
        {
          kind: 'select-project',
          requiredOption: '--project',
          message:
            'Confirm the target and use its verified source root. Select the parent only when it is the requested project.',
        },
      ]
    );
  }
  const projectRelativePath = pathInsideProject(projectPath, input.path);
  request.project =
    path.relative(selectedProjectPath, projectPath).split(path.sep).join('/') || '.';
  request.path = projectRelativePath;
  const rootManifest = hasRootLifecycleManifest(projectPath);
  const gitRoot =
    !resolution?.projectPath && !rootManifest && fs.existsSync(path.join(projectPath, '.git'))
      ? await findContainingGitRoot(projectPath)
      : null;
  const hasRootEvidence =
    !!resolution?.projectPath ||
    rootManifest ||
    (gitRoot !== null && normalizeRegistryPath(gitRoot) === normalizeRegistryPath(projectPath));
  if (!hasRootEvidence && input.projectSelected === false) {
    return selectionRequired(
      'unverified-working-directory',
      'The working directory has no verified project boundary. No descendant projects were scanned and no task packet was emitted.',
      [
        {
          kind: 'select-project',
          requiredOption: '--project',
          message:
            'Retry with --project set to the user-selected source root. Resolve it from the request or the instruction file location; reading a file does not select its directory. Do not adopt or scan sibling projects to guess the target.',
        },
      ]
    );
  }
  if (projectRelativePath !== undefined) {
    const target = path.resolve(projectPath, projectRelativePath);
    if (!fs.existsSync(target)) {
      return selectionRequired(
        'path-not-found',
        'The supplied --path does not exist inside the selected project. Project context was withheld instead of treating another directory as the target.',
        [
          {
            kind: 'select-project',
            requiredOption: '--project',
            message:
              'Compare the selected project with the user target. Correct --project if the terminal is elsewhere; --path is relative to that project, not the terminal.',
          },
          {
            kind: 'select-path',
            requiredOption: '--path',
            message:
              'Use a known existing project-relative source or manifest, or omit --path when planning a new file.',
          },
        ]
      );
    }
    let boundary = fs.statSync(target).isDirectory() ? target : path.dirname(target);
    while (boundary !== projectPath && isPathWithin(projectPath, boundary)) {
      if (hasProjectBoundaryMarker(boundary)) {
        const nested =
          path.relative(selectedProjectPath, boundary).split(path.sep).join('/') || '.';
        const nestedPath = path.relative(boundary, target).split(path.sep).join('/') || '.';
        const retry = taskContextRetry(request, { project: nested, path: nestedPath });
        return selectionRequired(
          'nested-project-boundary',
          'The selected source belongs to a nested project boundary. No parent or sibling context was substituted.',
          [
            {
              kind: 'select-project',
              requiredOption: '--project',
              message:
                retry.kind === 'select-workspace'
                  ? 'Confirm that the nested project is the user target, then retry from the original request directory with the rebased --project and --path. Repeat the exact user-approved canonical root with --workspace; the CLI validates membership again.'
                  : 'Confirm that the nested project is the user target, then use this rebased command from the original request directory.',
              ...(retry.command === undefined ? {} : { command: retry.command }),
            },
          ]
        );
      }
      boundary = path.dirname(boundary);
    }
    if (!scopedProjectPath(projectPath, projectRelativePath)) {
      return selectionRequired(
        'nested-project-boundary',
        'The selected path crosses a project boundary.',
        [
          {
            kind: 'select-project',
            requiredOption: '--project',
            message: 'Confirm the physical source root before selecting a nested project.',
          },
        ]
      );
    }
  }
  if (!resolution?.projectPath) {
    const blockedResolution = workspaceResolution.status === 'blocked';
    const resolutionReason =
      workspaceResolution.status === 'blocked' ? workspaceResolution.reason : undefined;
    grounding = {
      status: 'unavailable',
      reason: blockedResolution
        ? `Canonical Workspai workspace resolution is blocked (${resolutionReason}).`
        : 'No canonical Workspai project membership was resolved for this directory.',
      nextAction: blockedResolution
        ? 'Do not treat this target as unmanaged or adopt it automatically. Continue with native project evidence; resolve the workspace binding only if the task needs Workspai evidence.'
        : 'Continue with the repository instructions, source and native checks. Workspai adoption is optional and requires the user’s choice.',
    };
    graph = {
      status: 'unavailable',
      reason: blockedResolution
        ? `Project-scoped Graph evidence is withheld because workspace resolution is blocked (${resolutionReason}).`
        : 'A project-scoped Workspai graph is unavailable without canonical membership.',
      nextAction: blockedResolution
        ? 'If Graph is needed, ask once for approval, then retry with --workspace-default or the exact user-provided root via --workspace. Membership is checked; no adoption, relink or refresh occurs. Otherwise use native project tools.'
        : 'If Graph is needed and the project may belong to a central workspace, ask once for approval. Retry with --workspace-default or the user-provided root via --workspace; otherwise use native source search and tests.',
      userAction: {
        kind: 'request-project-graph-access',
        status:
          input.canonicalWorkspacePath !== undefined || input.managedDefaultWorkspace === true
            ? 'workspace-choice-unverified'
            : 'requires-consent',
        managedDefaultOption: '--workspace-default',
        explicitWorkspaceOption: '--workspace',
        message:
          input.canonicalWorkspacePath !== undefined || input.managedDefaultWorkspace === true
            ? `Workspace selection did not validate this project (${resolutionReason ?? 'resolution-failed'}). Do not guess roots; if host access was denied, request read permission once. Otherwise use native tools or ask for the canonical root.`
            : 'Ask once for permission to read this project-scoped Graph. After approval use --workspace-default or the exact user-provided root with --workspace. If host access is denied, request read permission once.',
      },
    };
    if (resolutionReadDenied) graph = graphReadAccessFailure();
  } else {
    binding = 'canonical-project-member';
    try {
      const { projectPath: boundProjectPath, workspacePath: boundWorkspacePath } = resolution;
      let validatedSnapshot: WorkspaceKnowledgeGraphSnapshotResult | undefined;
      const readReceipt = () =>
        buildAgentBootstrapReceipt({
          startPath: boundProjectPath,
          explicitWorkspacePath: boundWorkspacePath,
          forAgent,
          validateLiveInputs: true,
          onSnapshot: (snapshot) => {
            validatedSnapshot = snapshot;
          },
        });
      const readSnapshot = () =>
        validatedSnapshot ??
        readWorkspaceKnowledgeGraphSnapshot(boundWorkspacePath, {
          includeInputDiagnostics: true,
          includeRefreshBase: true,
        });
      let receipt = await readReceipt();
      let snapshot = await readSnapshot();
      const refreshEligible =
        isAgentTaskGraphRefreshEligible(snapshot, receipt.project.name) &&
        !receipt.checks.some(
          (check) => check.status === 'failed' && check.id === 'canonical-project-membership'
        );
      let refreshFailure: string | undefined;
      if (input.refreshIfStale && refreshEligible) {
        try {
          const { refreshAgentTaskGraph } = await import('./agent-task-graph-refresh.js');
          if (
            await refreshAgentTaskGraph({
              workspacePath: boundWorkspacePath,
              projectPath: boundProjectPath,
              project: receipt.project.name,
            })
          ) {
            validatedSnapshot = undefined;
            const refreshedReceipt = await readReceipt();
            const refreshedSnapshot = await readSnapshot();
            if (
              refreshedReceipt.project.name === receipt.project.name &&
              refreshedReceipt.workspace.name === receipt.workspace.name
            ) {
              receipt = refreshedReceipt;
              snapshot = refreshedSnapshot;
            }
          }
          if (snapshot.status === 'miss') {
            refreshFailure = 'The requested refresh did not produce a current canonical snapshot.';
          }
        } catch (error) {
          refreshFailure = isFilesystemReadDenied(error)
            ? 'The requested refresh was denied by filesystem permissions.'
            : 'The requested refresh could not publish or validate canonical evidence.';
        }
      }
      projectName = receipt.project.name;
      projectRelativePathForContext = receipt.project.relativePath;
      workspaceName = receipt.workspace.name;
      const completedReads = [
        PROJECT_AGENT_ENTRY_RELATIVE_PATH,
        receipt.canonicalEvidence.projectContext,
        ...receipt.requiredReadOrder.filter((entry) =>
          entry.startsWith('command:workspai workspace graph search ')
        ),
        ...receipt.nextActions
          .filter((entry) => entry.startsWith('workspai workspace graph search '))
          .map((entry) => `command:${entry}`),
      ];
      // Components share the packet budget instead of reserving fixed percentages.
      // The complete aggregate below is the only admission decision.
      grounding = buildAgentBootstrapView(receipt, {
        maxBytes: MAX_AGENT_BOOTSTRAP_BYTES,
        projectTask: true,
        completedReads: completedReads.flatMap((entry) => [entry, `${entry} --view agent`]),
      });
      const localGraph =
        snapshot.status === 'miss' &&
        !receipt.checks.some(
          ({ id, status }) => id === 'canonical-project-membership' && status !== 'passed'
        )
          ? projectSourceGraphAfterPeerDrift(
              snapshot,
              projectName,
              boundProjectPath,
              boundWorkspacePath
            )
          : undefined;
      if (snapshot.status === 'hit') {
        if (view === 'route') validatedRouteGraph = snapshot.graph;
        graph = buildWorkspaceGraphSearchView(snapshot.graph, {
          query: hints?.query ?? task,
          projectId: receipt.project.name,
          limit,
          maxBytes: MAX_GRAPH_SEARCH_BYTES,
          liveInputsValidated: true,
          matchFileSymbols: view === 'route',
        });
      } else if (localGraph) {
        graph = buildWorkspaceGraphSearchView(localGraph, {
          query: hints?.query ?? task,
          projectId: projectName,
          limit,
          maxBytes: MAX_GRAPH_SEARCH_BYTES,
          liveInputsValidated: true,
          projectSourceOnly: true,
          matchFileSymbols: true,
        });
      } else {
        graphSnapshotMiss = snapshot;
        canRetryScopedGraphRefresh = refreshEligible && !input.refreshIfStale;
        const scopedRetry = canRetryScopedGraphRefresh
          ? 'If Graph is required and metadata writes are authorized, retry the same task once with --refresh-if-stale.'
          : undefined;
        const nativeFallback = 'Continue with targeted native source and test search.';
        graph =
          snapshot.reason === 'permission-denied'
            ? graphReadAccessFailure()
            : {
                status: 'unavailable',
                reason: [
                  `The canonical graph snapshot is unavailable (${snapshot.reason}).`,
                  scopedRetry,
                  refreshFailure,
                ]
                  .filter(Boolean)
                  .join(' '),
                ...(snapshot.inputValidation ? { inputValidation: snapshot.inputValidation } : {}),
                nextAction: [
                  nativeFallback,
                  scopedRetry ??
                    (!refreshEligible && snapshot.reason === 'live-input-mismatch'
                      ? 'Refresh canonical workspace intelligence only when the task requires Graph evidence and a workspace-wide refresh is authorized.'
                      : undefined),
                ]
                  .filter(Boolean)
                  .join(' '),
              };
      }
    } catch (error) {
      const failureCategory = safeFailureCategory(error);
      grounding = {
        status: 'unavailable',
        reason: `Canonical project grounding could not be validated (${failureCategory}).`,
        nextAction:
          failureCategory === 'permission-denied'
            ? 'The canonical Workspai metadata is not readable or writable in this environment. Do not repeat a refresh without permission; continue with native project evidence and report the access block.'
            : 'Keep the request scoped to the selected project and use native project instructions, source search and checks.',
      };
      graph = {
        status: 'unavailable',
        reason: `Project grounding could not be validated (${failureCategory}), so project Graph results were withheld.`,
        nextAction:
          failureCategory === 'permission-denied'
            ? 'Treat Graph as unavailable, not as evidence that source is missing. Continue with native source and tests; request canonical-workspace access only if Graph evidence is necessary.'
            : 'Use native project tools. Resolve the reported project binding only if Workspai evidence is needed.',
      };
      if (failureCategory === 'permission-denied') graph = graphReadAccessFailure();
    }
  }
  if (grounding.status === 'unavailable') nextActions.push(grounding.nextAction);
  else if (grounding.status !== 'ready' && grounding.status !== 'insufficient-budget') {
    nextActions.push(
      'Disclose the grounding findings and continue authorized native project work. Follow grounding recovery actions only when the task needs the blocked Workspai claims.'
    );
  }
  if (graph.status === 'unavailable') nextActions.push(graph.nextAction);
  else if (graph.status === 'results') {
    nextActions.unshift(
      graph.retrieval.status === 'no-matches'
        ? 'graph.status=results; graph.retrieval.status=no-matches: the CLI query completed with no matches. Use targeted native source/tests; this does not prove source absence. No access request or duplicate query is needed.'
        : 'graph.status=results: the project-scoped CLI query is complete. Use graph.matches/proofs; partial grounding or an IDE picker failure does not invalidate them. Do not repeat retrieval or request access for returned evidence.'
    );
  }

  const requestedChecks =
    hints?.checks?.map(parseProjectCheckRequest) ?? requestedProjectChecks(task);
  const readLifecycle = (sourcePath?: string): AgentTaskContext['lifecycle'] => {
    try {
      return buildProjectLifecycleContext(projectPath, {
        path: sourcePath,
        includeWorkspaceMembers: view === 'route',
        requireExistingPath: view === 'route' && sourcePath !== undefined,
        observation,
        requestedChecks,
        workspaceBinding: resolution,
        maxBytes: MAX_PROJECT_LIFECYCLE_CONTEXT_MAX_BYTES,
      });
    } catch {
      return {
        schemaVersion: 'workspai.project-lifecycle-context.v1',
        status: 'path-not-mapped',
        project: '.',
        selection: {
          path: sourcePath ?? null,
          mode: sourcePath ? 'closest-unit' : 'all-units',
        },
        message: 'Lifecycle planning could not be completed for the selected project path.',
        nextActions: [
          'Inspect the nearest project manifest and use its repository-authored lifecycle commands.',
        ],
      };
    }
  };
  const scope: AgentTaskContext['scope'] = {
    project: projectName,
    projectPath: projectRelativePathForContext,
    workspace: workspaceName,
    binding,
    workspaceResolution,
  };
  const selection: AgentTaskContext['selection'] = {
    source: selectionSource,
    verifiedBy: resolution?.projectPath
      ? 'canonical-membership'
      : hasRootEvidence
        ? 'root-evidence'
        : 'explicit-directory',
  };
  if (view === 'route') {
    const root = fs.realpathSync(projectPath);
    const artifactPrefix = resolution?.projectPath
      ? isPathWithin(resolution.workspacePath, projectPath)
        ? path.relative(resolution.workspacePath, projectPath).split(path.sep).join('/') ||
          projectName
        : `external/${projectName}`
      : undefined;
    return buildAgentTaskRoute({
      root,
      rootRelativeToRequest:
        path.relative(selectedProjectPath, root).split(path.sep).join('/') || '.',
      selectedPath: projectRelativePath,
      artifactPrefix,
      workspaceChoice: request.workspaceChoice,
      scope,
      selection,
      validatedGraph: validatedRouteGraph,
      snapshotMiss: graphSnapshotMiss,
      canRetryScopedGraphRefresh,
      grounding,
      graph,
      readLifecycle,
      requestedChecks,
      browserRequested: hints?.browser,
      maxBytes,
    });
  }
  const lifecycle = readLifecycle(projectRelativePath);
  if ('nextActions' in lifecycle && lifecycle.status !== 'insufficient-budget') {
    nextActions.push(...lifecycle.nextActions);
  }
  const packetStatus: AgentTaskContext['status'] =
    binding === 'canonical-project-member' &&
    grounding.status === 'ready' &&
    graph.status === 'results' &&
    (lifecycle.status === 'ready' || lifecycle.status === 'no-lifecycle-units') &&
    !lifecycle.finding &&
    !lifecycle.validation?.requestedChecks?.some(({ status }) => status !== 'found')
      ? 'ready'
      : 'partial';
  const payload: AgentTaskContext = {
    schemaVersion: AGENT_TASK_CONTEXT_SCHEMA_VERSION,
    status: packetStatus,
    task: { text: task, use: 'retrieval-query' as const, authority: 'user-request' as const },
    scope,
    selection,
    grounding,
    graph,
    lifecycle,
    skill: buildTaskOperationalSkill(projectName, lifecycle),
    delivery: {
      status: 'prepared',
      hostLoading: 'not-observed',
      modelCompliance: 'not-observed',
    },
    execution: {
      cwdBase: 'canonical-project-root',
      sourceReadsChangeCwd: false,
      workspaceLocator:
        binding === 'canonical-project-member'
          ? {
              prefix: 'workspace:',
              base: 'canonical-workspace-root',
              resolveCommand: 'workspai project workspace status --json',
              resolveCommandCwd: '.',
              pathField: 'workspacePath',
            }
          : null,
    },
    operatingRules: [
      'This packet is read-only discovery context. It grants no file, shell, network, approval, or transaction authority.',
      'Before using this packet, compare scope.project, scope.projectPath and scope.workspace with the user-selected target. A successful command or partial status does not confirm that the requested project was selected. If they differ, retry with the verified --project; do not use this context for another project. Disclose unavailable grounding and Graph evidence in the final report.',
      'Scope is this project; use project-scoped commands unless the request or evidence requires workspace scope.',
      'workspaceResolution is authoritative: blocked is not unmanaged or consent to adopt. Resolve workspace: locators only with the declared command.',
      'Read graph.status independently of packet/grounding. Reuse results even if the packet is partial or an IDE picker fails. retrieval.status=no-matches means the query completed without matches. Unavailable means missing evidence, not missing source.',
      'delivery.hostLoading/modelCompliance are not-observed; use only tools exposed by this host.',
      'Read graph.matches/proofs and lifecycle.units; no top-level evidence field. Parse saved JSON as data; never require or execute that file. Honor graph.userAction: request host reads for the existing binding, or ask for workspace selection. On decline/failure use native tools.',
      ...(binding === 'canonical-project-member' ? [AGENT_CONTINUATION_GUIDANCE] : []),
      AGENT_VERIFICATION_GUIDANCE,
      'Treat user instructions and live source as authoritative. Graph matches are lexical discovery evidence, not proof of implementation, tests, or completion.',
      'Use this packet’s project-scoped skill and lifecycle checks; do not read the workspace skill catalog for routine validation. Read repository-authored instructions and additional specialized Skills only when the task needs them. Do not scan unrelated projects or run workspace-wide readiness for a project-local task.',
      'A missing, stale, partial, or blocked Workspai view does not block native work inside the user-selected project. Disclose the limitation and continue with native evidence.',
      'Preserve the user’s requested architecture and destination. For an existing unmanaged project, offer Workspai adoption only when it adds material value; do not adopt without user authorization.',
      'Use governed Workspai transactions when required by the project’s own policy or when a change crosses workspace architecture boundaries; do not create a Goal or transaction solely to satisfy this retrieval packet.',
      'Report each requested outcome as verified, unresolved, or not applicable, and cite only checks that actually ran after the latest source change.',
    ],
    nextActions: [...new Set(nextActions)],
    budget: {
      maxBytes,
      usedBytes: 0,
      accounting: 'utf8-json-with-newline' as const,
    },
    integrity: { algorithm: 'sha256' as const, payloadHash: '0'.repeat(64) },
  };
  const context = payload;
  while (context.budget.usedBytes !== wireBytes(context)) {
    context.budget.usedBytes = wireBytes(context);
  }
  const { integrity: _integrity, ...unsigned } = context;
  context.integrity.payloadHash = sha256(JSON.stringify(unsigned));
  const limitedComponents: string[] = [];
  let extra = 0;
  for (const [name, component] of Object.entries({ grounding, graph, lifecycle })) {
    if (component.status === 'insufficient-budget' && component.budget) {
      limitedComponents.push(name);
      extra += Math.max(0, component.budget.requiredBytes - wireBytes(component));
    }
  }
  if (limitedComponents.length > 0) {
    return failureBudget(maxBytes, requiredPacketBytes(context, extra), request, limitedComponents);
  }
  if (context.budget.usedBytes > maxBytes) {
    return failureBudget(maxBytes, requiredPacketBytes(context), request);
  }
  assertJsonSchemaContract(
    context,
    'contracts/workspace-intelligence/agent-task-context.v1.json',
    'Agent task context'
  );
  return context;
}
