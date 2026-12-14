/**
 * Read-only Stage 4 ("Finalize & Certify") progress reconciliation from
 * `<stateDir>/run.db` and active agent metadata under `<stateDir>/logs/agents/`.
 *
 * Designed to work live against already-running migrations even when
 * `progress.json` still reports Stage 3, with strictly read-only SQLite access
 * and bounded payload sizes for `/api/snapshot` and SSE streaming.
 *
 * @module observability/stage4-progress
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import { fileExists } from '../util/fs.js';
import type {
  ProgressSnapshot,
  RunProcessStatus,
  SafePointSummary,
  Stage4FindingExcerpt,
  Stage4GateStatus,
  Stage4InvocationSummary,
  Stage4ObligationBucket,
  Stage4OpenObligationsSummary,
  Stage4PhaseStatus,
  Stage4ProgressView,
  Stage4RoundView,
} from './progress.js';

export const STAGE4_LABEL = 'Stage 4: Finalize & Certify';

const MAX_FINDINGS_PER_GATE = 5;
const MAX_FINDING_MESSAGE_CHARS = 300;
const MAX_ERROR_CHARS = 300;
const ROUND_CLUSTER_WINDOW_MS = 15_000;
const MAX_RECENT_META_FILES = 8;

type RawRow = Record<string, unknown>;

interface MutableRound {
  readonly scopeId: string;
  readonly treeOid: string;
  readonly startedAt: string;
  lastGateAt: string;
  readonly gates: Stage4GateStatus[];
  readonly gateNames: Set<string>;
  resolver?: Stage4InvocationSummary;
}

export interface LoadStage4ProgressOptions {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePoints: readonly SafePointSummary[];
  readonly maxStage4Rounds?: number;
}

export interface ReconcileStage4Options {
  readonly stateDir: string;
  readonly dbPath?: string;
  readonly maxStage4Rounds?: number;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function cleanAndTruncate(text: string, maxChars: number): string {
  const cleaned = stripVTControlCharacters(text).replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function parseStage4Findings(rawJson: unknown): {
  readonly findingCount: number;
  readonly findings: readonly Stage4FindingExcerpt[];
} {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    return { findingCount: 0, findings: [] };
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return { findingCount: 0, findings: [] };
    const findings: Stage4FindingExcerpt[] = [];
    for (const item of parsed.slice(0, MAX_FINDINGS_PER_GATE)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const filePath = asOptionalString(rec['filePath']);
      const line = typeof rec['line'] === 'number' && Number.isFinite(rec['line'])
        ? rec['line']
        : undefined;
      findings.push({
        id: asString(rec['id']) || 'finding',
        severity: asString(rec['severity']) || 'error',
        category: asString(rec['category']) || 'verification',
        message: cleanAndTruncate(asString(rec['message']), MAX_FINDING_MESSAGE_CHARS),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(line !== undefined ? { line } : {}),
      });
    }
    return { findingCount: parsed.length, findings };
  } catch {
    return { findingCount: 0, findings: [] };
  }
}

function isAuditGateName(gateName: string): boolean {
  return gateName === 'cross-unit-audit' || gateName.endsWith('-cross-unit-audit');
}

function canonicalGateRank(gateName: string): number {
  if (gateName === 'verified-build' || gateName.endsWith('-build')) return 0;
  if (gateName === 'verified-lint' || gateName.endsWith('-lint')) return 1;
  if (gateName === 'verified-test' || gateName.endsWith('-test')) return 2;
  if (gateName === 'oracle-verify' || gateName.includes('oracle')) return 3;
  if (isAuditGateName(gateName)) return 4;
  return 5;
}

function isStage4MetaStage(rawStage: unknown): boolean {
  return rawStage === 4 || rawStage === '4' || rawStage === 'stage4';
}

function mapInvocationStatus(raw: string): Stage4InvocationSummary['status'] {
  if (raw === 'ok' || raw === 'failed' || raw === 'cancelled' || raw === 'running') {
    return raw;
  }
  return 'failed';
}

/**
 * Inspect only the newest agent `.meta.json` files under `<stateDir>/logs/agents/`
 * so detecting an in-flight Stage 4 invocation stays O(1) in JSON reads even on
 * large runs with hundreds of historical Stage 3 invocations.
 */
