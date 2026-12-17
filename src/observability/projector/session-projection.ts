import type { SafePointRecord } from '../../spec/contracts.js';
import type { GateResultSummaryRow, InvocationLedgerRow, RunMetaRow, RunSessionRow } from '../../workspace/ledger/types.js';
import type { SessionSummary } from '../progress-types.js';
import { roundNum } from './ledger-health.js';
import type { TimelinePauseGap } from './types.js';

export function projectSessions(params: {
  readonly rawSessions: readonly RunSessionRow[];
  readonly meta: RunMetaRow;
  readonly invocations: readonly InvocationLedgerRow[];
  readonly gates: readonly GateResultSummaryRow[];
  readonly safePoints: readonly SafePointRecord[];
}): {
  readonly sessions: readonly SessionSummary[];
  readonly activeWallTimeMs: number;
  readonly calendarSpanMs: number;
  readonly pausedTimeMs: number;
  readonly pauseGaps: readonly TimelinePauseGap[];
} {
  const { rawSessions, meta, invocations, gates, safePoints } = params;
  const workBySession = new Map<string, { count: number; cost: number }>();
  for (const inv of invocations) {
    if (inv.sessionId === undefined) continue;
    const work = workBySession.get(inv.sessionId) ?? { count: 0, cost: 0 };
    work.count++;
    work.cost += inv.costUsd;
    workBySession.set(inv.sessionId, work);
  }
  const summaries: SessionSummary[] = [];
  const pauseGaps: TimelinePauseGap[] = [];
  const byId = new Map<string, SessionSummary>();
  for (const row of rawSessions) {
    const index = summaries.length + 1;
    const startMs = Date.parse(row.startedAt);
    const { endedAt, interruptedAt, previousSessionId, exitReason, exitStatus } = row;
    const durationMs = endedAt ? Math.max(0, Date.parse(endedAt) - startMs) : undefined;
    let pauseBeforeMs: number | undefined;
    const previous = previousSessionId ? byId.get(previousSessionId) : undefined;
    if (previous?.endedAt && startMs > Date.parse(previous.endedAt)) {
      pauseBeforeMs = startMs - Date.parse(previous.endedAt);
      pauseGaps.push({
        startedAt: previous.endedAt, endedAt: row.startedAt, durationMs: pauseBeforeMs,
        beforeSessionIndex: previous.index, afterSessionIndex: index,
      });
    }

    const summary: SessionSummary = {
      sessionId: row.sessionId,
      index,
      generation: row.generation,
      pid: row.pid,
      hostname: row.hostname,
      command: row.command,
      ...(row.fromSafePoint !== undefined ? { fromSafePoint: row.fromSafePoint } : {}),
      startedAt: row.startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(interruptedAt !== undefined ? { interruptedAt } : {}),
      ...(previousSessionId !== undefined ? { previousSessionId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      exitStatus,
      ...(exitReason !== undefined ? { exitReason } : {}),
      ...(pauseBeforeMs !== undefined && pauseBeforeMs > 0 ? { pauseBeforeMs } : {}),
      invocations: workBySession.get(row.sessionId)?.count ?? 0,
      costUsd: roundNum(workBySession.get(row.sessionId)?.cost ?? 0, 6),
    };
    summaries.push(summary);
    byId.set(row.sessionId, summary);
  }

  const activeWallTimeMs = summaries.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);

  const startCandidates: number[] = [];
  const endCandidates: number[] = [];
  const mc = Date.parse(meta.createdAt);
  const mu = Date.parse(meta.updatedAt);
  if (Number.isFinite(mc)) startCandidates.push(mc);
  if (Number.isFinite(mu)) endCandidates.push(mu);
  for (const s of summaries) {
    const sm = Date.parse(s.startedAt);
    const em = s.endedAt ? Date.parse(s.endedAt) : Number.NaN;
    if (Number.isFinite(sm)) startCandidates.push(sm);
    if (Number.isFinite(em)) endCandidates.push(em);
  }
  for (const inv of invocations) {
    if (inv.startedAt !== undefined) startCandidates.push(Date.parse(inv.startedAt));
    if (inv.durationMs !== undefined) endCandidates.push(Date.parse(inv.createdAt));
  }
  for (const g of gates) {
    const gm = Date.parse(g.createdAt);
    if (Number.isFinite(gm)) endCandidates.push(gm);
  }
  for (const sp of safePoints) {
    const spm = Date.parse(sp.createdAt);
    if (Number.isFinite(spm)) endCandidates.push(spm);
  }

  const earliestMs = startCandidates.length > 0 ? Math.min(...startCandidates) : 0;
  const latestMs = endCandidates.length > 0 ? Math.max(...endCandidates) : earliestMs;
  const calendarSpanMs = Math.max(activeWallTimeMs, Math.max(0, latestMs - earliestMs));
  const pausedTimeMs = pauseGaps.reduce((sum, gap) => sum + gap.durationMs, 0);

  return {
    sessions: summaries,
    activeWallTimeMs,
    calendarSpanMs,
    pausedTimeMs,
    pauseGaps,
  };
}
