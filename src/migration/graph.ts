import { chain, defineGraph, GraphError, type GraphNode, type Scheduler, type SchedulerOptions } from '@cadre-dev/framework/graph';

export function migrationLanes(concurrency: number): SchedulerOptions {
  return {
    concurrency,
    lanes: { unit: concurrency, task: concurrency, work: concurrency },
  };
}

interface GraphContext {
  readonly scheduler: Scheduler;
}

function unwrapGraphError(error: unknown): unknown {
  let current = error;
  while (current instanceof GraphError && current.cause !== undefined) {
    current = current.cause;
  }
  return current;
}

export async function runGraph<T extends GraphContext>(
  name: string, nodes: GraphNode<T>[], services: T, signal: AbortSignal, concurrent = false,
) {
  signal.throwIfAborted();
  if (!nodes.length) return;
  const wired = concurrent ? nodes : chain(nodes);
  let result;
  try {
    result = await services.scheduler.run(defineGraph(name, wired), services, { signal });
  } catch (error) {
    throw unwrapGraphError(error);
  }
  signal.throwIfAborted();
  if (result.status !== 'completed') throw unwrapGraphError(result.error) ?? new Error(`${name}: ${result.status}`);
}
