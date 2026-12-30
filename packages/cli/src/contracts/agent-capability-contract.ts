import { createHash, randomUUID } from 'node:crypto';
import {
  AGENT_TASK_ROUTE_CAPABILITIES,
  AGENT_TASK_ROUTE_SCHEMA_VERSION,
  AGENT_TASK_ROUTE_STATUSES,
  type AgentTaskRouteStatus,
} from './agent-capability-identifiers.js';

export { AGENT_TASK_ROUTE_CAPABILITIES, AGENT_TASK_ROUTE_SCHEMA_VERSION };

export const AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION =
  'workspai.agent-capability-catalog.v1' as const;
export const AGENT_CAPABILITY_PACKET_SCHEMA_VERSION =
  'workspai.agent-capability-packet.v1' as const;
export const AGENT_ACTION_RECEIPT_SCHEMA_VERSION = 'workspai.agent-action-receipt.v1' as const;

export const AGENT_CAPABILITY_CATALOG_CONTRACT_PATH =
  'contracts/workspace-intelligence/agent-capability-catalog.v1.json' as const;
export const AGENT_CAPABILITY_PACKET_CONTRACT_PATH =
  'contracts/workspace-intelligence/agent-capability-packet.v1.json' as const;
export const AGENT_ACTION_RECEIPT_CONTRACT_PATH =
  'contracts/workspace-intelligence/agent-action-receipt.v1.json' as const;

export const AGENT_CAPABILITY_OWNERS = [
  'workspai-cli',
  'project-runtime',
  'agent-host',
  'external-service',
] as const;

export const AGENT_CAPABILITY_SCOPES = [
  'cli',
  'workspace',
  'project',
  'resource',
  'external',
] as const;

export const AGENT_CAPABILITY_EFFECTS = [
  'read',
  'workspace-metadata-write',
  'source-write',
  'execute-project-check',
  'execute-command',
  'external-read',
  'external-write',
  'verify-evidence',
] as const;

export type AgentCapabilityOwner = (typeof AGENT_CAPABILITY_OWNERS)[number];
export type AgentCapabilityScope = (typeof AGENT_CAPABILITY_SCOPES)[number];
export type AgentCapabilityEffect = (typeof AGENT_CAPABILITY_EFFECTS)[number];
export type AgentJsonSchema = Record<string, unknown>;

export type AgentCapabilityBinding =
  | {
      protocol: 'mcp';
      server: string;
      name: string;
    }
  | {
      protocol: 'agent-task-route';
      actionId: string;
      schemaRef: string;
    }
  | {
      protocol: 'cli';
      executable: string;
      argv: string[];
      cwdAnchor: 'project-root' | 'workspace-root' | 'resource-root';
    }
  | {
      protocol: 'host-tool';
      host: string;
      name: string;
      provider?: string;
    };

export type AgentCapabilityDefinition = {
  id: string;
  revision: number;
  title: string;
  description: string;
  owner: AgentCapabilityOwner;
  scopes: readonly AgentCapabilityScope[];
  effects: readonly AgentCapabilityEffect[];
  support: 'supported' | 'host-dependent' | 'runtime-detected';
  approval: 'host-policy' | 'policy-dependent' | 'governed-cli-approval';
  bindings: readonly AgentCapabilityBinding[];
  inputSchema?: AgentJsonSchema;
  outputSchema?: AgentJsonSchema;
  outputSchemaRef?: string;
  verification: 'not-applicable' | 'result-evidence' | 'independent-check-required';
};

export type AgentCapabilityObservation = {
  cliSupport: 'supported' | 'unsupported' | 'not-observed';
  projectAvailability: 'available' | 'unavailable' | 'not-applicable' | 'not-observed';
  hostAvailability: 'available' | 'unavailable' | 'not-applicable' | 'not-observed';
  permission: 'granted' | 'denied' | 'requires-approval' | 'not-applicable' | 'not-observed';
  invocation: 'not-invoked' | 'running' | 'succeeded' | 'failed' | 'not-observed';
  verification: 'not-requested' | 'pending' | 'passed' | 'failed' | 'not-observed';
  evidenceRefs?: string[];
  observedBy?: string;
  observedAt?: string;
};

export type AgentHostObservation = {
  availability: 'available' | 'unavailable' | 'not-observed';
  permission: AgentCapabilityObservation['permission'];
  execution: AgentCapabilityObservation['invocation'];
  modelCompliance: 'compliant' | 'non-compliant' | 'partial' | 'not-observed';
  evidenceRefs?: string[];
  observedBy?: string;
  observedAt?: string;
};

export type AgentCapabilityPacketObservations = {
  host?: Partial<AgentHostObservation>;
  capabilities?: Readonly<Record<string, Partial<AgentCapabilityObservation>>>;
};

export type AgentTaskRouteActionLike = {
  id: string;
  scope: string;
  effect: string;
};

export type AgentTaskRouteLike = {
  schemaVersion: typeof AGENT_TASK_ROUTE_SCHEMA_VERSION;
  status: string;
  scope?: { project?: string; projectPath?: string; workspace?: string | null };
  actions?: AgentTaskRouteActionLike[];
};

const AGENT_TASK_ROUTE_STATUS_SET: ReadonlySet<string> = new Set(AGENT_TASK_ROUTE_STATUSES);

function isAgentTaskRouteStatus(status: string): status is AgentTaskRouteStatus {
  return AGENT_TASK_ROUTE_STATUS_SET.has(status);
}

type McpCapabilityDefinition = AgentCapabilityDefinition & {
  mcpName: string;
  inputSchema: AgentJsonSchema;
  outputSchema: AgentJsonSchema;
};

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const stringSchema = (description: string, constraints: Record<string, unknown> = {}) => ({
  type: 'string',
  description,
  ...constraints,
});

const integerSchema = (
  description: string,
  minimum: number,
  maximum: number,
  defaultValue?: number
) => ({
  type: 'integer',
  description,
  minimum,
  maximum,
  ...(defaultValue === undefined ? {} : { default: defaultValue }),
});

export const WORKSPACE_MCP_READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const WORKSPACE_MCP_TOOL_OUTPUT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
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

function mcpCapability(
  id: string,
  mcpName: string,
  title: string,
  description: string,
  inputSchema: AgentJsonSchema,
  scopes: readonly AgentCapabilityScope[] = ['workspace'],
  effects: readonly AgentCapabilityEffect[] = ['read'],
  verification: AgentCapabilityDefinition['verification'] = 'result-evidence'
): McpCapabilityDefinition {
  return {
    id,
    revision: 1,
    title,
    description,
    owner: 'workspai-cli',
    scopes,
    effects,
    support: 'supported',
    approval: 'host-policy',
    bindings: [{ protocol: 'mcp', server: 'workspai-workspace-mcp', name: mcpName }],
    inputSchema,
    outputSchema: WORKSPACE_MCP_TOOL_OUTPUT_SCHEMA,
    mcpName,
    verification,
  };
}

const capabilitySearchSchema = objectSchema({
  query: stringSchema(
    'Optional case-insensitive search over capability id, title, and description.',
    {
      maxLength: 300,
    }
  ),
  scope: {
    type: 'string',
    enum: [...AGENT_CAPABILITY_SCOPES],
    description: 'Optional scope filter.',
  },
  effect: {
    type: 'string',
    enum: [...AGENT_CAPABILITY_EFFECTS],
    description: 'Optional effect filter.',
  },
  owner: {
    type: 'string',
    enum: [...AGENT_CAPABILITY_OWNERS],
    description: 'Optional capability owner filter.',
  },
  offset: integerSchema('Zero-based result offset for deterministic pagination.', 0, 100000),
  limit: integerSchema('Maximum descriptors to return.', 1, 25, 12),
  includeSchemas: {
    type: 'boolean',
    description: 'Include input and output schemas for the matching capabilities.',
  },
});

