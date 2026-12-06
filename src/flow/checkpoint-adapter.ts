/**
 * FlowCheckpointAdapter — thin bridge between Cadre's native flow snapshots
 * and AAMF's CheckpointManager. No custom cursor extraction, no synthetic
 * completion-ID merging.
 */

import {
  invalidateFlowSnapshot,
  type FlowCheckpointAdapter,
  type FlowCheckpointSnapshot,
} from '@cadre-dev/framework/flow';
import {
  stripSubflowSnapshotPrefixes,
  type CheckpointManager,
  type SerialisableFlowSnapshot,
} from '../core/checkpoint.js';
import type { MigrationFlowContext } from './context.js';
import { requireCleanReceiptLineage } from '../core/epoch-seal.js';
import { nodeIdToPhase } from './phase-registry.js';

function invalidateSnapshotFromPhase<TContext>(
  snapshot: FlowCheckpointSnapshot<TContext>,
  fromPhase: number,
): FlowCheckpointSnapshot<TContext> {
  return invalidateFlowSnapshot(snapshot, (seg) => {
    const phase = nodeIdToPhase(seg);
    return phase >= 0 && phase >= fromPhase;
  });
}

function toSerialisable(
  snapshot: FlowCheckpointSnapshot<MigrationFlowContext>,
): SerialisableFlowSnapshot {
  return {
    flowId: snapshot.flowId,
    status: snapshot.status,
    startedAt: snapshot.startedAt,
    updatedAt: snapshot.updatedAt,
    completedExecutionIds: [...snapshot.completedExecutionIds],
    outputs: { ...snapshot.outputs },
    executionOutputs: { ...snapshot.executionOutputs },
    ...(snapshot.metadata !== undefined ? { metadata: { ...snapshot.metadata } } : {}),
    error: snapshot.error,
  };
}

/** Top-level native Cadre flow checkpoint adapter. */
export class AamfFlowCheckpointAdapter implements FlowCheckpointAdapter<MigrationFlowContext> {
  constructor(private readonly checkpoint: CheckpointManager) {}

  async load(flowId: string): Promise<FlowCheckpointSnapshot<MigrationFlowContext> | null> {
    const state = this.checkpoint.getState();
    let stored = state.__flowCheckpoint;
    if (!stored || typeof stored !== 'object' || stored.flowId !== flowId) return null;
    if (state.invalidatedFromPhase !== undefined) {
      stored = invalidateSnapshotFromPhase(stored, state.invalidatedFromPhase);
      state.__flowCheckpoint = stored;
      state.invalidatedFromPhase = undefined;
      await this.checkpoint.save(state);
    }
    return {
      ...stored,
      completedExecutionIds: [...stored.completedExecutionIds],
      outputs: { ...stored.outputs },
      executionOutputs: { ...stored.executionOutputs },
      ...(stored.metadata !== undefined ? { metadata: { ...stored.metadata } } : {}),
    } as FlowCheckpointSnapshot<MigrationFlowContext>;
  }

  async save(snapshot: FlowCheckpointSnapshot<MigrationFlowContext>): Promise<void> {
    const state = this.checkpoint.getState();
    let serialisable = toSerialisable(snapshot);
    if (state.invalidatedFromPhase !== undefined) {
      serialisable = invalidateSnapshotFromPhase(serialisable, state.invalidatedFromPhase);
    }
    state.__flowCheckpoint = serialisable;
    await this.checkpoint.save(state);
  }
}

/**
 * Reusable native Cadre checkpoint adapter for dynamic subflows (Phases 4, 5, 6, 7).
 * Each subflow stores its own native snapshot under `state.subflowCheckpoints[scopeKey]`.
 */
export class SubflowCheckpointAdapter implements FlowCheckpointAdapter<MigrationFlowContext> {
  constructor(
    private readonly checkpoint: CheckpointManager,
    private readonly scopeKey: string,
    private readonly ownerPhase: number,
  ) {}

  async load(flowId: string): Promise<FlowCheckpointSnapshot<MigrationFlowContext> | null> {
    const state = this.checkpoint.getState();
    const record = state.subflowCheckpoints?.[this.scopeKey];
    const pendingPrefixes = state.invalidatedSubflowPrefixes?.[this.scopeKey];

    if (pendingPrefixes && pendingPrefixes.length > 0) {
      if (record && record.snapshot.flowId === flowId) {
        record.snapshot = stripSubflowSnapshotPrefixes(record.snapshot, pendingPrefixes);
      }
      delete state.invalidatedSubflowPrefixes![this.scopeKey];
      if (Object.keys(state.invalidatedSubflowPrefixes!).length === 0) {
        state.invalidatedSubflowPrefixes = undefined;
      }
      await this.checkpoint.save(state);
    }

    if (!record || record.snapshot.flowId !== flowId) return null;
    const stored = record.snapshot;
    return {
      ...stored,
      completedExecutionIds: [...stored.completedExecutionIds],
      outputs: { ...stored.outputs },
      executionOutputs: { ...stored.executionOutputs },
      ...(stored.metadata !== undefined ? { metadata: { ...stored.metadata } } : {}),
    } as FlowCheckpointSnapshot<MigrationFlowContext>;
  }

