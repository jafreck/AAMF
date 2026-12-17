import type { DatabaseSync } from 'node:sqlite';
import { gateProjectionSql } from './gates-and-flows.js';
import { mapAttempt, mapGateResult, mapInvocation, mapSession, mapSpan, mapVerification, num, optNum, optStr, type RawRow } from './mappers.js';
import { emptyUsageCoverage, type CostBreakdown, type CostSummary, type LedgerPage } from './types.js';

const costTotals = `COUNT(*) AS invocations, COALESCE(SUM(input_tokens),0) AS input_tokens,
  COALESCE(SUM(cached_tokens),0) AS cached_tokens, COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens,
  COALESCE(SUM(output_tokens),0) AS output_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
  COALESCE(SUM(duration_ms),0) AS duration_ms`;

function cost(row: RawRow): CostBreakdown {
  return {
    invocations: num(row['invocations']), inputTokens: num(row['input_tokens']), cachedTokens: num(row['cached_tokens']),
    cacheWriteTokens: num(row['cache_write_tokens']), outputTokens: num(row['output_tokens']),
    costUsd: num(row['cost_usd']), durationMs: num(row['duration_ms']),
  };
}

export function readCostRollup(db: DatabaseSync, breakdowns = true): CostSummary {
  const total = db.prepare(`SELECT ${costTotals},
    COUNT(*) FILTER (WHERE status = 'pending') AS pending,
    COUNT(*) FILTER (WHERE status <> 'pending' AND usage_status = 'complete') AS complete,
    COUNT(*) FILTER (WHERE status <> 'pending' AND usage_status = 'partial') AS partial,
    COUNT(*) FILTER (WHERE status <> 'pending' AND usage_status = 'unavailable') AS unavailable,
    COUNT(*) FILTER (WHERE status <> 'pending' AND usage_status IS NULL) AS unknown FROM invocations`).get()!;
  const usageCoverage = emptyUsageCoverage();
  for (const key of ['complete', 'partial', 'unavailable', 'unknown'] as const) usageCoverage[key] = num(total[key]);
  if (num(total['pending'])) usageCoverage.pending = num(total['pending']);
  const by = (dimension: 'role' | 'stage') => Object.fromEntries(db.prepare(
    `SELECT ${dimension} AS key, ${costTotals} FROM invocations GROUP BY ${dimension} ORDER BY MIN(rowid)`,
  ).all().map(row => [String(row['key']), cost(row)]));
  const byModel = breakdowns ? Object.fromEntries(db.prepare(`WITH contributions AS (
    SELECT model AS key, input_tokens, cached_tokens, cache_write_tokens, output_tokens, cost_usd, duration_ms, rowid AS seq
    FROM invocations WHERE usage_by_model_json IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(usage_by_model_json))
    UNION ALL
    SELECT j.key, j.value ->> '$.input', j.value ->> '$.cachedInput', j.value ->> '$.cacheWriteInput',
      j.value ->> '$.output', j.value ->> '$.costUsd',
      CASE WHEN (SELECT count(*) FROM json_each(i.usage_by_model_json)) = 1 THEN i.duration_ms ELSE 0 END, i.rowid
    FROM invocations i, json_each(i.usage_by_model_json) j
  ) SELECT key, ${costTotals} FROM contributions GROUP BY key ORDER BY MIN(seq)`).all()
    .map(row => [String(row['key']), cost(row)])) : {};
  return { ...cost(total), costBasis: 'estimated', usageCoverage, byStage: by('stage'), byRole: breakdowns ? by('role') : {}, byModel };
}

const milliseconds = (column: string) => `ROUND(unixepoch(${column}, 'subsec') * 1000)`;