async function findActiveStage4Meta(
  stateDir: string,
  completedIds: ReadonlySet<string>,
): Promise<Stage4InvocationSummary | undefined> {
  const agentsDir = join(resolve(stateDir), 'logs', 'agents');
  let names: string[];
  try {
    names = (await readdir(agentsDir)).filter((f) => f.endsWith('.meta.json'));
  } catch {
    return undefined;
  }
  if (names.length === 0) return undefined;

  const statEntries = await Promise.all(
    names.map(async (name) => {
      const fullPath = join(agentsDir, name);
      try {
        const st = await stat(fullPath);
        return { fullPath, mtimeMs: st.mtimeMs };
      } catch {
        return undefined;
      }
    }),
  );

  const newest = statEntries
    .filter((entry): entry is { fullPath: string; mtimeMs: number } => entry !== undefined)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_RECENT_META_FILES);

  for (const item of newest) {
    try {
      const meta = JSON.parse(await readFile(item.fullPath, 'utf-8')) as Record<string, unknown>;
      const id = asOptionalString(meta['id']);
      if (meta['status'] !== 'running') continue;
      if (!isStage4MetaStage(meta['stage'])) continue;
      if (id && completedIds.has(id)) continue;
      const startedAt = asOptionalString(meta['startedAt']) ?? new Date(item.mtimeMs).toISOString();
      const model = asOptionalString(meta['model']);
      return {
        ...(id !== undefined ? { id } : {}),
        role: asString(meta['role']) || 'resolver',
        attempt: Math.max(1, asNumber(meta['attempt']) || 1),
        status: 'running',
        ...(model !== undefined ? { model } : {}),
        startedAt,
        createdAt: startedAt,
      };
    } catch {
      // Skip partially written or unreadable metadata file
    }
  }
  return undefined;
}

function groupGatesIntoRounds(gates: readonly Stage4GateStatus[]): MutableRound[] {
  const rounds: MutableRound[] = [];

  for (const gate of gates) {
    const current = rounds[rounds.length - 1];
    const gateMs = Date.parse(gate.createdAt);
    const prevMs = current ? Date.parse(current.lastGateAt) : Number.NaN;
    const withinWindow =
      Number.isFinite(gateMs)
      && Number.isFinite(prevMs)
      && Math.abs(gateMs - prevMs) <= ROUND_CLUSTER_WINDOW_MS;

    const canMergeIntoCurrent =
      current !== undefined
      && current.treeOid === gate.treeOid
      && current.scopeId === gate.scopeId
      && !current.gateNames.has(gate.gateName)
      && (withinWindow || isAuditGateName(gate.gateName));

    if (canMergeIntoCurrent) {
      current.gates.push(gate);
      current.gateNames.add(gate.gateName);
      if (gate.createdAt > current.lastGateAt) {
        current.lastGateAt = gate.createdAt;
      }
    } else {
      rounds.push({
        scopeId: gate.scopeId,
        treeOid: gate.treeOid,
        startedAt: gate.createdAt,
        lastGateAt: gate.createdAt,
        gates: [gate],
        gateNames: new Set([gate.gateName]),
      });
    }
  }

  for (const round of rounds) {
    round.gates.sort(
      (a, b) => canonicalGateRank(a.gateName) - canonicalGateRank(b.gateName) || a.gateName.localeCompare(b.gateName),
    );
  }

  return rounds;
}

