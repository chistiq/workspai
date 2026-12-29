import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TextDecoder } from 'node:util';

import {
  resolveProjectWorkspaceSync,
  type ResolvedProjectWorkspace,
} from './project-workspace-link.js';
import { normalizeRegistryPath } from './utils/registry-path.js';
import { scopedProjectPath } from './utils/scoped-project-path.js';

export const AGENT_ENFORCEMENT_HOSTS = ['codex', 'claude', 'gemini'] as const;
export type AgentEnforcementHost = (typeof AGENT_ENFORCEMENT_HOSTS)[number];

const AGENT_GATE_SCHEMA_VERSION = 'workspai.agent-session-gate.v1' as const;
const MAX_GATE_INPUT_BYTES = 128 * 1024;
const MAX_GATE_RECORD_BYTES = 16 * 1024;
const GATE_TTL_MS = 8 * 60 * 60 * 1000;
const GATE_LOCK_TIMEOUT_MS = 5_000;
const GATE_LOCK_STALE_MS = 120_000;
const REASON_MISSING_ROUTE =
  'No current Workspai route is bound to this host session and project. Start a new host session from the canonical adopted project root with Workspai preflight enabled, then retry.';

type GateRecord = {
  schemaVersion: typeof AGENT_GATE_SCHEMA_VERSION;
  state: 'pending' | 'active';
  host: AgentEnforcementHost;
  sessionHash: string;
  generation: string;
  updatedAt: string;
  expiresAt: string;
  projectRoot?: string;
  workspaceRoot?: string;
  workingDirectory?: string;
  routeHash?: string;
};

type AgentToolEvent = {
  sessionHash: string;
  cwd: string;
  toolName: string;
};

export type AgentToolGateResult = {
  allowed: boolean;
  reason?: string;
  response: Record<string, unknown>;
};

export type AgentEnforcementAdapterStatus = {
  host: AgentEnforcementHost;
  config: string;
  preflight: 'installed' | 'missing' | 'invalid';
  preToolGate: 'installed' | 'missing' | 'invalid';
  hostActivation: 'not-observed';
};

