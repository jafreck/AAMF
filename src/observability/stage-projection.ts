import { z } from 'zod';
import type { CheckResult } from '../contracts.ts';
import type { LiveObservation, LiveStatus } from '../state/live.ts';
import type { RunFacts } from '../state/read-model.ts';
import type { AttemptRecord, CheckpointRecord, EventRecord } from '../state/store.ts';
import {
  formatDuration,
  isBlockingFinding,
  isHardCheckFailure,
  isUnitJitPending,
  shortCommit,
  type DashboardCapabilities,
  type DashboardFinalization,
  type DashboardSetup,
  type DashboardStageStep,
  type StageStepKind,
  type StageStepStatus,
} from './model.ts';

type Stage = 'setup' | 'finalization';
type StepTrigger = { readonly kind: 'check' | 'oracle' | 'review'; readonly label: string };
type StepExtras = Partial<Omit<DashboardStageStep, 'id' | 'stage' | 'kind' | 'label' | 'meta' | 'status'>>;
type ChainStepResult = { readonly steps: readonly DashboardStageStep[]; readonly trigger: StepTrigger | null };

interface ChainOptions {
  readonly stage: Stage;
  readonly oracleConfigured?: boolean;
  readonly liveOracleRunning?: boolean;
}

interface ProjectedChain {
  readonly steps: readonly DashboardStageStep[];
  readonly checkCount: number;
  readonly repairCount: number;
  readonly reviewCount: number;
  readonly latestChecks: readonly CheckResult[];
}

const sessionDetailSchema = z.object({
  hasOracle: z.boolean().optional(),
  reviewMode: z.enum(['none', 'unit', 'task']).optional(),
});

const ACTIVE_SETUP_PHASES = new Set<LiveStatus['phase']>(['starting', 'indexing', 'planning', 'scaffolding']);
const REVIEW_WAIT_STATUSES = new Set<StageStepStatus>(['done', 'verifying', 'running', 'pending']);
const STEP_DEFAULTS: Omit<DashboardStageStep, 'id' | 'stage' | 'kind' | 'label' | 'meta' | 'status'> = {
  attemptId: null, trigger: null, checks: [], findings: [], summary: null, diagnostics: null, commit: null, durationMs: null, cost: null,
};

const stagePrefix = (stage: Stage): string => (stage === 'setup' ? 'setup' : 'fin');
const mapAttemptStatus = (status: AttemptRecord['status']): StageStepStatus => (status === 'passed' ? 'done' : status);
const isReviewEnabled = (mode: DashboardCapabilities['reviewMode']): boolean => mode !== undefined && mode !== 'none';
const isTerminalRunStatus = (s: RunFacts['run']['status']): s is 'failed' | 'cancelled' => s === 'failed' || s === 'cancelled';
const isStoppedRunStatus = (s: RunFacts['run']['status']): s is 'paused' | 'failed' | 'cancelled' => s === 'paused' || isTerminalRunStatus(s);
const joinMeta = (head: string, tail: string): string => (tail ? `${head} · ${tail}` : head);

const makeStep = (
  stage: Stage, kind: StageStepKind, id: string, label: string, meta: string, status: StageStepStatus, extras: StepExtras = {},
): DashboardStageStep => ({ ...STEP_DEFAULTS, id, stage, kind, label, meta, status, ...extras });

