import { join } from 'node:path';
import type { ActivitySpanRow, CostBreakdown, LedgerPage } from '../../workspace/ledger/types.js';
import type { RunLedger } from '../../workspace/run-ledger.js';
import type { ObligationRecord } from '../../spec/contracts.js';
import { readOwnedLedger, throwIfLedgerFailed } from '../ledger-availability.js';
import { mapLedgerInvocation } from '../inspector/invocations.js';
import { mapLedgerUnitStatus, projectSafePoints, roundNum, SUBSTEP_LABELS, type ProjectRunStateOptions } from './ledger-health.js';
import { projectRecordedConvergence, projectRecordedStages, projectRounds } from './recorded-stages.js';
import { projectSessions } from './session-projection.js';
import type { HistoryPayload, TimelineBreakdownEntry, TimelinePayload, TimelineSpanEntry, TimelineUnitRow } from './types.js';

function readView<T>(
  stateDir: string, read: (ledger: RunLedger, marker: { runId: string; revision: number }) => T,
) {
  const { availability, data } = readOwnedLedger(join(stateDir, 'run.db'), read);
  throwIfLedgerFailed(availability);
  return data;
}

function buildBreakdown(buckets: Readonly<Record<string, CostBreakdown>>, prefix = ''): readonly TimelineBreakdownEntry[] {
  return Object.entries(buckets)
    .map(([key, b]) => ({ ...b, key: `${prefix}${key}`, durationMs: Math.round(b.durationMs), costUsd: roundNum(b.costUsd) }))
    .sort((a, b) => b.costUsd - a.costUsd || b.durationMs - a.durationMs || a.key.localeCompare(b.key));
}

function timelineSpan(span: ActivitySpanRow): TimelineSpanEntry {
  return {
    spanId: span.spanId, parentSpanId: span.parentSpanId, kind: span.kind,
    label: span.label ?? SUBSTEP_LABELS[span.kind] ?? span.kind,
    stage: span.stage, unitId: span.unitId, taskId: span.taskId, sessionId: span.sessionId, generation: span.generation,
    status: span.status === 'running' ? 'unknown' : span.status,
    startedAt: span.startedAt, endedAt: span.endedAt, durationMs: span.durationMs,
  };
}

export async function loadTimelineUnitSpans(stateDir: string, unitId: string, page: LedgerPage) {
  return readView(stateDir, (ledger, marker) => {
    const spans = ledger.listSpans({ unitId, ascending: true, page: { ...page, limit: page.limit + 1 } });
    return {
      ...marker, unitId, spans: spans.slice(0, page.limit).map(timelineSpan),
      nextOffset: spans.length > page.limit ? page.offset + page.limit : undefined,
    };
  }) ?? { runId: 'waiting', revision: undefined, unitId, spans: [], nextOffset: undefined };
}

export async function loadTimelinePayload(
  stateDir: string, _options: ProjectRunStateOptions = {}, page?: LedgerPage,
): Promise<TimelinePayload> {
  const data = readView(stateDir, (ledger, marker) => {
    const meta = ledger.getRunMeta();
    if (!meta) return { marker };
    const unitCount = ledger.countUnits();
    const plan = ledger.getActivePlan();
    const bindings = plan?.units ?? ledger.getProposedUnits() ?? [];
    const useProposal = unitCount === 0 && plan === undefined;
    const remaining = page ? page.offset + page.limit : undefined;
    const rows = ledger.listUnits(page);
    const bindingNames = new Map(bindings.map(unit => [unit.id, unit.name]));
    const unitRows = useProposal
      ? bindings.slice(page?.offset ?? 0, remaining).map(unit => ({ unitId: unit.id, name: unit.name, status: 'pending' as const }))
      : rows.map(row => ({ unitId: row.unitId, name: bindingNames.get(row.unitId) ?? row.packageName ?? row.unitId,
        status: mapLedgerUnitStatus(row.status, row.cert?.status) }));
    const spansLimit = 200;
    const units = unitRows.map(row => ({
      ...row, metrics: ledger.getTimelineUnitMetrics(row.unitId, meta.generation),
      spans: ledger.listSpans({ unitId: row.unitId, ascending: true, page: page ? { offset: 0, limit: spansLimit + 1 } : undefined }),
    }));
    return {
      marker, meta, units, spansLimit, totals: { units: useProposal ? bindings.length : unitCount, sessions: 0 },
      sessions: ledger.getSessionRollup(page), costs: ledger.getCostSummary(), stage: ledger.getStageRollup(meta.generation),
    };
  });
  if (!data?.meta) {
    return {
      runId: data?.marker.runId ?? 'waiting', revision: data?.marker.revision, generation: 0, activeWallTimeMs: 0,
      calendarSpanMs: 0, pausedTimeMs: 0, totalComputeMs: 0, totalGateMs: 0, sessions: [], pauseGaps: [], stages: [], units: [],
      breakdownByRole: [], breakdownByModel: [], breakdownByStage: [],
    };
  }
  const { meta, marker, costs, sessions, stage, spansLimit } = data;
  const sessionProj = projectSessions(meta, sessions);
  const totals = { ...data.totals, sessions: sessions.count };
  const units: TimelineUnitRow[] = data.units.map(({ metrics, spans, ...row }) => ({
    ...row, ...metrics, costUsd: roundNum(metrics.costUsd),
    spans: (page ? spans.slice(0, spansLimit) : spans).map(timelineSpan),
    nextSpanOffset: page && spans.length > spansLimit ? spansLimit : undefined,
  }));
  return {
    ...marker, generation: meta.generation, ...sessionProj, totals, units,
    nextOffset: page && page.offset + page.limit < Math.max(totals.units, totals.sessions) ? page.offset + page.limit : undefined,
    totalComputeMs: costs.durationMs, totalGateMs: stage.totalGateMs, stages: projectRecordedStages(stage, costs.byStage),
    breakdownByRole: buildBreakdown(costs.byRole), breakdownByModel: buildBreakdown(costs.byModel),
    breakdownByStage: buildBreakdown(costs.byStage, 'Stage '),
  };
}