/**
 * Canonical identities for the CLI's agent-facing MCP surface. Route actions
 * and MCP tools are projections of this registry; runtime discovery is kept
 * separate from support declarations.
 */
export const WORKSPACE_MCP_CAPABILITIES: readonly McpCapabilityDefinition[] = [
  mcpCapability(
    'agent.capabilities.search',
    'searchAgentCapabilities',
    'Search agent capabilities',
    'Search the versioned Workspai capability catalog. Descriptors separate CLI support from project detection, host availability, approval, invocation, and verification. Full schemas are opt-in to keep results bounded.',
    capabilitySearchSchema,
    ['cli'],
    ['read'],
    'result-evidence'
  ),
  mcpCapability(
    'workspace.model.read',
    'getWorkspaceModel',
    'Read workspace model',
    'Read the canonical workspace model and registered project identities.',
    objectSchema({})
  ),
  mcpCapability(
    'workspace.graph.read',
    'getWorkspaceKnowledgeGraph',
    'Read workspace knowledge graph',
    'Read the current proof-backed workspace knowledge graph artifact.',
    objectSchema({})
  ),
  mcpCapability(
    'workspace.evaluation.read',
    'getWorkspaceEvaluation',
    'Read workspace evaluation',
    'Read the live or finalized provenance-aware model usage and verified-outcome report.',
    objectSchema({
      live: { type: 'boolean', description: 'Read the live report instead of the last run.' },
    })
  ),
  mcpCapability(
    'workspace.graph.entities',
    'queryWorkspaceEntities',
    'Query workspace graph entities',
    'List workspace knowledge entities, optionally filtered by kind.',
    objectSchema({
      kind: stringSchema('Optional entity kind.', { maxLength: 80 }),
    })
  ),
  mcpCapability(
    'workspace.graph.search',
    'searchWorkspaceGraph',
    'Search workspace graph',
    'Return bounded, proof-carrying workspace context matching a text query.',
    objectSchema(
      {
        query: stringSchema('Text, path, symbol, service, or concept to find.', {
          minLength: 1,
          maxLength: 500,
        }),
        kind: stringSchema('Optional entity kind filter.', { maxLength: 80 }),
        projectId: stringSchema('Optional exact canonical project id.', { maxLength: 160 }),
        limit: integerSchema('Maximum graph matches.', 1, 100, 12),
      },
      ['query']
    ),
    ['workspace', 'project']
  ),
  mcpCapability(
    'project.task-context.prepare',
    'prepareProjectTaskContext',
    'Prepare project task context',
    'Prepare bounded, read-only grounding, project Graph evidence and nearest manifest-backed checks for one task. Missing Workspai evidence does not block authorized native project work.',
    objectSchema(
      {
        task: stringSchema('The complete user request, preserved in its original language.', {
          minLength: 1,
          maxLength: 4096,
        }),
        projectId: stringSchema('Exact registered project id from the canonical workspace model.', {
          minLength: 1,
          maxLength: 200,
        }),
        path: stringSchema('Optional project-relative source or manifest path.', {
          maxLength: 2000,
        }),
        limit: integerSchema('Maximum task-scoped Graph matches.', 1, 12, 8),
        maxBytes: integerSchema(
          'Maximum UTF-8 bytes in the returned context.',
          8192,
          131072,
          32768
        ),
      },
      ['task', 'projectId']
    ),
    ['project']
  ),
  mcpCapability(
    'workspace.graph.evidence',
    'getWorkspaceGraphEvidence',
    'Read workspace graph evidence',
    'Resolve portable evidence for a knowledge graph entity or relation.',
    objectSchema(
      { query: stringSchema('Exact entity or relation query.', { minLength: 1, maxLength: 500 }) },
      ['query']
    ),
    ['workspace', 'project']
  ),
  mcpCapability(
    'workspace.graph.path',
    'findWorkspaceGraphPath',
    'Find workspace graph path',
    'Find a shortest proof-carrying path between two workspace entities.',
    objectSchema(
      {
        from: stringSchema('Starting entity.', { minLength: 1, maxLength: 500 }),
        to: stringSchema('Destination entity.', { minLength: 1, maxLength: 500 }),
      },
      ['from', 'to']
    ),
    ['workspace', 'project']
  ),
  mcpCapability(
    'workspace.evidence-index.read',
    'getEvidenceIndex',
    'Read evidence index',
    'Read the workspace agent reports index.',
    objectSchema({})
  ),
  mcpCapability(
    'workspace.blockers.read',
    'getBlockers',
    'Read workspace blockers',
    'Aggregate blocking reasons from verify, explain, and contract verification reports.',
    objectSchema({})
  ),
  mcpCapability(
    'workspace.safe-commands.read',
    'getSafeCommands',
    'Read declared safe commands',
    'Read safe commands from the workspace agent context report.',
    objectSchema({})
  ),
  mcpCapability(
    'project.context.read',
    'getProjectContext',
    'Read project context',
    'Read workspace context and one exact project entry when requested.',
    objectSchema({
      project: stringSchema('Optional exact project name.', { maxLength: 200 }),
    }),
    ['workspace', 'project']
  ),
  mcpCapability(
    'workspace.artifact.read',
    'getArtifact',
    'Read workspace artifact',
    'Read one allowlisted Workspai workspace artifact by a safe workspace-relative path.',
    objectSchema(
      {
        relativePath: stringSchema(
          'Workspace-relative .workspai or legacy .rapidkit artifact path.',
          {
            minLength: 1,
            maxLength: 500,
          }
        ),
      },
      ['relativePath']
    )
  ),
  mcpCapability(
    'workspace.skills-index.read',
    'listOperationalSkills',
    'List operational skills',
    'Read the workspace operational skills index.',
    objectSchema({})
  ),
  mcpCapability(
    'workspace.explain.read',
    'getWorkspaceExplain',
    'Explain workspace state',
    'Read or build a bounded workspace explanation for a project, blocker, trace, or release target.',
    objectSchema({
      target: stringSchema(
        'release-blocked | project:<name> | blocker:<id> | trace:<diffRef> | <project>.',
        {
          maxLength: 300,
        }
      ),
    })
  ),
  mcpCapability(
    'workspace.changes.list',
    'listProofCarryingChanges',
    'List proof-carrying changes',
    'List proof-carrying changes with lifecycle, assurance, blockers, and integrity state.',
    objectSchema({})
  ),
  mcpCapability(
    'workspace.change.read',
    'getProofCarryingChange',
    'Read proof-carrying change',
    'Read the ledger-derived state and architecture-aware assurance capsule for one change.',
    objectSchema(
      {
        changeId: stringSchema('Canonical proof-carrying change id.', {
          minLength: 1,
          maxLength: 200,
        }),
      },
      ['changeId']
    )
  ),
  mcpCapability(
    'workspace.change.validate',
    'validateProofCarryingChange',
    'Validate proof-carrying change',
    'Replay and validate one proof-carrying capsule and its hash-bound evidence references.',
    objectSchema(
      {
        changeId: stringSchema('Canonical proof-carrying change id.', {
          minLength: 1,
          maxLength: 200,
        }),
      },
      ['changeId']
    ),
    ['workspace'],
    ['verify-evidence'],
    'independent-check-required'
  ),
] as const;

