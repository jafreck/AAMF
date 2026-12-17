import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { CompilationUnitSpecSchema, FrozenPlanSchema } from '../../spec/contracts.js';
import { RecoveryIntentSchema, parseJsonWithSchema } from '../ledger-schemas.js';
import { getTaskRow, getUnitRow, listObligationRows, listTaskRows, listUnitRows } from './entities.js';
import { gateProjectionSql } from './gates-and-flows.js';
import {
  mapAttempt, mapGateResult, mapInvocation, mapObligation, mapRunMeta, mapSafePoint, mapSession, mapSpan, mapUnit,
  mapVerification, num, optNum, optStr, str, type RawRow,
} from './mappers.js';
import { getVerificationSourceGenerationsOp } from './projections.js';
import { readSessionActivity, readSessionTotals, readStageActivity } from './read-aggregates.js';
import { readCursor, writeCursor, type CursorScope } from './read-cursor.js';
import type { ReadPage, ReadRevision } from './read-types.js';
import { getCumulativeMergeMetricsRow } from './telemetry.js';
import type { ListAttemptsFilter, ListGateResultsFilter, ListInvocationsFilter, ListSpansFilter } from './types.js';
import { readCostRollup, readHistoricalUnitEvidence, readHistoryCounts, readObligationCounts, readOpenObligations, readUnitBreakdown } from './view-queries.js';

export const historyCursorScope: CursorScope = {
  view: 'history', scope: [],
  order: 'invocations:created_at,id:desc;failures:time:desc,id,kind:asc;sessions,safe-points,recoveries,generations:rowid:desc;obligations:id:asc',
  keys: ['optional-text', 'optional-text', 'optional-text', 'optional-text', 'optional-text',
    'optional-rowid', 'optional-rowid', 'optional-rowid', 'optional-rowid', 'optional-text'],
  validateKeys: ([invTime, invId, failTime, failId, failKind, ...rowIds]) =>
    (invTime !== null || failTime !== null || rowIds.some(key => key !== null)) && (invTime === null) === (invId === null)
    && (failTime === null) === (failId === null)
    && (failTime === null ? failKind === null : failKind === 'task' || failKind === 'gate' || failKind === 'invocation'),
};
export const timelineCursorScope: CursorScope = {
  view: 'timeline', scope: [], order: 'units:unit_id:asc;sessions:rowid:desc', keys: ['optional-text', 'optional-rowid'],
  validateKeys: keys => keys.some(key => key !== null),
};
export const convergenceCursorScope = (stage: 4 | 5): CursorScope => ({
  view: 'convergence', scope: [String(stage)], order: 'rounds:rowid:desc', keys: ['optional-rowid'],
});
export const timelineSpanCursorScope = (unitId: string): CursorScope => ({
  view: 'timeline-unit-spans', scope: [unitId], order: 'spans:rowid:asc', keys: ['rowid'],
});
export const inspectorCursorScope = (kind: string, id: string, includePriorGenerations: boolean): CursorScope => ({
  view: 'inspector', scope: [kind, id, includePriorGenerations],
  order: kind === 'gate' ? 'findings:ordinal:asc' : 'invocations,attempts,gates,spans:rowid:desc',
  keys: kind === 'gate' ? ['rowid'] : ['optional-rowid', 'optional-rowid', 'optional-rowid', 'optional-rowid'],
  validateKeys: keys => keys.some(key => key !== null),
});

const GATE_COLUMNS = gateProjectionSql;
const ROUND_GATE_PREVIEW = 20;
const ROUND_FINDING_PREVIEW = 20;
const GATE_IDENTITY_COLUMNS = `id, generation, stage, span_id, verification_id, round_span_id,
  decision_kind, source_gate_id, scope_kind, scope_id, gate_name, tree_oid, passed, deferred,
  unit_id, deferral_reason, duration_ms, session_id, created_at, ${gateProjectionSql.replace('gate_results.*, ', '')}`;
const PREVIEW_GATE_COLUMNS = `${GATE_IDENTITY_COLUMNS}, (SELECT json_group_array(json(value)) FROM
  (SELECT value FROM json_each(gate_results.findings_json) LIMIT ${ROUND_FINDING_PREVIEW})) AS findings_json`;

function where(terms: readonly (readonly [string, SQLInputValue | undefined])[]) {
  const present = terms.filter((entry): entry is readonly [string, SQLInputValue] => entry[1] !== undefined);
  return {
    sql: present.length ? `WHERE ${present.map(([column]) => `${column} = ?`).join(' AND ')}` : 'WHERE 1',
    values: present.map(([, value]) => value),
  };
}

function boundedRows(
  db: DatabaseSync, table: string, filters: ReturnType<typeof where>, limit: number | undefined, before?: number | null,
  anchor?: string, columns = '*',
): RawRow[] {
  if (before === null) return [];
  return db.prepare(`SELECT rowid AS read_rowid, ${columns} FROM ${table} ${filters.sql}
    ${anchor === undefined ? '' : `AND (${anchor})`}
    ${before === undefined ? '' : 'AND rowid < ?'} ORDER BY rowid DESC ${limit === undefined ? '' : 'LIMIT ?'}`)
    .all(...filters.values, ...(before === undefined ? [] : [before]), ...(limit === undefined ? [] : [limit + 1]));
}

