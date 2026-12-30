import type { WorkspaceModel } from './workspace-model.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';

import fsExtra from 'fs-extra';

import {
  WORKSPACE_EXPLAIN_REPORT_PATH,
  WORKSPACE_SKILLS_INDEX_PATH,
} from './contracts/workspace-artifact-paths.js';
import {
  isWorkspaceExplainReport,
  parseWorkspaceExplainTarget,
  type WorkspaceExplainTarget,
} from './contracts/workspace-explain-contract.js';
import { buildWorkspaceExplain } from './workspace-explain.js';
import { WORKSPACE_CONTEXT_AGENT_REPORT_PATH } from './workspace-context.js';
import { WORKSPACE_MODEL_REPORT_PATH } from './workspace-model.js';
import { WORKSPACE_VERIFY_REPORT_PATH } from './workspace-verify.js';
import {
  WORKSPACE_CONTRACT_PATH,
  WORKSPACE_CONTRACT_VERIFY_REPORT_PATH,
  type WorkspaceContract,
} from './utils/workspace-contract.js';
import { normalizeRegistryPath } from './utils/registry-path.js';
import { isInsideProject } from './utils/scoped-project-path.js';
import {
  isLeakedWorkspaceRelativePath,
  isPortableExternalProjectIdentity,
  resolveWorkspaceProjectFilesystemPath,
} from './utils/workspace-project-paths.js';
import { firstExistingWorkspaceArtifactPath } from './utils/artifact-path-compat.js';
import {
  WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMA_CONTRACTS,
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  type WorkspaceIntelligenceArtifactId,
} from './contracts/workspace-intelligence-runtime-registry.js';
import { assertJsonSchemaContract } from './utils/json-schema-contract.js';
import { toWorkspaiArtifactPath } from './utils/workspace-paths.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import { readWorkspaceKnowledgeGraphSnapshot } from './workspace-knowledge-graph-snapshot.js';
import {
  queryKnowledgeEntities,
  queryKnowledgeEvidence,
  queryKnowledgePath,
  searchKnowledgeGraph,
} from './graph-package-query-adapter.js';
import {
  inspectProofCarryingChange,
  listProofCarryingChanges,
  validateProofCarryingChangeCapsule,
} from './proof-carrying-change.js';
import {
  buildAgentActionReceipt,
  buildAgentCapabilityCatalog,
  findMcpCapability,
  workspaceMcpTools,
  type AgentCapabilityEffect,
  type AgentCapabilityOwner,
  type AgentCapabilityScope,
} from './contracts/agent-capability-contract.js';
import { validateMcpCapabilityInput } from './contracts/agent-capability-validation.js';

const AGENT_REPORTS_INDEX_PATH = WORKSPACE_INTELLIGENCE_ARTIFACTS.agentIndex;
const ARTIFACT_SCHEMA_CONTRACT_BY_PATH = new Map<string, string>(
  (Object.keys(WORKSPACE_INTELLIGENCE_ARTIFACTS) as WorkspaceIntelligenceArtifactId[]).flatMap(
    (artifactId) => {
      const schemaContract = WORKSPACE_INTELLIGENCE_ARTIFACT_SCHEMA_CONTRACTS[artifactId];
      return schemaContract
        ? [[WORKSPACE_INTELLIGENCE_ARTIFACTS[artifactId], schemaContract] as [string, string]]
        : [];
    }
  )
);

function explainTargetsMatch(
  cached: WorkspaceExplainTarget,
  requested: WorkspaceExplainTarget
): boolean {
  if (cached.kind !== requested.kind) {
    return false;
  }
  if (cached.kind === 'project' && requested.kind === 'project') {
    return cached.project.toLowerCase() === requested.project.toLowerCase();
  }
  if (cached.kind === 'blocker' && requested.kind === 'blocker') {
    return cached.blockerId === requested.blockerId;
  }
  if (cached.kind === 'trace' && requested.kind === 'trace') {
    return cached.diffRef === requested.diffRef;
  }
  return true;
}

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
};

type McpTool = ReturnType<typeof workspaceMcpTools>[number];

const READ_TOOLS: McpTool[] = workspaceMcpTools();

