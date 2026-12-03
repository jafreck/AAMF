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
import type { CompilationUnit, MigrationTask } from '../../agents/types.js';
import { computeTopologicalLayers } from '../../execution/task-graph.js';
import { runUnitOracleVerifyWithRecovery } from '../../core/oracle.js';
import { syncTargetModuleTree } from '../../core/rust-module-sync.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import { PHASE } from '../phases.js';
import {
  assertBudgetAvailable,
  assertPhaseSuccess,
  checkBudget,
  finalizeEpochTransaction,
  findCompletedCompilationUnits,
  loadCompilationUnits,
  raiseTerminalExhaustion,
  rebuildTargetIndexWithScip,
  resolveIndexedTargetFiles,
  runCommand,
  updateTargetIndex,
} from './shared.js';
import {
  buildEpochMigrateBranch,
  buildEpochParityVerifyBranch,
  completePhase4Tasks,
  extractPhase4FailureSummary,
  isQuarantinablePhase4Error,
  isStubsTask,
  quarantinePhase4Tasks,
  recoverEpochValidationFailure,
  rollbackScopeCandidate,
  runMigrateSubstep,
  runMinorRepassSubstep,
  runParityGateSubstep,
  runParitySubstep,
  runTestWriterSubstep,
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

function computeEpochsForSlice(
  tasks: MigrationTask[],
  levelsPerSync: number,
  preferCompilationUnitClosure: boolean,
  startEpochIndex: number,
  startLevelOffset: number,
): { epochs: Epoch[]; levelsUsed: number } {
  const levels = computeTopologicalLayers(tasks, { missingDependencyPolicy: 'ignore' });
  if (levels.length === 0) return { epochs: [], levelsUsed: 0 };

  const taskSet = new Set(tasks.map(t => t.id));
  const assigned = new Set<string>();
  const epochs: Epoch[] = [];
  let levelIdx = 0;

  while (levelIdx < levels.length) {
    const endIdx = Math.min(levelIdx + levelsPerSync, levels.length);
    const epochLevels: number[] = [];
    const epochTasks: MigrationTask[] = [];

    for (let i = levelIdx; i < endIdx; i++) {
      epochLevels.push(startLevelOffset + i);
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
          epochLevels.push(startLevelOffset + nextLevelIdx);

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
      index: startEpochIndex + epochs.length,
      tasks: epochTasks,
      levels: epochLevels,
    });

    levelIdx = nextLevelIdx;
  }

  return { epochs, levelsUsed: levels.length };
}

/**
 * Group tasks into sync-epochs from topological levels.
 *
 * When `respectCompilationUnitOrder` is true and `compilationUnits` defines a
 * multi-layer unit DAG, tasks are partitioned bottom-up by compilation-unit
 * topological layer first so lower-layer units finish migrating, building, and
 * testing before dependent upper-layer units begin. Independent sibling units
 * within the same unit layer still execute in parallel.
 *
 * Per-level wave-barrier behavior is represented by:
 *   `levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false`.
 */
export function computeEpochs(
  tasks: MigrationTask[],
  levelsPerSync: number,
  preferCompilationUnitClosure: boolean,
  compilationUnits?: readonly CompilationUnit[],
  respectCompilationUnitOrder: boolean = true,
): Epoch[] {
  if (tasks.length === 0) return [];

  if (!respectCompilationUnitOrder || !compilationUnits || compilationUnits.length <= 1) {
    return computeEpochsForSlice(tasks, levelsPerSync, preferCompilationUnitClosure, 0, 0).epochs;
  }

  const unitLayerById = new Map<string, number>();
  const unitLayers = computeTopologicalLayers(
    compilationUnits.map(unit => ({ id: unit.id, dependencies: unit.dependsOn })),
    { missingDependencyPolicy: 'ignore' },
  );
  for (let layerIdx = 0; layerIdx < unitLayers.length; layerIdx++) {
    for (const unit of unitLayers[layerIdx]!) {
      unitLayerById.set(unit.id, layerIdx);
    }
  }
  if (unitLayers.length <= 1) {
    return computeEpochsForSlice(tasks, levelsPerSync, preferCompilationUnitClosure, 0, 0).epochs;
  }

  // Compute effective unit layer per task while preserving strict task-dependency
  // validity even if any task depends on a task in a higher unit layer.
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const effectiveLayerMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const resolveEffectiveLayer = (taskId: string): number => {
    const cached = effectiveLayerMemo.get(taskId);
    if (cached !== undefined) return cached;
    if (visiting.has(taskId)) return 0;
    visiting.add(taskId);
    const task = taskById.get(taskId);
    let layer = task?.compilationUnit ? (unitLayerById.get(task.compilationUnit) ?? 0) : 0;
    for (const depId of task?.dependencies ?? []) {
      if (taskById.has(depId)) {
        layer = Math.max(layer, resolveEffectiveLayer(depId));
      }
    }
    visiting.delete(taskId);
    effectiveLayerMemo.set(taskId, layer);
    return layer;
  };

  const tasksByLayer = new Map<number, MigrationTask[]>();
  for (const task of tasks) {
    const layer = resolveEffectiveLayer(task.id);
    const bucket = tasksByLayer.get(layer) ?? [];
    bucket.push(task);
    tasksByLayer.set(layer, bucket);
  }

  const sortedLayerIndices = [...tasksByLayer.keys()].sort((a, b) => a - b);
  const allEpochs: Epoch[] = [];
  let levelOffset = 0;

  for (const layerIdx of sortedLayerIndices) {
    const layerTasks = tasksByLayer.get(layerIdx)!;
    const { epochs, levelsUsed } = computeEpochsForSlice(
      layerTasks,
      levelsPerSync,
      preferCompilationUnitClosure,
      allEpochs.length,
      levelOffset,
    );
    allEpochs.push(...epochs);
    levelOffset += levelsUsed;
  }

  return allEpochs;
}

