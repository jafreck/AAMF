/**
 * Phase 4 wave-barrier execution mode: topological wave computation,
 * wave validation, convergence loop, and flow builder.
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

export const WAVE_BARRIER_FLOW_ID = 'phase-4-wave-barrier';

/**
 * Group tasks into topological waves using Kahn's algorithm.
 * Each wave contains tasks whose dependencies are all in prior waves.
 *
 * @throws {Error} if any tasks cannot be scheduled (e.g. unresolved cyclic deps)
 */
export function computeTopologicalWaves(tasks: MigrationTask[]): MigrationTask[][] {
  const taskMap = new Map(tasks.map(t => [t.id, t]));
  const taskSet = new Set(tasks.map(t => t.id));
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const t of tasks) {
    const deps = t.dependencies.filter(d => taskSet.has(d));
    inDegree.set(t.id, deps.length);
    for (const d of deps) {
      if (!adj.has(d)) adj.set(d, []);
      adj.get(d)!.push(t.id);
    }
  }

  const waves: MigrationTask[][] = [];
  let ready = tasks.filter(t => (inDegree.get(t.id) ?? 0) === 0);

  while (ready.length > 0) {
    waves.push(ready);
    const nextReady: MigrationTask[] = [];
    for (const t of ready) {
      for (const dep of adj.get(t.id) ?? []) {
        const newDeg = (inDegree.get(dep) ?? 1) - 1;
        inDegree.set(dep, newDeg);
        if (newDeg === 0) nextReady.push(taskMap.get(dep)!);
      }
    }
    ready = nextReady;
  }

  const scheduledCount = waves.reduce((sum, w) => sum + w.length, 0);
  if (scheduledCount !== tasks.length) {
    const scheduled = new Set(waves.flat().map(t => t.id));
    const unscheduled = tasks.filter(t => !scheduled.has(t.id));
    const ids = unscheduled.map(t => t.id).slice(0, 20);
    throw new Error(
      `computeTopologicalWaves: scheduled ${scheduledCount}/${tasks.length} tasks. ` +
      `${tasks.length - scheduledCount} task(s) have unresolvable dependencies ` +
      `(likely SCC-internal cycles not stripped). Unscheduled: [${ids.join(', ')}]`,
    );
  }

  return waves;
}