export async function loadHistoryPayload(
  stateDir: string, _options: ProjectRunStateOptions = {}, page?: LedgerPage,
): Promise<HistoryPayload> {
  const data = readView(stateDir, (ledger, marker) => {
    const meta = ledger.getRunMeta();
    if (!meta) return { marker };
    return {
      marker, meta,
      sessions: ledger.getSessionRollup(page, Boolean(page)),
      totals: ledger.getHistoryCounts(),
      safePoints: ledger.listSafePointHistory({ page, newest: Boolean(page) }),
      invocations: ledger.listInvocations({ page, chronological: true }),
      recoveries: ledger.listRecoveries(page), generations: ledger.listGenerationChanges(page),
      obligations: { counts: ledger.getObligationCounts(), items: ledger.listObligations({ page }) },
      failures: ledger.listHistoryFailures(page),
    };
  });
  if (!data?.meta) return {
    runId: data?.marker.runId ?? 'waiting', revision: data?.marker.revision, generation: 0, sessions: [], safePoints: [],
    invocations: [], obligations: { counts: { open: 0, discharged: 0, waived: 0, unverified: 0, total: 0 }, items: [] }, failures: [],
  };
  const totals = { ...data.totals, sessions: data.sessions.count };
  return {
    ...data.marker, generation: data.meta.generation, totals,
    nextOffset: page && page.offset + page.limit < Math.max(data.obligations.counts.total, ...Object.values(totals))
      ? page.offset + page.limit : undefined,
    sessions: projectSessions(data.meta, data.sessions).sessions,
    safePoints: projectSafePoints(page ? data.safePoints.reverse() : data.safePoints),
    invocations: data.invocations.map(inv => ({
      ...mapLedgerInvocation(inv), stage: inv.stage, generation: inv.generation, sessionId: inv.sessionId,
      dispatchedAt: inv.dispatchedAt, startedAt: inv.startedAt, pending: inv.pending,
    })),
    recoveries: page ? data.recoveries.reverse() : data.recoveries,
    generations: page ? data.generations.reverse() : data.generations,
    obligations: data.obligations,
    failures: data.failures,
  };
}

export async function loadConvergencePayload(stateDir: string, stage: 4 | 5, page: LedgerPage) {
  const data = readView(stateDir, (ledger, marker) => ({
    marker, generation: ledger.getRunMeta()?.generation, count: ledger.countConvergenceRounds(stage),
    rows: ledger.getConvergenceRounds(stage, page),
  }));
  if (!data || data.generation === undefined) return { ...data?.marker, rounds: [], totalRounds: 0, nextRoundOffset: undefined };
  const preceding = Math.max(0, data.count - page.offset - page.limit);
  return {
    ...data.marker, totalRounds: data.count, rounds: projectRounds(data.rows, stage, data.generation, preceding),
    nextRoundOffset: preceding > 0 ? page.offset + page.limit : undefined,
  };
}

export async function loadConvergenceExportOverview(stateDir: string, stage: 4 | 5, obligations: readonly ObligationRecord[]) {
  const data = readView(stateDir, (ledger, marker) => {
    const meta = ledger.getRunMeta();
    if (!meta) return { marker };
    return {
      marker, generation: meta.generation,
      lifecycle: ledger.listSpans({ stage, kind: 'stage', generation: meta.generation, page: { offset: 0, limit: 1 } })[0],
      cost: ledger.getCostSummary(false).byStage[stage], summary: ledger.getConvergenceSummary(stage, meta.generation, true),
      open: ledger.getOpenObligationCounts(),
    };
  });
  return {
    ...data?.marker, view: data?.summary && projectRecordedConvergence(
      stage, data.generation, data.lifecycle, data.cost, data.summary, undefined, data.open, obligations,
    ),
  };
}