const ROUTE_CAPABILITIES: readonly AgentCapabilityDefinition[] = [
  {
    id: AGENT_TASK_ROUTE_CAPABILITIES.inspect.id,
    revision: 1,
    title: 'Inspect routed source files',
    description: 'Read the exact source candidates selected from task and Graph evidence.',
    owner: 'agent-host',
    scopes: ['project'],
    effects: ['read'],
    support: 'host-dependent',
    approval: 'host-policy',
    bindings: [
      {
        protocol: 'agent-task-route',
        actionId: AGENT_TASK_ROUTE_CAPABILITIES.inspect.id,
        schemaRef: 'contracts/workspace-intelligence/agent-task-route.v1.json#/$defs/inspect',
      },
    ],
    outputSchemaRef: 'host-native-source-read',
    verification: 'result-evidence',
  },
  {
    id: AGENT_TASK_ROUTE_CAPABILITIES.search.id,
    revision: 1,
    title: 'Search project source',
    description: 'Search only the selected canonical project root and report matching files.',
    owner: 'agent-host',
    scopes: ['project'],
    effects: ['read'],
    support: 'host-dependent',
    approval: 'host-policy',
    bindings: [
      {
        protocol: 'agent-task-route',
        actionId: AGENT_TASK_ROUTE_CAPABILITIES.search.id,
        schemaRef: 'contracts/workspace-intelligence/agent-task-route.v1.json#/$defs/search',
      },
    ],
    outputSchemaRef: 'host-native-source-search',
    verification: 'result-evidence',
  },
  {
    id: AGENT_TASK_ROUTE_CAPABILITIES.access.id,
    revision: 1,
    title: 'Read scoped Graph evidence',
    description:
      'Use only the route-provided Workspai Graph command, project scope, and consent boundary.',
    owner: 'workspai-cli',
    scopes: ['project', 'workspace'],
    effects: ['read'],
    support: 'supported',
    approval: 'policy-dependent',
    bindings: [
      {
        protocol: 'agent-task-route',
        actionId: AGENT_TASK_ROUTE_CAPABILITIES.access.id,
        schemaRef: 'contracts/workspace-intelligence/agent-task-route.v1.json#/$defs/access',
      },
    ],
    outputSchemaRef: 'workspai.workspace-graph-search-view.v1',
    verification: 'result-evidence',
  },
  {
    id: AGENT_TASK_ROUTE_CAPABILITIES.test.id,
    revision: 1,
    title: 'Run the selected project check',
    description: 'Run only the manifest-backed check selected for the exact project runtime unit.',
    owner: 'project-runtime',
    scopes: ['project'],
    effects: ['execute-project-check'],
    support: 'runtime-detected',
    approval: 'policy-dependent',
    bindings: [
      {
        protocol: 'agent-task-route',
        actionId: AGENT_TASK_ROUTE_CAPABILITIES.test.id,
        schemaRef: 'contracts/workspace-intelligence/agent-task-route.v1.json#/$defs/test',
      },
    ],
    outputSchemaRef: 'project-lifecycle-execution-result',
    verification: 'independent-check-required',
  },
  {
    id: AGENT_TASK_ROUTE_CAPABILITIES.select.id,
    revision: 1,
    title: 'Select project lifecycle checks',
    description: 'Read the closest manifest-backed lifecycle plan for a known source path.',
    owner: 'workspai-cli',
    scopes: ['project'],
    effects: ['read'],
    support: 'supported',
    approval: 'host-policy',
    bindings: [
      {
        protocol: 'agent-task-route',
        actionId: AGENT_TASK_ROUTE_CAPABILITIES.select.id,
        schemaRef: 'contracts/workspace-intelligence/agent-task-route.v1.json#/$defs/select',
      },
    ],
    outputSchemaRef: 'workspai.project-lifecycle-context.v1',
    verification: 'result-evidence',
  },
  {
    id: AGENT_TASK_ROUTE_CAPABILITIES.review.id,
    revision: 1,
    title: 'Review verification evidence',
    description:
      'Review the requested check plan or explain why no manifest-backed check was selected.',
    owner: 'agent-host',
    scopes: ['project'],
    effects: ['read'],
    support: 'host-dependent',
    approval: 'host-policy',
    bindings: [
      {
        protocol: 'agent-task-route',
        actionId: AGENT_TASK_ROUTE_CAPABILITIES.review.id,
        schemaRef: 'contracts/workspace-intelligence/agent-task-route.v1.json#/$defs/review',
      },
    ],
    outputSchemaRef: 'agent-review-result',
    verification: 'result-evidence',
  },
];

export const AGENT_CAPABILITY_DEFINITIONS: readonly AgentCapabilityDefinition[] = [
  ...WORKSPACE_MCP_CAPABILITIES,
  ...ROUTE_CAPABILITIES,
];

export function findMcpCapability(name: string): McpCapabilityDefinition | undefined {
  return WORKSPACE_MCP_CAPABILITIES.find((capability) => capability.mcpName === name);
}

export function findCapability(id: string): AgentCapabilityDefinition | undefined {
  return AGENT_CAPABILITY_DEFINITIONS.find((capability) => capability.id === id);
}

export function workspaceMcpTools() {
  return WORKSPACE_MCP_CAPABILITIES.map((capability) => ({
    name: capability.mcpName,
    title: capability.title,
    description: capability.description,
    inputSchema: capability.inputSchema,
    outputSchema: capability.outputSchema,
    annotations: WORKSPACE_MCP_READ_ANNOTATIONS,
    _meta: {
      'workspai.dev/capability': {
        id: capability.id,
        revision: capability.revision,
        catalogVersion: 1,
        owner: capability.owner,
        scopes: [...capability.scopes],
        effects: [...capability.effects],
        support: capability.support,
        approval: capability.approval,
        verification: capability.verification,
      },
    },
  }));
}

export function buildAgentCapabilityCatalog(input?: {
  additionalCapabilities?: readonly AgentCapabilityDefinition[];
  query?: string;
  scope?: AgentCapabilityScope;
  effect?: AgentCapabilityEffect;
  owner?: AgentCapabilityOwner;
  offset?: number;
  limit?: number;
  includeSchemas?: boolean;
}) {
  const query = input?.query?.trim().toLowerCase();
  const limit = input?.limit ?? 12;
  const offset = input?.offset ?? 0;
  const allCapabilities = [
    ...AGENT_CAPABILITY_DEFINITIONS,
    ...(input?.additionalCapabilities ?? []),
  ];
  if (allCapabilities.length > 2048) {
    throw new Error('Capability catalog cannot contain more than 2048 descriptors.');
  }
  const identifiers = new Set<string>();
  for (const capability of allCapabilities) {
    if (identifiers.has(capability.id)) {
      throw new Error(`Duplicate capability id: ${capability.id}`);
    }
    identifiers.add(capability.id);
    assertCapabilityDefinition(capability);
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
    throw new Error('Capability catalog offset must be an integer between 0 and 100000.');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
    throw new Error('Capability catalog limit must be an integer between 1 and 25.');
  }
  const matching = allCapabilities
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .filter((capability) => {
      if (input?.scope && !capability.scopes.includes(input.scope)) return false;
      if (input?.effect && !capability.effects.includes(input.effect)) return false;
      if (input?.owner && capability.owner !== input.owner) return false;
      if (
        query &&
        !`${capability.id} ${capability.title} ${capability.description}`
          .toLowerCase()
          .includes(query)
      ) {
        return false;
      }
      return true;
    });
  const capabilities = matching.slice(offset, offset + limit).map((capability) => ({
    id: capability.id,
    revision: capability.revision,
    title: capability.title,
    description: capability.description,
    owner: capability.owner,
    scopes: [...capability.scopes],
    effects: [...capability.effects],
    support: capability.support,
    approval: capability.approval,
    bindings: capability.bindings.map((binding) => ({ ...binding })),
    ...(capability.inputSchema && input?.includeSchemas
      ? { inputSchema: capability.inputSchema }
      : {}),
    ...(capability.outputSchema && input?.includeSchemas
      ? { outputSchema: capability.outputSchema }
      : {}),
    ...(capability.outputSchemaRef ? { outputSchemaRef: capability.outputSchemaRef } : {}),
    verification: capability.verification,
  }));
  const catalog = {
    schemaVersion: AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION,
    catalogVersion: 1,
    capabilityCount: matching.length,
    offset,
    limit,
    returnedCount: capabilities.length,
    ...(offset + capabilities.length < matching.length
      ? { nextOffset: offset + capabilities.length }
      : {}),
    capabilities,
  };
  return catalog;
}

