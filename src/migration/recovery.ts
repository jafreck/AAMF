import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SemanticCorrection,
  type Accounting,
  type AgentAssignment,
  type AgentResult,
  type Plan,
  type Revision,
  type Unit,
} from '../contracts.ts';
import { applyPlanPatch, sourceRetrieval } from '../knowledge/index.ts';
import { isLockfile, language } from '../languages/index.ts';
import {
  activeGuidanceFor,
  applyPlanUpdate,
  finishAttempt,
  getCheckpoint,
  getRun,
  getUnit,
  listAttempts,
  listCheckpoints,
  listEvents,
  listTasks,
  listUnits,
  loadPlan,
  recordCheckpoint,
  recordEvent,
  resolveSelector,
  setRunHead,
  startAttempt,
  totalTokensUsed,
  transitiveDependents,
  updateTask,
  updateUnit,
} from '../state/store.ts';
import { atomic } from '../state/transaction.ts';
import type { ReplayConflictContext } from '../workspace/index.ts';
import { ReplanBudgetExhaustedError, ReplanRequestedError, TokenBudgetExceededError, type Services } from './services.ts';

const conflictMarkerPattern = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;

export async function dispatchAttempt(
  s: Services,
  params: {
    readonly kind: 'plan' | 'replan' | 'scaffold' | 'task' | 'repair' | 'review' | 'conflict' | 'finalize';
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly base: Revision;
    readonly cwd: string;
    readonly assignment: AgentAssignment;
    readonly priority?: number;
    readonly validate?: (output: AgentResult) => Promise<void> | void;
    readonly signal: AbortSignal;
  },
): Promise<{ readonly attemptId: number; readonly output: AgentResult }> {
  const { signal } = params;
  signal.throwIfAborted();
  const budget = s.spec.budgets.tokenBudget;
  if (budget !== undefined) {
    const used = totalTokensUsed(s.writer.db);
    if (used >= budget) throw new TokenBudgetExceededError(used, budget);
  }
  const attemptId = startAttempt(s.writer, {
    unitId: params.unitId ?? null,
    taskId: params.taskId ?? null,
    kind: params.kind,
    role: params.assignment.role,
    baseCommit: params.base.commit,
  });

  let latestUsage = {};
  const accounting: Accounting = {
    start(model, promptHash) {
      s.writer.db.prepare('UPDATE attempts SET model = ?, prompt_hash = ? WHERE id = ?')
        .run(model, promptHash, attemptId);
      return String(attemptId);
    },
    finish(_id, usage) {
      latestUsage = usage;
    },
  };

  try {
    const output = await s.pool.run(
      params.priority ?? 0,
      () => s.dispatch(
        params.assignment,
        {
          cwd: params.cwd,
          sourceRoot: s.source.root,
          signal,
          retrieval: sourceRetrieval(s.source),
          validateResponse: params.validate,
        },
        accounting,
      ),
      signal,
    );
    finishAttempt(s.writer, attemptId, {
      status: output.status === 'pass' ? 'passed' : 'failed',
      summary: output.summary,
      findings: output.findings,
      usage: latestUsage,
    });
    if (output.replanReason && params.unitId) {
      throw new ReplanRequestedError(params.unitId, output.replanReason);
    }
    return { attemptId, output };
  } catch (error) {
    if (!(error instanceof ReplanRequestedError)) {
      finishAttempt(s.writer, attemptId, {
        status: signal.aborted ? 'cancelled' : 'failed',
        diagnostics: error instanceof Error ? error.message : String(error),
        usage: latestUsage,
      });
    }
    throw error;
  }
}