function pairResolversWithRounds(
  rounds: MutableRound[],
  completedResolvers: readonly Stage4InvocationSummary[],
): void {
  if (rounds.length === 0 || completedResolvers.length === 0) return;

  for (const inv of completedResolvers) {
    const invTs = inv.createdAt;
    let matchedIdx = -1;
    for (let i = 0; i < rounds.length; i += 1) {
      const round = rounds[i]!;
      const nextRound = rounds[i + 1];
      if (round.startedAt <= invTs && (!nextRound || invTs <= nextRound.startedAt)) {
        matchedIdx = i;
      }
    }
    if (matchedIdx < 0) continue;
    if (!rounds[matchedIdx]!.resolver) {
      rounds[matchedIdx]!.resolver = inv;
    } else {
      // If multiple resolvers ran after the same verification round, keep the latest
      rounds[matchedIdx]!.resolver = inv;
    }
  }
}

function buildLatestGates(rounds: readonly MutableRound[]): readonly Stage4GateStatus[] {
  if (rounds.length === 0) return [];
  const latestRound = rounds[rounds.length - 1]!;
  const byName = new Map<string, Stage4GateStatus>();
  for (const gate of latestRound.gates) {
    byName.set(gate.gateName, gate);
  }
  // Surface the most recent cross-unit audit result on the same tree if it ran in a separate entry
  for (let i = rounds.length - 2; i >= 0; i -= 1) {
    const r = rounds[i]!;
    if (r.treeOid !== latestRound.treeOid) break;
    for (const gate of r.gates) {
      if (isAuditGateName(gate.gateName) && !byName.has(gate.gateName)) {
        byName.set(gate.gateName, gate);
      }
    }
  }
  return [...byName.values()].sort(
    (a, b) => canonicalGateRank(a.gateName) - canonicalGateRank(b.gateName) || a.gateName.localeCompare(b.gateName),
  );
}

function queryOpenObligations(db: DatabaseSync): Stage4OpenObligationsSummary {
  const rows = db
    .prepare(
      `SELECT COALESCE(unit_id, 'workspace') AS unit_key, kind, COUNT(*) AS cnt
       FROM obligations
       WHERE status = 'open'
       GROUP BY unit_key, kind
       ORDER BY cnt DESC, unit_key ASC, kind ASC`,
    )
    .all() as RawRow[];

  let total = 0;
  const byKind: Record<string, number> = {};
  const unitMap = new Map<string, { count: number; byKind: Record<string, number> }>();

  for (const row of rows) {
    const unitId = asString(row['unit_key']) || 'workspace';
    const kind = asString(row['kind']) || 'unknown';
    const count = asNumber(row['cnt']);
    if (count <= 0) continue;
    total += count;
    byKind[kind] = (byKind[kind] ?? 0) + count;
    const bucket = unitMap.get(unitId) ?? { count: 0, byKind: {} };
    bucket.count += count;
    bucket.byKind[kind] = (bucket.byKind[kind] ?? 0) + count;
    unitMap.set(unitId, bucket);
  }

  const byUnit: Stage4ObligationBucket[] = [...unitMap.entries()]
    .map(([unitId, data]) => ({
      unitId,
      count: data.count,
      byKind: data.byKind,
    }))
    .sort((a, b) => b.count - a.count || a.unitId.localeCompare(b.unitId));

  return { total, byUnit, byKind };
}