export type AgentEnforcementInstallResult = {
  schemaVersion: 'workspai.agent-enforcement-install.v1';
  operation: 'install' | 'uninstall' | 'status';
  project: string;
  workspace: string;
  adapters: AgentEnforcementAdapterStatus[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function opaqueReference(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return undefined;
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function payloadField(
  payload: Record<string, unknown>,
  camelName: string,
  snakeName: string
): unknown {
  return payload[camelName] ?? payload[snakeName];
}

/** Hash the host session id before it reaches any local persistent state. */
export function agentEnforcementSessionRef(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const sessionId = payload.session_id ?? payload.sessionId;
  return opaqueReference(sessionId);
}

function stateDirectory(): string {
  const configured = process.env.WORKSPAI_AGENT_GATE_STATE_DIR?.trim();
  if (configured) {
    if (!path.isAbsolute(configured)) {
      throw new Error('WORKSPAI_AGENT_GATE_STATE_DIR must be an absolute path.');
    }
    return path.resolve(configured);
  }
  return path.join(os.homedir(), '.workspai', 'agent-enforcement', 'sessions-v1');
}

function sessionHash(host: AgentEnforcementHost, sessionRef: string): string {
  return createHash('sha256').update(`${host}\0${sessionRef}`, 'utf8').digest('hex');
}

function recordPath(host: AgentEnforcementHost, hash: string): string {
  if (!/^[a-f0-9]{64}$/u.test(hash)) {
    throw new Error('Agent enforcement session reference is invalid.');
  }
  return path.join(stateDirectory(), `${host}-${hash}.json`);
}

async function ensurePrivateStateDirectory(directory: string): Promise<void> {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Agent enforcement state path must be a real directory.');
  }
  if (process.platform !== 'win32') {
    await fsp.chmod(directory, 0o700);
  }
}

/** Serialize route invalidation, activation, and tool decisions across hook processes. */
async function withSessionRecordLock<T>(target: string, operation: () => Promise<T>): Promise<T> {
  const directory = path.dirname(target);
  await ensurePrivateStateDirectory(directory);
  const lockPath = `${target}.lock`;
  const owner = randomUUID();
  const deadline = Date.now() + GATE_LOCK_TIMEOUT_MS;
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;

  while (!handle) {
    try {
      const candidate = await fsp.open(lockPath, 'wx', 0o600);
      try {
        await candidate.writeFile(owner, 'utf8');
        await candidate.sync();
        handle = candidate;
      } catch (error) {
        await candidate.close().catch(() => undefined);
        await fsp.unlink(lockPath).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (!isRecord(error) || error.code !== 'EEXIST') throw error;
      let reclaimed = false;
      try {
        const first = await fsp.lstat(lockPath);
        if (!first.isFile() || first.isSymbolicLink()) {
          throw new Error('Agent enforcement lock is not a regular file.');
        }
        if (Date.now() - first.mtimeMs > GATE_LOCK_STALE_MS) {
          const second = await fsp.lstat(lockPath);
          if (
            second.isFile() &&
            !second.isSymbolicLink() &&
            first.dev === second.dev &&
            first.ino === second.ino &&
            first.mtimeMs === second.mtimeMs
          ) {
            await fsp.unlink(lockPath).catch((unlinkError: unknown) => {
              if (!isRecord(unlinkError) || unlinkError.code !== 'ENOENT') throw unlinkError;
            });
            reclaimed = true;
          }
        }
      } catch (lockError) {
        if (!isRecord(lockError) || lockError.code !== 'ENOENT') throw lockError;
        reclaimed = true;
      }
      if (reclaimed) continue;
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for the agent enforcement session lock.');
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  try {
    return await operation();
  } finally {
    try {
      const stat = await fsp.lstat(lockPath);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const currentOwner = await fsp.readFile(lockPath, 'utf8');
        if (currentOwner === owner) await fsp.unlink(lockPath);
      }
    } finally {
      await handle.close();
    }
  }
}

async function writeRecord(target: string, record: GateRecord): Promise<void> {
  const directory = path.dirname(target);
  await ensurePrivateStateDirectory(directory);
  try {
    const current = await fsp.lstat(target);
    if (!current.isFile() || current.isSymbolicLink()) {
      throw new Error('Agent enforcement state file is not a regular file.');
    }
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
  }
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await fsp.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fsp.rename(temp, target);
  } catch (error) {
    await fsp.unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function readRecord(target: string): Promise<GateRecord | undefined> {
  try {
    const stat = await fsp.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_GATE_RECORD_BYTES)
      return undefined;
    const parsed: unknown = JSON.parse(await fsp.readFile(target, 'utf8'));
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== AGENT_GATE_SCHEMA_VERSION ||
      (parsed.state !== 'pending' && parsed.state !== 'active') ||
      typeof parsed.host !== 'string' ||
      !(AGENT_ENFORCEMENT_HOSTS as readonly string[]).includes(parsed.host) ||
      typeof parsed.sessionHash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(parsed.sessionHash) ||
      typeof parsed.generation !== 'string' ||
      !/^[a-f0-9-]{36}$/iu.test(parsed.generation) ||
      typeof parsed.updatedAt !== 'string' ||
      typeof parsed.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(parsed.updatedAt)) ||
      !Number.isFinite(Date.parse(parsed.expiresAt)) ||
      Date.parse(parsed.expiresAt) <= Date.parse(parsed.updatedAt) ||
      Date.parse(parsed.expiresAt) - Date.parse(parsed.updatedAt) > GATE_TTL_MS + 1_000
    ) {
      return undefined;
    }
    return parsed as unknown as GateRecord;
  } catch {
    return undefined;
  }
}

async function pruneExpiredSessionRecords(directory: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  const candidates = entries
    .filter(
      (entry) =>
        entry.isFile() && /^(codex|claude|gemini|copilot)-[a-f0-9]{64}\.json$/u.test(entry.name)
    )
    .slice(0, 128);
  for (const entry of candidates) {
    const target = path.join(directory, entry.name);
    const record = await readRecord(target);
    let expired = record ? Date.parse(record.expiresAt) <= now : false;
    if (!record) {
      try {
        const stat = await fsp.lstat(target);
        expired = stat.isFile() && !stat.isSymbolicLink() && now - stat.mtimeMs > GATE_TTL_MS * 2;
      } catch {
        expired = false;
      }
    }
    if (expired) await fsp.unlink(target).catch(() => undefined);
  }
}

/** Invalidate a prior route before a new host prompt is prepared. */
export async function beginAgentEnforcementRequest(input: {
  host: AgentEnforcementHost;
  sessionRef?: string;
}): Promise<{ generation: string; hash: string } | undefined> {
  if (!input.sessionRef) return undefined;
  const hash = sessionHash(input.host, input.sessionRef);
  const directory = stateDirectory();
  await ensurePrivateStateDirectory(directory);
  await pruneExpiredSessionRecords(directory);
  const generation = randomUUID();
  const now = new Date();
  const target = path.join(directory, `${input.host}-${hash}.json`);
  await withSessionRecordLock(target, () =>
    writeRecord(target, {
      schemaVersion: AGENT_GATE_SCHEMA_VERSION,
      state: 'pending',
      host: input.host,
      sessionHash: hash,
      generation,
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + GATE_TTL_MS).toISOString(),
    })
  );
  return { generation, hash };
}

/** Best-effort revoke an older session route if starting the next one fails. */
export async function invalidateAgentEnforcementRequest(input: {
  host: AgentEnforcementHost;
  sessionRef?: string;
}): Promise<void> {
  if (!input.sessionRef) return;
  const target = recordPath(input.host, sessionHash(input.host, input.sessionRef));
  await withSessionRecordLock(target, async () => {
    await fsp.unlink(target).catch((error: unknown) => {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
    });
  });
}

/** Activate only the newest in-flight request after canonical routing succeeds. */
export async function activateAgentEnforcementRoute(input: {
  host: AgentEnforcementHost;
  token?: { generation: string; hash: string };
  projectRoot: string;
  workspaceRoot: string;
  workingDirectory: string;
  routeHash: string;
}): Promise<boolean> {
  if (!input.token || !/^[a-f0-9]{64}$/u.test(input.routeHash)) return false;
  const target = recordPath(input.host, input.token.hash);
  const projectRoot = fs.realpathSync(input.projectRoot);
  const workspaceRoot = fs.realpathSync(input.workspaceRoot);
  const workingDirectory = fs.realpathSync(input.workingDirectory);
  if (
    !isProjectWorkingDirectory(projectRoot, workingDirectory) ||
    !canonicalProjectWorkspaceBinding(projectRoot, workspaceRoot)
  ) {
    return false;
  }
  return withSessionRecordLock(target, async () => {
    const current = await readRecord(target);
    if (
      !current ||
      current.host !== input.host ||
      current.state !== 'pending' ||
      current.generation !== input.token?.generation ||
      current.sessionHash !== input.token?.hash ||
      Date.parse(current.expiresAt) <= Date.now()
    ) {
      return false;
    }
    const now = new Date();
    await writeRecord(target, {
      ...current,
      state: 'active',
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + GATE_TTL_MS).toISOString(),
      projectRoot,
      workspaceRoot,
      workingDirectory,
      routeHash: input.routeHash,
    });
    return true;
  });
}