export async function resolveMergeConflict(
  s: Services,
  params: {
    readonly base: Revision;
    readonly ours: Revision;
    readonly theirs: Revision;
    readonly conflictRevision: Revision;
    readonly conflicts: readonly string[];
    readonly unit?: Unit;
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly plan?: Plan;
    readonly message: string;
    readonly priority?: number;
    readonly signal: AbortSignal;
  },
): Promise<Revision> {
  const adapter = language(s.spec, s.spec.target.language);
  const lockfileOnly = Boolean(s.reconcile) && params.conflicts.every(file => isLockfile(adapter, file));
  if (lockfileOnly && s.reconcile) {
    return s.git.checkout(params.conflictRevision, async cwd => {
      await s.reconcile!(cwd, params.signal);
      const { revision } = await s.git.commitWorktree(cwd, params.ours, params.message, {
        unitId: params.unitId ?? undefined,
        taskId: params.taskId ?? undefined,
        kind: 'conflict',
      });
      return revision;
    });
  }

  const incomingDiff = await s.git.diff(params.base, params.theirs, params.conflicts);
  const currentDiff = await s.git.diff(params.base, params.ours, params.conflicts);
  const guidance = activeGuidanceFor(s.writer.db, params.unitId ?? undefined, params.taskId ?? undefined);

  return s.git.checkout(params.conflictRevision, async cwd => {
    const { attemptId } = await dispatchAttempt(s, {
      kind: 'conflict',
      unitId: params.unitId,
      taskId: params.taskId,
      base: params.conflictRevision,
      cwd,
      priority: params.priority,
      signal: params.signal,
      assignment: {
        role: 'worker',
        job: 'conflict',
        workId: `conflict:${params.message}`,
        attempt: 1,
        architecture: params.plan?.architecture ?? '',
        unit: params.unit
          ? {
              id: params.unit.id,
              root: params.unit.root,
              contract: params.unit.contract,
              packageName: params.unit.packageName,
              dependsOn: params.unit.dependsOn,
            }
          : undefined,
        scope: params.conflicts,
        guidance,
        targetDiff: `--- current (ours) ---\n${currentDiff}\n\n--- incoming (theirs) ---\n${incomingDiff}`,
        details: { conflictedFiles: params.conflicts },
      },
    });
    for (const file of params.conflicts) {
      const content = await readFile(join(cwd, file), 'utf8').catch(() => '');
      if (conflictMarkerPattern.test(content)) {
        throw new Error(`Unresolved merge conflict markers remain in ${file}`);
      }
    }
    const { revision } = await s.git.commitWorktree(cwd, params.ours, params.message, {
      unitId: params.unitId ?? undefined,
      taskId: params.taskId ?? undefined,
      attemptId,
      kind: 'conflict',
    });
    return revision;
  });
}

export async function mergeWithWorkerRecovery(
  s: Services,
  params: {
    readonly base: Revision;
    readonly ours: Revision;
    readonly theirs: Revision;
    readonly unit?: Unit;
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly plan?: Plan;
    readonly message: string;
    readonly kind?: string;
    readonly priority?: number;
    readonly signal: AbortSignal;
  },
): Promise<Revision> {
  const merged = await s.git.merge(params.base, params.ours, params.theirs, params.message, {
    unitId: params.unitId ?? undefined,
    taskId: params.taskId ?? undefined,
    kind: params.kind,
  });
  if (!merged.conflicts.length) return merged.revision;
  return resolveMergeConflict(s, {
    ...params,
    conflictRevision: merged.revision,
    conflicts: merged.conflicts,
  });
}

export interface UndoResult {
  readonly targetKind: 'unit' | 'task';
  readonly unitId: string;
  readonly taskId: string | null;
  readonly invalidatedUnits: readonly string[];
  readonly invalidatedTasks: readonly string[];
  readonly preservedUnits: readonly string[];
  readonly preservedTasks: readonly string[];
  readonly conflictResolved: readonly string[];
  readonly archiveRef: string | null;
  readonly head: Revision;
}