export function readControl(db: DatabaseSync) {
  const row = db.prepare(`SELECT c.run_id, c.revision, c.owner_session_id, c.current_stage
    FROM run_control c WHERE c.singleton = 1`).get();
  const runId = optStr(row?.['run_id']);
  const revision = optNum(row?.['revision']);
  if (runId === undefined || revision === undefined) return undefined;
  return { runId, revision, ownerSessionId: optStr(row?.['owner_session_id']), currentStage: optNum(row?.['current_stage']) };
}

export type ReadControl = NonNullable<ReturnType<typeof readControl>>;

export function readMeta(db: DatabaseSync, marker: ReadRevision) {
  const row = db.prepare('SELECT * FROM run_meta WHERE run_id = ?').get(marker.runId);
  return row && mapRunMeta(row);
}

function readPlan(db: DatabaseSync) {
  const row = db.prepare(`SELECT p.plan_json, c.proposal_json FROM run_control c
    LEFT JOIN plan_bindings p ON p.plan_id = c.active_plan_id WHERE c.singleton = 1`).get();
  return {
    plan: typeof row?.['plan_json'] === 'string'
      ? parseJsonWithSchema(row['plan_json'], FrozenPlanSchema, 'plan_bindings.plan_json') : undefined,
    proposedUnits: typeof row?.['proposal_json'] === 'string'
      ? parseJsonWithSchema(row['proposal_json'], z.array(CompilationUnitSpecSchema), 'run_control.proposal_json') : undefined,
  };
}

export function readSession(db: DatabaseSync, id?: string) {
  if (id === undefined) return undefined;
  const row = db.prepare('SELECT * FROM run_sessions WHERE session_id = ?').get(id);
  return row && mapSession(row);
}

export function readInvocation(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM invocations WHERE id = ?').get(id);
  return row && mapInvocation(row);
}

function readActiveSafePoints(db: DatabaseSync) {
  return db.prepare('SELECT * FROM safe_points WHERE active_line = 1 ORDER BY id').all().map(mapSafePoint);
}

function safePointSummary(row: RawRow) {
  return {
    id: String(row['id']), name: str(row['name']), kind: str(row['kind']) as 'stage' | 'cut' | 'adopted',
    generation: num(row['generation']), commitOid: str(row['commit_oid']), treeOid: str(row['tree_oid']),
    recordedAt: str(row['created_at']), activeLine: row['active_line'] === 1,
  };
}

function readLatestGates(db: DatabaseSync, stage: 4 | 5, generation: number, full: boolean) {
  // Keep the existing first-seen bucket order while selecting each bucket's latest fact.
  const rows = db.prepare(`SELECT ${full ? GATE_COLUMNS : PREVIEW_GATE_COLUMNS},
    recent.gate_count, json_array_length(gate_results.findings_json) AS finding_count
    FROM gate_results JOIN (
      SELECT MIN(rowid) AS first_row, MAX(rowid) AS last_row, COUNT(*) OVER () AS gate_count FROM gate_results
      WHERE stage = ? AND generation = ? GROUP BY scope_kind, scope_id, gate_name
      ORDER BY first_row DESC ${full ? '' : 'LIMIT 50'}
    ) recent ON recent.last_row = gate_results.rowid ORDER BY recent.first_row`)
    .all(stage, generation);
  return { latestGates: rows.map(row => ({ gate: mapGateResult(row), findingCount: num(row['finding_count']) })),
    latestGateCount: num(rows[0]?.['gate_count'] ?? 0) };
}

function countRounds(db: DatabaseSync, stage: 4 | 5) {
  return num(db.prepare(`SELECT COUNT(*) AS count FROM activity_spans WHERE stage = ? AND kind = ?`)
    .get(stage, `stage${stage}-round`)?.['count'] ?? 0);
}

