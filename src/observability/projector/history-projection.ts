/**
 * Dedicated Timeline and History view payload loaders.
 *
 * @module observability/projector/history-projection
 */

import { join } from 'node:path';
import type { ActivitySpanRow, CostBreakdown } from '../../workspace/ledger/types.js';
import type { ReadPage } from '../../workspace/ledger/read-types.js';
import { readCursor } from '../../workspace/ledger/read-cursor.js';
import { historyCursorScope, timelineCursorScope, timelineSpanCursorScope } from '../../workspace/ledger/read-queries.js';
import { readDashboardLedger, throwIfLedgerFailed } from "../ledger-availability.js";
import { projectOpening } from "./graph-projection.js";
import { projectRecordedStages } from './recorded-stages.js';
import { projectSessions } from './session-projection.js';
import {
  SUBSTEP_LABELS,
  mapLedgerUnitStatus,
  roundNum,
  type ProjectRunStateOptions,
} from "./ledger-health.js";
import type {
  HistoryInvocationItem,
  HistoryPayload,
  TimelineBreakdownEntry,
  TimelinePayload,
  TimelineSpanEntry,
  TimelineUnitRow,
} from "./types.js";

export { loadConvergencePayload, loadConvergenceExportOverview } from './recorded-stages.js';

function timelineSpan(sp: ActivitySpanRow): TimelineSpanEntry {
  return {
    spanId: sp.spanId, parentSpanId: sp.parentSpanId, kind: sp.kind,
    label: sp.label ?? SUBSTEP_LABELS[sp.kind] ?? sp.kind, stage: sp.stage, unitId: sp.unitId, taskId: sp.taskId,
    sessionId: sp.sessionId, generation: sp.generation, status: sp.status === 'running' ? 'unknown' : sp.status,
    startedAt: sp.startedAt, endedAt: sp.endedAt, durationMs: sp.durationMs,
  };
}

export async function loadTimelineUnitSpans(stateDir: string, unitId: string, page: ReadPage) {
  const { availability, data } = readDashboardLedger(join(stateDir, 'run.db'), reader => ({
    runId: reader.marker.runId, revision: reader.marker.revision, ...reader.timelineUnitSpans(unitId, page),
  }));
  throwIfLedgerFailed(availability);
  if (!data) readCursor(page, undefined, timelineSpanCursorScope(unitId));
  return { ...data, unitId, spans: data?.spans.map(timelineSpan) ?? [] };
}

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
  page?: ReadPage,
  complete = false,
): Promise<TimelinePayload> {
  const { availability, data } = readDashboardLedger(join(stateDir, 'run.db'), reader => reader.timeline(page, complete), options.openLedgerConnection);
  throwIfLedgerFailed(availability);
  if (!data) readCursor(page, undefined, timelineCursorScope);

  const dataset = data?.facts;
  if (!dataset) {
    const snapshot = data?.owner && projectOpening(data.marker, data.owner);
    return {
      runId: snapshot?.runId ?? 'waiting',
      revision: data?.marker.revision,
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

  const sessionProj = projectSessions({
    rawSessions: dataset.sessions, workBySession: dataset.sessionWork,
    indexOffset: dataset.indexOffset, precedingSessions: dataset.precedingSessions,
  });
  const spansByUnit = new Map(dataset.spans.map(section => [section.unitId, section]));
  const units: TimelineUnitRow[] = dataset.units.map(u => {
    const tel = dataset.invocationActivity.get(u.unitId);
    const section = spansByUnit.get(u.unitId);
    return {
      unitId: u.unitId,
      name: u.name,
      status: mapLedgerUnitStatus(u.status, u.certStatus),
      activeWallMs: dataset.spanActivity.get(u.unitId)?.activeWallMs ?? 0,
      computeMs: tel?.computeMs ?? 0,
      gateMs: dataset.nodeGateActivity.get(u.unitId) ?? 0,
      costUsd: tel?.costUsd ?? 0,
      invocations: tel?.invocations ?? 0,
      spans: section?.spans.map(timelineSpan) ?? [],
      nextSpanCursor: section?.nextCursor,
      spanCount: dataset.spanActivity.get(u.unitId)?.count ?? 0,
    };
  });

  return {
    runId: dataset.meta.runId,
    revision: data.marker.revision,
    nextCursor: dataset.nextCursor,
    totals: dataset.totals,
    generation: dataset.meta.generation,
    activeWallTimeMs: dataset.sessionTotals.activeWallTimeMs,
    calendarSpanMs: dataset.sessionTotals.calendarSpanMs,
    pausedTimeMs: dataset.sessionTotals.pausedTimeMs,
    totalComputeMs: dataset.cost.durationMs,
    totalGateMs: dataset.stageActivity.totalGateMs,
    sessions: sessionProj.sessions,
    pauseGaps: sessionProj.pauseGaps,
    stages: projectRecordedStages(dataset),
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
  page?: ReadPage,
): Promise<HistoryPayload> {
  const { availability, data } = readDashboardLedger(join(stateDir, 'run.db'), reader => reader.history(page), options.openLedgerConnection);
  throwIfLedgerFailed(availability);
  if (!data) readCursor(page, undefined, historyCursorScope);

  const dataset = data?.facts;
  if (!dataset) {
    const snapshot = data?.owner && projectOpening(data.marker, data.owner);
    return {
      runId: snapshot?.runId ?? 'waiting',
      revision: data?.marker.revision,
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

  const invocations: HistoryInvocationItem[] =
    dataset.invocations.map((inv): HistoryInvocationItem => {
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

  return {
    runId: dataset.meta.runId,
    revision: data.marker.revision,
    nextCursor: dataset.nextCursor,
    totals: dataset.totals,
    generation: dataset.meta.generation,
    recoveries: dataset.recoveries,
    generations: dataset.generations,
    sessions: projectSessions({
      rawSessions: dataset.sessions, workBySession: dataset.sessionWork,
      indexOffset: dataset.indexOffset, precedingSessions: dataset.precedingSessions,
    }).sessions,
    safePoints: dataset.safePoints,
    invocations,
    obligations: dataset.obligations,
    failures: dataset.failures,
  };
}
