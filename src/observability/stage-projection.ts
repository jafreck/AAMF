import { z } from 'zod';
import { blockingFinding, type CheckResult } from '../contracts.ts';
import type { LiveObservation } from '../state/live.ts';
import type { RunFacts } from '../state/read-model.ts';
import type { AttemptRecord, EventRecord } from '../state/store.ts';
import type {
  DashboardCapabilities,
  DashboardFinalization,
  DashboardSetup,
  DashboardStageStep,
  StageStepStatus,
} from './model.ts';

const sessionDetailSchema = z.object({
  hasOracle: z.boolean().optional(),
  reviewMode: z.enum(['none', 'unit', 'task']).optional(),
});

function latestSessionCapabilities(events: readonly EventRecord[]): DashboardCapabilities {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind !== 'session') continue;
    const parsed = sessionDetailSchema.safeParse(event.detail);
    if (parsed.success) return parsed.data;
  }
  return {};
}

interface StepTrigger {
  readonly kind: 'check' | 'oracle' | 'review';
  readonly label: string;
}

function formatSeconds(durationMs: number | null): string {
  return durationMs !== null ? `${(durationMs / 1000).toFixed(1)}s` : '';
}

function shortSha(sha: string | null | undefined, length = 7): string {
  return sha ? sha.slice(0, length) : '';
}

function mapAttemptStatus(status: AttemptRecord['status']): StageStepStatus {
  if (status === 'passed') return 'done';
  return status;
}

function checkSummaryMeta(checks: readonly CheckResult[], status: StageStepStatus, durationMs: number | null): string {
  const hardFailures = checks.filter(c => !c.passed && c.severity === 'hard');
  const dur = formatSeconds(durationMs);
  if (hardFailures.length) {
    const names = hardFailures.map(c => c.name).join(', ');
    return dur ? `${names} ✗ · ${dur}` : `${names} ✗`;
  }
  if (checks.length) {
    const passed = checks.filter(c => c.passed).length;
    const base = `${passed}/${checks.length} ✓`;
    return dur ? `${base} · ${dur}` : base;
  }
  if (status === 'running' || status === 'verifying') return 'running…';
  if (status === 'done') return dur ? `passed · ${dur}` : 'passed';
  return status;
}

function formatCheckFailures(checks: readonly CheckResult[]): string | null {
  return checks
    .filter(c => !c.passed)
    .map(c => `[${c.name} (${c.severity}, exit ${c.exitCode ?? 'n/a'})]\n${c.output}`)
    .join('\n\n') || null;
}

export function emptySetup(): DashboardSetup {
  return {
    status: 'pending',
    doneCount: 0,
    totalCount: 0,
    repairCount: 0,
    cost: 0,
    steps: [],
    attemptIds: [],
  };
}

export function emptyFinalization(capabilities?: DashboardCapabilities): DashboardFinalization {
  const oracleConfigured = capabilities?.hasOracle === true;
  const reviewConfigured = capabilities?.reviewMode !== undefined && capabilities.reviewMode !== 'none';
  return {
    status: 'pending',
    oracleConfigured,
    reviewConfigured,
    oracleStatus: oracleConfigured ? 'pending' : null,
    latestChecks: [],
    latestOracle: null,
    repairCount: 0,
    reviewCount: 0,
    cost: 0,
    checkpointCommit: null,
    steps: [],
    attemptIds: [],
  };
}

