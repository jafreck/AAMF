/**
 * Core read-only run-state projection from `run.db` + `run.lock` + `plan/`
 * + `progress.json` + active agent metadata.
 *
 * @module observability/projector/graph-projection
 */

import { hostname as osHostname } from "node:os";
import { join, resolve } from "node:path";
import type { FrozenPlan } from "../../spec/contracts.js";
import { inspectRunLock, isPidAlive } from "../../workspace/run-lock.js";
import { STAGE4_LABEL, STAGE5_LABEL, loadConvergenceProgress } from "../convergence/progress.js";
import { inferGateStage } from "../gate-attribution.js";
import { throwIfLedgerFailed } from "../ledger-availability.js";
import {
  isPendingDispatchLive,
  readRecentAgentMetaFiles,
} from "../node-inspector.js";
import {
  isSyntheticLifecycleTaskId,
  type ProgressSnapshot,
  type TaskProgressEntry,
  type TaskProgressStatus,
  type UnitProgressEntry,
  type UnitProgressStatus,
} from "../progress-types.js";
import {
  PROGRESS_JSON_LOCK_GRACE_MS,
  PROGRESS_JSON_WIP_GRACE_MS,
  RECENT_META_LIMIT,
  inferStageFromState,
  mapLedgerUnitStatus,
  maxIsoTimestamp,
  readConfiguredWideUnitThresholds,
  readLedgerDataset,
  readOptionalJson,
  resolveRunLivenessStatus,
  roundNum,
  type InternalProjectRunStateResult,
  type ProjectRunStateOptions,
  type ProjectRunStateResult,
} from "./ledger-health.js";
import { projectFallbackRunState } from "./plan-preview.js";
import {
  projectActiveAgents,
  projectSafePoints,
  projectSessions,
} from "./session-projection.js";
import {
  buildNodeTelemetry,
  buildStageSummaries,
  projectLifecycleTaskStatuses,
} from "./stage-projection.js";
import type { PlanPreviewFile } from "./types.js";

