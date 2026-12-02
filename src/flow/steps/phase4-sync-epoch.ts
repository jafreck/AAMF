/**
 * Phase 4 sync-epoch execution mode: epoch scheduling with compilation-unit
 * closure, epoch validation, convergence loop, and flow builder.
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
import type { MigrationFlowContext, WaveValidationResult } from '../context.js';
import type { MigrationTask } from '../../agents/types.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import {
  commitForWave,
  getQualityGateMode,
  raiseTerminalExhaustion,
  runCommand,
} from './shared.js';
import {
  buildWaveTaskBranch,
  completePhase4Tasks,
  recoverWaveValidationFailure,
  rollbackScopeCandidate,
  splitWaveIntoNonOverlappingBatches,
} from './phase4-substeps.js';
import { computeTopologicalWaves } from './phase4-wave-barrier.js';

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
 *   1. Build topological levels (reuses computeTopologicalWaves).
 *   2. Merge `levelsPerSync` consecutive levels into each epoch.
 *   3. When `preferCompilationUnitClosure` is true, expand the epoch
 *      boundary to pull in tasks from the next level(s) that share a
 *      compilation unit with tasks already admitted, as long as that
 *      does not violate dependency order (all predecessors are either
 *      in the current or earlier epochs).
 *
 * @throws {Error} if tasks cannot be fully scheduled.
 */
