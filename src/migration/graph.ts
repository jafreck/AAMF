import { defineGraph, GraphError, type GraphNode, type Scheduler, type SchedulerOptions } from '@cadre-dev/framework/graph';

export function migrationLanes(concurrency: number): SchedulerOptions {
  return {
    concurrency,
    lanes: { unit: concurrency, task: concurrency, work: concurrency },
  };
}

export function taskSubgraphWeights(
  tasks: readonly { readonly id: string; readonly dependsOn: readonly string[]; readonly weight: number }[],
  downstreamTail: number,
): Map<string, number> {
  const ids = new Set(tasks.map(item => item.id));
  const hasDependent = new Set<string>();
  for (const item of tasks) {
    for (const dep of item.dependsOn) {
      if (ids.has(dep)) hasDependent.add(dep);
    }
  }
  const bonus = Math.max(0, downstreamTail);
  return new Map(tasks.map(item => [item.id, item.weight + (hasDependent.has(item.id) ? 0 : bonus)]));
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
  name: string,
  nodes: GraphNode<T>[],
  services: T,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!nodes.length) return;
  let result;
  try {
    result = await services.scheduler.run(defineGraph(name, nodes), services, { signal });
  } catch (error) {
    throw unwrapGraphError(error);
  }
  signal.throwIfAborted();
  if (result.status !== 'completed') throw unwrapGraphError(result.error) ?? new Error(`${name}: ${result.status}`);
}