function isSafeRelativePath(relativePath: string): boolean {
  const normalized = relativePath.trim().replace(/\\/g, '/');
  return (
    normalized.length > 0 &&
    !path.isAbsolute(normalized) &&
    !normalized.split('/').includes('..') &&
    (normalized.startsWith('.workspai/') || normalized.startsWith('.rapidkit/'))
  );
}

async function readJsonArtifact(
  workspacePath: string,
  relativePath: string
): Promise<unknown | null> {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(`Unsafe artifact path: ${relativePath}`);
  }
  const canonicalRelativePath = toWorkspaiArtifactPath(relativePath);
  if (canonicalRelativePath === WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph) {
    if (!(await firstExistingWorkspaceArtifactPath(workspacePath, relativePath))) return null;
    // One authoritative read: avoid a second full graph/model parse and
    // duplicate schema/source-binding checks before the shared snapshot reader.
    const snapshot = await readWorkspaceKnowledgeGraphSnapshot(workspacePath);
    if (snapshot.status === 'hit') return snapshot.graph;
    if (snapshot.reason === 'missing-graph') return null;
    if (snapshot.reason === 'missing-model')
      throw new Error('Workspace knowledge graph cannot be consumed without its source model.');
    throw new Error(`Workspace knowledge graph requires refresh (${snapshot.reason}).`);
  }
  const absolutePath =
    (await firstExistingWorkspaceArtifactPath(workspacePath, relativePath)) ??
    path.join(workspacePath, relativePath);
  if (!(await fsExtra.pathExists(absolutePath))) return null;
  const payload = await fsExtra.readJson(absolutePath);
  const schemaContract = ARTIFACT_SCHEMA_CONTRACT_BY_PATH.get(canonicalRelativePath);
  if (schemaContract)
    assertJsonSchemaContract(payload, schemaContract, `MCP artifact ${canonicalRelativePath}`);
  return payload;
}

/** Resolve a model identity in this MCP server's workspace, never relative to the host cwd. */
async function taskProjectBinding(workspacePath: string, projectId: string) {
  const model = (await readJsonArtifact(
    workspacePath,
    WORKSPACE_INTELLIGENCE_ARTIFACTS.model
  )) as WorkspaceModel | null;
  const matches = model?.projects.filter(({ name }) => name === projectId) ?? [];
  if (matches.length !== 1) {
    throw new Error(
      'Expected one canonical workspace project matching the exact id. Read the workspace model and retry with its project name.'
    );
  }
  const [project] = matches;
  const mismatch = new Error(
    'The workspace model and local project registration do not identify the same source. Verify the workspace contract and refresh the model before retrying.'
  );
  if (!project.path.trim() || isLeakedWorkspaceRelativePath(project.path)) throw mismatch;
  const external = isPortableExternalProjectIdentity(project.path);
  const contract = (await readJsonArtifact(
    workspacePath,
    WORKSPACE_CONTRACT_PATH
  )) as WorkspaceContract | null;
  const members =
    contract?.projects.filter(
      ({ slug, relativePath }) => slug === projectId || relativePath === project.path
    ) ?? [];
  const [member] = members;
  if (
    members.length > 1 ||
    (member && (member.slug !== projectId || member.relativePath !== project.path)) ||
    (external && (!member?.externalPath || !path.isAbsolute(member.externalPath)))
  ) {
    throw mismatch;
  }

  // An external/... identity is portable metadata. A same-named local folder
  // or an old absolutePath from another machine must never become its source.
  const projectPath = resolveWorkspaceProjectFilesystemPath(workspacePath, project.path);
  const root = normalizeRegistryPath(projectPath);
  if (
    (!external && !isInsideProject(normalizeRegistryPath(workspacePath), root)) ||
    (member?.externalPath && normalizeRegistryPath(member.externalPath) !== root) ||
    (project.absolutePath && normalizeRegistryPath(project.absolutePath) !== root) ||
    !(await fsExtra.stat(root).catch(() => undefined))?.isDirectory()
  ) {
    throw mismatch;
  }
  return {
    projectPath: root,
    canonicalWorkspacePath: path.resolve(workspacePath),
    ...(external ? { expectedWorkspacePath: workspacePath } : {}),
  };
}

