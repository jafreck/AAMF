import { planDag, step, type DagPlan, type FlowNode } from '@cadre-dev/framework/flow';
import type { Plan, Revision, Stop, Task, Unit } from '../contracts.ts';
import { isSharedPath, language } from '../languages/index.ts';
import { reviewSelection } from '../policy/context.ts';
import {
  activePlan,
  getObject,
  hasCheckpoint,
  latestCheckpoint,
  recordCheckpoint,
} from '../state/checkpoints.ts';
import {
  completeStep,
  failStep,
  getTaskState,
  getUnitState,
  initUnitState,
  listSteps,
  listUnitStates,
  markUnitNeedsReverify,
  startStep,
  updateUnitState,
} from '../state/execution.ts';
import { runGraph } from './graph.ts';
import { launchStageAgent } from './invocation.ts';
import { CommitQueue, pathsOverlap } from './locks.ts';
import { replanUnit } from './planning.ts';
import {
  formatAndReconcile,
  mergeWithSpilloverRecovery,
  recordCapturedSpillovers,
  runParityCycle,
  runVerifyCycle,
} from './repair.ts';
import { ReplanRequestedError, type Services, type UnitBranch } from './services.ts';
import { runTask } from './task-runner.ts';

const taskWeight = (t: Task) => t.estimatedLines ?? 1;

function unitDag(plan: Plan): DagPlan {
  return planDag({
    nodes: plan.units.map(u => ({
      id: u.id,
      dependsOn: u.dependsOn,
      weight: u.tasks.reduce((sum, t) => sum + taskWeight(t), 0),
    })),
  });
}

async function unownedSharedEntries(s: Services, unit: Unit, rev: Revision): Promise<string[]> {
  const pack = language(s.spec, s.spec.target.language);
  const owned = unit.tasks.flatMap(task => task.paths);
  const files = await s.git.entries(rev);
  return [...files.keys()]
    .filter(file =>
      pathsOverlap(unit.root, file)
      && pack.extensions.some(ext => file.endsWith(ext))
      && isSharedPath(pack, unit.root, file)
      && !owned.some(scope => pathsOverlap(scope, file)))
    .sort();
}

async function wireSharedEntries(
  s: Services,
  plan: Plan,
  unit: Unit,
  forkBase: Revision,
  unitBranch: UnitBranch,
  priority: number,
  signal: AbortSignal,
): Promise<void> {
  const tip = unitBranch.current();
  const shared = await unownedSharedEntries(s, unit, tip);
  if (!shared.length) return;
  const changed = await s.git.changed(forkBase, tip);
  if (!changed.length) return;
  const untouchedShared = shared.filter(file => !changed.includes(file));
  if (!untouchedShared.length) return;

  const lockOwner = `wire:${unit.id}`;
  await s.locks.acquire(lockOwner, untouchedShared, signal);
  try {
    const wireBase = unitBranch.current();
    const wireStep = startStep(s.writer, {
      stage: 3,
      kind: 'implement',
      name: `wire:${unit.id}`,
      unitId: unit.id,
      base: wireBase,
    });
    try {
      const captured = await s.git.checkout(wireBase, async cwd => {
        const { output } = await launchStageAgent(s, {
          step: wireStep,
          role: 'implementer',
          target: wireBase,
          cwd,
          signal,
          scope: untouchedShared,
          ownedPaths: untouchedShared,
          brief: {
            design: plan,
            unit,
            job: 'task',
            contextScope: { kind: 'unit', unitId: unit.id },
            priority,
            selection: reviewSelection([unit]),
          },
        });
        const edits = await s.git.captureEdits(cwd, wireBase, untouchedShared, `wire:${unit.id}`);
        await s.git.pin(edits.revision);
        recordCapturedSpillovers(s, wireStep.id, { unitId: unit.id }, edits.extra, output.outOfScopeEdits);
        completeStep(s.writer, wireStep.id, { result: edits.revision, summary: output.summary });
        return edits.revision;
      });
      if (captured.tree !== wireBase.tree) {
        await unitBranch.commit(wireBase, captured, { unitId: unit.id, message: `wire:${unit.id}` }, signal);
      }
    } catch (error) {
      failStep(s.writer, wireStep.id, String(error), { result: wireBase });
      throw error;
    }
  } finally {
    s.locks.release(lockOwner);
  }
}

function transitiveUpstreamIds(plan: Plan, unitId: string): Set<string> {
  const byId = new Map(plan.units.map(u => [u.id, u]));
  const result = new Set<string>();
  const stack = [...(byId.get(unitId)?.dependsOn ?? [])];
  while (stack.length) {
    const dep = stack.pop()!;
    if (result.has(dep)) continue;
    result.add(dep);
    for (const next of byId.get(dep)?.dependsOn ?? []) {
      if (!result.has(next)) stack.push(next);
    }
  }
  return result;
}