function resolveUnitCommand(
  template: string,
  unitId: string,
  unitPathsById: ReadonlyMap<string, string>,
): string {
  let command = template.replaceAll('{unit}', unitId);
  if (command.includes('{unitPath}')) {
    command = command.replaceAll('{unitPath}', unitPathsById.get(unitId) ?? unitId);
  }
  return command;
}

export async function runEpochValidation(
  ctx: MigrationFlowContext,
  options: {
    label: string;
    taskId: string;
    runTests: boolean;
    runBuild?: boolean;
    runLint?: boolean;
    tasks?: MigrationTask[];
    totalCompilationUnits?: number;
    fullWorkspace?: boolean;
  },
  signal: AbortSignal,
): Promise<EpochValidationResult> {
  if (ctx.phase4Snapshot) ctx.phase4Snapshot.epochValidationRuns++;

  const runBuild = options.runBuild ?? true;
  const runLint = options.runLint ?? true;
  const runTests = options.runTests;

  if (runBuild && ctx.config.target.formatCommand) {
    const format = await runCommand(
      ctx, 'format', ctx.config.target.formatCommand, options.taskId, signal,
    );
    if (!format.success) ctx.logger.warn(`${options.label} format failed: ${format.error ?? 'unknown'}`);
  }

  const tasks = options.tasks ?? [];
  const allTasksHaveUnit = tasks.length > 0 && tasks.every(t => Boolean(t.compilationUnit));
  const affectedUnits = allTasksHaveUnit
    ? [...new Set(tasks.map(t => t.compilationUnit!))]
    : [];

  let useUnitScoped = false;
  let unitPathsById = new Map<string, string>();
  const hasUnitCommands = Boolean(
    (runBuild && ctx.config.target.unitBuildCommand) ||
    (runTests && ctx.config.target.unitTestCommand),
  );
  if (!options.fullWorkspace && affectedUnits.length > 0 && hasUnitCommands) {
    const persistedUnits = await loadCompilationUnits(ctx);
    unitPathsById = new Map(persistedUnits.map(u => [u.id, u.targetPath]));
    const knownUnitIds = new Set<string>([
      ...persistedUnits.map(u => u.id),
      ...affectedUnits,
    ]);
    const totalUnits = Math.max(knownUnitIds.size, options.totalCompilationUnits ?? 0);
    useUnitScoped = totalUnits > affectedUnits.length;
  }

  const checks: Array<{ label: 'build' | 'lint' | 'test'; command: string; taskId: string }> = [];

  if (runBuild) {
    if (useUnitScoped && ctx.config.target.unitBuildCommand) {
      for (const unitId of affectedUnits) {
        checks.push({
          label: 'build',
          command: resolveUnitCommand(ctx.config.target.unitBuildCommand, unitId, unitPathsById),
          taskId: `${options.taskId}-${unitId}`,
        });
      }
    } else if (ctx.config.target.buildCommand) {
      checks.push({ label: 'build', command: ctx.config.target.buildCommand, taskId: options.taskId });
    }
  }

  if (runLint && ctx.config.target.lintCommand) {
    checks.push({ label: 'lint', command: ctx.config.target.lintCommand, taskId: options.taskId });
  }

  if (runTests) {
    if (useUnitScoped && ctx.config.target.unitTestCommand) {
      for (const unitId of affectedUnits) {
        checks.push({
          label: 'test',
          command: resolveUnitCommand(ctx.config.target.unitTestCommand, unitId, unitPathsById),
          taskId: `${options.taskId}-${unitId}`,
        });
      }
    } else if (ctx.config.target.testCommand) {
      checks.push({ label: 'test', command: ctx.config.target.testCommand, taskId: options.taskId });
    }
  }

  for (const check of checks) {
    const result = await runCommand(ctx, check.label, check.command, check.taskId, signal);
    if (!result.success) {
      return { success: false, failedLabel: check.label, failedCommand: check.command, failure: result };
    }
  }
  return { success: true };
}

