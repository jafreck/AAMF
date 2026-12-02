/**
 * Phase 4 sync-epoch execution mode: epoch scheduling with compilation-unit
 * closure, epoch validation, exclusive post-quiescence minor repasses,
 * convergence loop, and transaction lifecycle.
 */

import {
  defineFlow,
  step,
  loop,
  parallel,
  conditional,
  type FlowDefinition,
  type FlowNode,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext, EpochValidationResult } from '../context.js';
import type { MigrationTask } from '../../agents/types.js';
import { computeTopologicalLayers } from '../../execution/task-graph.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import {
  finalizeEpochTransaction,
  findCompletedCompilationUnits,
  raiseTerminalExhaustion,
  rebuildTargetIndexWithScip,
  resolveIndexedTargetFiles,
  runCommand,
  updateTargetIndex,
} from './shared.js';
import {
  buildEpochTaskBranch,
  completePhase4Tasks,
  isStubsTask,
  recoverEpochValidationFailure,
  rollbackScopeCandidate,
  runMinorRepassSubstep,
  runTrackedPhase4TaskSubstep,
  splitTasksIntoSafeParallelBatches,
} from './phase4-substeps.js';

export const SYNC_EPOCH_FLOW_ID = 'phase-4-sync-epoch';

/**
 * Epoch metadata produced by {@link computeEpochs}.
 * Contains the tasks in the epoch and which topological levels it spans.
 */
export interface Epoch {
  /** Zero-based epoch index. */
  index: number;
  /** Tasks in this epoch. */
  tasks: MigrationTask[];
  /** Topological level indices included in this epoch. */
  levels: number[];
}

/**
 * Group tasks into sync-epochs from topological levels.
 *
 * Algorithm:
 *   1. Build topological levels via the shared DAG traversal.
 *   2. Merge `levelsPerSync` consecutive levels into each epoch.
 *   3. When `preferCompilationUnitClosure` is true, expand the epoch
 *      boundary to pull in tasks from the next level(s) that share a
 *      compilation unit with tasks already admitted, as long as that
 *      does not violate dependency order.
 *
 * Per-level wave-barrier behavior is represented by:
 *   `levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false`.
 */
export function computeEpochs(
  tasks: MigrationTask[],
  levelsPerSync: number,
  preferCompilationUnitClosure: boolean,
): Epoch[] {
  const levels = computeTopologicalLayers(tasks, { missingDependencyPolicy: 'ignore' });
  if (levels.length === 0) return [];

  const taskSet = new Set(tasks.map(t => t.id));
  const assigned = new Set<string>();
  const epochs: Epoch[] = [];
  let levelIdx = 0;

  while (levelIdx < levels.length) {
    const endIdx = Math.min(levelIdx + levelsPerSync, levels.length);
    const epochLevels: number[] = [];
    const epochTasks: MigrationTask[] = [];

    for (let i = levelIdx; i < endIdx; i++) {
      epochLevels.push(i);
      for (const t of levels[i]!) {
        if (!assigned.has(t.id)) {
          epochTasks.push(t);
        }
      }
    }

    let nextLevelIdx = endIdx;

    if (preferCompilationUnitClosure && nextLevelIdx < levels.length) {
      const epochTaskIds = new Set(epochTasks.map(t => t.id));
      const epochUnits = new Set<string>();
      for (const t of epochTasks) {
        if (t.compilationUnit) epochUnits.add(t.compilationUnit);
      }

      let expanded = true;
      while (expanded && nextLevelIdx < levels.length) {
        expanded = false;
        const candidateLevel = levels[nextLevelIdx]!;
        const pulled: MigrationTask[] = [];

        for (const candidate of candidateLevel) {
          if (assigned.has(candidate.id)) continue;
          if (!candidate.compilationUnit || !epochUnits.has(candidate.compilationUnit)) continue;
          const depsOk = candidate.dependencies
            .filter(d => taskSet.has(d))
            .every(d => epochTaskIds.has(d) || assigned.has(d));
          if (depsOk) {
            pulled.push(candidate);
          }
        }

        if (pulled.length > 0) {
          for (const t of pulled) {
            epochTasks.push(t);
            epochTaskIds.add(t.id);
          }
          epochLevels.push(nextLevelIdx);

          const remainingInLevel = candidateLevel.filter(
            t => !assigned.has(t.id) && !epochTaskIds.has(t.id),
          ).length;

          if (remainingInLevel === 0) {
            nextLevelIdx++;
            expanded = true;
          } else {
            break;
          }
        }
      }
    }

    for (const t of epochTasks) {
      assigned.add(t.id);
    }

    epochs.push({
      index: epochs.length,
      tasks: epochTasks,
      levels: epochLevels,
    });

    levelIdx = nextLevelIdx;
  }

  return epochs;
}

