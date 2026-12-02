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

async function runWaveValidation(
  ctx: MigrationFlowContext,
  wave: number,
  signal: AbortSignal,
): Promise<WaveValidationResult> {
  if (ctx.phase4Snapshot) ctx.phase4Snapshot.waveValidationRuns++;
  const waveTaskId = `wave-${wave}`;
  if (ctx.config.target.formatCommand) {
    const format = await runCommand(
      ctx, 'format', ctx.config.target.formatCommand, waveTaskId, signal,
    );
    if (!format.success) ctx.logger.warn(`Wave ${wave} format failed: ${format.error ?? 'unknown'}`);
  }
  if (ctx.config.target.buildCommand) {
    const build = await runCommand(
      ctx, 'build', ctx.config.target.buildCommand, waveTaskId, signal,
    );
    if (!build.success) return { success: false, failedLabel: 'build', failedCommand: ctx.config.target.buildCommand, failure: build };
  }
  if (ctx.config.target.lintCommand) {
    const lint = await runCommand(
      ctx, 'lint', ctx.config.target.lintCommand, waveTaskId, signal,
    );
    if (!lint.success) return { success: false, failedLabel: 'lint', failedCommand: ctx.config.target.lintCommand, failure: lint };
  }
  if (ctx.config.target.testCommand) {
    const test = await runCommand(
      ctx, 'test', ctx.config.target.testCommand, waveTaskId, signal,
    );
    if (!test.success) return { success: false, failedLabel: 'test', failedCommand: ctx.config.target.testCommand, failure: test };
  }
  return { success: true };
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
    const prevDep = w > 0 ? [`wave-${w - 1}-commit`] : undefined;

    const waveTasksCopy = waveTasks;
    const waveTaskIds = waveTasksCopy.map(t => t.id);
    const targetChangeScope = `phase-4-wave-${w}`;
    const waveBatches = splitWaveIntoNonOverlappingBatches(waveTasksCopy);
    nodes.push(step<MigrationFlowContext>({
      id: `wave-${w}-start`,
      dependsOn: prevDep,
      run: async (c) => {
        await c.context.targetChanges.begin(targetChangeScope, { mode: 'full' });
        if (c.context.phase4Snapshot) c.context.phase4Snapshot.waveCount++;
        c.context.logger.info(`Wave ${w}: migrating ${waveTasksCopy.length} task(s)`);
        if (waveBatches.length > 1) {
          c.context.logger.info(
            `Wave ${w}: split into ${waveBatches.length} non-overlapping batch(es) to avoid shared target-file edits`,
          );
        }
        c.context.logger.event({ type: 'wave-started', wave: w, taskIds: waveTaskIds });
        await c.context.progress.appendWaveLifecycle({ wave: w, milestone: 'started' });
      },
    }));

    // Wave task execution (parallel branches)
    if (waveBatches.length === 1) {
      nodes.push(parallel<MigrationFlowContext>({
        id: `wave-${w}-tasks`,
        dependsOn: [`wave-${w}-start`],
        branches: Object.fromEntries(waveTasksCopy.map(task => [
          task.id,
          buildWaveTaskBranch(task, gateMode),
        ])),
      }));
    } else {
      let batchDependency = `wave-${w}-start`;
      for (let batchIndex = 0; batchIndex < waveBatches.length; batchIndex++) {
        const batch = waveBatches[batchIndex]!;
        const batchId = `wave-${w}-tasks-batch-${batchIndex}`;
        nodes.push(parallel<MigrationFlowContext>({
          id: batchId,
          dependsOn: [batchDependency],
          branches: Object.fromEntries(batch.map(task => [
            task.id,
            buildWaveTaskBranch(task, gateMode),
          ])),
        }));
        batchDependency = batchId;
      }
      nodes.push(step<MigrationFlowContext>({
        id: `wave-${w}-tasks`,
        dependsOn: [batchDependency],
        run: async () => undefined,
      }));
    }

    // Barrier entry marker
    nodes.push(step<MigrationFlowContext>({
      id: `wave-${w}-barrier-enter`,
      dependsOn: [`wave-${w}-tasks`],
      run: async (c) => {
        c.context.logger.event({ type: 'wave-completed', wave: w, taskIds: waveTaskIds, duration: 0 });
        await c.context.progress.appendWaveLifecycle({ wave: w, milestone: 'completed' });
        c.context.logger.event({ type: 'wave-barrier-entered', wave: w });
        await c.context.progress.appendWaveLifecycle({ wave: w, milestone: 'barrier-entered' });
      },
    }));

    // Convergence loop: validate → conditional fix → re-validate
    nodes.push(loop<MigrationFlowContext>({
      id: `wave-${w}-convergence`,
      dependsOn: [`wave-${w}-barrier-enter`],
      maxIterations: maxConvergence,
      do: [
        step<MigrationFlowContext>({
          id: `wave-${w}-validate`,
          run: async (c) => runWaveValidation(c.context, w, c.signal),
        }),
        conditional<MigrationFlowContext>({
          id: `wave-${w}-recovery`,
          when: (c) => {
            const result = c.getStepOutput<WaveValidationResult>(`wave-${w}-validate`);
            return result?.success === false;
          },
          then: [step<MigrationFlowContext>({
            id: `wave-${w}-fix`,
            run: async (c) => {
              const validation = c.getStepOutput<WaveValidationResult>(`wave-${w}-validate`);
              if (!validation) {
                throw new Error(
                  `Wave ${w} recovery triggered but no validation result found for step wave-${w}-validate. ` +
                  `This is a runtime bug — the convergence loop conditional should only fire after validation completes.`,
                );
              }
              return recoverWaveValidationFailure(
                c.context, w, waveTasksCopy, validation, c.signal,
              );
            },
          })],
        }),
      ],
      until: (c) => {
        const result = c.getStepOutput<WaveValidationResult>(`wave-${w}-validate`);
        return result?.success === true;
      },
    }));

    // Convergence check — raise terminal exhaustion if loop didn't converge
    nodes.push(step<MigrationFlowContext>({
      id: `wave-${w}-check`,
      dependsOn: [`wave-${w}-convergence`],
      run: async (c) => {
        const result = c.getStepOutput<WaveValidationResult>(`wave-${w}-validate`);
        if (result && !result.success) {
          await rollbackScopeCandidate(c.context, targetChangeScope);
          await raiseTerminalExhaustion(c.context, {
            reasonCode: 'wave-convergence-exhausted', wave: w, check: 'wave-validation',
            summary: `Wave ${w} failed to converge after ${maxConvergenceLabel} iteration(s)`,
          });
        }
      },
    }));

    // Wave commit + barrier release
    nodes.push(step<MigrationFlowContext>({
      id: `wave-${w}-commit`,
      dependsOn: [`wave-${w}-check`],
      run: async (c) => {
        c.context.deferGitCommits = false;
        await commitForWave(c.context, w, waveTasksCopy.map(t => t.id));
        await completePhase4Tasks(c.context, waveTasksCopy);
        await c.context.targetChanges.accept(targetChangeScope);
        c.context.deferGitCommits = true;
        c.context.logger.event({ type: 'wave-barrier-released', wave: w, duration: 0 });
        await c.context.progress.appendWaveLifecycle({ wave: w, milestone: 'barrier-released' });
      },
    }));
  }

  return defineFlow(WAVE_BARRIER_FLOW_ID, nodes);
}
