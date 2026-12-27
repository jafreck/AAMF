import { planDag, task, type DagPlan, type GraphNode } from '@cadre-dev/framework/graph';
import {
  blockingFinding,
  pathsOverlap,
  SemanticCorrection,
  type CheckResult,
  type Issue,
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
  savePlan,
  setAttemptCommit,
  setRunHead,
  setSourceBinding,
  startAttempt,
  syncConfigGuidance,
  updateTask,
  updateUnit,
  type CheckpointRecord,
} from '../state/store.ts';
import { runGraph } from './graph.ts';
import { CommitQueue } from './locks.ts';
import { dispatchAttempt, mergeWithWorkerRecovery, replanUnit } from './recovery.ts';
import { MigrationPausedError, ReplanRequestedError, type Services, type UnitBranch } from './services.ts';

function formatCheckDiagnostics(checks: readonly CheckResult[]): string {
  return checks
    .filter(item => !item.passed)
    .map(item => `[${item.name} (${item.severity}, exit ${item.exitCode ?? 'n/a'})]\n${item.output}`)
    .join('\n\n');
}

async function formatAndReconcile(
  s: Services,
  rev: Revision,
  paths: readonly string[],
  label: string,
  signal: AbortSignal,
  unitId?: string,
  kind = 'check',
): Promise<Revision> {
  if (!s.format && !s.reconcile) return rev;
  return s.git.checkout(rev, async cwd => {
    if (s.format && paths.length) await s.format(cwd, paths, signal);
    if (s.reconcile) await s.reconcile(cwd, signal);
    const { revision } = await s.git.commitWorktree(cwd, rev, label, { unitId, kind });
    return revision;
  });
}

function upstreamContractsFor(plan: Plan, unit: Unit) {
  return plan.units
    .filter(candidate => unit.dependsOn.includes(candidate.id))
    .map(candidate => ({ id: candidate.id, root: candidate.root, contract: candidate.contract }));
}

