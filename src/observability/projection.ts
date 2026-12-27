import { blockingFinding, type CheckResult } from '../contracts.ts';
import type { LiveObservation } from '../state/live.ts';
import type { RunAvailability, RunFacts } from '../state/read-model.ts';
import type { AttemptRecord, CheckpointRecord } from '../state/store.ts';
import type {
  AttemptScope,
  DashboardCapabilities,
  DashboardFinalization,
  DashboardSetup,
  DashboardSnapshot,
  DashboardStageStep,
  DashboardTask,
  DashboardUnit,
  StageStepStatus,
} from './model.ts';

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

function hasWorkspaceOnlyCheck(checks: readonly CheckResult[]): boolean {
  return checks.some(c => c.name === 'oracle' || c.name === 'test' || c.name === 'lint' || c.name === 'format');
}

export function classifyAttemptScopes(
  attempts: readonly AttemptRecord[],
  checkpoints: readonly CheckpointRecord[],
): Record<number, AttemptScope> {
  const skeletonCp = checkpoints.find(cp => cp.name === 'skeleton');
  const scopes: Record<number, AttemptScope> = {};
  let inScaffold = false;

  for (const attempt of attempts) {
    if (attempt.unitId !== null) {
      inScaffold = false;
      scopes[attempt.id] = 'unit';
      continue;
    }
    if (attempt.kind === 'plan') {
      inScaffold = false;
      scopes[attempt.id] = 'setup';
      continue;
    }
    if (attempt.kind === 'scaffold') {
      inScaffold = true;
      scopes[attempt.id] = 'setup';
      continue;
    }
    if (attempt.kind === 'review' || attempt.kind === 'finalize') {
      inScaffold = false;
      scopes[attempt.id] = 'finalization';
      continue;
    }
    if (attempt.kind === 'check' || attempt.kind === 'repair') {
      if (hasWorkspaceOnlyCheck(attempt.checks)) {
        inScaffold = false;
        scopes[attempt.id] = 'finalization';
        continue;
      }
      if (inScaffold && skeletonCp && attempt.startedAt > skeletonCp.createdAt) {
        inScaffold = false;
      }
      scopes[attempt.id] = inScaffold ? 'setup' : 'finalization';
      continue;
    }
    scopes[attempt.id] = 'setup';
  }

  return scopes;
}

