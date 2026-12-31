import { planDag, task, type DagPlan, type GraphNode } from '@cadre-dev/framework/graph';
import {
  pathsOverlap,
  type Plan,
  type Revision,
  type Stop,
  type Task,
  type Unit,
} from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { isBoundSource } from '../knowledge/index.ts';
import { errorMessage } from '../platform.ts';
import {
  activeGuidanceFor,
  finishAttempt,
  getCheckpoint,
  getRun,
  getTask,
  getUnit,
  loadPlan,
  recordCheckpoint,
  setAttemptCommit,
  setRunHead,
  setSourceBinding,
  startAttempt,
  syncConfigGuidance,
  updateTask,
  updateUnit,
  type CheckpointRecord,
  type UnitRecord,
} from '../state/store.ts';
import {
  dispatchAttempt,
  mergeWithConflictRecovery,
  toTaskRef,
  toUnitRef,
  upstreamContractsFor,
} from './dispatch.ts';
import { runGraph, taskSubgraphWeights } from './graph.ts';
import { CommitQueue } from './locks.ts';
import { planMigration, planUnit } from './planning.ts';
import { replanUnit } from './recovery.ts';
import {
  MigrationPausedError,
  ReplanRequestedError,
  TokenBudgetExceededError,
  type Services,
  type UnitBranch,
} from './services.ts';
import { formatAndReconcile, runCheckAndRepair, runReviewLoop } from './verify.ts';

async function runTask(
  s: Services,
  plan: Plan,
  unit: Unit,
  member: Task,
  unitBranch: UnitBranch,
  priority: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const existing = getTask(s.writer.db, member.id);
  if (existing?.status === 'done') return;

  const lockOwner = `task:${unit.id}:${member.id}`;
  await s.locks.acquire(lockOwner, member.paths, signal);
  try {
    signal.throwIfAborted();
    const taskBase = unitBranch.current();
    const guidance = activeGuidanceFor(s.writer.db, unit.id, member.id);
    const sourceContext = await s.source.context(member.sources, member.ranges);
    const upstream = upstreamContractsFor(plan, unit);
    const maxRetries = s.spec.budgets.maxRepairAttempts;
    let attemptNo = existing?.attempts ?? 0;
    let previousError: string | undefined;
    let taskCandidate: Revision | undefined;
    let attemptId: number | undefined;

    for (let round = 0; round <= maxRetries; round++) {
      signal.throwIfAborted();
      attemptNo += 1;
      updateTask(s.writer, member.id, { status: 'running', baseCommit: taskBase.commit, attempts: attemptNo });

      const outcome = await s.git.checkout(taskBase, async cwd => {
        const { attemptId: id, output } = await dispatchAttempt(s, {
          kind: 'task',
          unitId: unit.id,
          taskId: member.id,
          base: taskBase,
          cwd,
          priority,
          signal,
          assignment: {
            role: 'worker',
            job: 'task',
            workId: `task:${member.id}`,
            attempt: attemptNo,
            architecture: plan.architecture,
            unit: toUnitRef(unit),
            upstreamContracts: upstream,
            task: toTaskRef(member),
            scope: member.paths,
            guidance,
            sourceContext,
            previousError,
          },
        });
        if (output.status !== 'pass') {
          return {
            passed: false as const,
            error: output.summary || `Task ${member.id} returned failed status`,
          };
        }
        const { revision } = await s.git.commitWorktree(
          cwd,
          taskBase,
          `task(${unit.id}/${member.id}): ${member.description.split('\n')[0].slice(0, 72)}`,
          { unitId: unit.id, taskId: member.id, attemptId: id, kind: 'task' },
        );
        if (revision.commit !== taskBase.commit) setAttemptCommit(s.writer, id, revision.commit);
        return { passed: true as const, revision, attemptId: id };
      });

      if (outcome.passed) {
        taskCandidate = outcome.revision;
        attemptId = outcome.attemptId;
        break;
      }

      previousError = outcome.error;
      if (round >= maxRetries) {
        if (s.spec.budgets.onExhausted === 'pause') {
          updateTask(s.writer, member.id, { status: 'paused' });
          updateUnit(s.writer, unit.id, { status: 'paused' });
          throw new MigrationPausedError('task', member.id, round, previousError.slice(0, 500));
        }
        updateTask(s.writer, member.id, { status: 'failed' });
        throw new Error(`Task ${member.id} failed after ${round} retries: ${previousError}`);
      }
    }

    if (!taskCandidate || attemptId === undefined) {
      throw new Error(`Task ${member.id} exhausted retries without producing output`);
    }

    let finalCandidate = taskCandidate;
    if (s.spec.checks.review === 'task') {
      const reviewed = await runReviewLoop(
        s,
        {
          scope: 'task',
          name: `task:${member.id}`,
          base: taskBase,
          subject: taskCandidate,
          plan,
          unit,
          task: member,
          priority,
        },
        signal,
      );
      finalCandidate = reviewed.revision;
      if (!reviewed.passed) {
        updateTask(s.writer, member.id, { status: 'failed' });
        throw new Error(
          `Task ${member.id} review failed: ${reviewed.openFindings.map(item => item.message).join('; ')}`,
        );
      }
    }

    const committed = await unitBranch.commit(
      taskBase,
      finalCandidate,
      {
        unitId: unit.id,
        taskId: member.id,
        attemptId,
        message: `task(${unit.id}/${member.id}): ${member.description.split('\n')[0].slice(0, 72)}`,
      },
      signal,
    );
    if (committed && finalCandidate.commit === taskCandidate.commit) {
      setAttemptCommit(s.writer, attemptId, committed.commit);
    }
    updateTask(s.writer, member.id, { status: 'done', commitSha: committed?.commit ?? null });
  } catch (error) {
    if (error instanceof MigrationPausedError || error instanceof ReplanRequestedError || signal.aborted) {
      const currentTask = getTask(s.writer.db, member.id);
      if (currentTask && currentTask.status !== 'done' && currentTask.status !== 'paused') {
        updateTask(s.writer, member.id, { status: 'paused' });
      }
    } else {
      updateTask(s.writer, member.id, { status: 'failed' });
    }
    throw error;
  } finally {
    s.locks.release(lockOwner);
  }
}