export function readConvergence(db: DatabaseSync, marker: ReadRevision, stage: 4 | 5, page?: ReadPage, complete = false) {
  const layout = convergenceCursorScope(stage);
  const [before] = readCursor(page, marker, layout) ?? [];
  const roots = db.prepare(`SELECT span_id, rowid AS read_rowid FROM activity_spans WHERE stage = ? AND kind = ?
    ${before == null ? '' : 'AND rowid < ?'} ORDER BY rowid DESC ${page ? 'LIMIT ?' : ''}`)
    .all(stage, `stage${stage}-round`, ...(before == null ? [] : [before]), ...(page ? [page.limit + 1] : []));
  const selected = (page ? roots.slice(0, page.limit) : roots).reverse();
  const nextCursor = page && roots.length > page.limit && selected[0]
    ? writeCursor(marker, layout, [num(selected[0]['read_rowid'])]) : undefined;
  const roundOrdinals = new Map(selected.map(row => [str(row['span_id']),
    num(db.prepare(`SELECT COUNT(*) AS ordinal FROM activity_spans WHERE stage = ? AND kind = ? AND rowid <= ?`)
      .get(stage, `stage${stage}-round`, num(row['read_rowid']))?.['ordinal']),
  ]));
  const ids = JSON.stringify([...roundOrdinals.keys()]);
  const gateMetrics = new Map(db.prepare(`SELECT round_span_id, COUNT(*) AS gates,
    SUM(json_array_length(findings_json)) AS findings FROM gate_results
    WHERE stage = ? AND round_span_id IN (SELECT value FROM json_each(?)) GROUP BY round_span_id`)
    .all(stage, ids).map(row => [str(row['round_span_id']), { gates: num(row['gates']), findings: num(row['findings']) }]));
  const gateRows = page && !complete
    ? db.prepare(`WITH ranked AS (
        SELECT rowid AS gate_row, ROW_NUMBER() OVER (PARTITION BY round_span_id ORDER BY rowid DESC) AS position
        FROM gate_results WHERE stage = ? AND round_span_id IN (SELECT value FROM json_each(?))
      ) SELECT ${PREVIEW_GATE_COLUMNS}, json_array_length(gate_results.findings_json) AS finding_count
      FROM ranked r JOIN gate_results ON gate_results.rowid = r.gate_row WHERE r.position <= ? ORDER BY gate_results.rowid`)
      .all(stage, ids, ROUND_GATE_PREVIEW)
    : db.prepare(`SELECT ${GATE_COLUMNS}, json_array_length(findings_json) AS finding_count FROM gate_results
      WHERE stage = ? AND round_span_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`).all(stage, ids);
  const resolverCounts = new Map(db.prepare(`SELECT s.round_span_id, COUNT(*) AS count
    FROM activity_spans s JOIN invocations i USING(span_id) WHERE s.stage = ? AND i.stage = ? AND i.role = 'resolver'
    AND s.round_span_id IN (SELECT value FROM json_each(?)) GROUP BY s.round_span_id`)
    .all(stage, stage, ids).map(row => [str(row['round_span_id']), num(row['count'])]));
  return {
    roundOrdinals, nextCursor, gateMetrics, resolverCounts, totalRounds: countRounds(db, stage),
    generation: readMeta(db, marker)?.generation ?? 0,
    spans: db.prepare(`SELECT * FROM activity_spans WHERE stage = ?
      AND round_span_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`).all(stage, ids).map(mapSpan),
    invocations: db.prepare(`WITH candidates AS (
        SELECT i.rowid AS invocation_row, i.span_id, i.role, s.round_span_id FROM activity_spans s JOIN invocations i USING(span_id)
        WHERE s.stage = ? AND i.stage = ? AND s.round_span_id IN (SELECT value FROM json_each(?))
      ), selected AS (
        SELECT MAX(invocation_row) AS invocation_row FROM candidates GROUP BY span_id
        UNION SELECT MAX(invocation_row) FROM candidates WHERE role = 'resolver' GROUP BY round_span_id
      ) SELECT i.* FROM selected x JOIN invocations i ON i.rowid = x.invocation_row ORDER BY i.rowid`)
      .all(stage, stage, ids).map(mapInvocation),
    verifications: db.prepare(`SELECT * FROM verification_runs WHERE stage = ?
      AND round_span_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`).all(stage, ids).map(mapVerification),
    gateDetails: gateRows.map(row => ({ gate: mapGateResult(row), findingCount: num(row['finding_count']) })),
  };
}

export function readConvergenceSummary(db: DatabaseSync, marker: ReadRevision, stage: 4 | 5, generation: number,
  fullOverview = false, includeRounds = false) {
  const round = db.prepare(`SELECT *, rowid AS read_rowid FROM activity_spans
    WHERE generation = ? AND stage = ? AND kind = ? ORDER BY rowid DESC LIMIT 1`)
    .get(generation, stage, `stage${stage}-round`);
  const lifecycle = db.prepare(`SELECT * FROM activity_spans WHERE generation = ? AND stage = ?
    AND kind = 'stage' ORDER BY rowid DESC LIMIT 1`).get(generation, stage);
  const totalRounds = countRounds(db, stage);
  const finalizations = stage === 5 ? db.prepare(`SELECT *, COUNT(*) OVER () AS invocation_count FROM invocations
    WHERE stage = 5 AND generation = ? AND role IN ('doc-writer','e2e-tester')
    ORDER BY rowid DESC ${fullOverview ? '' : 'LIMIT 50'}`).all(generation).reverse() : [];
  return {
    ...(includeRounds ? readConvergence(db, marker, stage, undefined, true) : {
      spans: [], invocations: [], verifications: [], gateDetails: [], roundOrdinals: new Map<string, number>(),
      gateMetrics: new Map<string, { gates: number; findings: number }>(), resolverCounts: new Map<string, number>(),
      nextCursor: totalRounds > 0 ? writeCursor(marker, convergenceCursorScope(stage), [null]) : undefined,
      generation, totalRounds,
    }),
    lifecycle: lifecycle && mapSpan(lifecycle),
    lastRound: round && mapSpan(round),
    lastRoundOrdinal: round && num(db.prepare(`SELECT COUNT(*) AS ordinal FROM activity_spans
      WHERE stage = ? AND kind = ? AND rowid <= ?`).get(stage, `stage${stage}-round`, num(round['read_rowid']))?.['ordinal']),
    ...readLatestGates(db, stage, generation, fullOverview),
    finalizationInvocations: stage === 5 ? finalizations.map(mapInvocation) : undefined,
    finalizationInvocationCount: stage === 5 ? num(finalizations[0]?.['invocation_count'] ?? 0) : undefined,
  };
}

