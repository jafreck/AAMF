import type { RunLedger, RunMetaRow } from '../../workspace/run-ledger.js';
import type { SessionSummary } from '../progress-types.js';
import { roundNum } from './ledger-health.js';
import type { TimelinePauseGap } from './types.js';

export function projectSessions(meta: RunMetaRow, rollup: ReturnType<RunLedger['getSessionRollup']>) {
  const pauseGaps: TimelinePauseGap[] = [];
  const sessions = rollup.rows.map(({ session: row, index, invocations, costUsd, previousIndex, previousEndedAt }): SessionSummary => {
    const startMs = Date.parse(row.startedAt);
    const pauseBeforeMs = previousEndedAt === undefined ? 0 : startMs - Date.parse(previousEndedAt);
    if (pauseBeforeMs > 0 && previousIndex !== undefined && previousEndedAt !== undefined) {
      pauseGaps.push({ startedAt: previousEndedAt, endedAt: row.startedAt, durationMs: pauseBeforeMs,
        beforeSessionIndex: previousIndex, afterSessionIndex: index });
    }
    return {
      sessionId: row.sessionId, index, generation: row.generation, pid: row.pid, hostname: row.hostname,
      command: row.command, startedAt: row.startedAt, exitStatus: row.exitStatus,
      ...(row.fromSafePoint === undefined ? {} : { fromSafePoint: row.fromSafePoint }),
      ...(row.endedAt === undefined ? {} : { endedAt: row.endedAt, durationMs: Math.max(0, Date.parse(row.endedAt) - startMs) }),
      ...(row.interruptedAt === undefined ? {} : { interruptedAt: row.interruptedAt }),
      ...(row.previousSessionId === undefined ? {} : { previousSessionId: row.previousSessionId }),
      ...(row.exitReason === undefined ? {} : { exitReason: row.exitReason }),
      ...(pauseBeforeMs > 0 ? { pauseBeforeMs } : {}),
      invocations, costUsd: roundNum(costUsd),
    };
  });
  const earliest = Math.min(...[Date.parse(meta.createdAt), ...rollup.startCandidates].filter(Number.isFinite));
  const latest = Math.max(...[Date.parse(meta.updatedAt), ...rollup.endCandidates].filter(Number.isFinite));
  return {
    sessions, pauseGaps, activeWallTimeMs: rollup.activeWallTimeMs, pausedTimeMs: rollup.pausedTimeMs,
    calendarSpanMs: Math.max(rollup.activeWallTimeMs, Number.isFinite(latest - earliest) ? latest - earliest : 0),
  };
}
