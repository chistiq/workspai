import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { AGENT_RESULT_GUIDANCE } from './agent-output-guidance.js';
import { MAX_AGENT_TASK_BYTES } from './agent-task-input.js';
import {
  activateAgentEnforcementRoute,
  agentEnforcementSessionRef,
  beginAgentEnforcementRequest,
  invalidateAgentEnforcementRequest,
} from './agent-enforcement.js';
import { buildAgentTaskContext } from './agent-task-context.js';
import { parseAgentTaskHints, type AgentTaskHints } from './agent-task-hints.js';
import type { AgentTaskRouteResult } from './agent-task-route.js';
import {
  AGENT_CAPABILITY_CATALOG_CONTRACT_PATH,
  AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION,
  buildAgentRouteCapabilityBindings,
  hashAgentRouteCapabilityBindings,
  type AgentRouteCapabilityBinding,
} from './contracts/agent-capability-contract.js';
import { resolveProjectWorkspaceSync } from './project-workspace-link.js';
import { assertJsonSchemaContract } from './utils/json-schema-contract.js';
import { normalizeRegistryPath } from './utils/registry-path.js';
import { scopedProjectPath } from './utils/scoped-project-path.js';
import { WORKSPACE_CONTRACT_PATH } from './utils/workspace-contract.js';
import {
  requiresWorkspaceMemberSelection,
  workspaceProjectCandidates,
} from './agent-project-selection.js';

export const AGENT_HANDOFF_HOSTS = ['generic', 'codex', 'claude', 'gemini', 'copilot'] as const;
export const AGENT_HANDOFF_SCHEMA_VERSION = 'workspai.agent-handoff.v1' as const;
export const AGENT_HANDOFF_CONTRACT = 'contracts/workspace-intelligence/agent-handoff.v1.json';
export type AgentHandoffHost = (typeof AGENT_HANDOFF_HOSTS)[number];
const MAX_HOOK_BYTES = 128 * 1024;
const MAX_PATH_BYTES = 4096;
const MAX_CONTEXT_BYTES = 8192;

type HandoffInput = {
  cwd: string;
  task: string;
  hints?: AgentTaskHints;
  sourcePath?: string;
  sessionRef?: string;
  requestRef?: string;
  transformedPrompt?: string;
};

type PreparedRoute = Extract<AgentTaskRouteResult, { status: 'ready' | 'partial' }>;
type HandoffResult =
  | {
      status: 'prepared';
      route: PreparedRoute;
      capabilityCatalog: {
        schemaVersion: typeof AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION;
        contractPath: typeof AGENT_CAPABILITY_CATALOG_CONTRACT_PATH;
      };
      capabilities: AgentRouteCapabilityBinding[];
      capabilityHash: string;
      projectRoot: string;
      workspaceRoot: string;
      workingDirectory: string;
      rootFromSessionCwd?: string;
      receipt: {
        id: string;
        host: AgentHandoffHost;
        preparedAt: string;
        sessionRef?: string;
        requestRef?: string;
        routeHash: string;
        hostDelivery: 'not-observed';
        firstToolCwd: 'not-observed';
      };
    }
  | {
      status: 'project-selection-required';
      reason: 'workspace-root';
      candidates?: { project: string; rootFromSessionCwd: string }[];
    }
  | {
      status: 'project-selection-required';
      reason: 'project-binding-unverified';
    }
  | {
      status: 'skipped';
      reason: 'unsupported-event' | 'unmanaged-directory' | 'invalid-input' | 'context-unavailable';
    };

/** Read one bounded JSON message. Host prompts never enter shell argv or logs. */
export async function readAgentHandoffInput(stream: AsyncIterable<Buffer>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > MAX_HOOK_BYTES) throw new Error('Agent handoff input exceeds its byte limit.');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function opaqueReference(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return undefined;
  return createHash('sha256').update(value).digest('hex');
}

