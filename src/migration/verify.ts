import {
  blockingFinding,
  countScopedLines,
  deriveUnitScopeFromTasks,
  mergeSourceRanges,
  type CheckResult,
  type Issue,
  type Plan,
  type Revision,
  type Source,
  type SourceRange,
  type Task,
  type Unit,
} from '../contracts.ts';
import {
  activeGuidanceFor,
  finishAttempt,
  getUnit,
  setAttemptCommit,
  startAttempt,
  updateAttemptChecks,
  updateTask,
  updateUnit,
  type AttemptScope,
} from '../state/store.ts';
import { dispatchAttempt, toTaskRef, toUnitRef, upstreamContractsFor } from './dispatch.ts';
import type { DiffStatEntry, Git } from '../workspace/index.ts';
import { MigrationPausedError, type Services, type StageContext } from './services.ts';

export const UNIT_RAW_CONTEXT_MAX_FILES = 20;
export const UNIT_RAW_CONTEXT_MAX_LINES = 4_000;
export const TARGET_DIFF_MAX_FILES = 25;
export const TARGET_DIFF_MAX_LINES = 2_000;
export const TARGET_DIFF_MAX_CHARS = 64 * 1024;
export const TARGET_DIFF_SUMMARY_MAX_FILES = 200;

function formatTargetDiffSummary(stats: readonly DiffStatEntry[]): string {
  const listed = stats.slice(0, TARGET_DIFF_SUMMARY_MAX_FILES);
  const remainder = stats.length - listed.length;
  return [
    `Target diff summary (${stats.length} changed files; inspect target files directly in cwd):`,
    ...listed.map(entry => (entry.binary ? `- ${entry.path} (binary)` : `- ${entry.path} (+${entry.added}/-${entry.deleted})`)),
    ...(remainder > 0 ? [`... and ${remainder} more changed files`] : []),
  ].join('\n');
}

export async function boundedTargetDiff(
  git: Pick<Git, 'diff' | 'diffStat'>,
  base: Revision,
  current: Revision,
  scopePaths?: readonly string[],
): Promise<string> {
  const stats = await git.diffStat(base, current, scopePaths);
  if (!stats.length) return '';
  const totalLines = stats.reduce((sum, entry) => sum + entry.added + entry.deleted, 0);
  if (
    stats.length > TARGET_DIFF_MAX_FILES
    || totalLines > TARGET_DIFF_MAX_LINES
    || stats.some(entry => entry.binary)
  ) {
    return formatTargetDiffSummary(stats);
  }
  const fullDiff = await git.diff(base, current, scopePaths);
  if (fullDiff.length > TARGET_DIFF_MAX_CHARS) {
    return formatTargetDiffSummary(stats);
  }
  return fullDiff;
}

export async function loadUnitSourceContext(
  source: Source,
  plan: Plan,
  unit: Unit,
  fallbackToCommunityGraph = false,
): Promise<string | undefined> {
  const skipped = new Set(plan.skippedSources.map(item => item.path));
  const candidateFiles = unit.tasks.length
    ? [...new Set(unit.tasks.flatMap(task => task.sources))]
    : (unit.sources ?? []);
  const files = candidateFiles.filter(file => !skipped.has(file));
  if (!files.length) {
    return fallbackToCommunityGraph
      ? JSON.stringify(source.communityGraph())
      : undefined;
  }

  const activeSet = new Set(files);
  const partialRanges: SourceRange[] = unit.sources?.length || unit.ranges?.length
    ? mergeSourceRanges((unit.ranges ?? []).filter(range => activeSet.has(range.path)))
    : deriveUnitScopeFromTasks(unit.tasks, activeSet).ranges;
  const ownedLines = countScopedLines(files, partialRanges, source.lines);

  if (files.length > UNIT_RAW_CONTEXT_MAX_FILES || ownedLines > UNIT_RAW_CONTEXT_MAX_LINES) {
    return JSON.stringify(source.unitGraph(files, partialRanges.length ? partialRanges : undefined));
  }

  return source.context(files, partialRanges.length ? partialRanges : undefined);
}