async function reverifyUnit(
  s: Services,
  plan: Plan,
  unit: Unit,
  state: UnitRecord,
  priority: number,
  signal: AbortSignal,
): Promise<void> {
  await s.mainQueue.run(async () => {
    signal.throwIfAborted();
    const latestRun = getRun(s.writer.db);
    if (!latestRun?.headCommit) throw new Error(`Missing head commit while reverifying ${unit.id}`);
    const latestHead = await s.git.resolveCommit(latestRun.headCommit);
    const skeletonCp = getCheckpoint(s.writer.db, 'skeleton');
    const initCp = getCheckpoint(s.writer.db, 'init');
    const diffBase = state.baseCommit
      ? await s.git.resolveCommit(state.baseCommit)
      : skeletonCp
        ? { commit: skeletonCp.commit, tree: skeletonCp.tree }
        : initCp
          ? { commit: initCp.commit, tree: initCp.tree }
          : latestHead;
    const checked = await runCheckAndRepair(
      s,
      {
        scope: 'unit',
        name: `reverify:${unit.id}`,
        base: diffBase,
        subject: latestHead,
        plan,
        unit,
        priority,
        pauseMode: 'reverify',
      },
      signal,
    );
    if (!checked.passed) {
      updateUnit(s.writer, unit.id, { status: 'failed' });
      throw new Error(`Unit ${unit.id} reverification failed`);
    }
    const nextHead = checked.revision;
    if (nextHead.commit !== latestHead.commit) {
      await s.git.setRef(`${s.git.runPrefix}/head`, nextHead);
      setRunHead(s.writer, nextHead, 'running');
    }
    await s.git.setRef(`${s.git.runPrefix}/checkpoints/unit/${unit.id}`, nextHead);
    recordCheckpoint(s.writer, { name: `unit:${unit.id}`, stage: 3, revision: nextHead, unitId: unit.id });
    updateUnit(s.writer, unit.id, {
      mergedCommit: nextHead.commit !== latestHead.commit ? nextHead.commit : state.mergedCommit,
      needsReverify: false,
    });
  }, signal);
}

