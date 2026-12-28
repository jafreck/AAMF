import { planDag, task, type DagPlan, type GraphNode } from '@cadre-dev/framework/graph';
import { isAutoOracle } from '../config.ts';
import {
  pathsOverlap,
  SemanticCorrection,
  type Plan,
  type Revision,
  type Stop,
  type Task,
  type Unit,
} from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { sourceManifest, validatePlan } from '../knowledge/index.ts';
import {
  activeGuidanceFor,
  finishAttempt,
  getCheckpoint,
  getRun,
  getTask,
  getUnit,
  loadPlan,
  recordCheckpoint,
  recordEvent,
  savePlan,
  setAttemptCommit,
  setOracleDigest,
  setRunHead,
  setSourceBinding,
  startAttempt,
  syncConfigGuidance,
  syncOracleGuidance,
  updateTask,
  updateUnit,
  type CheckpointRecord,
  type UnitRecord,
} from '../state/store.ts';
import {
  dispatchAttempt,
  mergeWithConflictRecovery,
  retrySemanticPlan,
  toTaskRef,
  toUnitRef,
  upstreamContractsFor,
} from './dispatch.ts';
import { runGraph, taskSubgraphWeights } from './graph.ts';
import { CommitQueue } from './locks.ts';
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

async function mergeUnitToHead(
  s: Services,
  plan: Plan,
  unit: Unit,
  forkBase: Revision,
  branchTip: Revision,
  priority: number,
  signal: AbortSignal,
): Promise<void> {
  await s.mainQueue.run(async () => {
    signal.throwIfAborted();
    const latestRun = getRun(s.writer.db);
    if (!latestRun?.headCommit) throw new Error(`Missing head commit while merging ${unit.id}`);
    const latestHead = await s.git.resolveCommit(latestRun.headCommit);
    const mergeAttemptId = startAttempt(s.writer, {
      unitId: unit.id,
      kind: 'merge',
      baseCommit: latestHead.commit,
    });
    try {
      const concurrentChanges = latestHead.tree === forkBase.tree
        ? []
        : await s.git.changed(forkBase, latestHead);
      let mergedRev = await mergeWithConflictRecovery(s, {
        base: forkBase,
        ours: latestHead,
        theirs: branchTip,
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

      const upstreamRoots = plan.units
        .filter(candidate => unit.dependsOn.includes(candidate.id))
        .map(candidate => candidate.root);
      const otherUnitRoots = plan.units
        .filter(candidate => candidate.id !== unit.id && !unit.dependsOn.includes(candidate.id) && candidate.root !== '.')
        .map(candidate => candidate.root);
      const concurrentOverlap = concurrentChanges.some(
        file => pathsOverlap(unit.root, file)
          || changedOnMain.includes(file)
          || upstreamRoots.some(root => pathsOverlap(root, file))
          || !otherUnitRoots.some(root => pathsOverlap(root, file)),
      );
      if (concurrentOverlap) {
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

      await s.git.setRef(`${s.git.runPrefix}/head`, mergedRev);
      await s.git.setRef(`${s.git.runPrefix}/checkpoints/unit/${unit.id}`, mergedRev);
      setRunHead(s.writer, mergedRev, 'running');
      finishAttempt(s.writer, mergeAttemptId, {
        status: 'passed',
        resultCommit: mergedRev.commit,
        summary: `Merged unit ${unit.id}`,
      });
      recordCheckpoint(s.writer, { name: `unit:${unit.id}`, stage: 3, revision: mergedRev, unitId: unit.id });
      updateUnit(s.writer, unit.id, {
        status: 'done',
        mergedCommit: mergedRev.tree === latestHead.tree ? null : mergedRev.commit,
        needsReverify: false,
      });
    } catch (error) {
      finishAttempt(s.writer, mergeAttemptId, {
        status: signal.aborted ? 'cancelled' : 'failed',
        diagnostics: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }, signal);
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

  let forkBase: Revision;
  let branchTip: Revision;
  if (state?.baseCommit && state.branchCommit) {
    forkBase = await s.git.resolveCommit(state.baseCommit);
    branchTip = await s.git.resolveCommit(state.branchCommit);
  } else {
    forkBase = headRev;
    branchTip = headRev;
    await s.git.setRef(unitBranchRef, branchTip);
    updateUnit(s.writer, unit.id, { status: 'running', baseCommit: forkBase.commit, branch: branchTip });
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
          unit,
          unitId: unit.id,
          taskId: ctx.taskId ?? null,
          attemptId: ctx.attemptId,
          plan,
          message: ctx.message,
          kind: 'task',
          signal: commitSignal,
        });
        await s.git.setRef(unitBranchRef, branchTip);
        updateUnit(s.writer, unit.id, { branch: branchTip });
        return branchTip;
      }, commitSignal);
    },
  };

  const taskDag = planDag({
    nodes: unit.tasks.map(t => ({ id: t.id, dependsOn: t.dependsOn, weight: t.estimatedLines ?? 1 })),
  });
  const taskById = new Map(unit.tasks.map(t => [t.id, t]));
  const remaining = taskDag.topologicalOrder.filter(taskId => getTask(s.writer.db, taskId)?.status !== 'done');

  try {
    if (remaining.length) {
      updateUnit(s.writer, unit.id, { status: 'running', branch: branchTip });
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
          run: ctx => runTask(s, plan, unit, member, unitBranch, priority, ctx.signal),
        });
      });
      await runGraph(`tasks:${unit.id}`, nodes, s, signal);
    }

    updateUnit(s.writer, unit.id, { status: 'verifying', branch: branchTip });
    const checked = await runCheckAndRepair(
      s,
      {
        scope: 'unit',
        name: `unit:${unit.id}`,
        base: forkBase,
        subject: branchTip,
        plan,
        unit,
        priority: unitPriority,
      },
      signal,
    );
    branchTip = checked.revision;
    await s.git.setRef(unitBranchRef, branchTip);
    updateUnit(s.writer, unit.id, { branch: branchTip });
    if (!checked.passed) {
      throw new Error(`Unit ${unit.id} verification failed`);
    }

    if (s.spec.checks.review === 'unit') {
      updateUnit(s.writer, unit.id, { status: 'reviewing', branch: branchTip });
      const reviewed = await runReviewLoop(
        s,
        {
          scope: 'unit',
          name: `unit:${unit.id}`,
          base: forkBase,
          subject: branchTip,
          plan,
          unit,
          priority: unitPriority,
        },
        signal,
      );
      branchTip = reviewed.revision;
      await s.git.setRef(unitBranchRef, branchTip);
      updateUnit(s.writer, unit.id, { branch: branchTip });
      if (!reviewed.passed) {
        throw new Error(`Unit ${unit.id} review failed`);
      }
    }

    await mergeUnitToHead(s, plan, unit, forkBase, branchTip, unitPriority, signal);
  } catch (error) {
    if (error instanceof MigrationPausedError || error instanceof ReplanRequestedError || signal.aborted) {
      const currentUnit = getUnit(s.writer.db, unit.id);
      if (currentUnit && currentUnit.status !== 'done' && currentUnit.status !== 'paused') {
        updateUnit(s.writer, unit.id, { status: 'paused' });
      }
    } else {
      updateUnit(s.writer, unit.id, { status: 'failed' });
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
    manifest: sourceManifest(s.source) ?? null,
  });
  setRunHead(s.writer, first, 'init');
  recordCheckpoint(s.writer, { name: 'init', stage: 0, revision: first });
}

