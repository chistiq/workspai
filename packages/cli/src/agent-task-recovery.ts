import { MAX_AGENT_TASK_BYTES } from './agent-task-input.js';

/** Portable argv data, never a shell program assembled from a user request. */
export type AgentTaskRecovery = {
  kind: 'retry' | 'select-project' | 'select-path' | 'select-workspace' | 'native';
  message: string;
  requiredOption?: '--project' | '--path' | '--workspace' | '--workspace-default';
  command?: {
    executable: 'workspai';
    args: string[];
    cwd: '.';
    cwdBase: 'request-project-directory';
  };
};

export type AgentTaskRequest = {
  task: string;
  taskStdin?: boolean;
  forAgent: string;
  project: string;
  path?: string;
  retainHints?: boolean;
  workspaceChoice?: 'managed-default' | 'explicit';
  limit: number;
  maxBytes: number;
};

export function taskContextRetry(
  request: AgentTaskRequest,
  overrides: Partial<AgentTaskRequest> = {}
): AgentTaskRecovery {
  const input = { ...request, ...overrides };
  if (input.workspaceChoice === 'explicit') {
    return {
      kind: 'select-workspace',
      requiredOption: '--workspace',
      message: `Repeat the exact user-approved canonical workspace root with --workspace. Retry the same project and task with --limit ${input.limit} and --max-bytes ${input.maxBytes}; preserve existing --path and --hints when present.`,
    };
  }
  // Keep stdin out of process arguments. Escaped text can also be much larger
  // on the wire than the original task, even with a valid input byte count.
  const useStdin =
    input.taskStdin || Buffer.byteLength(JSON.stringify(input.task), 'utf8') > MAX_AGENT_TASK_BYTES;
  return {
    kind: 'retry',
    message: [
      'Retry once with the same project, task and host.',
      ...(useStdin ? ['Supply the original UTF-8 request on stdin.'] : []),
      ...(input.retainHints
        ? ['Replace <original-task-hints-json> with the original --hints value.']
        : []),
    ].join(' '),
    command: {
      executable: 'workspai',
      args: [
        'agent',
        'context',
        '--project',
        input.project,
        ...(useStdin ? ['--task-stdin'] : ['--task', input.task]),
        '--for-agent',
        input.forAgent,
        '--limit',
        String(input.limit),
        '--max-bytes',
        String(input.maxBytes),
        ...(input.path === undefined ? [] : ['--path', input.path]),
        ...(input.retainHints ? ['--hints', '<original-task-hints-json>'] : []),
        ...(input.workspaceChoice === 'managed-default' ? ['--workspace-default'] : []),
      ],
      cwd: '.',
      cwdBase: 'request-project-directory',
    },
  };
}