export function buildSetup(
  facts: RunFacts,
  live: LiveObservation | undefined,
  setupAttempts: readonly AttemptRecord[],
): DashboardSetup {
  const checkpointByName = new Map(facts.checkpoints.map(cp => [cp.name, cp]));
  const initCp = checkpointByName.get('init');
  const planCp = checkpointByName.get('plan');
  const skeletonCp = checkpointByName.get('skeleton');
  const liveActive = live?.active === true;
  const livePhase = live?.status?.phase ?? null;

  const planAttempts = setupAttempts.filter(a => a.kind === 'plan');
  const scaffoldAttempts = setupAttempts.filter(a => a.kind === 'scaffold');
  const verifyAttempts = setupAttempts.filter(a => a.kind === 'check' || a.kind === 'repair');

  const steps: DashboardStageStep[] = [];

  steps.push({
    id: 'setup:init',
    stage: 'setup',
    kind: 'checkpoint',
    label: 'Init',
    meta: initCp ? shortSha(initCp.commit) : liveActive && livePhase === 'indexing' ? 'indexing…' : 'pending',
    status: initCp ? 'done' : liveActive && livePhase === 'indexing' ? 'running' : 'pending',
    attemptId: null,
    trigger: null,
    checks: [],
    findings: [],
    summary: initCp ? `Captured initial revision ${shortSha(initCp.commit, 12)}` : 'Waiting for initial source indexing.',
    diagnostics: null,
    commit: initCp?.commit ?? null,
    durationMs: null,
    cost: 0,
  });

  const latestPlan = planAttempts.at(-1);
  const planStatus: StageStepStatus = planCp
    ? 'done'
    : latestPlan?.status === 'running' || (liveActive && livePhase === 'planning')
      ? 'running'
      : latestPlan
        ? mapAttemptStatus(latestPlan.status)
        : 'pending';
  steps.push({
    id: 'setup:plan',
    stage: 'setup',
    kind: 'plan',
    label: 'Plan',
    meta: planCp
      ? `${facts.units.length} units · ${facts.tasks.length} tasks`
      : planStatus === 'running'
        ? 'planning…'
        : latestPlan?.status ?? 'pending',
    status: planStatus,
    attemptId: latestPlan?.id ?? null,
    trigger: null,
    checks: [],
    findings: [],
    summary: latestPlan?.summary ?? (planCp ? `Planned ${facts.units.length} unit(s) and ${facts.tasks.length} task(s).` : null),
    diagnostics: latestPlan?.diagnostics ?? null,
    commit: planCp?.commit ?? latestPlan?.resultCommit ?? null,
    durationMs: latestPlan?.durationMs ?? null,
    cost: planAttempts.reduce((sum, a) => sum + (a.cost ?? 0), 0),
  });

  const latestScaffold = scaffoldAttempts.at(-1);
  const scaffoldStatus: StageStepStatus = skeletonCp
    ? 'done'
    : latestScaffold?.status === 'running' || (liveActive && livePhase === 'scaffolding' && verifyAttempts.length === 0)
      ? 'running'
      : latestScaffold
        ? mapAttemptStatus(latestScaffold.status)
        : 'pending';
  steps.push({
    id: 'setup:scaffold',
    stage: 'setup',
    kind: 'scaffold',
    label: 'Scaffold',
    meta: latestScaffold?.resultCommit
      ? shortSha(latestScaffold.resultCommit)
      : skeletonCp
        ? shortSha(skeletonCp.commit)
        : scaffoldStatus === 'running'
          ? 'scaffolding…'
          : scaffoldStatus,
    status: scaffoldStatus,
    attemptId: latestScaffold?.id ?? null,
    trigger: null,
    checks: [],
    findings: [],
    summary: latestScaffold?.summary ?? (skeletonCp ? 'Target skeleton compiled and verified.' : null),
    diagnostics: latestScaffold?.diagnostics ?? null,
    commit: latestScaffold?.resultCommit ?? skeletonCp?.commit ?? null,
    durationMs: latestScaffold?.durationMs ?? null,
    cost: scaffoldAttempts.reduce((sum, a) => sum + (a.cost ?? 0), 0),
  });

  let checkIdx = 0;
  let repairIdx = 0;
  let lastTrigger: string | null = null;
  const totalChecks = verifyAttempts.filter(a => a.kind === 'check').length;

  for (const attempt of verifyAttempts) {
    if (attempt.kind === 'check') {
      checkIdx++;
      const status = attempt.status === 'running' ? 'verifying' : mapAttemptStatus(attempt.status);
      const hardFailures = attempt.checks.filter(c => !c.passed && c.severity === 'hard');
      if (hardFailures.length) {
        lastTrigger = hardFailures.map(c => c.name).join(', ');
      } else if (attempt.status === 'failed') {
        lastTrigger = 'build';
      } else if (attempt.status === 'passed') {
        lastTrigger = null;
      }
      steps.push({
        id: `setup:check:${checkIdx}`,
        stage: 'setup',
        kind: 'check',
        label: totalChecks > 1 ? `Build Check #${checkIdx}` : 'Build Check',
        meta: checkSummaryMeta(attempt.checks, status, attempt.durationMs),
        status,
        attemptId: attempt.id,
        trigger: null,
        checks: attempt.checks,
        findings: [],
        summary: attempt.summary,
        diagnostics: attempt.diagnostics,
        commit: attempt.resultCommit,
        durationMs: attempt.durationMs,
        cost: attempt.cost ?? 0,
      });
    } else {
      repairIdx++;
      const status = mapAttemptStatus(attempt.status);
      const detail = attempt.resultCommit
        ? shortSha(attempt.resultCommit)
        : status === 'running'
          ? 'running…'
          : status;
      steps.push({
        id: `setup:repair:${repairIdx}`,
        stage: 'setup',
        kind: 'repair',
        label: `Repair #${repairIdx}`,
        meta: lastTrigger ? `${lastTrigger} · ${detail}` : detail,
        status,
        attemptId: attempt.id,
        trigger: lastTrigger,
        checks: [],
        findings: [],
        summary: attempt.summary,
        diagnostics: attempt.diagnostics,
        commit: attempt.resultCommit,
        durationMs: attempt.durationMs,
        cost: attempt.cost ?? 0,
      });
      if (status === 'done') lastTrigger = null;
    }
  }

  if (!verifyAttempts.length && !skeletonCp) {
    steps.push({
      id: 'setup:check:1',
      stage: 'setup',
      kind: 'check',
      label: 'Build Check',
      meta: 'build',
      status: 'pending',
      attemptId: null,
      trigger: null,
      checks: [],
      findings: [],
      summary: 'Verifies the target skeleton compiles.',
      diagnostics: null,
      commit: null,
      durationMs: null,
      cost: 0,
    });
  }

  const doneCount = steps.filter(s => s.status === 'done').length;
  const totalCount = steps.length;
  const latestSetupAttempt = setupAttempts.at(-1);
  let status: StageStepStatus;
  if (skeletonCp) {
    status = 'done';
  } else if (
    steps.some(s => s.status === 'running' || s.status === 'verifying')
    || (liveActive && (livePhase === 'starting' || livePhase === 'indexing' || livePhase === 'planning' || livePhase === 'scaffolding'))
  ) {
    status = 'running';
  } else if (latestSetupAttempt && latestSetupAttempt.status !== 'passed') {
    status = mapAttemptStatus(latestSetupAttempt.status);
  } else if (facts.run.status === 'paused' && setupAttempts.length > 0) {
    status = 'paused';
  } else if (facts.run.status === 'cancelled' && setupAttempts.length > 0) {
    status = 'cancelled';
  } else if (steps.some(s => s.status === 'paused')) {
    status = 'paused';
  } else if (steps.some(s => s.status === 'failed')) {
    status = 'failed';
  } else {
    status = 'pending';
  }

  return {
    status,
    doneCount,
    totalCount,
    repairCount: repairIdx,
    cost: setupAttempts.reduce((sum, a) => sum + (a.cost ?? 0), 0),
    steps,
    attemptIds: setupAttempts.map(a => a.id),
  };
}