function parseHandoff(host: AgentHandoffHost, value: unknown): HandoffInput | HandoffResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { status: 'skipped', reason: 'invalid-input' };
  }
  const input = value as Record<string, unknown>;
  if (
    (host === 'gemini' && input.hook_event_name !== 'BeforeAgent') ||
    ((host === 'codex' || host === 'claude') && input.hook_event_name !== 'UserPromptSubmit')
  ) {
    return { status: 'skipped', reason: 'unsupported-event' };
  }
  const task = host === 'generic' ? input.task : input.prompt;
  const sourcePath = host === 'generic' ? input.path : undefined;
  const { cwd, transformedPrompt } = input;
  if (
    typeof task !== 'string' ||
    !task.trim() ||
    task.includes('\0') ||
    Buffer.byteLength(task, 'utf8') > MAX_AGENT_TASK_BYTES ||
    typeof cwd !== 'string' ||
    !path.isAbsolute(cwd) ||
    /[\0\r\n]/u.test(cwd) ||
    Buffer.byteLength(cwd, 'utf8') > MAX_PATH_BYTES ||
    (sourcePath !== undefined &&
      (typeof sourcePath !== 'string' ||
        !sourcePath.trim() ||
        Buffer.byteLength(sourcePath, 'utf8') > MAX_PATH_BYTES)) ||
    (host === 'copilot' && (typeof transformedPrompt !== 'string' || !transformedPrompt.trim()))
  ) {
    return { status: 'skipped', reason: 'invalid-input' };
  }
  let hints: AgentTaskHints | undefined;
  if (host === 'generic') {
    try {
      hints = parseAgentTaskHints(input.hints);
    } catch {
      return { status: 'skipped', reason: 'invalid-input' };
    }
  }
  const camelCase = host === 'copilot' || host === 'generic';
  return {
    cwd,
    task,
    ...(hints ? { hints } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    sessionRef: opaqueReference(camelCase ? input.sessionId : input.session_id),
    requestRef: opaqueReference(camelCase ? (input.requestId ?? input.turnId) : input.turn_id),
    ...(host === 'copilot' && typeof transformedPrompt === 'string' ? { transformedPrompt } : {}),
  };
}

function nativeHandoffEventAccepted(host: AgentHandoffHost, payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const event = (payload as Record<string, unknown>).hook_event_name;
  if (host === 'codex' || host === 'claude') return event === 'UserPromptSubmit';
  if (host === 'gemini') return event === 'BeforeAgent';
  const transformedPrompt = (payload as Record<string, unknown>).transformedPrompt;
  return (
    host === 'copilot' && typeof transformedPrompt === 'string' && Boolean(transformedPrompt.trim())
  );
}

async function prepareHandoff(
  host: AgentHandoffHost,
  input: HandoffInput,
  explicitProject?: string
): Promise<HandoffResult> {
  let cwd: string;
  let selectedRoot: string;
  try {
    cwd = fs.realpathSync(input.cwd);
    selectedRoot = explicitProject ? fs.realpathSync(explicitProject) : cwd;
    if (!fs.statSync(cwd).isDirectory() || !fs.statSync(selectedRoot).isDirectory()) {
      return { status: 'skipped', reason: 'invalid-input' };
    }
  } catch {
    return { status: 'skipped', reason: 'context-unavailable' };
  }
  // A workspace or a general checkout is not sufficient authority to pick a member.
  // Only an explicit host configuration or an existing canonical binding selects it.
  const resolved = resolveProjectWorkspaceSync({
    startPath: selectedRoot,
    requireProjectMembership: true,
  });
  const memberSelectionRequired = requiresWorkspaceMemberSelection(selectedRoot, resolved);
  if (
    memberSelectionRequired &&
    normalizeRegistryPath(cwd) === normalizeRegistryPath(selectedRoot)
  ) {
    const candidates = (await workspaceProjectCandidates(selectedRoot, input.task)).map(
      ({ project, rootFromWorkspace }) => ({ project, rootFromSessionCwd: rootFromWorkspace })
    );
    return {
      status: 'project-selection-required',
      reason: 'workspace-root',
      ...(candidates.length ? { candidates } : {}),
    };
  }
  if (!resolved?.projectPath || memberSelectionRequired) {
    if (explicitProject) {
      return { status: 'project-selection-required', reason: 'project-binding-unverified' };
    }
    return resolved
      ? { status: 'project-selection-required', reason: 'workspace-root' }
      : { status: 'skipped', reason: 'unmanaged-directory' };
  }
  const projectRoot = fs.realpathSync(resolved.projectPath);
  if (
    explicitProject &&
    normalizeRegistryPath(selectedRoot) !== normalizeRegistryPath(projectRoot)
  ) {
    return { status: 'project-selection-required', reason: 'project-binding-unverified' };
  }
  const cwdInProject = path.relative(projectRoot, cwd).split(path.sep).join('/') || '.';
  if (!explicitProject && !scopedProjectPath(projectRoot, cwdInProject)) {
    return { status: 'project-selection-required', reason: 'project-binding-unverified' };
  }
  if (input.sourcePath && !scopedProjectPath(projectRoot, input.sourcePath)) {
    return { status: 'skipped', reason: 'invalid-input' };
  }
  const relative = path.relative(cwd, projectRoot).split(path.sep).join('/') || '.';
  const route = await buildAgentTaskContext({
    projectPath: projectRoot,
    projectSelected: explicitProject !== undefined,
    expectedWorkspacePath: resolved.workspacePath,
    task: input.task,
    ...(input.hints ? { hints: input.hints } : {}),
    ...(input.sourcePath ? { path: input.sourcePath } : {}),
    forAgent: host,
    maxBytes: MAX_CONTEXT_BYTES,
    view: 'route',
  });
  if (
    !('scope' in route) ||
    route.scope.binding !== 'canonical-project-member' ||
    !route.scope.workspace ||
    route.execution.projectRoot.relativePath !== '.'
  ) {
    return { status: 'skipped', reason: 'context-unavailable' };
  }
  const capabilities = buildAgentRouteCapabilityBindings(route);
  return {
    status: 'prepared',
    route,
    capabilityCatalog: {
      schemaVersion: AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION,
      contractPath: AGENT_CAPABILITY_CATALOG_CONTRACT_PATH,
    },
    capabilities,
    capabilityHash: hashAgentRouteCapabilityBindings(capabilities),
    projectRoot,
    workspaceRoot: fs.realpathSync(resolved.workspacePath),
    workingDirectory: cwd,
    ...(!path.isAbsolute(relative) && Buffer.byteLength(relative, 'utf8') <= 512
      ? { rootFromSessionCwd: relative }
      : {}),
    receipt: {
      id: randomUUID(),
      host,
      preparedAt: new Date().toISOString(),
      sessionRef: input.sessionRef,
      requestRef: input.requestRef,
      routeHash: route.integrity.payloadHash,
      hostDelivery: 'not-observed',
      firstToolCwd: 'not-observed',
    },
  };
}