  async save(snapshot: FlowCheckpointSnapshot<MigrationFlowContext>): Promise<void> {
    const state = this.checkpoint.getState();
    if (state.invalidatedFromPhase !== undefined && state.invalidatedFromPhase <= this.ownerPhase) {
      if (state.subflowCheckpoints) {
        delete state.subflowCheckpoints[this.scopeKey];
      }
      await this.checkpoint.save(state);
      return;
    }
    let serialisable = toSerialisable(snapshot);
    const pendingPrefixes = state.invalidatedSubflowPrefixes?.[this.scopeKey];
    if (pendingPrefixes && pendingPrefixes.length > 0) {
      serialisable = stripSubflowSnapshotPrefixes(serialisable, pendingPrefixes);
    }
    state.subflowCheckpoints ??= {};
    state.subflowCheckpoints[this.scopeKey] = {
      ownerPhase: this.ownerPhase,
      snapshot: serialisable,
    };
    await this.checkpoint.save(state);
  }
}

/** Phase 4 nested subflow checkpoint adapter (backed by `SubflowCheckpointAdapter`). */
export class Phase4CheckpointAdapter extends SubflowCheckpointAdapter {
  constructor(private readonly store: CheckpointManager, private readonly context?: MigrationFlowContext) {
    super(store, 'phase-4', 4);
  }

  override async load(flowId: string): Promise<FlowCheckpointSnapshot<MigrationFlowContext> | null> {
    const state = this.store.getState();
    const snapshot = state.subflowCheckpoints?.['phase-4']?.snapshot;
    const open = state.openEpochRecovery;
    if (open) {
      const prefix = `${flowId}/epoch-${open.epochIndex}-`;
      const valid = new Set<string>();
      for (const r of open.receipts) {
        if (r.kind === 'task' && !r.stale && r.epochIndex === open.epochIndex && r.planFingerprint === open.planFingerprint &&
            (!this.context || await this.context.targetChanges.hasTreeObject(r.integratedTreeOid))) {
          for (const taskId of r.taskIds) valid.add(taskId);
        }
      }
      const epochTasks = new Set(state.frozenEpochPlan?.find(e => e.index === open.epochIndex)?.taskIds);
      const orphans = new Set<string>();
      let removed: boolean;
      do {
        removed = false;
        for (const task of this.context?.phase4TaskGraph?.tasks ?? []) {
          if (!valid.has(task.id)) continue;
          const unproven = task.dependencies.some(dep => dep !== task.id &&
            (this.store.isTaskQuarantined(dep) || !(epochTasks.has(dep) ? valid.has(dep) : state.completedTasks.includes(dep))));
          if (unproven) {
            valid.delete(task.id);
            orphans.add(task.id);
            removed = true;
          }
        }
      } while (removed);
      requireCleanReceiptLineage(open, new Set([...orphans, ...(state.quarantinedTasks ?? []).map(q => q.taskId)]));
      if (orphans.size) {
        await this.store.invalidateIntegratedReceipts(
          open.receipts.filter(r => r.taskIds.some(id => orphans.has(id))).map(r => r.receiptId),
          'missing-predecessor-proof',
        );
      }
      const ids = snapshot?.flowId === flowId ? snapshot.completedExecutionIds.filter(id => id.startsWith(prefix)) : [];
      const invalid = new Set<string>();
      for (const id of ids) {
        const taskId = /^task-(.+)-integrate$/.exec(id.slice(prefix.length))?.[1];
        if (taskId && !valid.has(taskId) && !this.store.isTaskQuarantined(taskId)) invalid.add(id);
      }
      if (invalid.size) {
        // Keep start and independently proven integrations. An old post-task gate
        // cannot certify an epoch that contained an unproven worker completion.
        for (const id of ids) {
          const local = id.slice(prefix.length);
          if (local !== 'start' && !/^task-.+-integrate$/.test(local)) invalid.add(id);
        }
        await this.store.invalidateExecutionScope({ ownerPhase: 4, subflowKey: 'phase-4', executionPrefixes: [...invalid] });
      }
    }
    return super.load(flowId);
  }
}
