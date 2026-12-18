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
} from '@cadre-dev/framework/flow';
import type { WorkspaceGitRepo } from '../../workspace/git-repo.js';
import type { FlowSnapshotRow } from '../../workspace/run-ledger.js';
import { z } from 'zod';

const checkpointSchema = z.object({
  flowId: z.string().min(1),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedExecutionIds: z.array(z.string()),
  outputs: z.record(z.string(), z.unknown()),
  executionOutputs: z.record(z.string(), z.unknown()),
  metadata: z.record(z.string(), z.unknown()).optional(),
  error: z.unknown().optional(),
});

interface FlowCheckpointStorage {
  getFlowSnapshot(flowId: string): FlowSnapshotRow | undefined;
  saveFlowSnapshot(expectedGeneration: number, flowId: string, snapshot: unknown): void;
}

export interface LedgerCheckpointAdapterOptions {
  readonly ledger: FlowCheckpointStorage;
  readonly gitRepo: WorkspaceGitRepo;
  readonly getExpectedGeneration: () => number;
}

function toSerializableSnapshot<TContext>(
  snapshot: FlowCheckpointSnapshot<TContext>,
): FlowCheckpointSnapshot<TContext> {
  return {
    flowId: snapshot.flowId,
    status: snapshot.status,
    startedAt: snapshot.startedAt,
    updatedAt: snapshot.updatedAt,
    completedExecutionIds: [...snapshot.completedExecutionIds],
    outputs: { ...snapshot.outputs },
    executionOutputs: { ...snapshot.executionOutputs },
    ...(snapshot.metadata !== undefined ? { metadata: { ...snapshot.metadata } } : {}),
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
  };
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
    const serializable = toSerializableSnapshot(snapshot);
    this.ledger.saveFlowSnapshot(expectedGeneration, snapshot.flowId, serializable);
  }

  async load(flowId: string): Promise<FlowCheckpointSnapshot<TContext> | null> {
    const expectedGeneration = this.getExpectedGeneration();
    const row = this.ledger.getFlowSnapshot(flowId);
    if (!row || row.generation !== expectedGeneration) return null;
    const saved = checkpointSchema.parse(row.snapshot) as FlowCheckpointSnapshot<TContext>;
    if (saved.flowId !== flowId || new Set(saved.completedExecutionIds).size !== saved.completedExecutionIds.length) {
      throw new Error(`Invalid checkpoint execution cursor for ${flowId}`);
    }
    return toSerializableSnapshot(saved);
  }
}