const MAX_OPTIMISTIC_MERGE_RETRIES = 2;

function mergeAttemptErrorStatus(error: unknown, signal: AbortSignal): 'cancelled' | 'paused' | 'failed' {
  if (signal.aborted) return 'cancelled';
  if (error instanceof MigrationPausedError) return 'paused';
  return 'failed';
}

export async function mergeUnitToHead(
  s: Services,
  plan: Plan,
  unit: Unit,
  forkBase: Revision,
  branchTip: Revision,
  priority: number,
  signal: AbortSignal,
): Promise<void> {
  let currentBase = forkBase;
  let currentTip = branchTip;
  const upstreamRoots = plan.units
    .filter(candidate => unit.dependsOn.includes(candidate.id))
    .map(candidate => candidate.root);
  const otherUnitRoots = plan.units
    .filter(candidate => candidate.id !== unit.id && !unit.dependsOn.includes(candidate.id) && candidate.root !== '.')
    .map(candidate => candidate.root);

  const finalizeMergedUnit = async (mergeAttemptId: number, baseHead: Revision, finalRev: Revision) => {
    await s.git.setRef(`${s.git.runPrefix}/head`, finalRev);
    await s.git.setRef(`${s.git.runPrefix}/checkpoints/unit/${unit.id}`, finalRev);
    setRunHead(s.writer, finalRev, 'running');
    recordCheckpoint(s.writer, { name: `unit:${unit.id}`, stage: 3, revision: finalRev, unitId: unit.id });
    updateUnit(s.writer, unit.id, {
      status: 'done',
      mergedCommit: finalRev.tree === baseHead.tree ? null : finalRev.commit,
      needsReverify: false,
    });
    finishAttempt(s.writer, mergeAttemptId, {
      status: 'passed',
      resultCommit: finalRev.commit,
      summary: `Merged unit ${unit.id}`,
    });
  };

  for (let optimisticRetry = 0; ; optimisticRetry++) {
    signal.throwIfAborted();
    const allowOptimistic = optimisticRetry < MAX_OPTIMISTIC_MERGE_RETRIES;
    const pendingPostMerge = await s.mainQueue.run(async () => {
      signal.throwIfAborted();
      const latestRun = getRun(s.writer.db);
      if (!latestRun?.headCommit) throw new Error(`Missing head commit while merging ${unit.id}`);
      const latestHead = await s.git.resolveCommit(latestRun.headCommit);
      const mergeAttemptId = startAttempt(s.writer, {
        unitId: unit.id,
        kind: 'merge',
        baseCommit: latestHead.commit,
      });
      let attemptFinished = false;
      try {
        const concurrentChanges = latestHead.tree === currentBase.tree
          ? []
          : await s.git.changed(currentBase, latestHead);
        let mergedRev = await mergeWithConflictRecovery(s, {
          base: currentBase,
          ours: latestHead,
          theirs: currentTip,
          unit,
          unitId: unit.id,
          plan,
          message: `unit(${unit.id}): merge verified unit`,
          kind: 'merge',
          priority,
          signal,
        });
        const changedOnMain = await s.git.changed(latestHead, mergedRev);
        if (s.reconcile && changedOnMain.length) {
          mergedRev = await formatAndReconcile(s, mergedRev, [], `reconcile:${unit.id}`, signal, unit.id, 'check');
        }

        const concurrentOverlap = concurrentChanges.some(
          file => pathsOverlap(unit.root, file)
            || changedOnMain.includes(file)
            || upstreamRoots.some(root => pathsOverlap(root, file))
            || !otherUnitRoots.some(root => pathsOverlap(root, file)),
        );
        if (concurrentOverlap) {
          if (allowOptimistic) {
            return { mergeAttemptId, latestHead, mergedRev };
          }
          const postMerge = await runCheckAndRepair(
            s,
            {
              scope: 'unit',
              name: `post-merge:${unit.id}`,
              base: latestHead,
              subject: mergedRev,
              plan,
              unit,
              priority,
              pauseMode: 'post-merge',
            },
            signal,
          );
          if (!postMerge.passed) {
            throw new Error(`Post-merge verification failed for unit ${unit.id}`);
          }
          mergedRev = postMerge.revision;
        }

        await finalizeMergedUnit(mergeAttemptId, latestHead, mergedRev);
        attemptFinished = true;
        return null;
      } catch (error) {
        if (!attemptFinished) {
          finishAttempt(s.writer, mergeAttemptId, {
            status: mergeAttemptErrorStatus(error, signal),
            diagnostics: errorMessage(error),
          });
        }
        throw error;
      }
    }, signal);

    if (!pendingPostMerge) return;

    let attemptFinished = false;
    try {
      const postMerge = await runCheckAndRepair(
        s,
        {
          scope: 'unit',
          name: `post-merge:${unit.id}`,
          base: pendingPostMerge.latestHead,
          subject: pendingPostMerge.mergedRev,
          plan,
          unit,
          priority,
          pauseMode: 'post-merge',
        },
        signal,
      );
      if (!postMerge.passed) {
        throw new Error(`Post-merge verification failed for unit ${unit.id}`);
      }

      const committed = await s.mainQueue.run(async () => {
        signal.throwIfAborted();
        const latestRun = getRun(s.writer.db);
        if (!latestRun?.headCommit) throw new Error(`Missing head commit while finalizing merge for ${unit.id}`);
        if (latestRun.headCommit !== pendingPostMerge.latestHead.commit) {
          finishAttempt(s.writer, pendingPostMerge.mergeAttemptId, {
            status: 'cancelled',
            summary: `Superseded by concurrent head update while verifying unit ${unit.id}`,
          });
          attemptFinished = true;
          return false;
        }
        await finalizeMergedUnit(pendingPostMerge.mergeAttemptId, pendingPostMerge.latestHead, postMerge.revision);
        attemptFinished = true;
        return true;
      }, signal);

      if (committed) return;
      currentBase = pendingPostMerge.latestHead;
      currentTip = postMerge.revision;
    } catch (error) {
      if (!attemptFinished) {
        finishAttempt(s.writer, pendingPostMerge.mergeAttemptId, {
          status: mergeAttemptErrorStatus(error, signal),
          diagnostics: errorMessage(error),
        });
      }
      throw error;
    }
  }
}

