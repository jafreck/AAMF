import { randomBytes } from 'node:crypto';
import {
  canonical,
  DomainError,
  type Plan,
  type PlanPatch,
  type Revision,
  type RewindResult,
  type UndoPreview,
  type UndoResult,
} from '../contracts.ts';
import { validatePlan } from '../knowledge/index.ts';
import { mergePlanPatch } from '../knowledge/plan.ts';
import { write } from '../state/schema.ts';
import {
  activeGuidanceFor,
  addGuidance,
  applyPlanUpdate,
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
  resetUnitAndTasks,
  resolveSelector,
  setRunHead,
  transitiveDependents,
  updateTask,
  updateTaskCommitsBatch,
  updateUnit,
  type UnitRecord,
} from '../state/store.ts';
import type { CommitRecord, ReplayConflictContext, ReplayOutcome } from '../workspace/index.ts';
import { createSingleValidator, dispatchAttempt, resolveMergeConflict, retrySemanticPlan, toUnitRef } from './dispatch.ts';
import { listScopedTargetFiles } from './planning.ts';
import { ReplanBudgetExhaustedError, type RecoverySession, type Services, type UndoServices } from './services.ts';

function archiveName(runPrefix: string, label: string): string {
  return `${runPrefix}/archive/${label}-${Date.now()}-${randomBytes(3).toString('hex')}`;
}