function assertCapabilityDefinition(capability: AgentCapabilityDefinition): void {
  const identifier = typeof capability?.id === 'string' ? capability.id : '<missing-id>';
  if (
    !capability ||
    typeof capability !== 'object' ||
    typeof capability.id !== 'string' ||
    !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(capability.id) ||
    typeof capability.revision !== 'number' ||
    !Number.isSafeInteger(capability.revision) ||
    capability.revision < 1 ||
    typeof capability.title !== 'string' ||
    !capability.title.trim() ||
    capability.title.length > 120 ||
    typeof capability.description !== 'string' ||
    !capability.description.trim() ||
    capability.description.length > 1200 ||
    !(AGENT_CAPABILITY_OWNERS as readonly string[]).includes(capability.owner) ||
    !Array.isArray(capability.scopes) ||
    !Array.isArray(capability.effects) ||
    !Array.isArray(capability.bindings) ||
    capability.scopes.length === 0 ||
    capability.effects.length === 0 ||
    !capability.scopes.every((scope) =>
      (AGENT_CAPABILITY_SCOPES as readonly string[]).includes(scope)
    ) ||
    !capability.effects.every((effect) =>
      (AGENT_CAPABILITY_EFFECTS as readonly string[]).includes(effect)
    ) ||
    new Set(capability.scopes).size !== capability.scopes.length ||
    new Set(capability.effects).size !== capability.effects.length ||
    !['supported', 'host-dependent', 'runtime-detected'].includes(capability.support) ||
    !['host-policy', 'policy-dependent', 'governed-cli-approval'].includes(capability.approval) ||
    !['not-applicable', 'result-evidence', 'independent-check-required'].includes(
      capability.verification
    ) ||
    capability.bindings.length === 0 ||
    (capability.outputSchemaRef !== undefined &&
      (typeof capability.outputSchemaRef !== 'string' ||
        !capability.outputSchemaRef.trim() ||
        capability.outputSchemaRef.length > 512))
  ) {
    throw new Error(`Capability descriptor is invalid: ${identifier}`);
  }
  const bindingIds = new Set<string>();
  for (const binding of capability.bindings) {
    const bindingId = canonicalJson(binding);
    if (bindingIds.has(bindingId)) {
      throw new Error(`Capability contains a duplicate binding: ${capability.id}`);
    }
    bindingIds.add(bindingId);
    if (!isAgentCapabilityBinding(binding)) {
      throw new Error(`Capability binding is invalid: ${capability.id}`);
    }
  }
  for (const [schemaName, schema] of [
    ['input', capability.inputSchema],
    ['output', capability.outputSchema],
  ] as const) {
    if (schema === undefined) continue;
    if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
      throw new Error(`Capability ${schemaName} schema is invalid: ${capability.id}`);
    }
    canonicalJson(schema);
  }
}

function isAgentCapabilityBinding(value: unknown): value is AgentCapabilityBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  if (typeof binding.protocol !== 'string') return false;
  const bindingFields: Record<AgentCapabilityBinding['protocol'], readonly string[]> = {
    mcp: ['protocol', 'server', 'name'],
    'agent-task-route': ['protocol', 'actionId', 'schemaRef'],
    cli: ['protocol', 'executable', 'argv', 'cwdAnchor'],
    'host-tool': ['protocol', 'host', 'name', 'provider'],
  };
  const allowedFields = bindingFields[binding.protocol as AgentCapabilityBinding['protocol']];
  if (!allowedFields || Object.keys(binding).some((key) => !allowedFields.includes(key)))
    return false;
  const validText = (field: unknown, maximum: number): field is string =>
    typeof field === 'string' && Boolean(field.trim()) && field.length <= maximum;
  switch (binding.protocol) {
    case 'mcp':
      return validText(binding.server, 120) && validText(binding.name, 200);
    case 'agent-task-route':
      return validText(binding.actionId, 160) && validText(binding.schemaRef, 512);
    case 'cli':
      return (
        validText(binding.executable, 120) &&
        Array.isArray(binding.argv) &&
        binding.argv.length <= 64 &&
        binding.argv.every((argument) => typeof argument === 'string' && argument.length <= 2048) &&
        ['project-root', 'workspace-root', 'resource-root'].includes(binding.cwdAnchor as string)
      );
    case 'host-tool':
      return (
        validText(binding.host, 120) &&
        validText(binding.name, 200) &&
        (binding.provider === undefined || validText(binding.provider, 120))
      );
    default:
      return false;
  }
}

function observationHasRuntimeEvidence(observation: Partial<AgentCapabilityObservation>): boolean {
  return (
    (observation.cliSupport !== undefined && observation.cliSupport !== 'not-observed') ||
    (observation.projectAvailability !== undefined &&
      observation.projectAvailability !== 'not-observed' &&
      observation.projectAvailability !== 'not-applicable') ||
    (observation.hostAvailability !== undefined &&
      observation.hostAvailability !== 'not-observed' &&
      observation.hostAvailability !== 'not-applicable') ||
    (observation.permission !== undefined &&
      observation.permission !== 'not-observed' &&
      observation.permission !== 'not-applicable') ||
    (observation.invocation !== undefined && observation.invocation !== 'not-observed') ||
    (observation.verification !== undefined &&
      observation.verification !== 'not-observed' &&
      observation.verification !== 'not-requested')
  );
}

function assertObservationProvenance(
  observation: { evidenceRefs?: string[]; observedBy?: string; observedAt?: string },
  required: boolean
): void {
  const evidenceRefs = observation.evidenceRefs;
  const validTimestamp = isRfc3339DateTime(observation.observedAt);
  const provenanceStarted =
    observation.observedBy !== undefined ||
    observation.observedAt !== undefined ||
    observation.evidenceRefs !== undefined;
  if (
    ((required || provenanceStarted) &&
      (typeof observation.observedBy !== 'string' ||
        !observation.observedBy.trim() ||
        !validTimestamp ||
        !evidenceRefs?.length)) ||
    (observation.observedBy !== undefined &&
      (typeof observation.observedBy !== 'string' ||
        !observation.observedBy.trim() ||
        observation.observedBy.length > 160)) ||
    (observation.observedAt !== undefined && !validTimestamp) ||
    (evidenceRefs !== undefined &&
      (!Array.isArray(evidenceRefs) ||
        evidenceRefs.length > 32 ||
        evidenceRefs.some(
          (reference) =>
            typeof reference !== 'string' || !reference.trim() || reference.length > 512
        ) ||
        new Set(evidenceRefs).size !== evidenceRefs.length))
  ) {
    throw new Error(
      'Observed capability state requires valid observer, timestamp, and evidence references.'
    );
  }
}

function isRfc3339DateTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/u.exec(
      value
    );
  if (!match) return false;
  const [
    ,
    yearText,
    monthText,
    dayText,
    hourText,
    minuteText,
    secondText,
    zone,
    zoneHourText,
    zoneMinuteText,
  ] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const monthDays = [
    31,
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (monthDays[month - 1] ?? 0) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    (zone === 'Z' || (Number(zoneHourText) <= 23 && Number(zoneMinuteText) <= 59)) &&
    Number.isFinite(Date.parse(value))
  );
}

