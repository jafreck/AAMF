import { defineFlow, FlowRunner, type FlowNode, type PriorityWorkerPool } from '@cadre-dev/framework/flow';

interface GraphContext {
  readonly pool: PriorityWorkerPool;
  readonly spec: { agents: { concurrency: number } };
}

function unwrapFlowError(error: unknown): unknown {
  let current = error;
  while (current instanceof Error && current.name === 'FlowExecutionError' && current.cause !== undefined) {
    current = current.cause;
  }
  return current;
}

export async function runGraph<T extends GraphContext>(
  name: string, nodes: FlowNode<T>[], services: T, signal: AbortSignal, concurrent = false,
) {
  signal.throwIfAborted();
  if (!nodes.length) return;
  let result;
  try {
    result = await new FlowRunner<T>().run(defineFlow(name, nodes), services, {
      signal, concurrentNodes: concurrent, concurrency: services.spec.agents.concurrency,
      workerPool: services.pool, serializeContext: false,
    });
  } catch (error) {
    throw unwrapFlowError(error);
  }
  signal.throwIfAborted();
  if (result.status !== 'completed') throw unwrapFlowError(result.error) ?? new Error(`${name}: ${result.status}`);
}