export function readBootstrap(db: DatabaseSync, marker: ReadControl, full = false) {
  const meta = readMeta(db, marker);
  const owner = readSession(db, marker.ownerSessionId);
  if (!meta) return { marker, owner, facts: undefined };
  const g = meta.generation;
  const pending = db.prepare(`SELECT * FROM invocations WHERE generation = ? AND status = 'pending'
    ORDER BY rowid DESC LIMIT 32`).all(g).reverse().map(mapInvocation);
  const pendingCount = num(db.prepare(`SELECT COUNT(*) AS count FROM invocations
    WHERE generation = ? AND status = 'pending'`).get(g)?.['count']);
  const safePoints = db.prepare(`SELECT id, name, kind, generation, commit_oid, tree_oid, created_at, active_line
    FROM safe_points ORDER BY id DESC ${full ? '' : 'LIMIT 50'}`).all().reverse().map(safePointSummary);
  const sessions = sessionPage(db, full ? undefined : { limit: 20 });
  return { marker, owner, facts: {
    meta,
    ...readPlan(db),
    units: listUnitRows(db),
    tasks: listTaskRows(db),
    attempts: db.prepare(`SELECT a.* FROM attempts a WHERE a.rowid IN (
      SELECT MAX(rowid) FROM attempts WHERE generation = ? GROUP BY task_id) ORDER BY a.rowid`).all(g).map(mapAttempt),
    attemptCounts: new Map(db.prepare(`SELECT task_id, COUNT(*) AS count FROM attempts WHERE generation = ? GROUP BY task_id`)
      .all(g).map(row => [str(row['task_id']), num(row['count'])])),
    safePoints,
    ...sessions,
    sessionTotals: readSessionTotals(db),
    stageActivity: readStageActivity(db, g),
    stageLabel: optStr(db.prepare(`SELECT label FROM activity_spans WHERE stage = ? AND kind = 'stage'
      ORDER BY rowid DESC LIMIT 1`).get(marker.currentStage ?? 0)?.['label']),
    cost: readCostRollup(db, false),
    cumulativeMerge: getCumulativeMergeMetricsRow(db),
    spans: db.prepare(`SELECT * FROM activity_spans WHERE rowid IN (SELECT MAX(rowid) FROM activity_spans
      WHERE generation = ? AND ((kind = 'task' AND task_id IS NOT NULL)
        OR (kind IN ('spine','integrate') AND unit_id IS NOT NULL))
      GROUP BY kind, CASE WHEN kind = 'task' THEN task_id ELSE unit_id END) ORDER BY rowid`).all(g).map(mapSpan),
    nodeInvocations: readNodeInvocations(db, g),
    nodeDurations: db.prepare(`SELECT kind, CASE WHEN kind = 'unit' THEN unit_id ELSE task_id END AS key,
      SUM(duration_ms) AS duration_ms FROM activity_spans WHERE generation = ? AND duration_ms IS NOT NULL
      AND ((kind = 'unit' AND unit_id IS NOT NULL) OR (kind = 'task' AND task_id IS NOT NULL))
      GROUP BY kind, key`).all(g)
      .map(row => ({ kind: str(row['kind']), key: str(row['key']), durationMs: num(row['duration_ms']) })),
    nodeGateActivity: readUnitGateActivity(db, g),
    openObligationCounts: readOpenObligations(db),
    openObligationItems: full ? listObligationRows(db).filter(row => row.status === 'open' || row.status === 'unverified') : undefined,
    pending, pendingCount,
    stage4: readConvergenceSummary(db, marker, 4, g, full, full),
    stage5: readConvergenceSummary(db, marker, 5, g, full, full),
  } };
}

export function readConvergenceOverview(db: DatabaseSync, marker: ReadControl, stage: 4 | 5) {
  const meta = readMeta(db, marker);
  return meta && {
    generation: meta.generation,
    summary: readConvergenceSummary(db, marker, stage, meta.generation, true),
    cost: readCostRollup(db, false),
    open: readOpenObligations(db),
  };
}

function readNodeInvocations(db: DatabaseSync, generation: number) {
  const columns = `COUNT(*) AS invocations, COALESCE(SUM(duration_ms), 0) AS duration_ms,
    COALESCE(SUM(round(cost_usd * 1000000)), 0) / 1000000 AS cost`;
  const metric = (row: RawRow) => ({
    key: str(row['key']), invocations: num(row['invocations']), computeMs: num(row['duration_ms']), costUsd: num(row['cost']),
  });
  return {
    units: db.prepare(`SELECT unit_id AS key, ${columns} FROM invocations WHERE generation = ?
      AND unit_id IS NOT NULL GROUP BY unit_id`).all(generation).map(metric),
    tasks: db.prepare(`SELECT key, ${columns} FROM (
      SELECT COALESCE(i.task_id, s.kind || ':' || s.unit_id) AS key, i.duration_ms, i.cost_usd
      FROM invocations i LEFT JOIN activity_spans s ON s.span_id = i.span_id AND s.kind IN ('spine','integrate')
      WHERE i.generation = ?
    ) WHERE key IS NOT NULL GROUP BY key`).all(generation).map(metric),
  };
}

function readUnitGateActivity(db: DatabaseSync, generation: number, unitIds?: string) {
  return db.prepare(`SELECT unit_id, SUM(duration_ms) AS duration_ms FROM (
    SELECT CASE WHEN g.scope_kind IN ('unit','spine','integrate') THEN g.scope_id ELSE t.unit_id END AS unit_id, g.duration_ms
    FROM gate_results g LEFT JOIN tasks t ON g.scope_kind = 'task' AND t.task_id = g.scope_id
    WHERE g.generation = ? AND g.scope_kind IN ('unit','task','spine','integrate')
    ) WHERE unit_id IS NOT NULL ${unitIds === undefined ? '' : 'AND unit_id IN (SELECT value FROM json_each(?))'} GROUP BY unit_id`)
    .all(generation, ...(unitIds === undefined ? [] : [unitIds]))
    .map(row => ({ unitId: str(row['unit_id']), durationMs: num(row['duration_ms']) }));
}

