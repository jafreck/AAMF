import { z } from 'zod';
import type { CheckResult } from '../contracts.ts';
import type { LiveObservation } from '../state/live.ts';
import { parseOracleEventDetail, type RunFacts } from '../state/read-model.ts';
import type { AttemptRecord, CheckpointRecord, EventRecord } from '../state/store.ts';
import {
  formatDuration,
  isBlockingFinding,
  isHardCheckFailure,
  isUnitJitPending,
  shortCommit,
  type DashboardCapabilities,
  type DashboardFinalization,
  type DashboardOracleStage,
  type DashboardSetup,
  type DashboardStageStep,
  type DashboardTask,
  type DashboardUnit,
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

type StepExtras = Partial<Omit<DashboardStageStep, 'id' | 'stage' | 'kind' | 'label' | 'meta' | 'status'>>;

function makeStep(
  stage: 'setup' | 'oracle' | 'finalization',
  kind: StageStepKind,
  id: string,
  label: string,
  meta: string,
  status: StageStepStatus,
  extras: StepExtras = {},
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
    cost: extras.cost ?? null,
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

const mapAttemptStatus = (status: AttemptRecord['status']): StageStepStatus => (status === 'passed' ? 'done' : status);
function sumCost(attempts: readonly AttemptRecord[]): number | null {
  let total = 0;
  let priced = false;
  for (const attempt of attempts) {
    if (attempt.cost !== null) {
      total += attempt.cost;
      priced = true;
    }
  }
  return priced ? total : null;
}
const joinMeta = (head: string, tail: string): string => (tail ? `${head} · ${tail}` : head);

function checkSummaryMeta(checks: readonly CheckResult[], status: StageStepStatus, durationMs: number | null): string {
  const hardFailures = checks.filter(isHardCheckFailure);
  const dur = formatDuration(durationMs, '');
  if (hardFailures.length) return joinMeta(`${hardFailures.map(c => c.name).join(', ')} ✗`, dur);
  if (checks.length) return joinMeta(`${checks.filter(c => c.passed).length}/${checks.length} ✓`, dur);
  if (status === 'running' || status === 'verifying') return 'running…';
  if (status === 'done') return joinMeta('passed', dur);
  return status;
}

function repairMeta(trigger: string | null, status: StageStepStatus, commit: string | null): string {
  const detail = status === 'running' ? 'running…' : status === 'failed' ? 'failed' : commit ? shortCommit(commit, 7, '') : status;
  return trigger ? `${trigger} · ${detail}` : detail;
}

function reviewMeta(attempt: AttemptRecord, blocking: number, minor: number): string {
  if (attempt.status === 'running') return 'reviewing…';
  if (blocking > 0) return minor > 0 ? `${blocking} blocking · ${minor} minor` : `${blocking} blocking`;
  if (attempt.status === 'passed') return minor > 0 ? `0 blocking · ${minor} minor` : '0 blocking ✓';
  return attempt.status;
}

function oracleMeta(oracleCheck: CheckResult | null): string {
  if (!oracleCheck) return 'running…';
  return joinMeta(oracleCheck.passed ? 'pass' : `exit ${oracleCheck.exitCode ?? 'err'}`, formatDuration(oracleCheck.durationMs, ''));
}

export function emptyOracleStage(): DashboardOracleStage {
  return {
    active: false,
    status: 'pending',
    action: null,
    digest: null,
    architecture: null,
    checkpointCommit: null,
    suiteTotal: 0,
    suiteDone: 0,
    negativeControlExitCode: null,
    traceability: null,
    repairCount: 0,
    reviewCount: 0,
    cost: null,
    steps: [],
    suites: [],
    tasks: [],
    attemptIds: [],
  };
}

export function emptySetup(): DashboardSetup {
  return { status: 'pending', doneCount: 0, totalCount: 0, repairCount: 0, cost: null, steps: [], attemptIds: [] };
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
    cost: null,
    checkpointCommit: null,
    steps: [],
    attemptIds: [],
  };
}

function projectSetupVerify(
  verifyAttempts: readonly AttemptRecord[],
  skeletonCp: CheckpointRecord | undefined,
): { readonly steps: readonly DashboardStageStep[]; readonly repairCount: number } {
  if (!verifyAttempts.length) {
    return skeletonCp
      ? { steps: [], repairCount: 0 }
      : {
          steps: [makeStep('setup', 'check', 'setup:check:1', 'Build Check', 'build', 'pending', {
            summary: 'Verifies the target skeleton compiles.',
          })],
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
      const hardFailures = attempt.checks.filter(isHardCheckFailure);
      if (hardFailures.length) lastTrigger = hardFailures.map(c => c.name).join(', ');
      else if (attempt.status === 'failed') lastTrigger = 'build';
      else if (attempt.status === 'passed') lastTrigger = null;

      steps.push(makeStep(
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
          diagnostics: status !== 'done' && !hardFailures.length ? attempt.diagnostics : null,
          commit: attempt.resultCommit,
          durationMs: attempt.durationMs,
          cost: attempt.cost,
        },
      ));
    } else {
      repairIdx++;
      const status = mapAttemptStatus(attempt.status);
      steps.push(makeStep(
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
          cost: attempt.cost,
        },
      ));
      if (status === 'done') lastTrigger = null;
    }
  }
  return { steps, repairCount: repairIdx };
}