export async function planMigration(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'plan') && loadPlan(s.writer.db)) return;
  s.onPhase?.('planning', 'Generating migration plan');
  const initCp = getCheckpoint(s.writer.db, 'init');
  if (!initCp) throw new Error('Planning requires init checkpoint');
  const base: Revision = { commit: initCp.commit, tree: initCp.tree };
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  const validator = s.validatePlan ?? validatePlan;

  await retrySemanticPlan(maxAttempts, 'No valid plan produced', signal, async (attempt, previousError) => {
    const { output } = await s.git.checkout(base, cwd => dispatchAttempt(s, {
      kind: 'plan',
      base,
      cwd,
      signal,
      assignment: {
        role: 'planner',
        job: 'plan',
        workId: 'plan',
        attempt,
        architecture: '',
        scope: [],
        guidance: activeGuidanceFor(s.writer.db),
        sourceContext: s.source.overview,
        details: { sourceFiles: s.source.files, entryPoints: s.spec.source.entryPoints },
        previousError,
      },
      validate: candidate => {
        if (candidate.status !== 'pass' || !candidate.plan) return;
        try {
          validator(s.spec, s.source, candidate.plan);
        } catch (error) {
          throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
        }
      },
    }));

    if (output.status !== 'pass' || !output.plan) {
      return { ok: false, error: output.summary || 'Planner returned failed status' };
    }
    const validated = validator(s.spec, s.source, output.plan);
    savePlan(s.writer, validated);
    await s.git.setRef(`${s.git.runPrefix}/checkpoints/plan`, base);
    recordCheckpoint(s.writer, { name: 'plan', stage: 1, revision: base });
    return { ok: true, value: undefined };
  });
}