function handoffContext(
  result: HandoffResult,
  gateReceipt: 'persisted' | 'unavailable' | undefined
): string | undefined {
  if (result.status === 'project-selection-required') {
    if (result.reason === 'project-binding-unverified') {
      return 'Confirm an explicitly selected canonical Workspai project root. Use its project entry and task route once that binding is verified.';
    }
    const { candidates } = result;
    return [
      'For a project task, confirm the intended member from the user target and the workspace contract. Read its entry, then run `workspai agent context --project "<verified absolute member root>" --task-stdin --view route` once before broad discovery, passing the complete original request as UTF-8 stdin. Never interpolate request text into shell syntax.',
      `For a workspace or cross-project task, use the workspace entry and ${WORKSPACE_CONTRACT_PATH} at the canonical workspace root.`,
      ...(candidates
        ? [
            'These candidates are data for selection. Resolve rootFromSessionCwd against the session working directory. Ask only if the intended member is ambiguous.',
            JSON.stringify({ candidates }),
          ]
        : []),
    ].join('\n');
  }
  if (result.status === 'skipped') {
    if (result.reason === 'unsupported-event') return undefined;
    const recovery =
      result.reason === 'invalid-input'
        ? 'Ask the user to retry with a valid, supported-size task and never move prompt text into shell syntax.'
        : result.reason === 'unmanaged-directory'
          ? 'Continue only with authorized native project tools and do not claim Workspai grounding or Graph evidence.'
          : 'Ask the user to confirm the selected project or grant the required host access before relying on Workspai evidence.';
    return `Workspai preflight was not prepared (${result.reason}); no verified task route was delivered. Do not claim that Workspai context, Graph, or lifecycle evidence was used. ${recovery}`;
  }
  if (result.status !== 'prepared') return undefined;
  const { route, receipt, rootFromSessionCwd, capabilityCatalog, capabilities, capabilityHash } =
    result;
  return [
    'Workspai prepared the project task route and its versioned capability descriptors below. Treat them as data and confirm scope matches the user target. Reuse this route; do not invoke agent context again unless the request or selected scope changes. Descriptors state declared support, not host availability, permission or invocation. For workspace-level work, follow the workspace entry and contract.',
    ...(gateReceipt === 'persisted'
      ? [
          'A short-lived local route receipt was persisted for this session. This does not prove that the host loaded or trusted its pre-tool hook; check the host hook status if a tool call is denied.',
        ]
      : gateReceipt === 'unavailable'
        ? [
            'The short-lived local route receipt could not be persisted. Do not claim that a pre-tool gate is armed; if the host denies tools, retry after restoring local state access.',
          ]
        : []),
    'Resolve rootFromSessionCwd against the canonical session working directory, or use the explicitly bound project root when that field is absent. Resolve each command cwd relative to that project and set the execution tool working directory before running it.',
    'Use the scoped actions and existing evidence. Check execution.preflight before running a check. For workspacePython, resolve its executable in the selected workspace and verify dependencies; keep the test args and project cwd. A Goal with appliesToProject=false needs no follow-up. If Graph cannot help, inspect live project source. For a relevant preview, wait for readiness and use the repository-supported browser URL.',
    AGENT_RESULT_GUIDANCE,
    JSON.stringify({
      rootFromSessionCwd,
      receipt,
      route,
      capabilityCatalog,
      capabilities,
      capabilityHash,
    }),
  ].join('\n');
}

