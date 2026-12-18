/**
 * Generation-fenced Cadre `FlowCheckpointAdapter` backed by SQLite `RunLedger`.
 *
 * - `save(snapshot)` enforces strict generation fencing via
 *   `RunLedger.saveFlowSnapshot(expectedGeneration, flowId, snapshot)` — throwing
 *   `StaleGenerationError` if a rewind bumped the run generation.
 *
 * @module pipeline/runtime/checkpoint-adapter
 */

import type {
  FlowCheckpointAdapter,
  FlowCheckpointSnapshot,
  FlowDefinition,
} from '@cadre-dev/framework/flow';
import { STAGE_KEYS, STAGE_NODE_IDS } from '../../spec/stage-ids.js';
import type { FlowSnapshotRow } from '../../workspace/run-ledger.js';
import type { PipelineContext } from './context.js';
import type { StageOutputs } from './recovery.js';
import { z } from 'zod';

const checkpointSchema = z.object({
  flowId: z.string().min(1),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'timed-out']),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedExecutionIds: z.array(z.string()),
  outputs: z.record(z.string(), z.unknown()),
  executionOutputs: z.record(z.string(), z.unknown()),
  fanOuts: z.record(z.string(), z.array(z.unknown())).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  error: z.unknown().optional(),
});

interface FlowCheckpointStorage {
  getFlowSnapshot(flowId: string): FlowSnapshotRow | undefined;
  saveFlowSnapshot(expectedGeneration: number, flowId: string, snapshot: unknown): void;
}

export interface LedgerCheckpointAdapterOptions {
  readonly ledger: FlowCheckpointStorage;
  readonly getExpectedGeneration: () => number;
}

export class LedgerCheckpointAdapter<TContext = Record<string, unknown>>
  implements FlowCheckpointAdapter<TContext>
{
  private readonly ledger: FlowCheckpointStorage;
  private readonly getExpectedGeneration: () => number;

  constructor(options: LedgerCheckpointAdapterOptions) {
    this.ledger = options.ledger;
    this.getExpectedGeneration = options.getExpectedGeneration;
  }

  async save(snapshot: FlowCheckpointSnapshot<TContext>): Promise<void> {
    const expectedGeneration = this.getExpectedGeneration();
    this.ledger.saveFlowSnapshot(expectedGeneration, snapshot.flowId, checkpointSchema.parse(snapshot));
  }

  async load(flowId: string): Promise<FlowCheckpointSnapshot<TContext> | null> {
    const expectedGeneration = this.getExpectedGeneration();
    const row = this.ledger.getFlowSnapshot(flowId);
    if (!row || row.generation !== expectedGeneration) return null;
    const saved = checkpointSchema.parse(row.snapshot) as FlowCheckpointSnapshot<TContext>;
    if (saved.flowId !== flowId || new Set(saved.completedExecutionIds).size !== saved.completedExecutionIds.length) {
      throw new Error(`Invalid checkpoint execution cursor for ${flowId}`);
    }
    return saved;
  }
}

/** Stage rows, not the last runner's status or cursor, supply the top-level checkpoint.
 * Only recipe-specific nodes and nested flows need Cadre's own continuation data. */
export function pipelineCheckpoint(
  ctx: PipelineContext, flow: FlowDefinition<PipelineContext>, stages: StageOutputs,
): FlowCheckpointAdapter<PipelineContext> {
  const generation = ctx.getGeneration();
  const storage = new LedgerCheckpointAdapter<PipelineContext>({ ledger: ctx.ledger, getExpectedGeneration: () => generation });
  const custom = new Set(flow.nodes.map(node => node.id));
  const stageOutputs: Record<string, unknown> = {};
  let missing: string | undefined;
  for (const key of STAGE_KEYS) {
    const node = STAGE_NODE_IDS[key];
    if (!custom.delete(node)) continue;
    if (stages[key] === undefined) {
      missing ??= node;
      continue;
    }
    if (missing) throw new Error(`Missing durable output for ${flow.id}/${missing} before completed stage ${node}`);
    stageOutputs[node] = stages[key];
  }
  return {
    save: snapshot => storage.save(snapshot),
    async load(flowId) {
      if (flowId !== flow.id) return storage.load(flowId);
      const extra = custom.size ? await storage.load(flowId) : null;
      const now = new Date().toISOString();
      const outputs = { ...stageOutputs };
      const executionOutputs = Object.fromEntries(Object.entries(outputs).map(([id, value]) => [`${flowId}/${id}`, value]));
      const completedExecutionIds = Object.keys(executionOutputs);
      if (extra) {
        for (const id of extra.completedExecutionIds) {
          if (!id.startsWith(`${flowId}/`) || !custom.has(id.slice(flowId.length + 1).split('/')[0]!)) continue;
          completedExecutionIds.push(id);
          executionOutputs[id] = extra.executionOutputs[id];
        }
        for (const node of custom) if (Object.hasOwn(extra.outputs, node)) outputs[node] = extra.outputs[node];
      }
      return {
        flowId, status: 'running', startedAt: now, updatedAt: now,
        completedExecutionIds, outputs, executionOutputs,
        metadata: extra?.metadata, fanOuts: extra?.fanOuts,
      };
    },
  };
}
