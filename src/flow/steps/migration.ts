/**
 * Phase 4 — Iterative Migration
 *
 * Thin Phase 4 entry point & facade coordinating task discovery, SCC-aware
 * topological ordering, cost projection, and delegation to the configured
 * execution mode flow builder (per-task, wave-barrier, or sync-epoch).
 */

import { nativeTaskGraphDigest } from '../../core/git-task-candidate.js';
import { join } from 'node:path';
import {
  defineFlow,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, MigrationTask } from '../../agents/types.js';
import {
  loadTaskGraphArtifact,
  type TaskGraphArtifactRef,
} from './task-graph.js';
import {
  stripSccInternalDependencies,
  topologicalSort,
} from '../../execution/task-graph.js';
import { CostEstimator } from '../../budget/cost-estimator.js';
import { computeEpochPlanFingerprint } from '../../core/checkpoint.js';
import { assertFrozenExecutionSettings, epochPlanSettings, stubVerifierRegistrations } from '../../core/epoch-plan-settings.js';
import { RecoveryAnchorIntegrityError } from '../../core/target-change-set.js';
import { Phase4CheckpointAdapter } from '../checkpoint-adapter.js';
import { fileExists, readJson, countFileLines } from '../../util/fs.js';
import {
  AVG_TOKENS_PER_TASK,
  RETRY_OVERHEAD_MULTIPLIER,
  getConfiguredRuntimeModel,
  assertPhaseSuccess,
  loadCompilationUnits,
} from './shared.js';
import { buildPerTaskFlow, PER_TASK_FLOW_ID } from './phase4-per-task.js';
import {
  buildSyncEpochFlow,
  computeEpochs,
  SYNC_EPOCH_FLOW_ID,
  type Epoch,
} from './phase4-sync-epoch.js';

export { computeEpochs, type Epoch };

// ─── Task Discovery & SCC-Aware Ordering ─────────────────────────────

/**
 * Resolve migration tasks and SCCs from the explicit task-graph artifact
 * reference (Phase 3's reprojected graph when present, otherwise Phase 1's),
 * or from persisted `tasks-merged.json` / `sccs.json` on disk (e.g. when
 * resuming from Phase 4).
 */