export function readSessionRollup(db: DatabaseSync, page?: LedgerPage, newest = false) {
  const totals = db.prepare(`SELECT COUNT(*) AS count,
    COALESCE(SUM(MAX(0, ${milliseconds('s.ended_at')} - ${milliseconds('s.started_at')})), 0) AS active_ms,
    COALESCE(SUM(MAX(0, ${milliseconds('s.started_at')} - ${milliseconds('p.ended_at')})), 0) AS paused_ms,
    MIN(${milliseconds('s.started_at')}) AS first_start, MAX(${milliseconds('s.ended_at')}) AS last_end
    FROM run_sessions s LEFT JOIN run_sessions p ON p.session_id = s.previous_session_id`).get()!;
  const range = db.prepare(`SELECT MIN(${milliseconds('started_at')}) AS first_start,
    MAX(${milliseconds('created_at')}) FILTER(WHERE duration_ms IS NOT NULL) AS last_end FROM invocations`).get()!;
  const gateEnd = db.prepare(`SELECT MAX(${milliseconds('created_at')}) AS last_end FROM gate_results`).get()!;
  const safePointEnd = db.prepare(`SELECT MAX(${milliseconds('created_at')}) AS last_end FROM safe_points WHERE current_record = 1`).get()!;
  const rows = db.prepare(`WITH ordered AS (
    SELECT *, ROW_NUMBER() OVER (ORDER BY rowid) AS position FROM run_sessions
  ) SELECT s.*, p.position AS previous_position, p.ended_at AS previous_ended_at,
    (SELECT COUNT(*) FROM invocations WHERE session_id = s.session_id) AS invocations,
    (SELECT COALESCE(SUM(cost_usd),0) FROM invocations WHERE session_id = s.session_id) AS cost_usd
    FROM ordered s LEFT JOIN ordered p ON p.session_id = s.previous_session_id
    ORDER BY s.position ${newest ? 'DESC' : 'ASC'} ${page ? 'LIMIT ? OFFSET ?' : ''}`)
    .all(...(page ? [page.limit, page.offset] : []));
  if (newest) rows.reverse();
  const bounds = (...values: unknown[]) => values.filter((value): value is number => typeof value === 'number');
  return {
    count: num(totals['count']), activeWallTimeMs: num(totals['active_ms']), pausedTimeMs: num(totals['paused_ms']),
    startCandidates: bounds(totals['first_start'], range['first_start']),
    endCandidates: bounds(totals['last_end'], range['last_end'], gateEnd['last_end'], safePointEnd['last_end']),
    rows: rows.map(row => ({
      session: mapSession(row), index: num(row['position']), invocations: num(row['invocations']), costUsd: num(row['cost_usd']),
      previousIndex: row['previous_position'] === null ? undefined : num(row['previous_position']),
      previousEndedAt: typeof row['previous_ended_at'] === 'string' ? row['previous_ended_at'] : undefined,
    })),
  };
}

export function readStageRollup(db: DatabaseSync, generation: number) {
  const sums = db.prepare(`WITH grouped AS (
    SELECT stage, kind, COUNT(*) AS count, COALESCE(SUM(duration_ms),0) AS duration_ms, MIN(rowid) AS first, MAX(rowid) AS last
    FROM activity_spans GROUP BY stage, kind
  ) SELECT g.*, f.label, l.status FROM grouped g JOIN activity_spans f ON f.rowid = g.first
    JOIN activity_spans l ON l.rowid = g.last ORDER BY g.first`).all();
  const entries = db.prepare(`SELECT * FROM activity_spans WHERE rowid IN (
    SELECT MAX(rowid) FROM activity_spans WHERE kind = 'stage' AND generation = ? GROUP BY stage
  ) ORDER BY rowid`).all(generation).map(mapSpan);
  const gateMs = db.prepare('SELECT stage, COALESCE(SUM(duration_ms),0) AS ms FROM gate_results GROUP BY stage').all();
  const latestEntries = db.prepare(`SELECT stage, label FROM activity_spans WHERE rowid IN (
    SELECT MAX(rowid) FROM activity_spans WHERE kind = 'stage' GROUP BY stage
  )`).all();
  return {
    spans: sums.map(row => ({
      stage: num(row['stage']), kind: String(row['kind']), count: num(row['count']), durationMs: num(row['duration_ms']),
      status: String(row['status']), label: typeof row['label'] === 'string' ? row['label'] : undefined,
    })),
    entries, latestEntries, totalGateMs: gateMs.reduce((sum, row) => sum + num(row['ms']), 0),
    gateMsByStage: Object.fromEntries(gateMs.filter(row => row['stage'] !== null).map(row => [String(row['stage']), num(row['ms'])])),
  };
}

