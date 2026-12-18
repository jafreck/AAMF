import type { DatabaseSync } from 'node:sqlite';
import { num, optStr, type RawRow } from './mappers.js';
import { emptyUsageCoverage, type CostBreakdown, type CostSummary } from './types.js';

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
  const cache = db.prepare(`WITH covered AS (
    SELECT input_tokens, cached_tokens, cache_write_tokens, measurement_json ->> '$.counters.write' AS writes,
      measurement_json ->> '$.cacheWriteCostUsd' AS write_cost
    FROM invocations WHERE status <> 'pending' AND usage_status = 'complete'
      AND dispatch_json ->> '$.backend' IN ('copilot','claude-code')
      AND measurement_json ->> '$.counters.input' AND measurement_json ->> '$.counters.read'
  ) SELECT COUNT(*) AS reads, TOTAL(input_tokens) AS input, TOTAL(cached_tokens) AS cached,
    COUNT(*) FILTER (WHERE writes) AS writes,
    TOTAL(input_tokens - cached_tokens - COALESCE(cache_write_tokens, 0)) FILTER (WHERE writes) AS fresh,
    TOTAL(write_cost) FILTER (WHERE writes) AS write_cost FROM covered`).get()!;
  const providerCache = {
    readReceipts: num(cache['reads']), inputTokens: num(cache['input']), readTokens: num(cache['cached']),
    readFraction: num(cache['input']) ? num(cache['cached']) / num(cache['input']) : null,
    readWriteReceipts: num(cache['writes']), freshInputTokens: num(cache['fresh']), cacheWriteCostUsd: num(cache['write_cost']),
  };
  return { ...cost(total), costBasis: 'estimated', usageCoverage, providerCache, byStage: by('stage'), byRole: breakdowns ? by('role') : {}, byModel };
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