function resolveStage4Status(params: {
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly rounds: readonly Stage4RoundView[];
  readonly latestGates: readonly Stage4GateStatus[];
  readonly activeInvocation?: Stage4InvocationSummary;
}): Stage4PhaseStatus {
  const { runStatus, safePointNames, rounds, latestGates, activeInvocation } = params;
  const latestRound = rounds[rounds.length - 1];
  const latestPassed = latestRound !== undefined && latestRound.passed;

  if (safePointNames.has('final') || (runStatus === 'completed' && (rounds.length === 0 || latestPassed))) {
    return 'passed';
  }

  if (runStatus === 'failed' || runStatus === 'stopped') {
    if (runStatus === 'stopped' && safePointNames.has('verified') && latestPassed) {
      return 'passed';
    }
    return 'failed';
  }

  if (activeInvocation) {
    if (activeInvocation.role === 'resolver') return 'resolving';
    if (activeInvocation.role === 'auditor') return 'auditing';
    return 'finalizing';
  }

  if (safePointNames.has('verified')) {
    return 'finalizing';
  }

  if (latestPassed) {
    const hasAudit = latestGates.some((g) => isAuditGateName(g.gateName));
    return hasAudit ? 'finalizing' : 'auditing';
  }

  return 'verifying';
}

/**
 * Query `<stateDir>/run.db` strictly read-only to construct a live
 * `Stage4ProgressView` when Stage 4 activity exists (or `currentStage >= 4`).
 * Returns `undefined` during Stages 0–3 when no Stage 4 activity is present.
 */
