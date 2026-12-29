import { dirname as posixDirname } from 'node:path/posix';
import {
  blockingFinding,
  compareText,
  inScope,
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
  computeUnitSourceLines,
  resolveTaskSourceRanges,
  resolveUnitSymbolRangesForSource,
} from '../knowledge/plan-audit.ts';
import {
  activeGuidanceFor,
  finishAttempt,
  getUnit,
  setAttemptCommit,
  setRunHead,
  startAttempt,
  updateTask,
  updateUnit,
} from '../state/store.ts';
import { dependencyBreaksFor, dispatchAttempt, toTaskRef, toUnitRef, upstreamContractsFor } from './dispatch.ts';
import { MigrationPausedError, type Services } from './services.ts';
import {
  buildWorkspaceFixContext,
  compactWorkspaceRepairDetails,
  formatWorkspaceDiffSummary,
  prepareWorkspaceIntegrationBrief,
  summarizeWorkspaceChecks,
} from './workspace-review.ts';

function formatCheckDiagnostics(checks: readonly CheckResult[]): string {
  return checks
    .filter(item => !item.passed)
    .map(item => `[${item.name} (${item.severity}, exit ${item.exitCode ?? 'n/a'})]\n${item.output}`)
    .join('\n\n');
}

const MAX_INLINE_CONTEXT_FILES = 20;
const MAX_INLINE_CONTEXT_LINES = 2_000;
const MAX_INLINE_DIFF_FILES = 50;
const DIFF_SUMMARY_SAMPLE_FILES = 100;
const DIFF_SUMMARY_TOP_DIRS = 30;

async function persistWorkspaceHead(s: Services, revision: Revision): Promise<void> {
  await s.git.setRef(`${s.git.runPrefix}/head`, revision);
  setRunHead(s.writer, revision, 'running');
}

async function unitSourceContext(source: Source, plan: Plan, unit: Unit): Promise<string | undefined> {
  const skipped = new Set(plan.skippedSources.map(item => item.path));
  const unitSymbolRanges = await resolveUnitSymbolRangesForSource(
    source,
    unit.sourceSymbols?.filter(selection => !skipped.has(selection.path)),
  );
  const unitRangesByFile = new Map<string, SourceRange[]>();
  for (const range of unitSymbolRanges ?? []) {
    const list = unitRangesByFile.get(range.path);
    if (list) list.push(range);
    else unitRangesByFile.set(range.path, [range]);
  }
  let files: string[];
  let ranges: readonly SourceRange[] | undefined;
  if (unit.tasks.length > 0) {
    files = [...new Set(unit.tasks.flatMap(task => task.sources))]
      .filter(file => !skipped.has(file))
      .sort(compareText);
    const taskRanges: SourceRange[] = [];
    let hasEffectiveRanges = false;
    for (const file of files) {
      const explicit: SourceRange[] = [];
      let hasWholeTask = false;
      for (const task of unit.tasks) {
        if (!task.sources.includes(file)) continue;
        const matched = (task.ranges ?? []).filter(r => r.path === file);
        if (matched.length) {
          hasEffectiveRanges = true;
          for (const r of matched) explicit.push(r);
        } else {
          hasWholeTask = true;
        }
      }
      if (hasWholeTask) {
        const owned = unitRangesByFile.get(file);
        if (owned?.length) {
          hasEffectiveRanges = true;
          for (const r of owned) taskRanges.push(r);
        } else {
          const count = source.lines.get(file) ?? 0;
          if (count > 0) taskRanges.push({ path: file, start: 1, end: count });
        }
      } else {
        for (const r of explicit) taskRanges.push(r);
      }
    }
    ranges = hasEffectiveRanges ? taskRanges : unitSymbolRanges;
  } else {
    files = unit.sources.filter(file => !skipped.has(file));
    ranges = unitSymbolRanges;
  }
  if (!files.length) return undefined;
  const totalLines = computeUnitSourceLines(files, ranges, source.lines);
  if (files.length > MAX_INLINE_CONTEXT_FILES || totalLines > MAX_INLINE_CONTEXT_LINES) {
    return JSON.stringify(await source.unitGraph(files, ranges));
  }
  if (!ranges?.length) return source.context(files);
  const rangedFiles = new Set(ranges.map(range => range.path));
  const fullRanges: SourceRange[] = [...ranges];
  for (const file of files) {
    if (rangedFiles.has(file)) continue;
    const count = source.lines.get(file) ?? 0;
    if (count > 0) fullRanges.push({ path: file, start: 1, end: count });
  }
  return source.context(files, fullRanges);
}