function parseToolEvent(host: AgentEnforcementHost, payload: unknown): AgentToolEvent | undefined {
  if (!isRecord(payload)) return undefined;
  const eventName = payload.hook_event_name;
  if (
    ((host === 'codex' || host === 'claude') && eventName !== 'PreToolUse') ||
    (host === 'gemini' && eventName !== 'BeforeTool')
  ) {
    return undefined;
  }
  const sessionRef = agentEnforcementSessionRef(payload);
  const cwd = payload.cwd;
  const toolName = payloadField(payload, 'toolName', 'tool_name');
  if (
    !sessionRef ||
    typeof cwd !== 'string' ||
    !path.isAbsolute(cwd) ||
    /[\0\r\n]/u.test(cwd) ||
    Buffer.byteLength(cwd, 'utf8') > 4096 ||
    typeof toolName !== 'string' ||
    !toolName.trim() ||
    toolName.length > 256
  ) {
    return undefined;
  }
  return { sessionHash: sessionHash(host, sessionRef), cwd, toolName };
}

function samePath(left: string, right: string): boolean {
  return normalizeRegistryPath(left) === normalizeRegistryPath(right);
}

function isProjectWorkingDirectory(root: string, target: string): boolean {
  const relative = path.relative(root, target).split(path.sep).join('/') || '.';
  const scoped = scopedProjectPath(root, relative);
  return !!scoped && fs.statSync(scoped).isDirectory();
}

