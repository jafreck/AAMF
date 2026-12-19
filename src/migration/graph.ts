import { defineFlow, FlowRunner, type FlowNode, type PriorityWorkerPool } from '@cadre-dev/framework/flow';

interface GraphContext {
  readonly pool: PriorityWorkerPool;
  readonly spec: { agents: { concurrency: number } };
}

export async function runGraph<T extends GraphContext>(
  name: string, nodes: FlowNode<T>[], services: T, signal: AbortSignal, concurrent = false,
) {
  signal.throwIfAborted();
  if (!nodes.length) return;
  // Only leaf operations acquire the shared pool. A parent waiting for a nested flow must not hold a slot.
  const result = await new FlowRunner<T>().run(defineFlow(name, nodes), services, {
    signal, concurrentNodes: concurrent, concurrency: services.spec.agents.concurrency,
    workerPool: services.pool, serializeContext: false,
  });
  signal.throwIfAborted();
  if (result.status !== 'completed') throw result.error ?? new Error(`${name}: ${result.status}`);
}