async function runUnit(
  s: Services,
  plan: Plan,
  unit: Unit,
  unitDag: DagPlan,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const state = getUnit(s.writer.db, unit.id);
  if (state?.status === 'done' && !state.needsReverify && getCheckpoint(s.writer.db, `unit:${unit.id}`)) return;

  const unitNode = unitDag.nodes.get(unit.id)!;
  const unitPriority = unitNode.criticalPathTail;

  if (state?.status === 'done' && state.needsReverify) {
    await reverifyUnit(s, plan, unit, state, unitPriority, signal);
    return;
  }

  const run = getRun(s.writer.db);
  if (!run?.headCommit) throw new Error(`Unit ${unit.id} requires a head commit`);
  const headRev = await s.git.resolveCommit(run.headCommit);
  const unitBranchRef = `${s.git.runPrefix}/units/${unit.id}`;

  let activeUnit = unit;
  try {
    if (!activeUnit.tasks.length) {
      updateUnit(s.writer, activeUnit.id, { status: 'running' });
      activeUnit = await planUnit(s, plan, activeUnit, headRev, unitPriority, signal);
    }

    const latestRun = getRun(s.writer.db);
    const branchHeadRev = latestRun?.headCommit ? await s.git.resolveCommit(latestRun.headCommit) : headRev;
    let forkBase: Revision;
    let branchTip: Revision;
    if (state?.baseCommit && state.branchCommit) {
      forkBase = await s.git.resolveCommit(state.baseCommit);
      branchTip = await s.git.resolveCommit(state.branchCommit);
    } else {
      forkBase = branchHeadRev;
      branchTip = branchHeadRev;
      await s.git.setRef(unitBranchRef, branchTip);
      updateUnit(s.writer, activeUnit.id, { status: 'running', baseCommit: forkBase.commit, branch: branchTip });
    }

    const branchQueue = new CommitQueue();
    const unitBranch: UnitBranch = {
      current: () => branchTip,
      commit(base, delta, ctx, commitSignal) {
        return branchQueue.run(async () => {
          if (delta.tree === base.tree) return null;
          branchTip = await mergeWithConflictRecovery(s, {
            base,
            ours: branchTip,
            theirs: delta,
            unit: activeUnit,
            unitId: activeUnit.id,
            taskId: ctx.taskId ?? null,
            attemptId: ctx.attemptId,
            plan,
            message: ctx.message,
            kind: 'task',
            signal: commitSignal,
          });
          await s.git.setRef(unitBranchRef, branchTip);
          updateUnit(s.writer, activeUnit.id, { branch: branchTip });
          return branchTip;
        }, commitSignal);
      },
    };

    const taskDag = planDag({
      nodes: activeUnit.tasks.map(t => ({ id: t.id, dependsOn: t.dependsOn, weight: t.estimatedLines ?? 1 })),
    });
    const taskById = new Map(activeUnit.tasks.map(t => [t.id, t]));
    const remaining = taskDag.topologicalOrder.filter(taskId => getTask(s.writer.db, taskId)?.status !== 'done');

    if (remaining.length) {
      updateUnit(s.writer, activeUnit.id, { status: 'running', branch: branchTip });
      const remainingSet = new Set(remaining);
      const downstreamUnitTail = Math.max(0, unitNode.criticalPathTail - unitNode.weight);
      const taskWeights = taskSubgraphWeights(
        remaining.map(taskId => ({
          id: taskId,
          dependsOn: taskById.get(taskId)!.dependsOn,
          weight: taskDag.nodes.get(taskId)!.weight,
        })),
        downstreamUnitTail,
      );
      const nodes: GraphNode<Services>[] = remaining.map(taskId => {
        const member = taskById.get(taskId)!;
        const taskNode = taskDag.nodes.get(taskId)!;
        const priority = downstreamUnitTail + taskNode.criticalPathTail;
        return task<Services>({
          id: taskId,
          lane: 'task',
          dependsOn: member.dependsOn.filter(dep => remainingSet.has(dep)),
          weight: taskWeights.get(taskId)!,
          run: ctx => runTask(s, plan, activeUnit, member, unitBranch, priority, ctx.signal),
        });
      });
      await runGraph(`tasks:${activeUnit.id}`, nodes, s, signal);
    }

    updateUnit(s.writer, activeUnit.id, { status: 'verifying', branch: branchTip });
    const checked = await runCheckAndRepair(
      s,
      {
        scope: 'unit',
        name: `unit:${activeUnit.id}`,
        base: forkBase,
        subject: branchTip,
        plan,
        unit: activeUnit,
        priority: unitPriority,
      },
      signal,
    );
    branchTip = checked.revision;
    await s.git.setRef(unitBranchRef, branchTip);
    updateUnit(s.writer, activeUnit.id, { branch: branchTip });
    if (!checked.passed) {
      throw new Error(`Unit ${activeUnit.id} verification failed`);
    }

    if (s.spec.checks.review === 'unit') {
      updateUnit(s.writer, activeUnit.id, { status: 'reviewing', branch: branchTip });
      const reviewed = await runReviewLoop(
        s,
        {
          scope: 'unit',
          name: `unit:${activeUnit.id}`,
          base: forkBase,
          subject: branchTip,
          plan,
          unit: activeUnit,
          priority: unitPriority,
        },
        signal,
      );
      branchTip = reviewed.revision;
      await s.git.setRef(unitBranchRef, branchTip);
      updateUnit(s.writer, activeUnit.id, { branch: branchTip });
      if (!reviewed.passed) {
        throw new Error(`Unit ${activeUnit.id} review failed`);
      }
    }

    await mergeUnitToHead(s, plan, activeUnit, forkBase, branchTip, unitPriority, signal);
  } catch (error) {
    if (error instanceof MigrationPausedError || error instanceof ReplanRequestedError || signal.aborted) {
      const currentUnit = getUnit(s.writer.db, activeUnit.id);
      if (currentUnit && currentUnit.status !== 'done' && currentUnit.status !== 'paused') {
        updateUnit(s.writer, activeUnit.id, { status: 'paused' });
      }
    } else {
      updateUnit(s.writer, activeUnit.id, { status: 'failed' });
    }
    throw error;
  }
}

