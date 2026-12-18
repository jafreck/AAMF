import type { RunSessionRow } from '../../workspace/ledger/types.js';
import type { readSessionWork } from '../../workspace/ledger/read-aggregates.js';
import type { SessionSummary } from '../progress-types.js';
import { roundNum } from './ledger-health.js';
import type { TimelinePauseGap } from './types.js';

export function projectSessions(params: {
  readonly rawSessions: readonly RunSessionRow[];
  readonly workBySession: ReturnType<typeof readSessionWork>;
  readonly indexOffset?: number;
  readonly precedingSessions?: ReadonlyMap<string, Pick<SessionSummary, 'index' | 'endedAt'>>;
}): {
  readonly sessions: readonly SessionSummary[];
  readonly pauseGaps: readonly TimelinePauseGap[];
} {
  const { rawSessions, workBySession } = params;
  const summaries: SessionSummary[] = [];
  const pauseGaps: TimelinePauseGap[] = [];
  const byId = new Map<string, SessionSummary>();
  for (const row of rawSessions) {
    const index = (params.indexOffset ?? 0) + summaries.length + 1;
    const { endedAt, durationMs, pauseBeforeMs, interruptedAt, previousSessionId, exitReason, exitStatus } = row;
    const previous = previousSessionId ? byId.get(previousSessionId) ?? params.precedingSessions?.get(previousSessionId) : undefined;
    if (pauseBeforeMs !== undefined && previous?.endedAt) {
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
      ...(pauseBeforeMs !== undefined ? { pauseBeforeMs } : {}),
      invocations: workBySession.get(row.sessionId)?.count ?? 0,
      costUsd: roundNum(workBySession.get(row.sessionId)?.cost ?? 0, 6),
    };
    summaries.push(summary);
    byId.set(row.sessionId, summary);
  }

  return { sessions: summaries, pauseGaps };
}
