import type { WorkspaceModel } from './workspace-model.js';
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
import { WORKSPACE_CONTRACT_VERIFY_REPORT_PATH } from './utils/workspace-contract.js';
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

type McpTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
  outputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
};

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    data: true,
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['code', 'message'],
      additionalProperties: false,
    },
  },
  oneOf: [{ required: ['data'] }, { required: ['error'] }],
  additionalProperties: false,
} as const;

const READ_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const READ_TOOLS: McpTool[] = (
  [
    {
      name: 'getWorkspaceModel',
      description: 'Read workspace-model.json',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'getWorkspaceKnowledgeGraph',
      description: 'Read the current proof-backed workspace knowledge graph artifact',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'getWorkspaceEvaluation',
      description:
        'Read the live or finalized provenance-aware model usage and verified-outcome report',
      inputSchema: {
        type: 'object',
        properties: {
          live: {
            type: 'boolean',
            description: 'Read the live report instead of the finalized last-run report',
          },
        },
      },
    },
    {
      name: 'queryWorkspaceEntities',
      description: 'List workspace knowledge entities, optionally filtered by kind',
      inputSchema: {
        type: 'object',
        properties: { kind: { type: 'string', description: 'Optional entity kind' } },
      },
    },
    {
      name: 'searchWorkspaceGraph',
      description: 'Return bounded, proof-carrying workspace context matching a text query',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text, path, symbol, service, or concept to find' },
          kind: { type: 'string', description: 'Optional entity kind filter' },
          projectId: { type: 'string', description: 'Optional canonical project id filter' },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 12 },
        },
        required: ['query'],
      },
    },
    {
      name: 'prepareProjectTaskContext',
      description:
        'Prepare bounded, read-only grounding, project Graph evidence and nearest manifest-backed checks for one task; missing Workspai evidence does not block native project work',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', minLength: 1, maxLength: 4096 },
          projectId: {
            type: 'string',
            minLength: 1,
            description: 'Exact registered project id from the canonical workspace model',
          },
          path: {
            type: 'string',
            description:
              'Optional project-relative source or manifest path for lifecycle selection',
          },
          limit: { type: 'integer', minimum: 1, maximum: 12, default: 8 },
          maxBytes: { type: 'integer', minimum: 8192, maximum: 131072, default: 32768 },
        },
        required: ['task', 'projectId'],
      },
    },
    {
      name: 'getWorkspaceGraphEvidence',
      description: 'Resolve portable evidence for a knowledge graph entity or relation',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
    {
      name: 'findWorkspaceGraphPath',
      description: 'Find a shortest proof-carrying path between two workspace entities',
      inputSchema: {
        type: 'object',
        properties: { from: { type: 'string' }, to: { type: 'string' } },
        required: ['from', 'to'],
      },
    },
    {
      name: 'getEvidenceIndex',
      description: 'Read agent reports INDEX.json',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'getBlockers',
      description: 'Aggregate blocking reasons from verify, explain, and contract-verify reports',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'getSafeCommands',
      description: 'Read safe commands from workspace-context-agent.json',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'getProjectContext',
      description: 'Read scoped project context from workspace-context-agent.json',
      inputSchema: {
        type: 'object',
        properties: {
          project: {
            type: 'string',
            description: 'Optional project name; defaults to active scope',
          },
        },
      },
    },
    {
      name: 'getArtifact',
      description: 'Read one workspace-relative artifact path',
      inputSchema: {
        type: 'object',
        properties: { relativePath: { type: 'string' } },
        required: ['relativePath'],
      },
    },
    {
      name: 'listOperationalSkills',
      description: 'Read workspace-skills-index.json',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'getWorkspaceExplain',
      description: 'Build or read workspace explain report',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description:
              'release-blocked | project:<name> | blocker:<id> | trace:<diffRef> | <project>',
          },
        },
      },
    },
    {
      name: 'listProofCarryingChanges',
      description:
        'List proof-carrying changes with lifecycle, assurance, blockers, and integrity state',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'getProofCarryingChange',
      description:
        'Read the ledger-derived state and architecture-aware assurance capsule for one change',
      inputSchema: {
        type: 'object',
        properties: {
          changeId: { type: 'string', description: 'Canonical proof-carrying change id' },
        },
        required: ['changeId'],
      },
    },
    {
      name: 'validateProofCarryingChange',
      description:
        'Replay and validate one proof-carrying capsule and all hash-bound evidence references',
      inputSchema: {
        type: 'object',
        properties: {
          changeId: { type: 'string', description: 'Canonical proof-carrying change id' },
        },
        required: ['changeId'],
      },
    },
  ] as Array<{
    name: string;
    description: string;
    inputSchema: Omit<McpTool['inputSchema'], 'additionalProperties'>;
  }>
).map((tool) => ({
  ...tool,
  title: tool.name.replace(/([a-z])([A-Z])/g, '$1 $2'),
  inputSchema: { ...tool.inputSchema, additionalProperties: false as const },
  outputSchema: TOOL_OUTPUT_SCHEMA,
  annotations: READ_TOOL_ANNOTATIONS,
}));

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
  switch (name) {
    case 'getWorkspaceModel':
      return readJsonArtifact(workspacePath, WORKSPACE_MODEL_REPORT_PATH);
    case 'getWorkspaceKnowledgeGraph':
      return readJsonArtifact(workspacePath, WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph);
    case 'getWorkspaceEvaluation':
      return readJsonArtifact(
        workspacePath,
        args.live === true
          ? WORKSPACE_INTELLIGENCE_ARTIFACTS.evaluationLive
          : WORKSPACE_INTELLIGENCE_ARTIFACTS.evaluationLastRun
      );
    case 'queryWorkspaceEntities': {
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
    case 'searchWorkspaceGraph': {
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
    case 'prepareProjectTaskContext': {
      const model = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_INTELLIGENCE_ARTIFACTS.model
      )) as WorkspaceModel | null;
      const projectId = String(args.projectId ?? '').trim();
      const project = model?.projects.find((candidate) => candidate.name === projectId);
      if (!project) {
        throw new Error(
          `No canonical workspace project matches the exact id "${projectId}". Read the workspace model and retry with its project name.`
        );
      }
      const projectPath = path.isAbsolute(project.path)
        ? project.path
        : path.resolve(workspacePath, project.path);
      const { buildAgentTaskContext } = await import('./agent-task-context.js');
      return buildAgentTaskContext({
        projectPath,
        task: String(args.task ?? ''),
        ...(typeof args.path === 'string' ? { path: args.path } : {}),
        limit: typeof args.limit === 'number' ? args.limit : 8,
        maxBytes: typeof args.maxBytes === 'number' ? args.maxBytes : undefined,
      });
    }
    case 'getWorkspaceGraphEvidence': {
      const graph = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph
      )) as WorkspaceKnowledgeGraph | null;
      if (!graph) return null;
      return queryKnowledgeEvidence(graph, String(args.query ?? ''));
    }
    case 'findWorkspaceGraphPath': {
      const graph = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_INTELLIGENCE_ARTIFACTS.knowledgeGraph
      )) as WorkspaceKnowledgeGraph | null;
      if (!graph) return null;
      return queryKnowledgePath(graph, String(args.from ?? ''), String(args.to ?? ''));
    }
    case 'getEvidenceIndex':
      return readJsonArtifact(workspacePath, AGENT_REPORTS_INDEX_PATH);
    case 'getBlockers':
      return collectBlockers(workspacePath);
    case 'getSafeCommands': {
      const context = (await readJsonArtifact(
        workspacePath,
        WORKSPACE_CONTEXT_AGENT_REPORT_PATH
      )) as { safeCommands?: unknown[] } | null;
      return { safeCommands: context?.safeCommands ?? [] };
    }
    case 'getProjectContext': {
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
    case 'getArtifact': {
      const relativePath = String(args.relativePath ?? '').trim();
      return readJsonArtifact(workspacePath, relativePath);
    }
    case 'listOperationalSkills':
      return readJsonArtifact(workspacePath, WORKSPACE_SKILLS_INDEX_PATH);
    case 'getWorkspaceExplain': {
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
    case 'listProofCarryingChanges':
      return listProofCarryingChanges({ workspacePath });
    case 'getProofCarryingChange':
      return inspectProofCarryingChange({
        workspacePath,
        changeId: String(args.changeId ?? '').trim(),
        operation: 'status',
      });
    case 'validateProofCarryingChange':
      return validateProofCarryingChangeCapsule({
        workspacePath,
        changeId: String(args.changeId ?? '').trim(),
      });
    default:
      throw new Error(`Unknown tool: ${name}`);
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

function toolResult(data: unknown): Record<string, unknown> {
  const structuredContent = { data };
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
    isError: false,
  };
}

function toolError(code: string, message: string): Record<string, unknown> {
  const structuredContent = { error: { code, message } };
  return {
    content: [{ type: 'text', text: message }],
    structuredContent,
    isError: true,
  };
}

function validateToolArguments(tool: McpTool, args: Record<string, unknown>): string | null {
  for (const required of tool.inputSchema.required ?? []) {
    if (!(required in args)) return `Missing required argument: ${required}`;
  }
  for (const [key, value] of Object.entries(args)) {
    const property = tool.inputSchema.properties[key] as Record<string, unknown> | undefined;
    if (!property) return `Unknown argument for ${tool.name}: ${key}`;
    if (property.type === 'string' && typeof value !== 'string') {
      return `Argument ${key} must be a string`;
    }
    if (property.type === 'boolean' && typeof value !== 'boolean') {
      return `Argument ${key} must be a boolean`;
    }
    if (property.type === 'integer' && (!Number.isInteger(value) || typeof value !== 'number')) {
      return `Argument ${key} must be an integer`;
    }
    if (typeof value === 'number') {
      if (typeof property.minimum === 'number' && value < property.minimum) {
        return `Argument ${key} must be at least ${property.minimum}`;
      }
      if (typeof property.maximum === 'number' && value > property.maximum) {
        return `Argument ${key} must be at most ${property.maximum}`;
      }
    }
  }
  return null;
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
              'Use bounded Workspai graph search before requesting complete workspace artifacts.',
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
        const validationError = validateToolArguments(tool, toolArgs);
        if (validationError) {
          writeResponse(id, toolError('invalid_arguments', validationError), modern);
          continue;
        }
        try {
          const content = await invokeTool(workspacePath, toolName, toolArgs);
          writeResponse(
            id,
            content == null
              ? toolError('artifact_not_found', `${toolName} returned no current workspace data`)
              : toolResult(content),
            modern
          );
        } catch (error) {
          writeResponse(
            id,
            toolError(
              'tool_execution_failed',
              error instanceof Error ? error.message : String(error)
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
  return invokeTool(path.resolve(workspacePath), name, args);
}
