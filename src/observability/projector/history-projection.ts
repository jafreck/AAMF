/**
 * Dedicated Timeline and History view payload loaders backed by the read-only
 * run-state projector.
 *
 * @module observability/projector/history-projection
 */

import { join, resolve } from "node:path";
import type { UnitCertificate } from "../../spec/contracts.js";
import { fileExists } from "../../util/fs.js";
import { evaluateObligationClosure } from "../../verification/index.js";
import type { CostBreakdown } from "../../workspace/run-ledger.js";
import { inferGateStage } from "../gate-attribution.js";
import { throwIfLedgerFailed } from "../ledger-availability.js";
import { computeInvocationStartedAt } from "../node-inspector.js";
import { projectRunStateInternal } from "./graph-projection.js";
import {
  SUBSTEP_LABELS,
  roundNum,
  type ProjectRunStateOptions,
} from "./ledger-health.js";
import { computeSpanDurationMs, isSpanLive } from "./session-projection.js";
import type {
  HistoryFailureItem,
  HistoryInvocationItem,
  HistoryPayload,
  TimelineBreakdownEntry,
  TimelinePayload,
  TimelineSpanEntry,
  TimelineUnitRow,
} from "./types.js";

function buildBreakdown(
  buckets: Readonly<Record<string, CostBreakdown>>,
  prefix = '',
): readonly TimelineBreakdownEntry[] {
  return Object.entries(buckets)
    .map(([key, b]) => ({
      ...b,
      key: `${prefix}${key}`,
      durationMs: Math.round(b.durationMs),
      costUsd: roundNum(b.costUsd, 6),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.durationMs - a.durationMs || a.key.localeCompare(b.key));
}

/**
 * Load the read-only `TimelinePayload` (sessions, pause gaps, stage durations,
 * per-unit timeline spans, and role/model/stage cost+time breakdowns).
 */
export async function loadTimelinePayload(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<TimelinePayload> {
  const { snapshot, dataset, ledger, lock, sessionProj, nowMs } = await projectRunStateInternal(stateDir, options);
  throwIfLedgerFailed(ledger);

  if (!dataset || !sessionProj) {
    return {
      runId: snapshot?.runId ?? 'waiting',
      generation: snapshot?.generation ?? 0,
      activeWallTimeMs: snapshot?.activeWallTimeMs ?? 0,
      calendarSpanMs: snapshot?.calendarSpanMs ?? 0,
      pausedTimeMs: snapshot?.pausedTimeMs ?? 0,
      totalComputeMs: snapshot?.totalComputeMs ?? 0,
      totalGateMs: snapshot?.totalGateMs ?? 0,
      sessions: snapshot?.sessions ?? [],
      pauseGaps: [],
      stages: snapshot?.stages ?? [],
      units: [],
      breakdownByRole: [],
      breakdownByModel: [],
      breakdownByStage: [],
    };
  }

  const lockActive = lock.state === 'active';
  const currentGeneration = dataset.meta.generation;

  const units: TimelineUnitRow[] = (snapshot?.units ?? []).map((u) => {
    const tel = snapshot?.unitTelemetry?.[u.unitId];
    const uSpans: TimelineSpanEntry[] = dataset.spans
      .filter((sp) => sp.unitId === u.unitId)
      .map((sp) => {
        const live = isSpanLive(sp, lockActive, currentGeneration, sessionProj.activeSession);
        const effectiveStatus = sp.status === 'running' && !live ? 'interrupted' : sp.status;
        const dur = computeSpanDurationMs(sp, live, sessionProj.sessions, nowMs);
        return {
          spanId: sp.spanId,
          ...(sp.parentSpanId !== undefined ? { parentSpanId: sp.parentSpanId } : {}),
          kind: sp.kind,
          label: sp.label ?? SUBSTEP_LABELS[sp.kind] ?? sp.kind,
          stage: sp.stage,
          ...(sp.unitId !== undefined ? { unitId: sp.unitId } : {}),
          ...(sp.taskId !== undefined ? { taskId: sp.taskId } : {}),
          ...(sp.invocationId !== undefined ? { invocationId: sp.invocationId } : {}),
          ...(sp.sessionId !== undefined ? { sessionId: sp.sessionId } : {}),
          generation: sp.generation,
          status: effectiveStatus,
          startedAt: sp.startedAt,
          ...(sp.endedAt !== undefined ? { endedAt: sp.endedAt } : {}),
          durationMs: Math.round(dur),
        };
      });

    return {
      unitId: u.unitId,
      name: u.name,
      status: u.status,
      activeWallMs: tel?.activeWallMs ?? 0,
      computeMs: tel?.computeMs ?? 0,
      gateMs: tel?.gateMs ?? 0,
      costUsd: tel?.costUsd ?? 0,
      invocations: tel?.invocations ?? 0,
      spans: uSpans,
    };
  });

  return {
    runId: dataset.meta.runId,
    generation: dataset.meta.generation,
    activeWallTimeMs: sessionProj.activeWallTimeMs,
    calendarSpanMs: sessionProj.calendarSpanMs,
    pausedTimeMs: sessionProj.pausedTimeMs,
    totalComputeMs: snapshot?.totalComputeMs ?? 0,
    totalGateMs: snapshot?.totalGateMs ?? 0,
    sessions: sessionProj.sessions,
    pauseGaps: sessionProj.pauseGaps,
    stages: snapshot?.stages ?? [],
    units,
    breakdownByRole: buildBreakdown(dataset.cost.byRole),
    breakdownByModel: buildBreakdown(dataset.cost.byModel),
    breakdownByStage: buildBreakdown(dataset.cost.byStage, 'Stage '),
  };
}

/**
 * Load the read-only `HistoryPayload` (all sessions, all-generation safe points
 * tagged with `activeLine`, newest-first invocations with O(1) log presence,
 * obligations inventory, and chronological failures).
 */
export async function loadHistoryPayload(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<HistoryPayload> {
  const resolvedDir = resolve(stateDir);
  const agentsDir = join(resolvedDir, 'logs', 'agents');

  const { snapshot, dataset, ledger } = await projectRunStateInternal(resolvedDir, options);
  throwIfLedgerFailed(ledger);
  if (!dataset) {
    return {
      runId: snapshot?.runId ?? 'waiting',
      generation: snapshot?.generation ?? 0,
      sessions: snapshot?.sessions ?? [],
      safePoints: snapshot?.safePoints ?? [],
      invocations: [],
      obligations: {
        counts: { open: 0, discharged: 0, waived: 0, unverified: 0, total: 0 },
        items: [],
      },
      failures: [],
    };
  }

  const sortedInvs = [...dataset.invocations].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );

  const activeIds = new Set(snapshot?.activeAgents?.map((a) => a.id));
  const invocations: HistoryInvocationItem[] = await Promise.all(
    sortedInvs.map(async (inv): Promise<HistoryInvocationItem> => {
      const hasLogFile = await fileExists(join(agentsDir, `${inv.id}.log`));
      const startedAt = computeInvocationStartedAt(inv.createdAt, inv.durationMs, inv.startedAt);
      return {
        id: inv.id,
        generation: inv.generation,
        ...(inv.sessionId !== undefined ? { sessionId: inv.sessionId } : {}),
        stage: inv.stage,
        role: inv.role,
        ...(inv.unitId !== undefined ? { unitId: inv.unitId } : {}),
        ...(inv.taskId !== undefined ? { taskId: inv.taskId } : {}),
        model: inv.model,
        attempt: inv.attempt,
        status: inv.pending ? activeIds.has(inv.id) ? 'running' : 'unsettled' : inv.status,
        startedAt,
        createdAt: inv.createdAt,
        ...(inv.pending ? { pending: true } : { durationMs: Math.max(0, inv.durationMs) }),
        requestedModel: inv.requestedModel,
        usageStatus: inv.usageStatus,
        usageByModel: inv.usageByModel,
        cacheWriteTokens: inv.cacheWriteTokens,
        inputTokens: inv.inputTokens,
        cachedTokens: inv.cachedTokens,
        outputTokens: inv.outputTokens,
        costUsd: inv.costUsd,
        ...(!inv.pending && inv.error !== undefined ? { error: inv.error } : {}),
        hasLogFile,
      };
    }),
  );

  const unitCertificates: UnitCertificate[] = dataset.units
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);
  const finalSp =
    dataset.safePoints.find((sp) => sp.name === 'final')
    ?? dataset.safePoints.find((sp) => sp.name === 'verified')
    ?? dataset.safePoints[dataset.safePoints.length - 1];
  const obligationClosure = evaluateObligationClosure({
    obligations: dataset.obligations,
    ...(finalSp?.treeOid ? { expectedTreeOid: finalSp.treeOid } : {}),
    unitCertificates,
    safePoints: dataset.safePoints,
  });
  const counts = {
    open: obligationClosure.open,
    discharged: obligationClosure.discharged,
    waived: obligationClosure.waived,
    unverified: obligationClosure.unverified,
    total: obligationClosure.total,
  };

  const failures: HistoryFailureItem[] = [];
  for (const t of snapshot?.tasks ?? []) {
    if (t.status === 'failed') {
      failures.push({
        kind: 'task',
        id: t.taskId,
        timestamp: snapshot?.updatedAt ?? dataset.meta.updatedAt,
        generation: dataset.meta.generation,
        stage: 3,
        unitId: t.unitId,
        taskId: t.taskId,
        title: `Task ${t.taskId} failed`,
        ...(t.lastError !== undefined ? { detail: t.lastError } : {}),
      });
    }
  }
  for (const g of dataset.gates) {
    if (!g.passed) {
      const firstMsg = g.firstFindingMessage;
      failures.push({
        kind: 'gate',
        id: g.id,
        timestamp: g.createdAt,
        generation: g.generation,
        stage: inferGateStage(g),
        ...(g.scopeKind === 'unit' ? { unitId: g.scopeId } : g.scopeKind === 'task' ? { taskId: g.scopeId } : {}),
        title: `Gate ${g.gateName} failed (${g.findingCount} finding${g.findingCount === 1 ? '' : 's'})`,
        ...(firstMsg !== undefined ? { detail: firstMsg } : {}),
      });
    }
  }
  for (const inv of dataset.invocations) {
    if (!inv.pending && (inv.status === 'failed' || inv.status === 'cancelled')) {
      failures.push({
        kind: 'invocation',
        id: inv.id,
        timestamp: inv.createdAt,
        generation: inv.generation,
        stage: inv.stage,
        ...(inv.unitId !== undefined ? { unitId: inv.unitId } : {}),
        ...(inv.taskId !== undefined ? { taskId: inv.taskId } : {}),
        title: `${inv.role} attempt #${inv.attempt} ${inv.status}`,
        ...(inv.error !== undefined ? { detail: inv.error } : {}),
      });
    }
  }
  failures.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));

  return {
    runId: dataset.meta.runId,
    generation: dataset.meta.generation,
    sessions: snapshot?.sessions ?? [],
    safePoints: snapshot?.safePoints ?? [],
    invocations,
    obligations: {
      counts,
      closure: obligationClosure,
      items: dataset.obligations,
    },
    failures,
  };
}
