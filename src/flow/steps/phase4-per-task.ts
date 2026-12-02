/**
 * Phase 4 per-task execution mode & nested flow builder.
 */

import {
  defineFlow,
  step,
  type FlowDefinition,
  type FlowNode,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { MigrationTask } from '../../agents/types.js';
import { commitForTask, getQualityGateMode } from './shared.js';
import {
  completePhase4Tasks,
  isStubsTask,
  runBuildSubstep,
  runFormatSubstep,
  runLintSubstep,
  runMigrateSubstep,
  runMinorRepassSubstep,
  runParityGateSubstep,
  runParitySubstep,
  runTargetIndexSubstep,
  runTestSubstep,
  runTestWriterSubstep,
  runTrackedPhase4TaskSubstep,
} from './phase4-substeps.js';

export const PER_TASK_FLOW_ID = 'phase-4-per-task';

function computeTargetOverlapPredecessors(tasks: MigrationTask[]): Map<string, string[]> {
  const predecessors = new Map<string, Set<string>>();
  const lastWriterByTarget = new Map<string, string>();

  for (const task of tasks) {
    for (const targetFile of new Set(task.targetFiles)) {
      const previousTaskId = lastWriterByTarget.get(targetFile);
      if (previousTaskId && previousTaskId !== task.id) {
        const deps = predecessors.get(task.id) ?? new Set<string>();
        deps.add(previousTaskId);
        predecessors.set(task.id, deps);
      }
      lastWriterByTarget.set(targetFile, task.id);
    }
  }

  return new Map(
    [...predecessors.entries()].map(([taskId, deps]) => [taskId, [...deps]]),
  );
}

/**
 * Build a per-task nested flow where each task is a sequence of substeps
 * and tasks are ordered by their dependency edges.
 */
export function buildPerTaskFlow(
  ctx: MigrationFlowContext,
  tasks: MigrationTask[],
): FlowDefinition<MigrationFlowContext> {
  const taskSet = new Set(tasks.map(t => t.id));
  const gateMode = getQualityGateMode(ctx);
  const overlapPredecessors = computeTargetOverlapPredecessors(tasks);
  const overlapDependencyCount = [...overlapPredecessors.values()].reduce((sum, deps) => sum + deps.length, 0);

  const nodes: FlowNode<MigrationFlowContext>[] = [];
  const serializeTasks = ctx.config.options.maxParallelAgents <= 1;
  let previousTaskCompleteId: string | undefined;

  if (overlapDependencyCount > 0) {
    ctx.logger.info(
      `Per-task mode: added ${overlapDependencyCount} target-overlap ordering edge(s) across ` +
      `${overlapPredecessors.size} task(s)`,
    );
  }

  for (const task of tasks) {
    const deps = new Set(task.dependencies.filter(d => taskSet.has(d)));
    for (const overlapDep of overlapPredecessors.get(task.id) ?? []) deps.add(overlapDep);
    if (serializeTasks && previousTaskCompleteId) {
      deps.add(previousTaskCompleteId.replace(/\/complete$/, ''));
    }

    // 1. Migrate
    const migrateId = `${task.id}/migrate`;
    nodes.push(step<MigrationFlowContext>({
      id: migrateId,
      dependsOn: deps.size > 0 ? [...deps].map(d => `${d}/complete`) : undefined,
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'migrate', () =>
        runMigrateSubstep(c.context, task, c.signal)),
    }));
    let lastId = migrateId;

    // 2. Deterministic checks first: format → build → lint
    if (ctx.config.target.formatCommand) {
      const fmtId = `${task.id}/format`;
      nodes.push(step<MigrationFlowContext>({
        id: fmtId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'format', () =>
          runFormatSubstep(c.context, task, c.signal)),
      }));
      lastId = fmtId;
    }
    if (ctx.config.target.buildCommand || (task.compilationUnit && ctx.config.target.unitBuildCommand)) {
      const buildId = `${task.id}/build`;
      nodes.push(step<MigrationFlowContext>({
        id: buildId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'build', () =>
          runBuildSubstep(c.context, task, c.signal)),
      }));
      lastId = buildId;
    }
    if (ctx.config.target.lintCommand) {
      const lintId = `${task.id}/lint`;
      nodes.push(step<MigrationFlowContext>({
        id: lintId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'lint', () =>
          runLintSubstep(c.context, task, c.signal)),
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
          runParitySubstep(c.context, task, c.signal)),
      }));
      lastId = parityId;

      if (gateMode !== 'skip') {
        const parityGateId = `${task.id}/parity-gate`;
        nodes.push(step<MigrationFlowContext>({
          id: parityGateId,
          dependsOn: [lastId],
          run: (c) => runTrackedPhase4TaskSubstep(c, task, 'parity-gate', () =>
            runParityGateSubstep(c.context, task, c.signal)),
        }));

        const repassId = `${task.id}/minor-repass`;
        nodes.push(step<MigrationFlowContext>({
          id: repassId,
          dependsOn: [parityGateId],
          run: (c) => runTrackedPhase4TaskSubstep(c, task, 'minor-repass', () =>
            runMinorRepassSubstep(c.context, task, c.signal)),
        }));
        lastId = repassId;
      }
    }

    // 4. Write unit tests against compiled, parity-verified code
    const testWriterId = `${task.id}/test-writer`;
    nodes.push(step<MigrationFlowContext>({
      id: testWriterId,
      dependsOn: [lastId],
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'test-writer', () =>
        runTestWriterSubstep(c.context, task, c.signal)),
    }));
    lastId = testWriterId;

    // 5. Execute tests
    if (ctx.config.target.testCommand || (task.compilationUnit && ctx.config.target.unitTestCommand)) {
      const testId = `${task.id}/test`;
      nodes.push(step<MigrationFlowContext>({
        id: testId,
        dependsOn: [lastId],
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'test', () =>
          runTestSubstep(c.context, task, c.signal)),
      }));
      lastId = testId;
    }

    // 6. Publish to the target index only after every required quality gate.
    const targetIndexId = `${task.id}/target-index`;
    nodes.push(step<MigrationFlowContext>({
      id: targetIndexId,
      dependsOn: [lastId],
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'target-index', () =>
        runTargetIndexSubstep(c.context, task)),
    }));
    lastId = targetIndexId;

    // 7. Completion marker for dependency tracking
    const completeId = `${task.id}/complete`;
    nodes.push(step<MigrationFlowContext>({
      id: completeId,
      dependsOn: [lastId],
      run: async (c) => {
        if (c.context.checkpoint.getState().completedTasks.includes(task.id)) return;
        await commitForTask(c.context, task);
        await completePhase4Tasks(c.context, [task], c.executionPath.join('/'));
        await c.context.targetChanges.accept(c.context.targetChanges.scopeForTask(task.id));
      },
    }));
    previousTaskCompleteId = completeId;
  }

  return defineFlow(PER_TASK_FLOW_ID, nodes);
}