async function resetUnitState(
  s: RecoverySession,
  unitId: string,
  options: { readonly deleteCheckpointRef?: boolean } = {},
): Promise<string[]> {
  const resetTaskIds = resetUnitAndTasks(s.writer, unitId);
  await s.git.deleteRef(`${s.git.runPrefix}/units/${unitId}`);
  if (options.deleteCheckpointRef) {
    await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/unit/${unitId}`);
  }
  return resetTaskIds;
}

function remapTaskCommits(
  s: RecoverySession,
  unitId: string,
  oldBaseCommit: string,
  anchorCommit: string,
  replayed: ReplayOutcome['replayed'],
  skipTaskIds?: ReadonlySet<string>,
  branchHistory?: readonly CommitRecord[],
): void {
  const byOrigCommit = new Map(replayed.map(item => [item.original.commit, item.replayed.commit]));
  const baseMap = new Map<string, string>([[oldBaseCommit, anchorCommit]]);
  if (branchHistory) {
    let cursor = anchorCommit;
    for (const entry of branchHistory) {
      const next = byOrigCommit.get(entry.commit);
      if (next) cursor = next;
      baseMap.set(entry.commit, cursor);
    }
  } else {
    for (const [orig, next] of byOrigCommit) baseMap.set(orig, next);
  }
  const batch: { readonly id: string; readonly baseCommit?: string; readonly commitSha?: string }[] = [];
  for (const member of listTasks(s.writer.db, unitId)) {
    if (skipTaskIds?.has(member.id)) continue;
    const nextBase = member.baseCommit ? baseMap.get(member.baseCommit) : undefined;
    const nextSha = member.commitSha ? byOrigCommit.get(member.commitSha) : undefined;
    if (nextBase !== undefined || nextSha !== undefined) {
      batch.push({
        id: member.id,
        ...(nextBase !== undefined ? { baseCommit: nextBase } : {}),
        ...(nextSha !== undefined ? { commitSha: nextSha } : {}),
      });
    }
  }
  updateTaskCommitsBatch(s.writer, batch);
}

export type { RewindResult, UndoPreview, UndoResult };

export function previewUndo(db: Parameters<typeof listUnits>[0], selector: string): UndoPreview {
  const run = getRun(db);
  if (!run?.headCommit) throw new Error('Run has no recorded head commit');
  const resolved = resolveSelector(db, selector);
  const resolvedUnit = getUnit(db, resolved.unitId);
  if (resolvedUnit?.stage === 'oracle') {
    throw new DomainError('bad_request', `Cannot undo oracle suite ${resolved.unitId} via target undo`);
  }
  const allUnits = listUnits(db, 'migration');
  const migrationUnitIds = new Set(allUnits.map(u => u.id));
  const allTasks = listTasks(db).filter(t => migrationUnitIds.has(t.unitId));
  const unitEdges = new Map(allUnits.map(u => [u.id, u.dependsOn]));
  if (resolved.kind === 'unit') {
    const invalidatedSet = transitiveDependents(unitEdges, [resolved.unitId]);
    const invalidatedUnits = allUnits.filter(u => invalidatedSet.has(u.id)).map(u => u.id);
    const invalidatedTasks = invalidatedUnits.flatMap(unitId =>
      allTasks.filter(t => t.unitId === unitId).map(t => t.id),
    );
    const preservedUnits = allUnits.filter(u => !invalidatedSet.has(u.id) && u.status === 'done').map(u => u.id);
    const preservedTasks = allTasks.filter(t => !invalidatedSet.has(t.unitId) && t.status === 'done').map(t => t.id);
    return {
      targetKind: 'unit',
      unitId: resolved.unitId,
      taskId: null,
      invalidatedUnits,
      invalidatedTasks,
      preservedUnits,
      preservedTasks,
    };
  }
  const unitTasks = allTasks.filter(t => t.unitId === resolved.unitId);
  const taskEdges = new Map(unitTasks.map(t => [t.id, t.dependsOn]));
  const invalidatedTaskSet = transitiveDependents(taskEdges, [resolved.taskId]);
  const unitInvalidatedTasks = unitTasks.filter(t => invalidatedTaskSet.has(t.id)).map(t => t.id);
  const impactedUnits = transitiveDependents(unitEdges, [resolved.unitId]);
  const dependentUnits = new Set(impactedUnits);
  dependentUnits.delete(resolved.unitId);
  const invalidatedUnits = [resolved.unitId, ...allUnits.filter(u => dependentUnits.has(u.id)).map(u => u.id)];
  const dependentTasks = allTasks.filter(t => dependentUnits.has(t.unitId)).map(t => t.id);
  const preservedUnits = allUnits.filter(u => !impactedUnits.has(u.id) && u.status === 'done').map(u => u.id);
  const preservedTasks = allTasks
    .filter(t => t.status === 'done' && !invalidatedTaskSet.has(t.id) && !dependentUnits.has(t.unitId))
    .map(t => t.id);
  return {
    targetKind: 'task',
    unitId: resolved.unitId,
    taskId: resolved.taskId,
    invalidatedUnits,
    invalidatedTasks: [...unitInvalidatedTasks, ...dependentTasks],
    preservedUnits,
    preservedTasks,
  };
}

async function replayHeadExcludingUnits(
  s: UndoServices,
  baseHeadRev: Revision,
  currentHead: Revision,
  invalidatedSet: ReadonlySet<string>,
  allUnits: readonly UnitRecord[],
  resolveReplayConflict: (ctx: ReplayConflictContext) => Promise<Revision>,
): Promise<{
  readonly head: Revision;
  readonly archiveRef: string | null;
  readonly headMap: ReadonlyMap<string, Revision>;
}> {
  const headRef = `${s.git.runPrefix}/head`;
  const invalidatedMerged = new Set(
    allUnits.filter(u => invalidatedSet.has(u.id) && u.mergedCommit).map(u => u.mergedCommit!),
  );
  const headHistory = await s.git.listCommits(baseHeadRev.commit, currentHead.commit);
  const excluded = new Set<string>();
  for (const entry of headHistory) {
    if (
      invalidatedMerged.has(entry.commit)
      || entry.trailers.kind === 'finalize'
      || (entry.trailers.unitId && invalidatedSet.has(entry.trailers.unitId))
    ) {
      excluded.add(entry.commit);
    }
  }
  if (!excluded.size) return { head: currentHead, archiveRef: null, headMap: new Map() };

  const archiveRef = archiveName(s.git.runPrefix, 'undo');
  await s.git.archiveRef(headRef, archiveRef);
  const replayed = await s.git.replayExcluding(baseHeadRev, currentHead, excluded, resolveReplayConflict);
  s.markMutated?.();
  await s.git.setRef(headRef, replayed.revision);

  const headMap = new Map<string, Revision>([[baseHeadRev.commit, baseHeadRev]]);
  const replayedByOrig = new Map(replayed.replayed.map(item => [item.original.commit, item.replayed]));
  let cursor = baseHeadRev;
  for (const entry of headHistory) {
    const next = replayedByOrig.get(entry.commit);
    if (next) cursor = next;
    headMap.set(entry.commit, cursor);
  }
  const newHeadAncestors = new Set<string>([
    baseHeadRev.commit,
    ...replayed.replayed.map(item => item.replayed.commit),
  ]);

  const unitById = new Map(allUnits.map(u => [u.id, u]));
  const firstIndexByUnit = new Map<string, number>();
  const latestByUnit = new Map<string, Revision>();
  replayed.replayed.forEach((item, index) => {
    const unitId = item.original.trailers.unitId;
    if (unitId && !invalidatedSet.has(unitId) && unitById.has(unitId)) {
      if (!firstIndexByUnit.has(unitId)) firstIndexByUnit.set(unitId, index);
      latestByUnit.delete(unitId);
      latestByUnit.set(unitId, item.replayed);
    }
  });
  const conflictedUnitIds = new Set(
    replayed.conflictResolved.map(c => c.trailers.unitId).filter((u): u is string => Boolean(u)),
  );
  for (const [unitId, nextRev] of latestByUnit) {
    const unit = unitById.get(unitId)!;
    updateUnit(s.writer, unitId, {
      mergedCommit: nextRev.commit,
      needsReverify: unit.needsReverify || conflictedUnitIds.has(unitId),
    });
    recordCheckpoint(s.writer, { name: `unit:${unitId}`, stage: 4, repo: 'target', revision: nextRev, unitId });
    await s.git.setRef(`${s.git.runPrefix}/checkpoints/unit/${unitId}`, nextRev);
  }

  for (const unit of allUnits) {
    if (invalidatedSet.has(unit.id) || !unit.baseCommit || !unit.branchCommit) continue;
    if (newHeadAncestors.has(unit.baseCommit)) continue;
    const firstIdx = firstIndexByUnit.get(unit.id);
    const anchorRev = headMap.get(unit.baseCommit)
      ?? (firstIdx !== undefined
        ? (firstIdx === 0 ? baseHeadRev : replayed.replayed[firstIdx - 1].replayed)
        : replayed.revision);
    const oldBase = await s.git.resolveCommit(unit.baseCommit);
    const oldTip = await s.git.resolveCommit(unit.branchCommit);
    const rebased = await s.git.replayExcluding(oldBase, oldTip, new Set(), resolveReplayConflict, anchorRev);
    await s.git.setRef(`${s.git.runPrefix}/units/${unit.id}`, rebased.revision);
    const freshUnit = getUnit(s.writer.db, unit.id) ?? unit;
    updateUnit(s.writer, unit.id, {
      baseCommit: anchorRev.commit,
      branch: rebased.revision,
      needsReverify: freshUnit.needsReverify || rebased.conflictResolved.length > 0,
    });
    remapTaskCommits(s, unit.id, unit.baseCommit, anchorRev.commit, rebased.replayed);
  }

  return { head: replayed.revision, archiveRef, headMap };
}

export async function undoTarget(
  s: UndoServices,
  selector: string,
  signal: AbortSignal,
): Promise<UndoResult> {
  signal.throwIfAborted();
  const { db } = s.writer;
  const run = getRun(db);
  if (!run?.headCommit) throw new Error('Run has no recorded head commit');
  const plan = loadPlan(db, 'migration');
  if (!plan) throw new Error('No plan recorded to undo against');

  const resolved = resolveSelector(db, selector);
  const resolvedUnit = getUnit(db, resolved.unitId);
  if (resolvedUnit?.stage === 'oracle') {
    throw new DomainError('bad_request', `Cannot undo oracle suite ${resolved.unitId} via target undo`);
  }
  const allUnits = listUnits(db, 'migration');
  const migrationUnitIds = new Set(allUnits.map(u => u.id));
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
    const preservedTasks = listTasks(db)
      .filter(t => migrationUnitIds.has(t.unitId) && !invalidatedSet.has(t.unitId) && t.status === 'done')
      .map(t => t.id);
    const { head: newHead, archiveRef } = await replayHeadExcludingUnits(
      s,
      baseHeadRev,
      currentHead,
      invalidatedSet,
      allUnits,
      resolveReplayConflict,
    );

    s.markMutated?.();
    const invalidatedTasks: string[] = [];
    for (const unitId of invalidatedUnits) {
      invalidatedTasks.push(...await resetUnitState(s, unitId, { deleteCheckpointRef: true }));
    }

    write(s.writer, tx => {
      for (const unitId of invalidatedUnits) {
        tx.prepare('DELETE FROM checkpoints WHERE name = ?').run(`unit:${unitId}`);
      }
      tx.prepare("DELETE FROM checkpoints WHERE name = 'final'").run();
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
      detail: { invalidatedUnits, invalidatedTasks, preservedUnits, preservedTasks, conflictResolved },
    });
    return {
      targetKind: 'unit',
      unitId: resolved.unitId,
      taskId: null,
      invalidatedUnits,
      invalidatedTasks,
      preservedUnits,
      preservedTasks,
      conflictResolved,
      archiveRef,
      head: newHead,
    };
  }

  const unit = getUnit(db, resolved.unitId)!;
  const unitTasks = listTasks(db, unit.id);
  const taskEdges = new Map(unitTasks.map(t => [t.id, t.dependsOn]));
  const invalidatedTaskSet = transitiveDependents(taskEdges, [resolved.taskId]);
  const unitInvalidatedTasks = unitTasks.filter(t => invalidatedTaskSet.has(t.id)).map(t => t.id);
  const unitPreservedTasks = unitTasks.filter(t => !invalidatedTaskSet.has(t.id) && t.status === 'done').map(t => t.id);

  const impactedUnits = transitiveDependents(unitEdges, [unit.id]);
  const dependentUnits = new Set(impactedUnits);
  dependentUnits.delete(unit.id);
  const invalidatedUnits = [unit.id, ...allUnits.filter(u => dependentUnits.has(u.id)).map(u => u.id)];
  const preservedUnits = allUnits
    .filter(u => !impactedUnits.has(u.id) && u.status === 'done')
    .map(u => u.id);
  const preservedTasks = listTasks(db)
    .filter(t => migrationUnitIds.has(t.unitId) && t.status === 'done' && !invalidatedTaskSet.has(t.id) && !dependentUnits.has(t.unitId))
    .map(t => t.id);

  let { head: newHead, archiveRef, headMap } = await replayHeadExcludingUnits(
    s,
    baseHeadRev,
    currentHead,
    impactedUnits,
    allUnits,
    resolveReplayConflict,
  );

  s.markMutated?.();
  const dependentResetTasks: string[] = [];
  for (const depId of dependentUnits) {
    dependentResetTasks.push(...await resetUnitState(s, depId, { deleteCheckpointRef: true }));
  }
  const invalidatedTasks = [...unitInvalidatedTasks, ...dependentResetTasks];

  write(s.writer, tx => {
    tx.prepare('DELETE FROM checkpoints WHERE name = ?').run(`unit:${unit.id}`);
    for (const depId of dependentUnits) tx.prepare('DELETE FROM checkpoints WHERE name = ?').run(`unit:${depId}`);
    tx.prepare("DELETE FROM checkpoints WHERE name = 'final'").run();
  });
  await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/unit/${unit.id}`);
  await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/final`);

  const unitBranchRef = `${s.git.runPrefix}/units/${unit.id}`;
  if (!unitPreservedTasks.length) {
    await s.git.deleteRef(unitBranchRef);
    updateUnit(s.writer, unit.id, {
      status: 'pending',
      baseCommit: null,
      branch: null,
      mergedCommit: null,
      needsReverify: false,
      repairAttempts: 0,
      reviewRounds: 0,
    });
  } else if (unit.baseCommit && unit.branchCommit) {
    const unitBaseRev = await s.git.resolveCommit(unit.baseCommit);
    const unitTipRev = await s.git.resolveCommit(unit.branchCommit);
    const anchorRev = headMap.get(unit.baseCommit) ?? unitBaseRev;
    const excludedTaskCommits = new Set<string>(
      unitTasks.filter(t => invalidatedTaskSet.has(t.id) && t.commitSha).map(t => t.commitSha!),
    );
    const branchHistory = await s.git.listCommits(unitBaseRev.commit, unitTipRev.commit);
    for (const entry of branchHistory) {
      if (!entry.trailers.taskId || invalidatedTaskSet.has(entry.trailers.taskId)) {
        excludedTaskCommits.add(entry.commit);
      }
    }
    if (excludedTaskCommits.size || anchorRev.commit !== unitBaseRev.commit) {
      const branchArchive = archiveName(s.git.runPrefix, `undo-unit-${unit.id}`);
      await s.git.archiveRef(unitBranchRef, branchArchive);
      archiveRef ??= branchArchive;
      const replayedBranch = await s.git.replayExcluding(
        unitBaseRev,
        unitTipRev,
        excludedTaskCommits,
        resolveReplayConflict,
        anchorRev,
      );
      await s.git.setRef(unitBranchRef, replayedBranch.revision);
      remapTaskCommits(s, unit.id, unit.baseCommit, anchorRev.commit, replayedBranch.replayed, invalidatedTaskSet, branchHistory);
      updateUnit(s.writer, unit.id, {
        status: 'running',
        baseCommit: anchorRev.commit,
        branch: replayedBranch.revision,
        mergedCommit: null,
        needsReverify: false,
        repairAttempts: 0,
        reviewRounds: 0,
      });
    } else {
      updateUnit(s.writer, unit.id, {
        status: 'running',
        mergedCommit: null,
        needsReverify: false,
        repairAttempts: 0,
        reviewRounds: 0,
      });
    }
  } else {
    updateUnit(s.writer, unit.id, {
      status: 'running',
      mergedCommit: null,
      needsReverify: false,
      repairAttempts: 0,
      reviewRounds: 0,
    });
  }

  for (const taskId of unitInvalidatedTasks) {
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
    detail: { unitId: unit.id, invalidatedUnits, invalidatedTasks, preservedUnits, preservedTasks, conflictResolved },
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

export async function rewindTarget(
  s: RecoverySession,
  checkpointName: string,
  signal: AbortSignal,
): Promise<RewindResult> {
  signal.throwIfAborted();
  const { db } = s.writer;
  const target = getCheckpoint(db, checkpointName);
  if (!target) throw new Error(`Unknown checkpoint: ${checkpointName}`);
  if (target.stage >= 5 || checkpointName === 'final') {
    throw new Error('Cannot rewind to final checkpoint');
  }
  const run = getRun(db);
  const headRef = `${s.git.runPrefix}/head`;
  const archiveRef = archiveName(s.git.runPrefix, 'rewind');
  const archived = await s.git.archiveRef(headRef, archiveRef);
  const initCp = getCheckpoint(db, 'init');
  const oracleTarget = target.stage === 1;
  const targetHeadRev: Revision = oracleTarget
    ? (initCp ? { commit: initCp.commit, tree: initCp.tree } : await s.git.initial())
    : { commit: target.commit, tree: target.tree };
  s.markMutated?.();
  await s.git.setRef(headRef, targetHeadRev);

  const allCheckpoints = listCheckpoints(db);
  const existingMigrationUnits = listUnits(db, 'migration');
  const existingOracleUnits = listUnits(db, 'oracle');
  const checkpointOrder = new Map<string, number>();
  for (const event of listEvents(db)) {
    if (event.kind === 'checkpoint' && event.target) {
      checkpointOrder.set(event.target, event.id);
    }
  }
  const targetOrder = checkpointOrder.get(target.name);
  const ancestorCommits = new Set<string>([targetHeadRev.commit]);
  if (target.stage === 4) {
    const baseCp = getCheckpoint(db, 'skeleton') ?? initCp;
    if (baseCp) {
      ancestorCommits.add(baseCp.commit);
      for (const entry of await s.git.listCommits(baseCp.commit, targetHeadRev.commit)) {
        ancestorCommits.add(entry.commit);
      }
    }
  }
  const discarded: string[] = [];
  const kept = new Set<string>();
  for (const cp of allCheckpoints) {
    let keep = cp.stage < target.stage || cp.name === target.name;
    if (!keep && target.stage === 1 && cp.stage === 1) {
      keep = true;
    }
    if (!keep && target.stage === 4 && cp.stage === 4 && ancestorCommits.has(cp.commit)) {
      if (cp.commit !== target.commit) {
        keep = true;
      } else {
        const cpOrder = checkpointOrder.get(cp.name);
        keep = cpOrder !== undefined && targetOrder !== undefined
          ? cpOrder < targetOrder
          : cp.createdAt < target.createdAt;
      }
    }
    if (keep) kept.add(cp.name);
    else discarded.push(cp.name);
  }

  write(s.writer, tx => {
    for (const name of discarded) {
      tx.prepare('DELETE FROM checkpoints WHERE name = ?').run(name);
    }
    if (target.stage === 0) {
      tx.prepare('DELETE FROM task_deps').run();
      tx.prepare('DELETE FROM tasks').run();
      tx.prepare('DELETE FROM unit_deps').run();
      tx.prepare('DELETE FROM units').run();
      tx.prepare("DELETE FROM guidance WHERE scope IN ('unit', 'task') OR origin = 'oracle'").run();
      tx.prepare(
        "UPDATE runs SET architecture = NULL, oracle_architecture = NULL, oracle_digest = NULL, oracle_head_commit = NULL, oracle_head_tree = NULL, skipped_sources_json = '[]' WHERE id = ?",
      ).run(s.writer.runId);
    } else if (target.stage === 1) {
      tx.prepare("DELETE FROM units WHERE stage = 'migration'").run();
      tx.prepare("DELETE FROM guidance WHERE scope = 'unit' AND target_id NOT IN (SELECT id FROM units)").run();
      tx.prepare("DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)").run();
      tx.prepare("UPDATE runs SET architecture = NULL, skipped_sources_json = '[]' WHERE id = ?").run(s.writer.runId);
    }
  });

  if (target.stage === 0) {
    for (const unit of existingMigrationUnits) {
      await s.git.deleteRef(`${s.git.runPrefix}/units/${unit.id}`);
    }
    if (s.oracleGit) {
      for (const unit of existingOracleUnits) {
        await s.oracleGit.deleteRef(`${s.oracleGit.runPrefix}/units/${unit.id}`);
      }
      await s.oracleGit.deleteRef(`${s.oracleGit.runPrefix}/head`);
    }
  } else if (target.stage === 1) {
    for (const unit of existingMigrationUnits) {
      await s.git.deleteRef(`${s.git.runPrefix}/units/${unit.id}`);
    }
  } else {
    for (const unit of existingMigrationUnits) {
      if (kept.has(`unit:${unit.id}`)) continue;
      await resetUnitState(s, unit.id);
    }
  }

  const cpByName = new Map(allCheckpoints.map(cp => [cp.name, cp]));
  for (const name of discarded) {
    const cp = cpByName.get(name);
    if (cp?.stage === 1) {
      if (s.oracleGit) {
        const refSuffix = name.replaceAll(':', '/');
        await s.oracleGit.deleteRef(`${s.oracleGit.runPrefix}/checkpoints/${refSuffix}`);
      }
    } else {
      const refSuffix = name.startsWith('unit:') ? `unit/${name.slice(5)}` : name;
      await s.git.deleteRef(`${s.git.runPrefix}/checkpoints/${refSuffix}`);
    }
  }

  const nextStatus = target.stage <= 1
    ? 'init'
    : target.stage === 2
      ? 'planned'
      : target.stage === 3
        ? 'scaffolded'
        : 'paused';
  setRunHead(s.writer, targetHeadRev, nextStatus);
  recordEvent(db, {
    sessionId: s.writer.session,
    kind: 'rewind',
    target: checkpointName,
    fromCommit: run?.headCommit ?? null,
    toCommit: targetHeadRev.commit,
    archiveRef: archived ? archiveRef : null,
    detail: { discardedCheckpoints: discarded },
  });
  return {
    target: checkpointName,
    fromCommit: run?.headCommit ?? null,
    toCommit: targetHeadRev.commit,
    archiveRef: archived ? archiveRef : null,
    discardedCheckpoints: discarded,
  };
}

function assertDoneUnitsPreserved(currentPlan: Plan, nextPlan: Plan, doneUnits: ReadonlySet<string>): void {
  for (const doneId of doneUnits) {
    const prev = currentPlan.units.find(u => u.id === doneId);
    const next = nextPlan.units.find(u => u.id === doneId);
    if (!prev || !next || canonical(prev) !== canonical(next)) {
      throw new Error(`Replan cannot remove or modify completed unit ${doneId}`);
    }
  }
}

export async function replanUnit(
  s: Services,
  unitId: string,
  reason: string,
  signal: AbortSignal,
  extraGuidance: readonly string[] = [],
): Promise<Plan> {
  signal.throwIfAborted();
  const { db } = s.writer;
  const currentPlan = loadPlan(db, 'migration');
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
  const doneUnits = new Set(listUnits(db, 'migration').filter(u => u.status === 'done').map(u => u.id));
  if (doneUnits.has(unitId)) {
    throw new Error(`Unit ${unitId} is already done; undo it before replanning`);
  }

  if (extraGuidance.length) {
    s.markMutated?.();
    for (const line of extraGuidance) {
      addGuidance(db, { scope: 'unit', targetId: unitId, body: line, origin: 'operator' });
    }
  }

  const scopedFiles = await listScopedTargetFiles(s.git, headRev, triggerUnit.root);
  const unitStatusById = new Map(listUnits(db, 'migration').map(u => [u.id, u.status]));
  const neighborIds = new Set<string>([triggerUnit.id, ...triggerUnit.dependsOn]);
  for (const u of currentPlan.units) {
    if (u.dependsOn.includes(triggerUnit.id)) neighborIds.add(u.id);
  }
  const narrowed = currentPlan.units.length > 50;
  const summaryUnits = narrowed
    ? currentPlan.units.filter(u => neighborIds.has(u.id))
    : currentPlan.units;
  const unitSummaries = summaryUnits.map(u => ({
    id: u.id,
    root: u.root,
    status: unitStatusById.get(u.id) ?? 'pending',
    dependsOn: u.dependsOn,
    fileCount: u.sources?.length ?? new Set(u.tasks.flatMap(t => t.sources)).size,
    sourceLines: u.sourceLines ?? 0,
    taskCount: u.tasks.length,
    contract: u.contract,
  }));
  const existingUnitRoots = narrowed
    ? Object.fromEntries(currentPlan.units.map(u => [u.id, u.root]))
    : undefined;
  const unitSourceContext = JSON.stringify(
    s.source.unitGraph(
      triggerUnit.sources?.length ? triggerUnit.sources : [...new Set(triggerUnit.tasks.flatMap(t => t.sources))],
      triggerUnit.ranges,
    ),
  );
  const guidance = activeGuidanceFor(db, unitId);
  const recentAttempts = listAttempts(db, { unitId, limit: 5 }).map(a => ({
    kind: a.kind,
    status: a.status,
    summary: a.summary,
    diagnostics: a.diagnostics,
  }));
  const validator = s.validatePlan ?? validatePlan;
  const applyAndValidate = (patch: PlanPatch): Plan => {
    const merged = mergePlanPatch(currentPlan, patch, s.source);
    const validated = validator(s.spec, s.source, merged, { lockedUnitIds: doneUnits });
    assertDoneUnitsPreserved(currentPlan, validated, doneUnits);
    return validated;
  };

  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  return retrySemanticPlan(maxAttempts, `Replan failed for ${unitId}`, signal, async (attempt, previousError) => {
    const once = createSingleValidator(candidate =>
      candidate.status === 'pass' && candidate.planPatch
        ? applyAndValidate(candidate.planPatch)
        : undefined,
    );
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
        unit: toUnitRef(triggerUnit),
        scope: [],
        guidance,
        sourceContext: unitSourceContext,
        details: {
          triggerUnit,
          reason,
          unitSummaries,
          ...(existingUnitRoots ? { existingUnitRoots } : {}),
          targetFiles: scopedFiles,
          recentAttempts,
        },
        previousError,
      },
      validate: once.validate,
    }));

    if (output.status !== 'pass' || !output.planPatch) {
      return { ok: false, error: output.summary || 'Replan returned failed status without planPatch' };
    }

    const nextPlan = once.resolve(output)!;
    const prevById = new Map(currentPlan.units.map(u => [u.id, u]));
    const directlyChanged: string[] = [];
    for (const next of nextPlan.units) {
      const prev = prevById.get(next.id);
      if (!prev || canonical(prev) !== canonical(next)) directlyChanged.push(next.id);
    }
    const nextEdges = new Map(nextPlan.units.map(u => [u.id, u.dependsOn]));
    const invalidated = transitiveDependents(nextEdges, directlyChanged);

    const preservedUnitIds = new Set<string>(doneUnits);
    for (const next of nextPlan.units) {
      if (doneUnits.has(next.id)) continue;
      const prev = prevById.get(next.id);
      if (prev && canonical(prev) === canonical(next) && !invalidated.has(next.id)) {
        preservedUnitIds.add(next.id);
      }
    }
    s.markMutated?.();
    applyPlanUpdate(s.writer, nextPlan, preservedUnitIds);
    for (const prev of currentPlan.units) {
      if (!preservedUnitIds.has(prev.id)) {
        await s.git.deleteRef(`${s.git.runPrefix}/units/${prev.id}`);
      }
    }
    recordEvent(db, {
      sessionId: s.writer.session,
      kind: 'replan',
      target: unitId,
      fromCommit: headRev.commit,
      toCommit: headRev.commit,
      detail: {
        reason,
        addedUnits: output.planPatch.units.map(u => u.id),
        removedUnits: output.planPatch.removeUnits,
      },
    });
    return { ok: true, value: nextPlan };
  });
}
