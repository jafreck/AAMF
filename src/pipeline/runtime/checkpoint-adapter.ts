/**
 * Generation-fenced Cadre `FlowCheckpointAdapter` backed by SQLite `RunLedger`
 * and single-authority Git promotion receipts (`GitWorkspaceRepo`).
 *
 * - `save(snapshot)` enforces strict generation fencing via
 *   `RunLedger.saveFlowSnapshot(expectedGeneration, flowId, snapshot)` — throwing
 *   `StaleGenerationError` if a rewind bumped the run generation.
 * - `collectActiveLineReceipts(gitRepo)` walks the active `integration` chain
 *   back to the latest `rewind` commit or root in chronological order.
 *
 * @module pipeline/runtime/checkpoint-adapter
 */

import type {
  FlowCheckpointAdapter,
  FlowCheckpointSnapshot,
} from '@cadre-dev/framework/flow';
import type { PromotionReceipt } from '../../spec/contracts.js';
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

interface ActiveLineReceipts {
  readonly receipts: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }>;
  readonly rewoundSafePointCommit?: string;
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

/**
 * Walk backwards along the active `refs/aamf/runs/<id>/integration` commit chain
 * from `tipCommit` until the root commit or the most recent `kind: 'rewind'`
 * commit, returning receipts strictly in chronological order.
 */
export async function collectActiveLineReceipts(
  gitRepo: WorkspaceGitRepo,
): Promise<ActiveLineReceipts> {
  const tip = await gitRepo.getRef(gitRepo.integrationRef);
  if (!tip) {
    return { receipts: [] };
  }

  const collected: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> = [];
  let rewoundSafePointCommit: string | undefined;
  let current: string | undefined = tip;
  const visited = new Set<string>();

  while (current && !visited.has(current)) {
    visited.add(current);
    let receipt: PromotionReceipt;
    try {
      receipt = await gitRepo.readReceipt(current);
    } catch {
      break;
    }

    if (receipt.kind === 'rewind') {
      rewoundSafePointCommit = receipt.prerequisiteReceipts[0];
      break;
    }

    collected.push({ commitOid: current, receipt });
    const parents = await gitRepo.getCommitParents(current);
    current = parents[0];
  }

  collected.reverse();
  return { receipts: collected, rewoundSafePointCommit };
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