export async function runBarrierValidation(
  ctx: MigrationFlowContext,
  options: {
    label: string;
    taskId: string;
    runTests: boolean;
  },
  signal: AbortSignal,
): Promise<WaveValidationResult> {
  if (ctx.phase4Snapshot) ctx.phase4Snapshot.waveValidationRuns++;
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

export interface BarrierGroupNodeOptions {
  index: number;
  idPrefix: string;
  label: string;
  barrierEnterSuffix: 'barrier-enter' | 'sync-enter';
  validationCheck: 'wave-validation' | 'epoch-validation';
  prevDep?: string[];
  targetChangeScope: string;
  tasks: MigrationTask[];
  batches: MigrationTask[][];
  gateMode: ReturnType<typeof getQualityGateMode>;
  maxConvergence: number;
  maxConvergenceLabel: string;
  runTests: boolean;
  onStart: (ctx: MigrationFlowContext) => void;
  onBarrierEnter: (ctx: MigrationFlowContext) => void;
  onBarrierRelease: (ctx: MigrationFlowContext) => void;
}

/**
 * Append the standard start → parallel batches → barrier-enter → convergence loop
 * → convergence check → commit flow nodes for one wave or sync-epoch.
 */
export function appendBarrierGroupNodes(
  nodes: FlowNode<MigrationFlowContext>[],
  opts: BarrierGroupNodeOptions,
): void {
  const { index, idPrefix, label, tasks, batches, targetChangeScope } = opts;
  const taskIds = tasks.map(t => t.id);
  const startId = `${idPrefix}-start`;
  const tasksId = `${idPrefix}-tasks`;
  const barrierEnterId = `${idPrefix}-${opts.barrierEnterSuffix}`;
  const convergenceId = `${idPrefix}-convergence`;
  const validateId = `${idPrefix}-validate`;
  const recoveryId = `${idPrefix}-recovery`;
  const fixId = `${idPrefix}-fix`;
  const checkId = `${idPrefix}-check`;
  const commitId = `${idPrefix}-commit`;

  nodes.push(step<MigrationFlowContext>({
    id: startId,
    dependsOn: opts.prevDep,
    run: async (c) => {
      await c.context.targetChanges.begin(targetChangeScope, { mode: 'full' });
      if (c.context.phase4Snapshot) c.context.phase4Snapshot.waveCount++;
      opts.onStart(c.context);
      await c.context.progress.appendWaveLifecycle({ wave: index, milestone: 'started' });
    },
  }));

  if (batches.length === 1) {
    nodes.push(parallel<MigrationFlowContext>({
      id: tasksId,
      dependsOn: [startId],
      branches: Object.fromEntries(batches[0]!.map(task => [
        task.id,
        buildWaveTaskBranch(task, opts.gateMode),
      ])),
    }));
  } else {
    let batchDependency = startId;
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      const batch = batches[batchIndex]!;
      const batchId = `${idPrefix}-tasks-batch-${batchIndex}`;
      nodes.push(parallel<MigrationFlowContext>({
        id: batchId,
        dependsOn: [batchDependency],
        branches: Object.fromEntries(batch.map(task => [
          task.id,
          buildWaveTaskBranch(task, opts.gateMode),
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

  nodes.push(step<MigrationFlowContext>({
    id: barrierEnterId,
    dependsOn: [tasksId],
    run: async (c) => {
      opts.onBarrierEnter(c.context);
      await c.context.progress.appendWaveLifecycle({ wave: index, milestone: 'completed' });
      await c.context.progress.appendWaveLifecycle({ wave: index, milestone: 'barrier-entered' });
    },
  }));

  nodes.push(loop<MigrationFlowContext>({
    id: convergenceId,
    dependsOn: [barrierEnterId],
    maxIterations: opts.maxConvergence,
    do: [
      step<MigrationFlowContext>({
        id: validateId,
        run: async (c) => runBarrierValidation(
          c.context,
          { label, taskId: idPrefix, runTests: opts.runTests },
          c.signal,
        ),
      }),
      conditional<MigrationFlowContext>({
        id: recoveryId,
        when: (c) => {
          const result = c.getStepOutput<WaveValidationResult>(validateId);
          return result?.success === false;
        },
        then: [step<MigrationFlowContext>({
          id: fixId,
          run: async (c) => {
            const validation = c.getStepOutput<WaveValidationResult>(validateId);
            if (!validation) {
              throw new Error(
                `${label} recovery triggered but no validation result found for step ${validateId}. ` +
                `This is a runtime bug — the convergence loop conditional should only fire after validation completes.`,
              );
            }
            return recoverWaveValidationFailure(
              c.context, index, tasks, validation, c.signal,
            );
          },
        })],
      }),
    ],
    until: (c) => {
      const result = c.getStepOutput<WaveValidationResult>(validateId);
      return result?.success === true;
    },
  }));

  nodes.push(step<MigrationFlowContext>({
    id: checkId,
    dependsOn: [convergenceId],
    run: async (c) => {
      const result = c.getStepOutput<WaveValidationResult>(validateId);
      if (result && !result.success) {
        await rollbackScopeCandidate(c.context, targetChangeScope);
        await raiseTerminalExhaustion(c.context, {
          reasonCode: 'wave-convergence-exhausted',
          wave: index,
          check: opts.validationCheck,
          summary: `${label} failed to converge after ${opts.maxConvergenceLabel} iteration(s)`,
        });
      }
    },
  }));

  nodes.push(step<MigrationFlowContext>({
    id: commitId,
    dependsOn: [checkId],
    run: async (c) => {
      c.context.deferGitCommits = false;
      await commitForWave(c.context, index, taskIds);
      await completePhase4Tasks(c.context, tasks);
      await c.context.targetChanges.accept(targetChangeScope);
      c.context.deferGitCommits = true;
      opts.onBarrierRelease(c.context);
      await c.context.progress.appendWaveLifecycle({ wave: index, milestone: 'barrier-released' });
    },
  }));
}

/**
 * Build a wave-barrier nested flow from pre-computed topological waves.
 */
export function buildWaveBarrierFlow(
  ctx: MigrationFlowContext,
  waves: MigrationTask[][],
): FlowDefinition<MigrationFlowContext> {
  const nodes: FlowNode<MigrationFlowContext>[] = [];
  const configuredMaxConvergence = ctx.config.options.waveControl?.maxConvergenceIterations;
  const maxConvergence = resolveLoopMaxIterations(configuredMaxConvergence, 3);
  const maxConvergenceLabel = (configuredMaxConvergence ?? 3) === 0
    ? 'unlimited'
    : String(configuredMaxConvergence ?? 3);
  const gateMode = getQualityGateMode(ctx);

  for (let w = 0; w < waves.length; w++) {
    const waveTasks = waves[w]!;
    const waveTaskIds = waveTasks.map(t => t.id);
    const waveBatches = splitWaveIntoNonOverlappingBatches(waveTasks);

    appendBarrierGroupNodes(nodes, {
      index: w,
      idPrefix: `wave-${w}`,
      label: `Wave ${w}`,
      barrierEnterSuffix: 'barrier-enter',
      validationCheck: 'wave-validation',
      prevDep: w > 0 ? [`wave-${w - 1}-commit`] : undefined,
      targetChangeScope: `phase-4-wave-${w}`,
      tasks: waveTasks,
      batches: waveBatches,
      gateMode,
      maxConvergence,
      maxConvergenceLabel,
      runTests: true,
      onStart: (context) => {
        context.logger.info(`Wave ${w}: migrating ${waveTasks.length} task(s)`);
        if (waveBatches.length > 1) {
          context.logger.info(
            `Wave ${w}: split into ${waveBatches.length} non-overlapping batch(es) to avoid shared target-file edits`,
          );
        }
        context.logger.event({ type: 'wave-started', wave: w, taskIds: waveTaskIds });
      },
      onBarrierEnter: (context) => {
        context.logger.event({ type: 'wave-completed', wave: w, taskIds: waveTaskIds, duration: 0 });
        context.logger.event({ type: 'wave-barrier-entered', wave: w });
      },
      onBarrierRelease: (context) => {
        context.logger.event({ type: 'wave-barrier-released', wave: w, duration: 0 });
      },
    });
  }

  return defineFlow(WAVE_BARRIER_FLOW_ID, nodes);
}