async function collectBlockers(workspacePath: string): Promise<{
  blockingReasons: string[];
  sources: Array<{ artifact: string; reasons: string[] }>;
}> {
  const sources: Array<{ artifact: string; reasons: string[] }> = [];
  const merged = new Set<string>();

  const verify = (await readJsonArtifact(workspacePath, WORKSPACE_VERIFY_REPORT_PATH)) as {
    blockingReasons?: string[];
  } | null;
  const verifyReasons = (verify?.blockingReasons ?? []).filter(
    (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
  );
  if (verifyReasons.length > 0) {
    sources.push({ artifact: WORKSPACE_VERIFY_REPORT_PATH, reasons: verifyReasons });
    for (const reason of verifyReasons) {
      merged.add(reason);
    }
  }

  const explain = await readJsonArtifact(workspacePath, WORKSPACE_EXPLAIN_REPORT_PATH);
  if (isWorkspaceExplainReport(explain)) {
    const explainReasons = (explain.blockingReasons ?? []).filter(
      (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
    );
    if (explainReasons.length > 0) {
      sources.push({ artifact: WORKSPACE_EXPLAIN_REPORT_PATH, reasons: explainReasons });
      for (const reason of explainReasons) {
        merged.add(reason);
      }
    }
  }

  const contractVerify = (await readJsonArtifact(
    workspacePath,
    WORKSPACE_CONTRACT_VERIFY_REPORT_PATH
  )) as { status?: string; violations?: string[] } | null;
  const contractViolations = (contractVerify?.violations ?? []).filter(
    (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
  );
  if (
    contractViolations.length > 0 ||
    String(contractVerify?.status ?? '').toLowerCase() === 'failed'
  ) {
    const reasons =
      contractViolations.length > 0
        ? contractViolations
        : ['Workspace contract verification failed'];
    sources.push({ artifact: WORKSPACE_CONTRACT_VERIFY_REPORT_PATH, reasons });
    for (const reason of reasons) {
      merged.add(reason);
    }
  }

  return { blockingReasons: [...merged], sources };
}

async function invokeTool(
  workspacePath: string,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const capability = findMcpCapability(name);
  if (!capability) throw new Error(`Unknown tool: ${name}`);
  switch (capability.id) {
    case 'agent.capabilities.search':
      return buildAgentCapabilityCatalog({
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
        ...(typeof args.scope === 'string' ? { scope: args.scope as AgentCapabilityScope } : {}),
        ...(typeof args.effect === 'string'
          ? { effect: args.effect as AgentCapabilityEffect }
          : {}),
        ...(typeof args.owner === 'string' ? { owner: args.owner as AgentCapabilityOwner } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        includeSchemas: args.includeSchemas === true,
      });
    case 'workspace.model.read':
      return readJsonArtifact(workspacePath, WORKSPACE_MODEL_REPORT_PATH);
    case 'workspace.graph.read':
      return readJsonArtifact(workspacePath, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph);
    case 'workspace.evaluation.read':
      return readJsonArtifact(
        workspacePath,
        args.live === true
          ? WORKSPACE_INTELLIGENCE_ARTIFACTS.evaluationLive
          : WORKSPACE_INTELLIGENCE_ARTIFACTS.evaluationLastRun
      );
    case 'workspace.graph.entities': {
      const graph = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph
      )) as WorkspaceKnowledgeGraph | null;
      if (!graph) return null;
      const kind = String(args.kind ?? '').trim();
      return {
        schemaVersion: graph.schemaVersion,
        generatedAt: graph.generatedAt,
        entities: queryKnowledgeEntities(graph, kind || undefined),
      };
    }
    case 'workspace.graph.search': {
      const graph = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph
      )) as WorkspaceKnowledgeGraph | null;
      if (!graph) return null;
      const rawLimit = typeof args.limit === 'number' ? args.limit : Number(args.limit ?? 12);
      return searchKnowledgeGraph(graph, {
        query: String(args.query ?? ''),
        ...(typeof args.kind === 'string' && args.kind.trim() ? { kind: args.kind.trim() } : {}),
        ...(typeof args.projectId === 'string' && args.projectId.trim()
          ? { projectId: args.projectId.trim() }
          : {}),
        limit: Number.isFinite(rawLimit) ? rawLimit : 12,
        projection: 'agent',
      });
    }
    case 'project.task-context.prepare': {
      const projectId = String(args.projectId ?? '').trim();
      const binding = await taskProjectBinding(workspacePath, projectId);
      const { buildAgentTaskContext } = await import('./agent-task-context.js');
      const context = await buildAgentTaskContext({
        ...binding,
        task: String(args.task ?? ''),
        ...(typeof args.path === 'string' ? { path: args.path } : {}),
        limit: typeof args.limit === 'number' ? args.limit : 8,
        maxBytes: typeof args.maxBytes === 'number' ? args.maxBytes : undefined,
      });
      if ('scope' in context && context.scope.project !== projectId) {
        throw new Error('The task scope changed. Verify the project id and workspace membership.');
      }
      return context;
    }
    case 'workspace.graph.evidence': {
      const graph = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph
      )) as WorkspaceKnowledgeGraph | null;
      if (!graph) return null;
      return queryKnowledgeEvidence(graph, String(args.query ?? ''));
    }
    case 'workspace.graph.path': {
      const graph = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph
      )) as WorkspaceKnowledgeGraph | null;
      if (!graph) return null;
      return queryKnowledgePath(graph, String(args.from ?? ''), String(args.to ?? ''));
    }
    case 'workspace.evidence-index.read':
      return readJsonArtifact(workspacePath, AGENT_REPORTS_INDEX_PATH);
    case 'workspace.blockers.read':
      return collectBlockers(workspacePath);
    case 'workspace.safe-commands.read': {
      const context = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_CONTEXT_AGENT_REPORT_PATH
      )) as { safeCommands?: unknown[] } | null;
      return { safeCommands: context?.safeCommands ?? [] };
    }
    case 'project.context.read': {
      const context = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_CONTEXT_AGENT_REPORT_PATH
      )) as {
        scope?: { activeProject?: string | null; requested?: string };
        projects?: Array<Record<string, unknown>>;
        workspace?: Record<string, unknown>;
        safeCommands?: unknown[];
        validation?: Record<string, unknown>;
      } | null;
      if (!context) {
        return null;
      }
      const projectFilter = String(args.project ?? '').trim();
      const activeProject = context.scope?.activeProject ?? undefined;
      const targetName = projectFilter || activeProject;
      const projects = Array.isArray(context.projects) ? context.projects : [];
      const project =
        targetName &&
        projects.find(
          (entry) =>
            typeof entry.name === 'string' && entry.name.toLowerCase() === targetName.toLowerCase()
        );
      return {
        workspace: context.workspace ?? null,
        scope: context.scope ?? null,
        validation: context.validation ?? null,
        project: project ?? null,
        safeCommands: context.safeCommands ?? [],
      };
    }
    case 'workspace.artifact.read': {
      const relativePath = String(args.relativePath ?? '').trim();
      return readJsonArtifact(workspacePath, relativePath);
    }
    case 'workspace.skills-index.read':
      return readJsonArtifact(workspacePath, WORKSPACE_SKILLS_INDEX_PATH);
    case 'workspace.explain.read': {
      const targetRaw = String(args.target ?? 'release-blocked').trim();
      const target = parseWorkspaceExplainTarget(targetRaw);
      if (!target) {
        throw new Error(`Invalid explain target: ${targetRaw}`);
      }
      const lastRun = await readJsonArtifact(workspacePath, WORKSPACE_EXPLAIN_REPORT_PATH);
      if (isWorkspaceExplainReport(lastRun) && explainTargetsMatch(lastRun.target, target)) {
        return lastRun;
      }
      return buildWorkspaceExplain({ workspacePath, target });
    }
    case 'workspace.changes.list':
      return listProofCarryingChanges({ workspacePath });
    case 'workspace.change.read':
      return inspectProofCarryingChange({
        workspacePath,
        changeId: String(args.changeId ?? '').trim(),
        operation: 'status',
      });
    case 'workspace.change.validate':
      return validateProofCarryingChangeCapsule({
        workspacePath,
        changeId: String(args.changeId ?? '').trim(),
      });
    default:
      throw new Error(`Capability has no MCP dispatcher: ${capability.id}`);
  }
}

