/**
 * Stage progress summaries, per-unit/per-task telemetry aggregation, active
 * sub-phase derivation, and wide-unit lifecycle task projection.
 *
 * @module observability/projector/stage-projection
 */

import type { FrozenPlan, ObligationRecord } from "../../spec/contracts.js";
import type {
  ActivitySpanRow,
  AttemptRow,
  GateResultSummaryRow,
  InvocationLedgerRow,
  TaskRow,
} from "../../workspace/run-ledger.js";
import { inferGateStage } from "../gate-attribution.js";
import type { TaskNodeTelemetry, UnitNodeTelemetry } from "../graph-layout.js";
import {
  latestIntegrationInvocationAt,
  resolveLifecycleStatus,
  unitEnteredGateAfterIntegration,
} from "../lifecycle.js";
import { computeInvocationStartedAt } from "../node-inspector.js";
import {
  isSyntheticLifecycleTaskId,
  type ActiveAgentSummary,
  type ProgressSnapshot,
  type RunProcessStatus,
  type SafePointSummary,
  type SessionSummary,
  type StageProgressSummary,
  type StageSubstepSummary,
  type TaskProgressEntry,
  type TaskProgressStatus,
  type UnitProgressEntry,
} from "../progress-types.js";
import { STAGE_META, SUBSTEP_LABELS, roundNum } from "./ledger-health.js";
import {
  computeActiveOverlapMs,
  computeSpanBoundedEndMs,
  computeSpanDurationMs,
  isSpanLive,
  parseFiniteTs,
} from "./session-projection.js";