function buildPendingFinalizationSteps(
  finalCp: { readonly commit: string } | null,
  liveActive: boolean,
  livePhase: string | null,
  liveOracleRunning: boolean,
  oracleConfigured: boolean,
  reviewConfigured: boolean,
): DashboardStageStep[] {
  const steps: DashboardStageStep[] = [];
  const baseStatus: StageStepStatus = finalCp
    ? 'done'
    : liveActive && livePhase === 'finalizing'
      ? 'verifying'
      : 'pending';
  steps.push({
    id: 'fin:check:1',
    stage: 'finalization',
    kind: 'check',
    label: 'Workspace Checks',
    meta: finalCp ? 'passed' : 'build · test · lint',
    status: baseStatus,
    attemptId: null,
    trigger: null,
    checks: [],
    findings: [],
    summary: finalCp ? 'Workspace checks completed.' : 'Full-workspace dependencies, build, test, lint, and format checks.',
    diagnostics: null,
    commit: finalCp?.commit ?? null,
    durationMs: null,
    cost: 0,
  });
  if (oracleConfigured) {
    steps.push({
      id: 'fin:oracle:1',
      stage: 'finalization',
      kind: 'oracle',
      label: 'Oracle',
      meta: finalCp ? 'passed' : liveOracleRunning ? 'running…' : 'parity suite',
      status: finalCp ? 'done' : liveOracleRunning ? 'running' : 'pending',
      attemptId: null,
      trigger: null,
      checks: [],
      findings: [],
      summary: finalCp ? 'Oracle verification passed.' : 'Target oracle parity verification.',
      diagnostics: null,
      commit: finalCp?.commit ?? null,
      durationMs: null,
      cost: 0,
    });
  }
  if (reviewConfigured) {
    steps.push({
      id: 'fin:review:1',
      stage: 'finalization',
      kind: 'review',
      label: 'Workspace Review',
      meta: finalCp ? 'passed' : 'reviewer gate',
      status: finalCp ? 'done' : 'pending',
      attemptId: null,
      trigger: null,
      checks: [],
      findings: [],
      summary: finalCp ? 'Workspace review passed.' : 'Full-workspace reviewer gate after checks and oracle pass.',
      diagnostics: null,
      commit: finalCp?.commit ?? null,
      durationMs: null,
      cost: 0,
    });
  }
  return steps;
}