function completedBlastRadius(
  plan: Plan,
  dag: DagPlan,
  completedUnitIds: ReadonlySet<string>,
  changedPaths: readonly string[],
  excludeUnitId: string,
): Unit[] {
  const byId = new Map(plan.units.map(u => [u.id, u]));
  const affected = new Set<string>();
  for (const id of completedUnitIds) {
    if (id === excludeUnitId) continue;
    const candidate = byId.get(id);
    if (!candidate) continue;
    if (!changedPaths.some(file => pathsOverlap(candidate.root, file))) continue;
    affected.add(id);
    for (const downstreamId of dag.nodes.get(id)?.downstreamIds ?? []) {
      if (downstreamId !== excludeUnitId && completedUnitIds.has(downstreamId)) {
        affected.add(downstreamId);
      }
    }
  }
  return dag.topologicalOrder
    .filter(id => affected.has(id))
    .map(id => byId.get(id)!);
}

function isUnitDone(s: Services, unitId: string): boolean {
  if (hasCheckpoint(s.writer.db, `unit:${unitId}`, s.writer.generation)) return true;
  const state = getUnitState(s.writer.db, unitId, s.writer.generation);
  return state?.phase === 'done' && state.mergedOid !== null;
}

async function runUnit(
  s: Services,
  plan: Plan,
  unit: Unit,
  dag: DagPlan,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (isUnitDone(s, unit.id)) return;

  const { db } = s.writer;
  const gen = s.writer.generation;
  const unitNode = dag.nodes.get(unit.id)!;
  const unitPriority = -unitNode.criticalPathTail;

  const headCp = latestCheckpoint(db, gen);
  if (!headCp) throw new Error(`Unit ${unit.id} requires an active checkpoint`);
  const headRev: Revision = { commit: headCp.commit, tree: headCp.tree };

  const existing = getUnitState(db, unit.id, gen);
  let forkBase: Revision;
  let branchTip: Revision;
  if (existing && existing.phase !== 'pending' && existing.baseOid && existing.currentOid) {
    forkBase = getObject(db, existing.baseOid) ?? headRev;
    branchTip = getObject(db, existing.currentOid) ?? forkBase;
  } else {
    forkBase = headRev;
    branchTip = headRev;
    if (existing) updateUnitState(s.writer, unit.id, { base: forkBase, current: branchTip });
    else initUnitState(s.writer, unit.id, forkBase);
  }

  const branchQueue = new CommitQueue();
  const unitBranch: UnitBranch = {
    current: () => branchTip,
    commit(base, delta, context, commitSignal) {
      return branchQueue.run(async () => {
        if (delta.tree === base.tree) return branchTip;
        if (branchTip.commit === base.commit && branchTip.tree === base.tree) {
          branchTip = delta;
        } else {
          branchTip = await mergeWithSpilloverRecovery(
            s,
            base,
            delta,
            branchTip,
            {
              stage: 3,
              unitId: unit.id,
              taskId: context.taskId ?? null,
              plan,
              unit,
              message: context.message,
            },
            commitSignal,
          );
        }
        updateUnitState(s.writer, unit.id, { current: branchTip });
        return branchTip;
      }, commitSignal);
    },
  };

  const currentPhase = existing?.phase ?? 'pending';
  const lastUnitStep = currentPhase === 'paused'
    ? listSteps(db, { generation: gen, stage: 3, unitId: unit.id }).at(-1)
    : undefined;
  const pausedInParity = lastUnitStep?.kind === 'parity-audit' || lastUnitStep?.kind === 'parity-repair';
  const taskDag = planDag({
    nodes: unit.tasks.map(t => ({ id: t.id, dependsOn: t.dependsOn, weight: taskWeight(t) })),
  });
  const taskById = new Map(unit.tasks.map(t => [t.id, t]));
  const remainingTasks = taskDag.topologicalOrder.filter(taskId => {
    const state = getTaskState(db, unit.id, taskId, gen);
    return state?.status !== 'done' && state?.status !== 'escalated';
  });

  if (remainingTasks.length || currentPhase === 'pending' || currentPhase === 'tasks') {
    updateUnitState(s.writer, unit.id, { phase: 'tasks', current: branchTip });
    const pendingTaskSet = new Set(remainingTasks);
    const taskNodes: FlowNode<Services>[] = remainingTasks.map(taskId => {
      const task = taskById.get(taskId)!;
      const taskPriority = unitPriority + unitNode.weight - taskDag.nodes.get(taskId)!.criticalPathTail;
      return step<Services>({
        id: taskId,
        dependsOn: task.dependsOn.filter(dep => pendingTaskSet.has(dep)),
        priority: taskPriority,
        run: ctx => runTask(s, unit, task, plan, unitBranch, taskPriority, ctx.signal),
      });
    });
    if (taskNodes.length) {
      await runGraph(`tasks:${unit.id}`, taskNodes, s, signal, true);
    }
    await wireSharedEntries(s, plan, unit, forkBase, unitBranch, unitPriority, signal);
  }

  let verifyPassed = true;
  if (currentPhase !== 'auditing' && !pausedInParity) {
    updateUnitState(s.writer, unit.id, { phase: 'verifying', current: branchTip });
    const verifyResult = await runVerifyCycle(
      s,
      {
        stage: 3,
        scope: 'unit',
        name: `unit:${unit.id}`,
        base: forkBase,
        subject: branchTip,
        plan,
        unit,
        maxRounds: s.spec.verification.maxUnitVerifyRepairs,
        maxParallelRepairs: s.spec.verification.maxParallelRepairs,
        priority: unitPriority,
      },
      signal,
    );
    verifyPassed = verifyResult.passed;
    branchTip = verifyResult.revision;
    updateUnitState(s.writer, unit.id, { current: branchTip });
  }

  updateUnitState(s.writer, unit.id, { phase: 'auditing', current: branchTip });
  const parityResult = await runParityCycle(
    s,
    {
      stage: 3,
      scope: 'unit',
      name: `unit:${unit.id}`,
      base: forkBase,
      subject: branchTip,
      plan,
      unit,
      maxRounds: s.spec.verification.maxUnitParityRounds,
      maxParallelRepairs: s.spec.verification.maxParallelRepairs,
      maxVerifyRepairs: s.spec.verification.maxUnitVerifyRepairs,
      priority: unitPriority,
    },
    signal,
  );
  branchTip = parityResult.revision;
  updateUnitState(s.writer, unit.id, { current: branchTip });

  await s.mainQueue.run(async () => {
    signal.throwIfAborted();
    if (isUnitDone(s, unit.id)) return;
    const latestCp = latestCheckpoint(db, gen);
    if (!latestCp) throw new Error(`Missing main checkpoint during merge of ${unit.id}`);
    const latestRev: Revision = { commit: latestCp.commit, tree: latestCp.tree };
    const mergeStep = startStep(s.writer, {
      stage: 3,
      kind: 'merge',
      name: `merge:${unit.id}`,
      unitId: unit.id,
      base: latestRev,
    });
    try {
      const concurrentChanges = latestRev.tree === forkBase.tree
        ? []
        : await s.git.changed(forkBase, latestRev);
      let mergedRev = await mergeWithSpilloverRecovery(
        s,
        forkBase,
        branchTip,
        latestRev,
        { stage: 3, unitId: unit.id, plan, unit, message: `unit:${unit.id}` },
        signal,
      );
      const changedSinceMain = await s.git.changed(latestRev, mergedRev);
      if (s.reconcile && changedSinceMain.length) {
        mergedRev = await formatAndReconcile(
          s,
          mergedRev,
          changedSinceMain,
          `reconcile:${unit.id}`,
          signal,
          false,
        );
      }
      const unitChangedPaths = await s.git.changed(latestRev, mergedRev);

      const completedUnitIds = new Set(
        listUnitStates(db, gen)
          .filter(u => (u.phase === 'done' || u.phase === 'escalated') && u.unitId !== unit.id)
          .map(u => u.unitId),
      );
      const blastRadius = completedBlastRadius(plan, dag, completedUnitIds, unitChangedPaths, unit.id);
      const preBlastTree = mergedRev.tree;
      for (const affectedUnit of blastRadius) {
        markUnitNeedsReverify(s.writer, affectedUnit.id, true);
        const reverifyResult = await runVerifyCycle(
          s,
          {
            stage: 3,
            scope: 'unit',
            name: `reverify:${affectedUnit.id}`,
            base: latestRev,
            subject: mergedRev,
            plan,
            unit: affectedUnit,
            maxRounds: s.spec.verification.maxUnitVerifyRepairs,
            maxParallelRepairs: s.spec.verification.maxParallelRepairs,
            priority: unitPriority,
          },
          signal,
        );
        mergedRev = reverifyResult.revision;
        markUnitNeedsReverify(s.writer, affectedUnit.id, false);
      }

      const unitById = new Map(plan.units.map(u => [u.id, u]));
      const upstreamRoots = [...transitiveUpstreamIds(plan, unit.id)]
        .map(id => unitById.get(id)?.root)
        .filter((root): root is string => root !== undefined);
      const reverifyMutated = mergedRev.tree !== preBlastTree;
      const concurrentOverlap = concurrentChanges.some(
        file => pathsOverlap(unit.root, file)
          || unitChangedPaths.includes(file)
          || upstreamRoots.some(root => pathsOverlap(root, file)),
      );
      let postMergePassed = true;
      if (concurrentOverlap || reverifyMutated) {
        const postMergeVerify = await runVerifyCycle(
          s,
          {
            stage: 3,
            scope: 'unit',
            name: `post-merge:${unit.id}`,
            base: latestRev,
            subject: mergedRev,
            plan,
            unit,
            maxRounds: s.spec.verification.maxUnitVerifyRepairs,
            maxParallelRepairs: s.spec.verification.maxParallelRepairs,
            priority: unitPriority,
          },
          signal,
        );
        postMergePassed = postMergeVerify.passed;
        mergedRev = postMergeVerify.revision;
      }

      completeStep(s.writer, mergeStep.id, { result: mergedRev, summary: `Merged unit ${unit.id}` });
      recordCheckpoint(s.writer, {
        name: `unit:${unit.id}`,
        stage: 3,
        revision: mergedRev,
        parent: latestCp.id,
        stepId: mergeStep.id,
      });
      updateUnitState(s.writer, unit.id, {
        phase: verifyPassed && parityResult.passed && postMergePassed ? 'done' : 'escalated',
        current: mergedRev,
        merged: mergedRev,
      });
    } catch (error) {
      failStep(s.writer, mergeStep.id, String(error), { result: latestRev });
      throw error;
    }
  }, signal);
}