export function buildStageSummaries(params: {
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly invocations: readonly InvocationLedgerRow[];
  readonly gates: readonly GateResultSummaryRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly sessions: readonly SessionSummary[];
  readonly nowMs: number;
  readonly metaCreatedAt?: string;
  readonly activeSafePoints?: readonly SafePointSummary[];
  readonly lockActive?: boolean;
  readonly currentGeneration?: number;
  readonly activeSession?: SessionSummary;
}): readonly StageProgressSummary[] {
  const {
    currentStage,
    runStatus,
    invocations,
    gates,
    spans,
    sessions,
    nowMs,
    metaCreatedAt,
    activeSafePoints,
    lockActive = false,
    currentGeneration = 0,
    activeSession,
  } = params;

  const spByName = new Map((activeSafePoints ?? []).map((sp) => [sp.name, sp]));
  const initSpMs = parseFiniteTs(spByName.get('init')?.recordedAt);
  const planSpMs = parseFiniteTs(spByName.get('plan')?.recordedAt);
  const skeletonSpMs = parseFiniteTs(spByName.get('skeleton')?.recordedAt);
  const oracleSpMs = parseFiniteTs(spByName.get('oracle')?.recordedAt);
  const verifiedSpMs = parseFiniteTs(spByName.get('verified')?.recordedAt);
  const finalSpMs = parseFiniteTs(spByName.get('final')?.recordedAt);
  const cutSpMs = (activeSafePoints ?? [])
    .filter((sp) => sp.kind === 'cut')
    .map((sp) => parseFiniteTs(sp.recordedAt))
    .filter((v): v is number => v !== undefined);
  const metaCreatedMs = parseFiniteTs(metaCreatedAt);

  return STAGE_META.map((sm): StageProgressSummary => {
    const stageInvs = invocations.filter((i) => i.stage === sm.stage);
    const stageGates = gates.filter((g) => inferGateStage(g) === sm.stage);
    const stageSpans = spans.filter((s) => s.stage === sm.stage);

    const computeMs = stageInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const gateMs = stageGates.reduce((s, g) => s + Math.max(0, g.durationMs), 0);
    const costUsd = roundNum(stageInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);

    const tsStart: number[] = [];
    const tsEnd: number[] = [];
    for (const inv of stageInvs) {
      const s = Date.parse(computeInvocationStartedAt(inv.createdAt, inv.durationMs, inv.startedAt));
      const e = Date.parse(inv.createdAt);
      if (Number.isFinite(s)) tsStart.push(s);
      if (Number.isFinite(e)) tsEnd.push(e);
    }
    for (const g of stageGates) {
      const e = Date.parse(g.createdAt);
      if (Number.isFinite(e)) {
        tsStart.push(e - Math.max(0, g.durationMs));
        tsEnd.push(e);
      }
    }
    for (const sp of stageSpans) {
      const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
      const s = Date.parse(sp.startedAt);
      const e = computeSpanBoundedEndMs(sp, live, sessions, nowMs);
      if (Number.isFinite(s)) tsStart.push(s);
      if (Number.isFinite(e)) tsEnd.push(e);
    }

    const minTsStart = tsStart.length > 0 ? Math.min(...tsStart) : undefined;
    const maxTsEnd = tsEnd.length > 0 ? Math.max(...tsEnd) : undefined;

    // Active duration: prefer explicit `stage` spans (intersected with sessions),
    // else safe-point-derived stage windows (intersected with sessions), else compute+gate
    const topStageSpans = stageSpans.filter((s) => s.kind === 'stage');
    let activeDurationMs = 0;
    let fallbackStartMs: number | undefined;
    let fallbackEndMs: number | undefined;

    if (topStageSpans.length > 0) {
      for (const sp of topStageSpans) {
        const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
        if (sp.durationMs !== undefined && sp.status !== 'running') {
          activeDurationMs += Math.max(0, sp.durationMs);
        } else {
          const s = Date.parse(sp.startedAt);
          const e = computeSpanBoundedEndMs(sp, live, sessions, nowMs);
          activeDurationMs += computeActiveOverlapMs(s, e, sessions, nowMs);
        }
      }
    } else {
      if (sm.stage === 0) {
        fallbackStartMs = metaCreatedMs ?? minTsStart;
        fallbackEndMs =
          initSpMs
          ?? maxTsEnd
          ?? (lockActive && currentStage === 0 ? nowMs : undefined);
      } else if (sm.stage === 1) {
        fallbackStartMs = initSpMs ?? minTsStart;
        const endCandidates = [
          planSpMs,
          maxTsEnd,
          lockActive && currentStage === 1 && planSpMs === undefined ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs =
          planSpMs !== undefined
            ? planSpMs
            : endCandidates.length > 0
              ? Math.max(...endCandidates)
              : undefined;
      } else if (sm.stage === 2) {
        fallbackStartMs = planSpMs ?? minTsStart;
        const endCandidates = [
          skeletonSpMs,
          maxTsEnd,
          lockActive && currentStage === 2 && skeletonSpMs === undefined ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs =
          skeletonSpMs !== undefined
            ? skeletonSpMs
            : endCandidates.length > 0
              ? Math.max(...endCandidates)
              : undefined;
      } else if (sm.stage === 3) {
        fallbackStartMs = skeletonSpMs ?? minTsStart;
        const endCandidates = [
          ...cutSpMs,
          maxTsEnd,
          lockActive && currentStage === 3 ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs = endCandidates.length > 0 ? Math.max(...endCandidates) : undefined;
      } else if (sm.stage === 4) {
        fallbackStartMs = minTsStart;
        const endCandidates = [
          oracleSpMs,
          maxTsEnd,
          lockActive && currentStage === 4 ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs = endCandidates.length > 0 ? Math.max(...endCandidates) : undefined;
      } else if (sm.stage === 5) {
        fallbackStartMs = oracleSpMs ?? minTsStart;
        const endCandidates = [
          verifiedSpMs,
          finalSpMs,
          maxTsEnd,
          lockActive && currentStage >= 5 ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs = endCandidates.length > 0 ? Math.max(...endCandidates) : undefined;
      }

      if (fallbackStartMs !== undefined && fallbackEndMs !== undefined && fallbackEndMs > fallbackStartMs) {
        activeDurationMs = computeActiveOverlapMs(fallbackStartMs, fallbackEndMs, sessions, nowMs);
      } else if (minTsStart !== undefined && maxTsEnd !== undefined && maxTsEnd > minTsStart) {
        activeDurationMs = computeActiveOverlapMs(minTsStart, maxTsEnd, sessions, nowMs);
      }
    }

    if (activeDurationMs === 0 && (computeMs > 0 || gateMs > 0)) {
      activeDurationMs = computeMs + gateMs;
    }

    const effectiveStartMs = minTsStart ?? fallbackStartMs;
    const effectiveEndMs = maxTsEnd ?? fallbackEndMs;
    const startedAt = effectiveStartMs !== undefined ? new Date(effectiveStartMs).toISOString() : undefined;
    const endedAt =
      effectiveEndMs !== undefined && !(sm.stage === currentStage && runStatus === 'running')
        ? new Date(effectiveEndMs).toISOString()
        : undefined;

    // Aggregate substeps from non-stage spans
    const substepMap = new Map<string, { label: string; status: string; durationMs: number; count: number }>();
    for (const sp of stageSpans) {
      if (sp.kind === 'stage') continue;
      const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
      const effectiveStatus = sp.status === 'running' && !live ? 'interrupted' : sp.status;
      const existing = substepMap.get(sp.kind) ?? {
        label: SUBSTEP_LABELS[sp.kind] ?? sp.label ?? sp.kind,
        status: 'done',
        durationMs: 0,
        count: 0,
      };
      existing.count += 1;
      const dur = computeSpanDurationMs(sp, live, sessions, nowMs);
      existing.durationMs += Number.isFinite(dur) ? dur : 0;
      if (effectiveStatus === 'running') {
        existing.status = 'running';
      } else if (effectiveStatus === 'failed' && existing.status !== 'running') {
        existing.status = 'failed';
      } else if (
        effectiveStatus === 'interrupted'
        && existing.status !== 'running'
        && existing.status !== 'failed'
      ) {
        existing.status = 'interrupted';
      }
      substepMap.set(sp.kind, existing);
    }

    const substeps: StageSubstepSummary[] = [...substepMap.entries()].map(([kind, v]) => ({
      kind,
      label: v.label,
      status: v.status,
      durationMs: Math.round(v.durationMs),
      count: v.count,
    }));

    let status: StageProgressSummary['status'];
    if (sm.stage < currentStage) {
      status = 'done';
    } else if (sm.stage === currentStage) {
      if (runStatus === 'completed') status = 'done';
      else if (runStatus === 'failed') status = 'failed';
      else if (runStatus === 'stopped') status = 'stopped';
      else if (runStatus === 'waiting' || runStatus === 'plan-preview') status = 'pending';
      else status = 'active';
    } else {
      status = 'pending';
    }

    return {
      stage: sm.stage,
      shortLabel: sm.shortLabel,
      title: sm.title,
      status,
      activeDurationMs: Math.round(activeDurationMs),
      computeMs: Math.round(computeMs),
      gateMs: Math.round(gateMs),
      costUsd,
      invocations: stageInvs.length,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      substeps,
    };
  });
}


export function buildNodeTelemetry(params: {
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly plan?: FrozenPlan;
  readonly taskRows: readonly TaskRow[];
  readonly invocations: readonly InvocationLedgerRow[];
  readonly attempts: readonly AttemptRow[];
  readonly gates: readonly GateResultSummaryRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly liveSpans: readonly ActivitySpanRow[];
  readonly activeAgents: readonly ActiveAgentSummary[];
  readonly obligations: readonly ObligationRecord[];
  readonly sessions: readonly SessionSummary[];
  readonly activeSession?: SessionSummary;
  readonly currentGeneration: number;
  readonly lockActive: boolean;
  readonly nowMs: number;
}): {
  readonly unitTelemetry: Readonly<Record<string, UnitNodeTelemetry>>;
  readonly taskTelemetry: Readonly<Record<string, TaskNodeTelemetry>>;
} {
  const {
    units,
    tasks,
    plan,
    taskRows,
    invocations,
    attempts,
    gates,
    spans,
    liveSpans,
    activeAgents,
    obligations,
    sessions,
    activeSession,
    currentGeneration,
    lockActive,
    nowMs,
  } = params;

  const planTaskById = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);
  const taskRowById = new Map(taskRows.map((t) => [t.taskId, t]));
  const taskToUnit = new Map<string, string>();
  for (const t of tasks) taskToUnit.set(t.taskId, t.unitId);

  // Per-task telemetry
  const taskTelemetry: Record<string, TaskNodeTelemetry> = {};
  const invByTask = new Map<string, InvocationLedgerRow[]>();
  const invByUnit = new Map<string, InvocationLedgerRow[]>();
  for (const inv of invocations) {
    if (inv.taskId) {
      const list = invByTask.get(inv.taskId) ?? [];
      list.push(inv);
      invByTask.set(inv.taskId, list);
    }
    const uid = inv.unitId ?? (inv.taskId ? taskToUnit.get(inv.taskId) : undefined);
    if (uid) {
      const list = invByUnit.get(uid) ?? [];
      list.push(inv);
      invByUnit.set(uid, list);
    }
  }

  const attemptsByTask = new Map<string, number>();
  for (const att of attempts) {
    attemptsByTask.set(att.taskId, (attemptsByTask.get(att.taskId) ?? 0) + 1);
  }

  const gateMsByScope = new Map<string, number>();
  for (const g of gates) {
    gateMsByScope.set(g.scopeId, (gateMsByScope.get(g.scopeId) ?? 0) + Math.max(0, g.durationMs));
  }

  const spanDurationByTask = new Map<string, number>();
  const unitSpanMs = new Map<string, number>();
  for (const sp of spans) {
    const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
    const dur = computeSpanDurationMs(sp, live, sessions, nowMs);
    if (sp.taskId && (sp.kind === 'task' || sp.kind === 'spine' || sp.kind === 'integrate')) {
      spanDurationByTask.set(sp.taskId, (spanDurationByTask.get(sp.taskId) ?? 0) + dur);
    }
    if (sp.unitId && sp.kind === 'unit') {
      unitSpanMs.set(sp.unitId, (unitSpanMs.get(sp.unitId) ?? 0) + dur);
    }
  }

  for (const t of tasks) {
    const tInvs = invByTask.get(t.taskId) ?? [];
    const computeMs = tInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const costUsd = roundNum(tInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);
    const maxInvAttempt = tInvs.reduce((m, i) => Math.max(m, i.attempt), 0);
    const attemptCount = Math.max(attemptsByTask.get(t.taskId) ?? 0, maxInvAttempt);
    const taskGateMs = gateMsByScope.get(t.taskId) ?? 0;
    const spanDur = spanDurationByTask.get(t.taskId);
    const durationMs = spanDur !== undefined && spanDur > 0 ? Math.round(spanDur) : Math.round(computeMs + taskGateMs);
    const ownedPaths = planTaskById.get(t.taskId)?.ownedPaths ?? taskRowById.get(t.taskId)?.ownedPaths;

    taskTelemetry[t.taskId] = {
      durationMs,
      computeMs: Math.round(computeMs),
      costUsd,
      attempts: attemptCount,
      invocations: tInvs.length,
      ...(t.wipCompleted ? { wipCompleted: true } : {}),
      ...(ownedPaths && ownedPaths.length > 0 ? { ownedPaths } : {}),
    };
  }

  // Also emit telemetry for synthetic wide-unit lifecycle nodes (spine:<unit>, integrate:<unit>)
  const lifecycleTaskIds = new Set<string>();
  for (const key of invByTask.keys()) {
    if (isSyntheticLifecycleTaskId(key)) lifecycleTaskIds.add(key);
  }
  for (const key of spanDurationByTask.keys()) {
    if (isSyntheticLifecycleTaskId(key)) lifecycleTaskIds.add(key);
  }
  for (const key of attemptsByTask.keys()) {
    if (isSyntheticLifecycleTaskId(key)) lifecycleTaskIds.add(key);
  }
  for (const lcId of lifecycleTaskIds) {
    const tInvs = invByTask.get(lcId) ?? [];
    const computeMs = tInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const costUsd = roundNum(tInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);
    const maxInvAttempt = tInvs.reduce((m, i) => Math.max(m, i.attempt), 0);
    const attemptCount = Math.max(attemptsByTask.get(lcId) ?? 0, maxInvAttempt);
    const taskGateMs = gateMsByScope.get(lcId) ?? 0;
    const spanDur = spanDurationByTask.get(lcId);
    const durationMs = spanDur !== undefined && spanDur > 0 ? Math.round(spanDur) : Math.round(computeMs + taskGateMs);
    taskTelemetry[lcId] = {
      durationMs,
      computeMs: Math.round(computeMs),
      costUsd,
      attempts: attemptCount,
      invocations: tInvs.length,
    };
  }

  // Per-unit telemetry
  const unitTelemetry: Record<string, UnitNodeTelemetry> = {};
  for (const u of units) {
    const uInvs = invByUnit.get(u.unitId) ?? [];
    const uTasks = tasks.filter((t) => t.unitId === u.unitId);
    const computeMs = uInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const costUsd = roundNum(uInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);
    let gateMs = gateMsByScope.get(u.unitId) ?? 0;
    for (const t of uTasks) {
      gateMs += gateMsByScope.get(t.taskId) ?? 0;
    }
    const explicitUnitWall = unitSpanMs.get(u.unitId);
    const activeWallMs =
      explicitUnitWall !== undefined && explicitUnitWall > 0
        ? Math.round(explicitUnitWall)
        : Math.round(computeMs + gateMs);

    const uActiveAgents = activeAgents.filter((a) => a.unitId === u.unitId);
    const uLiveSpans = liveSpans.filter((s) => s.unitId === u.unitId);
    const activePhase = lockActive
      ? deriveUnitActivePhase(u.unitId, uLiveSpans, spans, uActiveAgents, currentGeneration)
      : undefined;

    const wipCompletedTasks = uTasks.filter((t) => t.status === 'integrated' && t.wipCompleted).length;
    const publishedTasks = uTasks.filter((t) => t.status === 'integrated' && !t.wipCompleted).length;
    const openObs = obligations.filter((o) => o.status === 'open' && o.unitId === u.unitId);
    const openDebtCount = openObs.filter((o) => o.kind === 'audit-debt').length;

    unitTelemetry[u.unitId] = {
      activeWallMs,
      computeMs: Math.round(computeMs),
      gateMs: Math.round(gateMs),
      costUsd,
      invocations: uInvs.length,
      ...(activePhase !== undefined ? { activePhase } : {}),
      activeAgentCount: uActiveAgents.length,
      wipCompletedTasks,
      publishedTasks,
      openDebtCount,
      openObligationsCount: openObs.length,
    };
  }

  return { unitTelemetry, taskTelemetry };
}


function deriveUnitActivePhase(
  unitId: string,
  liveUnitSpans: readonly ActivitySpanRow[],
  allSpans: readonly ActivitySpanRow[],
  liveUnitAgents: readonly ActiveAgentSummary[],
  currentGeneration: number,
): string | undefined {
  const hasKind = (k: string): boolean => liveUnitSpans.some((s) => s.kind === k);
  if (hasKind('unit-audit-shard') || hasKind('unit-gate-audit')) {
    const activeAuditSpan = liveUnitSpans.find((s) => s.kind === 'unit-gate-audit');
    const genShards = allSpans.filter(
      (s) =>
        s.unitId === unitId
        && s.kind === 'unit-audit-shard'
        && s.generation === currentGeneration,
    );
    let roundShards = genShards;
    if (activeAuditSpan) {
      const byParent = genShards.filter((s) => s.parentSpanId === activeAuditSpan.spanId);
      roundShards =
        byParent.length > 0
          ? byParent
          : genShards.filter((s) => s.startedAt >= activeAuditSpan.startedAt);
    }
    if (roundShards.length > 0) {
      const done = roundShards.filter((s) => s.status !== 'running').length;
      return `Audit ${done}/${roundShards.length}`;
    }
    return 'Audit';
  }
  const resolverAgent = liveUnitAgents.find((a) => a.role === 'resolver');
  if (hasKind('unit-resolver') || resolverAgent) {
    return resolverAgent?.attempt ? `Resolver #${resolverAgent.attempt}` : 'Resolver';
  }
  if (hasKind('unit-wip-health')) return 'WIP Health';
  if (hasKind('unit-gate-det')) return 'Unit Gates';
  if (hasKind('unit-publish')) return 'Publishing';
  if (hasKind('api-evolution')) return 'API Evolution';
  if (hasKind('spine') || liveUnitAgents.some((a) => a.taskId === `spine:${unitId}`)) return 'Spine';
  if (hasKind('integrate') || liveUnitAgents.some((a) => a.taskId === `integrate:${unitId}`)) return 'Integrate';
  const liveAuditors = liveUnitAgents.filter((a) => a.role === 'auditor');
  if (liveAuditors.length > 0) return `Audit (${liveAuditors.length})`;
  const liveImpls = liveUnitAgents.filter((a) => a.role === 'implementer' || a.taskId !== undefined);
  if (liveImpls.length > 0) return `Implementing ${liveImpls.length}`;
  const liveTaskSpans = liveUnitSpans.filter((s) => s.kind === 'task');
  if (liveTaskSpans.length > 0) return `Verifying ${liveTaskSpans.length}`;
  return undefined;
}


export function projectLifecycleTaskStatuses(params: {
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly activeAgents: readonly ActiveAgentSummary[];
  readonly liveSpans: readonly ActivitySpanRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly gates: readonly GateResultSummaryRow[];
  readonly invocations: readonly InvocationLedgerRow[];
  readonly progressJson?: ProgressSnapshot;
  readonly canSupplementProgress: boolean;
  readonly canTrustProgressRunning: boolean;
  readonly currentGeneration: number;
}): Readonly<Record<string, TaskProgressStatus>> | undefined {
  const {
    units,
    tasks,
    activeAgents,
    liveSpans,
    spans,
    gates,
    invocations,
    progressJson,
    canSupplementProgress,
    canTrustProgressRunning,
    currentGeneration,
  } = params;

  const result: Record<string, TaskProgressStatus> = {};
  const liveAgentIds = new Set(
    activeAgents.map((a) => a.taskId).filter((id): id is string => id !== undefined && isSyntheticLifecycleTaskId(id)),
  );
  const liveSpanIds = new Set(
    liveSpans.map((s) => s.taskId).filter((id): id is string => id !== undefined && isSyntheticLifecycleTaskId(id)),
  );

  const progressLifecycle = canSupplementProgress ? progressJson?.lifecycleTasks : undefined;

  // Current-generation spans by lifecycle taskId (ordered chronologically)
  const genSpansByLifecycle = new Map<string, ActivitySpanRow[]>();
  for (const sp of spans) {
    if (sp.generation !== currentGeneration) continue;
    if (sp.taskId && isSyntheticLifecycleTaskId(sp.taskId) && (sp.kind === 'spine' || sp.kind === 'integrate')) {
      const list = genSpansByLifecycle.get(sp.taskId) ?? [];
      list.push(sp);
      genSpansByLifecycle.set(sp.taskId, list);
    }
  }

  // Current-generation unit-gate / unit-audit signals indicating Step C (`integrate:<unit>`) already completed
  const unitsInOrPastUnitGate = new Set<string>();
  const currentGates = gates.filter((g) => g.generation === currentGeneration);
  const currentInvocations = invocations.filter((i) => i.generation === currentGeneration);
  const currentSpans = spans.filter((s) => s.generation === currentGeneration);
  for (const u of units) {
    const latest = latestIntegrationInvocationAt(u.unitId, currentInvocations);
    if (unitEnteredGateAfterIntegration(u.unitId, latest, currentGates, currentInvocations, currentSpans)
      || (latest !== undefined && activeAgents.some((a) => a.unitId === u.unitId && !a.taskId
        && (a.role === 'auditor' || a.role === 'resolver') && a.startedAt >= latest))) {
      unitsInOrPastUnitGate.add(u.unitId);
    }
  }

  const leavesByUnit = new Map<string, TaskProgressEntry[]>();
  for (const t of tasks) {
    const list = leavesByUnit.get(t.unitId) ?? [];
    list.push(t);
    leavesByUnit.set(t.unitId, list);
  }

  for (const u of units) {
    const unitDone = u.status === 'certified' || u.status === 'provisional';
    const leaves = leavesByUnit.get(u.unitId) ?? [];
    const anyLeafStarted = leaves.some((t) => t.status !== 'pending');
    const allLeavesIntegrated = leaves.length > 0 && leaves.every((t) => t.status === 'integrated');

    for (const prefix of ['spine:', 'integrate:'] as const) {
      const lcId = `${prefix}${u.unitId}`;
      const isSpine = prefix === 'spine:';
      const resolved = resolveLifecycleStatus({
        kind: isSpine ? 'spine' : 'integrate',
        unitDone,
        live: liveAgentIds.has(lcId) || liveSpanIds.has(lcId),
        spans: genSpansByLifecycle.get(lcId) ?? [],
        progressStatus: progressLifecycle?.[lcId],
        trustProgressRunning: canTrustProgressRunning,
        anyLeafStarted,
        allLeavesIntegrated,
        enteredUnitGate: unitsInOrPastUnitGate.has(u.unitId),
      });

      if (resolved !== undefined) {
        result[lcId] = resolved;
      }
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