function mergeCapabilityObservation(
  capability: AgentCapabilityDefinition,
  supplied?: Partial<AgentCapabilityObservation>
): AgentCapabilityObservation {
  const observation: AgentCapabilityObservation = {
    cliSupport: 'not-observed',
    projectAvailability: capability.scopes.includes('project') ? 'not-observed' : 'not-applicable',
    hostAvailability: 'not-observed',
    permission: 'not-observed',
    invocation: 'not-observed',
    verification: 'not-observed',
    ...supplied,
  };
  const allowedFields = new Set([
    'cliSupport',
    'projectAvailability',
    'hostAvailability',
    'permission',
    'invocation',
    'verification',
    'evidenceRefs',
    'observedBy',
    'observedAt',
  ]);
  if (Object.keys(supplied ?? {}).some((key) => !allowedFields.has(key))) {
    throw new Error(`Capability observation contains an unsupported field: ${capability.id}`);
  }
  if (
    !(['supported', 'unsupported', 'not-observed'] as const).includes(observation.cliSupport) ||
    !(['available', 'unavailable', 'not-applicable', 'not-observed'] as const).includes(
      observation.projectAvailability
    ) ||
    !(['available', 'unavailable', 'not-applicable', 'not-observed'] as const).includes(
      observation.hostAvailability
    ) ||
    !(
      ['granted', 'denied', 'requires-approval', 'not-applicable', 'not-observed'] as const
    ).includes(observation.permission) ||
    !(['not-invoked', 'running', 'succeeded', 'failed', 'not-observed'] as const).includes(
      observation.invocation
    ) ||
    !(['not-requested', 'pending', 'passed', 'failed', 'not-observed'] as const).includes(
      observation.verification
    )
  ) {
    throw new Error(`Capability observation state is invalid: ${capability.id}`);
  }
  assertObservationProvenance(observation, observationHasRuntimeEvidence(observation));
  return observation;
}

function mergeHostObservation(supplied?: Partial<AgentHostObservation>): AgentHostObservation {
  const observation: AgentHostObservation = {
    availability: 'not-observed',
    permission: 'not-observed',
    execution: 'not-observed',
    modelCompliance: 'not-observed',
    ...supplied,
  };
  const allowedFields = new Set([
    'availability',
    'permission',
    'execution',
    'modelCompliance',
    'evidenceRefs',
    'observedBy',
    'observedAt',
  ]);
  if (
    Object.keys(supplied ?? {}).some((key) => !allowedFields.has(key)) ||
    !(['available', 'unavailable', 'not-observed'] as const).includes(observation.availability) ||
    !(
      ['granted', 'denied', 'requires-approval', 'not-applicable', 'not-observed'] as const
    ).includes(observation.permission) ||
    !(['not-invoked', 'running', 'succeeded', 'failed', 'not-observed'] as const).includes(
      observation.execution
    ) ||
    !(['compliant', 'non-compliant', 'partial', 'not-observed'] as const).includes(
      observation.modelCompliance
    )
  ) {
    throw new Error('Host observation contains an unsupported state or field.');
  }
  const requiresEvidence =
    observation.availability !== 'not-observed' ||
    (observation.permission !== 'not-observed' && observation.permission !== 'not-applicable') ||
    observation.execution !== 'not-observed' ||
    observation.modelCompliance !== 'not-observed';
  assertObservationProvenance(observation, requiresEvidence);
  return observation;
}

/** A valid route may need more room once its capability bindings are attached. */
export class AgentCapabilityPacketBudgetError extends Error {
  constructor(
    maxBytes: number,
    readonly measuredBytes: number,
    readonly requiredBytes: number
  ) {
    super(
      `Agent capability packet exceeds its ${maxBytes}-byte UTF-8 budget (${measuredBytes} bytes).`
    );
  }
}

export function buildAgentCapabilityPacket(
  route: AgentTaskRouteLike,
  maxBytesOrOptions:
    number | { maxBytes?: number; observations?: AgentCapabilityPacketObservations } = 24 * 1024
) {
  if (route.schemaVersion !== AGENT_TASK_ROUTE_SCHEMA_VERSION) {
    throw new Error(`Unsupported task route schema: ${route.schemaVersion}`);
  }
  const status = route.status;
  if (!isAgentTaskRouteStatus(status)) {
    throw new Error(`Unsupported task route status: ${status}`);
  }
  const maxBytes =
    typeof maxBytesOrOptions === 'number'
      ? maxBytesOrOptions
      : (maxBytesOrOptions.maxBytes ?? 24 * 1024);
  const observations =
    typeof maxBytesOrOptions === 'number' ? undefined : maxBytesOrOptions.observations;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 131_072) {
    throw new Error('Agent capability packet budget must be an integer between 1024 and 131072.');
  }
  const capabilities = buildAgentRouteCapabilityBindings(route, observations?.capabilities);
  const packet = {
    schemaVersion: AGENT_CAPABILITY_PACKET_SCHEMA_VERSION,
    status,
    route,
    catalog: {
      schemaVersion: AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION,
      contractPath: AGENT_CAPABILITY_CATALOG_CONTRACT_PATH,
    },
    host: mergeHostObservation(observations?.host),
    capabilities,
    budget: { maxBytes, usedBytes: 0, accounting: 'utf8-json-with-newline' },
    integrity: { algorithm: 'sha256', canonicalization: 'RFC8785', payloadHash: '0'.repeat(64) },
  };
  const serializedBytes = (value: object): number =>
    Buffer.byteLength(`${JSON.stringify(value)}\n`, 'utf8');
  // `usedBytes` is part of the serialized packet, so setting it can change the
  // number of decimal digits and therefore the size being reported. Iterate to
  // a fixed point before hashing; the SHA-256 placeholder and final digest have
  // the same fixed-width representation.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const measuredBytes = serializedBytes(packet);
    if (packet.budget.usedBytes === measuredBytes) break;
    packet.budget.usedBytes = measuredBytes;
  }
  const exactSerializedBytes = serializedBytes(packet);
  if (packet.budget.usedBytes !== exactSerializedBytes) {
    throw new Error('Agent capability packet byte accounting did not stabilize.');
  }
  if (exactSerializedBytes > maxBytes) {
    // Both numeric fields can gain a digit when the caller retries at the
    // reported size. Measure the retry with both fields set to that size.
    let requiredBytes = exactSerializedBytes;
    do {
      packet.budget.maxBytes = requiredBytes;
      packet.budget.usedBytes = requiredBytes;
      requiredBytes = serializedBytes(packet);
    } while (requiredBytes > packet.budget.maxBytes);
    throw new AgentCapabilityPacketBudgetError(maxBytes, exactSerializedBytes, requiredBytes);
  }
  const { integrity: _integrity, ...unsigned } = packet;
  packet.integrity.payloadHash = createHash('sha256')
    .update(canonicalJson(unsigned), 'utf8')
    .digest('hex');
  const finalSerializedBytes = serializedBytes(packet);
  if (packet.budget.usedBytes !== finalSerializedBytes || finalSerializedBytes > maxBytes) {
    throw new Error('Agent capability packet changed size after integrity sealing.');
  }
  return packet;
}

export type AgentRouteCapabilityBinding = ReturnType<
  typeof buildAgentRouteCapabilityBindings
>[number];

