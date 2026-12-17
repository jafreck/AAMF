/**
 * Dedicated Timeline and History view payload loaders backed by the read-only
 * run-state projector.
 *
 * @module observability/projector/history-projection
 */

import type { UnitCertificate } from "../../spec/contracts.js";
import { evaluateObligationClosure } from "../../verification/index.js";
import type { CostBreakdown, LedgerPage } from '../../workspace/ledger/types.js';
import { throwIfLedgerFailed } from "../ledger-availability.js";
import { projectRunStateInternal } from "./graph-projection.js";
import {
  SUBSTEP_LABELS,
  roundNum,
  type InternalProjectRunStateResult,
  type ProjectRunStateOptions,
} from "./ledger-health.js";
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
  page?: LedgerPage,
): Promise<TimelinePayload> {
  return projectTimeline(await projectRunStateInternal(stateDir, options), page);
}

export function projectTimeline({ snapshot, dataset, ledger, sessionProj }: InternalProjectRunStateResult, page?: LedgerPage): TimelinePayload {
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

  const allUnits = snapshot?.units ?? [];
  const units: TimelineUnitRow[] = (page ? allUnits.slice(page.offset, page.offset + page.limit) : allUnits).map((u) => {
    const tel = snapshot?.unitTelemetry?.[u.unitId];
    const uSpans: TimelineSpanEntry[] = dataset.spans
      .filter((sp) => sp.unitId === u.unitId)
      .map((sp) => {
        return {
          spanId: sp.spanId,
          ...(sp.parentSpanId !== undefined ? { parentSpanId: sp.parentSpanId } : {}),
          kind: sp.kind,
          label: sp.label ?? SUBSTEP_LABELS[sp.kind] ?? sp.kind,
          stage: sp.stage,
          ...(sp.unitId !== undefined ? { unitId: sp.unitId } : {}),
          ...(sp.taskId !== undefined ? { taskId: sp.taskId } : {}),
          ...(sp.sessionId !== undefined ? { sessionId: sp.sessionId } : {}),
          generation: sp.generation,
          status: sp.status === 'running' ? 'unknown' : sp.status,
          startedAt: sp.startedAt,
          ...(sp.endedAt !== undefined ? { endedAt: sp.endedAt } : {}),
          durationMs: sp.durationMs,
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
    revision: dataset.revision,
    nextOffset: page && page.offset + page.limit < allUnits.length ? page.offset + page.limit : undefined,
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
  page?: LedgerPage,
): Promise<HistoryPayload> {
  return projectHistory(await projectRunStateInternal(stateDir, options, page && { ...page, limit: page.limit + 1 }), page);
}

export function projectHistory({ snapshot, dataset, ledger }: InternalProjectRunStateResult, page?: LedgerPage): HistoryPayload {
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

  const sortedInvs = dataset.invocationPage ?? [...dataset.invocations].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );

  const invocations: HistoryInvocationItem[] =
    (page ? sortedInvs.slice(0, page.limit) : sortedInvs).map((inv): HistoryInvocationItem => {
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
        status: inv.status === 'pending' ? 'unsettled' : inv.status,
        startedAt: inv.startedAt,
        dispatchedAt: inv.dispatchedAt,
        createdAt: inv.createdAt,
        ...(inv.pending ? { pending: true } : inv.durationMs === undefined ? {} : { durationMs: inv.durationMs }),
        requestedModel: inv.requestedModel,
        usageStatus: inv.usageStatus,
        usageByModel: inv.usageByModel,
        cacheWriteTokens: inv.cacheWriteTokens,
        inputTokens: inv.inputTokens,
        cachedTokens: inv.cachedTokens,
        outputTokens: inv.outputTokens,
        costUsd: inv.costUsd,
        ...(!inv.pending && inv.error !== undefined ? { error: inv.error } : {}),
        hasLogFile: inv.transcriptPath !== undefined,
      };
    });

  const unitCertificates: UnitCertificate[] = dataset.units
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);
  const finalSp =
    dataset.safePointHistory.find(({ point, activeLine }) => activeLine && point.name === 'final')?.point
    ?? dataset.safePointHistory.find(({ point, activeLine }) => activeLine && point.name === 'verified')?.point;
  const obligationClosure = evaluateObligationClosure({
    obligations: dataset.obligations,
    ...(finalSp?.treeOid ? { expectedTreeOid: finalSp.treeOid } : {}),
    unitCertificates,
    safePoints: dataset.safePointHistory.filter(entry => entry.activeLine).map(entry => entry.point),
  });
  const counts = {
    open: obligationClosure.open,
    discharged: obligationClosure.discharged,
    waived: obligationClosure.waived,
    unverified: obligationClosure.unverified,
    total: obligationClosure.total,
  };

  const failures: HistoryFailureItem[] = [];
  for (const attempt of dataset.attempts) {
    if (attempt.status === 'failed') {
      const task = dataset.tasks.find(t => t.taskId === attempt.taskId);
      const summary = attempt.diagnostic?.['summary'];
      failures.push({
        kind: 'task',
        id: attempt.attemptId,
        timestamp: attempt.endedAt ?? attempt.createdAt,
        generation: attempt.generation,
        stage: 3,
        unitId: task?.unitId,
        taskId: attempt.taskId,
        title: `Task ${attempt.taskId} attempt failed`,
        ...(typeof summary === 'string' ? { detail: summary } : {}),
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
        stage: g.stage,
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
    revision: dataset.revision,
    nextOffset: page && sortedInvs.length > page.limit ? page.offset + page.limit : undefined,
    generation: dataset.meta.generation,
    recoveries: dataset.recoveries,
    generations: dataset.generations,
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
