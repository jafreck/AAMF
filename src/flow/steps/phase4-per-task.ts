/**
 * Phase 4 per-task execution mode & nested flow builder.
 *
 * Per-task mutation transactions run serially against the shared target
 * working tree so no two independently rollbackable transactions ever
 * mutate the same directory concurrently.
 */

import {
  defineFlow,
  step,
  type FlowDefinition,
  type FlowNode,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { MigrationTask } from '../../agents/types.js';
import { resolveCheckpointFlowId } from '../../core/checkpoint.js';
import { runUnitOracleVerifyWithRecovery } from '../../core/oracle.js';
import { syncTargetModuleTree } from '../../languages/index.js';
import { PHASE } from '../phases.js';
import {
  assertBudgetAvailable,
  assertPhaseSuccess,
  finalizeTaskTransaction,
  findCompletedCompilationUnits,
  rebuildTargetIndexWithScip,
  resolveIndexedTargetFiles,
  runCommand,
  updateTargetIndex,
} from './shared.js';
import {
  completePhase4Tasks,
  extractPhase4FailureSummary,
  isQuarantinablePhase4Error,
  isStubsTask,
  quarantinePhase4Tasks,
  resolveTaskCommand,
  rollbackTaskCandidate,
  runBuildSubstep,
  runFormatSubstep,
  runLintSubstep,
  runMigrateSubstep,
  type MigrateOutput,
  runMinorRepassSubstep,
  runParityGateSubstep,
  runParitySubstep,
  runTestSubstep,
  runTestWriterSubstep,
  runTrackedPhase4TaskSubstep,
} from './phase4-substeps.js';

export const PER_TASK_FLOW_ID = 'phase-4-per-task';

/**
 * Build a per-task nested flow where each task is a serial transaction and
 * validation unit chained in dependency order.
 */
export function buildPerTaskFlow(
  ctx: MigrationFlowContext,
  tasks: MigrationTask[],
): FlowDefinition<MigrationFlowContext> {
  const taskSet = new Set(tasks.map(t => t.id));
  const nodes: FlowNode<MigrationFlowContext>[] = [];
  let previousTaskCompleteId: string | undefined;

  for (const task of tasks) {
    const deps = new Set(task.dependencies.filter(d => taskSet.has(d)).map(d => `${d}/complete`));
    if (previousTaskCompleteId) {
      deps.add(previousTaskCompleteId);
    }

    // 1. Migrate (begins the exclusive task transaction)
    const migrateId = `${task.id}/migrate`;
    nodes.push(step<MigrationFlowContext>({
      id: migrateId,
      dependsOn: deps.size > 0 ? [...deps] : undefined,
      run: (c) => {
        if (c.context.checkpoint.isTaskQuarantined(task.id)) return;
        assertBudgetAvailable(c.context, PHASE.MIGRATION, 'Iterative Migration', `task ${task.id}`);
        return runTrackedPhase4TaskSubstep(c, task, 'migrate', async () => {
          const result = await runMigrateSubstep(c.context, task, c.signal);
          await syncTargetModuleTree(
            c.context.config.target.language,
            c.context.config.target.outputPath,
            c.context.logger,
            undefined, c.context.config.languages,
          );
          return result;
        }, { allTasks: tasks });
      },
    }));
    let lastId = migrateId;

    // 2. Deterministic checks first: format → build → lint
    if (ctx.config.target.formatCommand) {
      const fmtId = `${task.id}/format`;
      nodes.push(step<MigrationFlowContext>({
        id: fmtId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'format', () =>
          runFormatSubstep(c.context, task, c.signal), { allTasks: tasks }),
      }));
      lastId = fmtId;
    }
    if (ctx.config.target.buildCommand || (task.compilationUnit && ctx.config.target.unitBuildCommand)) {
      const buildId = `${task.id}/build`;
      nodes.push(step<MigrationFlowContext>({
        id: buildId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'build', () =>
          runBuildSubstep(c.context, task, c.signal), { allTasks: tasks }),
      }));
      lastId = buildId;
    }
    if (ctx.config.target.lintCommand) {
      const lintId = `${task.id}/lint`;
      nodes.push(step<MigrationFlowContext>({
        id: lintId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'lint', () =>
          runLintSubstep(c.context, task, c.signal), { allTasks: tasks }),
      }));
      lastId = lintId;
    }

    // 3. LLM parity verification (skipped on [stubs] tasks)
    if (!isStubsTask(task)) {
      const parityId = `${task.id}/parity`;
      nodes.push(step<MigrationFlowContext>({
        id: parityId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'parity', () =>
          runParitySubstep(c.context, task, c.signal, undefined, c.getStepOutput<MigrateOutput>(migrateId)?.ownershipBlocker), { allTasks: tasks }),
      }));
      lastId = parityId;

      const parityGateId = `${task.id}/parity-gate`;
      nodes.push(step<MigrationFlowContext>({
        id: parityGateId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'parity-gate', () =>
          runParityGateSubstep(c.context, task, c.signal, true), { allTasks: tasks }),
      }));

      const repassId = `${task.id}/minor-repass`;
      nodes.push(step<MigrationFlowContext>({
        id: repassId,
        dependsOn: [parityGateId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'minor-repass', () =>
          runMinorRepassSubstep(c.context, task, c.signal), { allTasks: tasks }),
      }));
      lastId = repassId;
    }

    // 4. Write unit tests against compiled, parity-verified code
    const testWriterId = `${task.id}/test-writer`;
    nodes.push(step<MigrationFlowContext>({
      id: testWriterId,
      dependsOn: [lastId],
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'test-writer', () =>
        runTestWriterSubstep(c.context, task, c.signal), { allTasks: tasks }),
    }));
    lastId = testWriterId;

    // 5. Execute tests
    if (ctx.config.target.testCommand || (task.compilationUnit && ctx.config.target.unitTestCommand)) {
      const testId = `${task.id}/test`;
      nodes.push(step<MigrationFlowContext>({
        id: testId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'test', () =>
          runTestSubstep(c.context, task, c.signal), { allTasks: tasks }),
      }));
      lastId = testId;
    }

    // 6. Unit milestone oracle (when completing a compilation unit) ->
    //    durably accept -> optionally publish commit -> index accepted diff &
    //    record completion (+ unit-boundary SCIP rebuild) -> release
    const completeId = `${task.id}/complete`;
    nodes.push(step<MigrationFlowContext>({
      id: completeId,
      dependsOn: [lastId],
      run: async (c) => {
        if (c.context.checkpoint.isTaskQuarantined(task.id)) return;
        const scopeId = c.context.targetChanges.scopeForTask(task.id);
        const existingCompleted = new Set(c.context.checkpoint.getState().completedTasks);
        const alreadyFinalized = existingCompleted.has(task.id)
          && !(await c.context.targetChanges.getJournalEntry(scopeId));
        const unitVerifyCommands = c.context.config.oracle?.unitVerifyCommands;
        if (!alreadyFinalized && unitVerifyCommands) {
          const prospectiveCompleted = new Set<string>([...existingCompleted, task.id]);
          const completingUnits = findCompletedCompilationUnits(
            tasks,
            [task],
            prospectiveCompleted,
          );
          const milestoneUnits = completingUnits.filter(unitId => Boolean(unitVerifyCommands[unitId]));
          if (milestoneUnits.length > 0) {
            try {
              for (const unitId of milestoneUnits) {
                const unitTasks = tasks.filter(t => t.compilationUnit === unitId);
                await runUnitOracleVerifyWithRecovery(c.context, unitId, c.signal, {
                  tasks: unitTasks,
                  revalidateAfterFix: async () => {
                    const recheckId = `${task.id}-unit-oracle-${unitId}`;
                    if (c.context.config.target.formatCommand) {
                      const fmt = await runCommand(
                        c.context,
                        'format',
                        c.context.config.target.formatCommand,
                        recheckId,
                        c.signal,
                      );
                      if (!fmt.success) {
                        c.context.logger.warn(
                          `Unit "${unitId}" post-recovery format failed: ${fmt.error ?? 'unknown'}`,
                        );
                      }
                    }
                    const buildCmd = await resolveTaskCommand(c.context, 'build', task);
                    const testCmd = await resolveTaskCommand(c.context, 'test', task);
                    const checks: Array<{ label: 'build' | 'lint' | 'test'; command?: string }> = [
                      { label: 'build', command: buildCmd },
                      { label: 'lint', command: c.context.config.target.lintCommand },
                      { label: 'test', command: testCmd },
                    ];
                    for (const check of checks) {
                      if (!check.command) continue;
                      const res = await runCommand(c.context, check.label, check.command, recheckId, c.signal);
                      if (!res.success) {
                        assertPhaseSuccess({
                          phase: PHASE.MIGRATION,
                          name: 'Iterative Migration',
                          success: false,
                          duration: 0,
                          outputPath: res.logPath,
                          error: `Unit "${unitId}" post-recovery ${check.label} failed: ${res.error ?? 'unknown'}`,
                          stderr: res.rawError,
                        });
                      }
                    }
                  },
                });
              }
            } catch (error) {
              if (isQuarantinablePhase4Error(c.context, error, c.signal)) {
                await rollbackTaskCandidate(c.context, task.id, { preserveFlowCheckpoint: true });
                await quarantinePhase4Tasks(c.context, tasks, [{
                  taskId: task.id,
                  summary: extractPhase4FailureSummary(error),
                }]);
                return;
              }
              await rollbackTaskCandidate(c.context, task.id);
              throw error;
            }
          }
        }
        await finalizeTaskTransaction(
          c.context,
          scopeId,
          task,
          async (accepted) => {
            const indexedFiles = resolveIndexedTargetFiles(
              c.context,
              accepted.changedPaths,
              task.targetFiles,
            );
            await updateTargetIndex(c.context, indexedFiles, `Target index update for ${task.id}`);
            await completePhase4Tasks(c.context, [task]);
            const completedUnits = findCompletedCompilationUnits(
              tasks,
              [task],
              new Set(c.context.checkpoint.getState().completedTasks),
            );
            if (completedUnits.length > 0) {
              await rebuildTargetIndexWithScip(
                c.context,
                `Target index SCIP rebuild after ${task.id} completed unit(s) [${completedUnits.join(', ')}]`,
              );
            }
          },
          {
            executionId: c.executionId,
            flowId: resolveCheckpointFlowId(c),
            ownerPhase: 4,
            subflowKey: 'phase-4',
          },
        );
      },
    }));
    previousTaskCompleteId = completeId;
  }

  return defineFlow(PER_TASK_FLOW_ID, nodes);
}
