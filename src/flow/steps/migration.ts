/**
 * Phase 4 — Iterative Migration
 *
 * Thin Phase 4 entry point & facade coordinating task discovery, SCC-aware
 * topological ordering, cost projection, and delegation to the configured
 * execution mode flow builder (per-task, wave-barrier, or sync-epoch).
 */

import { join } from 'node:path';
import {
  defineFlow,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, MigrationTask } from '../../agents/types.js';
import type { TaskGraphOutput } from './task-graph.js';
import { parseMigrationPlan } from '../../agents/plan-parser.js';
import { TaskQueue } from '../../execution/task-queue.js';
import { CostEstimator } from '../../budget/cost-estimator.js';
import { Phase4CheckpointAdapter } from '../checkpoint-adapter.js';
import { fileExists, readJson, countFileLines } from '../../util/fs.js';
import {
  AVG_TOKENS_PER_TASK,
  RETRY_OVERHEAD_MULTIPLIER,
  getConfiguredRuntimeModel,
  registerPhase4TaskScope,
  assertPhaseSuccess,
} from './shared.js';
import { buildPerTaskFlow, PER_TASK_FLOW_ID } from './phase4-per-task.js';
import {
  buildWaveBarrierFlow,
  computeTopologicalWaves,
  WAVE_BARRIER_FLOW_ID,
} from './phase4-wave-barrier.js';
import {
  buildSyncEpochFlow,
  computeEpochs,
  SYNC_EPOCH_FLOW_ID,
  type Epoch,
} from './phase4-sync-epoch.js';

export { computeTopologicalWaves, computeEpochs, type Epoch };

// ─── Task Discovery & SCC-Aware Ordering ─────────────────────────────

/**
 * Resolve migration tasks from the latest task-graph context (updated by
 * Phase 3 when compilation units trigger re-projection), persisted
 * `tasks-merged.json` on disk (preferred over stale Phase 1 step output on
 * resume), Phase 1 step output, or legacy `migration-plan.md`.
 */
