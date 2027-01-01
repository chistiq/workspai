import { AsyncLocalStorage } from 'node:async_hooks';

export type GraphConsumerExecutionEvent = {
  readonly boundary: 'native-workspace-algorithm' | 'canonical-snapshot' | 'package-producer';
  readonly operation: string;
  readonly digest: string;
  readonly requestBytes?: number;
  readonly responseBytes?: number;
  readonly retainedBytes?: number;
};

const executions = new AsyncLocalStorage<GraphConsumerExecutionEvent[]>();

/** Only successful product boundaries may contribute execution evidence. */
export function recordGraphConsumerExecution(event: GraphConsumerExecutionEvent): void {
  const active = executions.getStore();
  if (!active) return;
  if (!/^[a-f0-9]{64}$/u.test(event.digest))
    throw new Error('GRAPH_CONSUMER_EXECUTION_DIGEST_INVALID');
  active.push(Object.freeze({ ...event }));
}

/** Request-scoped audit; registry membership alone never creates an event. */
export async function captureGraphConsumerExecution<T>(
  consumer: string,
  run: () => T | Promise<T>
): Promise<{
  value: T;
  evidence: {
    consumer: string;
    observed: boolean;
    events: readonly GraphConsumerExecutionEvent[];
  };
}> {
  const collected: GraphConsumerExecutionEvent[] = [];
  return executions.run(collected, async () => {
    const value = await run();
    const events = Object.freeze([...collected]);
    return { value, evidence: { consumer, observed: events.length > 0, events } };
  });
}