export async function undoTarget(
  s: Services,
  selector: string,
  signal: AbortSignal,
): Promise<UndoResult> {
  signal.throwIfAborted();
  const { db } = s.writer;
  const run = getRun(db);
  if (!run?.headCommit) throw new Error('Run has no recorded head commit');
  const plan = loadPlan(db);
  if (!plan) throw new Error('No plan recorded to undo against');

  const resolved = resolveSelector(db, selector);
  const allUnits = listUnits(db);
  const unitEdges = new Map(allUnits.map(u => [u.id, u.dependsOn]));
  const planUnitById = new Map(plan.units.map(u => [u.id, u]));
  const skeletonCp = getCheckpoint(db, 'skeleton');
  const initCp = getCheckpoint(db, 'init');
  const baseHeadRev = skeletonCp
    ? { commit: skeletonCp.commit, tree: skeletonCp.tree }
    : initCp
      ? { commit: initCp.commit, tree: initCp.tree }
      : await s.git.resolveCommit(run.headCommit);

  const currentHead = await s.git.resolveCommit(run.headCommit);
  const conflictResolved: string[] = [];
  const headRef = `${s.git.runPrefix}/head`;
  let archiveRef: string | null = null;
  let newHead = currentHead;

  const resolveReplayConflict = (ctx: ReplayConflictContext) => {
    const ownerUnitId = ctx.commit.trailers.unitId ?? null;
    const ownerUnit = ownerUnitId ? planUnitById.get(ownerUnitId) : undefined;
    conflictResolved.push(ctx.commit.trailers.taskId ?? ownerUnitId ?? ctx.commit.commit);
    return resolveMergeConflict(s, {
      base: ctx.base,
      ours: ctx.ours,
      theirs: ctx.theirs,
      conflictRevision: ctx.conflictRevision,
      conflicts: ctx.conflicts,
      unit: ownerUnit,
      unitId: ownerUnitId,
      taskId: ctx.commit.trailers.taskId ?? null,
      plan,
      message: ctx.commit.message,
      signal,
    });
  };

  if (resolved.kind === 'unit') {
    const invalidatedSet = transitiveDependents(unitEdges, [resolved.unitId]);
    const invalidatedUnits = allUnits.filter(u => invalidatedSet.has(u.id)).map(u => u.id);
    const preservedUnits = allUnits.filter(u => !invalidatedSet.has(u.id) && u.status === 'done').map(u => u.id);

    const excludedUnitCommits = new Set<string>();
    for (const u of allUnits) {
      if (invalidatedSet.has(u.id) && u.mergedCommit) excludedUnitCommits.add(u.mergedCommit);
    }

    if (excludedUnitCommits.size) {
      archiveRef = `${s.git.runPrefix}/archive/undo-${Date.now()}`;
      await s.git.archiveRef(headRef, archiveRef);
      const replayed = await s.git.replayExcluding(baseHeadRev, currentHead, excludedUnitCommits, resolveReplayConflict);
      newHead = replayed.revision;
      await s.git.setRef(headRef, newHead);

      const replayedByOriginal = new Map(replayed.replayed.map(item => [item.original.commit, item.replayed]));
      const conflictedUnitIds = new Set(
        replayed.conflictResolved.map(c => c.trailers.unitId).filter((u): u is string => Boolean(u)),
      );

      for (const u of allUnits) {
        if (!invalidatedSet.has(u.id) && u.mergedCommit) {
          const nextRev = replayedByOriginal.get(u.mergedCommit);
          if (nextRev) {
            updateUnit(s.writer, u.id, {
              mergedCommit: nextRev.commit,
              branch: nextRev,
              needsReverify: u.needsReverify || conflictedUnitIds.has(u.id),
            });
            recordCheckpoint(s.writer, { name: `unit:${u.id}`, stage: 3, revision: nextRev, unitId: u.id });
            await s.git.setRef(`${s.git.runPrefix}/checkpoints/unit/${u.id}`, nextRev);
          }
        }
      }
    }

    const invalidatedTasks: string[] = [];
    for (const unitId of invalidatedUnits) {
      updateUnit(s.writer, unitId, {
        status: 'pending',
        baseCommit: null,
        branch: null,
        mergedCommit: null,
        needsReverify: false,
        repairAttempts: 0,
        reviewRounds: 0,
      });
      await s.git.deleteRef(`${s.git.runPrefix}/units/${unitId}`);
      await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/unit/${unitId}`);
      for (const task of listTasks(db, unitId)) {
        invalidatedTasks.push(task.id);
        updateTask(s.writer, task.id, { status: 'pending', baseCommit: null, commitSha: null, attempts: 0 });
      }
    }

    atomic(db, () => {
      for (const unitId of invalidatedUnits) {
        db.prepare('DELETE FROM checkpoints WHERE name = ?').run(`unit:${unitId}`);
      }
      db.prepare("DELETE FROM checkpoints WHERE name = 'final'").run();
    });
    await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/final`);
    setRunHead(s.writer, newHead, 'paused');
    recordEvent(db, {
      sessionId: s.writer.session,
      kind: 'undo',
      target: `unit:${resolved.unitId}`,
      fromCommit: currentHead.commit,
      toCommit: newHead.commit,
      archiveRef,
      detail: { invalidatedUnits, invalidatedTasks, preservedUnits, conflictResolved },
    });
    return {
      targetKind: 'unit',
      unitId: resolved.unitId,
      taskId: null,
      invalidatedUnits,
      invalidatedTasks,
      preservedUnits,
      preservedTasks: [],
      conflictResolved,
      archiveRef,
      head: newHead,
    };
  }

  const unit = getUnit(db, resolved.unitId)!;
  const unitTasks = listTasks(db, unit.id);
  const taskEdges = new Map(unitTasks.map(t => [t.id, t.dependsOn]));
  const invalidatedTaskSet = transitiveDependents(taskEdges, [resolved.taskId]);
  const invalidatedTasks = unitTasks.filter(t => invalidatedTaskSet.has(t.id)).map(t => t.id);
  const preservedTasks = unitTasks.filter(t => !invalidatedTaskSet.has(t.id) && t.status === 'done').map(t => t.id);

  const dependentUnits = transitiveDependents(unitEdges, [unit.id]);
  dependentUnits.delete(unit.id);
  const invalidatedUnits = [unit.id, ...allUnits.filter(u => dependentUnits.has(u.id)).map(u => u.id)];
  const preservedUnits = allUnits
    .filter(u => u.id !== unit.id && !dependentUnits.has(u.id) && u.status === 'done')
    .map(u => u.id);

  if (unit.mergedCommit) {
    const excludedHeadCommits = new Set<string>([unit.mergedCommit]);
    for (const depId of dependentUnits) {
      const depUnit = getUnit(db, depId);
      if (depUnit?.mergedCommit) excludedHeadCommits.add(depUnit.mergedCommit);
    }
    archiveRef = `${s.git.runPrefix}/archive/undo-${Date.now()}`;
    await s.git.archiveRef(headRef, archiveRef);
    const replayedHead = await s.git.replayExcluding(baseHeadRev, currentHead, excludedHeadCommits, resolveReplayConflict);
    newHead = replayedHead.revision;
    await s.git.setRef(headRef, newHead);

    const replayedByOrig = new Map(replayedHead.replayed.map(item => [item.original.commit, item.replayed]));
    const conflictedUnits = new Set(
      replayedHead.conflictResolved.map(c => c.trailers.unitId).filter((u): u is string => Boolean(u)),
    );
    for (const u of allUnits) {
      if (u.id !== unit.id && !dependentUnits.has(u.id) && u.mergedCommit) {
        const nextRev = replayedByOrig.get(u.mergedCommit);
        if (nextRev) {
          updateUnit(s.writer, u.id, {
            mergedCommit: nextRev.commit,
            branch: nextRev,
            needsReverify: u.needsReverify || conflictedUnits.has(u.id),
          });
          recordCheckpoint(s.writer, { name: `unit:${u.id}`, stage: 3, revision: nextRev, unitId: u.id });
          await s.git.setRef(`${s.git.runPrefix}/checkpoints/unit/${u.id}`, nextRev);
        }
      }
    }
    for (const depId of dependentUnits) {
      updateUnit(s.writer, depId, {
        status: 'pending',
        baseCommit: null,
        branch: null,
        mergedCommit: null,
        needsReverify: false,
        repairAttempts: 0,
        reviewRounds: 0,
      });
      await s.git.deleteRef(`${s.git.runPrefix}/units/${depId}`);
      await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/unit/${depId}`);
      for (const t of listTasks(db, depId)) {
        updateTask(s.writer, t.id, { status: 'pending', baseCommit: null, commitSha: null, attempts: 0 });
      }
    }
    atomic(db, () => {
      db.prepare('DELETE FROM checkpoints WHERE name = ?').run(`unit:${unit.id}`);
      for (const depId of dependentUnits) db.prepare('DELETE FROM checkpoints WHERE name = ?').run(`unit:${depId}`);
      db.prepare("DELETE FROM checkpoints WHERE name = 'final'").run();
    });
    await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/unit/${unit.id}`);
    await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/final`);
  }

  const unitBranchRef = `${s.git.runPrefix}/units/${unit.id}`;
  const excludedTaskCommits = new Set<string>(
    unitTasks.filter(t => invalidatedTaskSet.has(t.id) && t.commitSha).map(t => t.commitSha!),
  );
  if (unit.baseCommit && unit.branchCommit && excludedTaskCommits.size) {
    const unitBaseRev = await s.git.resolveCommit(unit.baseCommit);
    const unitTipRev = await s.git.resolveCommit(unit.branchCommit);
    const branchArchive = `${s.git.runPrefix}/archive/undo-unit-${unit.id}-${Date.now()}`;
    await s.git.archiveRef(unitBranchRef, branchArchive);
    archiveRef ??= branchArchive;
    const replayedBranch = await s.git.replayExcluding(
      unitBaseRev,
      unitTipRev,
      excludedTaskCommits,
      resolveReplayConflict,
    );
    await s.git.setRef(unitBranchRef, replayedBranch.revision);
    const byOrigTaskCommit = new Map(replayedBranch.replayed.map(item => [item.original.commit, item.replayed.commit]));
    for (const task of unitTasks) {
      if (!invalidatedTaskSet.has(task.id) && task.commitSha) {
        const nextSha = byOrigTaskCommit.get(task.commitSha);
        if (nextSha) updateTask(s.writer, task.id, { commitSha: nextSha });
      }
    }
    updateUnit(s.writer, unit.id, {
      status: preservedTasks.length ? 'running' : 'pending',
      branch: replayedBranch.revision,
      mergedCommit: null,
      repairAttempts: 0,
      reviewRounds: 0,
    });
  } else {
    updateUnit(s.writer, unit.id, {
      status: preservedTasks.length ? 'running' : 'pending',
      mergedCommit: null,
      repairAttempts: 0,
      reviewRounds: 0,
    });
  }

  for (const taskId of invalidatedTasks) {
    updateTask(s.writer, taskId, { status: 'pending', baseCommit: null, commitSha: null, attempts: 0 });
  }
  setRunHead(s.writer, newHead, 'paused');
  recordEvent(db, {
    sessionId: s.writer.session,
    kind: 'undo',
    target: `task:${resolved.taskId}`,
    fromCommit: currentHead.commit,
    toCommit: newHead.commit,
    archiveRef,
    detail: { unitId: unit.id, invalidatedUnits, invalidatedTasks, preservedTasks, conflictResolved },
  });

  return {
    targetKind: 'task',
    unitId: unit.id,
    taskId: resolved.taskId,
    invalidatedUnits,
    invalidatedTasks,
    preservedUnits,
    preservedTasks,
    conflictResolved,
    archiveRef,
    head: newHead,
  };
}

export interface RewindResult {
  readonly target: string;
  readonly fromCommit: string | null;
  readonly toCommit: string;
  readonly archiveRef: string | null;
  readonly discardedCheckpoints: readonly string[];
}

export async function rewindTarget(
  s: Services,
  checkpointName: string,
  signal: AbortSignal,
): Promise<RewindResult> {
  signal.throwIfAborted();
  const { db } = s.writer;
  const target = getCheckpoint(db, checkpointName);
  if (!target) throw new Error(`Unknown checkpoint: ${checkpointName}`);
  const run = getRun(db);
  const headRef = `${s.git.runPrefix}/head`;
  const archiveRef = `${s.git.runPrefix}/archive/rewind-${Date.now()}`;
  const archived = await s.git.archiveRef(headRef, archiveRef);
  const targetRev: Revision = { commit: target.commit, tree: target.tree };
  await s.git.setRef(headRef, targetRev);

  const allCheckpoints = listCheckpoints(db);
  const discarded: string[] = [];
  const kept = new Set<string>();
  for (const cp of allCheckpoints) {
    const keep = cp.stage < target.stage || (cp.stage === target.stage && cp.createdAt <= target.createdAt);
    if (keep) kept.add(cp.name);
    else discarded.push(cp.name);
  }

  atomic(db, () => {
    for (const name of discarded) {
      db.prepare('DELETE FROM checkpoints WHERE name = ?').run(name);
    }
    if (target.stage === 0) {
      db.prepare('DELETE FROM task_deps').run();
      db.prepare('DELETE FROM tasks').run();
      db.prepare('DELETE FROM unit_deps').run();
      db.prepare('DELETE FROM units').run();
      db.prepare("UPDATE runs SET architecture = NULL, skipped_sources_json = '[]' WHERE id = ?").run(s.writer.runId);
    }
  });

  if (target.stage >= 1) {
    for (const unit of listUnits(db)) {
      if (kept.has(`unit:${unit.id}`)) continue;
      updateUnit(s.writer, unit.id, {
        status: 'pending',
        baseCommit: null,
        branch: null,
        mergedCommit: null,
        needsReverify: false,
        repairAttempts: 0,
        reviewRounds: 0,
      });
      await s.git.deleteRef(`${s.git.runPrefix}/units/${unit.id}`);
      for (const task of listTasks(db, unit.id)) {
        updateTask(s.writer, task.id, { status: 'pending', baseCommit: null, commitSha: null, attempts: 0 });
      }
    }
  }
  for (const name of discarded) {
    const refSuffix = name.startsWith('unit:') ? `unit/${name.slice(5)}` : name;
    await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/${refSuffix}`);
  }

  const nextStatus = target.stage === 0 ? 'init' : target.stage === 1 ? 'planned' : 'paused';
  setRunHead(s.writer, targetRev, nextStatus);
  recordEvent(db, {
    sessionId: s.writer.session,
    kind: 'rewind',
    target: checkpointName,
    fromCommit: run?.headCommit ?? null,
    toCommit: target.commit,
    archiveRef: archived ? archiveRef : null,
    detail: { discardedCheckpoints: discarded },
  });
  return {
    target: checkpointName,
    fromCommit: run?.headCommit ?? null,
    toCommit: target.commit,
    archiveRef: archived ? archiveRef : null,
    discardedCheckpoints: discarded,
  };
}