export function buildAgentRouteCapabilityBindings(
  route: AgentTaskRouteLike,
  observations?: AgentCapabilityPacketObservations['capabilities']
): Array<{
  id: string;
  revision: number;
  owner: AgentCapabilityOwner;
  scope: AgentCapabilityScope;
  effect: AgentCapabilityEffect;
  support: AgentCapabilityDefinition['support'];
  approval: AgentCapabilityDefinition['approval'];
  binding: AgentCapabilityBinding;
  observation: AgentCapabilityObservation;
}> {
  if (route.schemaVersion !== AGENT_TASK_ROUTE_SCHEMA_VERSION) {
    throw new Error(`Unsupported task route schema: ${route.schemaVersion}`);
  }
  const actions = route.actions ?? [];
  if (new Set(actions.map((action) => action.id)).size !== actions.length) {
    throw new Error('Task route contains duplicate capability action IDs.');
  }
  const routedCapabilityIds = new Set(actions.map((action) => action.id));
  for (const capabilityId of Object.keys(observations ?? {})) {
    if (!routedCapabilityIds.has(capabilityId)) {
      throw new Error(`Capability observation is outside this task route: ${capabilityId}`);
    }
  }
  return actions.map((action) => {
    const definition = findCapability(action.id);
    if (!definition) {
      throw new Error(`Task route action "${action.id}" has no published capability descriptor.`);
    }
    if (!definition.scopes.includes(action.scope as AgentCapabilityScope)) {
      throw new Error(`Task route action "${action.id}" has an undeclared capability scope.`);
    }
    if (!definition.effects.includes(action.effect as AgentCapabilityEffect)) {
      throw new Error(`Task route action "${action.id}" has an undeclared capability effect.`);
    }
    const binding = definition.bindings[0];
    if (!binding) {
      throw new Error(`Task route action "${action.id}" has no invocation binding.`);
    }
    return {
      id: definition.id,
      revision: definition.revision,
      owner: definition.owner,
      scope: action.scope as AgentCapabilityScope,
      effect: action.effect as AgentCapabilityEffect,
      support: definition.support,
      approval: definition.approval,
      binding,
      observation: mergeCapabilityObservation(definition, observations?.[definition.id]),
    };
  });
}

export function hashAgentRouteCapabilityBindings(
  capabilities: readonly AgentRouteCapabilityBinding[]
): string {
  return createHash('sha256').update(canonicalJson(capabilities), 'utf8').digest('hex');
}

export type AgentActionReceipt = {
  schemaVersion: typeof AGENT_ACTION_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  capabilityId: string;
  capabilityRevision: number;
  issuer: string;
  binding: AgentCapabilityBinding;
  scope: { kind: AgentCapabilityScope; reference?: string };
  effect: AgentCapabilityEffect;
  invocation: {
    status: 'succeeded' | 'failed';
    startedAt: string;
    completedAt: string;
    exitCode: {
      status: 'not-applicable' | 'not-observed' | 'observed';
      value?: number;
    };
  };
  authorization: {
    status: 'not-observed' | 'granted' | 'denied' | 'requires-approval' | 'not-applicable';
    enforcementOwner: 'agent-host' | 'workspai-cli' | 'external-service' | 'unknown';
  };
  verification: {
    status: 'not-requested' | 'pending' | 'passed' | 'failed' | 'not-observed';
    taskCompletion: 'not-claimed';
  };
  result: {
    status: 'returned' | 'error';
    sha256: string;
    serialization: 'rfc8785-json-utf8';
  };
  integrity: { algorithm: 'sha256'; canonicalization: 'RFC8785'; payloadHash: string };
};

function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  const assertWellFormedUnicode = (text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      const codeUnit = text.charCodeAt(index);
      if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
        const next = text.charCodeAt(index + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) {
          throw new Error('RFC 8785 input contains an unpaired UTF-16 surrogate.');
        }
        index += 1;
      } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
        throw new Error('RFC 8785 input contains an unpaired UTF-16 surrogate.');
      }
    }
  };
  const encode = (item: unknown, inArray = false): string | undefined => {
    if (
      item === null ||
      item === undefined ||
      typeof item === 'function' ||
      typeof item === 'symbol'
    ) {
      return inArray || item === null ? 'null' : undefined;
    }
    if (typeof item === 'string') {
      assertWellFormedUnicode(item);
      return JSON.stringify(item);
    }
    if (typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number') return Number.isFinite(item) ? JSON.stringify(item) : 'null';
    if (typeof item === 'bigint') throw new Error('BigInt is not JSON serializable.');
    if (typeof item !== 'object') throw new Error('Value is not JSON serializable.');
    const toJSON = (item as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      if (ancestors.has(item)) throw new Error('Circular value is not JSON serializable.');
      ancestors.add(item);
      try {
        return encode(toJSON.call(item), inArray);
      } finally {
        ancestors.delete(item);
      }
    }
    if (ancestors.has(item)) throw new Error('Circular value is not JSON serializable.');
    ancestors.add(item);
    try {
      if (Array.isArray(item)) {
        const entries: string[] = [];
        for (let index = 0; index < item.length; index += 1) {
          entries.push(encode(item[index], true) ?? 'null');
        }
        return `[${entries.join(',')}]`;
      }
      const record = item as Record<string, unknown>;
      const fields: string[] = [];
      for (const key of Object.keys(record).sort()) {
        assertWellFormedUnicode(key);
        const encoded = encode(record[key]);
        if (encoded !== undefined) fields.push(`${JSON.stringify(key)}:${encoded}`);
      }
      return `{${fields.join(',')}}`;
    } finally {
      ancestors.delete(item);
    }
  };
  return encode(value) ?? 'null';
}

export function buildAgentActionReceipt(input: {
  capabilityId: string;
  capabilityRevision: number;
  issuer?: string;
  binding: AgentCapabilityBinding;
  scope: AgentActionReceipt['scope'];
  effect: AgentCapabilityEffect;
  startedAt: string;
  completedAt: string;
  status: 'succeeded' | 'failed';
  exitCode?: AgentActionReceipt['invocation']['exitCode'];
  result: unknown;
  enforcementOwner?: AgentActionReceipt['authorization']['enforcementOwner'];
}): AgentActionReceipt {
  const issuer = input.issuer ?? 'workspai-cli';
  const exitCode = input.exitCode ?? { status: 'not-applicable' as const };
  if (
    typeof issuer !== 'string' ||
    !issuer.trim() ||
    issuer.length > 120 ||
    !isAgentCapabilityBinding(input.binding) ||
    !['succeeded', 'failed'].includes(input.status) ||
    !['agent-host', 'workspai-cli', 'external-service', 'unknown'].includes(
      input.enforcementOwner ?? 'agent-host'
    )
  ) {
    throw new Error('Receipt issuer, binding, invocation or enforcement owner is invalid.');
  }
  if (
    !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(input.capabilityId) ||
    !Number.isSafeInteger(input.capabilityRevision) ||
    input.capabilityRevision < 1
  ) {
    throw new Error('Receipt capability identity is invalid.');
  }
  if (
    !input.scope ||
    typeof input.scope !== 'object' ||
    Array.isArray(input.scope) ||
    Object.keys(input.scope).some((key) => key !== 'kind' && key !== 'reference') ||
    !(AGENT_CAPABILITY_SCOPES as readonly string[]).includes(input.scope.kind) ||
    !(AGENT_CAPABILITY_EFFECTS as readonly string[]).includes(input.effect) ||
    (input.scope.reference !== undefined &&
      (typeof input.scope.reference !== 'string' ||
        !input.scope.reference.trim() ||
        input.scope.reference.length > 200))
  ) {
    throw new Error('Receipt scope or effect is invalid.');
  }
  if (
    !['not-applicable', 'not-observed', 'observed'].includes(exitCode.status) ||
    (exitCode.status === 'observed' &&
      (!Number.isSafeInteger(exitCode.value) || exitCode.value === undefined)) ||
    (exitCode.status !== 'observed' && exitCode.value !== undefined)
  ) {
    throw new Error('Receipt exit code evidence is inconsistent.');
  }
  const startedAt = Date.parse(input.startedAt);
  const completedAt = Date.parse(input.completedAt);
  if (
    !isRfc3339DateTime(input.startedAt) ||
    !isRfc3339DateTime(input.completedAt) ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(completedAt) ||
    completedAt < startedAt
  ) {
    throw new Error('Receipt invocation timestamps are invalid.');
  }
  const unsigned = {
    schemaVersion: AGENT_ACTION_RECEIPT_SCHEMA_VERSION,
    receiptId: randomUUID(),
    capabilityId: input.capabilityId,
    capabilityRevision: input.capabilityRevision,
    issuer,
    binding: JSON.parse(canonicalJson(input.binding)) as AgentCapabilityBinding,
    scope: { ...input.scope },
    effect: input.effect,
    invocation: {
      status: input.status,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      exitCode,
    },
    authorization: {
      status: 'not-observed' as const,
      enforcementOwner: input.enforcementOwner ?? 'agent-host',
    },
    verification: {
      status: 'not-requested' as const,
      taskCompletion: 'not-claimed' as const,
    },
    result: {
      status: input.status === 'succeeded' ? ('returned' as const) : ('error' as const),
      sha256: createHash('sha256').update(canonicalJson(input.result), 'utf8').digest('hex'),
      serialization: 'rfc8785-json-utf8' as const,
    },
  };
  return {
    ...unsigned,
    integrity: {
      algorithm: 'sha256',
      canonicalization: 'RFC8785',
      payloadHash: createHash('sha256').update(canonicalJson(unsigned), 'utf8').digest('hex'),
    },
  };
}