function emptySetup(): DashboardSetup {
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

function emptyFinalization(capabilities?: DashboardCapabilities): DashboardFinalization {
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

export function emptySnapshot(
  availability: RunAvailability,
  capabilities?: DashboardCapabilities,
): DashboardSnapshot {
  return {
    availability,
    marker: null,
    run: null,
    live: { active: false, phase: null, detail: null },
    setup: emptySetup(),
    finalization: emptyFinalization(capabilities),
    attemptScopes: {},
    units: [],
    tasks: [],
    guidance: [],
    attempts: [],
    checkpoints: [],
    events: [],
    totals: { calls: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  };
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

function buildSetup(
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
    : latestPlan
      ? mapAttemptStatus(latestPlan.status)
      : liveActive && livePhase === 'planning'
        ? 'running'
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
    : latestScaffold
      ? mapAttemptStatus(latestScaffold.status)
      : liveActive && livePhase === 'scaffolding'
        ? 'running'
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
      const status = mapAttemptStatus(attempt.status);
      const hardFailures = attempt.checks.filter(c => !c.passed && c.severity === 'hard');
      lastTrigger = hardFailures.length ? hardFailures.map(c => c.name).join(', ') : attempt.status === 'failed' ? 'build' : null;
      steps.push({
        id: `setup:check:${attempt.id}`,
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
        id: `setup:repair:${attempt.id}`,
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
      lastTrigger = null;
    }
  }

  if (!verifyAttempts.length && !skeletonCp) {
    steps.push({
      id: 'setup:check:pending',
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
  let status: StageStepStatus;
  if (skeletonCp) {
    status = 'done';
  } else if (steps.some(s => s.status === 'failed')) {
    status = 'failed';
  } else if (steps.some(s => s.status === 'paused')) {
    status = 'paused';
  } else if (steps.some(s => s.status === 'running' || s.status === 'verifying')) {
    status = 'running';
  } else if (liveActive && (livePhase === 'starting' || livePhase === 'indexing' || livePhase === 'planning' || livePhase === 'scaffolding')) {
    status = 'running';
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

function buildFinalization(
  facts: RunFacts,
  live: LiveObservation | undefined,
  capabilities: DashboardCapabilities | undefined,
  finalAttempts: readonly AttemptRecord[],
): DashboardFinalization {
  const finalCp = facts.checkpoints.find(cp => cp.name === 'final') ?? null;
  const liveActive = live?.active === true;
  const livePhase = live?.status?.phase ?? null;
  const liveDetail = live?.status?.detail ?? null;
  const liveOracleRunning = liveActive
    && livePhase === 'finalizing'
    && Boolean(liveDetail?.toLowerCase().includes('oracle'));

  const observedOracle = finalAttempts.some(a => a.checks.some(c => c.name === 'oracle')) || liveOracleRunning;
  const observedReview = finalAttempts.some(a => a.kind === 'review');
  const oracleConfigured = capabilities?.hasOracle ?? observedOracle;
  const reviewConfigured = capabilities?.reviewMode !== undefined
    ? capabilities.reviewMode !== 'none'
    : observedReview;

  const steps: DashboardStageStep[] = [];
  let checkIdx = 0;
  let repairIdx = 0;
  let reviewIdx = 0;
  let lastTrigger: string | null = null;
  let latestChecks: readonly CheckResult[] = [];
  let latestOracle: CheckResult | null = null;

  if (!finalAttempts.length) {
    const baseStatus: StageStepStatus = finalCp
      ? 'done'
      : liveActive && livePhase === 'finalizing'
        ? 'verifying'
        : 'pending';
    steps.push({
      id: 'fin:checks:pending',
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
        id: 'fin:oracle:pending',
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
        id: 'fin:review:pending',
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
  } else {
    for (const attempt of finalAttempts) {
      if (attempt.kind === 'check') {
        checkIdx++;
        if (attempt.checks.length) latestChecks = attempt.checks;
        const nonOracle = attempt.checks.filter(c => c.name !== 'oracle');
        const oracleCheck = attempt.checks.find(c => c.name === 'oracle') ?? null;
        if (oracleCheck) latestOracle = oracleCheck;

        const nonOracleHardFailed = nonOracle.some(c => !c.passed && c.severity === 'hard');
        const nonOracleDur = nonOracle.length
          ? nonOracle.reduce((sum, c) => sum + c.durationMs, 0)
          : attempt.durationMs;

        let checksStatus: StageStepStatus;
        if (nonOracleHardFailed) {
          checksStatus = 'failed';
        } else if (oracleCheck !== null) {
          checksStatus = 'done';
        } else if (attempt.status === 'running') {
          checksStatus = liveOracleRunning && nonOracle.length > 0 ? 'done' : 'verifying';
        } else {
          checksStatus = mapAttemptStatus(attempt.status);
        }

        const nonOracleDiagnostics = nonOracle
          .filter(c => !c.passed)
          .map(c => `[${c.name} (${c.severity}, exit ${c.exitCode ?? 'n/a'})]\n${c.output}`)
          .join('\n\n') || null;

        steps.push({
          id: `fin:check:${attempt.id}`,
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
          diagnostics: nonOracleHardFailed ? (nonOracleDiagnostics ?? attempt.diagnostics) : null,
          commit: attempt.resultCommit,
          durationMs: nonOracleDur,
          cost: attempt.cost ?? 0,
        });

        const showOracleNode = oracleCheck !== null
          || (oracleConfigured && attempt.status === 'running' && (liveOracleRunning || checksStatus === 'done'));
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
            id: `fin:oracle:${attempt.id}`,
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
            cost: 0,
          });
        }

        if (oracleCheck && !oracleCheck.passed) {
          lastTrigger = 'oracle';
        } else if (nonOracleHardFailed) {
          lastTrigger = nonOracle.filter(c => !c.passed && c.severity === 'hard').map(c => c.name).join(', ');
        } else if (attempt.status === 'failed') {
          lastTrigger = 'checks';
        } else {
          lastTrigger = null;
        }
      } else if (attempt.kind === 'repair' || attempt.kind === 'finalize') {
        repairIdx++;
        const status = mapAttemptStatus(attempt.status);
        const isReviewFix = lastTrigger !== null && lastTrigger.includes('finding');
        const detail = status === 'running'
          ? 'running…'
          : status === 'failed'
            ? 'failed'
            : attempt.resultCommit
              ? shortSha(attempt.resultCommit)
              : status;
        steps.push({
          id: `fin:repair:${attempt.id}`,
          stage: 'finalization',
          kind: 'repair',
          label: `${isReviewFix ? 'Fix' : 'Repair'} #${repairIdx}`,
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
        lastTrigger = null;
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
          id: `fin:review:${attempt.id}`,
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
          lastTrigger = `${blocking.length} ${blocking.length === 1 ? 'finding' : 'findings'}`;
        } else if (attempt.status === 'failed') {
          lastTrigger = 'review';
        } else {
          lastTrigger = null;
        }
      }
    }

    const lastStep = steps.at(-1);
    if (!finalCp && oracleConfigured && lastStep?.kind === 'check' && lastStep.status === 'verifying') {
      steps.push({
        id: 'fin:oracle:pending',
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
    if (!finalCp && reviewConfigured && reviewIdx === 0) {
      steps.push({
        id: 'fin:review:pending',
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
    repairCount: repairIdx,
    reviewCount: reviewIdx,
    cost: finalAttempts.reduce((sum, a) => sum + (a.cost ?? 0), 0),
    checkpointCommit: finalCp?.commit ?? null,
    steps,
    attemptIds: finalAttempts.map(a => a.id),
  };
}

export function projectFacts(
  facts: RunFacts,
  live?: LiveObservation,
  capabilities?: DashboardCapabilities,
): DashboardSnapshot {
  const tasksByUnit = new Map<string, DashboardTask[]>();
  const tasks: DashboardTask[] = facts.tasks.map(t => {
    const item: DashboardTask = {
      id: t.id,
      unitId: t.unitId,
      description: t.description,
      sources: t.sources,
      paths: t.paths,
      status: t.status,
      dependsOn: t.dependsOn,
      baseCommit: t.baseCommit,
      commitSha: t.commitSha,
      attempts: t.attempts,
    };
    const list = tasksByUnit.get(t.unitId);
    if (list) list.push(item);
    else tasksByUnit.set(t.unitId, [item]);
    return item;
  });

  const attemptStats = new Map<string, { count: number; cost: number }>();
  for (const a of facts.attempts) {
    if (!a.unitId) continue;
    const current = attemptStats.get(a.unitId) ?? { count: 0, cost: 0 };
    current.count++;
    current.cost += a.cost ?? 0;
    attemptStats.set(a.unitId, current);
  }

  const units: DashboardUnit[] = facts.units.map(u => {
    const unitTasks = tasksByUnit.get(u.id) ?? [];
    const stats = attemptStats.get(u.id) ?? { count: 0, cost: 0 };
    return {
      id: u.id,
      root: u.root,
      packageName: u.packageName,
      contract: u.contract,
      status: u.status,
      dependsOn: u.dependsOn,
      baseCommit: u.baseCommit,
      branchCommit: u.branchCommit,
      mergedCommit: u.mergedCommit,
      needsReverify: u.needsReverify,
      repairAttempts: u.repairAttempts,
      reviewRounds: u.reviewRounds,
      taskTotal: unitTasks.length,
      taskDone: unitTasks.filter(t => t.status === 'done').length,
      attemptCount: stats.count,
      cost: stats.cost,
    };
  });

  const attemptScopes = classifyAttemptScopes(facts.attempts, facts.checkpoints);
  const setupAttempts = facts.attempts.filter(a => attemptScopes[a.id] === 'setup');
  const finalizationAttempts = facts.attempts.filter(a => attemptScopes[a.id] === 'finalization');

  return {
    availability: 'ready',
    marker: facts.marker,
    run: {
      id: facts.run.id,
      name: facts.run.name,
      status: facts.run.status,
      headCommit: facts.run.headCommit,
      architecture: facts.run.architecture,
      skippedSources: facts.run.skippedSources,
      error: facts.run.error,
      createdAt: facts.run.createdAt,
      updatedAt: facts.run.updatedAt,
    },
    live: {
      active: live?.active === true,
      phase: live?.status?.phase ?? null,
      detail: live?.status?.detail ?? null,
    },
    setup: buildSetup(facts, live, setupAttempts),
    finalization: buildFinalization(facts, live, capabilities, finalizationAttempts),
    attemptScopes,
    units,
    tasks,
    guidance: facts.guidance,
    attempts: facts.attempts,
    checkpoints: facts.checkpoints,
    events: facts.events,
    totals: facts.totals,
  };
}