function selectTargetUnits(plan: Plan, dag: DagPlan, targets: ReadonlySet<string>): Unit[] {
  const byId = new Map(plan.units.map(u => [u.id, u]));
  if (!targets.size) return dag.topologicalOrder.map(id => byId.get(id)!);
  return dag.topologicalOrder
    .filter(id => targets.has(id) || [...targets].some(t => dag.nodes.get(id)?.downstreamIds.includes(t)))
    .map(id => byId.get(id)!);
}

export async function migrateUnits(s: Services, stop: Stop, signal: AbortSignal): Promise<void> {
  const { db } = s.writer;
  const initial = activePlan(db, s.writer.generation);
  if (!initial) throw new Error('Stage 3 requires an active plan');

  const until = stop.startsWith('unit:') ? stop.slice(5) : undefined;
  if (until !== undefined && !initial.plan.units.some(u => u.id === until)) {
    throw new Error(`Unknown stop unit ${until}`);
  }
  const targets = new Set<string>(until ? [until] : []);

  for (;;) {
    signal.throwIfAborted();
    const planRecord = activePlan(db, s.writer.generation);
    if (!planRecord) throw new Error('Missing active plan');
    const dag = unitDag(planRecord.plan);
    const needed = selectTargetUnits(planRecord.plan, dag, targets)
      .filter(unit => !isUnitDone(s, unit.id));
    if (!needed.length) break;

    const remainingIds = new Set(needed.map(u => u.id));
    let pendingReplan: { unit: Unit; reason: string } | undefined;
    const passController = new AbortController();
    const onAbort = () => passController.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const nodes: FlowNode<Services>[] = needed.map(unit => step<Services>({
        id: unit.id,
        dependsOn: unit.dependsOn.filter(dep => remainingIds.has(dep)),
        priority: -dag.nodes.get(unit.id)!.criticalPathTail,
        run: async ctx => {
          try {
            await runUnit(s, planRecord.plan, unit, dag, ctx.signal);
          } catch (error) {
            if (error instanceof ReplanRequestedError && !pendingReplan) {
              pendingReplan = { unit, reason: error.reason };
              passController.abort(error);
              return;
            }
            throw error;
          }
        },
      }));
      await runGraph(`units:r${planRecord.revision}`, nodes, s, passController.signal, true);
    } catch (error) {
      if (!pendingReplan) throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }

    if (pendingReplan) {
      signal.throwIfAborted();
      const replanned = await replanUnit(s, pendingReplan.unit, pendingReplan.reason, signal);
      for (const removed of replanned.patch.removeUnits ?? []) {
        if (!targets.has(removed)) continue;
        targets.delete(removed);
        for (const added of replanned.patch.units) targets.add(added.id);
      }
    }
  }
}