async function runCheckAndRepair(
  s: Services,
  params: {
    readonly scope: 'scaffold' | 'unit' | 'workspace';
    readonly name: string;
    readonly base: Revision;
    readonly subject: Revision;
    readonly plan: Plan;
    readonly unit?: Unit;
    readonly includeLint?: boolean;
    readonly includeFormatCheck?: boolean;
    readonly includeOracle?: boolean;
    readonly priority?: number;
    readonly onHead?: boolean;
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly checks: readonly CheckResult[] }> {
  const maxRepairs = s.spec.budgets.maxRepairAttempts;
  const formatKind = params.scope === 'workspace' ? 'finalize' : 'check';
  const repairKind = params.scope === 'workspace' ? 'finalize' : 'repair';
  let current = params.subject;

  for (let round = 0; round <= maxRepairs; round++) {
    signal.throwIfAborted();
    const changed = await s.git.changed(params.base, current);
    if (changed.length) {
      current = await formatAndReconcile(
        s,
        current,
        changed,
        `${params.name}:format:${round}`,
        signal,
        params.unit?.id,
        formatKind,
      );
    }

    const checkAttemptId = startAttempt(s.writer, {
      unitId: params.unit?.id ?? null,
      kind: 'check',
      baseCommit: current.commit,
    });
    let checks: CheckResult[];
    try {
      checks = await s.git.checkout(current, cwd => s.scheduler.runSlot(
        () => s.check({
          cwd,
          sourceRoot: s.source.root,
          signal,
          scope: params.scope,
          unit: params.unit,
          includeLint: params.includeLint,
          includeFormatCheck: params.includeFormatCheck,
          includeOracle: params.includeOracle,
        }),
        { lane: 'work', weight: params.priority ?? 1, signal },
      ));
    } catch (error) {
      finishAttempt(s.writer, checkAttemptId, {
        status: signal.aborted ? 'cancelled' : 'failed',
        diagnostics: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    const hardFailures = checks.filter(item => !item.passed && item.severity === 'hard');
    const diagnostics = formatCheckDiagnostics(checks);
    finishAttempt(s.writer, checkAttemptId, {
      status: hardFailures.length === 0 ? 'passed' : 'failed',
      resultCommit: current.commit,
      summary: hardFailures.length === 0 ? 'Checks passed' : `${hardFailures.length} check(s) failed`,
      diagnostics: hardFailures.length ? diagnostics : null,
      checks,
    });

    if (hardFailures.length === 0) {
      return { passed: true, revision: current, checks };
    }

    if (round >= maxRepairs) {
      if (s.spec.budgets.onExhausted === 'pause') {
        if (params.unit) {
          if (params.onHead) {
            const unitState = getUnit(s.writer.db, params.unit.id);
            const keepReverify = unitState?.status === 'done' && unitState.needsReverify;
            updateUnit(
              s.writer,
              params.unit.id,
              keepReverify ? { repairAttempts: round } : { status: 'paused', repairAttempts: round },
            );
          } else {
            updateUnit(s.writer, params.unit.id, { status: 'paused', branch: current, repairAttempts: round });
          }
        }
        throw new MigrationPausedError(params.scope, params.unit?.id ?? null, round, diagnostics.slice(0, 500));
      }
      return { passed: false, revision: current, checks };
    }

    if (params.unit) {
      updateUnit(
        s.writer,
        params.unit.id,
        params.onHead ? { repairAttempts: round + 1 } : { repairAttempts: round + 1, branch: current },
      );
    }

    const guidance = activeGuidanceFor(s.writer.db, params.unit?.id);
    const diff = await s.git.diff(params.base, current, params.unit ? [params.unit.root] : undefined);
    const sourceFiles = params.unit
      ? [...new Set(params.unit.tasks.flatMap(t => t.sources))]
      : [];
    const sourceContext = sourceFiles.length ? await s.source.context(sourceFiles) : undefined;

    current = await s.git.checkout(current, async cwd => {
      const { attemptId } = await dispatchAttempt(s, {
        kind: 'repair',
        unitId: params.unit?.id ?? null,
        base: current,
        cwd,
        priority: params.priority,
        signal,
        assignment: {
          role: 'worker',
          job: 'repair',
          workId: `${params.name}:repair:${round + 1}`,
          attempt: round + 1,
          architecture: params.plan.architecture,
          unit: params.unit
            ? {
                id: params.unit.id,
                root: params.unit.root,
                contract: params.unit.contract,
                packageName: params.unit.packageName,
                dependsOn: params.unit.dependsOn,
              }
            : undefined,
          upstreamContracts: params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined,
          scope: params.unit ? [params.unit.root] : ['.'],
          guidance,
          sourceContext,
          targetDiff: diff,
          diagnostics,
        },
      });
      const { revision } = await s.git.commitWorktree(cwd, current, `${params.name}:repair:${round + 1}`, {
        unitId: params.unit?.id,
        attemptId,
        kind: repairKind,
      });
      if (revision.commit !== current.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
      return revision;
    });
  }
  throw new Error(`Unreachable check loop exit for ${params.name}`);
}

async function runReviewLoop(
  s: Services,
  params: {
    readonly scope: 'unit' | 'workspace';
    readonly name: string;
    readonly base: Revision;
    readonly subject: Revision;
    readonly plan: Plan;
    readonly unit?: Unit;
    readonly priority?: number;
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly openFindings: readonly Issue[] }> {
  const maxRounds = s.spec.budgets.maxReviewRounds;
  let current = params.subject;

  for (let round = 0; round <= maxRounds; round++) {
    signal.throwIfAborted();
    const scopePaths = params.unit ? [params.unit.root] : ['.'];
    const diff = await s.git.diff(params.base, current, params.unit ? [params.unit.root] : undefined);
    const sourceFiles = params.unit
      ? [...new Set(params.unit.tasks.flatMap(t => t.sources))]
      : [];
    const sourceContext = sourceFiles.length ? await s.source.context(sourceFiles) : s.source.overview;
    const guidance = activeGuidanceFor(s.writer.db, params.unit?.id);

    const { output } = await s.git.checkout(current, cwd => dispatchAttempt(s, {
      kind: 'review',
      unitId: params.unit?.id ?? null,
      base: current,
      cwd,
      priority: params.priority,
      signal,
      assignment: {
        role: 'reviewer',
        job: 'review',
        workId: `${params.name}:review:${round + 1}`,
        attempt: round + 1,
        architecture: params.plan.architecture,
        unit: params.unit
          ? {
              id: params.unit.id,
              root: params.unit.root,
              contract: params.unit.contract,
              packageName: params.unit.packageName,
              dependsOn: params.unit.dependsOn,
            }
          : undefined,
        upstreamContracts: params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined,
        scope: scopePaths,
        guidance,
        sourceContext,
        targetDiff: diff,
      },
    }));

    const actionable: Issue[] = output.findings.filter(blockingFinding);
    if (output.status === 'failed' && !actionable.length) {
      actionable.push({
        id: `review-failed-${round + 1}`,
        message: output.summary || `Review failed for ${params.name}`,
        paths: [...scopePaths],
        severity: 'major',
      });
    }

    if (!actionable.length) {
      return { passed: true, revision: current, openFindings: [] };
    }

    if (round >= maxRounds) {
      if (s.spec.budgets.onExhausted === 'pause') {
        if (params.unit) {
          updateUnit(s.writer, params.unit.id, { status: 'paused', branch: current, reviewRounds: round });
        }
        throw new MigrationPausedError(
          `review:${params.scope}`,
          params.unit?.id ?? null,
          round,
          actionable.map(item => item.message).join('; ').slice(0, 500),
        );
      }
      return { passed: false, revision: current, openFindings: actionable };
    }

    if (params.unit) {
      updateUnit(s.writer, params.unit.id, { reviewRounds: round + 1, branch: current });
    }

    current = await s.git.checkout(current, async cwd => {
      const { attemptId } = await dispatchAttempt(s, {
        kind: 'repair',
        unitId: params.unit?.id ?? null,
        base: current,
        cwd,
        priority: params.priority,
        signal,
        assignment: {
          role: 'worker',
          job: 'repair',
          workId: `${params.name}:review-fix:${round + 1}`,
          attempt: round + 1,
          architecture: params.plan.architecture,
          unit: params.unit
            ? {
                id: params.unit.id,
                root: params.unit.root,
                contract: params.unit.contract,
                packageName: params.unit.packageName,
                dependsOn: params.unit.dependsOn,
              }
            : undefined,
          upstreamContracts: params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined,
          scope: [...new Set(actionable.flatMap(item => item.paths))],
          guidance,
          sourceContext,
          targetDiff: diff,
          findings: actionable,
        },
      });
      const { revision } = await s.git.commitWorktree(cwd, current, `${params.name}:review-fix:${round + 1}`, {
        unitId: params.unit?.id,
        attemptId,
        kind: params.scope === 'workspace' ? 'finalize' : 'repair',
      });
      if (revision.commit !== current.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
      return revision;
    });

    const verified = await runCheckAndRepair(
      s,
      {
        scope: params.scope,
        name: `${params.name}:recheck:${round + 1}`,
        base: params.base,
        subject: current,
        plan: params.plan,
        unit: params.unit,
        priority: params.priority,
      },
      signal,
    );
    current = verified.revision;
  }
  throw new Error(`Unreachable review loop exit for ${params.name}`);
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
    overview: s.source.overview,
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
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    try {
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
          previousError: lastError,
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
        lastError = output.summary || 'Planner returned failed status';
        continue;
      }
      const validated = validator(s.spec, s.source, output.plan);
      savePlan(s.writer, validated);
      await s.git.setRef(`${s.git.runPrefix}/checkpoints/plan`, base);
      recordCheckpoint(s.writer, { name: 'plan', stage: 1, revision: base });
      return;
    } catch (error) {
      if (error instanceof SemanticCorrection) {
        lastError = error.message;
        continue;
      }
      throw error;
    }
  }
  throw new Error(`No valid plan produced: ${lastError ?? 'exhausted attempts'}`);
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
          deliverables: assets.map(a => a.target),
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

async function runTask(
  s: Services,
  plan: Plan,
  unit: Unit,
  task: Task,
  unitBranch: UnitBranch,
  priority: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const existing = getTask(s.writer.db, task.id);
  if (existing?.status === 'done') return;

  const lockOwner = `task:${unit.id}:${task.id}`;
  await s.locks.acquire(lockOwner, task.paths, signal);
  try {
    signal.throwIfAborted();
    const taskBase = unitBranch.current();
    const guidance = activeGuidanceFor(s.writer.db, unit.id, task.id);
    const sourceContext = await s.source.context(task.sources, task.ranges);
    const upstream = upstreamContractsFor(plan, unit);
    const maxRetries = s.spec.budgets.maxRepairAttempts;
    let attemptNo = existing?.attempts ?? 0;
    let previousError: string | undefined;
    let taskCandidate: Revision | undefined;
    let attemptId: number | undefined;

    for (let round = 0; round <= maxRetries; round++) {
      signal.throwIfAborted();
      attemptNo += 1;
      updateTask(s.writer, task.id, { status: 'running', baseCommit: taskBase.commit, attempts: attemptNo });

      const outcome = await s.git.checkout(taskBase, async cwd => {
        const { attemptId: id, output } = await dispatchAttempt(s, {
          kind: 'task',
          unitId: unit.id,
          taskId: task.id,
          base: taskBase,
          cwd,
          priority,
          signal,
          assignment: {
            role: 'worker',
            job: 'task',
            workId: `task:${task.id}`,
            attempt: attemptNo,
            architecture: plan.architecture,
            unit: {
              id: unit.id,
              root: unit.root,
              contract: unit.contract,
              packageName: unit.packageName,
              dependsOn: unit.dependsOn,
            },
            upstreamContracts: upstream,
            task: {
              id: task.id,
              description: task.description,
              sources: task.sources,
              paths: task.paths,
              dependsOn: task.dependsOn,
              ranges: task.ranges,
            },
            scope: task.paths,
            guidance,
            sourceContext,
            previousError,
          },
        });
        if (output.status !== 'pass') {
          return {
            passed: false as const,
            error: output.summary || `Task ${task.id} returned failed status`,
          };
        }
        const { revision } = await s.git.commitWorktree(
          cwd,
          taskBase,
          `task(${unit.id}/${task.id}): ${task.description.split('\n')[0].slice(0, 72)}`,
          { unitId: unit.id, taskId: task.id, attemptId: id, kind: 'task' },
        );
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
          updateTask(s.writer, task.id, { status: 'paused' });
          updateUnit(s.writer, unit.id, { status: 'paused' });
          throw new MigrationPausedError('task', task.id, round, previousError.slice(0, 500));
        }
        updateTask(s.writer, task.id, { status: 'failed' });
        return;
      }
    }

    if (!taskCandidate || attemptId === undefined) {
      throw new Error(`Task ${task.id} exhausted retries without producing output`);
    }

    let finalCandidate = taskCandidate;
    if (s.spec.checks.review === 'task') {
      const maxRounds = s.spec.budgets.maxReviewRounds;
      for (let round = 0; round <= maxRounds; round++) {
        const diff = await s.git.diff(taskBase, finalCandidate, task.paths);
        const { output: reviewOutput } = await s.git.checkout(finalCandidate, cwd => dispatchAttempt(s, {
          kind: 'review',
          unitId: unit.id,
          taskId: task.id,
          base: finalCandidate,
          cwd,
          priority,
          signal,
          assignment: {
            role: 'reviewer',
            job: 'review',
            workId: `task:${task.id}:review:${round + 1}`,
            attempt: round + 1,
            architecture: plan.architecture,
            unit: {
              id: unit.id,
              root: unit.root,
              contract: unit.contract,
              packageName: unit.packageName,
              dependsOn: unit.dependsOn,
            },
            task: {
              id: task.id,
              description: task.description,
              sources: task.sources,
              paths: task.paths,
              dependsOn: task.dependsOn,
              ranges: task.ranges,
            },
            scope: task.paths,
            guidance,
            sourceContext,
            targetDiff: diff,
          },
        }));
        const findings = reviewOutput.findings.filter(blockingFinding);
        if (reviewOutput.status === 'failed' && !findings.length) {
          findings.push({
            id: `task-review-failed-${round + 1}`,
            message: reviewOutput.summary || `Review failed for task ${task.id}`,
            paths: [...task.paths],
            severity: 'major',
          });
        }
        if (!findings.length) break;
        if (round >= maxRounds) {
          if (s.spec.budgets.onExhausted === 'pause') {
            updateTask(s.writer, task.id, { status: 'paused' });
            updateUnit(s.writer, unit.id, { status: 'paused' });
            throw new MigrationPausedError('task', task.id, round, findings.map(f => f.message).join('; '));
          }
          break;
        }
        finalCandidate = await s.git.checkout(finalCandidate, async cwd => {
          const { attemptId: fixId } = await dispatchAttempt(s, {
            kind: 'repair',
            unitId: unit.id,
            taskId: task.id,
            base: finalCandidate,
            cwd,
            priority,
            signal,
            assignment: {
              role: 'worker',
              job: 'repair',
              workId: `task:${task.id}:fix:${round + 1}`,
              attempt: round + 1,
              architecture: plan.architecture,
              unit: {
                id: unit.id,
                root: unit.root,
                contract: unit.contract,
                packageName: unit.packageName,
                dependsOn: unit.dependsOn,
              },
              scope: task.paths,
              guidance,
              sourceContext,
              targetDiff: diff,
              findings,
            },
          });
          const { revision } = await s.git.commitWorktree(cwd, finalCandidate, `task-fix(${unit.id}/${task.id})`, {
            unitId: unit.id,
            taskId: task.id,
            attemptId: fixId,
            kind: 'task',
          });
          if (revision.commit !== finalCandidate.commit) setAttemptCommit(s.writer, fixId, revision.commit);
          return revision;
        });
      }
    }

    const committed = await unitBranch.commit(
      taskBase,
      finalCandidate,
      {
        unitId: unit.id,
        taskId: task.id,
        attemptId,
        message: `task(${unit.id}/${task.id}): ${task.description.split('\n')[0].slice(0, 72)}`,
      },
      signal,
    );
    if (committed) setAttemptCommit(s.writer, attemptId, committed.commit);
    updateTask(s.writer, task.id, { status: 'done', commitSha: committed?.commit ?? null });
  } catch (error) {
    if (error instanceof MigrationPausedError || error instanceof ReplanRequestedError || signal.aborted) {
      const currentTask = getTask(s.writer.db, task.id);
      if (currentTask && currentTask.status !== 'done' && currentTask.status !== 'paused') {
        updateTask(s.writer, task.id, { status: 'paused' });
      }
    } else {
      updateTask(s.writer, task.id, { status: 'failed' });
    }
    throw error;
  } finally {
    s.locks.release(lockOwner);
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
    await s.mainQueue.run(async () => {
      signal.throwIfAborted();
      const latestRun = getRun(s.writer.db);
      if (!latestRun?.headCommit) throw new Error(`Missing head commit while reverifying ${unit.id}`);
      const latestHead = await s.git.resolveCommit(latestRun.headCommit);
      const checked = await runCheckAndRepair(
        s,
        {
          scope: 'unit',
          name: `reverify:${unit.id}`,
          base: latestHead,
          subject: latestHead,
          plan,
          unit,
          priority: unitPriority,
          onHead: true,
        },
        signal,
      );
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
        branchTip = await mergeWithWorkerRecovery(s, {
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
      const nodes: GraphNode<Services>[] = remaining.map(taskId => {
        const member = taskById.get(taskId)!;
        const taskTail = taskDag.nodes.get(taskId)!.criticalPathTail;
        const priority = unitNode.criticalPathTail - unitNode.weight + taskTail;
        return task<Services>({
          id: taskId,
          lane: 'task',
          dependsOn: member.dependsOn.filter(dep => remainingSet.has(dep)),
          weight: priority,
          run: ctx => runTask(s, plan, unit, member, unitBranch, priority, ctx.signal),
        });
      });
      await runGraph(`tasks:${unit.id}`, nodes, s, signal, true);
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
    }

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
        let mergedRev = await mergeWithWorkerRecovery(s, {
          base: forkBase,
          ours: latestHead,
          theirs: branchTip,
          unit,
          unitId: unit.id,
          plan,
          message: `unit(${unit.id}): merge verified unit`,
          kind: 'merge',
          priority: unitPriority,
          signal,
        });
        const changedOnMain = await s.git.changed(latestHead, mergedRev);
        if (s.reconcile && changedOnMain.length) {
          mergedRev = await formatAndReconcile(s, mergedRev, [], `reconcile:${unit.id}`, signal, unit.id, 'check');
        }

        const upstreamRoots = plan.units
          .filter(candidate => unit.dependsOn.includes(candidate.id))
          .map(candidate => candidate.root);
        const concurrentOverlap = concurrentChanges.some(
          file => pathsOverlap(unit.root, file)
            || changedOnMain.includes(file)
            || upstreamRoots.some(root => pathsOverlap(root, file)),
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
              priority: unitPriority,
              onHead: true,
            },
            signal,
          );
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

function selectTargetUnits(plan: Plan, dag: DagPlan, untilUnit?: string): Unit[] {
  const byId = new Map(plan.units.map(u => [u.id, u]));
  if (!untilUnit) return dag.topologicalOrder.map(id => byId.get(id)!);
  if (!byId.has(untilUnit)) throw new Error(`Unknown stop unit: ${untilUnit}`);
  return dag.topologicalOrder
    .filter(id => id === untilUnit || dag.nodes.get(id)?.downstreamIds.includes(untilUnit))
    .map(id => byId.get(id)!);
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
    let pendingReplan: { unitId: string; reason: string } | undefined;
    const passController = new AbortController();
    const onAbort = () => passController.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const nodes: GraphNode<Services>[] = needed.map(unit => task<Services>({
        id: unit.id,
        lane: 'unit',
        dependsOn: unit.dependsOn.filter(dep => remainingIds.has(dep)),
        weight: dag.nodes.get(unit.id)!.criticalPathTail,
        run: async ctx => {
          try {
            await runUnit(s, plan, unit, dag, ctx.signal);
          } catch (error) {
            if (error instanceof ReplanRequestedError && !pendingReplan) {
              pendingReplan = { unitId: error.unitId, reason: error.reason };
              passController.abort(error);
              return;
            }
            throw error;
          }
        },
      }));
      await runGraph('units', nodes, s, passController.signal, true);
    } catch (error) {
      if (!pendingReplan) throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }

    if (pendingReplan) {
      signal.throwIfAborted();
      await replanUnit(s, pendingReplan.unitId, pendingReplan.reason, signal);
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

  const workspaceChecked = await runCheckAndRepair(
    s,
    {
      scope: 'workspace',
      name: 'workspace',
      base: headRev,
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
    const skeletonCp = getCheckpoint(s.writer.db, 'skeleton');
    const reviewBase = skeletonCp ? { commit: skeletonCp.commit, tree: skeletonCp.tree } : headRev;
    const reviewed = await runReviewLoop(
      s,
      { scope: 'workspace', name: 'workspace', base: reviewBase, subject: headRev, plan },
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