export function buildAgentCapabilityBindingSchema() {
  return {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['protocol', 'server', 'name'],
        properties: {
          protocol: { const: 'mcp' },
          server: { type: 'string', minLength: 1, maxLength: 120 },
          name: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['protocol', 'actionId', 'schemaRef'],
        properties: {
          protocol: { const: 'agent-task-route' },
          actionId: { type: 'string', minLength: 1, maxLength: 160 },
          schemaRef: { type: 'string', minLength: 1, maxLength: 512 },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['protocol', 'executable', 'argv', 'cwdAnchor'],
        properties: {
          protocol: { const: 'cli' },
          executable: { type: 'string', minLength: 1, maxLength: 120 },
          argv: { type: 'array', items: { type: 'string', maxLength: 2048 }, maxItems: 64 },
          cwdAnchor: { enum: ['project-root', 'workspace-root', 'resource-root'] },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['protocol', 'host', 'name'],
        properties: {
          protocol: { const: 'host-tool' },
          host: { type: 'string', minLength: 1, maxLength: 120 },
          name: { type: 'string', minLength: 1, maxLength: 200 },
          provider: { type: 'string', minLength: 1, maxLength: 120 },
        },
      },
    ],
  } as const;
}

export function buildAgentCapabilityCatalogSchema() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://workspai.dev/schemas/workspace-intelligence/agent-capability-catalog.v1.json',
    title: 'Workspai agent capability catalog',
    description:
      'Versioned, model-neutral declarations for Workspai CLI, task routes, and host-contributed tools. Support declarations never imply host availability, authorization, invocation, or verification.',
    type: 'object',
    additionalProperties: false,
    required: [
      'schemaVersion',
      'catalogVersion',
      'capabilityCount',
      'offset',
      'limit',
      'returnedCount',
      'capabilities',
    ],
    properties: {
      schemaVersion: { const: AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION },
      catalogVersion: { const: 1 },
      capabilityCount: {
        type: 'integer',
        minimum: 0,
        description: 'Total number of descriptors matching the filters, before pagination.',
      },
      offset: { type: 'integer', minimum: 0, maximum: 100000 },
      limit: { type: 'integer', minimum: 1, maximum: 25 },
      returnedCount: {
        type: 'integer',
        minimum: 0,
        maximum: 25,
        description: 'Number of descriptors returned on this page.',
      },
      nextOffset: { type: 'integer', minimum: 0, maximum: 100000 },
      capabilities: {
        type: 'array',
        items: { $ref: '#/$defs/capability' },
      },
    },
    $defs: {
      binding: buildAgentCapabilityBindingSchema(),
      capability: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'revision',
          'title',
          'description',
          'owner',
          'scopes',
          'effects',
          'support',
          'approval',
          'bindings',
          'verification',
        ],
        properties: {
          id: { type: 'string', pattern: '^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$' },
          revision: { type: 'integer', minimum: 1 },
          title: { type: 'string', minLength: 1, maxLength: 120 },
          description: { type: 'string', minLength: 1, maxLength: 1200 },
          owner: { enum: [...AGENT_CAPABILITY_OWNERS] },
          scopes: {
            type: 'array',
            items: { enum: [...AGENT_CAPABILITY_SCOPES] },
            minItems: 1,
            uniqueItems: true,
          },
          effects: {
            type: 'array',
            items: { enum: [...AGENT_CAPABILITY_EFFECTS] },
            minItems: 1,
            uniqueItems: true,
          },
          support: { enum: ['supported', 'host-dependent', 'runtime-detected'] },
          approval: { enum: ['host-policy', 'policy-dependent', 'governed-cli-approval'] },
          bindings: { type: 'array', items: { $ref: '#/$defs/binding' }, minItems: 1 },
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
          outputSchemaRef: { type: 'string', minLength: 1, maxLength: 512 },
          verification: {
            enum: ['not-applicable', 'result-evidence', 'independent-check-required'],
          },
        },
      },
    },
  } as const;
}