export function buildOracleStage(
  facts: RunFacts,
  live: LiveObservation | undefined,
  suites: readonly DashboardUnit[],
  tasks: readonly DashboardTask[],
  oracleAttempts: readonly AttemptRecord[],
): DashboardOracleStage {
  const byName = new Map(facts.checkpoints.map(cp => [cp.name, cp]));
  const oracleCp = byName.get('oracle');
  const oraclePlanCp = byName.get('oracle:plan');
  const oracleSpineCp = byName.get('oracle:spine');
  const latestOracleEvent = [...facts.events].reverse().find(e => e.kind === 'oracle') ?? null;
  const eventDetail = latestOracleEvent ? parseOracleEventDetail(latestOracleEvent.detail) : null;
  const stageAttempts = oracleAttempts.filter(a => a.scope === 'oracle');
  const active = Boolean(
    oracleCp
    || oraclePlanCp
    || oracleSpineCp
    || latestOracleEvent
    || suites.length > 0
    || oracleAttempts.length > 0
    || facts.run.oracleDigest
    || facts.run.oracleHeadCommit,
  );
  if (!active) return emptyOracleStage();

  const action = eventDetail?.action ?? null;
  const digest = facts.run.oracleDigest ?? eventDetail?.oracleDigest ?? null;
  const suiteTotal = suites.length || (eventDetail?.suites ?? 0);
  const suiteDone = suites.length
    ? suites.filter(s => s.status === 'done').length
    : oracleCp
      ? suiteTotal
      : 0;
  const liveActive = live?.active === true;
  const liveDetail = live?.status?.detail?.toLowerCase() ?? '';
  const liveOracle = liveActive && liveDetail.includes('oracle');

  const steps: DashboardStageStep[] = [];
  if (action === 'reused') {
    steps.push(makeStep(
      'oracle',
      'oracle',
      'oracle:reused',
      'Reused Certified Oracle',
      joinMeta(digest ? shortCommit(digest, 10, '') : 'fresh', `${suiteTotal} suites`),
      'done',
      {
        summary: 'Reused fresh certified oracle with zero LLM calls.',
        commit: oracleCp?.commit ?? facts.run.oracleHeadCommit ?? null,
      },
    ));
  } else if (action === 'recertified' && suites.length === 0) {
    const checkAttempt = stageAttempts.filter(a => a.kind === 'check').at(-1);
    steps.push(makeStep(
      'oracle',
      'oracle',
      'oracle:recertify',
      'Zero-LLM Re-certify',
      joinMeta(digest ? shortCommit(digest, 10, '') : 'certified', formatDuration(checkAttempt?.durationMs ?? null, '')),
      oracleCp ? 'done' : checkAttempt ? mapAttemptStatus(checkAttempt.status) : 'pending',
      {
        attemptId: checkAttempt?.id ?? null,
        checks: checkAttempt?.checks ?? [],
        summary: checkAttempt?.summary ?? 'Re-certified modified oracle without agents.',
        diagnostics: checkAttempt?.diagnostics ?? null,
        commit: oracleCp?.commit ?? facts.run.oracleHeadCommit ?? null,
        durationMs: checkAttempt?.durationMs ?? null,
        cost: checkAttempt?.cost ?? null,
      },
    ));
  } else {
    const planAttempts = stageAttempts.filter(a => a.kind === 'plan');
    const latestPlan = planAttempts.at(-1);
    const planStatus: StageStepStatus = oraclePlanCp || oracleCp
      ? 'done'
      : latestPlan?.status === 'running'
        ? 'running'
        : latestPlan
          ? mapAttemptStatus(latestPlan.status)
          : 'pending';
    steps.push(makeStep(
      'oracle',
      'plan',
      'oracle:plan',
      'Oracle Plan',
      oraclePlanCp ? `${suiteTotal} suites` : planStatus === 'running' ? 'planning…' : planStatus,
      planStatus,
      {
        attemptId: latestPlan?.id ?? null,
        summary: latestPlan?.summary ?? (oraclePlanCp ? `Planned ${suiteTotal} oracle suite(s).` : null),
        diagnostics: latestPlan?.diagnostics ?? null,
        commit: oraclePlanCp?.commit ?? latestPlan?.resultCommit ?? null,
        durationMs: latestPlan?.durationMs ?? null,
        cost: sumCost(planAttempts),
      },
    ));

    const spineAttempts = stageAttempts.filter(a => a.kind === 'scaffold');
    const latestSpine = spineAttempts.at(-1);
    const spineStatus: StageStepStatus = oracleSpineCp || oracleCp
      ? 'done'
      : latestSpine?.status === 'running'
        ? 'running'
        : latestSpine
          ? mapAttemptStatus(latestSpine.status)
          : 'pending';
    steps.push(makeStep(
      'oracle',
      'scaffold',
      'oracle:spine',
      'Oracle Spine',
      oracleSpineCp ? shortCommit(oracleSpineCp.commit, 7, '') : spineStatus === 'running' ? 'scaffolding…' : spineStatus,
      spineStatus,
      {
        attemptId: latestSpine?.id ?? null,
        summary: latestSpine?.summary ?? (oracleSpineCp ? 'Oracle harness and smoke suite certified.' : null),
        diagnostics: latestSpine?.diagnostics ?? null,
        commit: oracleSpineCp?.commit ?? latestSpine?.resultCommit ?? null,
        durationMs: latestSpine?.durationMs ?? null,
        cost: sumCost(spineAttempts),
      },
    ));

    const certifyAttempts = stageAttempts.filter(a => a.kind === 'check');
    const latestCertify = certifyAttempts.at(-1);
    const certifyStatus: StageStepStatus = oracleCp
      ? 'done'
      : latestCertify?.status === 'running'
        ? 'verifying'
        : latestCertify
          ? mapAttemptStatus(latestCertify.status)
          : 'pending';
    steps.push(makeStep(
      'oracle',
      'oracle',
      'oracle:certify',
      'Full Certify',
      checkSummaryMeta(latestCertify?.checks ?? [], certifyStatus, latestCertify?.durationMs ?? null),
      certifyStatus,
      {
        attemptId: latestCertify?.id ?? null,
        checks: latestCertify?.checks ?? [],
        summary: latestCertify?.summary ?? (oracleCp ? 'Full differential oracle certification passed.' : null),
        diagnostics: latestCertify?.diagnostics ?? null,
        commit: oracleCp?.commit ?? latestCertify?.resultCommit ?? null,
        durationMs: latestCertify?.durationMs ?? null,
        cost: sumCost(certifyAttempts),
      },
    ));

    const reviewAttempts = stageAttempts.filter(a => a.kind === 'review');
    const latestReview = reviewAttempts.at(-1);
    if (latestReview || oracleCp) {
      const blocking = latestReview ? latestReview.findings.filter(isBlockingFinding).length : 0;
      const minor = latestReview ? latestReview.findings.length - blocking : 0;
      const reviewStatus: StageStepStatus = latestReview
        ? (latestReview.status === 'running' ? 'reviewing' : mapAttemptStatus(latestReview.status))
        : 'done';
      if (latestReview) {
        steps.push(makeStep(
          'oracle',
          'review',
          'oracle:review',
          'Oracle Review',
          reviewMeta(latestReview, blocking, minor),
          reviewStatus,
          {
            attemptId: latestReview.id,
            findings: latestReview.findings,
            summary: latestReview.summary,
            diagnostics: latestReview.diagnostics,
            commit: latestReview.resultCommit,
            durationMs: latestReview.durationMs,
            cost: sumCost(reviewAttempts),
          },
        ));
      }
    }
  }

  const repairCount = oracleAttempts.filter(a => a.kind === 'repair').length;
  const reviewCount = oracleAttempts.filter(a => a.kind === 'review').length;
  let status: StageStepStatus = 'pending';
  if (oracleCp) {
    status = 'done';
  } else if (
    steps.some(s => s.status === 'running' || s.status === 'verifying' || s.status === 'reviewing')
    || suites.some(s => s.status === 'running' || s.status === 'verifying' || s.status === 'reviewing')
    || liveOracle
  ) {
    status = 'running';
  } else if (steps.some(s => s.status === 'failed') || suites.some(s => s.status === 'failed')) {
    status = 'failed';
  } else if (steps.some(s => s.status === 'paused') || suites.some(s => s.status === 'paused')) {
    status = 'paused';
  }

  return {
    active: true,
    status,
    action,
    digest,
    architecture: facts.run.oracleArchitecture,
    checkpointCommit: oracleCp?.commit ?? facts.run.oracleHeadCommit ?? null,
    suiteTotal,
    suiteDone,
    negativeControlExitCode: eventDetail?.negativeControlExitCode ?? null,
    traceability: eventDetail?.traceability ?? null,
    repairCount,
    reviewCount,
    cost: sumCost(oracleAttempts),
    steps,
    suites,
    tasks,
    attemptIds: oracleAttempts.map(a => a.id),
  };
}