export function readGraphActivity(db: DatabaseSync, generation: number) {
  const latestSpans = db.prepare(`SELECT * FROM activity_spans WHERE rowid IN (
    SELECT MAX(rowid) FROM activity_spans WHERE generation = ? AND kind IN ('task','spine','integrate')
      GROUP BY kind, unit_id, task_id) ORDER BY rowid`).all(generation).map(mapSpan);
  const latestAttempts = db.prepare(`SELECT * FROM attempts WHERE rowid IN (
    SELECT MAX(rowid) FROM attempts WHERE generation = ? GROUP BY task_id) ORDER BY rowid`).all(generation).map(mapAttempt);
  const compute = `COUNT(*) AS invocations, COALESCE(SUM(i.duration_ms),0) AS compute_ms, COALESCE(SUM(i.cost_usd),0) AS cost_usd`;
  const unitCompute = db.prepare(`SELECT unit_id AS id, ${compute} FROM invocations i
    WHERE generation = ? AND unit_id IS NOT NULL GROUP BY unit_id`).all(generation);
  const taskCompute = db.prepare(`WITH work AS (
    SELECT COALESCE(i.task_id, CASE WHEN s.kind IN ('spine','integrate') THEN s.kind || ':' || s.unit_id END) AS id,
      i.duration_ms, i.cost_usd FROM invocations i LEFT JOIN activity_spans s ON s.span_id = i.span_id WHERE i.generation = ?
  ) SELECT id, ${compute} FROM work i WHERE id IS NOT NULL GROUP BY id`).all(generation);
  const spans = db.prepare(`SELECT kind, CASE kind WHEN 'task' THEN task_id ELSE unit_id END AS id, SUM(duration_ms) AS ms
    FROM activity_spans WHERE generation = ? AND kind IN ('unit','task') AND duration_ms IS NOT NULL GROUP BY kind, id`).all(generation);
  const gates = db.prepare(`SELECT CASE g.scope_kind WHEN 'task' THEN t.unit_id ELSE g.scope_id END AS id, SUM(g.duration_ms) AS ms
    FROM gate_results g LEFT JOIN tasks t ON t.task_id = g.scope_id AND g.scope_kind = 'task'
    WHERE g.generation = ? AND g.scope_kind IN ('unit','task','spine','integrate') GROUP BY id`).all(generation);
  const attempts = db.prepare('SELECT task_id AS id, COUNT(*) AS n FROM attempts WHERE generation = ? GROUP BY task_id').all(generation);
  const pendingCount = num(db.prepare(`SELECT COUNT(*) AS n FROM invocations WHERE generation = ? AND status = 'pending'`).get(generation)!['n']);
  const pending = db.prepare(`SELECT * FROM invocations WHERE generation = ? AND status = 'pending' ORDER BY rowid DESC LIMIT 32`)
    .all(generation).reverse().map(mapInvocation);
  const computeRow = (row: RawRow) => ({
    id: String(row['id']), invocations: num(row['invocations']), computeMs: num(row['compute_ms']), costUsd: num(row['cost_usd']),
  });
  return {
    latestSpans, latestAttempts, pendingCount, pending, unitCompute: unitCompute.map(computeRow), taskCompute: taskCompute.map(computeRow),
    spans: spans.filter(row => row['id'] !== null).map(row => ({ id: String(row['id']), kind: String(row['kind']), ms: num(row['ms']) })),
    gates: gates.filter(row => row['id'] !== null).map(row => ({ id: String(row['id']), ms: num(row['ms']) })),
    attempts: attempts.map(row => ({ id: String(row['id']), count: num(row['n']) })),
  };
}

export function readConvergenceRoundCount(db: DatabaseSync, stage: 4 | 5): number {
  return num(db.prepare('SELECT COUNT(*) AS n FROM activity_spans WHERE stage = ? AND kind = ?').get(stage, `stage${stage}-round`)!['n']);
}

