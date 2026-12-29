import {
  blockingFinding,
  type CheckRequest,
  type CheckResult,
  type Issue,
  type Plan,
  type Revision,
  type Task,
  type Unit,
} from '../contracts.ts';
import {
  activeGuidanceFor,
  finishAttempt,
  getUnit,
  setAttemptCommit,
  startAttempt,
  updateTask,
  updateUnit,
} from '../state/store.ts';
import { dispatchAttempt, toTaskRef, toUnitRef, upstreamContractsFor } from './dispatch.ts';
import { MigrationPausedError, type Services } from './services.ts';

interface OracleProgressSummary {
  readonly passed: number;
  readonly failed: number;
  readonly selected: number;
  readonly failedIds: readonly string[];
  readonly regressions: readonly string[];
}

function summarizeOracleReport(
  checks: readonly CheckResult[],
  everPassed: Set<string>,
): OracleProgressSummary | undefined {
  const report = [...checks].reverse().find(item => item.oracleReport)?.oracleReport;
  if (!report) return undefined;
  const failedIds: string[] = [];
  const regressions: string[] = [];
  for (const scenario of report.scenarios) {
    if (scenario.ok) {
      everPassed.add(scenario.id);
    } else {
      failedIds.push(scenario.id);
      if (everPassed.has(scenario.id)) regressions.push(scenario.id);
    }
  }
  return {
    passed: report.summary.passed,
    failed: report.summary.failed,
    selected: report.summary.selected,
    failedIds,
    regressions,
  };
}

