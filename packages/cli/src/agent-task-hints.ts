import { parseProjectCheckRequest, projectCheckNamesLimit } from './project-check-declarations.js';

export type AgentTaskHints = {
  query?: string;
  checks?: string[];
  browser?: boolean;
};

export function parseAgentTaskHints(input: unknown): AgentTaskHints | undefined {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Task hints must be an object with optional query, checks and browser fields.');
  }
  const { query, checks, browser } = input as Record<string, unknown>;
  const issues: string[] = [];
  if (Object.keys(input).some((key) => key !== 'query' && key !== 'checks' && key !== 'browser')) {
    issues.push('Task hints only support query, checks and browser.');
  }
  if (
    query !== undefined &&
    (typeof query !== 'string' ||
      !query.trim() ||
      /\p{Cc}/u.test(query) ||
      Buffer.byteLength(query, 'utf8') > 512)
  ) {
    issues.push('The task hint query must be nonempty text of at most 512 UTF-8 bytes.');
  }
  if (browser !== undefined && typeof browser !== 'boolean') {
    issues.push('The task hint browser must be a boolean (true or false).');
  }
  if (checks !== undefined) {
    if (!Array.isArray(checks) || checks.length > projectCheckNamesLimit) {
      issues.push(`Select up to ${projectCheckNamesLimit} declared checks in task hints.`);
    } else {
      for (const [index, check] of checks.entries()) {
        try {
          if (typeof check !== 'string') throw new Error();
          parseProjectCheckRequest(check);
        } catch {
          issues.push(
            `checks[${index}] must use an exact declared name such as package-script/check:guide-content.`
          );
        }
      }
    }
  }
  if (issues.length) throw new Error(issues.join(' '));
  return {
    ...(typeof query === 'string' ? { query: query.trim() } : {}),
    ...(Array.isArray(checks) ? { checks: [...new Set(checks as string[])] } : {}),
    ...(typeof browser === 'boolean' ? { browser } : {}),
  };
}

export function readAgentTaskHintsJson(value: string): AgentTaskHints | undefined {
  if (Buffer.byteLength(value, 'utf8') > 2048) {
    throw new Error('--hints must not exceed 2048 UTF-8 bytes.');
  }
  let input: unknown;
  try {
    input = JSON.parse(value) as unknown;
  } catch {
    throw new Error('--hints must contain valid JSON.');
  }
  return parseAgentTaskHints(input);
}