export async function projectRunStateWithAvailability(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<ProjectRunStateResult> {
  const res = await projectRunStateInternal(stateDir, options);
  if (res.ledger.state === 'unreadable' || res.ledger.state === 'unsupported') {
    return { ledger: res.ledger, degradation: { state: res.ledger.state, message: res.ledger.error.message } };
  }
  if (res.ledger.state === 'uninitialized') {
    const uninitialized = {
      state: res.ledger.state,
      message: `Run ledger at ${res.ledger.path} is not initialized; progress is based on other state files only.`,
    } as const;
    return {
      ledger: res.ledger,
      degradation: uninitialized,
      ...(res.snapshot ? { snapshot: { ...res.snapshot, ledgerDegradation: uninitialized } } : {}),
    };
  }
  return { ledger: res.ledger, ...(res.snapshot ? { snapshot: res.snapshot } : {}) };
}

/**
 * Project the complete, unified, strictly read-only `ProgressSnapshot` from
 * an AAMF state directory (`run.db` + `run.lock` + `plan/` + `progress.json` +
 * `logs/agents/`). Present but failed ledgers throw; use
 * `projectRunStateWithAvailability` to inspect their availability without throwing.
 */
export async function projectRunState(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<ProgressSnapshot | undefined> {
  const res = await projectRunStateWithAvailability(stateDir, options);
  throwIfLedgerFailed(res.ledger);
  return res.snapshot;
}


export async function projectRunStateInternal(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<InternalProjectRunStateResult> {
  const resolvedDir = resolve(stateDir);
  const fallbackProjectName = options.fallbackProjectName ?? 'migration';
  const nowMs = (options.now ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  const localHostname = options.hostname ?? osHostname();
  const checkPidAlive = options.isPidAlive ?? isPidAlive;

  const dbPath = join(resolvedDir, 'run.db');
  const progressPath = join(resolvedDir, 'progress.json');
  const agentsDir = join(resolvedDir, 'logs', 'agents');

  const [plan, proposal, progressJson, lock, recentMeta] = await Promise.all([
    readOptionalJson<FrozenPlan>(join(resolvedDir, 'plan', 'frozen-plan.json')),
    readOptionalJson<PlanPreviewFile>(join(resolvedDir, 'plan', 'architecture-proposal.json')),
    readOptionalJson<ProgressSnapshot>(progressPath),
    inspectRunLock(join(resolvedDir, 'run.lock'), { hostname: localHostname, isPidAlive: checkPidAlive }),
    readRecentAgentMetaFiles(agentsDir, RECENT_META_LIMIT),
  ]);

  const { availability: ledger, dataset } = readLedgerDataset(dbPath);
  if (ledger.state === 'unreadable' || ledger.state === 'unsupported') {
    return { ledger, lock, nowMs };
  }
  const configuredThresholds = options.wideUnitThresholds ?? options.wideUnit ?? (await readConfiguredWideUnitThresholds(resolvedDir));
  const wideUnitThresholds = configuredThresholds ?? progressJson?.wideUnitThresholds ?? progressJson?.wideUnit
    ?? (plan as PlanPreviewFile | undefined)?.wideUnitThresholds ?? (plan as PlanPreviewFile | undefined)?.wideUnit;
  const wideUnit = options.wideUnit ?? progressJson?.wideUnit ?? (plan as PlanPreviewFile | undefined)?.wideUnit;

  if (dataset) {
    const { meta } = dataset;
    const currentGeneration = meta.generation;
    const projectName =
      progressJson?.projectName
      || (lock.state === 'active' || lock.state === 'stale' ? lock.metadata.projectName : undefined)
      || fallbackProjectName;

    const sessionProj = projectSessions({
      rawSessions: dataset.sessions,
      lock,
      meta,
      invocations: dataset.invocations,
      gates: dataset.gates,
      safePoints: dataset.safePoints,
      nowMs,
      localHostname,
      checkPidAlive,
    });

    const livePending = dataset.invocations.filter((inv) => inv.pending && inv.generation === currentGeneration
      && lock.state === 'active' && isPendingDispatchLive(
        inv.startedAt ?? inv.createdAt, inv.sessionId, sessionProj.activeSession?.sessionId, lock.metadata.acquiredAt,
      ));
    const pendingIds = new Set(livePending.map((inv) => inv.id));
    const completedIds = new Set(dataset.invocations.filter((i) => !pendingIds.has(i.id)).map((i) => i.id));
    const { activeAgents: rawActiveAgents, liveSpans } = await projectActiveAgents({
      lock,
      currentGeneration,
      activeSession: sessionProj.activeSession,
      spans: dataset.spans,
      recentMeta,
      completedIds,
      livePending,
      nowMs,
      localHostname,
      checkPidAlive,
    });

    // Determine whether progress.json is fresh enough to supplement live running / WIP status
    const progressSameRun = progressJson !== undefined && (progressJson.runId === meta.runId || progressJson.runId === 'waiting');
    const progressGenOk =
      progressJson !== undefined
      && (currentGeneration === 0
        ? progressJson.generation === undefined || progressJson.generation === 0
        : progressJson.generation === currentGeneration);
    const progressUpdatedMs = progressJson ? Date.parse(progressJson.updatedAt) : Number.NaN;
    const metaUpdatedMs = Date.parse(meta.updatedAt);
    const lockAcquiredMs =
      lock.state === 'active' && lock.metadata.acquiredAt
        ? Date.parse(lock.metadata.acquiredAt)
        : Number.NaN;

    const canTrustProgressRunning =
      lock.state === 'active'
      && progressSameRun
      && progressGenOk
      && Number.isFinite(progressUpdatedMs)
      && (!Number.isFinite(lockAcquiredMs) || progressUpdatedMs >= lockAcquiredMs - PROGRESS_JSON_LOCK_GRACE_MS);

    const canSupplementProgressWip =
      progressSameRun
      && progressGenOk
      && (currentGeneration === 0
        || (Number.isFinite(progressUpdatedMs)
          && (!Number.isFinite(metaUpdatedMs) || progressUpdatedMs >= metaUpdatedMs - PROGRESS_JSON_WIP_GRACE_MS)));
    const progressStage = canSupplementProgressWip && progressJson
      ? progressJson.currentStage
      : undefined;

    const progressTaskById = new Map(
      (progressJson?.tasks ?? [])
        .filter((t) => !isSyntheticLifecycleTaskId(t.taskId))
        .map((t) => [t.taskId, t]),
    );

    const planTaskById = new Map((plan?.tasks ?? []).filter((t) => !isSyntheticLifecycleTaskId(t.id)).map((t) => [t.id, t]));
    const planUnitById = new Map((plan?.units ?? []).map((u) => [u.id, u]));
    const proposalUnitById = new Map((proposal?.units ?? []).map((u) => [u.id, u]));
    const taskRowById = new Map(dataset.tasks.filter((t) => !isSyntheticLifecycleTaskId(t.taskId)).map((t) => [t.taskId, t]));
    const unitRowById = new Map<string, (typeof dataset.units)[number]>(dataset.units.map((u) => [u.unitId, u]));

    // Build canonical planned task universe (NEVER synthetic spine:/integrate:)
    const plannedTaskIds = new Set<string>();
    if (plan && plan.tasks.length > 0) {
      for (const t of plan.tasks) {
        if (!isSyntheticLifecycleTaskId(t.id)) plannedTaskIds.add(t.id);
      }
    } else {
      for (const t of dataset.tasks) {
        if (!isSyntheticLifecycleTaskId(t.taskId)) plannedTaskIds.add(t.taskId);
      }
      if (plannedTaskIds.size === 0 && progressJson) {
        for (const t of progressJson.tasks) {
          if (!isSyntheticLifecycleTaskId(t.taskId)) plannedTaskIds.add(t.taskId);
        }
      }
    }

    const liveAgentTaskIds = new Set(
      rawActiveAgents.map((a) => a.taskId).filter((id): id is string => id !== undefined && !isSyntheticLifecycleTaskId(id)),
    );

    // First determine raw unit statuses from run.db (authoritative, never clamped to stale certified!)
    const allUnitIds = new Set<string>([
      ...(plan?.units.map((u) => u.id) ?? []),
      ...dataset.units.map((u) => u.unitId),
      ...(plan === undefined && dataset.units.length === 0 ? (proposal?.units?.map((u) => u.id) ?? []) : []),
    ]);

    const rawUnitStatus = new Map<string, UnitProgressStatus>();
    for (const uid of allUnitIds) {
      const row = unitRowById.get(uid);
      rawUnitStatus.set(uid, row ? mapLedgerUnitStatus(row.status, row.cert?.status) : 'pending');
    }

    const tasks: TaskProgressEntry[] = [...plannedTaskIds]
      .sort((a, b) => a.localeCompare(b))
      .map((taskId) => {
        const pt = planTaskById.get(taskId);
        const row = taskRowById.get(taskId);
        const pTask = progressTaskById.get(taskId);
        const unitId = row?.unitId ?? pt?.unitId ?? pTask?.unitId ?? 'unknown';
        const uStatus = rawUnitStatus.get(unitId) ?? 'pending';

        let status: TaskProgressStatus = 'pending';
        let wipCompleted = false;

        if (row) {
          if (row.status === 'integrated') {
            status = 'integrated';
          } else if (row.status === 'failed') {
            status = 'failed';
          } else if (row.status === 'running' && lock.state === 'active') {
            status = 'running';
          } else if (row.wipCompleted) {
            status = 'integrated';
            wipCompleted = true;
          } else if (
            canSupplementProgressWip
            && pTask?.status === 'integrated'
            && (uStatus === 'in-progress' || uStatus === 'pending')
          ) {
            status = 'integrated';
            wipCompleted = true;
          }
        } else if (canSupplementProgressWip && pTask?.status === 'integrated' && (uStatus === 'in-progress' || uStatus === 'pending')) {
          status = 'integrated';
          wipCompleted = true;
        } else if (pTask?.status === 'failed' && canSupplementProgressWip) {
          status = 'failed';
        }

        if (lock.state === 'active' && status !== 'integrated') {
          if (liveAgentTaskIds.has(taskId)) {
            status = 'running';
          } else if (canTrustProgressRunning && pTask?.status === 'running' && status === 'pending') {
            status = 'running';
          }
        }

        if (lock.state !== 'active' && status === 'running') {
          status = 'pending';
        }

        const difficulty = pt?.difficulty ?? pTask?.difficulty;
        const estimatedLines = pt?.estimatedLines ?? pTask?.estimatedLines;
        const ownedPaths = pt?.ownedPaths ?? pTask?.ownedPaths ?? taskRowById.get(taskId)?.ownedPaths;
        const lastError = status === 'failed' ? pTask?.lastError : undefined;

        return {
          taskId,
          unitId,
          name: pt?.name ?? pTask?.name ?? taskId,
          dependsOn: [...(pt?.dependsOn ?? row?.dependsOn ?? pTask?.dependsOn ?? [])],
          ...(difficulty !== undefined ? { difficulty } : {}),
          ...(estimatedLines !== undefined ? { estimatedLines } : {}),
          ...(ownedPaths?.length ? { ownedPaths } : {}),
          status,
          ...(wipCompleted ? { wipCompleted: true } : {}),
          ...(lastError !== undefined ? { lastError } : {}),
        };
      });

    const activeAgents = rawActiveAgents;

    const unitTotals = new Map<string, number>();
    const unitCompleted = new Map<string, number>();
    const unitHasActivity = new Set<string>();
    for (const t of tasks) {
      unitTotals.set(t.unitId, (unitTotals.get(t.unitId) ?? 0) + 1);
      if (t.status === 'integrated') {
        unitCompleted.set(t.unitId, (unitCompleted.get(t.unitId) ?? 0) + 1);
        unitHasActivity.add(t.unitId);
      } else if (t.status === 'running') {
        unitHasActivity.add(t.unitId);
      }
    }
    for (const a of activeAgents) {
      if (a.unitId) unitHasActivity.add(a.unitId);
    }

    const units: UnitProgressEntry[] = [...allUnitIds]
      .sort((a, b) => a.localeCompare(b))
      .map((unitId) => {
        const pu = planUnitById.get(unitId);
        const propU = proposalUnitById.get(unitId);
        const row = unitRowById.get(unitId);
        let status = rawUnitStatus.get(unitId) ?? 'pending';
        if (status === 'pending' && unitHasActivity.has(unitId)) {
          status = 'in-progress';
        }
        const targetPath = row?.targetPath ?? pu?.targetPath ?? propU?.targetPath;
        return {
          unitId,
          name: pu?.name ?? propU?.name ?? row?.packageName ?? unitId,
          ...(targetPath !== undefined ? { targetPath } : {}),
          dependsOn: [...(pu?.dependsOn ?? propU?.dependsOn ?? [])],
          status,
          totalTasks: unitTotals.get(unitId) ?? 0,
          completedTasks: unitCompleted.get(unitId) ?? 0,
        };
      });

    const safePoints = projectSafePoints({
      safePoints: dataset.safePoints,
      currentGeneration,
      unitRows: dataset.units,
      sessions: dataset.sessions,
      hasUnits: units.length > 0,
      hasTasks: tasks.length > 0,
    });
    const activeSafePoints = safePoints.filter((sp) => sp.activeLine !== false);

    let maxCurrentGenStage = -1;
    for (const inv of dataset.invocations) {
      if (inv.generation === currentGeneration && inv.stage > maxCurrentGenStage) {
        maxCurrentGenStage = inv.stage;
      }
    }
    for (const gate of dataset.gates) {
      if (gate.generation === currentGeneration) {
        const gs = inferGateStage(gate);
        if (gs > maxCurrentGenStage) maxCurrentGenStage = gs;
      }
    }
    for (const sp of dataset.spans) {
      if (sp.generation === currentGeneration && sp.stage > maxCurrentGenStage) {
        maxCurrentGenStage = sp.stage;
      }
    }
    if (progressStage !== undefined && Number.isInteger(progressStage) && progressStage >= 0 && progressStage <= 5) {
      maxCurrentGenStage = Math.max(maxCurrentGenStage, progressStage);
    }

    const tasksPublished = tasks.filter((t) => t.status === 'integrated' && !t.wipCompleted).length;
    const tasksWipCompleted = tasks.filter((t) => t.status === 'integrated' && t.wipCompleted).length;
    const tasksCompleted = tasksPublished + tasksWipCompleted;
    const tasksFailed = tasks.filter((t) => t.status === 'failed').length;
    const tasksRunning = tasks.filter((t) => t.status === 'running').length;
    const unitsCertified = units.filter((u) => u.status === 'certified').length;
    const unitsProvisional = units.filter((u) => u.status === 'provisional').length;

    const inferred = inferStageFromState({
      activeSafePoints,
      hasPlan: plan !== undefined || tasks.length > 0,
      hasTaskProgress:
        tasksCompleted > 0
        || tasksRunning > 0
        || tasksFailed > 0
        || units.some((u) => u.status !== 'pending'),
      maxCurrentGenStage,
      activeAgents,
    });

    const canTrustProgressStatus = canSupplementProgressWip;
    const baselineUpdatedAt = canTrustProgressStatus && progressJson?.updatedAt ? progressJson.updatedAt : meta.updatedAt;
    const liveness = resolveRunLivenessStatus({
      lock,
      runId: meta.runId,
      meta,
      flow: dataset.flow,
      activeSafePoints,
      units,
      tasks,
      progressJsonStatus: canTrustProgressStatus ? progressJson?.runStatus : undefined,
      progressJsonReason: canTrustProgressStatus ? progressJson?.runStatusReason : undefined,
      baselineUpdatedAt,
    });

    const effectiveRunStatus = liveness.runStatus;
    const convergenceBase = {
      stateDir: resolvedDir,
      dbPath,
      currentStage: inferred.stage,
      runStatus: effectiveRunStatus,
      safePoints: activeSafePoints,
      maxConvergenceRounds: options.maxConvergenceRounds,
      lockAcquiredAt: lock.state === 'active' ? (lock.metadata.acquiredAt ?? null) : null,
      lockPid: lock.state === 'active' && typeof lock.metadata.pid === 'number' ? lock.metadata.pid : undefined,
      activeSessionId: sessionProj.activeSession?.sessionId,
      sessions: sessionProj.sessions,
      hostname: localHostname,
      isPidAlive: checkPidAlive,
      now: options.now,
    };
    const [stage4, stage5] = await Promise.all([
      loadConvergenceProgress({ ...convergenceBase, stage: 4 }),
      loadConvergenceProgress({ ...convergenceBase, stage: 5 }),
    ]);

    const currentStage = stage5
      ? Math.max(inferred.stage, 5)
      : stage4
        ? Math.max(inferred.stage, 4)
        : inferred.stage;
    const stageLabel =
      stage5 && inferred.stage < 5
        ? STAGE5_LABEL
        : stage4 && inferred.stage < 4
          ? STAGE4_LABEL
          : inferred.label;

    const stages = buildStageSummaries({
      currentStage,
      runStatus: effectiveRunStatus,
      invocations: dataset.invocations,
      gates: dataset.gates,
      spans: dataset.spans,
      sessions: sessionProj.sessions,
      nowMs,
      metaCreatedAt: meta.createdAt,
      activeSafePoints,
      lockActive: lock.state === 'active' || effectiveRunStatus === 'running',
      currentGeneration,
      activeSession: sessionProj.activeSession,
    });

    const lifecycleTasks = projectLifecycleTaskStatuses({
      units,
      tasks,
      activeAgents,
      liveSpans,
      spans: dataset.spans,
      gates: dataset.gates,
      invocations: dataset.invocations,
      progressJson,
      canSupplementProgress: canSupplementProgressWip,
      canTrustProgressRunning: canTrustProgressRunning && lock.state === 'active',
      currentGeneration,
    });

    const { unitTelemetry, taskTelemetry } = buildNodeTelemetry({
      units,
      tasks,
      plan,
      taskRows: dataset.tasks,
      invocations: dataset.invocations,
      attempts: dataset.attempts,
      gates: dataset.gates,
      spans: dataset.spans,
      liveSpans,
      activeAgents,
      obligations: dataset.obligations,
      sessions: sessionProj.sessions,
      activeSession: sessionProj.activeSession,
      currentGeneration,
      lockActive: lock.state === 'active',
      nowMs,
    });

    const { inputTokens, cachedTokens, outputTokens, durationMs: totalComputeMs } = dataset.cost;
    const totalGateMs = dataset.gates.reduce((s, g) => s + Math.max(0, g.durationMs), 0);
    const costUsd = roundNum(dataset.cost.costUsd, 6);
    const cacheHitRate = inputTokens > 0 ? roundNum(cachedTokens / inputTokens, 4) : 0;

    const hasSessionMerge =
      dataset.sessions.length > 0
      && (dataset.cumulativeMerge.mergeQueueWaitMs > 0
        || dataset.cumulativeMerge.rebaseRetries > 0
        || dataset.cumulativeMerge.discardedCandidates > 0);
    const mergeQueueWaitMs = hasSessionMerge
      ? dataset.cumulativeMerge.mergeQueueWaitMs
      : progressJson?.mergeQueueWaitMs ?? 0;
    const rebaseRetries = hasSessionMerge
      ? dataset.cumulativeMerge.rebaseRetries
      : progressJson?.rebaseRetries ?? 0;
    const discardedCandidates = hasSessionMerge
      ? dataset.cumulativeMerge.discardedCandidates
      : progressJson?.discardedCandidates ?? 0;

    let updatedAt = maxIsoTimestamp(meta.updatedAt, dataset.flow?.updatedAt);
    if (progressJson?.updatedAt) updatedAt = maxIsoTimestamp(updatedAt, progressJson.updatedAt);
    if (stage4?.updatedAt) updatedAt = maxIsoTimestamp(updatedAt, stage4.updatedAt);
    if (stage5?.updatedAt) updatedAt = maxIsoTimestamp(updatedAt, stage5.updatedAt);
    if (lock.state === 'active') updatedAt = maxIsoTimestamp(updatedAt, nowIso);

    const wallTimeMs =
      sessionProj.activeWallTimeMs > 0
        ? sessionProj.activeWallTimeMs
        : sessionProj.calendarSpanMs;

    const maxWorkers = progressJson?.maxWorkers;

    return {
      snapshot: {
        projectName,
        runId: meta.runId,
        generation: currentGeneration,
        runStatus: liveness.runStatus,
        ...(liveness.runStatusReason !== undefined ? { runStatusReason: liveness.runStatusReason } : {}),
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
        currentStage,
        stageLabel,
        startedAt: meta.createdAt,
        updatedAt,
        wallTimeMs,
        activeWallTimeMs: sessionProj.activeWallTimeMs,
        calendarSpanMs: sessionProj.calendarSpanMs,
        pausedTimeMs: sessionProj.pausedTimeMs,
        totalComputeMs: Math.round(totalComputeMs),
        totalGateMs: Math.round(totalGateMs),
        sessionCount: sessionProj.sessions.length,
        sessions: sessionProj.sessions,
        activeAgents,
        stages,
        activeWorkers: lock.state === 'active'
          ? (activeAgents.length > 0
              ? activeAgents.length
              : (canTrustProgressRunning ? (progressJson?.activeWorkers ?? 0) : 0))
          : 0,
        ...(maxWorkers !== undefined ? { maxWorkers } : {}),
        tasksTotal: tasks.length,
        tasksCompleted,
        tasksPublished,
        tasksWipCompleted,
        tasksFailed,
        tasksRunning,
        unitsTotal: units.length,
        unitsCertified,
        unitsProvisional,
        effectiveParallelWidth: plan?.effectiveParallelWidth ?? progressJson?.effectiveParallelWidth ?? 0,
        serializationRatio: plan?.serializationRatio ?? progressJson?.serializationRatio ?? 0,
        ...(wideUnitThresholds ? { wideUnitThresholds } : {}),
        ...(wideUnit ? { wideUnit } : {}),
        invocations: dataset.cost.invocations,
        cacheWriteTokens: dataset.cost.cacheWriteTokens,
        usageCoverage: dataset.cost.usageCoverage,
        costBasis: dataset.cost.costBasis,
        inputTokens,
        cachedTokens,
        outputTokens,
        cacheHitRate,
        costUsd,
        mergeQueueWaitMs,
        rebaseRetries,
        discardedCandidates,
        safePoints,
        units,
        tasks,
        ...(lifecycleTasks !== undefined ? { lifecycleTasks } : {}),
        ...(stage4 !== undefined ? { stage4 } : {}),
        ...(stage5 !== undefined ? { stage5 } : {}),
        unitTelemetry,
        taskTelemetry,
      },
      dataset,
      ledger,
      lock,
      sessionProj,
      nowMs,
    };
  }

  return projectFallbackRunState({
    progressJson,
    plan,
    proposal,
    lock,
    recentMeta,
    ledger,
    fallbackProjectName,
    nowMs,
    nowIso,
    localHostname,
    checkPidAlive,
    wideUnitThresholds,
  });
}
