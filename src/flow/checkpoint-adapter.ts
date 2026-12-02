/**
 * FlowCheckpointAdapter — bridges AAMF's CheckpointManager to the
 * @cadre-dev/framework FlowCheckpointAdapter interface.
 */

import {
  invalidateFlowSnapshot,
  type FlowCheckpointAdapter,
  type FlowCheckpointSnapshot,
} from '@cadre-dev/framework/flow';
import {
  extractInternalCursorOutputs,
  extractPhase4TasksOutput,
  mergePhase3SubstepExecutionIds,
  mergePhase4CompletionIds,
  stripInternalCursorOutputs,
  stripPhase4InternalOutputs,
  type CheckpointManager,
} from '../core/checkpoint.js';
import type { MigrationFlowContext } from './context.js';
import { nodeIdToPhase, PHASE4_TASKS_OUTPUT_KEY } from './phase-registry.js';

function invalidateSnapshotFromPhase<TContext>(
  snapshot: FlowCheckpointSnapshot<TContext>,
  fromPhase: number,
): FlowCheckpointSnapshot<TContext> {
  return invalidateFlowSnapshot(snapshot, (seg) => {
    const phase = nodeIdToPhase(seg);
    return phase !== undefined && phase >= fromPhase;
  });
}

/**
 * Wraps AAMF's {@link CheckpointManager} to satisfy the framework's
 * {@link FlowCheckpointAdapter} contract.
 *
 * The persisted Cadre snapshot under `__flowCheckpoint` is the single source of
 * truth for phase completion, Phase 3 substeps, and Phase 5–7 cursors.
 */
export class AamfFlowCheckpointAdapter implements FlowCheckpointAdapter<MigrationFlowContext> {
  constructor(private readonly checkpoint: CheckpointManager) {}

  async load(flowId: string): Promise<FlowCheckpointSnapshot<MigrationFlowContext> | null> {
    const state = this.checkpoint.getState();
    let stored = state.__flowCheckpoint;
    if (!stored || typeof stored !== 'object') return null;
    if (stored.flowId !== flowId) return null;
    if (state.invalidatedFromPhase !== undefined) {
      stored = invalidateSnapshotFromPhase(stored, state.invalidatedFromPhase);
      state.__flowCheckpoint = stored;
      state.invalidatedFromPhase = undefined;
      await this.checkpoint.save(state);
    }
    return {
      ...stored,
      completedExecutionIds: [...stored.completedExecutionIds],
      outputs: stripInternalCursorOutputs(stored.outputs),
      executionOutputs: { ...stored.executionOutputs },
      ...(stored.metadata !== undefined ? { metadata: { ...stored.metadata } } : {}),
    } as FlowCheckpointSnapshot<MigrationFlowContext>;
  }

  async save(snapshot: FlowCheckpointSnapshot<MigrationFlowContext>): Promise<void> {
    const state = this.checkpoint.getState();
    const prev = state.__flowCheckpoint;
    // Preserve internal phase cursor outputs, consumer metadata, and Phase 3 mid-step
    // execution IDs from the previous snapshot so Cadre's in-memory snapshot does not
    // clobber them; invalidation filtering below strips any entries at/after rollback.
    const mergedMetadata = prev?.metadata || snapshot.metadata
      ? { ...prev?.metadata, ...snapshot.metadata }
      : undefined;
    let serialisable: FlowCheckpointSnapshot<Record<string, unknown>> = {
      flowId: snapshot.flowId,
      status: snapshot.status,
      startedAt: snapshot.startedAt,
      updatedAt: snapshot.updatedAt,
      completedExecutionIds: mergePhase3SubstepExecutionIds(
        snapshot.completedExecutionIds,
        prev?.completedExecutionIds,
        snapshot.flowId,
      ),
      outputs: {
        ...extractInternalCursorOutputs(prev?.outputs),
        ...snapshot.outputs,
      },
      executionOutputs: { ...snapshot.executionOutputs },
      ...(mergedMetadata !== undefined ? { metadata: mergedMetadata } : {}),
      error: snapshot.error,
      // Do not persist context — it contains non-serialisable service references.
      // The context is reconstructed from the runtime on resume.
    };
    if (state.invalidatedFromPhase !== undefined) {
      serialisable = invalidateSnapshotFromPhase(serialisable, state.invalidatedFromPhase);
    }
    state.__flowCheckpoint = serialisable;
    await this.checkpoint.save(state);
  }
}

// ─── Phase 4 Nested Flow Checkpoint ─────────────────────────────────

/**
 * Checkpoint adapter for Phase 4's nested flow.
 * Stores checkpoint state under `__phase4FlowCheckpoint`, which is the single
 * source of truth for Phase 4 task execution and substep progress.
 */
export class Phase4CheckpointAdapter implements FlowCheckpointAdapter<MigrationFlowContext> {
  constructor(private readonly checkpoint: CheckpointManager) {}

  async load(flowId: string): Promise<FlowCheckpointSnapshot<MigrationFlowContext> | null> {
    const state = this.checkpoint.getState();
    const stored = state.__phase4FlowCheckpoint;
    if (!stored || typeof stored !== 'object') return null;
    if (stored.flowId !== flowId) return null;
    return {
      ...stored,
      completedExecutionIds: [...stored.completedExecutionIds],
      outputs: stripPhase4InternalOutputs(stored.outputs),
      executionOutputs: { ...stored.executionOutputs },
    } as FlowCheckpointSnapshot<MigrationFlowContext>;
  }

  async save(snapshot: FlowCheckpointSnapshot<MigrationFlowContext>): Promise<void> {
    const state = this.checkpoint.getState();
    const prev = state.__phase4FlowCheckpoint;
    const prevTasks = extractPhase4TasksOutput(prev?.outputs);
    const serialisable: FlowCheckpointSnapshot<Record<string, unknown>> = {
      flowId: snapshot.flowId,
      status: snapshot.status,
      startedAt: snapshot.startedAt,
      updatedAt: snapshot.updatedAt,
      completedExecutionIds: mergePhase4CompletionIds(
        snapshot.completedExecutionIds,
        prev?.completedExecutionIds,
        prevTasks,
      ),
      outputs: {
        ...snapshot.outputs,
        ...(prevTasks ? { [PHASE4_TASKS_OUTPUT_KEY]: prevTasks } : {}),
      },
      executionOutputs: { ...snapshot.executionOutputs },
      error: snapshot.error,
    };
    if (state.invalidatedFromPhase !== undefined && state.invalidatedFromPhase <= 4) {
      serialisable.completedExecutionIds = [];
      serialisable.outputs = {};
      serialisable.executionOutputs = {};
      serialisable.status = 'running';
      serialisable.error = undefined;
    }
    state.__phase4FlowCheckpoint = serialisable;
    await this.checkpoint.save(state);
  }
}