function hasFailedDependencyInSet(
  taskId: string,
  failedIds: ReadonlySet<string>,
  taskById: ReadonlyMap<string, MigrationTask>,
): boolean {
  if (failedIds.size === 0) return false;
  const visited = new Set<string>();
  const stack = [...(taskById.get(taskId)?.dependencies ?? [])];
  while (stack.length > 0) {
    const depId = stack.pop()!;
    if (failedIds.has(depId)) return true;
    if (visited.has(depId)) continue;
    visited.add(depId);
    const depTask = taskById.get(depId);
    if (depTask) {
      for (const parentDep of depTask.dependencies) {
        if (!visited.has(parentDep)) stack.push(parentDep);
      }
    }
  }
  return false;
}

function getActiveEpochTasks(
  ctx: MigrationFlowContext,
  epochTasks: MigrationTask[],
): MigrationTask[] {
  return epochTasks.filter(t => !ctx.checkpoint.isTaskQuarantined(t.id));
}

/**
 * Build a sync-epoch nested flow from pre-computed epochs.
 *
 * Each epoch owns a single shadow-Git transaction:
 *   budget gate + snapshot -> parallel non-overlapping generation batches ->
 *   quiesce -> exclusive minor repasses -> build/lint convergence ->
 *   serial per-task test-writer -> optional test convergence -> durable accept ->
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
  const taskById = new Map(allEpochTasks.map(t => [t.id, t]));
  const totalCompilationUnits = new Set(
    allEpochTasks.map(t => t.compilationUnit).filter((u): u is string => Boolean(u)),
  ).size;
  const skippedEpochs = new Set<number>();

  for (let e = 0; e < epochs.length; e++) {
    const epoch = epochs[e]!;
    const epochTasks = epoch.tasks;
    const epochTaskIds = epochTasks.map(t => t.id);
    const subLevels = computeTopologicalLayers(epochTasks, { missingDependencyPolicy: 'ignore' });
    const epochStages = subLevels.flatMap(level => splitTasksIntoSafeParallelBatches(level));
    const isLastEpoch = e === epochs.length - 1;
    const runTestsThisEpoch = isLastEpoch || ((e + 1) % testEveryN === 0);
    // Periodic full-test epochs (when testEveryN > 1) and the final epoch always
    // validate against the full workspace; other non-final epochs may use
    // unit-scoped build/test commands when tasks touch a strict subset of units.
    const fullWorkspaceValidation = isLastEpoch || (testEveryN > 1 && runTestsThisEpoch);

    const idPrefix = `epoch-${e}`;
    const label = `Epoch ${e}`;
    const targetChangeScope = `phase-4-epoch-${e}`;
    const executionPrefix = `${SYNC_EPOCH_FLOW_ID}/epoch-${e}-`;
    const startId = `${idPrefix}-start`;
    const tasksId = `${idPrefix}-tasks`;
    const minorRepassId = `${idPrefix}-minor-repass`;
    const syncEnterId = `${idPrefix}-sync-enter`;
    const convergenceId = `${idPrefix}-convergence`;
    const validateId = `${idPrefix}-validate`;
    const recoveryId = `${idPrefix}-recovery`;
    const fixId = `${idPrefix}-fix`;
    const checkId = `${idPrefix}-check`;
    const testWritersId = `${idPrefix}-test-writers`;
    const testConvergenceId = `${idPrefix}-test-convergence`;
    const testValidateId = `${idPrefix}-test-validate`;
    const testRecoveryId = `${idPrefix}-test-recovery`;
    const testFixId = `${idPrefix}-test-fix`;
    const testCheckId = `${idPrefix}-test-check`;
    const commitId = `${idPrefix}-commit`;
    const epochCompletionRef = {
      executionId: `${SYNC_EPOCH_FLOW_ID}/${commitId}`,
      flowId: SYNC_EPOCH_FLOW_ID,
      ownerPhase: 4,
      subflowKey: 'phase-4',
    };
    const failedInEpoch = new Map<string, string>();
    const isEpochSkipped = (flowContext: MigrationFlowContext): boolean =>
      skippedEpochs.has(e) || getActiveEpochTasks(flowContext, epochTasks).length === 0;
    const branchOptions = {
      shouldSkipTask: (taskId: string) =>
        skippedEpochs.has(e) ||
        failedInEpoch.has(taskId) ||
        hasFailedDependencyInSet(taskId, new Set(failedInEpoch.keys()), taskById),
      onTaskQuarantineFailure: (taskId: string, summary: string) => {
        if (!failedInEpoch.has(taskId)) {
          failedInEpoch.set(taskId, summary);
        }
      },
    };

    nodes.push(step<MigrationFlowContext>({
      id: startId,
      dependsOn: e > 0 ? [`epoch-${e - 1}-commit`] : undefined,
      run: async (c) => {
        failedInEpoch.clear();
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        if (activeTasks.length === 0) {
          skippedEpochs.add(e);
          c.context.logger.warn(
            `${label}: all ${epochTasks.length} task(s) are quarantined — skipping epoch`,
          );
          return;
        }
        const activeTaskIds = activeTasks.map(t => t.id);
        assertBudgetAvailable(c.context, PHASE.MIGRATION, 'Iterative Migration', `epoch ${e}`);
        await c.context.targetChanges.begin(targetChangeScope, {
          taskIds: activeTaskIds,
          executionScopePrefix: executionPrefix,
          completionRef: epochCompletionRef,
        });
        if (c.context.phase4Snapshot) c.context.phase4Snapshot.epochCount++;
        c.context.logger.info(
          `Epoch ${e}: migrating ${activeTasks.length} task(s) spanning level(s) [${epoch.levels.join(', ')}]`,
        );
        if (epochStages.length > 1) {
          c.context.logger.info(
            `Epoch ${e}: split into ${epochStages.length} sequential stage(s) across ${subLevels.length} dependency level(s)`,
          );
        }
        c.context.logger.event({ type: 'epoch-started', epoch: e, taskIds: activeTaskIds, levels: epoch.levels });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'started' });
      },
    }));

    if (epochStages.length === 1) {
      const stageTasks = epochStages[0]!;
      const migrateId = `${idPrefix}-migrate`;
      const moduleSyncId = `${idPrefix}-module-sync`;
      const parityVerifyId = `${idPrefix}-parity-verify`;
      nodes.push(parallel<MigrationFlowContext>({
        id: migrateId,
        dependsOn: [startId],
        branches: Object.fromEntries(stageTasks.map(task => [
          task.id,
          buildEpochMigrateBranch(task, branchOptions),
        ])),
      }));
      // Quiescent module-tree sync between parallel code generation and parity verification
      // so compilers with explicit module registration (e.g. Rust mod declarations) compile
      // newly created files before parity-verifier inspects them.
      nodes.push(step<MigrationFlowContext>({
        id: moduleSyncId,
        dependsOn: [migrateId],
        run: async (c) => {
          if (isEpochSkipped(c.context)) return;
          await syncTargetModuleTree(
            c.context.config.target.language,
            c.context.config.target.outputPath,
            c.context.logger,
          );
        },
      }));
      const parityTasks = stageTasks.filter(task => !isStubsTask(task));
      if (parityTasks.length > 0) {
        // Read-only parity verification runs in parallel across all tasks in the stage.
        nodes.push(parallel<MigrationFlowContext>({
          id: parityVerifyId,
          dependsOn: [moduleSyncId],
          branches: Object.fromEntries(parityTasks.map(task => [
            task.id,
            buildEpochParityVerifyBranch(task, branchOptions),
          ])),
        }));
        // Exclusive parity-gate runs serially after read-only verification so any
        // parity-failure-resolver edits (including unit-root barrel re-exports)
        // never race with sibling verifiers or resolvers.
        nodes.push(step<MigrationFlowContext>({
          id: tasksId,
          dependsOn: [parityVerifyId],
          run: async (c) => {
            if (isEpochSkipped(c.context)) return;
            for (const task of parityTasks) {
              await runTrackedPhase4TaskSubstep(
                c,
                task,
                'parity-gate',
                () => runParityGateSubstep(c.context, task, c.signal),
                {
                  shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                  onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                },
              );
            }
          },
        }));
      } else {
        nodes.push(step<MigrationFlowContext>({
          id: tasksId,
          dependsOn: [moduleSyncId],
          run: async () => undefined,
        }));
      }
    } else {
      let batchDependency = startId;
      for (let batchIndex = 0; batchIndex < epochStages.length; batchIndex++) {
        const batch = epochStages[batchIndex]!;
        const migrateBatchId = `${idPrefix}-migrate-batch-${batchIndex}`;
        const syncBatchId = `${idPrefix}-module-sync-batch-${batchIndex}`;
        nodes.push(parallel<MigrationFlowContext>({
          id: migrateBatchId,
          dependsOn: [batchDependency],
          branches: Object.fromEntries(batch.map(task => [
            task.id,
            buildEpochMigrateBranch(task, branchOptions),
          ])),
        }));
        nodes.push(step<MigrationFlowContext>({
          id: syncBatchId,
          dependsOn: [migrateBatchId],
          run: async (c) => {
            if (isEpochSkipped(c.context)) return;
            await syncTargetModuleTree(
              c.context.config.target.language,
              c.context.config.target.outputPath,
              c.context.logger,
            );
          },
        }));
        const parityTasks = batch.filter(task => !isStubsTask(task));
        if (parityTasks.length > 0) {
          const parityVerifyBatchId = `${idPrefix}-parity-verify-batch-${batchIndex}`;
          const batchId = `${idPrefix}-tasks-batch-${batchIndex}`;
          nodes.push(parallel<MigrationFlowContext>({
            id: parityVerifyBatchId,
            dependsOn: [syncBatchId],
            branches: Object.fromEntries(parityTasks.map(task => [
              task.id,
              buildEpochParityVerifyBranch(task, branchOptions),
            ])),
          }));
          nodes.push(step<MigrationFlowContext>({
            id: batchId,
            dependsOn: [parityVerifyBatchId],
            run: async (c) => {
              if (isEpochSkipped(c.context)) return;
              for (const task of parityTasks) {
                await runTrackedPhase4TaskSubstep(
                  c,
                  task,
                  'parity-gate',
                  () => runParityGateSubstep(c.context, task, c.signal),
                  {
                    shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                    onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                  },
                );
              }
            },
          }));
          batchDependency = batchId;
        } else {
          batchDependency = syncBatchId;
        }
      }
      nodes.push(step<MigrationFlowContext>({
        id: tasksId,
        dependsOn: [batchDependency],
        run: async () => undefined,
      }));
    }

    // Exclusive post-quiescence barrier: reconcile any quarantined parallel task
    // failures (rolling back and cleanly replaying unaffected siblings) and run
    // speculative minor repasses serially.
    nodes.push(step<MigrationFlowContext>({
      id: minorRepassId,
      dependsOn: [tasksId],
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;

        while (failedInEpoch.size > 0) {
          const failures = [...failedInEpoch.entries()].map(([taskId, summary]) => ({ taskId, summary }));
          failedInEpoch.clear();
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
            preserveFlowCheckpoint: true,
          });
          await quarantinePhase4Tasks(c.context, allEpochTasks, failures);

          const remaining = getActiveEpochTasks(c.context, epochTasks);
          if (remaining.length === 0) {
            skippedEpochs.add(e);
            return;
          }

          c.context.logger.info(
            `${label}: replaying ${remaining.length} unaffected task(s) on clean transaction after quarantining [${failures.map(f => f.taskId).join(', ')}]`,
          );
          for (const task of remaining) {
            c.context.targetChanges.bindTask(task.id, targetChangeScope, executionPrefix, epochCompletionRef);
          }
          await c.context.targetChanges.begin(targetChangeScope, {
            taskIds: remaining.map(t => t.id),
            executionScopePrefix: executionPrefix,
            completionRef: epochCompletionRef,
          });

          const replayOpts = {
            onQuarantinedFailure: (taskId: string, summary: string) => {
              if (!failedInEpoch.has(taskId)) failedInEpoch.set(taskId, summary);
            },
          };
          for (const task of remaining) {
            if (c.context.checkpoint.isTaskQuarantined(task.id)) continue;
            await runTrackedPhase4TaskSubstep(c, task, 'migrate', () =>
              runMigrateSubstep(c.context, task, c.signal), replayOpts);
            if (failedInEpoch.size > 0) break;
            await syncTargetModuleTree(
              c.context.config.target.language,
              c.context.config.target.outputPath,
              c.context.logger,
            );
            if (!isStubsTask(task)) {
              await runTrackedPhase4TaskSubstep(c, task, 'parity', () =>
                runParitySubstep(c.context, task, c.signal), replayOpts);
              if (failedInEpoch.size > 0) break;
              await runTrackedPhase4TaskSubstep(c, task, 'parity-gate', () =>
                runParityGateSubstep(c.context, task, c.signal), replayOpts);
              if (failedInEpoch.size > 0) break;
            }
          }
        }

        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        if (activeTasks.length === 0) {
          skippedEpochs.add(e);
          return;
        }
        let currentTask: MigrationTask | undefined;
        try {
          for (const task of activeTasks) {
            if (isStubsTask(task)) continue;
            currentTask = task;
            await runTrackedPhase4TaskSubstep(c, task, 'minor-repass', () =>
              runMinorRepassSubstep(c.context, task, c.signal), { managedByEpoch: true });
          }
        } catch (error) {
          if (isQuarantinablePhase4Error(c.context, error, c.signal)) {
            const rootTaskId = currentTask?.id ?? activeTasks[0]!.id;
            const summary = extractPhase4FailureSummary(error);
            await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
              preserveFlowCheckpoint: true,
            });
            const rolledBackSiblings = activeTasks
              .filter(t => t.id !== rootTaskId)
              .map(t => ({
                taskId: t.id,
                rootCauseTaskId: rootTaskId,
                summary: `Rolled back with ${label} after sibling task ${rootTaskId} failed`,
              }));
            await quarantinePhase4Tasks(
              c.context,
              allEpochTasks,
              [{ taskId: rootTaskId, summary }],
              rolledBackSiblings,
            );
            skippedEpochs.add(e);
            return;
          }
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
          throw error;
        }
      },
    }));

    nodes.push(step<MigrationFlowContext>({
      id: syncEnterId,
      dependsOn: [minorRepassId],
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;
        await syncTargetModuleTree(
          c.context.config.target.language,
          c.context.config.target.outputPath,
          c.context.logger,
        );
        const activeTaskIds = getActiveEpochTasks(c.context, epochTasks).map(t => t.id);
        c.context.logger.event({ type: 'epoch-completed', epoch: e, taskIds: activeTaskIds, duration: 0 });
        c.context.logger.event({ type: 'epoch-sync-entered', epoch: e });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'completed' });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'sync-entered' });
      },
    }));

    // Build & lint convergence runs before test-writer so tests are only authored
    // and executed against code that already compiles cleanly.
    nodes.push(loop<MigrationFlowContext>({
      id: convergenceId,
      dependsOn: [syncEnterId],
      maxIterations: maxConvergence,
      do: [
        step<MigrationFlowContext>({
          id: validateId,
          run: async (c) => {
            if (isEpochSkipped(c.context)) return { success: true };
            return runEpochValidation(
              c.context,
              {
                label,
                taskId: idPrefix,
                runBuild: true,
                runLint: true,
                runTests: false,
                tasks: getActiveEpochTasks(c.context, epochTasks),
                totalCompilationUnits,
                fullWorkspace: fullWorkspaceValidation,
              },
              c.signal,
            );
          },
        }),
        conditional<MigrationFlowContext>({
          id: recoveryId,
          when: (c) => {
            if (isEpochSkipped(c.context)) return false;
            const result = c.getStepOutput<EpochValidationResult>(validateId);
            return result?.success === false;
          },
          then: [step<MigrationFlowContext>({
            id: fixId,
            run: async (c) => {
              if (isEpochSkipped(c.context)) return true;
              const validation = c.getStepOutput<EpochValidationResult>(validateId);
              if (!validation) {
                throw new Error(
                  `${label} recovery triggered but no validation result found for step ${validateId}.`,
                );
              }
              return recoverEpochValidationFailure(
                c.context, e, getActiveEpochTasks(c.context, epochTasks), validation, c.signal,
              );
            },
          })],
        }),
      ],
      until: (c) => {
        if (isEpochSkipped(c.context)) return true;
        const result = c.getStepOutput<EpochValidationResult>(validateId);
        return result?.success === true;
      },
    }));

    nodes.push(step<MigrationFlowContext>({
      id: checkId,
      dependsOn: [convergenceId],
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        let result = c.getStepOutput<EpochValidationResult>(validateId);
        if (result && !result.success && c.getStepOutput<boolean>(fixId) === true) {
          result = await runEpochValidation(
            c.context,
            {
              label,
              taskId: idPrefix,
              runBuild: true,
              runLint: true,
              runTests: false,
              tasks: activeTasks,
              totalCompilationUnits,
              fullWorkspace: fullWorkspaceValidation,
            },
            c.signal,
          );
        }
        if (result && !result.success) {
          const failureSummary = `${label} failed to converge after ${maxConvergenceLabel} iteration(s)`;
          if (
            c.context.config.options.onTaskExhaustion === 'quarantine' &&
            !c.signal.aborted &&
            !c.context.signal.aborted &&
            checkBudget(c.context)
          ) {
            await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
              preserveFlowCheckpoint: true,
            });
            await quarantinePhase4Tasks(
              c.context,
              allEpochTasks,
              activeTasks.map(t => ({ taskId: t.id, summary: failureSummary })),
            );
            skippedEpochs.add(e);
            return;
          }
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
          await raiseTerminalExhaustion(c.context, {
            reasonCode: 'wave-convergence-exhausted',
            wave: e,
            check: 'epoch-validation',
            summary: failureSummary,
          });
        }
      },
    }));

    // Exclusive post-compilation test-writer stage: runs serially per non-stub
    // task to avoid concurrent build-tool lock contention and shared test races.
    nodes.push(step<MigrationFlowContext>({
      id: testWritersId,
      dependsOn: [checkId],
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        if (activeTasks.length === 0) {
          skippedEpochs.add(e);
          return;
        }
        let currentTask: MigrationTask | undefined;
        try {
          for (const task of activeTasks) {
            if (isStubsTask(task)) continue;
            currentTask = task;
            await runTrackedPhase4TaskSubstep(c, task, 'test-writer', () =>
              runTestWriterSubstep(c.context, task, c.signal), { managedByEpoch: true });
          }
        } catch (error) {
          if (isQuarantinablePhase4Error(c.context, error, c.signal)) {
            const rootTaskId = currentTask?.id ?? activeTasks[0]!.id;
            const summary = extractPhase4FailureSummary(error);
            await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
              preserveFlowCheckpoint: true,
            });
            const rolledBackSiblings = activeTasks
              .filter(t => t.id !== rootTaskId)
              .map(t => ({
                taskId: t.id,
                rootCauseTaskId: rootTaskId,
                summary: `Rolled back with ${label} after sibling task ${rootTaskId} failed`,
              }));
            await quarantinePhase4Tasks(
              c.context,
              allEpochTasks,
              [{ taskId: rootTaskId, summary }],
              rolledBackSiblings,
            );
            skippedEpochs.add(e);
            return;
          }
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
          throw error;
        }
      },
    }));

    if (runTestsThisEpoch) {
      nodes.push(loop<MigrationFlowContext>({
        id: testConvergenceId,
        dependsOn: [testWritersId],
        maxIterations: maxConvergence,
        do: [
          step<MigrationFlowContext>({
            id: testValidateId,
            run: async (c) => {
              if (isEpochSkipped(c.context)) return { success: true };
              const hasPriorTestFix = c.getStepOutput<boolean>(testFixId) !== undefined;
              return runEpochValidation(
                c.context,
                {
                  label,
                  taskId: `${idPrefix}-test`,
                  runBuild: hasPriorTestFix,
                  runLint: hasPriorTestFix,
                  runTests: true,
                  tasks: getActiveEpochTasks(c.context, epochTasks),
                  totalCompilationUnits,
                  fullWorkspace: fullWorkspaceValidation,
                },
                c.signal,
              );
            },
          }),
          conditional<MigrationFlowContext>({
            id: testRecoveryId,
            when: (c) => {
              if (isEpochSkipped(c.context)) return false;
              const result = c.getStepOutput<EpochValidationResult>(testValidateId);
              return result?.success === false;
            },
            then: [step<MigrationFlowContext>({
              id: testFixId,
              run: async (c) => {
                if (isEpochSkipped(c.context)) return true;
                const validation = c.getStepOutput<EpochValidationResult>(testValidateId);
                if (!validation) {
                  throw new Error(
                    `${label} test recovery triggered but no validation result found for step ${testValidateId}.`,
                  );
                }
                return recoverEpochValidationFailure(
                  c.context, e, getActiveEpochTasks(c.context, epochTasks), validation, c.signal,
                );
              },
            })],
          }),
        ],
        until: (c) => {
          if (isEpochSkipped(c.context)) return true;
          const result = c.getStepOutput<EpochValidationResult>(testValidateId);
          return result?.success === true;
        },
      }));

      nodes.push(step<MigrationFlowContext>({
        id: testCheckId,
        dependsOn: [testConvergenceId],
        run: async (c) => {
          if (isEpochSkipped(c.context)) return;
          const activeTasks = getActiveEpochTasks(c.context, epochTasks);
          let result = c.getStepOutput<EpochValidationResult>(testValidateId);
          if (result && !result.success && c.getStepOutput<boolean>(testFixId) === true) {
            result = await runEpochValidation(
              c.context,
              {
                label,
                taskId: `${idPrefix}-test`,
                runBuild: true,
                runLint: true,
                runTests: true,
                tasks: activeTasks,
                totalCompilationUnits,
                fullWorkspace: fullWorkspaceValidation,
              },
              c.signal,
            );
          }
          if (result && !result.success) {
            const failureSummary = `${label} failed to converge after ${maxConvergenceLabel} iteration(s)`;
            if (
              c.context.config.options.onTaskExhaustion === 'quarantine' &&
              !c.signal.aborted &&
              !c.context.signal.aborted &&
              checkBudget(c.context)
            ) {
              await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
                preserveFlowCheckpoint: true,
              });
              await quarantinePhase4Tasks(
                c.context,
                allEpochTasks,
                activeTasks.map(t => ({ taskId: t.id, summary: failureSummary })),
              );
              skippedEpochs.add(e);
              return;
            }
            await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
            await raiseTerminalExhaustion(c.context, {
              reasonCode: 'wave-convergence-exhausted',
              wave: e,
              check: 'epoch-validation',
              summary: failureSummary,
            });
          }
        },
      }));
    }

    nodes.push(step<MigrationFlowContext>({
      id: commitId,
      dependsOn: [runTestsThisEpoch ? testCheckId : testWritersId],
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        if (activeTasks.length === 0) return;
        const activeTaskIds = activeTasks.map(t => t.id);

        const existingCompleted = new Set(c.context.checkpoint.getState().completedTasks);
        const alreadyFinalized = activeTaskIds.length > 0
          && activeTaskIds.every(id => existingCompleted.has(id))
          && !(await c.context.targetChanges.getJournalEntry(targetChangeScope));
        const unitVerifyCommands = c.context.config.oracle?.unitVerifyCommands;
        if (!alreadyFinalized && unitVerifyCommands) {
          const prospectiveCompleted = new Set<string>([...existingCompleted, ...activeTaskIds]);
          const completingUnits = findCompletedCompilationUnits(
            allEpochTasks,
            activeTasks,
            prospectiveCompleted,
          );
          const milestoneUnits = completingUnits.filter(unitId => Boolean(unitVerifyCommands[unitId]));
          if (milestoneUnits.length > 0) {
            try {
              for (const unitId of milestoneUnits) {
                const unitTasks = allEpochTasks.filter(t => t.compilationUnit === unitId);
                await runUnitOracleVerifyWithRecovery(c.context, unitId, c.signal, {
                  tasks: unitTasks,
                  revalidateAfterFix: async () => {
                    const recheck = await runEpochValidation(
                      c.context,
                      {
                        label,
                        taskId: `${idPrefix}-unit-oracle-${unitId}`,
                        runBuild: true,
                        runLint: true,
                        runTests: true,
                        tasks: unitTasks,
                        totalCompilationUnits,
                        fullWorkspace: fullWorkspaceValidation,
                      },
                      c.signal,
                    );
                    if (!recheck.success) {
                      assertPhaseSuccess({
                        phase: PHASE.MIGRATION,
                        name: 'Iterative Migration',
                        success: false,
                        duration: 0,
                        outputPath: recheck.failure?.logPath,
                        error: `Unit "${unitId}" post-recovery ${recheck.failedLabel ?? 'validation'} failed: ${recheck.failure?.error ?? 'unknown'}`,
                        stderr: recheck.failure?.rawError,
                      });
                    }
                  },
                });
              }
            } catch (error) {
              if (isQuarantinablePhase4Error(c.context, error, c.signal)) {
                const summary = extractPhase4FailureSummary(error);
                await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
                  preserveFlowCheckpoint: true,
                });
                await quarantinePhase4Tasks(
                  c.context,
                  allEpochTasks,
                  activeTasks.map(t => ({ taskId: t.id, summary })),
                );
                skippedEpochs.add(e);
                return;
              }
              await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
              throw error;
            }
          }
        }
        const plannedTargetFiles = [...new Set(activeTasks.flatMap(t => t.targetFiles))];
        await finalizeEpochTransaction(
          c.context,
          targetChangeScope,
          e,
          activeTaskIds,
          async (accepted) => {
            const indexedFiles = resolveIndexedTargetFiles(
              c.context,
              accepted.changedPaths,
              plannedTargetFiles,
            );
            await updateTargetIndex(c.context, indexedFiles, `Target index update for epoch ${e}`);
            await completePhase4Tasks(c.context, activeTasks);
            const completedUnits = findCompletedCompilationUnits(
              allEpochTasks,
              activeTasks,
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