export async function initialize(s: Services): Promise<void> {
  if (getCheckpoint(s.writer.db, 'init')) return;
  s.onPhase?.('indexing', 'Capturing initial target revision');
  const first = await s.git.initial();
  await s.git.setRef(`${s.git.runPrefix}/head`, first);
  await s.git.setRef(`${s.git.runPrefix}/checkpoints/init`, first);
  setSourceBinding(s.writer, {
    fingerprint: s.source.fingerprint,
    manifest: isBoundSource(s.source) ? s.source.manifest : null,
  });
  setRunHead(s.writer, first, 'init');
  recordCheckpoint(s.writer, { name: 'init', stage: 0, revision: first });
}

export async function scaffold(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'skeleton')) return;
  s.onPhase?.('scaffolding', 'Creating compiling target skeleton');
  const plan = loadPlan(s.writer.db);
  if (!plan) throw new Error('Scaffolding requires a plan');
  const planCp = getCheckpoint(s.writer.db, 'plan');
  if (!planCp) throw new Error('Scaffolding requires plan checkpoint');
  let base: Revision = { commit: planCp.commit, tree: planCp.tree };

  const boundSource = isBoundSource(s.source) ? s.source : undefined;
  const assets = deliverables(s.spec, boundSource?.assetFiles);
  if (assets.length) {
    if (!boundSource) throw new Error('Deliverable assets require a bound source snapshot');
    base = await s.git.checkout(base, async cwd => {
      await copyAssets((file, sig) => boundSource.readFile(file, sig), assets, cwd, signal);
      const { revision } = await s.git.commitWorktree(cwd, base, 'scaffold:deliverables', { kind: 'scaffold' });
      return revision;
    });
  }

  const guidance = activeGuidanceFor(s.writer.db);
  const scaffolded = await s.git.checkout(base, async cwd => {
    const { attemptId, output } = await dispatchAttempt(s, {
      kind: 'scaffold',
      base,
      cwd,
      signal,
      assignment: {
        role: 'worker',
        job: 'scaffold',
        workId: 'skeleton',
        attempt: 1,
        architecture: plan.architecture,
        scope: ['.'],
        guidance,
        details: {
          units: plan.units.map(u => ({
            id: u.id,
            root: u.root,
            packageName: u.packageName,
            contract: u.contract,
            dependsOn: u.dependsOn,
            paths: u.tasks.flatMap(t => t.paths),
          })),
        },
      },
    });
    if (output.status !== 'pass') {
      throw new Error(`Scaffold failed: ${output.summary}`);
    }
    const { revision } = await s.git.commitWorktree(cwd, base, 'scaffold:skeleton', { attemptId, kind: 'scaffold' });
    if (revision.commit !== base.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
    return revision;
  });

  const verified = await runCheckAndRepair(
    s,
    { scope: 'scaffold', name: 'skeleton', base, subject: scaffolded, plan },
    signal,
  );
  if (!verified.passed) {
    throw new Error('Scaffold build verification failed');
  }
  await s.git.setRef(`${s.git.runPrefix}/head`, verified.revision);
  await s.git.setRef(`${s.git.runPrefix}/checkpoints/skeleton`, verified.revision);
  setRunHead(s.writer, verified.revision, 'scaffolded');
  recordCheckpoint(s.writer, { name: 'skeleton', stage: 2, revision: verified.revision });
}

