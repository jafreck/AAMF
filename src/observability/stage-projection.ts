import { z } from 'zod';
import type { CheckResult } from '../contracts.ts';
import type { LiveObservation } from '../state/live.ts';
import type { RunFacts } from '../state/read-model.ts';
import type { AttemptRecord, CheckpointRecord, EventRecord } from '../state/store.ts';
import {
  formatDuration,
  isBlockingFinding,
  shortCommit,
  type DashboardCapabilities,
  type DashboardFinalization,
  type DashboardSetup,
  type DashboardStageStep,
  type StageStepKind,
  type StageStepStatus,
} from './model.ts';

const sessionDetailSchema = z.object({
  hasOracle: z.boolean().optional(),
  reviewMode: z.enum(['none', 'unit', 'task']).optional(),
});

const ACTIVE_SETUP_PHASES = new Set(['starting', 'indexing', 'planning', 'scaffolding']);

interface StepTrigger {
  readonly kind: 'check' | 'oracle' | 'review';
  readonly label: string;
}

type StageStepExtras = Partial<
  Omit<DashboardStageStep, 'id' | 'stage' | 'kind' | 'label' | 'meta' | 'status'>
>;

function createStageStep(
  stage: 'setup' | 'finalization',
  kind: StageStepKind,
  id: string,
  label: string,
  meta: string,
  status: StageStepStatus,
  extras: StageStepExtras = {},
): DashboardStageStep {
  return {
    id,
    stage,
    kind,
    label,
    meta,
    status,
    attemptId: extras.attemptId ?? null,
    trigger: extras.trigger ?? null,
    checks: extras.checks ?? [],
    findings: extras.findings ?? [],
    summary: extras.summary ?? null,
    diagnostics: extras.diagnostics ?? null,
    commit: extras.commit ?? null,
    durationMs: extras.durationMs ?? null,
    cost: extras.cost ?? 0,
  };
}

function latestSessionCapabilities(events: readonly EventRecord[]): DashboardCapabilities {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind !== 'session') continue;
    const parsed = sessionDetailSchema.safeParse(event.detail);
    if (parsed.success) return parsed.data;
  }
  return {};
}

function mapAttemptStatus(status: AttemptRecord['status']): StageStepStatus {
  return status === 'passed' ? 'done' : status;
}

function sumCost(attempts: readonly AttemptRecord[]): number {
  return attempts.reduce((sum, attempt) => sum + (attempt.cost ?? 0), 0);
}

function joinMeta(head: string, tail: string): string {
  return tail ? `${head} · ${tail}` : head;
}

function checkSummaryMeta(checks: readonly CheckResult[], status: StageStepStatus, durationMs: number | null): string {
  const hardFailures = checks.filter(c => !c.passed && c.severity === 'hard');
  const dur = formatDuration(durationMs, '');
  if (hardFailures.length) {
    return joinMeta(`${hardFailures.map(c => c.name).join(', ')} ✗`, dur);
  }
  if (checks.length) {
    const passed = checks.filter(c => c.passed).length;
    return joinMeta(`${passed}/${checks.length} ✓`, dur);
  }
  if (status === 'running' || status === 'verifying') return 'running…';
  if (status === 'done') return joinMeta('passed', dur);
  return status;
}

function repairMeta(trigger: string | null, status: StageStepStatus, commit: string | null): string {
  const detail = status === 'running'
    ? 'running…'
    : status === 'failed'
      ? 'failed'
      : commit
        ? shortCommit(commit, 7, '')
        : status;
  return trigger ? `${trigger} · ${detail}` : detail;
}

function reviewMeta(attempt: AttemptRecord, blockingCount: number, minorCount: number): string {
  if (attempt.status === 'running') return 'reviewing…';
  if (blockingCount > 0) {
    return minorCount > 0 ? `${blockingCount} blocking · ${minorCount} minor` : `${blockingCount} blocking`;
  }
  if (attempt.status === 'passed') {
    return minorCount > 0 ? `0 blocking · ${minorCount} minor` : '0 blocking ✓';
  }
  return attempt.status;
}

