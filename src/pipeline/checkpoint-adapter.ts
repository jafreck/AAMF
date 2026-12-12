/**
 * Generation-fenced Cadre `FlowCheckpointAdapter` backed by SQLite `RunLedger`
 * and single-authority Git promotion receipts (`GitWorkspaceRepo`).
 *
 * - `save(snapshot)` enforces strict generation fencing via
 *   `RunLedger.saveFlowSnapshot(expectedGeneration, flowId, snapshot)` — throwing
 *   `StaleGenerationError` if a rewind bumped the run generation.
 * - `load(flowId)` derives Stage 3 (`stage3-ready-dag`) `completedExecutionIds`
 *   strictly from committed Git receipts & unit certificate refs rather than
 *   trusting mutable snapshot flags.
 *
 * @module pipeline/checkpoint-adapter
 */

import type {
  FlowCheckpointAdapter,
  FlowCheckpointSnapshot,
} from '@cadre-dev/framework/flow';
import { taskNodeId, unitGateNodeId } from '../analysis/dag-scheduler.js';
import type { PromotionReceipt } from '../spec/contracts.js';
import type { GitWorkspaceRepo } from '../workspace/git-repo.js';
import type { RunLedger } from '../workspace/run-ledger.js';

export const STAGE3_FLOW_ID = 'stage3-ready-dag';

export interface LedgerCheckpointAdapterOptions {
  readonly ledger: RunLedger;
  readonly gitRepo: GitWorkspaceRepo;
  readonly getExpectedGeneration: () => number;
  /** Flow ID treated as Stage 3 Ready-DAG (defaults to `'stage3-ready-dag'`). */
  readonly stage3FlowId?: string;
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
  gitRepo: GitWorkspaceRepo,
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
  private readonly ledger: RunLedger;
  private readonly gitRepo: GitWorkspaceRepo;
  private readonly getExpectedGeneration: () => number;
  private readonly stage3FlowId: string;

  constructor(options: LedgerCheckpointAdapterOptions) {
    this.ledger = options.ledger;
    this.gitRepo = options.gitRepo;
    this.getExpectedGeneration = options.getExpectedGeneration;
    this.stage3FlowId = options.stage3FlowId ?? STAGE3_FLOW_ID;
  }

  async save(snapshot: FlowCheckpointSnapshot<TContext>): Promise<void> {
    const expectedGeneration = this.getExpectedGeneration();
    const serializable = toSerializableSnapshot(snapshot);
    this.ledger.saveFlowSnapshot(expectedGeneration, snapshot.flowId, serializable);
  }

  async load(flowId: string): Promise<FlowCheckpointSnapshot<TContext> | null> {
    const expectedGeneration = this.getExpectedGeneration();
    const row = this.ledger.getFlowSnapshot(flowId);
    const saved =
      row && row.generation === expectedGeneration && row.snapshot && typeof row.snapshot === 'object'
        ? (row.snapshot as FlowCheckpointSnapshot<TContext>)
        : null;

    const isStage3 = flowId === this.stage3FlowId || flowId.endsWith(`/${this.stage3FlowId}`);
    if (!isStage3) {
      if (!saved || saved.flowId !== flowId) return null;
      return toSerializableSnapshot(saved);
    }

    return this.loadStage3FromGitReceipts(flowId, expectedGeneration, saved);
  }

