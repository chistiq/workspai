/** Stable identities shared by route producers and capability descriptors. */
export const AGENT_TASK_ROUTE_SCHEMA_VERSION = 'workspai.agent-task-route.v1' as const;

export const AGENT_TASK_ROUTE_STATUSES = [
  'ready',
  'partial',
  'project-selection-required',
  'insufficient-budget',
] as const;

export type AgentTaskRouteStatus = (typeof AGENT_TASK_ROUTE_STATUSES)[number];

export const AGENT_TASK_ROUTE_CAPABILITIES = {
  inspect: { id: 'source.inspect', scope: 'project', effect: 'read' },
  search: { id: 'source.search', scope: 'project', effect: 'read' },
  access: { id: 'graph.access', scope: 'project', effect: 'read' },
  test: { id: 'lifecycle.test', scope: 'project', effect: 'execute-project-check' },
  select: { id: 'lifecycle.select', scope: 'project', effect: 'read' },
  review: { id: 'lifecycle.review', scope: 'project', effect: 'read' },
} as const;