export function readConvergenceRows(db: DatabaseSync, stage: 4 | 5, page?: LedgerPage) {
  const cte = `WITH RECURSIVE selected(id) AS (
    SELECT span_id FROM activity_spans WHERE stage = ? AND kind = ? ORDER BY rowid DESC ${page ? 'LIMIT ? OFFSET ?' : ''}
  ), candidates(id) AS (
    SELECT id FROM selected
    UNION
    SELECT s.span_id FROM candidates r JOIN activity_spans s ON (s.parent_span_id = r.id OR s.previous_span_id = r.id)
    WHERE s.stage = ? AND s.kind <> ?
  ), ancestors(origin, id, path) AS (
    SELECT id, id, '' FROM candidates
    UNION ALL
    SELECT a.origin, p.span_id, a.path || CASE WHEN p.span_id = s.previous_span_id THEN '0' ELSE '1' END
      FROM ancestors a JOIN activity_spans s ON s.span_id = a.id
      JOIN activity_spans p ON p.span_id IN (s.previous_span_id, s.parent_span_id)
      WHERE s.kind <> ? AND p.stage = ?
  ), owners AS (
    SELECT a.origin, a.id, ROW_NUMBER() OVER (PARTITION BY a.origin ORDER BY a.path) AS rank
    FROM ancestors a JOIN activity_spans s ON s.span_id = a.id WHERE s.kind = ?
  ), related(id, round_id) AS (
    SELECT origin, id FROM owners WHERE rank = 1 AND id IN selected
  )`;
  const kind = `stage${stage}-round`;
  const params = [stage, kind, ...(page ? [page.limit, page.offset] : []), stage, kind, kind, stage, kind];
  const spans = db.prepare(`${cte} SELECT s.*, r.round_id FROM activity_spans s JOIN related r ON r.id = s.span_id ORDER BY s.rowid`).all(...params);
  return {
    spans: spans.map(mapSpan), roundBySpan: new Map(spans.map(row => [String(row['span_id']), String(row['round_id'])])),
    invocations: db.prepare(`${cte} SELECT * FROM invocations WHERE span_id IN (SELECT id FROM related) ORDER BY rowid`).all(...params).map(mapInvocation),
    verifications: db.prepare(`${cte} SELECT * FROM verification_runs WHERE span_id IN (SELECT id FROM related) ORDER BY rowid`).all(...params).map(mapVerification),
    gateDetails: db.prepare(`${cte} SELECT ${gateProjectionSql} FROM gate_results
      WHERE span_id IN (SELECT id FROM related) OR verification_id IN (SELECT id FROM verification_runs WHERE span_id IN (SELECT id FROM related))
      ORDER BY rowid`).all(...params).map(mapGateResult),
  };
}

export function readConvergenceSummary(db: DatabaseSync, stage: 4 | 5, generation: number, full: boolean) {
  const kind = `stage${stage}-round`;
  const currentRound = db.prepare(`SELECT *,
    (SELECT COUNT(*) FROM activity_spans WHERE kind = ? AND stage = ?) AS total_rounds,
    (SELECT COUNT(*) FROM activity_spans r WHERE r.kind = ? AND r.stage = ? AND r.rowid <= s.rowid) AS ordinal
    FROM activity_spans s WHERE stage = ? AND kind = ? AND generation = ? ORDER BY rowid DESC LIMIT 1`)
    .get(kind, stage, kind, stage, stage, kind, generation);
  const gates = db.prepare(`SELECT ${gateProjectionSql} FROM gate_results WHERE rowid IN (
    SELECT MAX(rowid) FROM gate_results WHERE stage = ? AND generation = ? GROUP BY scope_kind, scope_id, gate_name)
    ORDER BY rowid DESC ${full ? '' : 'LIMIT 50'}`).all(stage, generation).reverse().map(mapGateResult);
  const gateCount = full || gates.length < 50 ? gates.length : num(db.prepare(`SELECT COUNT(*) AS n FROM (
    SELECT 1 FROM gate_results WHERE stage = ? AND generation = ? GROUP BY scope_kind, scope_id, gate_name
  )`).get(stage, generation)!['n']);
  const finalizations = stage === 5 ? db.prepare(`SELECT * FROM invocations WHERE stage = 5 AND generation = ?
    AND role IN ('doc-writer','e2e-tester') ORDER BY rowid DESC ${full ? '' : 'LIMIT 50'}`).all(generation).reverse().map(mapInvocation) : [];
  const finalizationCount = full || finalizations.length < 50 ? finalizations.length : num(db.prepare(`SELECT COUNT(*) AS n
    FROM invocations WHERE stage = 5 AND generation = ? AND role IN ('doc-writer','e2e-tester')`).get(generation)!['n']);
  return {
    currentRound: currentRound && mapSpan(currentRound),
    currentOrdinal: currentRound ? num(currentRound['ordinal']) : 0,
    count: currentRound ? num(currentRound['total_rounds']) : readConvergenceRoundCount(db, stage),
    gates, gateCount, finalizations, finalizationCount,
  };
}