const MCP_MODERN_PROTOCOL_VERSION = '2026-07-28';
const MCP_LEGACY_PROTOCOL_VERSIONS = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
] as const;
const MCP_SERVER_INFO = { name: 'workspai-workspace-mcp', version: '1.0.0' } as const;

function requestProtocolVersion(request: JsonRpcRequest): string | undefined {
  const metadata = request.params?._meta;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const version = (metadata as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'];
  return typeof version === 'string' ? version : undefined;
}

function modernResult(result: unknown, modern: boolean): unknown {
  if (!modern || !result || typeof result !== 'object' || Array.isArray(result)) return result;
  return {
    ...(result as Record<string, unknown>),
    _meta: {
      ...(((result as Record<string, unknown>)._meta as Record<string, unknown> | undefined) ?? {}),
      'io.modelcontextprotocol/serverInfo': MCP_SERVER_INFO,
    },
  };
}

function writeResponse(
  id: number | string | null | undefined,
  result: unknown,
  modern = false
): void {
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result: modernResult(result, modern) })}\n`
  );
}

function writeError(id: number | string | null | undefined, message: string, code = -32000): void {
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message },
    })}\n`
  );
}

function toolResult(
  data: unknown,
  receipt: ReturnType<typeof buildAgentActionReceipt>
): Record<string, unknown> {
  const structuredContent = { data };
  return {
    content: [{ type: 'text', text: JSON.stringify({ data, receipt }, null, 2) }],
    structuredContent,
    _meta: { 'workspai.dev/action-receipt': receipt },
    isError: false,
  };
}

