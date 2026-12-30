import {
  AgentCapabilityPacketBudgetError,
  buildAgentCapabilityPacket,
} from './contracts/agent-capability-contract.js';
import {
  buildRouteRefusal,
  DEFAULT_AGENT_TASK_ROUTE_MAX_BYTES,
  type AgentTaskRouteResult,
} from './agent-task-route.js';

/** Project the already validated route once. A retry must never repeat discovery or writes. */
export function buildTaskCapabilityPacket(route: AgentTaskRouteResult, maxBytes: number) {
  try {
    return buildAgentCapabilityPacket(route, maxBytes);
  } catch (error) {
    if (!(error instanceof AgentCapabilityPacketBudgetError)) throw error;

    const routeLimit = Math.min(maxBytes, DEFAULT_AGENT_TASK_ROUTE_MAX_BYTES);
    if (route.status === 'project-selection-required') {
      // Keep selection actionable even at the 1 KiB minimum. The outer envelope
      // has no bindings here, so only the recovery and candidate list vary.
      const pathMissing = route.reason === 'path-not-found';
      return buildAgentCapabilityPacket(
        buildRouteRefusal({
          status: route.status,
          reason: route.reason,
          candidates: route.candidates,
          maxBytes: routeLimit,
          availableBytes: route.budget.usedBytes - (error.measuredBytes - maxBytes),
          recovery: [
            pathMissing
              ? {
                  kind: 'select-path',
                  requiredOption: '--path',
                  message: 'Correct or omit --path.',
                }
              : {
                  kind: 'select-project',
                  requiredOption: '--project',
                  message: 'Select the verified project root.',
                },
          ],
        }),
        maxBytes
      );
    }

    // When the route alone exceeded its independent cap, increasing the
    // envelope cannot help. Preserve the standalone route retry in that case.
    const routeTooLarge = route.status === 'insufficient-budget';
    const retryView = routeTooLarge ? 'route' : 'capabilities';
    return buildAgentCapabilityPacket(
      buildRouteRefusal({
        status: 'insufficient-budget',
        reason: 'route-exceeds-budget',
        maxBytes: routeLimit,
        requiredBytes: routeTooLarge ? route.budget.requiredBytes : error.requiredBytes,
        recovery: [
          {
            kind: 'retry',
            message: `Repeat the same request with --view ${retryView} and --max-bytes set to route.budget.requiredBytes.`,
          },
        ],
      }),
      maxBytes
    );
  }
}