export async function runEpochValidation(
  ctx: MigrationFlowContext,
  options: {
    label: string;
    taskId: string;
    runTests: boolean;
  },
  signal: AbortSignal,
): Promise<EpochValidationResult> {
  if (ctx.phase4Snapshot) ctx.phase4Snapshot.epochValidationRuns++;
  if (ctx.config.target.formatCommand) {
    const format = await runCommand(
      ctx, 'format', ctx.config.target.formatCommand, options.taskId, signal,
    );
    if (!format.success) ctx.logger.warn(`${options.label} format failed: ${format.error ?? 'unknown'}`);
  }
  const checks: Array<{ label: 'build' | 'lint' | 'test'; command?: string }> = [
    { label: 'build', command: ctx.config.target.buildCommand },
    { label: 'lint', command: ctx.config.target.lintCommand },
    ...(options.runTests ? [{ label: 'test' as const, command: ctx.config.target.testCommand }] : []),
  ];
  for (const check of checks) {
    if (!check.command) continue;
    const result = await runCommand(ctx, check.label, check.command, options.taskId, signal);
    if (!result.success) {
      return { success: false, failedLabel: check.label, failedCommand: check.command, failure: result };
    }
  }
  return { success: true };
}

/**
 * Build a sync-epoch nested flow from pre-computed epochs.
 *
 * Each epoch owns a single shadow-Git transaction:
 *   snapshot -> parallel non-overlapping generation batches -> quiesce ->
 *   exclusive minor repasses -> validation/convergence -> durable accept ->
 *   optional Git publication -> target index & completion checkpoint -> release.
 */