function toolError(
  code: string,
  message: string,
  receipt: ReturnType<typeof buildAgentActionReceipt>
): Record<string, unknown> {
  const structuredContent = { error: { code, message } };
  return {
    content: [
      { type: 'text', text: message },
      { type: 'text', text: JSON.stringify({ receipt }, null, 2) },
    ],
    structuredContent,
    _meta: { 'workspai.dev/action-receipt': receipt },
    isError: true,
  };
}

function invocationScope(tool: McpTool, args: Record<string, unknown>): AgentCapabilityScope {
  const capability = findMcpCapability(tool.name);
  if (!capability) return 'cli';
  if (
    tool.name === 'prepareProjectTaskContext' ||
    (tool.name === 'searchWorkspaceGraph' && typeof args.projectId === 'string') ||
    (tool.name === 'getProjectContext' && typeof args.project === 'string')
  ) {
    return 'project';
  }
  return capability.scopes.includes('workspace') ? 'workspace' : (capability.scopes[0] ?? 'cli');
}

function invocationReceipt(
  tool: McpTool,
  args: Record<string, unknown>,
  workspacePath: string,
  startedAt: string,
  status: 'succeeded' | 'failed',
  result: unknown
): ReturnType<typeof buildAgentActionReceipt> {
  const capability = findMcpCapability(tool.name);
  if (!capability) throw new Error(`Unknown capability for MCP tool: ${tool.name}`);
  const binding = capability.bindings.find(
    (candidate) =>
      candidate.protocol === 'mcp' &&
      candidate.server === 'workspai-workspace-mcp' &&
      candidate.name === tool.name
  );
  if (!binding || capability.effects.length !== 1) {
    throw new Error(`Capability invocation binding or effect is ambiguous: ${capability.id}`);
  }
  const [effect] = capability.effects;
  if (!effect || !capability.scopes.includes(invocationScope(tool, args))) {
    throw new Error(`Capability descriptor does not declare this invocation: ${capability.id}`);
  }
  const scope = invocationScope(tool, args);
  const projectReference =
    scope === 'project' ? String(args.projectId ?? args.project ?? 'active-project') : 'workspace';
  const scopeReference = createHash('sha256')
    .update(`${path.resolve(workspacePath)}\0${scope}\0${projectReference}`, 'utf8')
    .digest('hex');
  return buildAgentActionReceipt({
    capabilityId: capability.id,
    capabilityRevision: capability.revision,
    binding,
    scope: { kind: scope, reference: `sha256:${scopeReference}` },
    effect,
    startedAt,
    completedAt: new Date().toISOString(),
    status,
    result,
    enforcementOwner: 'agent-host',
  });
}

function validateToolArguments(tool: McpTool, args: Record<string, unknown>): string | null {
  return validateMcpCapabilityInput(tool.name, args);
}

