import { chmod, copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { planDag, task, type DagPlan, type GraphNode } from '@cadre-dev/framework/graph';
import { isManagedOracle } from '../config.ts';
import {
  pathsOverlap,
  type CheckRunner,
  type Plan,
  type Revision,
  type Stop,
  type Task,
  type Unit,
} from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { isBoundSource, validatePlan, validateUnitTaskPlan } from '../knowledge/index.ts';
import {
  certifyOracle,
  computeCommunityTraceability,
  computeOracleDigest,
  inspectOracleStatus,
  readOracleMetadata,
  smokeSuiteIdOf,
  targetContractGuidance,
  tryReadOracleMetadata,
  validateOraclePlan,
  validateOracleUnitTasks,
  writeOracleMetadata,
} from '../oracle/index.ts';
import { errorCode, preservesPosixMode } from '../platform.ts';
import {
  activeGuidanceFor,
  finishAttempt,
  getCheckpoint,
  getRun,
  getTask,
  getUnit,
  listWorkIds,
  loadPlan,
  recordCheckpoint,
  recordEvent,
  setAttemptCommit,
  setOracleDigest,
  setOracleHead,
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
import type { Git } from '../workspace/index.ts';
import {
  advanceHeadCheckpoint,
  recordCheckpointRef,
  recordMergedUnit,
  recordUnitBranch,
  setHeadRef,
} from './ref-sync.ts';
import {
  dispatchAttempt,
  mergeWithConflictRecovery,
  toTaskRef,
  toUnitRef,
  upstreamContractsFor,
} from './dispatch.ts';
import { runGraph, taskSubgraphWeights } from './graph.ts';
import { CommitQueue } from './locks.ts';
import { planMigration, planStage, planUnit } from './planning.ts';
import { replanUnit } from './recovery.ts';
import {
  MigrationPausedError,
  ReplanRequestedError,
  TokenBudgetExceededError,
  type Services,
  type StageContext,
  type UnitBranch,
} from './services.ts';
import { formatAndReconcile, runCheckAndRepair, runReviewLoop } from './verify.ts';

function migrationStageContext(s: Services): StageContext {
  const validator = s.validatePlan ?? validatePlan;
  return {
    stage: 'migration',
    workflow: 'migration',
    git: s.git,
    check: s.check,
    format: s.format,
    reconcile: s.reconcile,
    validatePlan: (spec, source, plan) => validator(spec, source, plan),
    validateUnitTasks: validateUnitTaskPlan,
    scaffoldAttemptScope: 'setup',
    unitAttemptScope: 'unit',
    finalAttemptScope: 'finalization',
    excludeOracleGuidance: false,
    planCheckpoint: 'plan',
    scaffoldCheckpoint: 'skeleton',
    finalCheckpoint: 'final',
    unitCheckpoint: id => `unit:${id}`,
    unitCheckpointRef: id => `unit/${id}`,
    checkpointStage: { plan: 2, scaffold: 3, unit: 4, final: 5 },
    checkpointRepo: 'target',
    readHead: db => getRun(db)?.headCommit ?? null,
    writeHead: (writer, rev, status) => setRunHead(writer, rev, status),
    graphLabel: 'units',
    enableReplan: true,
    copyDeliverables: true,
    enableVerifyMcpOnAllScopes: false,
  };
}

function oracleStageContext(s: Services, oracleGit: Git, oracleCheck: CheckRunner): StageContext {
  return {
    stage: 'oracle',
    workflow: 'oracle',
    git: oracleGit,
    check: oracleCheck,
    format: undefined,
    reconcile: undefined,
    validatePlan: (spec, source, plan) =>
      validateOraclePlan(spec, source, plan, { reservedIds: listWorkIds(s.writer.db) }),
    validateUnitTasks: (spec, source, _plan, unit, input, existingIds) =>
      validateOracleUnitTasks(spec, source, unit, input, existingIds),
    scaffoldAttemptScope: 'oracle',
    unitAttemptScope: 'oracle-unit',
    finalAttemptScope: 'oracle',
    excludeOracleGuidance: true,
    planCheckpoint: 'oracle:plan',
    scaffoldCheckpoint: 'oracle:spine',
    finalCheckpoint: 'oracle',
    unitCheckpoint: id => `oracle:unit:${id}`,
    unitCheckpointRef: id => `oracle/unit/${id}`,
    checkpointStage: { plan: 1, scaffold: 1, unit: 1, final: 1 },
    checkpointRepo: 'oracle',
    readHead: db => getRun(db)?.oracleHeadCommit ?? null,
    writeHead: (writer, rev) => setOracleHead(writer, rev),
    graphLabel: 'oracle-suites',
    enableReplan: false,
    copyDeliverables: false,
    enableVerifyMcpOnAllScopes: true,
  };
}

async function copyTreeContents(srcDir: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  for (const entry of await readdir(destDir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    await rm(join(destDir, entry.name), { recursive: true, force: true });
  }
  const preserveMode = preservesPosixMode();
  async function walk(relDir: string): Promise<void> {
    const absSrc = relDir ? join(srcDir, relDir) : srcDir;
    const dirents = await readdir(absSrc, { withFileTypes: true });
    for (const dirent of dirents) {
      if (!relDir && dirent.name === '.git') continue;
      const rel = relDir ? join(relDir, dirent.name) : dirent.name;
      const from = join(srcDir, rel);
      const to = join(destDir, rel);
      const info = await lstat(from);
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing to copy symlink from oracle tree: ${rel}`);
      }
      if (info.isDirectory()) {
        await mkdir(to, { recursive: true });
        await walk(rel);
      } else if (info.isFile()) {
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to);
        if (preserveMode) {
          await chmod(to, info.mode & 0o777);
        }
      }
    }
  }
  try {
    await walk('');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
}

async function materializeRevision(git: Git, rev: Revision, destDir: string): Promise<void> {
  await git.checkout(rev, cwd => copyTreeContents(cwd, destDir));
}

async function commitDirectoryIntoGit(
  git: Git,
  dir: string,
  base: Revision,
  message: string,
): Promise<Revision> {
  return git.checkout(base, async cwd => {
    await copyTreeContents(dir, cwd);
    const { revision } = await git.commitWorktree(cwd, base, message, { kind: 'oracle' });
    return revision;
  });
}

async function runTask(
  s: Services,
  ctx: StageContext,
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

  const lockOwner = `${ctx.stage}:task:${unit.id}:${member.id}`;
  await s.locks.acquire(lockOwner, member.paths, signal);
  try {
    signal.throwIfAborted();
    const taskBase = unitBranch.current();
    const guidance = activeGuidanceFor(s.writer.db, unit.id, member.id, {
      excludeOracle: ctx.excludeOracleGuidance,
    });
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

      const outcome = await ctx.git.checkout(taskBase, async cwd => {
        const { attemptId: id, output } = await dispatchAttempt(s, {
          kind: 'task',
          scope: ctx.unitAttemptScope,
          unitId: unit.id,
          taskId: member.id,
          base: taskBase,
          cwd,
          priority,
          signal,
          assignment: {
            ...(ctx.workflow === 'oracle' ? { workflow: ctx.workflow } : {}),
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
        const { revision } = await ctx.git.commitWorktree(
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
          stage: ctx,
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
  ctx: StageContext,
  plan: Plan,
  unit: Unit,
  state: UnitRecord,
  priority: number,
  signal: AbortSignal,
): Promise<void> {
  await s.mainQueue.run(async () => {
    signal.throwIfAborted();
    const headCommit = ctx.readHead(s.writer.db);
    if (!headCommit) throw new Error(`Missing head commit while reverifying ${unit.id}`);
    const latestHead = await ctx.git.resolveCommit(headCommit);
    const scaffoldCp = getCheckpoint(s.writer.db, ctx.scaffoldCheckpoint);
    const initCp = getCheckpoint(s.writer.db, 'init');
    const diffBase = state.baseCommit
      ? await ctx.git.resolveCommit(state.baseCommit)
      : scaffoldCp
        ? { commit: scaffoldCp.commit, tree: scaffoldCp.tree }
        : ctx.stage === 'migration' && initCp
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
        stage: ctx,
      },
      signal,
    );
    if (!checked.passed) {
      updateUnit(s.writer, unit.id, { status: 'failed' });
      throw new Error(`Unit ${unit.id} reverification failed`);
    }
    const nextHead = checked.revision;
    const headChanged = nextHead.commit !== latestHead.commit;
    if (headChanged) {
      await advanceHeadCheckpoint({ writer: s.writer, git: ctx.git }, {
        name: ctx.unitCheckpoint(unit.id),
        stage: ctx.checkpointStage.unit,
        repo: ctx.checkpointRepo,
        revision: nextHead,
        unitId: unit.id,
        runStatus: ctx.stage === 'migration' ? 'running' : undefined,
      });
    } else {
      await recordCheckpointRef({ writer: s.writer, git: ctx.git }, {
        name: ctx.unitCheckpoint(unit.id),
        stage: ctx.checkpointStage.unit,
        repo: ctx.checkpointRepo,
        revision: nextHead,
        unitId: unit.id,
      });
    }
    updateUnit(s.writer, unit.id, {
      mergedCommit: headChanged ? nextHead.commit : state.mergedCommit,
      needsReverify: false,
    });
  }, signal);
}

const MAX_OPTIMISTIC_MERGE_RETRIES = 2;

interface PendingPostMerge {
  readonly mergeAttemptId: number;
  readonly latestHead: Revision;
  readonly mergedRev: Revision;
}

function mergeAttemptErrorStatus(error: unknown, signal: AbortSignal): 'cancelled' | 'paused' | 'failed' {
  if (signal.aborted) return 'cancelled';
  if (error instanceof MigrationPausedError) return 'paused';
  return 'failed';
}

function hasConcurrentMergeOverlap(
  unit: Unit,
  plan: Plan,
  concurrentChanges: readonly string[],
  changedOnMain: readonly string[],
): boolean {
  if (!concurrentChanges.length) return false;
  const upstreamRoots = plan.units
    .filter(candidate => unit.dependsOn.includes(candidate.id))
    .map(candidate => candidate.root);
  const otherUnitRoots = plan.units
    .filter(candidate => candidate.id !== unit.id && !unit.dependsOn.includes(candidate.id) && candidate.root !== '.')
    .map(candidate => candidate.root);
  return concurrentChanges.some(
    file => pathsOverlap(unit.root, file)
      || changedOnMain.includes(file)
      || upstreamRoots.some(root => pathsOverlap(root, file))
      || !otherUnitRoots.some(root => pathsOverlap(root, file)),
  );
}

async function runPostMergeVerification(
  s: Services,
  ctx: StageContext,
  plan: Plan,
  unit: Unit,
  baseHead: Revision,
  mergedRev: Revision,
  priority: number,
  signal: AbortSignal,
): Promise<Revision> {
  const postMerge = await runCheckAndRepair(
    s,
    {
      scope: 'unit',
      name: `post-merge:${unit.id}`,
      base: baseHead,
      subject: mergedRev,
      plan,
      unit,
      priority,
      pauseMode: 'post-merge',
      stage: ctx,
    },
    signal,
  );
  if (!postMerge.passed) {
    throw new Error(`Post-merge verification failed for unit ${unit.id}`);
  }
  return postMerge.revision;
}

async function attemptMergeUnderMainQueue(
  s: Services,
  ctx: StageContext,
  plan: Plan,
  unit: Unit,
  currentBase: Revision,
  currentTip: Revision,
  priority: number,
  allowOptimistic: boolean,
  signal: AbortSignal,
): Promise<PendingPostMerge | null> {
  return s.mainQueue.run(async () => {
    signal.throwIfAborted();
    const headCommit = ctx.readHead(s.writer.db);
    if (!headCommit) throw new Error(`Missing head commit while merging ${unit.id}`);
    const latestHead = await ctx.git.resolveCommit(headCommit);
    const mergeAttemptId = startAttempt(s.writer, {
      unitId: unit.id,
      scope: ctx.unitAttemptScope,
      kind: 'merge',
      baseCommit: latestHead.commit,
    });
    let attemptFinished = false;
    try {
      const concurrentChanges = latestHead.tree === currentBase.tree
        ? []
        : await ctx.git.changed(currentBase, latestHead);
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
        stage: ctx,
      });
      const changedOnMain = await ctx.git.changed(latestHead, mergedRev);
      if (ctx.reconcile && changedOnMain.length) {
        mergedRev = await formatAndReconcile(s, mergedRev, [], `reconcile:${unit.id}`, signal, unit.id, 'check', ctx);
      }

      if (hasConcurrentMergeOverlap(unit, plan, concurrentChanges, changedOnMain)) {
        if (allowOptimistic) {
          return { mergeAttemptId, latestHead, mergedRev };
        }
        mergedRev = await runPostMergeVerification(s, ctx, plan, unit, latestHead, mergedRev, priority, signal);
      }

      await recordMergedUnit({ writer: s.writer, git: ctx.git }, {
        unitId: unit.id,
        mergeAttemptId,
        baseHead: latestHead,
        finalRev: mergedRev,
        stage: ctx.stage,
        checkpointName: ctx.unitCheckpoint(unit.id),
        checkpointStage: ctx.checkpointStage.unit,
      });
      attemptFinished = true;
      return null;
    } catch (error) {
      if (!attemptFinished) {
        finishAttempt(s.writer, mergeAttemptId, {
          status: mergeAttemptErrorStatus(error, signal),
          diagnostics: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }, signal);
}

async function verifyAndCommitOptimisticMerge(
  s: Services,
  ctx: StageContext,
  plan: Plan,
  unit: Unit,
  pending: PendingPostMerge,
  priority: number,
  signal: AbortSignal,
): Promise<{ readonly committed: true } | { readonly committed: false; readonly nextBase: Revision; readonly nextTip: Revision }> {
  let attemptFinished = false;
  try {
    const verifiedRev = await runPostMergeVerification(
      s,
      ctx,
      plan,
      unit,
      pending.latestHead,
      pending.mergedRev,
      priority,
      signal,
    );
    const committed = await s.mainQueue.run(async () => {
      signal.throwIfAborted();
      const latestHeadCommit = ctx.readHead(s.writer.db);
      if (!latestHeadCommit) throw new Error(`Missing head commit while finalizing merge for ${unit.id}`);
      if (latestHeadCommit !== pending.latestHead.commit) {
        finishAttempt(s.writer, pending.mergeAttemptId, {
          status: 'cancelled',
          summary: `Superseded by concurrent head update while verifying unit ${unit.id}`,
        });
        attemptFinished = true;
        return false;
      }
      await recordMergedUnit({ writer: s.writer, git: ctx.git }, {
        unitId: unit.id,
        mergeAttemptId: pending.mergeAttemptId,
        baseHead: pending.latestHead,
        finalRev: verifiedRev,
        stage: ctx.stage,
        checkpointName: ctx.unitCheckpoint(unit.id),
        checkpointStage: ctx.checkpointStage.unit,
      });
      attemptFinished = true;
      return true;
    }, signal);
    return committed
      ? { committed: true }
      : { committed: false, nextBase: pending.latestHead, nextTip: verifiedRev };
  } catch (error) {
    if (!attemptFinished) {
      finishAttempt(s.writer, pending.mergeAttemptId, {
        status: mergeAttemptErrorStatus(error, signal),
        diagnostics: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
}

export async function mergeUnitToHead(
  s: Services,
  plan: Plan,
  unit: Unit,
  forkBase: Revision,
  branchTip: Revision,
  priority: number,
  signal: AbortSignal,
  stage?: StageContext,
): Promise<void> {
  const ctx = stage ?? migrationStageContext(s);
  let currentBase = forkBase;
  let currentTip = branchTip;
  for (let optimisticRetry = 0; ; optimisticRetry++) {
    signal.throwIfAborted();
    const pending = await attemptMergeUnderMainQueue(
      s,
      ctx,
      plan,
      unit,
      currentBase,
      currentTip,
      priority,
      optimisticRetry < MAX_OPTIMISTIC_MERGE_RETRIES,
      signal,
    );
    if (!pending) return;
    const outcome = await verifyAndCommitOptimisticMerge(s, ctx, plan, unit, pending, priority, signal);
    if (outcome.committed) return;
    currentBase = outcome.nextBase;
    currentTip = outcome.nextTip;
  }
}

async function runUnit(
  s: Services,
  ctx: StageContext,
  plan: Plan,
  unit: Unit,
  unitDag: DagPlan,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const state = getUnit(s.writer.db, unit.id);
  if (state?.status === 'done' && !state.needsReverify && getCheckpoint(s.writer.db, ctx.unitCheckpoint(unit.id))) {
    return;
  }

  const unitNode = unitDag.nodes.get(unit.id)!;
  const unitPriority = unitNode.criticalPathTail;

  if (state?.status === 'done' && state.needsReverify) {
    await reverifyUnit(s, ctx, plan, unit, state, unitPriority, signal);
    return;
  }

  const headCommit = ctx.readHead(s.writer.db);
  if (!headCommit) throw new Error(`Unit ${unit.id} requires a head commit`);
  const headRev = await ctx.git.resolveCommit(headCommit);

  let activeUnit = unit;
  try {
    if (!activeUnit.tasks.length) {
      updateUnit(s.writer, activeUnit.id, { status: 'running' });
      activeUnit = await planUnit(s, plan, activeUnit, headRev, unitPriority, signal, ctx);
    }

    const latestHeadCommit = ctx.readHead(s.writer.db);
    const branchHeadRev = latestHeadCommit ? await ctx.git.resolveCommit(latestHeadCommit) : headRev;
    let forkBase: Revision;
    let branchTip: Revision;
    if (state?.baseCommit && state.branchCommit) {
      forkBase = await ctx.git.resolveCommit(state.baseCommit);
      branchTip = await ctx.git.resolveCommit(state.branchCommit);
    } else {
      forkBase = branchHeadRev;
      branchTip = branchHeadRev;
      await recordUnitBranch({ writer: s.writer, git: ctx.git }, activeUnit.id, branchTip, {
        status: 'running',
        baseCommit: forkBase.commit,
      });
    }

    const branchQueue = new CommitQueue();
    const unitBranch: UnitBranch = {
      current: () => branchTip,
      commit(base, delta, commitCtx, commitSignal) {
        return branchQueue.run(async () => {
          if (delta.tree === base.tree) return null;
          branchTip = await mergeWithConflictRecovery(s, {
            base,
            ours: branchTip,
            theirs: delta,
            unit: activeUnit,
            unitId: activeUnit.id,
            taskId: commitCtx.taskId ?? null,
            attemptId: commitCtx.attemptId,
            plan,
            message: commitCtx.message,
            kind: 'task',
            signal: commitSignal,
            stage: ctx,
          });
          await recordUnitBranch({ writer: s.writer, git: ctx.git }, activeUnit.id, branchTip);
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
          run: graphCtx => runTask(s, ctx, plan, activeUnit, member, unitBranch, priority, graphCtx.signal),
        });
      });
      await runGraph(`tasks:${activeUnit.id}`, nodes, s, signal);
    }

    updateUnit(s.writer, activeUnit.id, { status: 'verifying', branch: branchTip });
    const checked = await runCheckAndRepair(
      s,
      {
        scope: 'unit',
        name: `${ctx.stage === 'oracle' ? 'oracle:unit' : 'unit'}:${activeUnit.id}`,
        base: forkBase,
        subject: branchTip,
        plan,
        unit: activeUnit,
        priority: unitPriority,
        stage: ctx,
      },
      signal,
    );
    branchTip = checked.revision;
    await recordUnitBranch({ writer: s.writer, git: ctx.git }, activeUnit.id, branchTip);
    if (!checked.passed) {
      throw new Error(`Unit ${activeUnit.id} verification failed`);
    }

    if (s.spec.checks.review === 'unit') {
      updateUnit(s.writer, activeUnit.id, { status: 'reviewing', branch: branchTip });
      const reviewed = await runReviewLoop(
        s,
        {
          scope: 'unit',
          name: `${ctx.stage === 'oracle' ? 'oracle:unit' : 'unit'}:${activeUnit.id}`,
          base: forkBase,
          subject: branchTip,
          plan,
          unit: activeUnit,
          priority: unitPriority,
          stage: ctx,
        },
        signal,
      );
      branchTip = reviewed.revision;
      await recordUnitBranch({ writer: s.writer, git: ctx.git }, activeUnit.id, branchTip);
      if (!reviewed.passed) {
        throw new Error(`Unit ${activeUnit.id} review failed`);
      }
    }

    await mergeUnitToHead(s, plan, activeUnit, forkBase, branchTip, unitPriority, signal, ctx);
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

async function initialize(s: Services): Promise<void> {
  if (getCheckpoint(s.writer.db, 'init')) return;
  s.onPhase?.('indexing', 'Capturing initial target revision');
  const first = await s.git.initial();
  setSourceBinding(s.writer, {
    fingerprint: s.source.fingerprint,
    manifest: isBoundSource(s.source) ? s.source.manifest : null,
  });
  await advanceHeadCheckpoint(s, { name: 'init', stage: 0, repo: 'target', revision: first, runStatus: 'init' });
}

async function scaffoldStage(s: Services, ctx: StageContext, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, ctx.scaffoldCheckpoint)) return;
  s.onPhase?.(
    'scaffolding',
    ctx.stage === 'oracle' ? 'Creating oracle harness and smoke suite' : 'Creating compiling target skeleton',
  );
  const plan = loadPlan(s.writer.db, ctx.stage);
  if (!plan) throw new Error('Scaffolding requires a plan');
  const planCp = getCheckpoint(s.writer.db, ctx.planCheckpoint);
  if (!planCp) throw new Error(`Scaffolding requires ${ctx.planCheckpoint} checkpoint`);
  let base: Revision = { commit: planCp.commit, tree: planCp.tree };

  if (ctx.copyDeliverables) {
    const boundSource = isBoundSource(s.source) ? s.source : undefined;
    const assets = deliverables(s.spec, boundSource?.assetFiles);
    if (assets.length) {
      if (!boundSource) throw new Error('Deliverable assets require a bound source snapshot');
      base = await ctx.git.checkout(base, async cwd => {
        await copyAssets((file, sig) => boundSource.readFile(file, sig), assets, cwd, signal);
        const { revision } = await ctx.git.commitWorktree(cwd, base, 'scaffold:deliverables', { kind: 'scaffold' });
        return revision;
      });
    }
  }

  const guidance = activeGuidanceFor(s.writer.db, undefined, undefined, {
    excludeOracle: ctx.excludeOracleGuidance,
  });
  const scaffolded = await ctx.git.checkout(base, async cwd => {
    const { attemptId, output } = await dispatchAttempt(s, {
      kind: 'scaffold',
      scope: ctx.scaffoldAttemptScope,
      base,
      cwd,
      signal,
      assignment: {
        ...(ctx.workflow === 'oracle' ? { workflow: ctx.workflow } : {}),
        role: 'worker',
        job: 'scaffold',
        workId: ctx.scaffoldCheckpoint,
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
    const { revision } = await ctx.git.commitWorktree(
      cwd,
      base,
      `scaffold:${ctx.scaffoldCheckpoint}`,
      { attemptId, kind: 'scaffold' },
    );
    if (revision.commit !== base.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
    return revision;
  });

  const verified = await runCheckAndRepair(
    s,
    { scope: 'scaffold', name: ctx.scaffoldCheckpoint, base, subject: scaffolded, plan, stage: ctx },
    signal,
  );
  if (!verified.passed) {
    throw new Error(ctx.stage === 'oracle' ? 'Oracle spine certification failed' : 'Scaffold build verification failed');
  }
  await advanceHeadCheckpoint({ writer: s.writer, git: ctx.git }, {
    name: ctx.scaffoldCheckpoint,
    stage: ctx.checkpointStage.scaffold,
    repo: ctx.checkpointRepo,
    revision: verified.revision,
    runStatus: ctx.stage === 'migration' ? 'scaffolded' : undefined,
  });
}

export async function scaffold(s: Services, signal: AbortSignal): Promise<void> {
  await scaffoldStage(s, migrationStageContext(s), signal);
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

async function runStageUnits(
  s: Services,
  ctx: StageContext,
  stop: Stop,
  signal: AbortSignal,
): Promise<void> {
  s.onPhase?.('executing', ctx.stage === 'oracle' ? 'Building oracle suites' : 'Migrating units');
  const untilUnit = ctx.stage === 'migration' && stop.startsWith('unit:') ? stop.slice(5) : undefined;

  for (;;) {
    signal.throwIfAborted();
    const plan = loadPlan(s.writer.db, ctx.stage);
    if (!plan) throw new Error('Unit execution requires a plan');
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
      return rec?.status !== 'done' || rec.needsReverify || !getCheckpoint(s.writer.db, ctx.unitCheckpoint(u.id));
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
        run: async graphCtx => {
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
            await runUnit(s, ctx, plan, unit, dag, graphCtx.signal);
          } catch (error) {
            if (ctx.enableReplan && error instanceof ReplanRequestedError) {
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
      await runGraph(ctx.graphLabel, nodes, s, passController.signal);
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
      throw new Error(
        `${ctx.stage === 'oracle' ? 'Oracle stage' : 'Migration'} failed for ${failedUnits.size} unit(s): ${details}`,
      );
    }
  }
}

async function migrateUnits(s: Services, stop: Stop, signal: AbortSignal): Promise<void> {
  await runStageUnits(s, migrationStageContext(s), stop, signal);
}

export async function runOracleStage(s: Services, signal: AbortSignal): Promise<void> {
  const oracle = s.spec.target.oracle;
  if (!isManagedOracle(oracle)) return;
  if (getCheckpoint(s.writer.db, 'oracle')) {
    const existingMeta = await tryReadOracleMetadata(oracle.dir);
    if (existingMeta) {
      syncOracleGuidance(s.writer, targetContractGuidance(existingMeta));
    }
    return;
  }
  const oracleGit = s.oracleGit;
  if (!oracleGit) throw new Error('Managed oracle stage requires an oracle Git workspace');

  const graph = s.source.communityGraph();
  const inProgress = Boolean(getCheckpoint(s.writer.db, 'oracle:plan'));

  if (!inProgress) {
    const inspection = await inspectOracleStatus(s.spec, {
      sourceFingerprint: s.source.fingerprint,
      graph,
    });

    if (inspection.fresh && inspection.metadata && inspection.currentDigest) {
      const initialRev = await oracleGit.initial();
      const rev = await commitDirectoryIntoGit(oracleGit, oracle.dir, initialRev, 'oracle:reused');
      setOracleHead(s.writer, rev);
      setOracleDigest(s.writer, inspection.currentDigest);
      syncOracleGuidance(s.writer, targetContractGuidance(inspection.metadata));
      recordEvent(s.writer.db, {
        sessionId: s.writer.session,
        kind: 'oracle',
        target: 'oracle',
        toCommit: rev.commit,
        detail: {
          action: 'reused',
          oracleDigest: inspection.currentDigest,
          suites: inspection.metadata.suites.length,
          negativeControlExitCode: inspection.metadata.provenance?.negativeControlExitCode ?? null,
          traceability: inspection.traceability ?? inspection.metadata.provenance?.traceability ?? null,
        },
      });
      await oracleGit.setRef(`${oracleGit.runPrefix}/head`, rev);
      await oracleGit.setRef(`${oracleGit.runPrefix}/checkpoints/oracle`, rev);
      recordCheckpoint(s.writer, { name: 'oracle', stage: 1, repo: 'oracle', revision: rev });
      return;
    }

    if (inspection.exists && inspection.valid && !inspection.fresh) {
      const initialRev = await oracleGit.initial();
      const attemptId = startAttempt(s.writer, {
        scope: 'oracle',
        kind: 'check',
        baseCommit: initialRev.commit,
      });
      const runCertify = s.certifyOracle ?? certifyOracle;
      const cert = await runCertify(
        s.spec,
        {
          oracleDir: oracle.dir,
          sourceFingerprint: s.source.fingerprint,
          graph,
          writeProvenance: true,
        },
        signal,
      );
      finishAttempt(s.writer, attemptId, {
        status: cert.passed ? 'passed' : 'failed',
        resultCommit: initialRev.commit,
        summary: cert.passed ? 'Oracle re-certified without agents' : 'Oracle re-certification failed',
        diagnostics: cert.passed ? null : cert.checks.filter(c => !c.passed).map(c => c.output).join('\n'),
        checks: cert.checks,
      });
      if (cert.passed && cert.metadata && cert.oracleDigest) {
        const rev = await commitDirectoryIntoGit(oracleGit, oracle.dir, initialRev, 'oracle:recertified');
        setOracleHead(s.writer, rev);
        setOracleDigest(s.writer, cert.oracleDigest);
        syncOracleGuidance(s.writer, targetContractGuidance(cert.metadata));
        recordEvent(s.writer.db, {
          sessionId: s.writer.session,
          kind: 'oracle',
          target: 'oracle',
          toCommit: rev.commit,
          detail: {
            action: 'recertified',
            oracleDigest: cert.oracleDigest,
            suites: cert.metadata.suites.length,
            negativeControlExitCode: cert.negativeControlExitCode,
            traceability: cert.traceability ?? null,
          },
        });
        await oracleGit.setRef(`${oracleGit.runPrefix}/head`, rev);
        await oracleGit.setRef(`${oracleGit.runPrefix}/checkpoints/oracle`, rev);
        recordCheckpoint(s.writer, { name: 'oracle', stage: 1, repo: 'oracle', revision: rev });
        return;
      }
      if (oracle.auto === 'certify-only') {
        const detail = cert.checks.filter(c => !c.passed).map(c => c.output).join('\n');
        throw new Error(`Oracle certification failed in certify-only mode: ${detail}`);
      }
    } else if (oracle.auto === 'certify-only') {
      throw new Error(
        `Managed oracle in ${oracle.dir} is unavailable for certify-only mode (${inspection.staleReason ?? 'missing'})${inspection.error ? `: ${inspection.error}` : ''}`,
      );
    }
  }

  let initOracleRev: Revision;
  const existingRun = getRun(s.writer.db);
  if (existingRun?.oracleHeadCommit) {
    initOracleRev = await oracleGit.resolveCommit(existingRun.oracleHeadCommit);
  } else {
    initOracleRev = await oracleGit.initial();
    await oracleGit.setRef(`${oracleGit.runPrefix}/head`, initOracleRev);
    setOracleHead(s.writer, initOracleRev);
  }

  let smokeSuiteId: string | undefined;
  let lastNegativeControlExitCode: number | null = null;
  const runCertify = s.certifyOracle ?? certifyOracle;
  const oracleCheck: CheckRunner = s.oracleCheck ?? (async request => {
    const filter = request.oracleFilter
      ?? (request.scope === 'unit'
        ? request.unit?.id
        : request.scope === 'scaffold'
          ? smokeSuiteId
          : undefined);
    const cert = await runCertify(
      s.spec,
      {
        oracleDir: request.cwd,
        filter,
        sourceFingerprint: s.source.fingerprint,
        graph: request.scope === 'workspace' ? graph : undefined,
        writeProvenance: false,
        onCheck: request.onCheck,
      },
      request.signal,
    );
    if (request.scope === 'workspace' && cert.passed) {
      lastNegativeControlExitCode = cert.negativeControlExitCode;
    }
    return [...cert.checks];
  });

  const ctx = oracleStageContext(s, oracleGit, oracleCheck);
  await planStage(s, ctx, initOracleRev, signal);
  const oraclePlan = loadPlan(s.writer.db, 'oracle');
  if (!oraclePlan) throw new Error('Oracle stage requires a saved oracle plan');
  smokeSuiteId = smokeSuiteIdOf(oraclePlan);

  await scaffoldStage(s, ctx, signal);
  await runStageUnits(s, ctx, 'final', signal);

  const runAfterSuites = getRun(s.writer.db);
  if (!runAfterSuites?.oracleHeadCommit) {
    throw new Error('Oracle stage requires an oracle head commit after suite execution');
  }
  let headRev = await oracleGit.resolveCommit(runAfterSuites.oracleHeadCommit);
  const spineCp = getCheckpoint(s.writer.db, 'oracle:spine');
  const diffBase: Revision = spineCp ? { commit: spineCp.commit, tree: spineCp.tree } : initOracleRev;

  const persistOracleHead = async (rev: Revision) => {
    if (rev.commit === headRev.commit) return;
    await oracleGit.setRef(`${oracleGit.runPrefix}/head`, rev);
    setOracleHead(s.writer, rev);
    headRev = rev;
  };

  const fullChecked = await runCheckAndRepair(
    s,
    {
      scope: 'workspace',
      name: 'oracle',
      base: diffBase,
      subject: headRev,
      plan: oraclePlan,
      onRevision: persistOracleHead,
      stage: ctx,
    },
    signal,
  );
  headRev = fullChecked.revision;
  if (!fullChecked.passed) {
    throw new Error('Full oracle certification failed');
  }

  if (s.spec.checks.review !== 'none') {
    const reviewed = await runReviewLoop(
      s,
      {
        scope: 'workspace',
        name: 'oracle',
        base: diffBase,
        subject: headRev,
        plan: oraclePlan,
        onRevision: persistOracleHead,
        stage: ctx,
      },
      signal,
    );
    headRev = reviewed.revision;
    if (!reviewed.passed) {
      throw new Error('Oracle review failed');
    }
  }

  await materializeRevision(oracleGit, headRev, oracle.dir);
  const metadata = await readOracleMetadata(oracle.dir);
  const oracleDigest = await computeOracleDigest(oracle.dir);
  const traceability = computeCommunityTraceability(graph, metadata.suites, s.spec.source.entryPoints);
  const stampedMetadata = {
    ...metadata,
    provenance: {
      sourceFingerprint: s.source.fingerprint,
      oracleDigest,
      certifiedAt: new Date().toISOString(),
      status: 'certified' as const,
      negativeControlExitCode: lastNegativeControlExitCode,
      traceability,
    },
  };
  await writeOracleMetadata(oracle.dir, stampedMetadata);

  const finalRev = await commitDirectoryIntoGit(oracleGit, oracle.dir, headRev, 'oracle:certified');
  await oracleGit.setRef(`${oracleGit.runPrefix}/head`, finalRev);
  await oracleGit.setRef(`${oracleGit.runPrefix}/checkpoints/oracle`, finalRev);
  setOracleHead(s.writer, finalRev);
  setOracleDigest(s.writer, oracleDigest);
  syncOracleGuidance(s.writer, targetContractGuidance(stampedMetadata));
  recordEvent(s.writer.db, {
    sessionId: s.writer.session,
    kind: 'oracle',
    target: 'oracle',
    toCommit: finalRev.commit,
    detail: {
      action: 'built',
      oracleDigest,
      suites: stampedMetadata.suites.length,
      negativeControlExitCode: lastNegativeControlExitCode,
      traceability,
    },
  });
  recordCheckpoint(s.writer, { name: 'oracle', stage: 1, repo: 'oracle', revision: finalRev });
}

export async function finalize(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'final')) return;
  s.onPhase?.('finalizing', 'Running full-workspace verification');
  const plan = loadPlan(s.writer.db, 'migration');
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
    await setHeadRef(s, rev, 'running');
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

  await advanceHeadCheckpoint(s, {
    name: 'final',
    stage: 5,
    repo: 'target',
    revision: headRev,
    runStatus: 'completed',
  });
}

export async function execute(s: Services, stop: Stop, signal: AbortSignal): Promise<CheckpointRecord> {
  signal.throwIfAborted();
  await initialize(s);
  syncConfigGuidance(s.writer, s.spec.guidance);
  if (stop === 'init') return getCheckpoint(s.writer.db, 'init')!;

  if (isManagedOracle(s.spec.target.oracle)) {
    await runOracleStage(s, signal);
    if (stop === 'oracle') return getCheckpoint(s.writer.db, 'oracle')!;
  } else if (stop === 'oracle') {
    throw new Error('Managed target.oracle is required for --until oracle');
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