function oracleMeta(oracleCheck: CheckResult | null): string {
  if (!oracleCheck) return 'running…';
  const dur = formatDuration(oracleCheck.durationMs, '');
  const head = oracleCheck.passed ? 'pass' : `exit ${oracleCheck.exitCode ?? 'err'}`;
  return joinMeta(head, dur);
}

function projectInitStep(
  initCp: CheckpointRecord | undefined,
  liveActive: boolean,
  livePhase: string | null,
): DashboardStageStep {
  const running = !initCp && liveActive && livePhase === 'indexing';
  return createStageStep(
    'setup',
    'checkpoint',
    'setup:init',
    'Init',
    initCp ? shortCommit(initCp.commit, 7, '') : running ? 'indexing…' : 'pending',
    initCp ? 'done' : running ? 'running' : 'pending',
    {
      summary: initCp
        ? `Captured initial revision ${shortCommit(initCp.commit, 12, '')}`
        : 'Waiting for initial source indexing.',
      commit: initCp?.commit ?? null,
    },
  );
}

function projectPlanStep(
  facts: RunFacts,
  planCp: CheckpointRecord | undefined,
  planAttempts: readonly AttemptRecord[],
  liveActive: boolean,
  livePhase: string | null,
): DashboardStageStep {
  const latest = planAttempts.at(-1);
  const status: StageStepStatus = planCp
    ? 'done'
    : latest?.status === 'running' || (liveActive && livePhase === 'planning')
      ? 'running'
      : latest
        ? mapAttemptStatus(latest.status)
        : 'pending';
  const meta = planCp
    ? `${facts.units.length} units · ${facts.tasks.length} tasks`
    : status === 'running'
      ? 'planning…'
      : latest?.status ?? 'pending';
  return createStageStep('setup', 'plan', 'setup:plan', 'Plan', meta, status, {
    attemptId: latest?.id ?? null,
    summary: latest?.summary ?? (planCp ? `Planned ${facts.units.length} unit(s) and ${facts.tasks.length} task(s).` : null),
    diagnostics: latest?.diagnostics ?? null,
    commit: planCp?.commit ?? latest?.resultCommit ?? null,
    durationMs: latest?.durationMs ?? null,
    cost: sumCost(planAttempts),
  });
}

function projectScaffoldStep(
  skeletonCp: CheckpointRecord | undefined,
  scaffoldAttempts: readonly AttemptRecord[],
  hasVerifyAttempts: boolean,
  liveActive: boolean,
  livePhase: string | null,
): DashboardStageStep {
  const latest = scaffoldAttempts.at(-1);
  const status: StageStepStatus = skeletonCp
    ? 'done'
    : latest
      ? mapAttemptStatus(latest.status)
      : liveActive && livePhase === 'scaffolding' && !hasVerifyAttempts
        ? 'running'
        : 'pending';
  const commit = latest?.resultCommit ?? skeletonCp?.commit ?? null;
  const meta = commit
    ? shortCommit(commit, 7, '')
    : status === 'running'
      ? 'scaffolding…'
      : status;
  return createStageStep('setup', 'scaffold', 'setup:scaffold', 'Scaffold', meta, status, {
    attemptId: latest?.id ?? null,
    summary: latest?.summary ?? (skeletonCp ? 'Target skeleton compiled and verified.' : null),
    diagnostics: latest?.diagnostics ?? null,
    commit,
    durationMs: latest?.durationMs ?? null,
    cost: sumCost(scaffoldAttempts),
  });
}