function paginationRows(db: DatabaseSync, table: string, page: ReadPage | undefined, before?: number | null, columns = '*') {
  const raw = boundedRows(db, table, where([]), page?.limit, before, undefined, columns);
  const items = (page ? raw.slice(0, page.limit) : raw).reverse();
  return { items, key: page && raw.length > page.limit ? num(items[0]?.['read_rowid']) : null };
}

function sessionPage(db: DatabaseSync, page: ReadPage | undefined, before?: number | null) {
  const { items, key } = paginationRows(db, 'run_sessions', page, before);
  const sessions = items.map(mapSession);
  const first = items[0]?.['read_rowid'];
  const indexOffset = first === undefined ? 0
    : num(db.prepare('SELECT COUNT(*) AS count FROM run_sessions WHERE rowid < ?').get(num(first))?.['count']);
  const precedingSessions = new Map((indexOffset === 0 ? [] : db.prepare(`SELECT p.session_id, p.ended_at,
      (SELECT COUNT(*) FROM run_sessions r WHERE r.rowid <= p.rowid) AS session_index
    FROM run_sessions p WHERE p.rowid < ? AND p.session_id IN (SELECT value FROM json_each(?))`)
    .all(num(first), JSON.stringify(sessions.flatMap(row => row.previousSessionId ? [row.previousSessionId] : []))))
    .map(row => [str(row['session_id']), { endedAt: optStr(row['ended_at']), index: num(row['session_index']) }] as const));
  return {
    sessions, indexOffset, precedingSessions, key,
    sessionActivity: readSessionActivity(db, sessions.map(row => row.sessionId)),
  };
}

export function readTimelineSpans(db: DatabaseSync, marker: ReadRevision, unitId: string, page: ReadPage) {
  const layout = timelineSpanCursorScope(unitId);
  const [after] = readCursor(page, marker, layout) ?? [];
  const rows = db.prepare(`SELECT rowid AS read_rowid, * FROM activity_spans WHERE unit_id = ?
    ${after === undefined ? '' : 'AND rowid > ?'} ORDER BY rowid LIMIT ?`)
    .all(unitId, ...(after === undefined ? [] : [after]), page.limit + 1);
  return {
    unitId, spans: rows.slice(0, page.limit).map(mapSpan),
    nextCursor: rows.length > page.limit ? writeCursor(marker, layout, [num(rows[page.limit - 1]?.['read_rowid'])]) : undefined,
  };
}

export function readTimeline(db: DatabaseSync, marker: ReadControl, page?: ReadPage, complete = false) {
  const [after, beforeSession] = readCursor(page, marker, timelineCursorScope) ?? [];
  const meta = readMeta(db, marker);
  if (!meta) return { marker, owner: readSession(db, marker.ownerSessionId), facts: undefined };
  const g = meta.generation;
  const { plan, proposedUnits } = readPlan(db);
  const rows = after === null ? [] : db.prepare(`SELECT * FROM units ${after === undefined ? '' : 'WHERE unit_id > ?'}
    ORDER BY unit_id ${page ? 'LIMIT ?' : ''}`).all(...(after === undefined ? [] : [after]), ...(page ? [page.limit + 1] : []));
  const bindings = new Map((plan?.units ?? proposedUnits)?.map(binding => [binding.id, binding]));
  const units = after === null ? [] : !plan && !db.prepare('SELECT 1 FROM units LIMIT 1').get()
    ? (proposedUnits ?? []).map(unit => ({ unitId: unit.id, name: unit.name, status: 'pending', certStatus: undefined }))
      .sort((a, b) => Buffer.compare(Buffer.from(a.unitId), Buffer.from(b.unitId)))
      .filter(unit => typeof after !== 'string' || Buffer.compare(Buffer.from(unit.unitId), Buffer.from(after)) > 0)
    : rows.map(mapUnit).map(unit => ({
      unitId: unit.unitId, name: bindings.get(unit.unitId)?.name ?? unit.packageName ?? unit.unitId,
      status: unit.status, certStatus: unit.cert?.status,
    }));
  const selected = page ? units.slice(0, page.limit) : units;
  const selectedSessions = sessionPage(db, page, beforeSession as number | null | undefined);
  const sessionTotals = readSessionTotals(db);
  const unitKey = page && units.length > page.limit ? selected.at(-1)?.unitId ?? null : null;
  const ids = JSON.stringify(selected.map(unit => unit.unitId));
  const activity = db.prepare(`SELECT unit_id, COUNT(*) AS count, COALESCE(SUM(duration_ms), 0) AS duration_ms,
      COALESCE(SUM(cost_usd), 0) AS cost
    FROM invocations WHERE generation = ? AND unit_id IN (SELECT value FROM json_each(?)) GROUP BY unit_id`)
    .all(g, ids).map(row => [str(row['unit_id']), {
      invocations: num(row['count']), computeMs: num(row['duration_ms']), costUsd: num(row['cost']),
    }] as const);
  const spanActivity = db.prepare(`SELECT unit_id, COUNT(*) AS count,
    COALESCE(SUM(CASE WHEN kind = 'unit' AND generation = ? THEN duration_ms END), 0) AS unit_duration_ms
    FROM activity_spans WHERE unit_id IN (SELECT value FROM json_each(?)) GROUP BY unit_id`)
    .all(g, ids).map(row => [str(row['unit_id']), {
      count: num(row['count']), activeWallMs: num(row['unit_duration_ms']),
    }] as const);
  return { marker, facts: {
    meta, units: selected,
    spans: page ? selected.map(unit => readTimelineSpans(db, marker, unit.unitId, { limit: complete ? 25 : 200 }))
      : selected.map(unit => ({ unitId: unit.unitId,
        spans: db.prepare('SELECT * FROM activity_spans WHERE unit_id = ? ORDER BY rowid').all(unit.unitId).map(mapSpan),
        nextCursor: undefined })),
    spanActivity: new Map(spanActivity),
    invocationActivity: new Map(activity),
    nodeGateActivity: new Map(readUnitGateActivity(db, g, ids).map(gate => [gate.unitId, gate.durationMs])),
    nextCursor: unitKey !== null || selectedSessions.key !== null
      ? writeCursor(marker, timelineCursorScope, [unitKey, selectedSessions.key]) : undefined,
    ...selectedSessions,
    totals: { units: plan || db.prepare('SELECT 1 FROM units LIMIT 1').get()
      ? num(db.prepare('SELECT COUNT(*) AS count FROM units').get()?.['count'] ?? 0) : bindings.size,
      sessions: sessionTotals.sessionCount },
    sessionTotals,
    stageActivity: readStageActivity(db, g),
    cost: readCostRollup(db, true),
  } };
}