export async function loadStage4Progress(
  options: LoadStage4ProgressOptions,
): Promise<Stage4ProgressView | undefined> {
  const safePointNames = new Set(options.safePoints.map((sp) => sp.name));
  const hasStage4SafePoint = safePointNames.has('verified') || safePointNames.has('final');

  if (!(await fileExists(options.dbPath))) {
    if (options.currentStage < 4 && !hasStage4SafePoint) return undefined;
    return {
      status: resolveStage4Status({
        runStatus: options.runStatus,
        safePointNames,
        rounds: [],
        latestGates: [],
      }),
      currentRound: 0,
      ...(options.maxStage4Rounds !== undefined ? { maxRounds: options.maxStage4Rounds } : {}),
      totalCostUsd: 0,
      totalDurationMs: 0,
      elapsedMs: 0,
      latestGates: [],
      rounds: [],
      openObligations: { total: 0, byUnit: [], byKind: {} },
    };
  }

  let db: DatabaseSync | undefined;
  let gateStatuses: Stage4GateStatus[] = [];
  let invocations: Stage4InvocationSummary[] = [];
  let openObligations: Stage4OpenObligationsSummary = { total: 0, byUnit: [], byKind: {} };

  try {
    db = new DatabaseSync(options.dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');

    const metaRow = db.prepare('SELECT generation FROM run_meta LIMIT 1').get() as RawRow | undefined;
    if (!metaRow) {
      return undefined;
    }
    const generation = asNumber(metaRow['generation']);

    const gateRows = db
      .prepare(
        `SELECT scope_id, gate_name, tree_oid, passed, findings_json, created_at
         FROM gate_results
         WHERE generation = ?
           AND (
             id LIKE 'stage4:%'
             OR scope_kind = 'workspace'
             OR (scope_kind = 'stage' AND scope_id NOT IN ('stage0', 'stage1', 'stage2', 'stage3'))
             OR gate_name IN (
               'verified-build', 'verified-lint', 'verified-test',
               'oracle-verify', 'verified-synthesized-oracle',
               'verified-cross-unit-audit', 'cross-unit-audit', 'final-cross-unit-audit'
             )
           )
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(generation) as RawRow[];

    const invRows = db
      .prepare(
        `SELECT id, role, attempt, model, duration_ms, cost_usd, status, error, created_at
         FROM invocations
         WHERE generation = ?
           AND (stage = 4 OR CAST(stage AS TEXT) = 'stage4')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(generation) as RawRow[];

    gateStatuses = gateRows.map((row) => {
      const { findingCount, findings } = parseStage4Findings(row['findings_json']);
      return {
        gateName: asString(row['gate_name']),
        scopeId: asString(row['scope_id']) || 'verified',
        passed: asNumber(row['passed']) === 1,
        findingCount,
        findings,
        treeOid: asString(row['tree_oid']),
        createdAt: asString(row['created_at']),
      };
    });

    invocations = invRows.map((row) => {
      const id = asOptionalString(row['id']);
      const model = asOptionalString(row['model']);
      const rawError = asOptionalString(row['error']);
      return {
        ...(id !== undefined ? { id } : {}),
        role: asString(row['role']) || 'resolver',
        attempt: Math.max(1, asNumber(row['attempt']) || 1),
        status: mapInvocationStatus(asString(row['status'])),
        ...(model !== undefined ? { model } : {}),
        durationMs: Math.max(0, asNumber(row['duration_ms'])),
        costUsd: Math.max(0, asNumber(row['cost_usd'])),
        ...(rawError !== undefined ? { error: cleanAndTruncate(rawError, MAX_ERROR_CHARS) } : {}),
        createdAt: asString(row['created_at']),
      };
    });

    const hasDbStage4Activity =
      gateStatuses.length > 0 || invocations.length > 0 || options.currentStage >= 4 || hasStage4SafePoint;

    if (hasDbStage4Activity) {
      openObligations = queryOpenObligations(db);
    }
  } catch {
    return undefined;
  } finally {
    db?.close();
  }

  const completedIds = new Set(
    invocations.map((inv) => inv.id).filter((id): id is string => id !== undefined),
  );

  const shouldProbeActiveMeta =
    options.runStatus === 'running'
    && (gateStatuses.length > 0 || invocations.length > 0 || options.currentStage >= 3 || hasStage4SafePoint);

  const activeMeta = shouldProbeActiveMeta
    ? await findActiveStage4Meta(options.stateDir, completedIds)
    : undefined;

  if (
    gateStatuses.length === 0
    && invocations.length === 0
    && activeMeta === undefined
    && options.currentStage < 4
    && !hasStage4SafePoint
  ) {
    return undefined;
  }

  // If Stage 4 was only detected via activeMeta (before the first gate finished writing),
  // fetch open obligations read-only as well.
  if (
    activeMeta !== undefined
    && gateStatuses.length === 0
    && invocations.length === 0
    && options.currentStage < 4
    && !hasStage4SafePoint
  ) {
    let obDb: DatabaseSync | undefined;
    try {
      obDb = new DatabaseSync(options.dbPath, { open: true, readOnly: true });
      obDb.exec('PRAGMA busy_timeout = 5000;');
      openObligations = queryOpenObligations(obDb);
    } catch {
      // Ignore read failure
    } finally {
      obDb?.close();
    }
  }

  const mutableRounds = groupGatesIntoRounds(gateStatuses);
  const completedResolvers = invocations.filter((inv) => inv.role === 'resolver');
  pairResolversWithRounds(mutableRounds, completedResolvers);

  // Detect active/in-flight Stage 4 invocation:
  // 1. Prefer structured `.meta.json` from `<stateDir>/logs/agents/` when running.
  // 2. Fallback heuristic: latest verification round failed while runStatus === 'running'
  //    and no completed Stage 4 invocation was recorded after that round's last gate.
  let activeInvocation: Stage4InvocationSummary | undefined = activeMeta;
  const latestMutable = mutableRounds[mutableRounds.length - 1];
  const latestMutableFailed =
    latestMutable !== undefined && latestMutable.gates.some((g) => !g.passed);

  if (activeInvocation === undefined && options.runStatus === 'running' && latestMutable && latestMutableFailed) {
    const hasCompletedAfter = invocations.some((inv) => inv.createdAt >= latestMutable.lastGateAt);
    if (!hasCompletedAfter) {
      activeInvocation = {
        role: 'resolver',
        attempt: completedResolvers.length + 1,
        status: 'running',
        startedAt: latestMutable.lastGateAt,
        createdAt: latestMutable.lastGateAt,
      };
    }
  }

  if (
    activeInvocation?.role === 'resolver'
    && latestMutable
    && !latestMutable.resolver
    && (activeInvocation.startedAt ?? activeInvocation.createdAt) >= latestMutable.startedAt
  ) {
    latestMutable.resolver = activeInvocation;
  }

  const rounds: Stage4RoundView[] = mutableRounds.map((r, idx) => ({
    round: idx + 1,
    scopeId: r.scopeId,
    treeOid: r.treeOid,
    startedAt: r.startedAt,
    passed: r.gates.every((g) => g.passed),
    findingCount: r.gates.reduce((sum, g) => sum + g.findingCount, 0),
    gates: r.gates,
    ...(r.resolver !== undefined ? { resolver: r.resolver } : {}),
  }));

  const latestGates = buildLatestGates(mutableRounds);

  const totalCostUsd =
    Math.round(invocations.reduce((sum, inv) => sum + (inv.costUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const totalDurationMs = invocations.reduce((sum, inv) => sum + (inv.durationMs ?? 0), 0);

  const allTimestamps = [
    ...gateStatuses.map((g) => g.createdAt),
    ...invocations.map((i) => i.createdAt),
    ...(activeInvocation?.startedAt ? [activeInvocation.startedAt] : []),
  ].filter((t) => t.length > 0 && Number.isFinite(Date.parse(t)));

  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  if (allTimestamps.length > 0) {
    allTimestamps.sort();
    startedAt = allTimestamps[0];
    updatedAt = allTimestamps[allTimestamps.length - 1];
  }

  const elapsedMs =
    startedAt && updatedAt
      ? Math.max(0, Date.parse(updatedAt) - Date.parse(startedAt))
      : 0;

  const status = resolveStage4Status({
    runStatus: options.runStatus,
    safePointNames,
    rounds,
    latestGates,
    activeInvocation,
  });

  return {
    status,
    currentRound: rounds.length,
    ...(options.maxStage4Rounds !== undefined ? { maxRounds: options.maxStage4Rounds } : {}),
    totalCostUsd,
    totalDurationMs,
    elapsedMs,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    latestGates,
    rounds,
    ...(activeInvocation !== undefined ? { activeInvocation } : {}),
    openObligations,
  };
}

/**
 * Reconcile live Stage 4 telemetry from `run.db` onto a `ProgressSnapshot`.
 * Automatically promotes `currentStage` to `4` and `stageLabel` to
 * `'Stage 4: Finalize & Certify'` when Stage 4 activity exists even if
 * `progress.json` still reports Stage 3.
 */
export async function reconcileStage4Snapshot(
  snapshot: ProgressSnapshot,
  options: ReconcileStage4Options,
): Promise<ProgressSnapshot> {
  if (snapshot.runId === 'waiting' || snapshot.runId === 'plan-preview') {
    return snapshot;
  }

  const dbPath = options.dbPath ?? join(resolve(options.stateDir), 'run.db');
  const runStatus: RunProcessStatus = snapshot.runStatus ?? 'running';
  const stage4 = await loadStage4Progress({
    stateDir: options.stateDir,
    dbPath,
    currentStage: snapshot.currentStage,
    runStatus,
    safePoints: snapshot.safePoints,
    maxStage4Rounds: options.maxStage4Rounds,
  });

  if (!stage4) return snapshot;

  const updatedAt =
    stage4.updatedAt && Date.parse(stage4.updatedAt) > Date.parse(snapshot.updatedAt)
      ? stage4.updatedAt
      : snapshot.updatedAt;
  const computedWall = Date.parse(updatedAt) - Date.parse(snapshot.startedAt);
  const wallTimeMs = Number.isFinite(computedWall)
    ? Math.max(snapshot.wallTimeMs, computedWall)
    : snapshot.wallTimeMs;

  return {
    ...snapshot,
    currentStage: Math.max(snapshot.currentStage, 4),
    stageLabel: snapshot.currentStage < 4 ? STAGE4_LABEL : snapshot.stageLabel,
    updatedAt,
    wallTimeMs,
    stage4,
  };
}