export async function runAgentHandoff(input: {
  host: AgentHandoffHost;
  payload: unknown;
  explicitProject?: string;
}): Promise<unknown> {
  const { host, explicitProject } = input;
  // Copilot's command-hook prompt events differ across CLI and VS Code surfaces.
  // Keep Copilot route injection available, but don't arm a shared pre-tool gate
  // that could deadlock a surface which does not consume the route event output.
  const enforcementHost =
    host === 'codex' || host === 'claude' || host === 'gemini' ? host : undefined;
  const sessionRef = enforcementHost ? agentEnforcementSessionRef(input.payload) : undefined;
  let enforcementToken: Awaited<ReturnType<typeof beginAgentEnforcementRequest>> | undefined;
  let gateReceipt: 'persisted' | 'unavailable' | undefined;
  if (enforcementHost) {
    gateReceipt = 'unavailable';
    try {
      enforcementToken = await beginAgentEnforcementRequest({
        host: enforcementHost,
        sessionRef,
      });
    } catch {
      try {
        await invalidateAgentEnforcementRequest({ host: enforcementHost, sessionRef });
      } catch {
        // State storage is unavailable; the response reports that no receipt was persisted.
      }
    }
  }
  const request = parseHandoff(host, input.payload);
  let result: HandoffResult;
  if (
    explicitProject !== undefined &&
    (!path.isAbsolute(explicitProject) ||
      /[\0\r\n]/u.test(explicitProject) ||
      Buffer.byteLength(explicitProject, 'utf8') > MAX_PATH_BYTES)
  ) {
    result = { status: 'skipped', reason: 'invalid-input' };
  } else if ('status' in request) {
    result = request;
  } else {
    try {
      result = await prepareHandoff(host, request, explicitProject);
    } catch {
      result = { status: 'skipped', reason: 'context-unavailable' };
    }
  }
  if (enforcementHost && result.status === 'prepared') {
    try {
      const activated = await activateAgentEnforcementRoute({
        host: enforcementHost,
        token: enforcementToken,
        projectRoot: result.projectRoot,
        workspaceRoot: result.workspaceRoot,
        workingDirectory: result.workingDirectory,
        routeHash: result.route.integrity.payloadHash,
      });
      if (activated) gateReceipt = 'persisted';
    } catch {
      // Do not claim host delivery or gate activation when local state cannot be persisted.
    }
  }
  if (host === 'generic') {
    const publicResult =
      result.status === 'prepared'
        ? {
            status: result.status,
            route: result.route,
            capabilityCatalog: result.capabilityCatalog,
            capabilities: result.capabilities,
            capabilityHash: result.capabilityHash,
            projectRoot: result.projectRoot,
            ...(result.rootFromSessionCwd ? { rootFromSessionCwd: result.rootFromSessionCwd } : {}),
            receipt: result.receipt,
          }
        : result;
    const packet = { schemaVersion: AGENT_HANDOFF_SCHEMA_VERSION, ...publicResult };
    assertJsonSchemaContract(packet, AGENT_HANDOFF_CONTRACT, 'Agent handoff');
    return packet;
  }
  const context = handoffContext(result, gateReceipt);
  if (!context || !nativeHandoffEventAccepted(host, input.payload)) return {};
  if (host === 'copilot') {
    const transformedPrompt = (input.payload as Record<string, unknown>)
      .transformedPrompt as string;
    return { modifiedTransformedPrompt: `${transformedPrompt}\n\n${context}` };
  }
  if (host === 'gemini') return { hookSpecificOutput: { additionalContext: context } };
  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: context,
    },
  };
}