  private async loadStage3FromGitReceipts(
    flowId: string,
    expectedGeneration: number,
    saved: FlowCheckpointSnapshot<TContext> | null,
  ): Promise<FlowCheckpointSnapshot<TContext> | null> {
    const { receipts, rewoundSafePointCommit } = await collectActiveLineReceipts(this.gitRepo);

    const provenTaskReceipts = new Map<string, { commitOid: string; receipt: PromotionReceipt }>();
    const provenUnitCerts = new Map<string, { commitOid: string; treeOid: string }>();

    // 1. Committed task, unit-publish, and unit-cert receipts on the active Git integration line
    for (const entry of receipts) {
      if (entry.receipt.kind === 'task' && entry.receipt.taskId) {
        provenTaskReceipts.set(entry.receipt.taskId, entry);
      } else if ((entry.receipt.kind === 'unit-cert' || entry.receipt.kind === 'unit-publish') && entry.receipt.unitId) {
        provenUnitCerts.set(entry.receipt.unitId, {
          commitOid: entry.commitOid,
          treeOid: entry.receipt.resultTreeOid,
        });
        for (const task of this.ledger.listTasks({ unitId: entry.receipt.unitId })) {
          if (!provenTaskReceipts.has(task.taskId)) {
            provenTaskReceipts.set(task.taskId, entry);
          }
        }
      }
    }

    // 2. Preserved unit certificates from rewind safe point or verified cert refs
    const preservedCertUnits = new Set<string>();
    if (rewoundSafePointCommit) {
      const matchingSp = this.ledger
        .listSafePoints()
        .find((sp) => sp.commitOid === rewoundSafePointCommit);
      for (const cert of matchingSp?.unitCerts ?? []) {
        preservedCertUnits.add(cert.unitId);
      }
    }

    for (const unit of this.ledger.listUnits()) {
      if (!unit.cert || !unit.certCommit) continue;
      const refCommit = await this.gitRepo.getRef(this.gitRepo.unitCertRef(unit.unitId));
      if (!refCommit || refCommit !== unit.certCommit) continue;

      const validForLine = rewoundSafePointCommit
        ? preservedCertUnits.has(unit.unitId) || unit.cert.generation === expectedGeneration
        : true;
      if (!validForLine) continue;

      provenUnitCerts.set(unit.unitId, {
        commitOid: unit.certCommit,
        treeOid: unit.cert.treeOid,
      });

      // If a unit is certified on the active line (e.g. preserved by a safe cut rewind),
      // its member tasks are also proven complete on the active tree.
      if (preservedCertUnits.has(unit.unitId)) {
        for (const task of this.ledger.listTasks({ unitId: unit.unitId })) {
          if (!provenTaskReceipts.has(task.taskId)) {
            provenTaskReceipts.set(task.taskId, {
              commitOid: unit.certCommit,
              receipt: {
                version: 1,
                opId: `preserved-cert:${unit.unitId}:${task.taskId}`,
                runId: this.gitRepo.runId,
                generation: expectedGeneration,
                planHash: unit.cert.planHash,
                kind: 'task',
                taskId: task.taskId,
                unitId: unit.unitId,
                expectedParentCommit: unit.certCommit,
                resultTreeOid: unit.cert.treeOid,
                prerequisiteReceipts: [],
                authoredDelta: { added: [], modified: [], deleted: [] },
                wiringPaths: [],
                gateEvidence: [],
                timestamp: unit.cert.certifiedAt,
              },
            });
          }
        }
      }
    }

    const completedExecutionIds: string[] = [];
    const outputs: Record<string, unknown> = {};
    const executionOutputs: Record<string, unknown> = {};

    for (const [taskId, entry] of [...provenTaskReceipts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const nodeId = taskNodeId(taskId);
      const execId = `${flowId}/${nodeId}`;
      completedExecutionIds.push(execId);
      const recoveredOutput =
        saved?.executionOutputs[execId]
        ?? saved?.outputs[nodeId]
        ?? {
          taskId,
          unitId: entry.receipt.unitId,
          commitOid: entry.commitOid,
          treeOid: entry.receipt.resultTreeOid,
          receipt: entry.receipt,
          recoveredFromGitReceipt: true,
        };
      executionOutputs[execId] = recoveredOutput;
      outputs[nodeId] = recoveredOutput;
    }

    for (const [unitId, certInfo] of [...provenUnitCerts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const nodeId = unitGateNodeId(unitId);
      const execId = `${flowId}/${nodeId}`;
      completedExecutionIds.push(execId);
      const unitRow = this.ledger.getUnit(unitId);
      const recoveredOutput =
        saved?.executionOutputs[execId]
        ?? saved?.outputs[nodeId]
        ?? unitRow?.cert
        ?? { unitId, commitOid: certInfo.commitOid, treeOid: certInfo.treeOid };
      executionOutputs[execId] = recoveredOutput;
      outputs[nodeId] = recoveredOutput;
    }

    if (completedExecutionIds.length === 0 && !saved) {
      return null;
    }

    const now = new Date().toISOString();
    return {
      flowId,
      status: saved?.status ?? 'running',
      startedAt: saved?.startedAt ?? now,
      updatedAt: saved?.updatedAt ?? now,
      completedExecutionIds,
      outputs,
      executionOutputs,
      ...(saved?.metadata !== undefined ? { metadata: { ...saved.metadata } } : {}),
    };
  }
}