export async function runWorkspaceMcpServe(input: { workspacePath: string }): Promise<void> {
  const workspacePath = path.resolve(input.workspacePath);
  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeError(null, 'Invalid JSON-RPC request', -32700);
      continue;
    }
    const { id, method, params } = request;
    const modern = requestProtocolVersion(request) === MCP_MODERN_PROTOCOL_VERSION;
    try {
      if (method === 'server/discover') {
        writeResponse(
          id,
          {
            resultType: 'complete',
            supportedVersions: [MCP_MODERN_PROTOCOL_VERSION],
            capabilities: { tools: { listChanged: false } },
            instructions:
              'Use searchAgentCapabilities to discover versioned tool contracts, then use bounded Workspai graph search before requesting complete workspace artifacts. Tool-call receipts report only observed server execution; they do not prove model compliance or task completion.',
          },
          true
        );
        continue;
      }
      if (method === 'initialize') {
        const requestedVersion =
          typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined;
        const protocolVersion = MCP_LEGACY_PROTOCOL_VERSIONS.includes(
          requestedVersion as (typeof MCP_LEGACY_PROTOCOL_VERSIONS)[number]
        )
          ? requestedVersion
          : MCP_LEGACY_PROTOCOL_VERSIONS.at(-1);
        writeResponse(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: MCP_SERVER_INFO,
        });
        continue;
      }
      if (method === 'notifications/initialized') {
        continue;
      }
      if (method === 'tools/list') {
        writeResponse(
          id,
          {
            tools: READ_TOOLS.map((tool) => ({
              name: tool.name,
              title: tool.title,
              description: tool.description,
              inputSchema: tool.inputSchema,
              outputSchema: tool.outputSchema,
              annotations: tool.annotations,
              _meta: tool._meta,
            })),
          },
          modern
        );
        continue;
      }
      if (method === 'tools/call') {
        const toolName = String(params?.name ?? '');
        const tool = READ_TOOLS.find((candidate) => candidate.name === toolName);
        if (!tool) {
          writeError(id, `Unknown tool: ${toolName}`, -32602);
          continue;
        }
        if (
          params?.arguments !== undefined &&
          (!params.arguments ||
            typeof params.arguments !== 'object' ||
            Array.isArray(params.arguments))
        ) {
          writeError(id, 'Tool arguments must be an object', -32602);
          continue;
        }
        const toolArgs =
          params?.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        const startedAt = new Date().toISOString();
        const validationError = validateToolArguments(tool, toolArgs);
        if (validationError) {
          const error = { code: 'invalid_arguments', message: validationError };
          writeResponse(
            id,
            toolError(
              error.code,
              error.message,
              invocationReceipt(tool, toolArgs, workspacePath, startedAt, 'failed', { error })
            ),
            modern
          );
          continue;
        }
        try {
          const content = await invokeTool(workspacePath, toolName, toolArgs);
          if (content == null) {
            const error = {
              code: 'artifact_not_found',
              message: `${toolName} returned no current workspace data`,
            };
            writeResponse(
              id,
              toolError(
                error.code,
                error.message,
                invocationReceipt(tool, toolArgs, workspacePath, startedAt, 'failed', { error })
              ),
              modern
            );
          } else {
            writeResponse(
              id,
              toolResult(
                content,
                invocationReceipt(tool, toolArgs, workspacePath, startedAt, 'succeeded', {
                  data: content,
                })
              ),
              modern
            );
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failure = { code: 'tool_execution_failed', message };
          writeResponse(
            id,
            toolError(
              failure.code,
              failure.message,
              invocationReceipt(tool, toolArgs, workspacePath, startedAt, 'failed', {
                error: failure,
              })
            ),
            modern
          );
        }
        continue;
      }
      writeError(id, `Unsupported method: ${method ?? 'unknown'}`, -32601);
    } catch (error) {
      writeError(id, error instanceof Error ? error.message : String(error));
    }
  }
}

export { READ_TOOLS as WORKSPACE_MCP_READ_TOOLS };

/** @internal Test helper — invokes one MCP read tool without JSON-RPC framing. */
export async function invokeMcpToolForTest(
  workspacePath: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<unknown> {
  const validationError = validateMcpCapabilityInput(name, args);
  if (validationError) throw new Error(validationError);
  return invokeTool(path.resolve(workspacePath), name, args);
}