async function discoverTasks(
  ctx: MigrationFlowContext,
  input?: TaskGraphOutput,
): Promise<MigrationTask[] | null> {
  if (ctx.phase1TaskGraphResult?.extensions.outputParsed && Array.isArray(ctx.phase1TaskGraphResult.extensions.structuredOutput?.['tasks'])) {
    return normalizeTaskDependencies(
      ctx,
      ctx.phase1TaskGraphResult.extensions.structuredOutput['tasks'] as MigrationTask[],
    );
  }
  const mergedPlanPath = join(ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
  if (await fileExists(mergedPlanPath)) {
    return normalizeTaskDependencies(ctx, await readJson<MigrationTask[]>(mergedPlanPath));
  }
  if (input?.tasks && Array.isArray(input.tasks)) return normalizeTaskDependencies(ctx, input.tasks);
  const planPath = ctx.paths.migrationPlanFile;
  if (!(await fileExists(planPath))) {
    return null; // No plan found
  }
  ctx.logger.warn('Task graph step output unavailable — falling back to parseMigrationPlan');
  return parseMigrationPlan(planPath);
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
 * Sort tasks topologically with SCC-aware dependency filtering.
 */
async function sortTasksSccAware(
  ctx: MigrationFlowContext,
  tasks: MigrationTask[],
  input?: TaskGraphOutput,
): Promise<MigrationTask[]> {
  let sccs: string[][] | undefined;
  const structuredSccs = ctx.phase1TaskGraphResult?.extensions.outputParsed
    ? ctx.phase1TaskGraphResult.extensions.structuredOutput?.['sccs']
    : undefined;
  if (Array.isArray(structuredSccs)) {
    sccs = structuredSccs as string[][];
  }
  if (!sccs) {
    const sccsFile = join(ctx.paths.artifactsPlanningDir, 'sccs.json');
    if (await fileExists(sccsFile)) {
      try {
        sccs = await readJson<string[][]>(sccsFile);
        ctx.logger.info(`Recovered ${sccs.length} SCC(s) from ${sccsFile}`);
      } catch (err) {
        ctx.logger.warn(`Failed to parse sccs.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  sccs ??= input?.sccs ?? [];
  if (sccs.length === 0) return TaskQueue.topologicalSort(tasks);
  const sccMembership = new Map<string, string[]>();
  for (const scc of sccs) for (const id of scc) sccMembership.set(id, scc);
  const tasksForSort = tasks.map(t => {
    const myScc = sccMembership.get(t.id);
    if (!myScc) return t;
    const sccSet = new Set(myScc);
    return { ...t, dependencies: t.dependencies.filter(d => !sccSet.has(d)) };
  });
  return TaskQueue.topologicalSort(tasksForSort);
}

// ─── Subflow Entry Point ─────────────────────────────────────────────

/**
 * Compute Phase 4 concurrency from config and execution mode.
 */
export function computePhase4Concurrency(ctx: MigrationFlowContext): number {
  const executionMode = ctx.config.options.executionMode ?? 'per-task';
  return executionMode === 'per-task'
    ? 1
    : ctx.config.options.maxParallelAgents;
}

/**
 * Compute Phase 4 runner options from context.
 * Used to dynamically populate the subflow's runnerOptions ref before execution.
 */
export function computePhase4RunnerOptions(ctx: MigrationFlowContext): FlowRunnerOptions<MigrationFlowContext> {
  return {
    checkpoint: new Phase4CheckpointAdapter(ctx.checkpoint),
    concurrency: computePhase4Concurrency(ctx),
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
  taskGraphInput?: TaskGraphOutput,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const start = Date.now();

  // 1. Task discovery
  const tasks = await discoverTasks(ctx, taskGraphInput);
  if (tasks === null) {
    const failResult: PhaseResult = {
      phase: 4, name: 'Iterative Migration', success: false, duration: Date.now() - start,
      error: 'migration-plan.md and tasks-merged.json not found — Phase 1 may not have completed',
    };
    assertPhaseSuccess(failResult);
  }
  if (!tasks || tasks.length === 0) {
    ctx.logger.warn('No tasks found in migration plan');
    // Return an empty flow — the subflow completes immediately as a no-op.
    return defineFlow('phase-4-empty', []);
  }

  // 1b. Validate maxLinesPerTask
  const maxLines = ctx.config.options.maxLinesPerTask;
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
  if (ctx.config.options.tokenBudget) {
    const currentUsage = ctx.tokenTracker.getTotal();
    if (currentUsage + estimatedTotalTokens > ctx.config.options.tokenBudget) {
      ctx.logger.warn(
        `Projected Phase 4 usage (${estimatedTotalTokens.toLocaleString()}) plus current (${currentUsage.toLocaleString()}) exceeds budget`,
      );
    }
  }

  // 2. Topological sort — SCC-aware
  const sortedTasks = await sortTasksSccAware(ctx, tasks, taskGraphInput);

  // 3. Build the nested Phase 4 flow
  const executionMode = ctx.config.options.executionMode ?? 'per-task';
  const nestedExecutionPrefix = parentCtx.executionPath.at(-1) === 'iterative-migration'
    ? `${parentCtx.executionPath.join('/')}/`
    : '';
  const plannedWaves = executionMode === 'wave-barrier'
    ? computeTopologicalWaves(sortedTasks)
    : [];
  const plannedEpochs = executionMode === 'sync-epoch'
    ? computeEpochs(
        sortedTasks,
        ctx.config.options.epochControl?.levelsPerSync ?? 2,
        ctx.config.options.epochControl?.preferCompilationUnitClosure ?? true,
      )
    : [];

  if (executionMode === 'wave-barrier') {
    for (let waveIndex = 0; waveIndex < plannedWaves.length; waveIndex++) {
      for (const task of plannedWaves[waveIndex]!) {
        registerPhase4TaskScope(
          ctx,
          task.id,
          `${nestedExecutionPrefix}${WAVE_BARRIER_FLOW_ID}/wave-${waveIndex}-`,
        );
        ctx.targetChanges.bindTask(task.id, `phase-4-wave-${waveIndex}`);
      }
    }
  } else if (executionMode === 'sync-epoch') {
    for (let epochIndex = 0; epochIndex < plannedEpochs.length; epochIndex++) {
      for (const task of plannedEpochs[epochIndex]!.tasks) {
        registerPhase4TaskScope(
          ctx,
          task.id,
          `${nestedExecutionPrefix}${SYNC_EPOCH_FLOW_ID}/epoch-${epochIndex}-`,
        );
        ctx.targetChanges.bindTask(task.id, `phase-4-epoch-${epochIndex}`);
      }
    }
  } else {
    for (const task of sortedTasks) {
      registerPhase4TaskScope(
        ctx,
        task.id,
        `${nestedExecutionPrefix}${PER_TASK_FLOW_ID}/${task.id}/`,
      );
      ctx.targetChanges.bindTask(task.id, task.id);
    }
  }
  await ctx.checkpoint.save(ctx.checkpoint.getState());

  ctx.phase4Snapshot = {
    executionMode, phase4DurationMs: 0,
    completedTaskCount: sortedTasks.filter(task => ctx.checkpoint.getState().completedTasks.includes(task.id)).length,
    plannedWaveCount: plannedWaves.length || plannedEpochs.length,
    waveCount: 0, waveValidationRuns: 0, waveConvergenceIterations: 0,
    waveConvergenceFailures: 0, waveConvergenceLimitHits: 0,
    buildCommandRuns: 0, testCommandRuns: 0, formatCommandRuns: 0,
    lintCommandRuns: 0, commandRecoveryAttempts: 0, commandInfraRetries: 0,
    recoveryLoopTimeMs: 0,
  };
  ctx.progress.setTotalTasks(sortedTasks.length);

  if (plannedWaves.length > 0) {
    const plannedWaveTaskIds = plannedWaves.map((wave) => wave.map((task) => task.id));
    await ctx.progress.setWavePlan(plannedWaveTaskIds);
    ctx.logger.info(
      `Phase 4 wave plan: ${plannedWaves.length} wave(s) precomputed for ${sortedTasks.length} task(s)`,
    );
    await ctx.progress.appendEvent(
      `Phase 4 wave plan published: ${plannedWaves.length} wave(s) precomputed ahead of execution`,
    );
    for (let waveIndex = 0; waveIndex < plannedWaveTaskIds.length; waveIndex++) {
      const taskIds = plannedWaveTaskIds[waveIndex]!;
      ctx.logger.info(
        `Phase 4 wave ${waveIndex} (${waveIndex + 1}/${plannedWaveTaskIds.length}): ` +
        `${taskIds.length} task(s) -> ${taskIds.join(', ')}`,
      );
    }
  }

  if (plannedEpochs.length > 0) {
    const epochTaskIds = plannedEpochs.map(ep => ep.tasks.map(t => t.id));
    await ctx.progress.setWavePlan(epochTaskIds);
    const testEveryN = ctx.config.options.epochControl?.testEveryNEpochs ?? 2;
    ctx.logger.info(
      `Phase 4 epoch plan: ${plannedEpochs.length} epoch(s) for ${sortedTasks.length} task(s) ` +
      `(levelsPerSync=${ctx.config.options.epochControl?.levelsPerSync ?? 2}, ` +
      `testEvery=${testEveryN}, ` +
      `compilationUnitClosure=${ctx.config.options.epochControl?.preferCompilationUnitClosure ?? true})`,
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

  if (executionMode === 'wave-barrier' || executionMode === 'sync-epoch') {
    ctx.deferGitCommits = true;
  }

  if (executionMode === 'sync-epoch') {
    return buildSyncEpochFlow(ctx, plannedEpochs);
  }
  return executionMode === 'wave-barrier'
    ? buildWaveBarrierFlow(ctx, plannedWaves)
    : buildPerTaskFlow(ctx, sortedTasks);
}