function selectTargetUnits(plan: Plan, dag: DagPlan, untilUnit?: string): Unit[] {
  const byId = new Map(plan.units.map(u => [u.id, u]));
  if (!untilUnit) return dag.topologicalOrder.map(id => byId.get(id)!);
  if (!byId.has(untilUnit)) throw new Error(`Unknown stop unit: ${untilUnit}`);
  return dag.topologicalOrder
    .filter(id => id === untilUnit || dag.nodes.get(id)?.downstreamIds.includes(untilUnit))
    .map(id => byId.get(id)!);
}

function isReplanPassAbort(
  error: unknown,
  replanReason: ReplanRequestedError | undefined,
  outerSignal: AbortSignal,
  passSignal: AbortSignal,
): boolean {
  if (outerSignal.aborted || !replanReason || !passSignal.aborted) return false;
  if (error === replanReason || error instanceof ReplanRequestedError) return true;
  if (error instanceof Error) {
    if (error.cause === replanReason || error.cause instanceof ReplanRequestedError) return true;
    if (error.name === 'AbortError') return true;
  }
  return false;
}

async function migrateUnits(s: Services, stop: Stop, signal: AbortSignal): Promise<void> {
  s.onPhase?.('executing', 'Migrating units');
  const untilUnit = stop.startsWith('unit:') ? stop.slice(5) : undefined;

  for (;;) {
    signal.throwIfAborted();
    const plan = loadPlan(s.writer.db);
    if (!plan) throw new Error('Unit migration requires a plan');
    const dag = planDag({
      nodes: plan.units.map(u => ({
        id: u.id,
        dependsOn: u.dependsOn,
        weight: u.tasks.length
          ? u.tasks.reduce((sum, t) => sum + (t.estimatedLines ?? 1), 0)
          : Math.max(1, u.sourceLines ?? 1),
      })),
    });
    const needed = selectTargetUnits(plan, dag, untilUnit).filter(u => {
      const rec = getUnit(s.writer.db, u.id);
      return rec?.status !== 'done' || rec.needsReverify || !getCheckpoint(s.writer.db, `unit:${u.id}`);
    });
    if (!needed.length) break;

    const remainingIds = new Set(needed.map(u => u.id));
    const failedUnits = new Map<string, string>();
    let pendingPause: MigrationPausedError | undefined;
    let pendingReplan: ReplanRequestedError | undefined;
    let hasFatalError = false;
    let fatalError: unknown;
    const passController = new AbortController();
    const onAbort = () => passController.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const nodes: GraphNode<Services>[] = needed.map(unit => task<Services>({
        id: unit.id,
        lane: 'unit',
        dependsOn: unit.dependsOn.filter(dep => remainingIds.has(dep)),
        weight: dag.nodes.get(unit.id)!.weight,
        run: async ctx => {
          if (pendingPause) return;
          const failedDeps = unit.dependsOn.filter(
            dep => failedUnits.has(dep) || getUnit(s.writer.db, dep)?.status === 'failed',
          );
          if (failedDeps.length) {
            const reason = `blocked by failed dependency: ${failedDeps.join(', ')}`;
            failedUnits.set(unit.id, reason);
            updateUnit(s.writer, unit.id, { status: 'failed' });
            return;
          }
          try {
            await runUnit(s, plan, unit, dag, ctx.signal);
          } catch (error) {
            if (error instanceof ReplanRequestedError) {
              if (!pendingReplan && !hasFatalError) {
                pendingReplan = error;
                passController.abort(error);
              }
              return;
            }
            if (error instanceof MigrationPausedError) {
              pendingPause ??= error;
              return;
            }
            if (
              s.spec.budgets.onExhausted === 'continue'
              && !(error instanceof TokenBudgetExceededError)
              && !signal.aborted
              && !hasFatalError
              && !passController.signal.aborted
              && !isReplanPassAbort(error, pendingReplan, signal, passController.signal)
            ) {
              updateUnit(s.writer, unit.id, { status: 'failed' });
              failedUnits.set(unit.id, errorMessage(error));
              return;
            }
            if (!isReplanPassAbort(error, pendingReplan, signal, passController.signal) && !hasFatalError) {
              hasFatalError = true;
              fatalError = error;
              passController.abort(error);
            }
            throw error;
          }
        },
      }));
      await runGraph('units', nodes, s, passController.signal);
    } catch (error) {
      signal.throwIfAborted();
      if (hasFatalError) throw fatalError;
      if (!isReplanPassAbort(error, pendingReplan, signal, passController.signal)) throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }

    signal.throwIfAborted();
    if (hasFatalError) throw fatalError;
    if (pendingReplan) {
      await replanUnit(s, pendingReplan.unitId, pendingReplan.reason, signal);
      if (
        pendingPause
        && (
          !pendingPause.targetId
          || getUnit(s.writer.db, pendingPause.targetId)?.status === 'paused'
          || getTask(s.writer.db, pendingPause.targetId)?.status === 'paused'
        )
      ) {
        throw pendingPause;
      }
      continue;
    }
    if (pendingPause) throw pendingPause;
    if (failedUnits.size) {
      const details = [...failedUnits.entries()].map(([unitId, message]) => `${unitId}: ${message}`).join('; ');
      throw new Error(`Migration failed for ${failedUnits.size} unit(s): ${details}`);
    }
  }
}

