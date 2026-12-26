import {
  isDeferredFinding,
  type Issue,
  type Plan,
  type Revision,
  type Task,
  type Unit,
} from '../contracts.ts';
import { taskSelection } from '../policy/context.ts';
import {
  completeStep,
  failStep,
  getTaskState,
  initTaskState,
  pauseStep,
  recordFindings,
  reviewOutOfScopeEdits,
  startStep,
  updateFindingsStatus,
  updateTaskState,
  updateUnitState,
  type OutOfScopeEditRecord,
} from '../state/execution.ts';
import { validateCitationLines } from '../verification/citations.ts';
import { launchStageAgent } from './invocation.ts';
import { recordCapturedSpillovers } from './repair.ts';
import { TaskBudgetPausedError, type Services, type UnitBranch } from './services.ts';

export interface TaskRunResult {
  readonly status: 'done' | 'escalated';
  readonly revision: Revision;
  readonly auditFailures: number;
  readonly openFindings: readonly Issue[];
}

export async function runTask(
  s: Services,
  unit: Unit,
  task: Task,
  plan: Plan,
  unitBranch: UnitBranch,
  priority: number,
  signal: AbortSignal,
): Promise<TaskRunResult> {
  signal.throwIfAborted();
  const existing = getTaskState(s.writer.db, unit.id, task.id, s.writer.generation);
  if (existing?.status === 'done') {
    return {
      status: 'done',
      revision: unitBranch.current(),
      auditFailures: existing.auditFailures,
      openFindings: [],
    };
  }

  const lockOwner = `task:${unit.id}:${task.id}`;
  await s.locks.acquire(lockOwner, task.paths, signal);
  try {
    signal.throwIfAborted();
    const taskBase = unitBranch.current();
    initTaskState(s.writer, unit.id, task.id, taskBase);
    updateTaskState(s.writer, unit.id, task.id, { status: 'running', base: taskBase });

    const maxFailures = s.spec.verification.maxTaskAuditFailures;
    let candidate = taskBase;
    let activeFindings: Issue[] = [];
    const recordedFindingIds: number[] = [];
    const pendingSpillovers: OutOfScopeEditRecord[] = [];
    let auditFailures = 0;

    for (let round = 0; ; round++) {
      signal.throwIfAborted();
      const implStep = startStep(s.writer, {
        stage: 3,
        kind: round === 0 ? 'implement' : 'task-repair',
        name: `task:${task.id}`,
        unitId: unit.id,
        taskId: task.id,
        base: candidate,
      });

      try {
        const implResult = await s.git.checkout(candidate, async cwd => {
          const { output } = await launchStageAgent(s, {
            step: implStep,
            role: 'implementer',
            target: candidate,
            cwd,
            signal,
            scope: task.paths,
            ownedPaths: task.paths,
            findings: activeFindings,
            brief: {
              design: plan,
              unit,
              job: 'task',
              contextScope: { kind: 'unit', unitId: unit.id },
              priority,
              selection: taskSelection(task),
            },
          });
          const captured = await s.git.captureEdits(cwd, candidate, task.paths, `task:${unit.id}:${task.id}`);
          await s.git.pin(captured.revision);
          const recorded = recordCapturedSpillovers(
            s,
            implStep.id,
            { unitId: unit.id, taskId: task.id },
            captured.extra,
            output.outOfScopeEdits,
          );
          completeStep(s.writer, implStep.id, { result: captured.revision, summary: output.summary });
          return { revision: captured.revision, spillovers: recorded };
        });
        candidate = implResult.revision;
        pendingSpillovers.push(...implResult.spillovers);
        updateTaskState(s.writer, unit.id, task.id, { result: candidate });
      } catch (error) {
        failStep(s.writer, implStep.id, String(error), { result: candidate });
        throw error;
      }

      if (unit.tasks.length === 1) {
        const committed = await unitBranch.commit(
          taskBase,
          candidate,
          { unitId: unit.id, taskId: task.id, message: `task:${unit.id}:${task.id}` },
          signal,
        );
        updateTaskState(s.writer, unit.id, task.id, { status: 'done', result: committed, auditFailures });
        return {
          status: 'done',
          revision: committed,
          auditFailures,
          openFindings: [],
        };
      }

      signal.throwIfAborted();
      const auditStep = startStep(s.writer, {
        stage: 3,
        kind: 'task-audit',
        name: `task:${task.id}:audit`,
        unitId: unit.id,
        taskId: task.id,
        base: candidate,
      });

      let auditOutput: Awaited<ReturnType<typeof launchStageAgent>>['output'];
      try {
        const auditPaths = [...new Set([...task.paths, ...pendingSpillovers.map(e => e.path)])];
        const diff = await s.git.diff(taskBase, candidate, auditPaths);
        const evidenceContent = JSON.stringify({
          diff,
          outOfScopeEdits: pendingSpillovers.map(e => ({
            path: e.path,
            justification: e.justification,
          })),
        });
        auditOutput = await s.git.checkout(candidate, async cwd => {
          const { output } = await launchStageAgent(s, {
            step: auditStep,
            role: 'auditor',
            target: candidate,
            cwd,
            signal,
            scope: auditPaths,
            findings: activeFindings,
            brief: {
              design: plan,
              unit,
              job: 'task',
              contextScope: { kind: 'unit', unitId: unit.id },
              priority,
              selection: taskSelection(task),
              evidence: { kind: 'causal', tree: candidate.tree, content: evidenceContent },
            },
            validate: output => validateCitationLines(cwd, output),
          });
          const after = await s.git.snapshot(cwd, candidate, [], `check read-only audit ${task.id}`);
          if (after.tree !== candidate.tree) {
            throw new Error(`Task auditor modified target during ${unit.id}/${task.id}`);
          }
          return output;
        });
      } catch (error) {
        failStep(s.writer, auditStep.id, String(error), { result: candidate });
        throw error;
      }

      if (auditOutput.spilloverReview?.length) {
        reviewOutOfScopeEdits(
          s.writer,
          auditOutput.spilloverReview.map(review => ({
            path: review.path,
            unitId: unit.id,
            taskId: task.id,
            status: review.approved ? 'confirmed' : 'rejected',
            note: review.note ?? null,
          })),
        );
      }

      const deferredFindings = auditOutput.findings.filter(f => isDeferredFinding(f, 3));
      if (deferredFindings.length) {
        recordFindings(
          s.writer,
          auditStep.id,
          { unitId: unit.id, taskId: task.id },
          deferredFindings.map(f => ({
            code: f.id,
            severity: f.severity ?? null,
            category: f.category ?? null,
            repairGroup: f.repairGroup ?? null,
            message: f.message,
            paths: f.paths,
            obligations: f.obligations,
            status: 'deferred',
            deferredToStage: f.deferredToStage ?? null,
          })),
        );
      }

      const actionable: Issue[] = auditOutput.findings.filter(f => !isDeferredFinding(f, 3) && f.severity !== 'info');
      if (auditOutput.status === 'failed' && !actionable.length) {
        actionable.push({
          id: `task-audit-failed-${round + 1}`,
          message: auditOutput.summary || `Task semantic audit failed for ${task.id}`,
          paths: [...task.paths],
          obligations: [...task.obligations],
          severity: 'major',
        });
      }

      if (!actionable.length) {
        if (recordedFindingIds.length) {
          updateFindingsStatus(s.writer, recordedFindingIds, 'confirmed', { resolvedStepId: auditStep.id });
        }
        completeStep(s.writer, auditStep.id, { result: candidate, summary: auditOutput.summary });
        const committed = await unitBranch.commit(
          taskBase,
          candidate,
          { unitId: unit.id, taskId: task.id, message: `task:${unit.id}:${task.id}` },
          signal,
        );
        updateTaskState(s.writer, unit.id, task.id, { status: 'done', result: committed, auditFailures });
        return {
          status: 'done',
          revision: committed,
          auditFailures,
          openFindings: [],
        };
      }

      auditFailures++;
      const inserted = recordFindings(
        s.writer,
        auditStep.id,
        { unitId: unit.id, taskId: task.id },
        actionable.map(f => ({
          code: f.rawId ?? f.id,
          severity: f.severity ?? null,
          category: f.category ?? null,
          repairGroup: f.repairGroup ?? null,
          message: f.message,
          paths: f.paths,
          obligations: f.obligations,
          status: 'open',
        })),
      );
      recordedFindingIds.push(...inserted.map(item => item.id));

      if (auditFailures >= maxFailures) {
        const detail = actionable.map(f => f.message).join('; ');
        if (s.spec.verification.escalationPolicy === 'pause') {
          pauseStep(s.writer, auditStep.id, { result: candidate, summary: auditOutput.summary, error: detail });
          updateTaskState(s.writer, unit.id, task.id, { status: 'paused', result: candidate, auditFailures });
          updateUnitState(s.writer, unit.id, { phase: 'paused' });
          throw new TaskBudgetPausedError(unit.id, task.id, auditFailures, actionable.length, detail);
        }
        completeStep(s.writer, auditStep.id, {
          result: candidate,
          summary: auditOutput.summary,
          outcome: 'escalated',
        });
        const committed = await unitBranch.commit(
          taskBase,
          candidate,
          { unitId: unit.id, taskId: task.id, message: `task:${unit.id}:${task.id}:escalated` },
          signal,
        );
        updateTaskState(s.writer, unit.id, task.id, { status: 'escalated', result: committed, auditFailures });
        return {
          status: 'escalated',
          revision: committed,
          auditFailures,
          openFindings: actionable,
        };
      }

      failStep(s.writer, auditStep.id, auditOutput.summary || 'Task audit reported actionable findings', { result: candidate });
      updateTaskState(s.writer, unit.id, task.id, { result: candidate, auditFailures });
      activeFindings = actionable;
    }
  } finally {
    s.locks.release(lockOwner);
  }
}