function formatCheckDiagnostics(checks: readonly CheckResult[]): string {
  return checks
    .filter(item => !item.passed)
    .map(item => {
      const logLine = item.logDir && !item.output.includes(item.logDir) ? `Logs: ${item.logDir}\n` : '';
      return `[${item.name} (${item.severity}, exit ${item.exitCode ?? 'n/a'})]\n${logLine}${item.output}`;
    })
    .join('\n\n');
}

export async function formatAndReconcile(
  s: Services,
  rev: Revision,
  paths: readonly string[],
  label: string,
  signal: AbortSignal,
  unitId?: string,
  kind = 'check',
  stage?: Pick<StageContext, 'git' | 'format' | 'reconcile'>,
): Promise<Revision> {
  const format = stage ? stage.format : s.format;
  const reconcile = stage ? stage.reconcile : s.reconcile;
  if (!format && !reconcile) return rev;
  const git = stage?.git ?? s.git;
  return git.checkout(rev, async cwd => {
    if (format && paths.length) await format(cwd, paths, signal);
    if (reconcile) await reconcile(cwd, signal);
    const { revision } = await git.commitWorktree(cwd, rev, label, { unitId, kind });
    return revision;
  });
}

export async function runCheckAndRepair(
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
    readonly pauseMode?: 'branch' | 'reverify' | 'post-merge';
    readonly onRevision?: (revision: Revision) => Promise<void>;
    readonly stage?: StageContext;
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly checks: readonly CheckResult[] }> {
  const git = params.stage?.git ?? s.git;
  const checkRunner = params.stage?.check ?? s.check;
  const workflow = params.stage?.workflow ?? 'migration';
  const maxRepairs = s.spec.budgets.maxRepairAttempts;
  const pauseMode = params.pauseMode ?? 'branch';
  const formatKind = params.scope === 'workspace' ? 'finalize' : 'check';
  const repairKind = params.scope === 'workspace' ? 'finalize' : 'repair';
  const attemptScope: AttemptScope = params.scope === 'scaffold'
    ? (params.stage?.scaffoldAttemptScope ?? 'setup')
    : params.scope === 'workspace'
      ? (params.stage?.finalAttemptScope ?? 'finalization')
      : (params.stage?.unitAttemptScope ?? 'unit');
  const priorRepairs = params.unit ? (getUnit(s.writer.db, params.unit.id)?.repairAttempts ?? 0) : 0;
  let current = params.subject;
  let lastFormatted = params.scope === 'workspace' || pauseMode !== 'branch' ? params.subject : params.base;

  for (let round = 0; round <= maxRepairs; round++) {
    signal.throwIfAborted();
    const changed = await git.changed(lastFormatted, current);
    if (changed.length) {
      current = await formatAndReconcile(
        s,
        current,
        changed,
        `${params.name}:format:${round}`,
        signal,
        params.unit?.id,
        formatKind,
        params.stage,
      );
      lastFormatted = current;
      await params.onRevision?.(current);
    }

    if (params.scope === 'workspace') {
      s.onPhase?.('finalizing', workflow === 'oracle' ? 'Certifying oracle' : 'Running workspace checks');
    }
    const checkAttemptId = startAttempt(s.writer, {
      unitId: params.unit?.id ?? null,
      scope: attemptScope,
      kind: 'check',
      baseCommit: current.commit,
    });
    let checks: CheckResult[];
    let latestChecks: readonly CheckResult[] = [];
    try {
      checks = await git.checkout(current, cwd => s.scheduler.runSlot(
        () => checkRunner({
          cwd,
          sourceRoot: s.source.root,
          signal,
          scope: params.scope,
          unit: params.unit,
          includeLint: params.includeLint,
          includeFormatCheck: params.includeFormatCheck,
          includeOracle: params.includeOracle,
          onCheck: params.scope === 'workspace'
            ? event => {
                if (event.phase === 'start') {
                  s.onPhase?.('finalizing', `Running workspace ${event.name}`, event.name);
                } else {
                  latestChecks = event.results;
                  updateAttemptChecks(s.writer, checkAttemptId, event.results);
                  s.onPhase?.('finalizing', `Finished workspace ${event.name}`);
                }
              }
            : undefined,
        }),
        { lane: 'work', weight: params.priority ?? 1, signal },
      ));
      signal.throwIfAborted();
    } catch (error) {
      if (params.scope === 'workspace') {
        s.onPhase?.('finalizing', 'Workspace verification stopped');
      }
      finishAttempt(s.writer, checkAttemptId, {
        status: signal.aborted ? 'cancelled' : 'failed',
        diagnostics: error instanceof Error ? error.message : String(error),
        ...(latestChecks.length ? { checks: latestChecks } : {}),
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
          const totalRepairs = priorRepairs + round;
          if (pauseMode === 'reverify') {
            updateUnit(s.writer, params.unit.id, { repairAttempts: totalRepairs });
          } else if (pauseMode === 'post-merge') {
            await git.setRef(`${git.runPrefix}/units/${params.unit.id}`, current);
            updateUnit(s.writer, params.unit.id, {
              status: 'paused',
              baseCommit: params.base.commit,
              branch: current,
              repairAttempts: totalRepairs,
            });
          } else {
            await git.setRef(`${git.runPrefix}/units/${params.unit.id}`, current);
            updateUnit(s.writer, params.unit.id, {
              status: 'paused',
              branch: current,
              repairAttempts: totalRepairs,
            });
          }
        }
        throw new MigrationPausedError(params.scope, params.unit?.id ?? null, round, diagnostics.slice(0, 500));
      }
      return { passed: false, revision: current, checks };
    }

    if (params.unit) {
      const nextRepairs = priorRepairs + round + 1;
      if (pauseMode === 'branch') {
        await git.setRef(`${git.runPrefix}/units/${params.unit.id}`, current);
        updateUnit(s.writer, params.unit.id, { repairAttempts: nextRepairs, branch: current });
      } else {
        updateUnit(s.writer, params.unit.id, { repairAttempts: nextRepairs });
      }
    }

    const guidance = activeGuidanceFor(s.writer.db, params.unit?.id, undefined, {
      excludeOracle: params.stage?.excludeOracleGuidance,
    });
    const diff = await boundedTargetDiff(git, params.base, current, params.unit ? [params.unit.root] : undefined);
    const sourceContext = params.unit
      ? await loadUnitSourceContext(s.source, params.plan, params.unit)
      : undefined;
    const oracleLogDirs = [...new Set(checks.filter(item => !item.passed && item.logDir).map(item => item.logDir!))];
    const oracleLogDir = oracleLogDirs.at(-1);

    if (params.scope === 'workspace') {
      s.onPhase?.('finalizing', `Repairing workspace (attempt ${round + 1})`);
    }
    const useVerifyMcp = Boolean(
      s.startVerifyMcp && (params.scope === 'workspace' || params.stage?.enableVerifyMcpOnAllScopes),
    );
    current = await git.checkout(current, async cwd => {
      const verifyMcp = useVerifyMcp && s.startVerifyMcp
        ? await s.startVerifyMcp({
            cwd,
            sourceRoot: s.source.root,
            check: checkRunner,
            signal,
            oracleLogDirs,
            includeOracle: params.includeOracle,
          })
        : undefined;
      const details: Record<string, unknown> = verifyMcp
        ? {
            verifyMcp: true,
            ...(oracleLogDirs.length ? { oracleLogDirs } : {}),
          }
        : oracleLogDir
          ? { oracleLogDir, oracleLogDirs }
          : {};
      try {
        const { attemptId } = await dispatchAttempt(s, {
          kind: 'repair',
          scope: attemptScope,
          unitId: params.unit?.id ?? null,
          base: current,
          cwd,
          priority: params.priority,
          oracleLogDir: verifyMcp ? undefined : oracleLogDir,
          verifyMcp,
          signal,
          assignment: {
            ...(workflow === 'oracle' ? { workflow } : {}),
            role: 'worker',
            job: 'repair',
            workId: `${params.name}:repair:${round + 1}`,
            attempt: round + 1,
            architecture: params.plan.architecture,
            unit: params.unit ? toUnitRef(params.unit) : undefined,
            upstreamContracts: params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined,
            scope: params.unit ? [params.unit.root] : ['.'],
            guidance,
            sourceContext,
            targetDiff: diff,
            diagnostics,
            ...(Object.keys(details).length ? { details } : {}),
          },
        });
        const { revision } = await git.commitWorktree(cwd, current, `${params.name}:repair:${round + 1}`, {
          unitId: params.unit?.id,
          attemptId,
          kind: repairKind,
        });
        if (revision.commit !== current.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
        return revision;
      } finally {
        await verifyMcp?.close();
      }
    });
    await params.onRevision?.(current);
  }
  throw new Error(`Unreachable check loop exit for ${params.name}`);
}

export async function runReviewLoop(
  s: Services,
  params: {
    readonly scope: 'task' | 'unit' | 'workspace';
    readonly name: string;
    readonly base: Revision;
    readonly subject: Revision;
    readonly plan: Plan;
    readonly unit?: Unit;
    readonly task?: Task;
    readonly priority?: number;
    readonly onRevision?: (revision: Revision) => Promise<void>;
    readonly stage?: StageContext;
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly openFindings: readonly Issue[] }> {
  const git = params.stage?.git ?? s.git;
  const workflow = params.stage?.workflow ?? 'migration';
  const maxRounds = s.spec.budgets.maxReviewRounds;
  const attemptScope: AttemptScope = params.scope === 'workspace'
    ? (params.stage?.finalAttemptScope ?? 'finalization')
    : (params.stage?.unitAttemptScope ?? 'unit');
  const priorReviews = params.unit && params.scope === 'unit'
    ? (getUnit(s.writer.db, params.unit.id)?.reviewRounds ?? 0)
    : 0;
  let current = params.subject;

  for (let round = 0; round <= maxRounds; round++) {
    signal.throwIfAborted();
    const scopePaths = params.task
      ? params.task.paths
      : params.unit
        ? [params.unit.root]
        : ['.'];
    const diffPaths = params.task
      ? params.task.paths
      : params.unit
        ? [params.unit.root]
        : undefined;
    const diff = await boundedTargetDiff(git, params.base, current, diffPaths);
    const sourceContext = params.task
      ? await s.source.context(params.task.sources, params.task.ranges)
      : params.unit
        ? await loadUnitSourceContext(s.source, params.plan, params.unit, true)
        : JSON.stringify(s.source.communityGraph());
    const guidance = activeGuidanceFor(s.writer.db, params.unit?.id, params.task?.id, {
      excludeOracle: params.stage?.excludeOracleGuidance,
    });
    const unitRef = params.unit ? toUnitRef(params.unit) : undefined;
    const taskRef = params.task ? toTaskRef(params.task) : undefined;
    const upstreamContracts = params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined;

    if (params.scope === 'workspace') {
      s.onPhase?.('finalizing', `Reviewing workspace (round ${round + 1})`);
    }
    const { output } = await git.checkout(current, cwd => dispatchAttempt(s, {
      kind: 'review',
      scope: attemptScope,
      unitId: params.unit?.id ?? null,
      taskId: params.task?.id ?? null,
      base: current,
      cwd,
      priority: params.priority,
      signal,
      assignment: {
        ...(workflow === 'oracle' ? { workflow } : {}),
        role: 'reviewer',
        job: 'review',
        workId: `${params.name}:review:${round + 1}`,
        attempt: round + 1,
        architecture: params.plan.architecture,
        unit: unitRef,
        upstreamContracts,
        task: taskRef,
        scope: scopePaths,
        guidance,
        sourceContext,
        targetDiff: diff,
      },
    }));

    const actionable: Issue[] = output.findings.filter(blockingFinding);
    if (output.status === 'failed' && !actionable.length) {
      actionable.push({
        id: `${params.scope}-review-failed-${round + 1}`,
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
        const detail = actionable.map(item => item.message).join('; ').slice(0, 500);
        if (params.scope === 'task' && params.task) {
          updateTask(s.writer, params.task.id, { status: 'paused' });
          if (params.unit) updateUnit(s.writer, params.unit.id, { status: 'paused' });
          throw new MigrationPausedError('task', params.task.id, round, detail);
        }
        if (params.unit) {
          await git.setRef(`${git.runPrefix}/units/${params.unit.id}`, current);
          updateUnit(s.writer, params.unit.id, {
            status: 'paused',
            branch: current,
            reviewRounds: priorReviews + round,
          });
        }
        throw new MigrationPausedError(`review:${params.scope}`, params.unit?.id ?? null, round, detail);
      }
      return { passed: false, revision: current, openFindings: actionable };
    }

    if (params.unit && params.scope === 'unit') {
      await git.setRef(`${git.runPrefix}/units/${params.unit.id}`, current);
      updateUnit(s.writer, params.unit.id, { reviewRounds: priorReviews + round + 1, branch: current });
    }

    const fixScope = params.scope === 'task'
      ? scopePaths
      : [...new Set(actionable.flatMap(item => item.paths))];
    const commitMessage = params.scope === 'task' && params.unit && params.task
      ? `task-fix(${params.unit.id}/${params.task.id})`
      : `${params.name}:review-fix:${round + 1}`;
    const commitKind = params.scope === 'workspace'
      ? 'finalize'
      : params.scope === 'task'
        ? 'task'
        : 'repair';

    if (params.scope === 'workspace') {
      s.onPhase?.('finalizing', `Fixing workspace review findings (round ${round + 1})`);
    }
    current = await git.checkout(current, async cwd => {
      const { attemptId } = await dispatchAttempt(s, {
        kind: 'repair',
        scope: attemptScope,
        unitId: params.unit?.id ?? null,
        taskId: params.task?.id ?? null,
        base: current,
        cwd,
        priority: params.priority,
        signal,
        assignment: {
          ...(workflow === 'oracle' ? { workflow } : {}),
          role: 'worker',
          job: 'repair',
          workId: `${params.name}:review-fix:${round + 1}`,
          attempt: round + 1,
          architecture: params.plan.architecture,
          unit: unitRef,
          upstreamContracts,
          task: taskRef,
          scope: fixScope,
          guidance,
          sourceContext,
          targetDiff: diff,
          findings: actionable,
        },
      });
      const { revision } = await git.commitWorktree(cwd, current, commitMessage, {
        unitId: params.unit?.id,
        taskId: params.task?.id,
        attemptId,
        kind: commitKind,
      });
      if (revision.commit !== current.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
      return revision;
    });
    await params.onRevision?.(current);

    if (params.scope !== 'task') {
      const verified = await runCheckAndRepair(
        s,
        {
          scope: params.scope,
          name: `${params.name}:recheck:${round + 1}`,
          base: params.base,
          subject: current,
          plan: params.plan,
          unit: params.unit,
          includeFormatCheck: params.scope === 'workspace',
          priority: params.priority,
          onRevision: params.onRevision,
          stage: params.stage,
        },
        signal,
      );
      current = verified.revision;
      if (!verified.passed) {
        return { passed: false, revision: current, openFindings: actionable };
      }
    }
  }
  throw new Error(`Unreachable review loop exit for ${params.name}`);
}
