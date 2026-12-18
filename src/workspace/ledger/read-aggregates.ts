import type { DatabaseSync } from 'node:sqlite';
import { num, optStr, str } from './mappers.js';
import type { ActivitySpanRow } from './types.js';

export function readSessionWork(db: DatabaseSync, sessionIds: readonly string[]) {
  return new Map(db.prepare(`SELECT session_id, COUNT(*) AS count, SUM(cost_usd) AS cost FROM invocations
    WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id`).all(JSON.stringify(sessionIds))
    .map(row => [str(row['session_id']), { count: num(row['count']), cost: num(row['cost']) }]));
}

export function readSessionTotals(db: DatabaseSync) {
  const row = db.prepare(`SELECT COUNT(*) AS session_count, COALESCE(SUM(duration_ms), 0) AS active_ms,
      COALESCE(SUM(pause_before_ms), 0) AS paused_ms,
      (SELECT started_at FROM run_sessions ORDER BY rowid LIMIT 1) AS first_start,
      (SELECT COALESCE(ended_at, started_at) FROM run_sessions ORDER BY rowid DESC LIMIT 1) AS latest_event
    FROM run_sessions`).get()!;
  const first = optStr(row['first_start']);
  const latest = optStr(row['latest_event']);
  return {
    calendarSpanMs: first && latest ? Math.max(0, Date.parse(latest) - Date.parse(first)) : 0,
    activeWallTimeMs: num(row['active_ms']), pausedTimeMs: num(row['paused_ms']), sessionCount: num(row['session_count']),
  };
}

export function readStageActivity(db: DatabaseSync, generation: number) {
  const spans = db.prepare(`WITH ranked AS (
    SELECT stage, kind, label, status, duration_ms, rowid,
      ROW_NUMBER() OVER (PARTITION BY stage, kind ORDER BY rowid) AS first,
      ROW_NUMBER() OVER (PARTITION BY stage, kind ORDER BY rowid DESC) AS last
    FROM activity_spans
  ) SELECT stage, kind, MIN(rowid) AS first_row,
    MAX(CASE WHEN first = 1 THEN label END) AS label, MAX(CASE WHEN last = 1 THEN status END) AS status,
    COALESCE(SUM(duration_ms), 0) AS duration_ms, COUNT(*) AS count
    FROM ranked GROUP BY stage, kind ORDER BY first_row`).all().map(row => ({
    stage: num(row['stage']), kind: str(row['kind']), label: optStr(row['label']), status: str(row['status']),
    durationMs: num(row['duration_ms']), count: num(row['count']),
  }));
  const lifecycle = db.prepare(`SELECT stage, status, started_at, ended_at FROM activity_spans
    WHERE rowid IN (SELECT MAX(rowid) FROM activity_spans WHERE generation = ? AND kind = 'stage' GROUP BY stage)`)
    .all(generation).map(row => [num(row['stage']), {
      status: str(row['status']) as ActivitySpanRow['status'], startedAt: str(row['started_at']), endedAt: optStr(row['ended_at']),
    }] as const);
  const gateTotals = db.prepare(`SELECT stage, COALESCE(SUM(duration_ms), 0) AS duration_ms FROM gate_results
    GROUP BY stage`).all();
  return {
    spans, lifecycle: new Map(lifecycle),
    gateByStage: new Map(gateTotals.filter(row => row['stage'] !== null)
      .map(row => [num(row['stage']), num(row['duration_ms'])])),
    totalGateMs: gateTotals.reduce((total, row) => total + num(row['duration_ms']), 0),
  };
}