export function readOpenObligations(db: DatabaseSync) {
  return db.prepare(`SELECT unit_id, kind, COUNT(*) AS count FROM obligations
    WHERE status IN ('open','unverified') GROUP BY unit_id, kind ORDER BY MIN(rowid)`).all().map(row => ({
    unitId: typeof row['unit_id'] === 'string' ? row['unit_id'] : undefined, kind: String(row['kind']), count: num(row['count']),
  }));
}

export function readObligationCounts(db: DatabaseSync) {
  const row = db.prepare(`SELECT COUNT(*) AS total,
    COUNT(*) FILTER (WHERE status = 'open') AS open,
    COUNT(*) FILTER (WHERE status = 'discharged') AS discharged,
    COUNT(*) FILTER (WHERE status = 'waived') AS waived,
    COUNT(*) FILTER (WHERE status = 'unverified') AS unverified FROM obligations`).get()!;
  return {
    total: num(row['total']), open: num(row['open']), discharged: num(row['discharged']),
    waived: num(row['waived']), unverified: num(row['unverified']),
  };
}

export function readHistoryFailures(db: DatabaseSync, page?: LedgerPage) {
  const rows = db.prepare(`WITH failures(kind,id,timestamp,generation,stage,unit_id,task_id,title,detail) AS (
    SELECT 'task', a.attempt_id, COALESCE(a.ended_at, a.created_at), a.generation, 3, a.unit_id, a.task_id,
      'Task ' || a.task_id || ' attempt failed',
      CASE WHEN json_type(a.diagnostic_json, '$.summary') = 'text' THEN a.diagnostic_json ->> '$.summary' END
      FROM attempts a WHERE a.status = 'failed'
    UNION ALL SELECT 'gate', id, created_at, generation, stage,
      CASE WHEN scope_kind = 'unit' THEN scope_id END, CASE WHEN scope_kind = 'task' THEN scope_id END,
      'Gate ' || gate_name || ' failed (' || json_array_length(findings_json) || ' finding' ||
        CASE WHEN json_array_length(findings_json) = 1 THEN ')' ELSE 's)' END,
      findings_json ->> '$[0].message' FROM gate_results WHERE passed = 0
    UNION ALL SELECT 'invocation', id, created_at, generation, stage, unit_id, task_id,
      role || ' attempt #' || attempt || ' ' || status, error FROM invocations WHERE status IN ('failed','cancelled')
  ) SELECT * FROM failures ORDER BY timestamp DESC, id ASC, kind ASC ${page ? 'LIMIT ? OFFSET ?' : ''}`)
    .all(...(page ? [page.limit, page.offset] : []));
  return rows.map(row => ({
    kind: row['kind'] === 'task' ? 'task' as const : row['kind'] === 'gate' ? 'gate' as const : 'invocation' as const,
    id: String(row['id']), timestamp: String(row['timestamp']), generation: num(row['generation']), stage: optNum(row['stage']),
    unitId: optStr(row['unit_id']), taskId: optStr(row['task_id']), title: String(row['title']), detail: optStr(row['detail']),
  }));
}

export function readHistoryCounts(db: DatabaseSync) {
  const row = db.prepare(`SELECT
    (SELECT COUNT(*) FROM invocations) AS invocations, (SELECT COUNT(*) FROM safe_points) AS points,
    (SELECT COUNT(*) FROM recovery_intents) AS recoveries, (SELECT COUNT(*) FROM generation_changes) AS generations,
    (SELECT COUNT(*) FROM attempts WHERE status = 'failed') + (SELECT COUNT(*) FROM gate_results WHERE passed = 0)
      + (SELECT COUNT(*) FROM invocations WHERE status IN ('failed','cancelled')) AS failures`).get()!;
  return {
    invocations: num(row['invocations']), safePoints: num(row['points']), recoveries: num(row['recoveries']),
    generations: num(row['generations']), failures: num(row['failures']),
  };
}