async function boundedTargetDiff(
  s: Services,
  base: Revision,
  head: Revision,
  paths?: readonly string[],
  plan?: Plan,
): Promise<string> {
  if (base.tree === head.tree) return '';
  const allChanged = await s.git.changed(base, head);
  const scopedChanged = paths?.length
    ? allChanged.filter(file => inScope(paths, file))
    : allChanged;
  if (!scopedChanged.length) return '';
  if (scopedChanged.length <= MAX_INLINE_DIFF_FILES) {
    return s.git.diff(base, head, paths);
  }
  if (!paths?.length && plan) {
    const workspaceSummary = formatWorkspaceDiffSummary(
      scopedChanged,
      plan,
      MAX_INLINE_DIFF_FILES,
      DIFF_SUMMARY_TOP_DIRS,
    );
    if (workspaceSummary) return workspaceSummary;
  }
  const byDir = new Map<string, number>();
  for (const file of scopedChanged) {
    const dir = posixDirname(file);
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  const dirs = [...byDir.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, DIFF_SUMMARY_TOP_DIRS)
    .map(([dir, count]) => `${dir}: ${count} file(s)`);
  const sample = scopedChanged.slice(0, DIFF_SUMMARY_SAMPLE_FILES);
  return [
    `Diff omitted (${scopedChanged.length} changed files exceed inline diff threshold ${MAX_INLINE_DIFF_FILES}; inspect files directly in target checkout).`,
    `Changed directories: ${dirs.join(', ')}`,
    `Sample changed files:\n${sample.join('\n')}`,
  ].join('\n');
}

export async function formatAndReconcile(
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

export async function runCheckAndRepair(
  s: Services,
  params: {
    readonly scope: 'scaffold' | 'unit' | 'workspace';
    readonly name: string;
    readonly base: Revision;
    readonly subject: Revision;
    readonly formatBase?: Revision;
    readonly plan: Plan;
    readonly unit?: Unit;
    readonly includeLint?: boolean;
    readonly includeFormatCheck?: boolean;
    readonly includeOracle?: boolean;
    readonly priority?: number;
    readonly pauseMode?: 'branch' | 'reverify' | 'post-merge';
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly checks: readonly CheckResult[] }> {
  const maxRepairs = s.spec.budgets.maxRepairAttempts;
  const pauseMode = params.pauseMode ?? 'branch';
  const formatKind = params.scope === 'workspace' ? 'finalize' : 'check';
  const repairKind = params.scope === 'workspace' ? 'finalize' : 'repair';
  const priorRepairs = params.unit ? (getUnit(s.writer.db, params.unit.id)?.repairAttempts ?? 0) : 0;
  let current = params.subject;
  let lastFormatted = params.formatBase
    ?? (params.scope === 'workspace' || pauseMode !== 'branch' ? params.subject : params.base);

  for (let round = 0; round <= maxRepairs; round++) {
    signal.throwIfAborted();
    const changed = await s.git.changed(lastFormatted, current);
    if (changed.length) {
      const formatted = await formatAndReconcile(
        s,
        current,
        changed,
        `${params.name}:format:${round}`,
        signal,
        params.unit?.id,
        formatKind,
      );
      if (params.scope === 'workspace' && formatted.commit !== current.commit) {
        await persistWorkspaceHead(s, formatted);
      }
      current = formatted;
      lastFormatted = current;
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
      signal.throwIfAborted();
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
        if (params.scope === 'workspace' && current.commit !== params.subject.commit) {
          await persistWorkspaceHead(s, current);
        }
        if (params.unit) {
          const totalRepairs = priorRepairs + round;
          if (pauseMode === 'reverify') {
            updateUnit(s.writer, params.unit.id, { repairAttempts: totalRepairs });
          } else if (pauseMode === 'post-merge') {
            await s.git.setRef(`${s.git.runPrefix}/units/${params.unit.id}`, current);
            updateUnit(s.writer, params.unit.id, {
              status: 'paused',
              baseCommit: params.base.commit,
              branch: current,
              repairAttempts: totalRepairs,
            });
          } else {
            await s.git.setRef(`${s.git.runPrefix}/units/${params.unit.id}`, current);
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
        await s.git.setRef(`${s.git.runPrefix}/units/${params.unit.id}`, current);
        updateUnit(s.writer, params.unit.id, { repairAttempts: nextRepairs, branch: current });
      } else {
        updateUnit(s.writer, params.unit.id, { repairAttempts: nextRepairs });
      }
    }

    const guidance = activeGuidanceFor(s.writer.db, params.unit?.id);
    const diff = await boundedTargetDiff(
      s,
      params.base,
      current,
      params.unit ? [params.unit.root] : undefined,
      params.scope === 'workspace' ? params.plan : undefined,
    );
    const sourceContext = params.unit ? await unitSourceContext(s.source, params.plan, params.unit) : undefined;
    const relevantBreaks = params.unit ? dependencyBreaksFor(params.plan, params.unit.id) : [];
    const repairDetails = params.unit
      ? (relevantBreaks.length ? { dependencyBreaks: relevantBreaks } : undefined)
      : params.scope === 'workspace'
        ? compactWorkspaceRepairDetails(params.plan)
        : undefined;

    const repaired = await s.git.checkout(current, async cwd => {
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
          unit: params.unit ? toUnitRef(params.unit) : undefined,
          upstreamContracts: params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined,
          scope: params.unit ? [params.unit.root] : ['.'],
          guidance,
          sourceContext,
          targetDiff: diff,
          diagnostics,
          ...(repairDetails ? { details: repairDetails } : {}),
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
    if (params.scope === 'workspace' && repaired.commit !== current.commit) {
      await persistWorkspaceHead(s, repaired);
    }
    current = repaired;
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
    readonly checks?: readonly CheckResult[];
    readonly includeLint?: boolean;
    readonly includeFormatCheck?: boolean;
    readonly includeOracle?: boolean;
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly openFindings: readonly Issue[] }> {
  const maxRounds = s.spec.budgets.maxReviewRounds;
  const priorReviews = params.unit && params.scope === 'unit'
    ? (getUnit(s.writer.db, params.unit.id)?.reviewRounds ?? 0)
    : 0;
  let current = params.subject;
  let latestChecks = params.checks;
  let previousRoundRevision: Revision | undefined;
  let previousFindings: readonly Issue[] | undefined;
  const workspaceBrief = params.scope === 'workspace'
    ? await prepareWorkspaceIntegrationBrief(s.spec, s.source, params.plan)
    : undefined;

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
    const diffBase = previousRoundRevision ?? params.base;
    const diff = await boundedTargetDiff(
      s,
      diffBase,
      current,
      diffPaths,
      params.scope === 'workspace' ? params.plan : undefined,
    );
    const sourceContext = params.task
      ? await s.source.context(params.task.sources, await resolveTaskSourceRanges(s.source, params.unit, params.task))
      : params.unit
        ? (await unitSourceContext(s.source, params.plan, params.unit)) ?? JSON.stringify(await s.source.clusterGraph())
        : workspaceBrief
          ? workspaceBrief.sourceContext
          : JSON.stringify(await s.source.clusterGraph());
    const guidance = activeGuidanceFor(s.writer.db, params.unit?.id, params.task?.id);
    const unitRef = params.unit ? toUnitRef(params.unit) : undefined;
    const taskRef = params.task ? toTaskRef(params.task) : undefined;
    const upstreamContracts = params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined;
    const relevantBreaks = params.unit ? dependencyBreaksFor(params.plan, params.unit.id) : [];
    const reviewDetails: Record<string, unknown> | undefined = workspaceBrief
      ? {
          ...workspaceBrief.inlineDetails,
          ...summarizeWorkspaceChecks(s.spec, latestChecks),
          ...(previousFindings?.length ? { previousFindings } : {}),
        }
      : relevantBreaks.length || previousFindings?.length
        ? {
            ...(relevantBreaks.length ? { dependencyBreaks: relevantBreaks } : {}),
            ...(previousFindings?.length ? { previousFindings } : {}),
          }
        : undefined;

    const { output } = await s.git.checkout(current, cwd => dispatchAttempt(s, {
      kind: 'review',
      unitId: params.unit?.id ?? null,
      taskId: params.task?.id ?? null,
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
        unit: unitRef,
        upstreamContracts,
        task: taskRef,
        scope: scopePaths,
        guidance,
        sourceContext,
        targetDiff: diff,
        ...(reviewDetails ? { details: reviewDetails } : {}),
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
        if (params.scope === 'workspace' && current.commit !== params.subject.commit) {
          await persistWorkspaceHead(s, current);
        }
        if (params.scope === 'task' && params.task) {
          updateTask(s.writer, params.task.id, { status: 'paused' });
          if (params.unit) updateUnit(s.writer, params.unit.id, { status: 'paused' });
          throw new MigrationPausedError('task', params.task.id, round, detail);
        }
        if (params.unit) {
          await s.git.setRef(`${s.git.runPrefix}/units/${params.unit.id}`, current);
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
      await s.git.setRef(`${s.git.runPrefix}/units/${params.unit.id}`, current);
      updateUnit(s.writer, params.unit.id, { reviewRounds: priorReviews + round + 1, branch: current });
    }

    const preFixRevision = current;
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
    const fixContext = workspaceBrief
      ? buildWorkspaceFixContext(workspaceBrief, fixScope)
      : {
          sourceContext,
          ...(relevantBreaks.length ? { details: { dependencyBreaks: relevantBreaks } } : {}),
        };

    current = await s.git.checkout(current, async cwd => {
      const { attemptId } = await dispatchAttempt(s, {
        kind: 'repair',
        unitId: params.unit?.id ?? null,
        taskId: params.task?.id ?? null,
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
          unit: unitRef,
          upstreamContracts,
          task: taskRef,
          scope: fixScope,
          guidance,
          sourceContext: fixContext.sourceContext,
          targetDiff: diff,
          findings: actionable,
          ...(fixContext.details ? { details: fixContext.details } : {}),
        },
      });
      const { revision } = await s.git.commitWorktree(cwd, current, commitMessage, {
        unitId: params.unit?.id,
        taskId: params.task?.id,
        attemptId,
        kind: commitKind,
      });
      if (revision.commit !== current.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
      return revision;
    });
    if (params.scope === 'workspace' && current.commit !== preFixRevision.commit) {
      await persistWorkspaceHead(s, current);
    }

    previousRoundRevision = preFixRevision;
    previousFindings = actionable;

    if (params.scope !== 'task' && (current.tree !== preFixRevision.tree || latestChecks === undefined)) {
      const verified = await runCheckAndRepair(
        s,
        {
          scope: params.scope,
          name: `${params.name}:recheck:${round + 1}`,
          base: params.base,
          subject: current,
          formatBase: preFixRevision,
          plan: params.plan,
          unit: params.unit,
          includeLint: params.includeLint,
          includeFormatCheck: params.includeFormatCheck,
          includeOracle: params.includeOracle,
          priority: params.priority,
        },
        signal,
      );
      current = verified.revision;
      latestChecks = verified.checks;
      if (params.scope === 'workspace' && current.commit !== preFixRevision.commit) {
        await persistWorkspaceHead(s, current);
      }
      if (!verified.passed) {
        return { passed: false, revision: current, openFindings: actionable };
      }
    }
  }
  throw new Error(`Unreachable review loop exit for ${params.name}`);
}
