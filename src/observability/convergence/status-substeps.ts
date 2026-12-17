/**
 * Open obligations query, active elapsed time computation, Stage 4/5
 * sub-stepper synthesis, and overall phase status resolution.
 *
 * @module observability/convergence/status-substeps
 */

import type { DatabaseSync } from "node:sqlite";
import { isOracleGateName } from "../../verification/oracle.js";
import type {
  RunProcessStatus,
  SessionSummary,
  Stage4GateStatus,
  Stage4InvocationSummary,
  Stage4ObligationBucket,
  Stage4ObligationItem,
  Stage4OpenObligationsSummary,
  Stage4PhaseStatus,
  Stage4ProgressView,
  Stage4RoundView,
  Stage4SubstepSummary,
} from "../progress-types.js";
import {
  MAX_OPEN_OBLIGATION_ITEMS,
  PAUSE_GAP_THRESHOLD_MS,
  asNumber,
  asString,
  isAuditGateName,
  type ConvergenceStage,
  type InternalGateEntry,
  type RawRow,
} from "./progress-types.js";

export function queryOpenObligations(db: DatabaseSync): Stage4OpenObligationsSummary {
  const rows = db
    .prepare(
      `SELECT COALESCE(unit_id, 'workspace') AS unit_key, kind, COUNT(*) AS cnt
       FROM obligations
       WHERE status = 'open'
       GROUP BY unit_key, kind
       ORDER BY cnt DESC, unit_key ASC, kind ASC`,
    )
    .all() as RawRow[];

  let total = 0;
  const byKind: Record<string, number> = {};
  const unitMap = new Map<string, { count: number; byKind: Record<string, number> }>();

  for (const row of rows) {
    const unitId = asString(row['unit_key']) || 'workspace';
    const kind = asString(row['kind']) || 'unknown';
    const count = asNumber(row['cnt']);
    if (count <= 0) continue;
    total += count;
    byKind[kind] = (byKind[kind] ?? 0) + count;
    const bucket = unitMap.get(unitId) ?? { count: 0, byKind: {} };
    bucket.count += count;
    bucket.byKind[kind] = (bucket.byKind[kind] ?? 0) + count;
    unitMap.set(unitId, bucket);
  }

  const byUnit: Stage4ObligationBucket[] = [...unitMap.entries()]
    .map(([unitId, data]) => ({ unitId, count: data.count, byKind: data.byKind }))
    .sort((a, b) => b.count - a.count || a.unitId.localeCompare(b.unitId));

  const itemRows = db
    .prepare(
      `SELECT obligation_id, kind, COALESCE(unit_id, 'workspace') AS unit_key, subject
       FROM obligations
       WHERE status = 'open'
       ORDER BY unit_key ASC, kind ASC, obligation_id ASC
       LIMIT ?`,
    )
    .all(MAX_OPEN_OBLIGATION_ITEMS) as RawRow[];

  const items: Stage4ObligationItem[] = itemRows.map((row) => ({
    id: asString(row['obligation_id']),
    kind: asString(row['kind']) || 'unknown',
    unitId: asString(row['unit_key']) || 'workspace',
    subject: asString(row['subject']),
  }));

  return { total, byUnit, byKind, items };
}