export async function replanUnit(
  s: Services,
  unitId: string,
  reason: string,
  signal: AbortSignal,
): Promise<Plan> {
  signal.throwIfAborted();
  const { db } = s.writer;
  const currentPlan = loadPlan(db);
  if (!currentPlan) throw new Error('Replan requires an existing plan');
  const triggerUnit = currentPlan.units.find(u => u.id === unitId);
  if (!triggerUnit) throw new Error(`Unknown unit to replan: ${unitId}`);

  const replanCount = listEvents(db).filter(e => e.kind === 'replan').length;
  if (replanCount >= s.spec.budgets.maxReplans) {
    throw new ReplanBudgetExhaustedError(s.spec.budgets.maxReplans);
  }

  const run = getRun(db);
  if (!run?.headCommit) throw new Error('Replan requires a head commit');
  const headRev = await s.git.resolveCommit(run.headCommit);
  const doneUnits = new Set(listUnits(db).filter(u => u.status === 'done').map(u => u.id));
  if (doneUnits.has(unitId)) {
    throw new Error(`Unit ${unitId} is already done; undo it before replanning`);
  }

  const files = await s.git.listFiles(headRev);
  const unitStates = listUnits(db).map(u => ({
    id: u.id,
    root: u.root,
    status: u.status,
    dependsOn: u.dependsOn,
  }));
  const guidance = activeGuidanceFor(db, unitId);
  const recentAttempts = listAttempts(db, { unitId }).slice(-5).map(a => ({
    kind: a.kind,
    status: a.status,
    summary: a.summary,
    diagnostics: a.diagnostics,
  }));

  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    try {
      const { output } = await s.git.checkout(headRev, cwd => dispatchAttempt(s, {
        kind: 'replan',
        unitId,
        base: headRev,
        cwd,
        signal,
        assignment: {
          role: 'planner',
          job: 'replan',
          workId: `replan:${unitId}`,
          attempt,
          architecture: currentPlan.architecture,
          unit: {
            id: triggerUnit.id,
            root: triggerUnit.root,
            contract: triggerUnit.contract,
            packageName: triggerUnit.packageName,
            dependsOn: triggerUnit.dependsOn,
          },
          scope: [],
          guidance,
          sourceContext: s.source.overview,
          details: {
            triggerUnit: unitId,
            reason,
            currentPlan,
            unitStates,
            targetFiles: files,
            recentAttempts,
          },
          previousError: lastError,
        },
        validate: candidate => {
          if (candidate.status !== 'pass' || !candidate.planPatch) return;
          try {
            const patched = applyPlanPatch(s.spec, s.source, currentPlan, candidate.planPatch);
            for (const doneId of doneUnits) {
              const prev = currentPlan.units.find(u => u.id === doneId);
              const next = patched.units.find(u => u.id === doneId);
              if (!prev || !next || JSON.stringify(prev) !== JSON.stringify(next)) {
                throw new Error(`Replan cannot remove or modify completed unit ${doneId}`);
              }
            }
          } catch (error) {
            throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
          }
        },
      }));

      if (output.status !== 'pass' || !output.planPatch) {
        lastError = output.summary || 'Replan returned failed status without planPatch';
        continue;
      }

      const nextPlan = applyPlanPatch(s.spec, s.source, currentPlan, output.planPatch);
      applyPlanUpdate(s.writer, nextPlan, doneUnits);
      recordEvent(db, {
        sessionId: s.writer.session,
        kind: 'replan',
        target: unitId,
        fromCommit: headRev.commit,
        toCommit: headRev.commit,
        detail: { reason, addedUnits: output.planPatch.units.map(u => u.id), removedUnits: output.planPatch.removeUnits },
      });
      return nextPlan;
    } catch (error) {
      if (error instanceof SemanticCorrection) {
        lastError = error.message;
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Replan failed for ${unitId}: ${lastError ?? 'exhausted attempts'}`);
}
