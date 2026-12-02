/**
 * Phase 4 sync-epoch execution mode: epoch scheduling with compilation-unit
 * closure, epoch validation, convergence loop, and flow builder.
 */

import {
  defineFlow,
  type FlowDefinition,
  type FlowNode,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { MigrationTask } from '../../agents/types.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import { getQualityGateMode } from './shared.js';
import { splitWaveIntoNonOverlappingBatches } from './phase4-substeps.js';
import { appendBarrierGroupNodes, computeTopologicalWaves } from './phase4-wave-barrier.js';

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
    const epochTaskIds = epochTasks.map(t => t.id);
    const subLevels = computeTopologicalWaves(epochTasks);
    const epochStages = subLevels.flatMap(level => splitWaveIntoNonOverlappingBatches(level));
    const isLastEpoch = e === epochs.length - 1;
    const runTestsThisEpoch = isLastEpoch || ((e + 1) % testEveryN === 0);

    appendBarrierGroupNodes(nodes, {
      index: e,
      idPrefix: `epoch-${e}`,
      label: `Epoch ${e}`,
      barrierEnterSuffix: 'sync-enter',
      validationCheck: 'epoch-validation',
      prevDep: e > 0 ? [`epoch-${e - 1}-commit`] : undefined,
      targetChangeScope: `phase-4-epoch-${e}`,
      tasks: epochTasks,
      batches: epochStages,
      gateMode,
      maxConvergence,
      maxConvergenceLabel,
      runTests: runTestsThisEpoch,
      onStart: (context) => {
        context.logger.info(
          `Epoch ${e}: migrating ${epochTasks.length} task(s) spanning level(s) [${epoch.levels.join(', ')}]`,
        );
        if (epochStages.length > 1) {
          context.logger.info(
            `Epoch ${e}: split into ${epochStages.length} sequential stage(s) across ${subLevels.length} dependency level(s)`,
          );
        }
        context.logger.event({ type: 'epoch-started', epoch: e, taskIds: epochTaskIds, levels: epoch.levels });
      },
      onBarrierEnter: (context) => {
        context.logger.event({ type: 'epoch-completed', epoch: e, taskIds: epochTaskIds, duration: 0 });
        context.logger.event({ type: 'epoch-sync-entered', epoch: e });
      },
      onBarrierRelease: (context) => {
        context.logger.event({ type: 'epoch-sync-released', epoch: e, duration: 0 });
      },
    });
  }

  return defineFlow(SYNC_EPOCH_FLOW_ID, nodes);
}