export function computeEpochs(
  tasks: MigrationTask[],
  levelsPerSync: number,
  preferCompilationUnitClosure: boolean,
): Epoch[] {
  const levels = computeTopologicalWaves(tasks);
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

    // Compilation-unit closure expansion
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

/**
 * Run epoch sync-point validation.
 * Build always runs. Tests run only when `runTests` is true.
 */
async function runEpochValidation(
  ctx: MigrationFlowContext,
  epoch: number,
  runTests: boolean,
  signal: AbortSignal,
): Promise<WaveValidationResult> {
  if (ctx.phase4Snapshot) ctx.phase4Snapshot.waveValidationRuns++;
  const epochTaskId = `epoch-${epoch}`;

  if (ctx.config.target.formatCommand) {
    const format = await runCommand(
      ctx, 'format', ctx.config.target.formatCommand, epochTaskId, signal,
    );
    if (!format.success) ctx.logger.warn(`Epoch ${epoch} format failed: ${format.error ?? 'unknown'}`);
  }

  // Build always runs at epoch boundaries
  if (ctx.config.target.buildCommand) {
    const build = await runCommand(
      ctx, 'build', ctx.config.target.buildCommand, epochTaskId, signal,
    );
    if (!build.success) {
      return { success: false, failedLabel: 'build', failedCommand: ctx.config.target.buildCommand, failure: build };
    }
  }

  if (ctx.config.target.lintCommand) {
    const lint = await runCommand(
      ctx, 'lint', ctx.config.target.lintCommand, epochTaskId, signal,
    );
    if (!lint.success) {
      return { success: false, failedLabel: 'lint', failedCommand: ctx.config.target.lintCommand, failure: lint };
    }
  }

  // Tests run conditionally
  if (runTests && ctx.config.target.testCommand) {
    const test = await runCommand(
      ctx, 'test', ctx.config.target.testCommand, epochTaskId, signal,
    );
    if (!test.success) {
      return { success: false, failedLabel: 'test', failedCommand: ctx.config.target.testCommand, failure: test };
    }
  }

  return { success: true };
}

/**
 * Build a sync-epoch nested flow from pre-computed epochs.
 *
 * Each epoch is a dependency-closed group of topological levels.
 * Build runs at every epoch boundary. Tests run every `testEveryNEpochs` epochs
 * and always at the final epoch.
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
  const gateMode = getQualityGateMode(ctx);

  for (let e = 0; e < epochs.length; e++) {
    const epoch = epochs[e]!;
    const epochTasks = epoch.tasks;
    const prevDep = e > 0 ? [`epoch-${e - 1}-commit`] : undefined;
    const epochTaskIds = epochTasks.map(t => t.id);
    const targetChangeScope = `phase-4-epoch-${e}`;
    const subLevels = computeTopologicalWaves(epochTasks);
    const epochStages = subLevels.flatMap(level => splitWaveIntoNonOverlappingBatches(level));
    const isLastEpoch = e === epochs.length - 1;
    const runTestsThisEpoch = isLastEpoch || ((e + 1) % testEveryN === 0);

    // Epoch start marker
    nodes.push(step<MigrationFlowContext>({
      id: `epoch-${e}-start`,
      dependsOn: prevDep,
      run: async (c) => {
        await c.context.targetChanges.begin(targetChangeScope, { mode: 'full' });
        if (c.context.phase4Snapshot) c.context.phase4Snapshot.waveCount++;
        c.context.logger.info(
          `Epoch ${e}: migrating ${epochTasks.length} task(s) spanning level(s) [${epoch.levels.join(', ')}]`,
        );
        if (epochStages.length > 1) {
          c.context.logger.info(
            `Epoch ${e}: split into ${epochStages.length} sequential stage(s) across ${subLevels.length} dependency level(s)`,
          );
        }
        c.context.logger.event({ type: 'epoch-started', epoch: e, taskIds: epochTaskIds, levels: epoch.levels });
        await c.context.progress.appendWaveLifecycle({ wave: e, milestone: 'started' });
      },
    }));

    // Epoch task execution (parallel branches per dependency level, batched by target-file overlap)
    if (epochStages.length === 1) {
      nodes.push(parallel<MigrationFlowContext>({
        id: `epoch-${e}-tasks`,
        dependsOn: [`epoch-${e}-start`],
        branches: Object.fromEntries(epochStages[0]!.map(task => [
          task.id,
          buildWaveTaskBranch(task, gateMode),
        ])),
      }));
    } else {
      let batchDep = `epoch-${e}-start`;
      for (let bi = 0; bi < epochStages.length; bi++) {
        const batch = epochStages[bi]!;
        const batchId = `epoch-${e}-tasks-batch-${bi}`;
        nodes.push(parallel<MigrationFlowContext>({
          id: batchId,
          dependsOn: [batchDep],
          branches: Object.fromEntries(batch.map(task => [
            task.id,
            buildWaveTaskBranch(task, gateMode),
          ])),
        }));
        batchDep = batchId;
      }
      nodes.push(step<MigrationFlowContext>({
        id: `epoch-${e}-tasks`,
        dependsOn: [batchDep],
        run: async () => undefined,
      }));
    }

    // Sync point entry
    nodes.push(step<MigrationFlowContext>({
      id: `epoch-${e}-sync-enter`,
      dependsOn: [`epoch-${e}-tasks`],
      run: async (c) => {
        c.context.logger.event({ type: 'epoch-completed', epoch: e, taskIds: epochTaskIds, duration: 0 });
        await c.context.progress.appendWaveLifecycle({ wave: e, milestone: 'completed' });
        c.context.logger.event({ type: 'epoch-sync-entered', epoch: e });
        await c.context.progress.appendWaveLifecycle({ wave: e, milestone: 'barrier-entered' });
      },
    }));

    // Convergence loop: build (always) + test (conditional) → fix → re-validate
    nodes.push(loop<MigrationFlowContext>({
      id: `epoch-${e}-convergence`,
      dependsOn: [`epoch-${e}-sync-enter`],
      maxIterations: maxConvergence,
      do: [
        step<MigrationFlowContext>({
          id: `epoch-${e}-validate`,
          run: async (c) => runEpochValidation(
            c.context, e, runTestsThisEpoch, c.signal,
          ),
        }),
        conditional<MigrationFlowContext>({
          id: `epoch-${e}-recovery`,
          when: (c) => {
            const result = c.getStepOutput<WaveValidationResult>(`epoch-${e}-validate`);
            return result?.success === false;
          },
          then: [step<MigrationFlowContext>({
            id: `epoch-${e}-fix`,
            run: async (c) => {
              const validation = c.getStepOutput<WaveValidationResult>(`epoch-${e}-validate`);
              if (!validation) {
                throw new Error(
                  `Epoch ${e} recovery triggered but no validation result found. ` +
                  `This is a runtime bug.`,
                );
              }
              return recoverWaveValidationFailure(
                c.context, e, epochTasks, validation, c.signal,
              );
            },
          })],
        }),
      ],
      until: (c) => {
        const result = c.getStepOutput<WaveValidationResult>(`epoch-${e}-validate`);
        return result?.success === true;
      },
    }));

    // Convergence check
    nodes.push(step<MigrationFlowContext>({
      id: `epoch-${e}-check`,
      dependsOn: [`epoch-${e}-convergence`],
      run: async (c) => {
        const result = c.getStepOutput<WaveValidationResult>(`epoch-${e}-validate`);
        if (result && !result.success) {
          await rollbackScopeCandidate(c.context, targetChangeScope);
          await raiseTerminalExhaustion(c.context, {
            reasonCode: 'wave-convergence-exhausted', wave: e, check: 'epoch-validation',
            summary: `Epoch ${e} failed to converge after ${maxConvergenceLabel} iteration(s)`,
          });
        }
      },
    }));

    // Epoch commit + sync release
    nodes.push(step<MigrationFlowContext>({
      id: `epoch-${e}-commit`,
      dependsOn: [`epoch-${e}-check`],
      run: async (c) => {
        c.context.deferGitCommits = false;
        await commitForWave(c.context, e, epochTaskIds);
        await completePhase4Tasks(c.context, epochTasks);
        await c.context.targetChanges.accept(targetChangeScope);
        c.context.deferGitCommits = true;
        c.context.logger.event({ type: 'epoch-sync-released', epoch: e, duration: 0 });
        await c.context.progress.appendWaveLifecycle({ wave: e, milestone: 'barrier-released' });
      },
    }));
  }

  return defineFlow(SYNC_EPOCH_FLOW_ID, nodes);
}