export function buildSyncEpochFlow(
  ctx: MigrationFlowContext,
  epochs: Epoch[],
): FlowDefinition<MigrationFlowContext> {
  const nodes: FlowNode<MigrationFlowContext>[] = [];
  const epochConfig = ctx.config.options.epochControl;
  const configuredMaxConvergence = epochConfig?.maxConvergenceIterations;
  const maxConvergence = resolveLoopMaxIterations(configuredMaxConvergence, 3);
  const maxConvergenceLabel = (configuredMaxConvergence ?? 3) === 0
    ? 'unlimited'
    : String(configuredMaxConvergence ?? 3);
  const testEveryN = epochConfig?.testEveryNEpochs ?? 2;
  const allEpochTasks = epochs.flatMap(ep => ep.tasks);

  for (let e = 0; e < epochs.length; e++) {
    const epoch = epochs[e]!;
    const epochTasks = epoch.tasks;
    const epochTaskIds = epochTasks.map(t => t.id);
    const subLevels = computeTopologicalLayers(epochTasks, { missingDependencyPolicy: 'ignore' });
    const epochStages = subLevels.flatMap(level => splitTasksIntoSafeParallelBatches(level));
    const isLastEpoch = e === epochs.length - 1;
    const runTestsThisEpoch = isLastEpoch || ((e + 1) % testEveryN === 0);

    const idPrefix = `epoch-${e}`;
    const label = `Epoch ${e}`;
    const targetChangeScope = `phase-4-epoch-${e}`;
    const startId = `${idPrefix}-start`;
    const tasksId = `${idPrefix}-tasks`;
    const minorRepassId = `${idPrefix}-minor-repass`;
    const syncEnterId = `${idPrefix}-sync-enter`;
    const convergenceId = `${idPrefix}-convergence`;
    const validateId = `${idPrefix}-validate`;
    const recoveryId = `${idPrefix}-recovery`;
    const fixId = `${idPrefix}-fix`;
    const checkId = `${idPrefix}-check`;
    const commitId = `${idPrefix}-commit`;
    const epochCompletionRef = {
      executionId: `${SYNC_EPOCH_FLOW_ID}/${commitId}`,
      flowId: SYNC_EPOCH_FLOW_ID,
      ownerPhase: 4,
      subflowKey: 'phase-4',
    };

    nodes.push(step<MigrationFlowContext>({
      id: startId,
      dependsOn: e > 0 ? [`epoch-${e - 1}-commit`] : undefined,
      run: async (c) => {
        await c.context.targetChanges.begin(targetChangeScope, {
          taskIds: epochTaskIds,
          executionScopePrefix: `${SYNC_EPOCH_FLOW_ID}/epoch-${e}-`,
          completionRef: epochCompletionRef,
        });
        if (c.context.phase4Snapshot) c.context.phase4Snapshot.epochCount++;
        c.context.logger.info(
          `Epoch ${e}: migrating ${epochTasks.length} task(s) spanning level(s) [${epoch.levels.join(', ')}]`,
        );
        if (epochStages.length > 1) {
          c.context.logger.info(
            `Epoch ${e}: split into ${epochStages.length} sequential stage(s) across ${subLevels.length} dependency level(s)`,
          );
        }
        c.context.logger.event({ type: 'epoch-started', epoch: e, taskIds: epochTaskIds, levels: epoch.levels });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'started' });
      },
    }));

    if (epochStages.length === 1) {
      nodes.push(parallel<MigrationFlowContext>({
        id: tasksId,
        dependsOn: [startId],
        branches: Object.fromEntries(epochStages[0]!.map(task => [
          task.id,
          buildEpochTaskBranch(task),
        ])),
      }));
    } else {
      let batchDependency = startId;
      for (let batchIndex = 0; batchIndex < epochStages.length; batchIndex++) {
        const batch = epochStages[batchIndex]!;
        const batchId = `${idPrefix}-tasks-batch-${batchIndex}`;
        nodes.push(parallel<MigrationFlowContext>({
          id: batchId,
          dependsOn: [batchDependency],
          branches: Object.fromEntries(batch.map(task => [
            task.id,
            buildEpochTaskBranch(task),
          ])),
        }));
        batchDependency = batchId;
      }
      nodes.push(step<MigrationFlowContext>({
        id: tasksId,
        dependsOn: [batchDependency],
        run: async () => undefined,
      }));
    }

    // Exclusive post-quiescence barrier: run speculative minor repasses serially
    // so they never run inside concurrently mutating task branches.
    nodes.push(step<MigrationFlowContext>({
      id: minorRepassId,
      dependsOn: [tasksId],
      run: async (c) => {
        for (const task of epochTasks) {
          if (isStubsTask(task)) continue;
          await runTrackedPhase4TaskSubstep(c, task, 'minor-repass', () =>
            runMinorRepassSubstep(c.context, task, c.signal));
        }
      },
    }));

    nodes.push(step<MigrationFlowContext>({
      id: syncEnterId,
      dependsOn: [minorRepassId],
      run: async (c) => {
        c.context.logger.event({ type: 'epoch-completed', epoch: e, taskIds: epochTaskIds, duration: 0 });
        c.context.logger.event({ type: 'epoch-sync-entered', epoch: e });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'completed' });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'sync-entered' });
      },
    }));

    nodes.push(loop<MigrationFlowContext>({
      id: convergenceId,
      dependsOn: [syncEnterId],
      maxIterations: maxConvergence,
      do: [
        step<MigrationFlowContext>({
          id: validateId,
          run: async (c) => runEpochValidation(
            c.context,
            { label, taskId: idPrefix, runTests: runTestsThisEpoch },
            c.signal,
          ),
        }),
        conditional<MigrationFlowContext>({
          id: recoveryId,
          when: (c) => {
            const result = c.getStepOutput<EpochValidationResult>(validateId);
            return result?.success === false;
          },
          then: [step<MigrationFlowContext>({
            id: fixId,
            run: async (c) => {
              const validation = c.getStepOutput<EpochValidationResult>(validateId);
              if (!validation) {
                throw new Error(
                  `${label} recovery triggered but no validation result found for step ${validateId}.`,
                );
              }
              return recoverEpochValidationFailure(
                c.context, e, epochTasks, validation, c.signal,
              );
            },
          })],
        }),
      ],
      until: (c) => {
        const result = c.getStepOutput<EpochValidationResult>(validateId);
        return result?.success === true;
      },
    }));

    nodes.push(step<MigrationFlowContext>({
      id: checkId,
      dependsOn: [convergenceId],
      run: async (c) => {
        const result = c.getStepOutput<EpochValidationResult>(validateId);
        if (result && !result.success) {
          await rollbackScopeCandidate(
            c.context,
            targetChangeScope,
            epochTaskIds,
            `${SYNC_EPOCH_FLOW_ID}/epoch-${e}-`,
          );
          await raiseTerminalExhaustion(c.context, {
            reasonCode: 'wave-convergence-exhausted',
            wave: e,
            check: 'epoch-validation',
            summary: `${label} failed to converge after ${maxConvergenceLabel} iteration(s)`,
          });
        }
      },
    }));

    nodes.push(step<MigrationFlowContext>({
      id: commitId,
      dependsOn: [checkId],
      run: async (c) => {
        const plannedTargetFiles = [...new Set(epochTasks.flatMap(t => t.targetFiles))];
        await finalizeEpochTransaction(
          c.context,
          targetChangeScope,
          e,
          epochTaskIds,
          async (accepted) => {
            const indexedFiles = resolveIndexedTargetFiles(
              c.context,
              accepted.changedPaths,
              plannedTargetFiles,
            );
            await updateTargetIndex(c.context, indexedFiles, `Target index update for epoch ${e}`);
            await completePhase4Tasks(c.context, epochTasks);
            const completedUnits = findCompletedCompilationUnits(
              allEpochTasks,
              epochTasks,
              new Set(c.context.checkpoint.getState().completedTasks),
            );
            if (completedUnits.length > 0) {
              await rebuildTargetIndexWithScip(
                c.context,
                `Target index SCIP rebuild after epoch ${e} completed unit(s) [${completedUnits.join(', ')}]`,
              );
            }
          },
          {
            executionId: c.executionId,
            flowId: c.flowId,
            ownerPhase: 4,
            subflowKey: 'phase-4',
          },
        );
        c.context.logger.event({ type: 'epoch-sync-released', epoch: e, duration: 0 });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'sync-released' });
      },
    }));
  }

  return defineFlow(SYNC_EPOCH_FLOW_ID, nodes);
}