function projectSetupVerifySteps(
  verifyAttempts: readonly AttemptRecord[],
  skeletonCp: CheckpointRecord | undefined,
): { readonly steps: readonly DashboardStageStep[]; readonly repairCount: number } {
  if (!verifyAttempts.length) {
    if (skeletonCp) return { steps: [], repairCount: 0 };
    return {
      steps: [
        createStageStep('setup', 'check', 'setup:check:1', 'Build Check', 'build', 'pending', {
          summary: 'Verifies the target skeleton compiles.',
        }),
      ],
      repairCount: 0,
    };
  }

  const steps: DashboardStageStep[] = [];
  const totalChecks = verifyAttempts.filter(a => a.kind === 'check').length;
  let checkIdx = 0;
  let repairIdx = 0;
  let lastTrigger: string | null = null;

  for (const attempt of verifyAttempts) {
    if (attempt.kind === 'check') {
      checkIdx++;
      const status = attempt.status === 'running' ? 'verifying' : mapAttemptStatus(attempt.status);
      const hardFailures = attempt.checks.filter(c => !c.passed && c.severity === 'hard');
      if (hardFailures.length) lastTrigger = hardFailures.map(c => c.name).join(', ');
      else if (attempt.status === 'failed') lastTrigger = 'build';
      else if (attempt.status === 'passed') lastTrigger = null;

      steps.push(
        createStageStep(
          'setup',
          'check',
          `setup:check:${checkIdx}`,
          totalChecks > 1 ? `Build Check #${checkIdx}` : 'Build Check',
          checkSummaryMeta(attempt.checks, status, attempt.durationMs),
          status,
          {
            attemptId: attempt.id,
            checks: attempt.checks,
            summary: attempt.summary,
            diagnostics: attempt.checks.some(c => !c.passed) ? null : attempt.diagnostics,
            commit: attempt.resultCommit,
            durationMs: attempt.durationMs,
            cost: attempt.cost ?? 0,
          },
        ),
      );
    } else {
      repairIdx++;
      const status = mapAttemptStatus(attempt.status);
      steps.push(
        createStageStep(
          'setup',
          'repair',
          `setup:repair:${repairIdx}`,
          `Repair #${repairIdx}`,
          repairMeta(lastTrigger, status, attempt.resultCommit),
          status,
          {
            attemptId: attempt.id,
            trigger: lastTrigger,
            summary: attempt.summary,
            diagnostics: attempt.diagnostics,
            commit: attempt.resultCommit,
            durationMs: attempt.durationMs,
            cost: attempt.cost ?? 0,
          },
        ),
      );
      if (status === 'done') lastTrigger = null;
    }
  }

  return { steps, repairCount: repairIdx };
}

function resolveSetupStatus(
  facts: RunFacts,
  skeletonCp: CheckpointRecord | undefined,
  setupAttempts: readonly AttemptRecord[],
  steps: readonly DashboardStageStep[],
  liveActive: boolean,
  livePhase: string | null,
): StageStepStatus {
  if (skeletonCp) return 'done';
  if (
    steps.some(s => s.status === 'running' || s.status === 'verifying')
    || (liveActive && livePhase !== null && ACTIVE_SETUP_PHASES.has(livePhase))
  ) {
    return 'running';
  }
  const latest = setupAttempts.at(-1);
  if (latest && latest.status !== 'passed') return mapAttemptStatus(latest.status);
  if (setupAttempts.length > 0 && (facts.run.status === 'paused' || facts.run.status === 'cancelled')) {
    return facts.run.status;
  }
  if (steps.some(s => s.status === 'paused')) return 'paused';
  if (steps.some(s => s.status === 'failed')) return 'failed';
  return 'pending';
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

  const verify = projectSetupVerifySteps(verifyAttempts, skeletonCp);
  const steps: DashboardStageStep[] = [
    projectInitStep(initCp, liveActive, livePhase),
    projectPlanStep(facts, planCp, planAttempts, liveActive, livePhase),
    projectScaffoldStep(skeletonCp, scaffoldAttempts, verifyAttempts.length > 0, liveActive, livePhase),
    ...verify.steps,
  ];

  return {
    status: resolveSetupStatus(facts, skeletonCp, setupAttempts, steps, liveActive, livePhase),
    doneCount: steps.filter(s => s.status === 'done').length,
    totalCount: steps.length,
    repairCount: verify.repairCount,
    cost: sumCost(setupAttempts),
    steps,
    attemptIds: setupAttempts.map(a => a.id),
  };
}