export function buildAgentCapabilityPacketSchema() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://workspai.dev/schemas/workspace-intelligence/agent-capability-packet.v1.json',
    title: 'Workspai agent capability packet',
    description:
      'Task-scoped route plus relevant capability bindings and explicit host observation state. SHA-256 integrity uses RFC 8785 canonical JSON and is not a digital signature.',
    type: 'object',
    additionalProperties: false,
    required: [
      'schemaVersion',
      'status',
      'route',
      'catalog',
      'host',
      'capabilities',
      'budget',
      'integrity',
    ],
    properties: {
      schemaVersion: { const: AGENT_CAPABILITY_PACKET_SCHEMA_VERSION },
      status: { enum: [...AGENT_TASK_ROUTE_STATUSES] },
      route: {
        $ref: 'https://workspai.dev/schemas/workspace-intelligence/agent-task-route.v1.json',
      },
      catalog: {
        type: 'object',
        additionalProperties: false,
        required: ['schemaVersion', 'contractPath'],
        properties: {
          schemaVersion: { const: AGENT_CAPABILITY_CATALOG_SCHEMA_VERSION },
          contractPath: { const: AGENT_CAPABILITY_CATALOG_CONTRACT_PATH },
        },
      },
      host: {
        type: 'object',
        additionalProperties: false,
        required: ['availability', 'permission', 'execution', 'modelCompliance'],
        allOf: [
          {
            if: {
              anyOf: [
                {
                  properties: { availability: { enum: ['available', 'unavailable'] } },
                  required: ['availability'],
                },
                {
                  properties: { permission: { enum: ['granted', 'denied', 'requires-approval'] } },
                  required: ['permission'],
                },
                {
                  properties: {
                    execution: { enum: ['not-invoked', 'running', 'succeeded', 'failed'] },
                  },
                  required: ['execution'],
                },
                {
                  properties: {
                    modelCompliance: { enum: ['compliant', 'non-compliant', 'partial'] },
                  },
                  required: ['modelCompliance'],
                },
                {
                  properties: { observedBy: { type: 'string' } },
                  required: ['observedBy'],
                },
                {
                  properties: { observedAt: { type: 'string' } },
                  required: ['observedAt'],
                },
                {
                  properties: { evidenceRefs: { type: 'array' } },
                  required: ['evidenceRefs'],
                },
              ],
            },
            then: {
              required: ['observedBy', 'observedAt', 'evidenceRefs'],
              properties: {
                observedBy: { type: 'string', minLength: 1, maxLength: 160 },
                observedAt: { type: 'string', format: 'date-time' },
                evidenceRefs: { type: 'array', minItems: 1 },
              },
            },
          },
        ],
        properties: {
          availability: { enum: ['available', 'unavailable', 'not-observed'] },
          permission: {
            enum: ['granted', 'denied', 'requires-approval', 'not-applicable', 'not-observed'],
          },
          execution: { enum: ['not-invoked', 'running', 'succeeded', 'failed', 'not-observed'] },
          modelCompliance: {
            enum: ['compliant', 'non-compliant', 'partial', 'not-observed'],
            description:
              'Evidence-backed host observation of model behavior for the current route; it is not a provider/model feature profile or a quota/availability guarantee.',
          },
          evidenceRefs: {
            type: 'array',
            maxItems: 32,
            uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: 512 },
          },
          observedBy: { type: 'string', minLength: 1, maxLength: 160 },
          observedAt: { type: 'string', format: 'date-time' },
        },
      },
      capabilities: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'id',
            'revision',
            'owner',
            'scope',
            'effect',
            'support',
            'approval',
            'binding',
            'observation',
          ],
          properties: {
            id: { type: 'string', minLength: 1 },
            revision: { type: 'integer', minimum: 1 },
            owner: { enum: [...AGENT_CAPABILITY_OWNERS] },
            scope: { enum: [...AGENT_CAPABILITY_SCOPES] },
            effect: { enum: [...AGENT_CAPABILITY_EFFECTS] },
            support: { enum: ['supported', 'host-dependent', 'runtime-detected'] },
            approval: { enum: ['host-policy', 'policy-dependent', 'governed-cli-approval'] },
            binding: {
              $ref: 'https://workspai.dev/schemas/workspace-intelligence/agent-capability-catalog.v1.json#/$defs/binding',
            },
            observation: {
              type: 'object',
              additionalProperties: false,
              required: [
                'cliSupport',
                'projectAvailability',
                'hostAvailability',
                'permission',
                'invocation',
                'verification',
              ],
              allOf: [
                {
                  if: {
                    anyOf: [
                      {
                        properties: { cliSupport: { enum: ['supported', 'unsupported'] } },
                        required: ['cliSupport'],
                      },
                      {
                        properties: { projectAvailability: { enum: ['available', 'unavailable'] } },
                        required: ['projectAvailability'],
                      },
                      {
                        properties: { hostAvailability: { enum: ['available', 'unavailable'] } },
                        required: ['hostAvailability'],
                      },
                      {
                        properties: {
                          permission: { enum: ['granted', 'denied', 'requires-approval'] },
                        },
                        required: ['permission'],
                      },
                      {
                        properties: {
                          invocation: { enum: ['not-invoked', 'running', 'succeeded', 'failed'] },
                        },
                        required: ['invocation'],
                      },
                      {
                        properties: { verification: { enum: ['pending', 'passed', 'failed'] } },
                        required: ['verification'],
                      },
                      {
                        properties: { observedBy: { type: 'string' } },
                        required: ['observedBy'],
                      },
                      {
                        properties: { observedAt: { type: 'string' } },
                        required: ['observedAt'],
                      },
                      {
                        properties: { evidenceRefs: { type: 'array' } },
                        required: ['evidenceRefs'],
                      },
                    ],
                  },
                  then: {
                    required: ['observedBy', 'observedAt', 'evidenceRefs'],
                    properties: {
                      observedBy: { type: 'string', minLength: 1, maxLength: 160 },
                      observedAt: { type: 'string', format: 'date-time' },
                      evidenceRefs: { type: 'array', minItems: 1 },
                    },
                  },
                },
              ],
              properties: {
                cliSupport: { enum: ['supported', 'unsupported', 'not-observed'] },
                projectAvailability: {
                  enum: ['available', 'unavailable', 'not-applicable', 'not-observed'],
                },
                hostAvailability: {
                  enum: ['available', 'unavailable', 'not-applicable', 'not-observed'],
                },
                permission: {
                  enum: [
                    'granted',
                    'denied',
                    'requires-approval',
                    'not-applicable',
                    'not-observed',
                  ],
                },
                invocation: {
                  enum: ['not-invoked', 'running', 'succeeded', 'failed', 'not-observed'],
                },
                verification: {
                  enum: ['not-requested', 'pending', 'passed', 'failed', 'not-observed'],
                },
                evidenceRefs: {
                  type: 'array',
                  maxItems: 32,
                  uniqueItems: true,
                  items: { type: 'string', minLength: 1, maxLength: 512 },
                },
                observedBy: { type: 'string', minLength: 1, maxLength: 160 },
                observedAt: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
      },
      budget: {
        type: 'object',
        additionalProperties: false,
        required: ['maxBytes', 'usedBytes', 'accounting'],
        properties: {
          maxBytes: { type: 'integer', minimum: 1024, maximum: 131072 },
          usedBytes: {
            type: 'integer',
            minimum: 1,
            description:
              'Exact UTF-8 byte length of the serialized capability packet, including its final newline.',
          },
          accounting: { const: 'utf8-json-with-newline' },
        },
      },
      integrity: {
        type: 'object',
        additionalProperties: false,
        required: ['algorithm', 'canonicalization', 'payloadHash'],
        properties: {
          algorithm: { const: 'sha256' },
          canonicalization: { const: 'RFC8785' },
          payloadHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        },
      },
    },
  } as const;
}

export function buildAgentActionReceiptSchema() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://workspai.dev/schemas/workspace-intelligence/agent-action-receipt.v1.json',
    title: 'Workspai agent action receipt',
    description:
      'Process-generated evidence about one observed capability invocation. SHA-256 digests use RFC 8785 canonical JSON and are not digital signatures. The receipt does not attest to model compliance or task completion.',
    type: 'object',
    additionalProperties: false,
    required: [
      'schemaVersion',
      'receiptId',
      'capabilityId',
      'capabilityRevision',
      'issuer',
      'binding',
      'scope',
      'effect',
      'invocation',
      'authorization',
      'verification',
      'result',
      'integrity',
    ],
    properties: {
      schemaVersion: { const: AGENT_ACTION_RECEIPT_SCHEMA_VERSION },
      receiptId: { type: 'string', format: 'uuid' },
      capabilityId: { type: 'string', minLength: 1 },
      capabilityRevision: { type: 'integer', minimum: 1 },
      issuer: { type: 'string', minLength: 1, maxLength: 120 },
      binding: buildAgentCapabilityBindingSchema(),
      scope: {
        type: 'object',
        additionalProperties: false,
        required: ['kind'],
        properties: {
          kind: { enum: [...AGENT_CAPABILITY_SCOPES] },
          reference: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
      effect: { enum: [...AGENT_CAPABILITY_EFFECTS] },
      invocation: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'startedAt', 'completedAt', 'exitCode'],
        properties: {
          status: { enum: ['succeeded', 'failed'] },
          startedAt: { type: 'string', format: 'date-time' },
          completedAt: { type: 'string', format: 'date-time' },
          exitCode: {
            type: 'object',
            additionalProperties: false,
            required: ['status'],
            properties: {
              status: { enum: ['not-applicable', 'not-observed', 'observed'] },
              value: { type: 'integer' },
            },
            oneOf: [
              { properties: { status: { const: 'observed' } }, required: ['status', 'value'] },
              {
                properties: { status: { enum: ['not-applicable', 'not-observed'] } },
                required: ['status'],
                not: { required: ['value'] },
              },
            ],
          },
        },
      },
      authorization: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'enforcementOwner'],
        properties: {
          status: {
            enum: ['not-observed', 'granted', 'denied', 'requires-approval', 'not-applicable'],
          },
          enforcementOwner: { enum: ['agent-host', 'workspai-cli', 'external-service', 'unknown'] },
        },
      },
      verification: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'taskCompletion'],
        properties: {
          status: { enum: ['not-requested', 'pending', 'passed', 'failed', 'not-observed'] },
          taskCompletion: { const: 'not-claimed' },
        },
      },
      result: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'sha256', 'serialization'],
        properties: {
          status: { enum: ['returned', 'error'] },
          sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          serialization: { const: 'rfc8785-json-utf8' },
        },
      },
      integrity: {
        type: 'object',
        additionalProperties: false,
        required: ['algorithm', 'canonicalization', 'payloadHash'],
        properties: {
          algorithm: { const: 'sha256' },
          canonicalization: { const: 'RFC8785' },
          payloadHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        },
      },
    },
  } as const;
}