export async function scaffold(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'skeleton')) return;
  s.onPhase?.('scaffolding', 'Creating compiling target skeleton');
  const plan = loadPlan(s.writer.db);
  if (!plan) throw new Error('Scaffolding requires a plan');
  const planCp = getCheckpoint(s.writer.db, 'plan');
  if (!planCp) throw new Error('Scaffolding requires plan checkpoint');
  let base: Revision = { commit: planCp.commit, tree: planCp.tree };

  const assets = deliverables(s.spec);
  if (assets.length) {
    base = await s.git.checkout(base, async cwd => {
      await copyAssets(s.source, assets, cwd, signal);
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

export async function migrateUnits(s: Services, stop: Stop, signal: AbortSignal): Promise<void> {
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
        weight: u.tasks.reduce((sum, t) => sum + (t.estimatedLines ?? 1), 0),
      })),
    });
    const needed = selectTargetUnits(plan, dag, untilUnit).filter(u => {
      const rec = getUnit(s.writer.db, u.id);
      return rec?.status !== 'done' || rec.needsReverify || !getCheckpoint(s.writer.db, `unit:${u.id}`);
    });
    if (!needed.length) break;

    const remainingIds = new Set(needed.map(u => u.id));
    const failedUnits = new Map<string, string>();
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
            if (
              s.spec.budgets.onExhausted === 'continue'
              && !(error instanceof MigrationPausedError)
              && !(error instanceof TokenBudgetExceededError)
              && !signal.aborted
              && !hasFatalError
              && !passController.signal.aborted
              && !isReplanPassAbort(error, pendingReplan, signal, passController.signal)
            ) {
              updateUnit(s.writer, unit.id, { status: 'failed' });
              failedUnits.set(unit.id, error instanceof Error ? error.message : String(error));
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
      continue;
    }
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
      { scope: 'workspace', name: 'workspace', base: diffBase, subject: headRev, plan },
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

async function prepareOracle(s: Services, stop: Stop, signal: AbortSignal): Promise<CheckpointRecord | null> {
  if (!isAutoOracle(s.spec.target.oracle)) {
    if (stop === 'oracle') {
      throw new Error('--until oracle requires target.oracle.mode = "auto"');
    }
    return null;
  }
  if (!s.ensureOracle) {
    throw new Error('Auto oracle bootstrap service is unavailable');
  }
  const initCp = getCheckpoint(s.writer.db, 'init');
  if (!initCp) throw new Error('Oracle bootstrap requires init checkpoint');
  const initRev: Revision = { commit: initCp.commit, tree: initCp.tree };

  s.onPhase?.('oracle', 'Ensuring certified migration oracle');
  const outcome = await s.ensureOracle(signal);
  if (!outcome) return null;

  setOracleDigest(s.writer, outcome.digest);
  syncOracleGuidance(s.writer, outcome.guidance);
  recordEvent(s.writer.db, {
    sessionId: s.writer.session,
    kind: 'oracle',
    target: outcome.oracleDir,
    detail: { action: outcome.action, ...outcome.summary },
  });
  await s.git.setRef(`${s.git.runPrefix}/checkpoints/oracle`, initRev);
  const cp = recordCheckpoint(s.writer, { name: 'oracle', stage: 0, revision: initRev });

  if (stop === 'oracle') return cp;

  if (
    outcome.action === 'generated'
    && outcome.status === 'partial'
    && s.spec.budgets.onExhausted === 'pause'
  ) {
    const skipped = outcome.unbuiltGroups.map(g => g.id).join(', ');
    throw new MigrationPausedError(
      'oracle',
      null,
      outcome.unbuiltGroups.length,
      `Partial oracle promoted (unbuilt groups: ${skipped}); inspect or refine before resuming`,
    );
  }
  return cp;
}

export async function execute(s: Services, stop: Stop, signal: AbortSignal): Promise<CheckpointRecord> {
  signal.throwIfAborted();
  await initialize(s);
  syncConfigGuidance(s.writer, s.spec.guidance);
  if (stop === 'init') return getCheckpoint(s.writer.db, 'init')!;

  const oracleCp = await prepareOracle(s, stop, signal);
  if (stop === 'oracle') {
    if (!oracleCp) throw new Error('Oracle checkpoint not reached');
    return oracleCp;
  }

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