function buildPendingFinalizationSteps(
  finalCp: CheckpointRecord | null,
  liveActive: boolean,
  livePhase: string | null,
  liveOracleRunning: boolean,
  oracleConfigured: boolean,
  reviewConfigured: boolean,
): DashboardStageStep[] {
  const commit = finalCp?.commit ?? null;
  const baseStatus: StageStepStatus = finalCp
    ? 'done'
    : liveActive && livePhase === 'finalizing'
      ? 'verifying'
      : 'pending';
  const steps: DashboardStageStep[] = [
    createStageStep(
      'finalization',
      'check',
      'fin:check:1',
      'Workspace Checks',
      finalCp ? 'passed' : 'build · test · lint',
      baseStatus,
      {
        summary: finalCp ? 'Workspace checks completed.' : 'Full-workspace dependencies, build, test, lint, and format checks.',
        commit,
      },
    ),
  ];
  if (oracleConfigured) {
    steps.push(
      createStageStep(
        'finalization',
        'oracle',
        'fin:oracle:1',
        'Oracle',
        finalCp ? 'passed' : liveOracleRunning ? 'running…' : 'parity suite',
        finalCp ? 'done' : liveOracleRunning ? 'running' : 'pending',
        {
          summary: finalCp ? 'Oracle verification passed.' : 'Target oracle parity verification.',
          commit,
        },
      ),
    );
  }
  if (reviewConfigured) {
    steps.push(
      createStageStep(
        'finalization',
        'review',
        'fin:review:1',
        'Workspace Review',
        finalCp ? 'passed' : 'reviewer gate',
        finalCp ? 'done' : 'pending',
        {
          summary: finalCp ? 'Workspace review passed.' : 'Full-workspace reviewer gate after checks and oracle pass.',
          commit,
        },
      ),
    );
  }
  return steps;
}

interface FinalizationAccumulator {
  readonly steps: DashboardStageStep[];
  checkIdx: number;
  repairIdx: number;
  fixIdx: number;
  reviewIdx: number;
  lastTrigger: StepTrigger | null;
  latestChecks: readonly CheckResult[];
}

function projectFinalizationCheck(
  acc: FinalizationAccumulator,
  attempt: AttemptRecord,
  oracleConfigured: boolean,
  liveOracleRunning: boolean,
): void {
  acc.checkIdx++;
  if (attempt.checks.length) acc.latestChecks = attempt.checks;
  const nonOracle = attempt.checks.filter(c => c.name !== 'oracle');
  const oracleCheck = attempt.checks.find(c => c.name === 'oracle') ?? null;

  const failedNonOracle = nonOracle.filter(c => !c.passed && c.severity === 'hard');
  const nonOracleHardFailed = failedNonOracle.length > 0;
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

    const hasFailedNonOracle = nonOracle.some(c => !c.passed);
    acc.steps.push(
      createStageStep(
        'finalization',
        'check',
        `fin:check:${acc.checkIdx}`,
        `Checks #${acc.checkIdx}`,
        checkSummaryMeta(nonOracle, checksStatus, nonOracleDur),
        checksStatus,
        {
          attemptId: attempt.id,
          checks: nonOracle,
          summary: nonOracleHardFailed
            ? `${failedNonOracle.length} workspace check(s) failed`
            : checksStatus === 'done'
              ? 'Workspace checks passed'
              : attempt.summary,
          diagnostics: hasFailedNonOracle ? null : attempt.diagnostics,
          commit: attempt.resultCommit,
          durationMs: nonOracleDur,
          cost: attempt.cost ?? 0,
        },
      ),
    );
  }

  const showOracleNode = oracleCheck !== null
    || (oracleConfigured && attempt.status === 'running' && (liveOracleRunning || (!oracleOnly && checksStatus === 'done')));
  if (showOracleNode) {
    const status: StageStepStatus = oracleCheck
      ? (oracleCheck.passed ? 'done' : 'failed')
      : 'running';
    acc.steps.push(
      createStageStep(
        'finalization',
        'oracle',
        `fin:oracle:${acc.checkIdx}`,
        `Oracle #${acc.checkIdx}`,
        oracleMeta(oracleCheck),
        status,
        {
          attemptId: attempt.id,
          checks: oracleCheck ? [oracleCheck] : [],
          summary: oracleCheck
            ? (oracleCheck.passed ? 'Oracle verification passed.' : `Oracle failed (exit ${oracleCheck.exitCode ?? 'err'}).`)
            : 'Running oracle verification…',
          diagnostics: null,
          commit: attempt.resultCommit,
          durationMs: oracleCheck?.durationMs ?? null,
          cost: oracleOnly ? (attempt.cost ?? 0) : 0,
        },
      ),
    );
  }

  const failedNames = failedNonOracle.map(c => c.name);
  if (oracleCheck && !oracleCheck.passed) {
    acc.lastTrigger = { kind: 'oracle', label: [...failedNames, 'oracle'].join(', ') };
  } else if (failedNames.length) {
    acc.lastTrigger = { kind: 'check', label: failedNames.join(', ') };
  } else if (attempt.status === 'failed') {
    acc.lastTrigger = { kind: 'check', label: 'checks' };
  } else if (attempt.status === 'passed') {
    acc.lastTrigger = null;
  }
}