export function buildSetup(
  facts: RunFacts,
  live: LiveObservation | undefined,
  setupAttempts: readonly AttemptRecord[],
): DashboardSetup {
  const byName = new Map(facts.checkpoints.map(cp => [cp.name, cp]));
  const initCp = byName.get('init');
  const planCp = byName.get('plan');
  const skeletonCp = byName.get('skeleton');
  const liveActive = live?.active === true;
  const livePhase = live?.status?.phase ?? null;

  const planAttempts = setupAttempts.filter(a => a.kind === 'plan');
  const scaffoldAttempts = setupAttempts.filter(a => a.kind === 'scaffold');
  const verifyAttempts = setupAttempts.filter(a => a.kind === 'check' || a.kind === 'repair');

  const initRunning = !initCp && liveActive && livePhase === 'indexing';
  const initStep = makeStep(
    'setup',
    'checkpoint',
    'setup:init',
    'Init',
    initCp ? shortCommit(initCp.commit, 7, '') : initRunning ? 'indexing…' : 'pending',
    initCp ? 'done' : initRunning ? 'running' : 'pending',
    {
      summary: initCp ? `Captured initial revision ${shortCommit(initCp.commit, 12, '')}` : 'Waiting for initial source indexing.',
      commit: initCp?.commit ?? null,
    },
  );

  const latestPlan = planAttempts.at(-1);
  const planStatus: StageStepStatus = planCp
    ? 'done'
    : latestPlan?.status === 'running' || (liveActive && livePhase === 'planning')
      ? 'running'
      : latestPlan
        ? mapAttemptStatus(latestPlan.status)
        : 'pending';
  const migrationUnits = facts.units.filter(u => u.stage === 'migration');
  const migrationUnitIds = new Set(migrationUnits.map(u => u.id));
  const migrationTasks = facts.tasks.filter(t => migrationUnitIds.has(t.unitId));
  const unitsWithTasks = new Set(migrationTasks.map(t => t.unitId));
  const jitPendingUnits = migrationUnits.filter(u => isUnitJitPending(unitsWithTasks.has(u.id), u.status)).length;
  const planMeta = planCp
    ? jitPendingUnits > 0
      ? `${migrationUnits.length} units · ${migrationTasks.length} tasks · ${jitPendingUnits} JIT pending`
      : `${migrationUnits.length} units · ${migrationTasks.length} tasks`
    : planStatus === 'running'
      ? 'planning…'
      : latestPlan?.status ?? 'pending';
  const planStep = makeStep(
    'setup',
    'plan',
    'setup:plan',
    'Plan',
    planMeta,
    planStatus,
    {
      attemptId: latestPlan?.id ?? null,
      summary: latestPlan?.summary ?? (planCp ? `Planned ${migrationUnits.length} unit(s) and ${migrationTasks.length} task(s).` : null),
      diagnostics: latestPlan?.diagnostics ?? null,
      commit: planCp?.commit ?? latestPlan?.resultCommit ?? null,
      durationMs: latestPlan?.durationMs ?? null,
      cost: sumCost(planAttempts),
    },
  );

  const latestScaffold = scaffoldAttempts.at(-1);
  const scaffoldStatus: StageStepStatus = skeletonCp || latestScaffold?.status === 'passed'
    ? 'done'
    : latestScaffold?.status === 'running' || (liveActive && livePhase === 'scaffolding' && verifyAttempts.length === 0)
      ? 'running'
      : latestScaffold
        ? mapAttemptStatus(latestScaffold.status)
        : 'pending';
  const scaffoldCommit = latestScaffold?.resultCommit ?? skeletonCp?.commit ?? null;
  const scaffoldStep = makeStep(
    'setup',
    'scaffold',
    'setup:scaffold',
    'Scaffold',
    scaffoldCommit ? shortCommit(scaffoldCommit, 7, '') : scaffoldStatus === 'running' ? 'scaffolding…' : scaffoldStatus,
    scaffoldStatus,
    {
      attemptId: latestScaffold?.id ?? null,
      summary: latestScaffold?.summary ?? (skeletonCp ? 'Target skeleton compiled and verified.' : null),
      diagnostics: latestScaffold?.diagnostics ?? null,
      commit: scaffoldCommit,
      durationMs: latestScaffold?.durationMs ?? null,
      cost: sumCost(scaffoldAttempts),
    },
  );

  const verify = projectSetupVerify(verifyAttempts, skeletonCp);
  const steps = [initStep, planStep, scaffoldStep, ...verify.steps];
  const latest = setupAttempts.at(-1);
  let status: StageStepStatus = 'pending';
  if (skeletonCp) {
    status = 'done';
  } else if (
    steps.some(s => s.status === 'running' || s.status === 'verifying')
    || (liveActive && livePhase !== null && ACTIVE_SETUP_PHASES.has(livePhase))
  ) {
    status = 'running';
  } else if (latest && latest.status !== 'passed') {
    status = mapAttemptStatus(latest.status);
  } else if (
    facts.run.status === 'failed'
    || facts.run.status === 'cancelled'
    || (setupAttempts.length > 0 && facts.run.status === 'paused')
  ) {
    status = facts.run.status;
  } else if (steps.some(s => s.status === 'paused')) {
    status = 'paused';
  } else if (steps.some(s => s.status === 'failed')) {
    status = 'failed';
  }

  return {
    status,
    doneCount: steps.filter(s => s.status === 'done').length,
    totalCount: steps.length,
    repairCount: verify.repairCount,
    cost: sumCost(setupAttempts),
    steps,
    attemptIds: setupAttempts.map(a => a.id),
  };
}