function canonicalProjectWorkspaceBinding(projectRoot: string, workspaceRoot: string): boolean {
  try {
    const canonicalProject = fs.realpathSync(projectRoot);
    const canonicalWorkspace = fs.realpathSync(workspaceRoot);
    const selected = resolveProjectWorkspaceSync({
      startPath: canonicalProject,
      explicitWorkspacePath: canonicalWorkspace,
      requireProjectMembership: true,
      strict: true,
    });
    return Boolean(
      selected?.projectPath &&
      selected.workspacePath &&
      samePath(fs.realpathSync(selected.projectPath), canonicalProject) &&
      samePath(fs.realpathSync(selected.workspacePath), canonicalWorkspace)
    );
  } catch {
    return false;
  }
}

function currentCanonicalBinding(record: GateRecord): boolean {
  if (
    !record.projectRoot ||
    !record.workspaceRoot ||
    !record.workingDirectory ||
    !record.routeHash
  ) {
    return false;
  }
  if (
    !/^[a-f0-9]{64}$/u.test(record.routeHash) ||
    !path.isAbsolute(record.projectRoot) ||
    !path.isAbsolute(record.workspaceRoot) ||
    !path.isAbsolute(record.workingDirectory)
  ) {
    return false;
  }
  try {
    const projectRoot = fs.realpathSync(record.projectRoot);
    const workspaceRoot = fs.realpathSync(record.workspaceRoot);
    const workingDirectory = fs.realpathSync(record.workingDirectory);
    return (
      // Records contain physical paths. Resolving both sides again would
      // accept a directory replaced with a symlink after the handoff.
      !path.relative(record.projectRoot, projectRoot) &&
      !path.relative(record.workspaceRoot, workspaceRoot) &&
      !path.relative(record.workingDirectory, workingDirectory) &&
      isProjectWorkingDirectory(projectRoot, workingDirectory) &&
      canonicalProjectWorkspaceBinding(projectRoot, workspaceRoot)
    );
  } catch {
    return false;
  }
}