function projectFinalizationRepair(acc: FinalizationAccumulator, attempt: AttemptRecord): void {
  const status = mapAttemptStatus(attempt.status);
  const isReviewFix = acc.lastTrigger?.kind === 'review';
  const stepId = isReviewFix ? `fin:fix:${++acc.fixIdx}` : `fin:repair:${++acc.repairIdx}`;
  const label = isReviewFix ? `Fix #${acc.fixIdx}` : `Repair #${acc.repairIdx}`;
  const triggerLabel = acc.lastTrigger?.label ?? null;

  acc.steps.push(
    createStageStep(
      'finalization',
      'repair',
      stepId,
      label,
      repairMeta(triggerLabel, status, attempt.resultCommit),
      status,
      {
        attemptId: attempt.id,
        trigger: triggerLabel,
        summary: attempt.summary,
        diagnostics: attempt.diagnostics,
        commit: attempt.resultCommit,
        durationMs: attempt.durationMs,
        cost: attempt.cost ?? 0,
      },
    ),
  );
  if (status === 'done') acc.lastTrigger = null;
}

function projectFinalizationReview(acc: FinalizationAccumulator, attempt: AttemptRecord): void {
  acc.reviewIdx++;
  const blocking = attempt.findings.filter(isBlockingFinding);
  const minorCount = attempt.findings.length - blocking.length;
  const status: StageStepStatus = attempt.status === 'running'
    ? 'reviewing'
    : attempt.status === 'failed' || blocking.length > 0
      ? 'failed'
      : mapAttemptStatus(attempt.status);

  acc.steps.push(
    createStageStep(
      'finalization',
      'review',
      `fin:review:${acc.reviewIdx}`,
      `Review #${acc.reviewIdx}`,
      reviewMeta(attempt, blocking.length, minorCount),
      status,
      {
        attemptId: attempt.id,
        findings: attempt.findings,
        summary: attempt.summary,
        diagnostics: attempt.diagnostics,
        commit: attempt.resultCommit,
        durationMs: attempt.durationMs,
        cost: attempt.cost ?? 0,
      },
    ),
  );

  if (blocking.length > 0) {
    acc.lastTrigger = { kind: 'review', label: `${blocking.length} ${blocking.length === 1 ? 'finding' : 'findings'}` };
  } else if (attempt.status === 'failed') {
    acc.lastTrigger = { kind: 'review', label: 'review' };
  } else if (attempt.status === 'passed') {
    acc.lastTrigger = null;
  }
}