export async function finalize(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'final')) return;
  s.onPhase?.('finalizing', 'Running full-workspace verification');
  const plan = loadPlan(s.writer.db);
  if (!plan) throw new Error('Finalization requires a plan');
  const run = getRun(s.writer.db);
  if (!run?.headCommit) throw new Error('Finalization requires completed units');
  let headRev = await s.git.resolveCommit(run.headCommit);
  const skeletonCp = getCheckpoint(s.writer.db, 'skeleton');
  const initCp = getCheckpoint(s.writer.db, 'init');
  const diffBase = skeletonCp
    ? { commit: skeletonCp.commit, tree: skeletonCp.tree }
    : initCp
      ? { commit: initCp.commit, tree: initCp.tree }
      : headRev;

  const persistHead = async (rev: Revision) => {
    if (rev.commit === headRev.commit) return;
    await s.git.setRef(`${s.git.runPrefix}/head`, rev);
    setRunHead(s.writer, rev, 'running');
    headRev = rev;
  };

  const workspaceChecked = await runCheckAndRepair(
    s,
    {
      scope: 'workspace',
      name: 'workspace',
      base: diffBase,
      subject: headRev,
      plan,
      includeLint: true,
      includeFormatCheck: true,
      includeOracle: true,
      onRevision: persistHead,
    },
    signal,
  );
  headRev = workspaceChecked.revision;
  if (!workspaceChecked.passed) {
    throw new Error('Workspace verification failed');
  }

  if (s.spec.checks.review !== 'none') {
    const reviewed = await runReviewLoop(
      s,
      {
        scope: 'workspace',
        name: 'workspace',
        base: diffBase,
        subject: headRev,
        plan,
        onRevision: persistHead,
      },
      signal,
    );
    headRev = reviewed.revision;
    if (!reviewed.passed) {
      throw new Error('Workspace review failed');
    }
  }

  await s.git.setRef(`${s.git.runPrefix}/head`, headRev);
  await s.git.setRef(`${s.git.runPrefix}/checkpoints/final`, headRev);
  setRunHead(s.writer, headRev, 'completed');
  recordCheckpoint(s.writer, { name: 'final', stage: 4, revision: headRev });
}

export async function execute(s: Services, stop: Stop, signal: AbortSignal): Promise<CheckpointRecord> {
  signal.throwIfAborted();
  await initialize(s);
  syncConfigGuidance(s.writer, s.spec.guidance);
  if (stop === 'init') return getCheckpoint(s.writer.db, 'init')!;

  await planMigration(s, signal);
  if (stop === 'plan') return getCheckpoint(s.writer.db, 'plan')!;

  await scaffold(s, signal);
  if (stop === 'skeleton') return getCheckpoint(s.writer.db, 'skeleton')!;

  await migrateUnits(s, stop, signal);
  if (stop.startsWith('unit:')) {
    const cp = getCheckpoint(s.writer.db, stop);
    if (!cp) throw new Error(`Unit checkpoint not reached: ${stop}`);
    return cp;
  }

  await finalize(s, signal);
  const finalCp = getCheckpoint(s.writer.db, 'final');
  if (!finalCp) throw new Error('Final checkpoint not reached');
  return finalCp;
}