function denyResponse(host: AgentEnforcementHost, reason: string): Record<string, unknown> {
  if (host === 'gemini') return { decision: 'deny', reason };
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/** Validate a host event against the short-lived route prepared for this session. */
export async function runAgentToolGate(input: {
  host: AgentEnforcementHost;
  payload: unknown;
}): Promise<AgentToolGateResult> {
  const event = parseToolEvent(input.host, input.payload);
  if (!event) {
    return {
      allowed: false,
      reason: REASON_MISSING_ROUTE,
      response: denyResponse(input.host, REASON_MISSING_ROUTE),
    };
  }
  let allowed = false;
  try {
    const target = recordPath(input.host, event.sessionHash);
    allowed = await withSessionRecordLock(target, async () => {
      const record = await readRecord(target);
      if (
        !record ||
        record.state !== 'active' ||
        record.host !== input.host ||
        record.sessionHash !== event.sessionHash ||
        Date.parse(record.expiresAt) <= Date.now() ||
        !currentCanonicalBinding(record)
      ) {
        return false;
      }
      try {
        return samePath(fs.realpathSync(event.cwd), record.workingDirectory ?? '');
      } catch {
        return false;
      }
    });
  } catch {
    // Lock/state errors fail closed at the native host boundary.
    allowed = false;
  }
  return allowed
    ? { allowed: true, response: {} }
    : {
        allowed: false,
        reason: REASON_MISSING_ROUTE,
        response: denyResponse(input.host, REASON_MISSING_ROUTE),
      };
}

type JsonObject = Record<string, unknown>;

function objectOrEmpty(value: unknown, label: string): JsonObject {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${label} must contain a JSON object.`);
  return { ...value };
}

function configForHost(projectRoot: string, host: AgentEnforcementHost): string {
  const relative =
    host === 'codex'
      ? '.codex/hooks.json'
      : host === 'claude'
        ? '.claude/settings.json'
        : '.gemini/settings.json';
  return path.join(projectRoot, relative);
}

function commandFor(host: AgentEnforcementHost, action: 'handoff' | 'gate'): string {
  return `workspai agent ${action} --for-agent ${host}`;
}

function nativeHookDefinitions(host: AgentEnforcementHost): {
  preflightEvent: string;
  gateEvent: string;
} {
  if (host === 'codex' || host === 'claude') {
    return { preflightEvent: 'UserPromptSubmit', gateEvent: 'PreToolUse' };
  }
  return { preflightEvent: 'BeforeAgent', gateEvent: 'BeforeTool' };
}

function ownedCommand(host: AgentEnforcementHost, event: 'preflight' | 'gate'): string {
  return commandFor(host, event === 'preflight' ? 'handoff' : 'gate');
}

function makeNestedHookGroup(host: AgentEnforcementHost, kind: 'preflight' | 'gate'): JsonObject {
  const command = ownedCommand(host, kind);
  const timeout = kind === 'preflight' ? 45 : 10;
  if (host === 'codex') {
    return {
      hooks: [{ type: 'command', command, timeout }],
    };
  }
  if (host === 'claude') {
    return {
      hooks: [
        {
          type: 'command',
          command,
          timeout,
          ...(kind === 'gate' ? { onFailure: 'block' } : {}),
        },
      ],
    };
  }
  if (host === 'gemini') {
    return {
      ...(kind === 'gate' ? { matcher: '.*' } : {}),
      hooks: [
        { type: 'command', name: `workspai-agent-${kind}`, command, timeout: timeout * 1000 },
      ],
    };
  }
  return {};
}

function stripOwnedNestedHooks(
  value: unknown,
  host: AgentEnforcementHost,
  event: 'preflight' | 'gate'
): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Existing native hook event must be an array.');
  const command = ownedCommand(host, event);
  return value.flatMap((item) => {
    if (!isRecord(item) || !Array.isArray(item.hooks)) return [item];
    const hooks = item.hooks.filter((hook) => !isRecord(hook) || hook.command !== command);
    return hooks.length ? [{ ...item, hooks }] : [];
  });
}

function mergeNativeConfiguration(
  host: AgentEnforcementHost,
  initial: unknown,
  operation: 'install' | 'uninstall'
): JsonObject {
  const config = objectOrEmpty(initial, 'Native agent configuration');
  const hooks = objectOrEmpty(config.hooks, 'Native hooks');
  const events = nativeHookDefinitions(host);
  for (const kind of ['preflight', 'gate'] as const) {
    const event = kind === 'preflight' ? events.preflightEvent : events.gateEvent;
    const retained = stripOwnedNestedHooks(hooks[event], host, kind);
    hooks[event] =
      operation === 'install' ? [...retained, makeNestedHookGroup(host, kind)] : retained;
    if ((hooks[event] as unknown[]).length === 0) delete hooks[event];
  }
  if (Object.keys(hooks).length) config.hooks = hooks;
  else delete config.hooks;
  return config;
}

async function readNativeConfiguration(configPath: string): Promise<JsonObject> {
  try {
    const stat = await fsp.lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Refusing to modify a non-regular host configuration: ${configPath}`);
    }
    if (stat.size > 1024 * 1024) throw new Error('Host hook configuration exceeds 1 MiB.');
    return objectOrEmpty(JSON.parse(await fsp.readFile(configPath, 'utf8')), configPath);
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return {};
    throw error;
  }
}