export function readHistoricalUnitEvidence(db: DatabaseSync) {
  return new Map(db.prepare(`WITH matches AS (
    SELECT j.value ->> '$.treeOid' AS tree, j.value ->> '$.unitId' AS unit,
      ROW_NUMBER() OVER (PARTITION BY j.value ->> '$.treeOid' ORDER BY s.rowid DESC, j.key DESC) AS position
    FROM safe_points s, json_each(s.unit_certs_json) j
    WHERE s.active_line = 1 AND (j.value ->> '$.treeOid') IN (SELECT evidence_tree FROM obligations WHERE evidence_tree IS NOT NULL)
  ) SELECT tree, unit FROM matches WHERE position = 1`).all().map(row => [String(row['tree']), String(row['unit'])]));
}

export function readTimelineUnitMetrics(db: DatabaseSync, unitId: string, generation: number) {
  const row = db.prepare(`SELECT COUNT(*) AS invocations, COALESCE(SUM(duration_ms),0) AS compute_ms,
    COALESCE(SUM(cost_usd),0) AS cost_usd,
    (SELECT COALESCE(SUM(duration_ms),0) FROM activity_spans WHERE unit_id = ? AND generation = ? AND kind = 'unit') AS wall_ms,
    (SELECT COALESCE(SUM(duration_ms),0) FROM gate_results g WHERE g.generation = ? AND (
      (g.scope_kind IN ('unit','spine','integrate') AND g.scope_id = ?) OR
      (g.scope_kind = 'task' AND g.scope_id IN (SELECT task_id FROM tasks WHERE unit_id = ?)))) AS gate_ms
    FROM invocations WHERE unit_id = ? AND generation = ?`).get(unitId, generation, generation, unitId, unitId, unitId, generation)!;
  return { invocations: num(row['invocations']), computeMs: num(row['compute_ms']), costUsd: num(row['cost_usd']),
    activeWallMs: num(row['wall_ms']), gateMs: num(row['gate_ms']) };
}

export function readUnitBreakdown(db: DatabaseSync, unitId: string, generation?: number) {
  const rows = db.prepare(`WITH
    inv AS (SELECT * FROM invocations WHERE unit_id = ? AND (? IS NULL OR generation = ?)),
    gates AS (
      SELECT g.scope_kind, g.duration_ms, COALESCE(v.span_id, g.span_id) AS span_id
      FROM gate_results g LEFT JOIN verification_runs v ON v.id = g.verification_id
      WHERE g.unit_id = ? AND (? IS NULL OR g.generation = ?) AND g.duration_ms > 0
    ),
    spans AS (
      SELECT * FROM activity_spans s WHERE unit_id = ? AND (? IS NULL OR generation = ?)
        AND duration_ms IS NOT NULL AND kind NOT IN ('unit','stage')
        AND NOT EXISTS (SELECT 1 FROM inv WHERE span_id = s.span_id)
        AND NOT EXISTS (SELECT 1 FROM gates WHERE span_id = s.span_id)
    ),
    classified(category, role, task_scoped, span_kind, duration_ms, cost_usd) AS (
      SELECT 'invocation', i.role, i.task_id IS NOT NULL, s.kind, COALESCE(i.duration_ms,0), i.cost_usd
        FROM inv i LEFT JOIN activity_spans s ON s.span_id = i.span_id
      UNION ALL SELECT scope_kind, NULL, 0, NULL, duration_ms, 0 FROM gates
      UNION ALL SELECT 'span', NULL, 0, kind, duration_ms, 0 FROM spans
    )
    SELECT category, role, task_scoped, span_kind, COUNT(*) AS count, SUM(MAX(0, duration_ms)) AS ms,
      SUM(MAX(0, cost_usd)) AS usd FROM classified GROUP BY category, role, task_scoped, span_kind`)
    .all(...[0, 0, 0].flatMap(() => [unitId, generation ?? null, generation ?? null]));
  return rows.map(row => ({
    category: String(row['category']), role: optStr(row['role']), taskScoped: row['task_scoped'] === 1,
    spanKind: optStr(row['span_kind']), count: num(row['count']), durationMs: num(row['ms']), costUsd: num(row['usd']),
  }));
}