interface FinalizationAcc {
  readonly steps: DashboardStageStep[];
  checkIdx: number;
  repairIdx: number;
  fixIdx: number;
  reviewIdx: number;
  lastTrigger: StepTrigger | null;
  latestChecks: readonly CheckResult[];
}

function projectFinalizationCheck(
  acc: FinalizationAcc,
  attempt: AttemptRecord,
  oracleConfigured: boolean,
  liveOracleRunning: boolean,
): void {
  acc.checkIdx++;
  if (attempt.checks.length) acc.latestChecks = attempt.checks;
  const nonOracle = attempt.checks.filter(c => c.name !== 'oracle');
  const oracleCheck = attempt.checks.find(c => c.name === 'oracle') ?? null;

  const failedNonOracle = nonOracle.filter(isHardCheckFailure);
  const nonOracleHardFailed = failedNonOracle.length > 0;
  const oracleOnly = (oracleCheck !== null && nonOracle.length === 0)
    || (attempt.status === 'running' && liveOracleRunning && nonOracle.length === 0);

  let checksStatus: StageStepStatus = 'done';
  if (!oracleOnly) {
    const dur = nonOracle.length ? nonOracle.reduce((sum, c) => sum + c.durationMs, 0) : attempt.durationMs;
    if (nonOracleHardFailed) checksStatus = 'failed';
    else if (oracleCheck !== null) checksStatus = 'done';
    else if (attempt.status === 'running') checksStatus = liveOracleRunning && nonOracle.length > 0 ? 'done' : 'verifying';
    else checksStatus = mapAttemptStatus(attempt.status);

    acc.steps.push(makeStep(
      'finalization',
      'check',
      `fin:check:${acc.checkIdx}`,
      `Checks #${acc.checkIdx}`,
      checkSummaryMeta(nonOracle, checksStatus, dur),
      checksStatus,
      {
        attemptId: attempt.id,
        checks: nonOracle,
        summary: nonOracleHardFailed
          ? `${failedNonOracle.length} workspace check(s) failed`
          : checksStatus === 'done'
            ? 'Workspace checks passed'
            : attempt.summary,
        diagnostics: checksStatus !== 'done' && !nonOracleHardFailed ? attempt.diagnostics : null,
        commit: attempt.resultCommit,
        durationMs: dur,
        cost: attempt.cost,
      },
    ));
  }

  const showOracle = oracleCheck !== null
    || (oracleConfigured && attempt.status === 'running' && liveOracleRunning);
  if (showOracle) {
    acc.steps.push(makeStep(
      'finalization',
      'oracle',
      `fin:oracle:${acc.checkIdx}`,
      `Oracle #${acc.checkIdx}`,
      oracleMeta(oracleCheck),
      oracleCheck ? (oracleCheck.passed ? 'done' : 'failed') : 'running',
      {
        attemptId: attempt.id,
        checks: oracleCheck ? [oracleCheck] : [],
        summary: oracleCheck
          ? (oracleCheck.passed ? 'Oracle verification passed.' : `Oracle failed (exit ${oracleCheck.exitCode ?? 'err'}).`)
          : 'Running oracle verification…',
        commit: attempt.resultCommit,
        durationMs: oracleCheck?.durationMs ?? null,
        cost: oracleOnly ? attempt.cost : null,
      },
    ));
  }

  const failedNames = failedNonOracle.map(c => c.name);
  if (oracleCheck && !oracleCheck.passed) acc.lastTrigger = { kind: 'oracle', label: [...failedNames, 'oracle'].join(', ') };
  else if (failedNames.length) acc.lastTrigger = { kind: 'check', label: failedNames.join(', ') };
  else if (attempt.status === 'failed') acc.lastTrigger = { kind: 'check', label: 'checks' };
  else if (attempt.status === 'passed') acc.lastTrigger = null;
}