export function buildFinalization(
  facts: RunFacts,
  live: LiveObservation | undefined,
  capabilities: DashboardCapabilities | undefined,
  finalAttempts: readonly AttemptRecord[],
): DashboardFinalization {
  const finalCp = facts.checkpoints.find(cp => cp.name === 'final') ?? null;
  const liveActive = live?.active === true;
  const livePhase = live?.status?.phase ?? null;
  const liveCheck = live?.status?.check ?? null;
  const liveOracleRunning = liveActive && livePhase === 'finalizing' && liveCheck === 'oracle';

  const sessionCaps = latestSessionCapabilities(facts.events);
  const observedOracle = finalAttempts.some(a => a.checks.some(c => c.name === 'oracle')) || liveOracleRunning;
  const observedReview = finalAttempts.some(a => a.kind === 'review');
  const oracleConfigured = capabilities?.hasOracle ?? (sessionCaps.hasOracle === true || observedOracle);
  const reviewMode = capabilities?.reviewMode ?? sessionCaps.reviewMode;
  const reviewConfigured = (reviewMode !== undefined && reviewMode !== 'none') || observedReview;

  const steps: DashboardStageStep[] = [];
  let checkIdx = 0;
  let repairIdx = 0;
  let fixIdx = 0;
  let reviewIdx = 0;
  let lastTrigger: StepTrigger | null = null;
  let latestChecks: readonly CheckResult[] = [];
  let latestOracle: CheckResult | null = null;

  if (!finalAttempts.length) {
    steps.push(
      ...buildPendingFinalizationSteps(
        finalCp,
        liveActive,
        livePhase,
        liveOracleRunning,
        oracleConfigured,
        reviewConfigured,
      ),
    );
  } else {
    for (const attempt of finalAttempts) {
      if (attempt.kind === 'check') {
        checkIdx++;
        if (attempt.checks.length) latestChecks = attempt.checks;
        const nonOracle = attempt.checks.filter(c => c.name !== 'oracle');
        const oracleCheck = attempt.checks.find(c => c.name === 'oracle') ?? null;
        if (oracleCheck) latestOracle = oracleCheck;

        const nonOracleHardFailed = nonOracle.some(c => !c.passed && c.severity === 'hard');
        const oracleOnly = (oracleCheck !== null && nonOracle.length === 0)
          || (attempt.status === 'running' && liveOracleRunning && nonOracle.length === 0);

        let checksStatus: StageStepStatus = 'done';
        if (!oracleOnly) {
          const nonOracleDur = nonOracle.length
            ? nonOracle.reduce((sum, c) => sum + c.durationMs, 0)
            : attempt.durationMs;

          if (nonOracleHardFailed) {
            checksStatus = 'failed';
          } else if (oracleCheck !== null) {
            checksStatus = 'done';
          } else if (attempt.status === 'running') {
            checksStatus = liveOracleRunning && nonOracle.length > 0 ? 'done' : 'verifying';
          } else {
            checksStatus = mapAttemptStatus(attempt.status);
          }

          steps.push({
            id: `fin:check:${checkIdx}`,
            stage: 'finalization',
            kind: 'check',
            label: `Checks #${checkIdx}`,
            meta: checkSummaryMeta(nonOracle, checksStatus, nonOracleDur),
            status: checksStatus,
            attemptId: attempt.id,
            trigger: null,
            checks: nonOracle,
            findings: [],
            summary: nonOracleHardFailed
              ? `${nonOracle.filter(c => !c.passed && c.severity === 'hard').length} workspace check(s) failed`
              : checksStatus === 'done'
                ? 'Workspace checks passed'
                : attempt.summary,
            diagnostics: nonOracleHardFailed ? (formatCheckFailures(nonOracle) ?? attempt.diagnostics) : null,
            commit: attempt.resultCommit,
            durationMs: nonOracleDur,
            cost: attempt.cost ?? 0,
          });
        }

        const showOracleNode = oracleCheck !== null
          || (oracleConfigured && attempt.status === 'running' && (liveOracleRunning || (!oracleOnly && checksStatus === 'done')));
        if (showOracleNode) {
          const oracleStatus: StageStepStatus = oracleCheck
            ? (oracleCheck.passed ? 'done' : 'failed')
            : 'running';
          const oracleDur = oracleCheck ? formatSeconds(oracleCheck.durationMs) : '';
          const oracleMeta = oracleCheck
            ? oracleCheck.passed
              ? (oracleDur ? `pass · ${oracleDur}` : 'pass')
              : (oracleDur ? `exit ${oracleCheck.exitCode ?? 'err'} · ${oracleDur}` : `exit ${oracleCheck.exitCode ?? 'err'}`)
            : 'running…';
          steps.push({
            id: `fin:oracle:${checkIdx}`,
            stage: 'finalization',
            kind: 'oracle',
            label: `Oracle #${checkIdx}`,
            meta: oracleMeta,
            status: oracleStatus,
            attemptId: attempt.id,
            trigger: null,
            checks: oracleCheck ? [oracleCheck] : [],
            findings: [],
            summary: oracleCheck
              ? (oracleCheck.passed ? 'Oracle verification passed.' : `Oracle failed (exit ${oracleCheck.exitCode ?? 'err'}).`)
              : 'Running oracle verification…',
            diagnostics: oracleCheck && !oracleCheck.passed ? oracleCheck.output : null,
            commit: attempt.resultCommit,
            durationMs: oracleCheck?.durationMs ?? null,
            cost: oracleOnly ? (attempt.cost ?? 0) : 0,
          });
        }

        const failedNonOracleNames = nonOracle
          .filter(c => !c.passed && c.severity === 'hard')
          .map(c => c.name);
        if (oracleCheck && !oracleCheck.passed) {
          lastTrigger = { kind: 'oracle', label: [...failedNonOracleNames, 'oracle'].join(', ') };
        } else if (failedNonOracleNames.length) {
          lastTrigger = { kind: 'check', label: failedNonOracleNames.join(', ') };
        } else if (attempt.status === 'failed') {
          lastTrigger = { kind: 'check', label: 'checks' };
        } else if (attempt.status === 'passed') {
          lastTrigger = null;
        }
      } else if (attempt.kind === 'repair' || attempt.kind === 'conflict') {
        const status = mapAttemptStatus(attempt.status);
        const isReviewFix = lastTrigger?.kind === 'review';
        const stepId = isReviewFix ? `fin:fix:${++fixIdx}` : `fin:repair:${++repairIdx}`;
        const label = isReviewFix ? `Fix #${fixIdx}` : `Repair #${repairIdx}`;
        const triggerLabel = lastTrigger?.label ?? null;
        const detail = status === 'running'
          ? 'running…'
          : status === 'failed'
            ? 'failed'
            : attempt.resultCommit
              ? shortSha(attempt.resultCommit)
              : status;
        steps.push({
          id: stepId,
          stage: 'finalization',
          kind: 'repair',
          label,
          meta: triggerLabel ? `${triggerLabel} · ${detail}` : detail,
          status,
          attemptId: attempt.id,
          trigger: triggerLabel,
          checks: [],
          findings: [],
          summary: attempt.summary,
          diagnostics: attempt.diagnostics,
          commit: attempt.resultCommit,
          durationMs: attempt.durationMs,
          cost: attempt.cost ?? 0,
        });
        if (status === 'done') lastTrigger = null;
      } else if (attempt.kind === 'review') {
        reviewIdx++;
        const blocking = attempt.findings.filter(blockingFinding);
        const minorCount = attempt.findings.length - blocking.length;
        const status: StageStepStatus = attempt.status === 'running'
          ? 'reviewing'
          : attempt.status === 'failed' || blocking.length > 0
            ? 'failed'
            : mapAttemptStatus(attempt.status);
        let meta: string;
        if (attempt.status === 'running') {
          meta = 'reviewing…';
        } else if (blocking.length > 0) {
          meta = minorCount > 0 ? `${blocking.length} blocking · ${minorCount} minor` : `${blocking.length} blocking`;
        } else if (attempt.status === 'passed') {
          meta = minorCount > 0 ? `0 blocking · ${minorCount} minor` : '0 blocking ✓';
        } else {
          meta = attempt.status;
        }
        steps.push({
          id: `fin:review:${reviewIdx}`,
          stage: 'finalization',
          kind: 'review',
          label: `Review #${reviewIdx}`,
          meta,
          status,
          attemptId: attempt.id,
          trigger: null,
          checks: [],
          findings: attempt.findings,
          summary: attempt.summary,
          diagnostics: attempt.diagnostics,
          commit: attempt.resultCommit,
          durationMs: attempt.durationMs,
          cost: attempt.cost ?? 0,
        });
        if (blocking.length > 0) {
          lastTrigger = { kind: 'review', label: `${blocking.length} ${blocking.length === 1 ? 'finding' : 'findings'}` };
        } else if (attempt.status === 'failed') {
          lastTrigger = { kind: 'review', label: 'review' };
        } else if (attempt.status === 'passed') {
          lastTrigger = null;
        }
      }
    }

    const lastStep = steps.at(-1);
    if (!finalCp && oracleConfigured && lastStep?.kind === 'check' && lastStep.status === 'verifying') {
      steps.push({
        id: `fin:oracle:${checkIdx}`,
        stage: 'finalization',
        kind: 'oracle',
        label: `Oracle #${checkIdx}`,
        meta: 'waiting',
        status: 'pending',
        attemptId: null,
        trigger: null,
        checks: [],
        findings: [],
        summary: 'Runs after workspace checks complete.',
        diagnostics: null,
        commit: null,
        durationMs: null,
        cost: 0,
      });
    }
    const afterOracleLast = steps.at(-1);
    const awaitingReview = !finalCp
      && reviewConfigured
      && reviewIdx === 0
      && (facts.run.status === 'running' || liveActive)
      && afterOracleLast !== undefined
      && (afterOracleLast.kind === 'check' || afterOracleLast.kind === 'oracle')
      && (afterOracleLast.status === 'done' || afterOracleLast.status === 'verifying' || afterOracleLast.status === 'running' || afterOracleLast.status === 'pending');
    if (awaitingReview) {
      steps.push({
        id: 'fin:review:1',
        stage: 'finalization',
        kind: 'review',
        label: 'Workspace Review',
        meta: 'waiting',
        status: 'pending',
        attemptId: null,
        trigger: null,
        checks: [],
        findings: [],
        summary: 'Full-workspace reviewer gate after checks and oracle pass.',
        diagnostics: null,
        commit: null,
        durationMs: null,
        cost: 0,
      });
    }
  }

  const latestOracleStep = [...steps].reverse().find(s => s.kind === 'oracle');
  const oracleStatus: StageStepStatus | null = oracleConfigured
    ? (latestOracleStep?.status ?? (finalCp ? 'done' : 'pending'))
    : null;

  const latestAttempt = finalAttempts.at(-1);
  let status: StageStepStatus;
  if (finalCp) {
    status = 'done';
  } else if (latestAttempt?.status === 'running') {
    status = latestAttempt.kind === 'review'
      ? 'reviewing'
      : latestAttempt.kind === 'check'
        ? 'verifying'
        : 'running';
  } else if (liveActive && livePhase === 'finalizing') {
    status = 'verifying';
  } else if (finalAttempts.length > 0) {
    if (facts.run.status === 'paused') status = 'paused';
    else if (facts.run.status === 'failed') status = 'failed';
    else if (facts.run.status === 'cancelled') status = 'cancelled';
    else status = steps.at(-1)?.status ?? 'verifying';
  } else {
    status = 'pending';
  }

  return {
    status,
    oracleConfigured,
    reviewConfigured,
    oracleStatus,
    latestChecks,
    latestOracle,
    repairCount: repairIdx + fixIdx,
    reviewCount: reviewIdx,
    cost: finalAttempts.reduce((sum, a) => sum + (a.cost ?? 0), 0),
    checkpointCommit: finalCp?.commit ?? null,
    steps,
    attemptIds: finalAttempts.map(a => a.id),
  };
}