export function computeActiveElapsedMs(params: {
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly runStatus?: RunProcessStatus;
  readonly sessions?: readonly SessionSummary[];
  readonly gates: readonly InternalGateEntry[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
}): number {
  const { startedAt, updatedAt, sessions, gates, invocations, activeInvocations } = params;
  if (!startedAt || !updatedAt) return 0;
  const sStart = Date.parse(startedAt);
  const sEnd = Date.parse(updatedAt);
  if (!Number.isFinite(sStart) || !Number.isFinite(sEnd) || sEnd <= sStart) return 0;

  if (sessions && sessions.length > 0) {
    let total = 0;
    for (const session of sessions) {
      const sesStart = Date.parse(session.startedAt);
      const sesEnd = session.endedAt ? Date.parse(session.endedAt) : sEnd;
      if (!Number.isFinite(sesStart) || !Number.isFinite(sesEnd)) continue;
      const overlapStart = Math.max(sStart, sesStart);
      const overlapEnd = Math.min(sEnd, sesEnd);
      if (overlapEnd > overlapStart) total += overlapEnd - overlapStart;
    }
    return total > 0 ? total : Math.max(0, sEnd - sStart);
  }

  const intervals: Array<[number, number]> = [];
  for (const g of gates) {
    const end = Date.parse(g.status.createdAt);
    if (Number.isFinite(end)) intervals.push([end - Math.max(0, g.durationMs), end]);
  }
  for (const inv of invocations) {
    const end = Date.parse(inv.createdAt);
    const start = inv.startedAt ? Date.parse(inv.startedAt) : end - Math.max(0, inv.durationMs ?? 0);
    if (Number.isFinite(end)) intervals.push([Number.isFinite(start) ? Math.min(start, end) : end, end]);
  }
  for (const activeInv of activeInvocations) {
    if (activeInv.startedAt) {
      const activeStart = Date.parse(activeInv.startedAt);
      if (Number.isFinite(activeStart)) intervals.push([activeStart, Math.max(activeStart, sEnd)]);
    }
  }
  if (intervals.length === 0) return Math.max(0, sEnd - sStart);

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (params.runStatus === 'running') {
    const lastIntervalEnd = intervals.reduce((m, iv) => Math.max(m, iv[1]), sStart);
    if (sEnd > lastIntervalEnd && sEnd - lastIntervalEnd <= PAUSE_GAP_THRESHOLD_MS) {
      intervals.push([lastIntervalEnd, sEnd]);
    }
  }
  let clusterStart = intervals[0]![0];
  let clusterEnd = intervals[0]![1];
  let activeMs = 0;
  for (let i = 1; i < intervals.length; i += 1) {
    const [ivStart, ivEnd] = intervals[i]!;
    if (ivStart - clusterEnd > PAUSE_GAP_THRESHOLD_MS) {
      activeMs += Math.max(0, clusterEnd - clusterStart);
      clusterStart = ivStart;
      clusterEnd = ivEnd;
    } else if (ivEnd > clusterEnd) {
      clusterEnd = ivEnd;
    }
  }
  activeMs += Math.max(0, clusterEnd - clusterStart);
  return Math.min(activeMs, Math.max(0, sEnd - sStart));
}


export function buildConvergenceSubsteps(params: {
  readonly stage: ConvergenceStage;
  readonly status: Stage4PhaseStatus;
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly rounds: readonly Stage4RoundView[];
  readonly latestGates: readonly Stage4GateStatus[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
  readonly openObligations: Stage4OpenObligationsSummary;
}): readonly Stage4SubstepSummary[] {
  const {
    stage,
    status,
    runStatus,
    safePointNames,
    rounds,
    latestGates,
    invocations,
    activeInvocations,
    openObligations,
  } = params;
  const isRunning = runStatus === 'running';
  const isTerminalFail = runStatus === 'failed' || runStatus === 'stopped';
  const latestRound = rounds[rounds.length - 1];
  const resolverDuration = invocations
    .filter((i) => i.role === 'resolver' || i.role === 'architect')
    .reduce((s, i) => s + (i.durationMs ?? 0), 0);
  const verifyGateDuration = rounds.reduce((s, r) => s + (r.verifyDurationMs ?? 0), 0);

  if (stage === 4) {
    const hasOracle = safePointNames.has('oracle') || safePointNames.has('verified') || safePointNames.has('final');
    const latestPassed = latestRound !== undefined && latestRound.passed;
    const detGates = latestGates.filter((g) => !isOracleGateName(g.gateName) && !isAuditGateName(g.gateName));
    const detPassed = detGates.length > 0 && detGates.every((g) => g.passed);
    const diffAuditorDuration = invocations
      .filter((i) => i.role === 'auditor')
      .reduce((s, i) => s + (i.durationMs ?? 0), 0);

    const detStatus: Stage4SubstepSummary['status'] =
      hasOracle || latestPassed || detPassed
        ? 'done'
        : isRunning && (status === 'verifying' || status === 'resolving')
          ? 'active'
          : isTerminalFail && detGates.some((g) => !g.passed)
            ? 'failed'
            : 'pending';
    const oracleStatus: Stage4SubstepSummary['status'] =
      hasOracle || latestPassed
        ? 'done'
        : isRunning && (status === 'verifying' || status === 'resolving' || status === 'auditing')
          ? 'active'
          : isTerminalFail && rounds.length > 0 && !latestPassed
            ? 'failed'
            : 'pending';
    const safeOracleStatus: Stage4SubstepSummary['status'] =
      hasOracle || (status === 'passed' && runStatus === 'completed')
        ? 'done'
        : isTerminalFail && !hasOracle
          ? 'failed'
          : 'pending';

    return [
      { key: 'verify', label: 'Build, Lint & Test', status: detStatus, durationMs: verifyGateDuration },
      { key: 'oracle', label: 'Oracle Convergence', status: oracleStatus, durationMs: resolverDuration + diffAuditorDuration },
      { key: 'safe-oracle', label: 'Oracle Safe Point', status: safeOracleStatus, durationMs: 0 },
    ];
  }

  const hasVerified = safePointNames.has('verified');
  const hasFinal = safePointNames.has('final');
  const nonAuditGates = latestRound
    ? latestRound.gates.filter((g) => !isAuditGateName(g.gateName))
    : [];
  const latestNonAuditPassed =
    nonAuditGates.length > 0 && nonAuditGates.every((g) => g.passed);
  const auditGate = latestGates.find((g) => isAuditGateName(g.gateName));

  const roleStats = (matcher: (role: string) => boolean): {
    readonly count: number;
    readonly anyOk: boolean;
    readonly anyFailed: boolean;
    readonly active: boolean;
    readonly durationMs: number;
  } => {
    const matched = invocations.filter((i) => matcher(i.role));
    const active =
      activeInvocations.some((a) => matcher(a.role)) || matched.some((i) => i.status === 'running');
    return {
      count: matched.length,
      anyOk: matched.some((i) => i.status === 'ok'),
      anyFailed: matched.length > 0 && matched[matched.length - 1]!.status === 'failed',
      active,
      durationMs: matched.reduce((s, i) => s + (i.durationMs ?? 0), 0),
    };
  };

  const auditorStats = roleStats((r) => r === 'auditor');
  const auditStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || (auditGate?.passed === true)
      ? 'done'
      : isRunning && (auditorStats.active || status === 'auditing')
        ? 'active'
        : isTerminalFail && (auditGate?.passed === false || auditorStats.anyFailed)
          ? 'failed'
          : 'pending';

  const verifyStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || latestNonAuditPassed
      ? 'done'
      : isRunning && (status === 'verifying' || status === 'resolving')
        ? 'active'
        : isTerminalFail && rounds.length > 0 && !latestNonAuditPassed
          ? 'failed'
          : 'pending';

  const obligationsStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || (verifyStatus === 'done' && auditStatus === 'done' && openObligations.total === 0)
      ? 'done'
      : verifyStatus === 'done' && auditStatus === 'done' && isRunning
        ? 'active'
        : verifyStatus === 'done' && auditStatus === 'done' && isTerminalFail && openObligations.total > 0
          ? 'failed'
          : 'pending';

  const finalizationStep = (key: string, label: string, role: string): Stage4SubstepSummary => {
    const stats = roleStats((r) => r === role);
    const status = stats.active ? 'active'
      : stats.anyOk ? 'done'
      : stats.anyFailed && isTerminalFail ? 'failed'
      : hasFinal ? 'done' : 'pending';
    return { key, label, status, durationMs: stats.durationMs };
  };

  const finalStatus: Stage4SubstepSummary['status'] =
    hasFinal || (status === 'passed' && runStatus === 'completed')
      ? 'done'
      : runStatus === 'failed'
        ? 'failed'
        : 'pending';

  return [
    { key: 'cross-unit-audit', label: 'Cross-Unit Audit', status: auditStatus, durationMs: auditorStats.durationMs + resolverDuration },
    { key: 'verify', label: 'Oracle Guard & Cold Verify', status: verifyStatus, durationMs: verifyGateDuration },
    { key: 'obligations', label: 'Obligations Closure', status: obligationsStatus, durationMs: 0 },
    finalizationStep('e2e', 'E2E Testing', 'e2e-tester'),
    finalizationStep('docs', 'Documentation', 'doc-writer'),
    { key: 'final', label: 'Final Safe Point', status: finalStatus, durationMs: 0 },
  ];
}


export function resolveConvergenceStatus(params: {
  readonly stage: ConvergenceStage;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly rounds: readonly Stage4RoundView[];
  readonly latestGates: readonly Stage4GateStatus[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
}): Stage4PhaseStatus {
  const { stage, currentStage, runStatus, safePointNames, rounds, latestGates, activeInvocations } = params;
  const latestRound = rounds[rounds.length - 1];
  const latestPassed = latestRound !== undefined && latestRound.passed;

  if (stage === 4) {
    if (
      safePointNames.has('oracle')
      || safePointNames.has('verified')
      || safePointNames.has('final')
      || currentStage >= 5
      || (runStatus === 'completed' && (rounds.length === 0 || latestPassed))
    ) {
      return 'passed';
    }
    if (runStatus === 'failed' || runStatus === 'stopped') {
      return 'failed';
    }
    if (activeInvocations.length > 0) {
      if (activeInvocations.some((inv) => inv.role === 'resolver' || inv.role === 'architect')) {
        return 'resolving';
      }
      if (activeInvocations.some((inv) => inv.role === 'auditor')) return 'auditing';
    }
    if (
      latestRound?.wave
      && (latestRound.wave.runningCount > 0 || latestRound.wave.mergeStatus === 'merging')
    ) {
      return 'resolving';
    }
    return latestPassed ? 'passed' : 'verifying';
  }

  if (safePointNames.has('final') || (runStatus === 'completed' && (rounds.length === 0 || latestPassed))) {
    return 'passed';
  }
  if (runStatus === 'failed' || runStatus === 'stopped') {
    if (runStatus === 'stopped' && safePointNames.has('verified') && latestPassed) {
      return 'passed';
    }
    return 'failed';
  }
  if (activeInvocations.length > 0) {
    if (activeInvocations.some((inv) => inv.role === 'resolver' || inv.role === 'architect')) {
      return 'resolving';
    }
    if (activeInvocations.some((inv) => inv.role === 'auditor')) return 'auditing';
    return 'finalizing';
  }
  if (safePointNames.has('verified')) return 'finalizing';
  if (latestPassed) {
    const hasPassedAudit = latestGates.some((g) => isAuditGateName(g.gateName) && g.passed);
    return hasPassedAudit ? 'finalizing' : 'auditing';
  }
  return 'verifying';
}


export function createMinimalView(params: {
  readonly stage: ConvergenceStage;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly maxConvergenceRounds?: number;
}): Stage4ProgressView {
  const status = resolveConvergenceStatus({
    stage: params.stage,
    currentStage: params.currentStage,
    runStatus: params.runStatus,
    safePointNames: params.safePointNames,
    rounds: [],
    latestGates: [],
    activeInvocations: [],
  });
  const openObligations: Stage4OpenObligationsSummary = { total: 0, byUnit: [], byKind: {}, items: [] };
  return {
    status,
    currentRound: 0,
    ...(params.maxConvergenceRounds !== undefined ? { maxRounds: params.maxConvergenceRounds } : {}),
    totalCostUsd: 0,
    totalDurationMs: 0,
    elapsedMs: 0,
    activeElapsedMs: 0,
    calendarElapsedMs: 0,
    currentSessionRound: 0,
    latestGates: [],
    rounds: [],
    activeInvocations: [],
    openObligations,
    substeps: buildConvergenceSubsteps({
      stage: params.stage,
      status,
      runStatus: params.runStatus,
      safePointNames: params.safePointNames,
      rounds: [],
      latestGates: [],
      invocations: [],
      activeInvocations: [],
      openObligations,
    }),
    finalizationInvocations: [],
  };
}

/**
 * Query `<stateDir>/run.db` strictly read-only to construct a live
 * `Stage4ProgressView` for either Stage 4 (`stage: 4`) or Stage 5 (`stage: 5`).
 */