function projectFinalizationRepair(acc: FinalizationAcc, attempt: AttemptRecord): void {
  const status = mapAttemptStatus(attempt.status);
  const isReviewFix = acc.lastTrigger?.kind === 'review';
  const trigger = acc.lastTrigger?.label ?? null;
  acc.steps.push(makeStep(
    'finalization',
    'repair',
    isReviewFix ? `fin:fix:${++acc.fixIdx}` : `fin:repair:${++acc.repairIdx}`,
    isReviewFix ? `Fix #${acc.fixIdx}` : `Repair #${acc.repairIdx}`,
    repairMeta(trigger, status, attempt.resultCommit),
    status,
    {
      attemptId: attempt.id,
      trigger,
      summary: attempt.summary,
      diagnostics: attempt.diagnostics,
      commit: attempt.resultCommit,
      durationMs: attempt.durationMs,
      cost: attempt.cost,
    },
  ));
  if (status === 'done') acc.lastTrigger = null;
}

function projectFinalizationReview(acc: FinalizationAcc, attempt: AttemptRecord): void {
  acc.reviewIdx++;
  const blocking = attempt.findings.filter(isBlockingFinding);
  const status: StageStepStatus = attempt.status === 'running'
    ? 'reviewing'
    : attempt.status === 'failed' || blocking.length > 0
      ? 'failed'
      : mapAttemptStatus(attempt.status);

  acc.steps.push(makeStep(
    'finalization',
    'review',
    `fin:review:${acc.reviewIdx}`,
    `Review #${acc.reviewIdx}`,
    reviewMeta(attempt, blocking.length, attempt.findings.length - blocking.length),
    status,
    {
      attemptId: attempt.id,
      findings: attempt.findings,
      summary: attempt.summary,
      diagnostics: attempt.diagnostics,
      commit: attempt.resultCommit,
      durationMs: attempt.durationMs,
      cost: attempt.cost,
    },
  ));

  if (blocking.length > 0) acc.lastTrigger = { kind: 'review', label: `${blocking.length} ${blocking.length === 1 ? 'finding' : 'findings'}` };
  else if (attempt.status === 'failed') acc.lastTrigger = { kind: 'review', label: 'review' };
  else if (attempt.status === 'passed') acc.lastTrigger = null;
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
  const liveOracleRunning = liveActive && livePhase === 'finalizing' && live?.status?.check === 'oracle';

  const sessionCaps = latestSessionCapabilities(facts.events);
  const observedOracle = finalAttempts.some(a => a.checks.some(c => c.name === 'oracle')) || liveOracleRunning;
  const observedReview = finalAttempts.some(a => a.kind === 'review');
  const oracleConfigured = (capabilities?.hasOracle ?? sessionCaps.hasOracle === true) || observedOracle;
  const reviewMode = capabilities?.reviewMode ?? sessionCaps.reviewMode;
  const reviewConfigured = (reviewMode !== undefined && reviewMode !== 'none') || observedReview;
  const migrationUnits = facts.units.filter(u => u.stage === 'migration');
  const unitsIncomplete = migrationUnits.some(u => u.status !== 'done' || u.needsReverify);

  const acc: FinalizationAcc = {
    steps: [],
    checkIdx: 0,
    repairIdx: 0,
    fixIdx: 0,
    reviewIdx: 0,
    lastTrigger: null,
    latestChecks: [],
  };

  const latestAttempt = finalAttempts.at(-1);
  const finalizationStale = !finalCp
    && unitsIncomplete
    && latestAttempt?.status !== 'running'
    && !(liveActive && livePhase === 'finalizing');

  if (!finalAttempts.length) {
    const commit = finalCp?.commit ?? null;
    acc.steps.push(makeStep(
      'finalization',
      'check',
      'fin:check:1',
      'Workspace Checks',
      finalCp || liveOracleRunning ? 'passed' : 'build · test · lint',
      finalCp || liveOracleRunning ? 'done' : liveActive && livePhase === 'finalizing' ? 'verifying' : 'pending',
      { summary: finalCp ? 'Workspace checks completed.' : 'Full-workspace dependencies, build, test, lint, and format checks.', commit },
    ));
    if (oracleConfigured) {
      acc.steps.push(makeStep(
        'finalization',
        'oracle',
        'fin:oracle:1',
        'Oracle',
        finalCp ? 'passed' : liveOracleRunning ? 'running…' : 'parity suite',
        finalCp ? 'done' : liveOracleRunning ? 'running' : 'pending',
        { summary: finalCp ? 'Oracle verification passed.' : 'Target oracle parity verification.', commit },
      ));
    }
    if (reviewConfigured) {
      acc.steps.push(makeStep(
        'finalization',
        'review',
        'fin:review:1',
        'Workspace Review',
        finalCp ? 'passed' : 'reviewer gate',
        finalCp ? 'done' : 'pending',
        { summary: finalCp ? 'Workspace review passed.' : 'Full-workspace reviewer gate after checks and oracle pass.', commit },
      ));
    }
  } else {
    for (const attempt of finalAttempts) {
      if (attempt.kind === 'check') projectFinalizationCheck(acc, attempt, oracleConfigured, liveOracleRunning);
      else if (attempt.kind === 'repair' || attempt.kind === 'conflict') projectFinalizationRepair(acc, attempt);
      else if (attempt.kind === 'review') projectFinalizationReview(acc, attempt);
    }
    if (!finalCp && !finalizationStale) {
      const last = acc.steps.at(-1);
      if (oracleConfigured && acc.reviewIdx === 0 && last?.kind === 'check' && last.status === 'verifying') {
        acc.steps.push(makeStep('finalization', 'oracle', `fin:oracle:${acc.checkIdx}`, `Oracle #${acc.checkIdx}`, 'waiting', 'pending', {
          summary: 'Runs after workspace checks complete.',
        }));
      }
      const tail = acc.steps.at(-1);
      if (
        reviewConfigured
        && acc.reviewIdx === 0
        && liveActive
        && tail !== undefined
        && (tail.kind === 'check' || tail.kind === 'oracle')
        && (tail.status === 'done' || tail.status === 'verifying' || tail.status === 'running' || tail.status === 'pending')
      ) {
        acc.steps.push(makeStep('finalization', 'review', 'fin:review:1', 'Workspace Review', 'waiting', 'pending', {
          summary: 'Full-workspace reviewer gate after checks and oracle pass.',
        }));
      }
    }
  }

  const latestOracleStep = [...acc.steps].reverse().find(s => s.kind === 'oracle');
  const oracleStatus: StageStepStatus | null = oracleConfigured
    ? (finalizationStale
      ? 'pending'
      : (latestOracleStep?.status ?? (finalCp ? 'done' : 'pending')))
    : null;
  let status: StageStepStatus = 'pending';
  if (finalCp) {
    status = 'done';
  } else if (latestAttempt?.status === 'running') {
    status = latestAttempt.kind === 'review' ? 'reviewing' : latestAttempt.kind === 'check' ? 'verifying' : 'running';
  } else if (liveActive && livePhase === 'finalizing') {
    status = 'verifying';
  } else if (finalizationStale) {
    status = 'pending';
  } else if (finalAttempts.length > 0) {
    status = facts.run.status === 'paused' || facts.run.status === 'failed' || facts.run.status === 'cancelled'
      ? facts.run.status
      : (acc.steps.at(-1)?.status ?? 'verifying');
  } else if (migrationUnits.length > 0 && !unitsIncomplete && (facts.run.status === 'failed' || facts.run.status === 'cancelled')) {
    status = facts.run.status;
  }

  return {
    status,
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