export function readHistory(db: DatabaseSync, marker: ReadControl, page?: ReadPage) {
  const after = readCursor(page, marker, historyCursorScope);
  const meta = readMeta(db, marker);
  if (!meta) return { marker, owner: readSession(db, marker.ownerSessionId), facts: undefined };
  const rows = after?.[0] === null ? [] : db.prepare(`SELECT * FROM invocations ${after === undefined ? '' : 'WHERE (created_at,id) < (?,?)'}
    ORDER BY created_at DESC, id DESC ${page ? 'LIMIT ?' : ''}`)
    .all(...(after?.slice(0, 2) ?? []), ...(page ? [page.limit + 1] : []));
  const selected = page ? rows.slice(0, page.limit) : rows;
  const last = selected.at(-1);
  const failures = after?.[2] === null ? [] : db.prepare(`WITH failures AS (
    SELECT 'task' AS kind, attempt_id AS id, COALESCE(ended_at, created_at) AS time, a.generation, 3 AS stage,
      t.unit_id, a.task_id, 'Task ' || a.task_id || ' attempt failed' AS title,
      json_extract(a.diagnostic_json, '$.summary') AS detail
      FROM attempts a LEFT JOIN tasks t USING(task_id) WHERE a.status = 'failed'
    UNION ALL
    SELECT 'gate', id, created_at, generation, stage,
      CASE WHEN scope_kind = 'unit' THEN scope_id END, CASE WHEN scope_kind = 'task' THEN scope_id END,
      'Gate ' || gate_name || ' failed (' || json_array_length(findings_json) || ' finding'
        || CASE WHEN json_array_length(findings_json) = 1 THEN ')' ELSE 's)' END,
      json_extract(findings_json, '$[0].message') FROM gate_results WHERE passed = 0
    UNION ALL
    SELECT 'invocation', id, created_at, generation, stage, unit_id, task_id,
      role || ' attempt #' || attempt || ' ' || status, error FROM invocations WHERE status IN ('failed','cancelled')
  ) SELECT * FROM failures ${after === undefined ? '' : 'WHERE time < ? OR (time = ? AND (id,kind) > (?,?))'}
    ORDER BY time DESC, id ASC, kind ASC ${page ? 'LIMIT ?' : ''}`)
    .all(...(after ? [after[2] ?? null, after[2] ?? null, after[3] ?? null, after[4] ?? null] : []), ...(page ? [page.limit + 1] : []));
  const selectedFailures = page ? failures.slice(0, page.limit) : failures;
  const lastFailure = selectedFailures.at(-1);
  const moreInvocations = page && rows.length > page.limit && last;
  const moreFailures = page && failures.length > page.limit && lastFailure;
  const rowKey = (index: number) => after?.[index] as number | null | undefined;
  const sessions = sessionPage(db, page, rowKey(5));
  const safePoints = paginationRows(db, 'safe_points', page, rowKey(6), 'id,name,kind,generation,commit_oid,tree_oid,created_at,active_line');
  const recoveries = paginationRows(db, 'recovery_intents', page, rowKey(7), 'data_json');
  const generations = paginationRows(db, 'generation_changes', page, rowKey(8));
  const obligationAfter = after?.[9];
  const obligationRows = obligationAfter === null ? [] : db.prepare(`SELECT * FROM obligations
    ${obligationAfter === undefined ? '' : 'WHERE obligation_id > ?'} ORDER BY obligation_id ${page ? 'LIMIT ?' : ''}`)
    .all(...(obligationAfter === undefined ? [] : [obligationAfter]), ...(page ? [page.limit + 1] : []));
  const obligationItems = page ? obligationRows.slice(0, page.limit) : obligationRows;
  const obligationKey = page && obligationRows.length > page.limit ? str(obligationItems.at(-1)?.['obligation_id']) : null;
  const rowKeys = [sessions.key, safePoints.key, recoveries.key, generations.key, obligationKey];
  return { marker, facts: {
    meta,
    invocations: selected.map(mapInvocation),
    nextCursor: moreInvocations || moreFailures || rowKeys.some(key => key !== null) ? writeCursor(marker, historyCursorScope, [
      moreInvocations ? str(last['created_at']) : null, moreInvocations ? str(last['id']) : null,
      moreFailures ? str(lastFailure['time']) : null, moreFailures ? str(lastFailure['id']) : null,
      moreFailures ? str(lastFailure['kind']) : null, ...rowKeys,
    ]) : undefined,
    ...sessions,
    safePoints: safePoints.items.map(safePointSummary),
    recoveries: recoveries.items.map(row =>
      parseJsonWithSchema(str(row['data_json']), RecoveryIntentSchema, 'recovery_intents.data_json')),
    generations: generations.items.map(row => ({
      generation: num(row['generation']), previousGeneration: num(row['previous_generation']),
      sessionId: optStr(row['session_id']), recoveryId: optStr(row['recovery_id']), reason: optStr(row['reason']),
      targetCommit: str(row['target_commit']), recordedAt: str(row['recorded_at']),
    })),
    obligations: { items: obligationItems.map(mapObligation), counts: readObligationCounts(db) },
    totals: { ...readHistoryCounts(db),
      sessions: num(db.prepare('SELECT COUNT(*) AS count FROM run_sessions').get()?.['count'] ?? 0) },
    failures: selectedFailures.map(row => ({
      kind: str(row['kind']) as 'task' | 'gate' | 'invocation', id: str(row['id']), timestamp: str(row['time']),
      generation: num(row['generation']), stage: optNum(row['stage']), unitId: optStr(row['unit_id']),
      taskId: optStr(row['task_id']), title: str(row['title']),
      detail: typeof row['detail'] === 'string' ? row['detail'] : undefined,
    })),
  } };
}