function formatCheckDiagnostics(
  checks: readonly CheckResult[],
  oracleSummary?: OracleProgressSummary,
): string {
  return checks
    .filter(item => !item.passed)
    .map(item => {
      if (item.logDir) {
        const lines = [
          `[${item.name} (${item.severity}, exit ${item.exitCode ?? 'n/a'})]`,
          `Logs: ${item.logDir}`,
        ];
        if (item.name === 'oracle' && oracleSummary) {
          lines.push(`Oracle: ${oracleSummary.passed}/${oracleSummary.selected} passed, ${oracleSummary.failed} failed`);
          if (oracleSummary.failedIds.length) lines.push(`Failed scenarios: ${oracleSummary.failedIds.join(', ')}`);
          if (oracleSummary.regressions.length) lines.push(`Regressions (previously passing): ${oracleSummary.regressions.join(', ')}`);
        }
        lines.push('Full output stored on disk; inspect via list_oracle_logs / read_oracle_log or $RAA_ORACLE_LOG_DIR.');
        return lines.join('\n');
      }
      return `[${item.name} (${item.severity}, exit ${item.exitCode ?? 'n/a'})]\n${item.output}`;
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
): Promise<Revision> {
  if (!s.format && !s.reconcile) return rev;
  return s.git.checkout(rev, async cwd => {
    if (s.format && paths.length) await s.format(cwd, paths, signal);
    if (s.reconcile) await s.reconcile(cwd, signal);
    const { revision } = await s.git.commitWorktree(cwd, rev, label, { unitId, kind });
    return revision;
  });
}

async function runCheckAttempt(
  s: Services,
  params: {
    readonly revision: Revision;
    readonly unitId: string | null;
    readonly priority?: number;
    readonly passLabel: string;
    readonly failLabel: string;
    readonly everPassed?: Set<string>;
    readonly buildRequest: (cwd: string) => CheckRequest;
  },
  signal: AbortSignal,
): Promise<{
  readonly checks: CheckResult[];
  readonly hardFailures: CheckResult[];
  readonly oracleSummary: OracleProgressSummary | undefined;
  readonly diagnostics: string;
}> {
  const attemptId = startAttempt(s.writer, {
    unitId: params.unitId,
    kind: 'check',
    baseCommit: params.revision.commit,
  });
  let checks: CheckResult[];
  try {
    checks = await s.git.checkout(params.revision, cwd => s.scheduler.runSlot(
      () => s.check(params.buildRequest(cwd)),
      { lane: 'work', weight: params.priority ?? 1, signal },
    ));
    signal.throwIfAborted();
  } catch (error) {
    finishAttempt(s.writer, attemptId, {
      status: signal.aborted ? 'cancelled' : 'failed',
      diagnostics: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  const hardFailures = checks.filter(item => !item.passed && item.severity === 'hard');
  const oracleSummary = params.everPassed ? summarizeOracleReport(checks, params.everPassed) : undefined;
  const diagnostics = formatCheckDiagnostics(checks, oracleSummary);
  finishAttempt(s.writer, attemptId, {
    status: hardFailures.length === 0 ? 'passed' : 'failed',
    resultCommit: params.revision.commit,
    summary: hardFailures.length === 0 ? params.passLabel : `${hardFailures.length} ${params.failLabel}`,
    diagnostics: hardFailures.length ? diagnostics : null,
    checks,
  });
  return { checks, hardFailures, oracleSummary, diagnostics };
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
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly checks: readonly CheckResult[] }> {
  const maxRepairs = s.spec.budgets.maxRepairAttempts;
  const pauseMode = params.pauseMode ?? 'branch';
  const formatKind = params.scope === 'workspace' ? 'finalize' : 'check';
  const repairKind = params.scope === 'workspace' ? 'finalize' : 'repair';
  const priorRepairs = params.unit ? (getUnit(s.writer.db, params.unit.id)?.repairAttempts ?? 0) : 0;
  const hasFinalOracle = params.scope === 'workspace'
    && params.includeOracle !== false
    && Boolean(s.spec.target.oracle?.finalCommand);
  const serviceSession = params.scope === 'workspace'
    && params.includeOracle !== false
    && s.createOracleServiceSession
    ? s.createOracleServiceSession()
    : undefined;
  const everPassed = new Set<string>();
  let pendingFailedIds: string[] = [];
  let pendingFailedFromFinal = false;
  let lastSelectedCount = 0;
  let current = params.subject;
  let lastFormatted = params.scope === 'workspace' || pauseMode !== 'branch' ? params.subject : params.base;

  try {
    for (let round = 0; round <= maxRepairs; round++) {
      signal.throwIfAborted();
      const changed = await s.git.changed(lastFormatted, current);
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
        lastFormatted = current;
      }

      const failFastFilter = round > 0
        && params.scope === 'workspace'
        && params.includeOracle !== false
        && !pendingFailedFromFinal
        && pendingFailedIds.length > 0
        && pendingFailedIds.length <= Math.max(1, Math.floor(lastSelectedCount / 2))
        ? pendingFailedIds.join(',')
        : undefined;

      const primary = await runCheckAttempt(
        s,
        {
          revision: current,
          unitId: params.unit?.id ?? null,
          priority: params.priority,
          passLabel: 'Checks passed',
          failLabel: 'check(s) failed',
          everPassed,
          buildRequest: cwd => ({
            cwd,
            sourceRoot: s.source.root,
            signal,
            scope: params.scope,
            unit: params.unit,
            includeLint: params.includeLint,
            includeFormatCheck: params.includeFormatCheck,
            includeOracle: params.includeOracle,
            ...(failFastFilter ? { failFastOracleFilter: failFastFilter } : {}),
            ...(hasFinalOracle ? { oracleMode: 'default' as const } : {}),
            ...(serviceSession ? { serviceSession } : {}),
          }),
        },
        signal,
      );

      let checks = primary.checks;
      let hardFailures = primary.hardFailures;
      let oracleSummary = primary.oracleSummary;
      let diagnostics = primary.diagnostics;
      let failedInFinal = false;

      if (hardFailures.length === 0 && hasFinalOracle) {
        const finalGate = await runCheckAttempt(
          s,
          {
            revision: current,
            unitId: params.unit?.id ?? null,
            priority: params.priority,
            passLabel: 'Final oracle gate passed',
            failLabel: 'final gate check(s) failed',
            everPassed,
            buildRequest: cwd => ({
              cwd,
              sourceRoot: s.source.root,
              signal,
              scope: 'workspace',
              includeBuild: false,
              includeTest: false,
              includeLint: false,
              includeFormatCheck: false,
              includeOracle: true,
              oracleMode: 'final',
              ...(serviceSession ? { serviceSession } : {}),
            }),
          },
          signal,
        );
        checks = [...checks, ...finalGate.checks];
        hardFailures = finalGate.hardFailures;
        oracleSummary = finalGate.oracleSummary;
        diagnostics = finalGate.diagnostics;
        failedInFinal = hardFailures.length > 0;
      }

      if (oracleSummary) {
        pendingFailedIds = [...oracleSummary.failedIds];
        lastSelectedCount = oracleSummary.selected;
        pendingFailedFromFinal = failedInFinal;
      } else {
        pendingFailedIds = [];
        lastSelectedCount = 0;
        pendingFailedFromFinal = false;
      }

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
      const diff = await s.git.diff(params.base, current, params.unit ? [params.unit.root] : undefined);
      const sourceFiles = params.unit
        ? [...new Set(params.unit.tasks.flatMap(t => t.sources))]
        : [];
      const sourceContext = sourceFiles.length ? await s.source.context(sourceFiles) : undefined;
      const oracleLogDirs = [...new Set(checks.filter(item => !item.passed && item.logDir).map(item => item.logDir!))];
      const oracleLogDir = oracleLogDirs.at(-1);

      current = await s.git.checkout(current, async cwd => {
        const verifyMcp = params.scope === 'workspace' && s.startVerifyMcp
          ? await s.startVerifyMcp({
              cwd,
              sourceRoot: s.source.root,
              check: s.check,
              signal,
              oracleLogDirs,
              includeOracle: params.includeOracle,
              serviceSession,
            })
          : undefined;
        const details: Record<string, unknown> = {
          ...(oracleLogDir ? { oracleLogDir, oracleLogDirs } : {}),
          ...(oracleSummary ? { oracleSummary } : {}),
          ...(verifyMcp ? { verifyMcp: true } : {}),
        };
        try {
          const { attemptId } = await dispatchAttempt(s, {
            kind: 'repair',
            unitId: params.unit?.id ?? null,
            base: current,
            cwd,
            priority: params.priority,
            readableRoots: oracleLogDirs.length ? oracleLogDirs : undefined,
            oracleLogDir,
            verifyMcp: verifyMcp?.endpoint,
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
              ...(Object.keys(details).length ? { details } : {}),
            },
          });
          const { revision } = await s.git.commitWorktree(cwd, current, `${params.name}:repair:${round + 1}`, {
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
    }
    throw new Error(`Unreachable check loop exit for ${params.name}`);
  } finally {
    await serviceSession?.close();
  }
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
  },
  signal: AbortSignal,
): Promise<{ readonly passed: boolean; readonly revision: Revision; readonly openFindings: readonly Issue[] }> {
  const maxRounds = s.spec.budgets.maxReviewRounds;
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
    const diff = await s.git.diff(params.base, current, diffPaths);
    const sourceContext = params.task
      ? await s.source.context(params.task.sources, params.task.ranges)
      : params.unit
        ? await (async () => {
            const files = [...new Set(params.unit!.tasks.flatMap(t => t.sources))];
            return files.length ? s.source.context(files) : s.source.overview;
          })()
        : s.source.overview;
    const guidance = activeGuidanceFor(s.writer.db, params.unit?.id, params.task?.id);
    const unitRef = params.unit ? toUnitRef(params.unit) : undefined;
    const taskRef = params.task ? toTaskRef(params.task) : undefined;
    const upstreamContracts = params.unit ? upstreamContractsFor(params.plan, params.unit) : undefined;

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
          sourceContext,
          targetDiff: diff,
          findings: actionable,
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
          priority: params.priority,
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