const attemptExtras = (attempt: AttemptRecord | undefined, overrides: StepExtras = {}): StepExtras => ({
  attemptId: attempt?.id ?? null,
  summary: attempt?.summary ?? null,
  diagnostics: attempt?.diagnostics ?? null,
  commit: attempt?.resultCommit ?? null,
  durationMs: attempt?.durationMs ?? null,
  cost: attempt?.cost ?? null,
  ...overrides,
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

function sumCost(attempts: readonly AttemptRecord[]): number | null {
  const costs = attempts.map(a => a.cost).filter((c): c is number => c !== null);
  return costs.length ? costs.reduce((a, b) => a + b, 0) : null;
}

function checkSummaryMeta(checks: readonly CheckResult[], status: StageStepStatus, durationMs: number | null): string {
  const hardFailures = checks.filter(isHardCheckFailure);
  const dur = formatDuration(durationMs, '');
  if (hardFailures.length) return joinMeta(`${hardFailures.map(c => c.name).join(', ')} ✗`, dur);
  if (checks.length) return joinMeta(`${checks.filter(c => c.passed).length}/${checks.length} ✓`, dur);
  if (status === 'running' || status === 'verifying') return 'running…';
  return status === 'done' ? joinMeta('passed', dur) : status;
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
  return oracleCheck
    ? joinMeta(oracleCheck.passed ? 'pass' : `exit ${oracleCheck.exitCode ?? 'err'}`, formatDuration(oracleCheck.durationMs, ''))
    : 'running…';
}

const nextTrigger = (attempt: AttemptRecord, failure: StepTrigger | null, previous: StepTrigger | null): StepTrigger | null =>
  failure ?? (attempt.status === 'passed' ? null : previous);

function buildOracleStep(attempt: AttemptRecord, index: number, oracleCheck: CheckResult | null, oracleOnly: boolean): DashboardStageStep {
  return makeStep(
    'finalization', 'oracle', `fin:oracle:${index}`, `Oracle #${index}`,
    oracleMeta(oracleCheck),
    oracleCheck ? (oracleCheck.passed ? 'done' : 'failed') : 'running',
    attemptExtras(attempt, {
      checks: oracleCheck ? [oracleCheck] : [],
      summary: oracleCheck
        ? (oracleCheck.passed ? 'Oracle verification passed.' : `Oracle failed (exit ${oracleCheck.exitCode ?? 'err'}).`)
        : 'Running oracle verification…',
      diagnostics: null,
      durationMs: oracleCheck?.durationMs ?? null,
      cost: oracleOnly ? attempt.cost : null,
    }),
  );
}

function buildCheckSteps(
  attempt: AttemptRecord, index: number, totalChecks: number, options: ChainOptions, previousTrigger: StepTrigger | null,
): ChainStepResult {
  const isFinal = options.stage === 'finalization';
  const liveOracle = options.liveOracleRunning === true;
  const nonOracle = isFinal ? attempt.checks.filter(c => c.name !== 'oracle') : attempt.checks;
  const oracleCheck = isFinal ? (attempt.checks.find(c => c.name === 'oracle') ?? null) : null;
  const hardFailures = nonOracle.filter(isHardCheckFailure);
  const oracleOnly = isFinal && nonOracle.length === 0 && (oracleCheck !== null || (attempt.status === 'running' && liveOracle));

  const steps: DashboardStageStep[] = [];
  if (!oracleOnly) {
    const durationMs = isFinal && nonOracle.length ? nonOracle.reduce((sum, c) => sum + c.durationMs, 0) : attempt.durationMs;
    const status: StageStepStatus = isFinal && hardFailures.length ? 'failed'
      : oracleCheck !== null ? 'done'
        : attempt.status === 'running' ? (liveOracle && nonOracle.length > 0 ? 'done' : 'verifying')
          : mapAttemptStatus(attempt.status);
    const label = isFinal ? `Checks #${index}` : (totalChecks > 1 ? `Build Check #${index}` : 'Build Check');
    const summary = isFinal
      ? (hardFailures.length ? `${hardFailures.length} workspace check(s) failed` : status === 'done' ? 'Workspace checks passed' : attempt.summary)
      : attempt.summary;

    steps.push(makeStep(
      options.stage, 'check', `${stagePrefix(options.stage)}:check:${index}`, label,
      checkSummaryMeta(nonOracle, status, durationMs), status,
      attemptExtras(attempt, {
        checks: nonOracle,
        summary,
        diagnostics: status !== 'done' && !hardFailures.length ? attempt.diagnostics : null,
        durationMs,
      }),
    ));
  }

  if (oracleCheck !== null || (options.oracleConfigured === true && attempt.status === 'running' && liveOracle)) {
    steps.push(buildOracleStep(attempt, index, oracleCheck, oracleOnly));
  }

  const failedNames = hardFailures.map(c => c.name);
  const failure: StepTrigger | null = oracleCheck && !oracleCheck.passed
    ? { kind: 'oracle', label: [...failedNames, 'oracle'].join(', ') }
    : failedNames.length ? { kind: 'check', label: failedNames.join(', ') }
      : attempt.status === 'failed' ? { kind: 'check', label: isFinal ? 'checks' : 'build' }
        : null;
  return { steps, trigger: nextTrigger(attempt, failure, previousTrigger) };
}

function buildRepairStep(
  stage: Stage, attempt: AttemptRecord, index: number, isFix: boolean, previousTrigger: StepTrigger | null,
): ChainStepResult {
  const status = mapAttemptStatus(attempt.status);
  const triggerLabel = previousTrigger?.label ?? null;
  const step = makeStep(
    stage, 'repair', `${stagePrefix(stage)}:${isFix ? 'fix' : 'repair'}:${index}`, `${isFix ? 'Fix' : 'Repair'} #${index}`,
    repairMeta(triggerLabel, status, attempt.resultCommit), status,
    attemptExtras(attempt, { trigger: triggerLabel }),
  );
  return { steps: [step], trigger: status === 'done' ? null : previousTrigger };
}

function buildReviewStep(attempt: AttemptRecord, index: number, previousTrigger: StepTrigger | null): ChainStepResult {
  const blocking = attempt.findings.filter(isBlockingFinding).length;
  const status: StageStepStatus = attempt.status === 'running' ? 'reviewing'
    : attempt.status === 'failed' || blocking > 0 ? 'failed'
      : mapAttemptStatus(attempt.status);
  const step = makeStep(
    'finalization', 'review', `fin:review:${index}`, `Review #${index}`,
    reviewMeta(attempt, blocking, attempt.findings.length - blocking), status,
    attemptExtras(attempt, { findings: attempt.findings }),
  );
  const failure: StepTrigger | null = blocking > 0
    ? { kind: 'review', label: `${blocking} ${blocking === 1 ? 'finding' : 'findings'}` }
    : attempt.status === 'failed' ? { kind: 'review', label: 'review' }
      : null;
  return { steps: [step], trigger: nextTrigger(attempt, failure, previousTrigger) };
}

function projectAttemptChain(attempts: readonly AttemptRecord[], options: ChainOptions): ProjectedChain {
  const totalChecks = attempts.filter(a => a.kind === 'check').length;
  const steps: DashboardStageStep[] = [];
  let checkCount = 0;
  let repairCount = 0;
  let fixCount = 0;
  let reviewCount = 0;
  let trigger: StepTrigger | null = null;

  for (const attempt of attempts) {
    let result: ChainStepResult | null = null;
    if (attempt.kind === 'check') {
      result = buildCheckSteps(attempt, ++checkCount, totalChecks, options, trigger);
    } else if (attempt.kind === 'repair' || attempt.kind === 'conflict') {
      const isFix = options.stage === 'finalization' && trigger?.kind === 'review';
      result = buildRepairStep(options.stage, attempt, isFix ? ++fixCount : ++repairCount, isFix, trigger);
    } else if (options.stage === 'finalization' && attempt.kind === 'review') {
      result = buildReviewStep(attempt, ++reviewCount, trigger);
    }
    if (result) {
      steps.push(...result.steps);
      trigger = result.trigger;
    }
  }

  return {
    steps,
    checkCount,
    repairCount: repairCount + fixCount,
    reviewCount,
    latestChecks: attempts.findLast(a => a.kind === 'check' && a.checks.length > 0)?.checks ?? [],
  };
}

function setupStepStatus(done: boolean, liveRunning: boolean, latest?: AttemptRecord): StageStepStatus {
  if (done) return 'done';
  if (latest?.status === 'running' || liveRunning) return 'running';
  return latest ? mapAttemptStatus(latest.status) : 'pending';
}

function pendingFinalizationSteps(
  finalCp: CheckpointRecord | null, liveFinalizing: boolean, liveOracleRunning: boolean, oracleConfigured: boolean, reviewConfigured: boolean,
): readonly DashboardStageStep[] {
  const commit = finalCp?.commit ?? null;
  const steps: DashboardStageStep[] = [
    makeStep(
      'finalization', 'check', 'fin:check:1', 'Workspace Checks',
      finalCp || liveOracleRunning ? 'passed' : 'build · test · lint',
      finalCp || liveOracleRunning ? 'done' : liveFinalizing ? 'verifying' : 'pending',
      { summary: finalCp ? 'Workspace checks completed.' : 'Full-workspace dependencies, build, test, lint, and format checks.', commit },
    ),
  ];
  if (oracleConfigured) {
    steps.push(makeStep(
      'finalization', 'oracle', 'fin:oracle:1', 'Oracle',
      finalCp ? 'passed' : liveOracleRunning ? 'running…' : 'parity suite',
      finalCp ? 'done' : liveOracleRunning ? 'running' : 'pending',
      { summary: finalCp ? 'Oracle verification passed.' : 'Target oracle parity verification.', commit },
    ));
  }
  if (reviewConfigured) {
    steps.push(makeStep(
      'finalization', 'review', 'fin:review:1', 'Workspace Review',
      finalCp ? 'passed' : 'reviewer gate',
      finalCp ? 'done' : 'pending',
      { summary: finalCp ? 'Workspace review passed.' : 'Full-workspace reviewer gate after checks and oracle pass.', commit },
    ));
  }
  return steps;
}

function trailingFinalizationSteps(
  chain: ProjectedChain, oracleConfigured: boolean, reviewConfigured: boolean, liveActive: boolean,
): readonly DashboardStageStep[] {
  if (chain.reviewCount > 0) return [];
  const extra: DashboardStageStep[] = [];
  const last = chain.steps.at(-1);
  if (oracleConfigured && last?.kind === 'check' && last.status === 'verifying') {
    extra.push(makeStep('finalization', 'oracle', `fin:oracle:${chain.checkCount}`, `Oracle #${chain.checkCount}`, 'waiting', 'pending', {
      summary: 'Runs after workspace checks complete.',
    }));
  }
  const tail = extra.at(-1) ?? last;
  if (reviewConfigured && liveActive && tail && (tail.kind === 'check' || tail.kind === 'oracle') && REVIEW_WAIT_STATUSES.has(tail.status)) {
    extra.push(makeStep('finalization', 'review', 'fin:review:1', 'Workspace Review', 'waiting', 'pending', {
      summary: 'Full-workspace reviewer gate after checks and oracle pass.',
    }));
  }
  return extra;
}

export function emptySetup(): DashboardSetup {
  return { status: 'pending', doneCount: 0, totalCount: 0, repairCount: 0, cost: null, steps: [], attemptIds: [] };
}

export function emptyFinalization(capabilities?: DashboardCapabilities): DashboardFinalization {
  const oracleConfigured = capabilities?.hasOracle === true;
  return {
    status: 'pending',
    oracleConfigured,
    reviewConfigured: isReviewEnabled(capabilities?.reviewMode),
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

export function buildSetup(
  facts: RunFacts, live: LiveObservation | undefined, setupAttempts: readonly AttemptRecord[],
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

  const initStatus = setupStepStatus(Boolean(initCp), liveActive && livePhase === 'indexing');
  const initStep = makeStep(
    'setup', 'checkpoint', 'setup:init', 'Init',
    initCp ? shortCommit(initCp.commit, 7, '') : initStatus === 'running' ? 'indexing…' : 'pending',
    initStatus,
    {
      summary: initCp ? `Captured initial revision ${shortCommit(initCp.commit, 12, '')}` : 'Waiting for initial source indexing.',
      commit: initCp?.commit ?? null,
    },
  );

  const latestPlan = planAttempts.at(-1);
  const planStatus = setupStepStatus(Boolean(planCp), liveActive && livePhase === 'planning', latestPlan);
  const unitsWithTasks = new Set(facts.tasks.map(t => t.unitId));
  const jitPending = facts.units.filter(u => isUnitJitPending(unitsWithTasks.has(u.id), u.status)).length;
  const planMeta = planCp
    ? joinMeta(`${facts.units.length} units · ${facts.tasks.length} tasks`, jitPending > 0 ? `${jitPending} JIT pending` : '')
    : planStatus === 'running' ? 'planning…' : latestPlan?.status ?? 'pending';
  const planStep = makeStep('setup', 'plan', 'setup:plan', 'Plan', planMeta, planStatus, attemptExtras(latestPlan, {
    summary: latestPlan?.summary ?? (planCp ? `Planned ${facts.units.length} unit(s) and ${facts.tasks.length} task(s).` : null),
    commit: planCp?.commit ?? latestPlan?.resultCommit ?? null,
    cost: sumCost(planAttempts),
  }));

  const latestScaffold = scaffoldAttempts.at(-1);
  const scaffoldStatus = setupStepStatus(
    Boolean(skeletonCp) || latestScaffold?.status === 'passed',
    liveActive && livePhase === 'scaffolding' && verifyAttempts.length === 0,
    latestScaffold,
  );
  const scaffoldCommit = latestScaffold?.resultCommit ?? skeletonCp?.commit ?? null;
  const scaffoldStep = makeStep(
    'setup', 'scaffold', 'setup:scaffold', 'Scaffold',
    scaffoldCommit ? shortCommit(scaffoldCommit, 7, '') : scaffoldStatus === 'running' ? 'scaffolding…' : scaffoldStatus,
    scaffoldStatus,
    attemptExtras(latestScaffold, {
      summary: latestScaffold?.summary ?? (skeletonCp ? 'Target skeleton compiled and verified.' : null),
      commit: scaffoldCommit,
      cost: sumCost(scaffoldAttempts),
    }),
  );

  const verify = verifyAttempts.length ? projectAttemptChain(verifyAttempts, { stage: 'setup' }) : null;
  const verifySteps = verify ? verify.steps
    : skeletonCp ? []
      : [makeStep('setup', 'check', 'setup:check:1', 'Build Check', 'build', 'pending', { summary: 'Verifies the target skeleton compiles.' })];

  const steps = [initStep, planStep, scaffoldStep, ...verifySteps];
  const latest = setupAttempts.at(-1);
  const runStatus = facts.run.status;
  const setupActive = steps.some(s => s.status === 'running' || s.status === 'verifying')
    || (liveActive && livePhase !== null && ACTIVE_SETUP_PHASES.has(livePhase));
  let status: StageStepStatus = 'pending';
  if (skeletonCp) status = 'done';
  else if (setupActive) status = 'running';
  else if (latest && latest.status !== 'passed') status = mapAttemptStatus(latest.status);
  else if (isTerminalRunStatus(runStatus) || (setupAttempts.length > 0 && runStatus === 'paused')) status = runStatus;
  else if (steps.some(s => s.status === 'paused')) status = 'paused';
  else if (steps.some(s => s.status === 'failed')) status = 'failed';

  return {
    status,
    doneCount: steps.filter(s => s.status === 'done').length,
    totalCount: steps.length,
    repairCount: verify?.repairCount ?? 0,
    cost: sumCost(setupAttempts),
    steps,
    attemptIds: setupAttempts.map(a => a.id),
  };
}

export function buildFinalization(
  facts: RunFacts, live: LiveObservation | undefined, capabilities: DashboardCapabilities | undefined, finalAttempts: readonly AttemptRecord[],
): DashboardFinalization {
  const finalCp = facts.checkpoints.find(cp => cp.name === 'final') ?? null;
  const liveActive = live?.active === true;
  const liveFinalizing = liveActive && live?.status?.phase === 'finalizing';
  const liveOracleRunning = liveFinalizing && live?.status?.check === 'oracle';

  const sessionCaps = latestSessionCapabilities(facts.events);
  const observedOracle = finalAttempts.some(a => a.checks.some(c => c.name === 'oracle')) || liveOracleRunning;
  const observedReview = finalAttempts.some(a => a.kind === 'review');
  const oracleConfigured = (capabilities?.hasOracle ?? sessionCaps.hasOracle === true) || observedOracle;
  const reviewConfigured = isReviewEnabled(capabilities?.reviewMode ?? sessionCaps.reviewMode) || observedReview;
  const unitsIncomplete = facts.units.some(u => u.status !== 'done' || u.needsReverify);
  const latestAttempt = finalAttempts.at(-1);
  const finalizationStale = !finalCp && unitsIncomplete && latestAttempt?.status !== 'running' && !liveFinalizing;

  const chain = finalAttempts.length
    ? projectAttemptChain(finalAttempts, { stage: 'finalization', oracleConfigured, liveOracleRunning })
    : null;
  const steps = chain
    ? [...chain.steps, ...(finalCp || finalizationStale ? [] : trailingFinalizationSteps(chain, oracleConfigured, reviewConfigured, liveActive))]
    : pendingFinalizationSteps(finalCp, liveFinalizing, liveOracleRunning, oracleConfigured, reviewConfigured);

  const oracleStatus: StageStepStatus | null = oracleConfigured
    ? (finalizationStale ? 'pending' : (steps.findLast(s => s.kind === 'oracle')?.status ?? (finalCp ? 'done' : 'pending')))
    : null;

  const runStatus = facts.run.status;
  let status: StageStepStatus = 'pending';
  if (finalCp) {
    status = 'done';
  } else if (latestAttempt?.status === 'running') {
    status = latestAttempt.kind === 'review' ? 'reviewing' : latestAttempt.kind === 'check' ? 'verifying' : 'running';
  } else if (liveFinalizing) {
    status = 'verifying';
  } else if (finalizationStale) {
    status = 'pending';
  } else if (finalAttempts.length > 0) {
    status = isStoppedRunStatus(runStatus) ? runStatus : (steps.at(-1)?.status ?? 'verifying');
  } else if (facts.units.length > 0 && !unitsIncomplete && isTerminalRunStatus(runStatus)) {
    status = runStatus;
  }

  return {
    status,
    oracleConfigured,
    reviewConfigured,
    oracleStatus,
    latestChecks: chain?.latestChecks ?? [],
    repairCount: chain?.repairCount ?? 0,
    reviewCount: chain?.reviewCount ?? 0,
    cost: sumCost(finalAttempts),
    checkpointCommit: finalCp?.commit ?? null,
    steps,
    attemptIds: finalAttempts.map(a => a.id),
  };
}