async function discoverTaskGraph(
  ctx: MigrationFlowContext,
  taskGraphRef?: TaskGraphArtifactRef,
): Promise<{ tasks: MigrationTask[]; sccs: string[][] } | null> {
  if (taskGraphRef && await fileExists(taskGraphRef.tasksPath)) {
    const loaded = await loadTaskGraphArtifact(taskGraphRef);
    return {
      tasks: normalizeTaskDependencies(ctx, loaded.tasks),
      sccs: loaded.sccs,
    };
  }
  const mergedPlanPath = join(ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
  if (!(await fileExists(mergedPlanPath))) {
    return null;
  }
  const tasks = normalizeTaskDependencies(ctx, await readJson<MigrationTask[]>(mergedPlanPath));
  const sccsFile = join(ctx.paths.artifactsPlanningDir, 'sccs.json');
  let sccs: string[][] = [];
  if (await fileExists(sccsFile)) {
    try {
      sccs = await readJson<string[][]>(sccsFile);
      ctx.logger.info(`Recovered ${sccs.length} SCC(s) from ${sccsFile}`);
    } catch (err) {
      ctx.logger.warn(`Failed to parse sccs.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { tasks, sccs };
}

function normalizeTaskDependencies(
  ctx: MigrationFlowContext,
  tasks: MigrationTask[],
): MigrationTask[] {
  const taskIds = new Set(tasks.map(task => task.id));
  return tasks.map(task => {
    const dependencies = task.dependencies.filter(dependency => taskIds.has(dependency));
    if (dependencies.length !== task.dependencies.length) {
      const removed = task.dependencies.filter(dependency => !taskIds.has(dependency));
      ctx.logger.warn(`Task ${task.id} references non-existent dependencies: ${removed.join(', ')}; dropping them`);
      return { ...task, dependencies };
    }
    return task;
  });
}

/**
 * Sort tasks topologically after intentionally stripping SCC-internal edges.
 */
function sortTasksSccAware(
  tasks: MigrationTask[],
  sccs: readonly (readonly string[])[],
): MigrationTask[] {
  return topologicalSort(stripSccInternalDependencies(tasks, sccs));
}

/** Recovery can publish an accepted seal without ever re-entering the Phase 4 flow builder. */
export async function assertNativeRecoveryGraph(ctx: MigrationFlowContext): Promise<void> {
  const graph = await discoverTaskGraph(ctx);
  if (!graph) throw new RecoveryAnchorIntegrityError('The Git-bound Phase 4 task graph is missing.');
  await ctx.targetChanges.nativeGit!.assertTaskGraph(nativeTaskGraphDigest(ctx.checkpoint.getState().phase0Fingerprint,
    sortTasksSccAware(graph.tasks, graph.sccs), await loadCompilationUnits(ctx)));
}

// ─── Subflow Entry Point ─────────────────────────────────────────────

/**
 * Compute Phase 4 concurrency from config and execution mode.
 * Per-task mutation transactions run serially against the shared target
 * working tree; parallel generation happens inside sync-epoch transactions.
 */
export function computePhase4Concurrency(ctx: MigrationFlowContext): number {
  const mode = ctx.config.pipeline.migration.mode;
  return mode === 'per-task' ? 1 : ctx.config.execution.maxParallelAgents;
}

/**
 * Compute Phase 4 runner options from context.
 * Used to dynamically populate the subflow's runnerOptions ref before execution.
 */
export function computePhase4RunnerOptions(ctx: MigrationFlowContext): FlowRunnerOptions<MigrationFlowContext> {
  if (ctx.config.pipeline.migration.mode === 'sync-epoch') assertFrozenExecutionSettings(ctx.config, ctx.checkpoint.getState());
  const useReadyDag =
    ctx.config.pipeline.migration.mode === 'sync-epoch' &&
    ctx.config.pipeline.migration.epochs.scheduler === 'ready-dag';
  return {
    checkpoint: new Phase4CheckpointAdapter(ctx.checkpoint, ctx),
    concurrency: computePhase4Concurrency(ctx),
    ...(useReadyDag ? { concurrentNodes: true } : {}),
  };
}

/**
 * Build the Phase 4 child flow definition.
 *
 * Called by the parent flow's `subflow` thunk. Discovers tasks, sorts them
 * topologically, projects costs, and returns the appropriate nested flow
 * (per-task, wave-barrier, or sync-epoch).
 */
export async function buildPhase4Subflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
  taskGraphRef?: TaskGraphArtifactRef,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const start = Date.now();

  // 1. Task discovery
  const discovered = await discoverTaskGraph(ctx, taskGraphRef);
  if (discovered === null) {
    const failResult: PhaseResult = {
      phase: 4, name: 'Iterative Migration', success: false, duration: Date.now() - start,
      error: 'tasks-merged.json not found — Phase 1 may not have completed',
    };
    assertPhaseSuccess(failResult);
  }
  const tasks = discovered!.tasks;
  if (tasks.length === 0) {
    if (ctx.targetChanges?.nativeGit) {
      if (ctx.checkpoint.getState().frozenEpochPlan?.length) throw new RecoveryAnchorIntegrityError('The Git-bound Phase 4 task graph is no longer present.');
      await ctx.targetChanges.nativeGit.bindTaskGraph(nativeTaskGraphDigest(ctx.checkpoint.getState().phase0Fingerprint, tasks, await loadCompilationUnits(ctx)));
    }
    ctx.logger.warn('No tasks found in task graph');
    // Return an empty flow — the subflow completes immediately as a no-op.
    return defineFlow('phase-4-empty', []);
  }

  // 1b. Validate maxLinesPerTask
  const maxLines = ctx.config.pipeline.maxLinesPerTask;
  for (const task of tasks) {
    if (task.lineRange) continue;
    for (const src of task.sourceFiles) {
      try {
        const fullPath = join(ctx.config.source.path, src);
        const lineCount = await countFileLines(fullPath);
        if (lineCount > maxLines) {
          ctx.logger.warn(`Task "${task.id}" source "${src}" has ${lineCount} lines, exceeding maxLinesPerTask (${maxLines})`);
        }
      } catch { /* File may not exist */ }
    }
  }

  // 1c. Cost projection
  const taskCount = tasks.length;
  const agentMultiplier = ctx.config.target.testCommand ? 3 : 2;
  const estimatedTotalTokens = taskCount * AVG_TOKENS_PER_TASK * agentMultiplier * RETRY_OVERHEAD_MULTIPLIER;
  const model = getConfiguredRuntimeModel(ctx);
  const projected = ctx.costEstimator.estimateFromTotal(model, estimatedTotalTokens);
  ctx.logger.info(
    `Phase 4: ${taskCount} tasks, estimated ~${estimatedTotalTokens.toLocaleString()} tokens, ` +
    `projected cost: ${CostEstimator.formatCost(projected.total)} (${model})`,
  );
  await ctx.progress.appendEvent(`Phase 4 projection: ${taskCount} tasks, ~${CostEstimator.formatCost(projected.total)} estimated`);
  if (ctx.config.execution.tokenBudget) {
    const currentUsage = ctx.tokenTracker.getTotal();
    if (currentUsage + estimatedTotalTokens > ctx.config.execution.tokenBudget) {
      ctx.logger.warn(
        `Projected Phase 4 usage (${estimatedTotalTokens.toLocaleString()}) plus current (${currentUsage.toLocaleString()}) exceeds budget`,
      );
    }
  }

  // 2. Topological sort — SCC-aware
  const sortedTasks = sortTasksSccAware(tasks, discovered!.sccs);
  const compilationUnits = await loadCompilationUnits(ctx);
  ctx.phase4TaskGraph = { tasks: sortedTasks, compilationUnits };
  if (ctx.targetChanges?.nativeGit) {
    await ctx.targetChanges.nativeGit.bindTaskGraph(nativeTaskGraphDigest(ctx.checkpoint.getState().phase0Fingerprint, sortedTasks, compilationUnits));
  }

  // 3. Build the nested Phase 4 flow
  const executionMode = ctx.config.pipeline.migration.mode;
  let plannedEpochs: Epoch[] = [];
  if (executionMode === 'sync-epoch') {
    const taskById = new Map(sortedTasks.map(t => [t.id, t]));
    const frozen = ctx.checkpoint.getState().frozenEpochPlan;
    if (frozen?.length) assertFrozenExecutionSettings(ctx.config, ctx.checkpoint.getState());
    const canReuseFrozen = Boolean(
      frozen &&
      frozen.length > 0 &&
      frozen.reduce((sum, entry) => sum + entry.taskIds.length, 0) === sortedTasks.length &&
      frozen.every(entry => entry.taskIds.every(id => taskById.has(id))) &&
      new Set(frozen.flatMap(entry => entry.taskIds)).size === sortedTasks.length,
    );

    if (canReuseFrozen && frozen) {
      plannedEpochs = frozen.map(entry => ({
        index: entry.index,
        levels: [...entry.levels],
        tasks: entry.taskIds.map(id => taskById.get(id)!),
      }));
      ctx.logger.info(
        `Phase 4: reusing frozen epoch plan (${plannedEpochs.length} epoch(s)) from checkpoint`,
      );
    } else {
      if (frozen?.length) throw new RecoveryAnchorIntegrityError('Frozen epoch plan task membership differs from the discovered graph; refusing silent replanning.');
      const respectUnitOrder = ctx.config.pipeline.migration.epochs.respectCompilationUnitOrder;
      plannedEpochs = computeEpochs(
        sortedTasks,
        ctx.config.pipeline.migration.epochs.levelsPerSync,
        ctx.config.pipeline.migration.epochs.preferCompilationUnitClosure,
        compilationUnits,
        respectUnitOrder,
      );
      if (respectUnitOrder && compilationUnits.length > 1) {
        ctx.logger.info(
          `Scheduled ${plannedEpochs.length} epoch(s) bottom-up across ${compilationUnits.length} compilation unit(s)`,
        );
      }
      const state = ctx.checkpoint.getState();
      state.frozenEpochPlan = plannedEpochs.map(ep => ({
        index: ep.index,
        levels: [...ep.levels],
        taskIds: ep.tasks.map(t => t.id),
      }));
      state.frozenEpochPlanMetadata = {
        version: 1,
        planFingerprint: computeEpochPlanFingerprint(state.frozenEpochPlan),
        semanticSettings: epochPlanSettings(ctx.config),
        stubVerifierRegistrationsV1: stubVerifierRegistrations(ctx.config),
        updatedAt: new Date().toISOString(),
      };
      await ctx.checkpoint.save(state);
    }

    const cpState = ctx.checkpoint.getState();
    const frozenPlan = cpState.frozenEpochPlan ?? plannedEpochs.map(ep => ({
      index: ep.index,
      levels: [...ep.levels],
      taskIds: ep.tasks.map(t => t.id),
    }));
    const planFingerprint = computeEpochPlanFingerprint(frozenPlan);
    if (cpState.verifiedEpochAnchor) {
      if (cpState.verifiedEpochAnchor.planFingerprint !== planFingerprint) {
        throw new RecoveryAnchorIntegrityError(
          `Verified epoch anchor plan fingerprint mismatch (anchor=${cpState.verifiedEpochAnchor.planFingerprint.slice(0, 12)}, ` +
          `current=${planFingerprint.slice(0, 12)}). Refusing to resume against a diverged epoch plan.`,
        );
      }
    } else if (
      cpState.completedTasks.length === 0 &&
      !cpState.openEpochRecovery &&
      !cpState.acceptedWorkingTreeOid &&
      !cpState.epochBaselineTreeOid
    ) {
      const entryTreeOid = await ctx.targetChanges.captureSnapshotTree();
      const entryGitFp = await ctx.targetChanges.captureGitMetadataFingerprint({ logicalIndex: true });
      if (ctx.targetChanges.nativeGit && entryTreeOid !== (await ctx.targetChanges.nativeGit.verified()).tree) {
        throw new RecoveryAnchorIntegrityError('Phase 4 entry checkout differs from the verified Git branch.');
      }
      await ctx.checkpoint.recordVerifiedEpochAnchor({
        epochIndex: -1,
        treeOid: entryTreeOid,
        gitFingerprint: entryGitFp,
        planFingerprint,
        recordedAt: new Date().toISOString(),
      });
      ctx.logger.info(
        `Pinned Phase 4 entry verified baseline (tree=${entryTreeOid.slice(0, 12)}, plan=${planFingerprint.slice(0, 12)})`,
      );
    }
  }

  if (executionMode === 'sync-epoch') {
    for (let epochIndex = 0; epochIndex < plannedEpochs.length; epochIndex++) {
      const epochPrefix = `${SYNC_EPOCH_FLOW_ID}/epoch-${epochIndex}-`;
      const completionRef = {
        executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-${epochIndex}-commit`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };
      for (const task of plannedEpochs[epochIndex]!.tasks) {
        ctx.targetChanges.bindTask(task.id, `phase-4-epoch-${epochIndex}`, epochPrefix, completionRef);
      }
    }
  } else {
    for (const task of sortedTasks) {
      const taskPrefix = `${PER_TASK_FLOW_ID}/${task.id}/`;
      const completionRef = {
        executionId: `${PER_TASK_FLOW_ID}/${task.id}/complete`,
        flowId: PER_TASK_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };
      ctx.targetChanges.bindTask(task.id, `phase-4-task-${task.id}`, taskPrefix, completionRef);
    }
  }

  ctx.phase4Snapshot = {
    executionMode, phase4DurationMs: 0,
    completedTaskCount: sortedTasks.filter(task => ctx.checkpoint.getState().completedTasks.includes(task.id)).length,
    plannedEpochCount: plannedEpochs.length,
    epochCount: 0, epochValidationRuns: 0, epochConvergenceIterations: 0,
    epochConvergenceFailures: 0, epochConvergenceLimitHits: 0,
    buildCommandRuns: 0, testCommandRuns: 0, formatCommandRuns: 0,
    lintCommandRuns: 0, commandRecoveryAttempts: 0, commandInfraRetries: 0,
    recoveryLoopTimeMs: 0,
  };
  ctx.progress.setTotalTasks(sortedTasks.length);

  if (plannedEpochs.length > 0) {
    const epochTaskIds = plannedEpochs.map(ep => ep.tasks.map(t => t.id));
    await ctx.progress.setEpochPlan(epochTaskIds);
    const testEveryN = ctx.config.pipeline.migration.epochs.testEveryNEpochs;
    ctx.logger.info(
      `Phase 4 epoch plan: ${plannedEpochs.length} epoch(s) for ${sortedTasks.length} task(s) ` +
      `(scheduler=${ctx.config.pipeline.migration.epochs.scheduler}, ` +
      `levelsPerSync=${ctx.config.pipeline.migration.epochs.levelsPerSync}, ` +
      `testEvery=${testEveryN}, ` +
      `compilationUnitClosure=${ctx.config.pipeline.migration.epochs.preferCompilationUnitClosure})`,
    );
    await ctx.progress.appendEvent(
      `Phase 4 epoch plan published: ${plannedEpochs.length} epoch(s) precomputed ahead of execution`,
    );
    for (let epochIdx = 0; epochIdx < plannedEpochs.length; epochIdx++) {
      const epoch = plannedEpochs[epochIdx]!;
      const ids = epoch.tasks.map(t => t.id);
      ctx.logger.info(
        `Phase 4 epoch ${epochIdx} (${epochIdx + 1}/${plannedEpochs.length}): ` +
        `${ids.length} task(s), levels [${epoch.levels.join(', ')}] -> ${ids.join(', ')}`,
      );
    }
  }

  return executionMode === 'sync-epoch'
    ? buildSyncEpochFlow(ctx, plannedEpochs)
    : buildPerTaskFlow(ctx, sortedTasks);
}