async function ensureSafeParent(projectRoot: string, target: string): Promise<void> {
  const relative = path.relative(projectRoot, path.dirname(target));
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Agent hook configuration path escapes the selected project.');
  }
  let current = projectRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fsp.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Refusing to write through a non-directory or symlink: ${current}`);
      }
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      await fsp.mkdir(current, { mode: 0o755 });
    }
  }
}

async function writeNativeConfiguration(configPath: string, config: JsonObject): Promise<void> {
  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  const tempPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  let mode = 0o644;
  try {
    const stat = await fsp.lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Refusing to replace a non-regular host configuration: ${configPath}`);
    }
    mode = stat.mode & 0o777;
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
  }
  await fsp.writeFile(tempPath, serialized, { encoding: 'utf8', mode, flag: 'wx' });
  try {
    await fsp.rename(tempPath, configPath);
  } catch (error) {
    await fsp.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function canonicalAdoptedProject(projectPath: string): {
  projectRoot: string;
  workspaceRoot: string;
  relationship: ResolvedProjectWorkspace;
} {
  if (!path.isAbsolute(projectPath)) throw new Error('Project path must be absolute.');
  const projectRoot = fs.realpathSync(projectPath);
  const relationship = resolveProjectWorkspaceSync({
    startPath: projectRoot,
    requireProjectMembership: true,
    strict: true,
  });
  if (!relationship?.projectPath || !relationship.workspacePath) {
    throw new Error(
      'Agent enforcement requires an adopted project with a canonical workspace link.'
    );
  }
  const canonicalProject = fs.realpathSync(relationship.projectPath);
  const workspaceRoot = fs.realpathSync(relationship.workspacePath);
  if (!samePath(canonicalProject, projectRoot)) {
    throw new Error('Select the canonical adopted project root, not a nested directory.');
  }
  return { projectRoot, workspaceRoot, relationship };
}

async function hostAdapterStatus(
  projectRoot: string,
  host: AgentEnforcementHost
): Promise<AgentEnforcementAdapterStatus> {
  const config = configForHost(projectRoot, host);
  let parsed: JsonObject;
  try {
    parsed = await readNativeConfiguration(config);
  } catch {
    return {
      host,
      config: path.relative(projectRoot, config).split(path.sep).join('/'),
      preflight: 'invalid',
      preToolGate: 'invalid',
      hostActivation: 'not-observed',
    };
  }
  const definitions = nativeHookDefinitions(host);
  const hasHook = (event: string, kind: 'preflight' | 'gate'): boolean => {
    const value = (parsed.hooks as JsonObject | undefined)?.[event];
    if (!Array.isArray(value)) return false;
    const command = ownedCommand(host, kind);
    return value.some((entry) => {
      return (
        isRecord(entry) &&
        Array.isArray(entry.hooks) &&
        entry.hooks.some((hook) => isRecord(hook) && hook.command === command)
      );
    });
  };
  return {
    host,
    config: path.relative(projectRoot, config).split(path.sep).join('/'),
    preflight: hasHook(definitions.preflightEvent, 'preflight') ? 'installed' : 'missing',
    preToolGate: hasHook(definitions.gateEvent, 'gate') ? 'installed' : 'missing',
    hostActivation: 'not-observed',
  };
}

export async function manageAgentEnforcementAdapters(input: {
  operation: 'install' | 'uninstall' | 'status';
  projectPath: string;
  hosts: readonly AgentEnforcementHost[];
}): Promise<AgentEnforcementInstallResult> {
  const { projectRoot, workspaceRoot } = canonicalAdoptedProject(input.projectPath);
  const adapters: AgentEnforcementAdapterStatus[] = [];
  for (const host of input.hosts) {
    const configPath = configForHost(projectRoot, host);
    if (input.operation !== 'status') {
      let configExists = true;
      try {
        await fsp.lstat(configPath);
      } catch (error) {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error;
        configExists = false;
      }
      if (input.operation !== 'uninstall' || configExists) {
        await ensureSafeParent(projectRoot, configPath);
        const existing = await readNativeConfiguration(configPath);
        const merged = mergeNativeConfiguration(host, existing, input.operation);
        await writeNativeConfiguration(configPath, merged);
      }
    }
    adapters.push(await hostAdapterStatus(projectRoot, host));
  }
  return {
    schemaVersion: 'workspai.agent-enforcement-install.v1',
    operation: input.operation,
    project: path.basename(projectRoot),
    workspace: path.basename(workspaceRoot),
    adapters,
  };
}

/** Utility used by native hook tests or host launchers to parse a bounded event. */
export async function readAgentEnforcementInput(stream: AsyncIterable<Buffer>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > MAX_GATE_INPUT_BYTES) throw new Error('Agent gate input exceeds its byte limit.');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