export interface InspectionScope {
  readonly invocations?: ListInvocationsFilter;
  readonly attempts?: ListAttemptsFilter;
  readonly gates?: ListGateResultsFilter;
  readonly spans?: ListSpansFilter;
}

function invocationWhere(scope: ListInvocationsFilter, generation?: number) {
  return where([['generation', generation], ['stage', scope.stage], ['unit_id', scope.unitId],
    ['task_id', scope.taskId], ['session_id', scope.sessionId], ['span_id', scope.spanId]]);
}

function spanWhere(scope: ListSpansFilter, generation?: number) {
  return where([['generation', generation], ['stage', scope.stage], ['unit_id', scope.unitId], ['task_id', scope.taskId],
    ['session_id', scope.sessionId], ['kind', scope.kind], ['span_id', scope.spanId]]);
}

function gateWhere(scope: ListGateResultsFilter, generation?: number) {
  return where([['generation', generation], ['stage', scope.stage], ['unit_id', scope.unitId], ['session_id', scope.sessionId],
    ['span_id', scope.spanId], ['scope_kind', scope.scopeKind], ['scope_id', scope.scopeId], ['tree_oid', scope.treeOid]]);
}

export function readInspector(
  db: DatabaseSync, marker: ReadControl, kind: string, id: string, scope: InspectionScope,
  includePriorGenerations: boolean, selectedId?: string, page?: ReadPage, complete = false,
) {
  const layout = inspectorCursorScope(kind, id, includePriorGenerations);
  const keys = readCursor(page, marker, layout) as readonly (number | null)[] | undefined;
  const meta = readMeta(db, marker);
  if (!meta) return undefined;
  const current = meta.generation;
  const generation = includePriorGenerations ? undefined : current;
  const matchedInvocation = kind === 'invocation' ? readInvocation(db, id) : undefined;
  const invocation = generation === undefined || matchedInvocation?.generation === generation ? matchedInvocation : undefined;
  const pointRow = kind === 'safe-point' && /^[1-9]\d*$/.test(id)
    ? db.prepare('SELECT * FROM safe_points WHERE id = ?').get(id) : undefined;
  const point = pointRow ? mapSafePoint(pointRow) : undefined;
  const roundRow = kind === 'round' ? db.prepare(`SELECT * FROM activity_spans WHERE span_id = ?
    AND round_span_id = span_id AND ((stage = 4 AND kind = 'stage4-round') OR (stage = 5 AND kind = 'stage5-round'))`).get(id) : undefined;
  const round = roundRow && mapSpan(roundRow);
  const limit = page?.limit;
  const findingAfter = keys?.[0] ?? 0;
  const directGate = kind === 'gate' ? db.prepare(`SELECT ${limit === undefined ? GATE_COLUMNS : `${GATE_IDENTITY_COLUMNS},
    (SELECT json_group_array(json(value)) FROM (SELECT value FROM json_each(gate_results.findings_json)
      WHERE key >= ? ORDER BY key LIMIT ?)) AS findings_json`},
    json_array_length(gate_results.findings_json) AS finding_count
    FROM gate_results WHERE id = ? AND (? IS NULL OR generation = ?)`)
    .get(...(limit === undefined ? [] : [findingAfter, limit]), id, generation ?? null, generation ?? null) : undefined;
  const invFilter = scope.invocations ? invocationWhere(scope.invocations, generation) : undefined;
  const lifecycle = scope.invocations?.lifecycle
    ? spanWhere({ unitId: scope.invocations.lifecycle.unitId, kind: scope.invocations.lifecycle.kind }, generation) : undefined;
  const roundSpans = round && where([['round_span_id', round.spanId], ['generation', generation]]);
  const invocationSpans = roundSpans ?? lifecycle;
  const invWhere = invocationSpans ? { sql: 'WHERE 1', values: invocationSpans.values } : invFilter;
  const invAnchor = invocationSpans && `span_id IN (SELECT span_id FROM activity_spans ${invocationSpans.sql})`;
  const rawInv = invWhere ? boundedRows(db, 'invocations', invWhere, limit, keys?.[0], invAnchor) : [];
  const rawAttempts = scope.attempts ? boundedRows(db, 'attempts', where([
    ['generation', generation], ['task_id', scope.attempts.taskId], ['unit_id', scope.attempts.unitId], ['session_id', scope.attempts.sessionId],
  ]), limit, keys?.[1]) : [];
  const gateFilter = roundSpans ?? (point ? (generation === undefined || point.generation === generation
    ? gateWhere({ treeOid: point.treeOid }, point.generation) : undefined)
    : scope.gates && gateWhere(scope.gates, generation));
  const spanFilter = roundSpans ?? (scope.spans && spanWhere(scope.spans, generation));
  const gateColumns = `${limit === undefined || complete ? GATE_COLUMNS : PREVIEW_GATE_COLUMNS},
    json_array_length(gate_results.findings_json) AS finding_count`;
  const rawGates = gateFilter ? boundedRows(db, 'gate_results', gateFilter, limit, keys?.[2], undefined, gateColumns) : [];
  const rawSpans = spanFilter ? boundedRows(db, 'activity_spans', spanFilter, limit, keys?.[3]) : [];
  const trim = (rows: readonly RawRow[]) => limit === undefined ? rows : rows.slice(0, limit);
  const next = limit === undefined ? [] : [rawInv, rawAttempts, rawGates, rawSpans]
    .map(rows => rows.length > limit ? num(rows[limit - 1]?.['read_rowid']) : null);
  const invocations = invocation ? [invocation] : trim(rawInv).map(mapInvocation);
  const selected = selectedId ?? (kind === 'invocation' ? id : invocations[0]?.id);
  const selectedRow = selected === undefined || invWhere === undefined ? undefined
    : db.prepare(`SELECT transcript_path FROM invocations ${invWhere.sql} ${invAnchor ? `AND (${invAnchor})` : ''} AND id = ?`)
      .get(...invWhere.values, selected);
  const directSpan = invocation?.spanId === undefined ? undefined
    : db.prepare('SELECT * FROM activity_spans WHERE span_id = ?').get(invocation.spanId);
  const { plan, proposedUnits } = kind === 'unit' || kind === 'task' ? readPlan(db) : {};
  const task = kind === 'task' ? getTaskRow(db, id) : undefined;
  const unit = kind === 'unit' ? getUnitRow(db, id) : undefined;
  const latestFilter = kind === 'task' && scope.spans ? { ...scope.spans, kind: task ? 'task' : scope.spans.kind }
    : kind === 'stage' ? { stage: scope.spans?.stage, kind: 'stage' } : undefined;
  const latestFilterSql = latestFilter && spanWhere(latestFilter, current);
  const latest = latestFilterSql && db.prepare(`SELECT * FROM activity_spans ${latestFilterSql.sql} ORDER BY rowid DESC LIMIT 1`)
    .get(...latestFilterSql.values);
  const stage5 = kind === 'stage' && scope.spans?.stage === 5;
  const safePoints = stage5 ? readActiveSafePoints(db) : [];
  const finalTreeOid = (safePoints.find(row => row.name === 'final') ?? safePoints.find(row => row.name === 'verified'))?.treeOid ?? '';
  return {
    meta, invocation, point, round, unit, task, latest: latest && mapSpan(latest), plan, proposedUnits,
    session: kind === 'session' ? readSession(db, id) : undefined,
    tasks: kind === 'unit' ? listTaskRows(db, { unitId: id }) : [],
    obligations: stage5 ? listObligationRows(db) : kind === 'unit' ? listObligationRows(db, { unitId: id }) : [],
    certificates: stage5 ? listUnitRows(db).flatMap(unit => unit.cert ? [unit.cert] : []) : [],
    historicalUnitEvidence: stage5 ? readHistoricalUnitEvidence(db) : undefined, finalTreeOid,
    unitBreakdown: kind === 'unit' ? readUnitBreakdown(db, id, generation) : [],
    verificationProfileId: stage5 ? readSession(db, marker.ownerSessionId)?.configuration?.verificationProfileId : undefined,
    effectiveGates: !finalTreeOid ? [] : getVerificationSourceGenerationsOp(db, current, finalTreeOid).flatMap(source =>
      db.prepare(`SELECT ${GATE_COLUMNS} FROM gate_results WHERE generation = ? AND tree_oid = ?
        ${source === current ? '' : 'AND passed = 1'} ORDER BY rowid`).all(source, finalTreeOid).map(mapGateResult)),
    invocations, selected,
    locator: invocation?.id === selected ? invocation?.transcriptPath : optStr(selectedRow?.['transcript_path']),
    attempts: trim(rawAttempts).map(mapAttempt),
    gates: (directGate ? [directGate] : trim(rawGates)).map(row => ({
      ...mapGateResult(row), findingCount: num(row['finding_count']),
    })),
    spans: directSpan ? [mapSpan(directSpan)] : trim(rawSpans).map(mapSpan),
    nextCursor: directGate && limit !== undefined && findingAfter + limit < num(directGate['finding_count'])
      ? writeCursor(marker, layout, [findingAfter + limit])
      : next.some(key => key !== null) ? writeCursor(marker, layout, next) : undefined,
  };
}