function appendAwaitingFinalizationSteps(
  acc: FinalizationAccumulator,
  finalCp: CheckpointRecord | null,
  runStatus: string,
  liveActive: boolean,
  oracleConfigured: boolean,
  reviewConfigured: boolean,
): void {
  if (finalCp) return;
  const lastStep = acc.steps.at(-1);
  if (oracleConfigured && lastStep?.kind === 'check' && lastStep.status === 'verifying') {
    acc.steps.push(
      createStageStep('finalization', 'oracle', `fin:oracle:${acc.checkIdx}`, `Oracle #${acc.checkIdx}`, 'waiting', 'pending', {
        summary: 'Runs after workspace checks complete.',
      }),
    );
  }
  const tail = acc.steps.at(-1);
  const awaitingReview = reviewConfigured
    && acc.reviewIdx === 0
    && (runStatus === 'running' || liveActive)
    && tail !== undefined
    && (tail.kind === 'check' || tail.kind === 'oracle')
    && (tail.status === 'done' || tail.status === 'verifying' || tail.status === 'running' || tail.status === 'pending');
  if (awaitingReview) {
    acc.steps.push(
      createStageStep('finalization', 'review', 'fin:review:1', 'Workspace Review', 'waiting', 'pending', {
        summary: 'Full-workspace reviewer gate after checks and oracle pass.',
      }),
    );
  }
}

function resolveFinalizationStatus(
  facts: RunFacts,
  finalCp: CheckpointRecord | null,
  finalAttempts: readonly AttemptRecord[],
  steps: readonly DashboardStageStep[],
  liveActive: boolean,
  livePhase: string | null,
): StageStepStatus {
  if (finalCp) return 'done';
  const latest = finalAttempts.at(-1);
  if (latest?.status === 'running') {
    return latest.kind === 'review'
      ? 'reviewing'
      : latest.kind === 'check'
        ? 'verifying'
        : 'running';
  }
  if (liveActive && livePhase === 'finalizing') return 'verifying';
  if (finalAttempts.length > 0) {
    if (facts.run.status === 'paused' || facts.run.status === 'failed' || facts.run.status === 'cancelled') {
      return facts.run.status;
    }
    return steps.at(-1)?.status ?? 'verifying';
  }
  return 'pending';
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

  const acc: FinalizationAccumulator = {
    steps: [],
    checkIdx: 0,
    repairIdx: 0,
    fixIdx: 0,
    reviewIdx: 0,
    lastTrigger: null,
    latestChecks: [],
  };

  if (!finalAttempts.length) {
    acc.steps.push(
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
        projectFinalizationCheck(acc, attempt, oracleConfigured, liveOracleRunning);
      } else if (attempt.kind === 'repair' || attempt.kind === 'conflict') {
        projectFinalizationRepair(acc, attempt);
      } else if (attempt.kind === 'review') {
        projectFinalizationReview(acc, attempt);
      }
    }
    appendAwaitingFinalizationSteps(acc, finalCp, facts.run.status, liveActive, oracleConfigured, reviewConfigured);
  }

  const latestOracleStep = [...acc.steps].reverse().find(s => s.kind === 'oracle');
  const oracleStatus: StageStepStatus | null = oracleConfigured
    ? (latestOracleStep?.status ?? (finalCp ? 'done' : 'pending'))
    : null;

  return {
    status: resolveFinalizationStatus(facts, finalCp, finalAttempts, acc.steps, liveActive, livePhase),
    oracleConfigured,
    reviewConfigured,
    oracleStatus,
    latestChecks: acc.latestChecks,
    repairCount: acc.repairIdx + acc.fixIdx,
    reviewCount: acc.reviewIdx,
    cost: sumCost(finalAttempts),
    checkpointCommit: finalCp?.commit ?? null,
    steps: acc.steps,
    attemptIds: finalAttempts.map(a => a.id),
  };
}
