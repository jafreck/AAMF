/**
 * Read-only Stage 4 ("Finalize & Certify") progress reconciliation from
 * `<stateDir>/run.db` and active agent metadata under `<stateDir>/logs/agents/`.
 *
 * Designed to work live against already-running migrations even when
 * `progress.json` still reports Stage 3, with strictly read-only SQLite access,
 * orphan-safe `.meta.json` filtering, session-aware active timing, and bounded
 * payload sizes for `/api/snapshot` and SSE streaming.
 *
 * @module observability/stage4-progress
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import { fileExists } from '../util/fs.js';
import { inspectRunLock } from '../workspace/run-lock.js';
import {
  computeInvocationStartedAt,
  isAgentMetaLive,
  isPendingDispatchLive,
  parseStageNumber,
  type AgentMetaLivenessContext,
} from './node-inspector.js';
import type {
  ProgressSnapshot,
  RunProcessStatus,
  SafePointSummary,
  SessionSummary,
  Stage4FindingExcerpt,
  Stage4GateStatus,
  Stage4InvocationSummary,
  Stage4ObligationBucket,
  Stage4ObligationItem,
  Stage4OpenObligationsSummary,
  Stage4PhaseStatus,
  Stage4ProgressView,
  Stage4RoundView,
  Stage4SubstepSummary,
} from './progress.js';

export const STAGE4_LABEL = 'Stage 4: Finalize & Certify';

const MAX_FINDINGS_PER_GATE = 5;
const MAX_FINDING_MESSAGE_CHARS = 300;
const MAX_ERROR_CHARS = 300;
const MAX_OPEN_OBLIGATION_ITEMS = 200;
const ROUND_CLUSTER_WINDOW_MS = 15_000;
const MAX_RECENT_META_FILES = 12;
const MAX_AGENTS_DIR_CACHE_ENTRIES = 64;
const PAUSE_GAP_THRESHOLD_MS = 20 * 60 * 1000;

type RawRow = Record<string, unknown>;

interface InternalGateEntry {
  readonly status: Stage4GateStatus;
  readonly durationMs: number;
  readonly sessionId?: string;
}

interface MutableRound {
  readonly scopeId: string;
  readonly treeOid: string;
  readonly startedAt: string;
  lastGateAt: string;
  readonly gates: Stage4GateStatus[];
  readonly gateNames: Set<string>;
  verifyDurationMs: number;
  sessionId?: string;
  resolver?: Stage4InvocationSummary;
  resolverAttempts: number;
}

interface ActiveStage4MetaFilter {
  readonly generation: number;
  readonly completedIds: ReadonlySet<string>;
  readonly latestGateAt?: string;
  readonly lockAcquiredAt?: string;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
}

interface AgentsDirCacheEntry {
  readonly dirMtimeNs: bigint;
  readonly filterKey: string;
  activeFilePath?: string;
}

const agentsDirCache = new Map<string, AgentsDirCacheEntry>();

export interface LoadStage4ProgressOptions {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePoints: readonly SafePointSummary[];
  readonly maxStage4Rounds?: number;
  /** Live `run.lock` `acquiredAt` timestamp (`null` if already inspected and inactive; `undefined` to inspect lazily). */
  readonly lockAcquiredAt?: string | null;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
}

export interface ReconcileStage4Options {
  readonly stateDir: string;
  readonly dbPath?: string;
  readonly maxStage4Rounds?: number;
  readonly lockAcquiredAt?: string | null;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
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

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as RawRow[];
    return rows.some((r) => asString(r['name']) === column);
  } catch {
    return false;
  }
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

function mapInvocationStatus(raw: string): Stage4InvocationSummary['status'] {
  if (raw === 'ok' || raw === 'failed' || raw === 'cancelled' || raw === 'running') {
    return raw;
  }
  return 'failed';
}

async function parseActiveStage4MetaFile(
  filePath: string,
  fallbackMtimeMs: number,
  filter: ActiveStage4MetaFilter,
): Promise<Stage4InvocationSummary | undefined> {
  try {
    const meta = JSON.parse(await readFile(filePath, 'utf-8')) as Record<string, unknown>;
    if (meta['status'] !== 'running') return undefined;
    if (parseStageNumber(meta['stage']) !== 4) return undefined;

    const id = asOptionalString(meta['id']);
    const startedAt = asOptionalString(meta['startedAt']) ?? new Date(fallbackMtimeMs).toISOString();
    const metaGeneration =
      typeof meta['generation'] === 'number' && Number.isFinite(meta['generation'])
        ? meta['generation']
        : undefined;
    const pid =
      typeof meta['pid'] === 'number' && Number.isFinite(meta['pid'])
        ? meta['pid']
        : undefined;
    const hostname = asOptionalString(meta['hostname']);
    const sessionId = asOptionalString(meta['sessionId']);

    const livenessCtx: AgentMetaLivenessContext = {
      lock: {
        state: 'active',
        metadata: {
          ...(filter.lockPid !== undefined ? { pid: filter.lockPid } : {}),
          ...(filter.lockAcquiredAt !== undefined ? { acquiredAt: filter.lockAcquiredAt } : {}),
        },
      },
      ...(filter.activeSessionId !== undefined ? { activeSessionId: filter.activeSessionId } : {}),
      currentGeneration: filter.generation,
      completedIds: filter.completedIds,
      ...(filter.hostname !== undefined ? { localHostname: filter.hostname } : {}),
      ...(filter.isPidAlive !== undefined ? { isPidAlive: filter.isPidAlive } : {}),
    };

    if (
      !isAgentMetaLive(
        {
          id: id ?? '',
          status: 'running',
          ...(pid !== undefined ? { pid } : {}),
          ...(hostname !== undefined ? { hostname } : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
          startedAt,
          ...(metaGeneration !== undefined ? { generation: metaGeneration } : {}),
        },
        livenessCtx,
      )
    ) {
      return undefined;
    }

    const startedAtMs = Date.parse(startedAt);
    if (Number.isFinite(startedAtMs) && filter.latestGateAt !== undefined) {
      const gateMs = Date.parse(filter.latestGateAt);
      if (Number.isFinite(gateMs) && startedAtMs < gateMs) return undefined;
    }

    const model = asOptionalString(meta['model']);
    const hasLogFile = await fileExists(filePath.replace(/\.meta\.json$/, '.log'));
    return {
      ...(id !== undefined ? { id } : {}),
      role: asString(meta['role']) || 'resolver',
      attempt: Math.max(1, asNumber(meta['attempt']) || 1),
      status: 'running',
      ...(model !== undefined ? { model } : {}),
      startedAt,
      createdAt: startedAt,
      hasLogFile,
    };
  } catch {
    return undefined;
  }
}

function storeAgentsDirCache(agentsDir: string, entry: AgentsDirCacheEntry): void {
  if (agentsDirCache.size >= MAX_AGENTS_DIR_CACHE_ENTRIES && !agentsDirCache.has(agentsDir)) {
    agentsDirCache.clear();
  }
  agentsDirCache.set(agentsDir, entry);
}

/**
 * Inspect only the newest agent `.meta.json` files under `<stateDir>/logs/agents/`
 * with directory `mtimeNs` caching and strict orphan filtering so dead PIDs,
 * mismatched sessions, cross-generation files, or pre-lock/pre-gate `.meta.json`
 * files never masquerade as live Stage 4 work.
 */
async function findActiveStage4Meta(
  stateDir: string,
  filter: ActiveStage4MetaFilter,
): Promise<Stage4InvocationSummary | undefined> {
  const agentsDir = join(resolve(stateDir), 'logs', 'agents');
  let dirMtimeNs: bigint;
  try {
    dirMtimeNs = (await stat(agentsDir, { bigint: true })).mtimeNs;
  } catch {
    agentsDirCache.delete(agentsDir);
    return undefined;
  }

  const filterKey = [
    filter.generation,
    filter.lockAcquiredAt ?? '',
    filter.lockPid ?? '',
    filter.activeSessionId ?? '',
    filter.hostname ?? '',
    filter.latestGateAt ?? '',
  ].join('|');

  const cached = agentsDirCache.get(agentsDir);
  if (cached && cached.dirMtimeNs === dirMtimeNs && cached.filterKey === filterKey) {
    if (!cached.activeFilePath) return undefined;
    try {
      const fileStat = await stat(cached.activeFilePath);
      const parsed = await parseActiveStage4MetaFile(cached.activeFilePath, fileStat.mtimeMs, filter);
      if (parsed) return parsed;
    } catch {
      // Cached active file disappeared; invalidate below
    }
    cached.activeFilePath = undefined;
    return undefined;
  }

  let names: string[];
  try {
    names = (await readdir(agentsDir)).filter((f) => f.endsWith('.meta.json'));
  } catch {
    agentsDirCache.delete(agentsDir);
    return undefined;
  }
  if (names.length === 0) {
    storeAgentsDirCache(agentsDir, { dirMtimeNs, filterKey });
    return undefined;
  }

  const statEntries = await Promise.all(
    names.map(async (name) => {
      const fullPath = join(agentsDir, name);
      try {
        const s = await stat(fullPath);
        return { fullPath, mtimeMs: s.mtimeMs };
      } catch {
        return undefined;
      }
    }),
  );

  const newest = statEntries
    .filter((x): x is { fullPath: string; mtimeMs: number } => x !== undefined)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fullPath.localeCompare(a.fullPath))
    .slice(0, MAX_RECENT_META_FILES);

  for (const item of newest) {
    const parsed = await parseActiveStage4MetaFile(item.fullPath, item.mtimeMs, filter);
    if (parsed) {
      storeAgentsDirCache(agentsDir, { dirMtimeNs, filterKey, activeFilePath: item.fullPath });
      return parsed;
    }
  }

  storeAgentsDirCache(agentsDir, { dirMtimeNs, filterKey });
  return undefined;
}

function groupGatesIntoRounds(entries: readonly InternalGateEntry[]): MutableRound[] {
  const rounds: MutableRound[] = [];

  for (const entry of entries) {
    const gate = entry.status;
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
      current.verifyDurationMs += entry.durationMs;
      if (!current.sessionId && entry.sessionId) {
        current.sessionId = entry.sessionId;
      }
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
        verifyDurationMs: entry.durationMs,
        ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
        resolverAttempts: 0,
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
    const target = rounds[matchedIdx]!;
    target.resolver = inv;
    target.resolverAttempts += 1;
  }
}

function buildLatestGates(rounds: readonly MutableRound[]): readonly Stage4GateStatus[] {
  if (rounds.length === 0) return [];
  const latestRound = rounds[rounds.length - 1]!;
  const byName = new Map<string, Stage4GateStatus>();
  for (const gate of latestRound.gates) {
    byName.set(gate.gateName, gate);
  }
  // When the latest round consists solely of audit gate(s) on the same tree as
  // the immediately preceding verification round (e.g. `final-cross-unit-audit`
  // after `final-e2e-tester`), backfill the non-audit verification gates from
  // that preceding round without pulling older failed audits forward.
  const isAuditOnlyLatest =
    latestRound.gates.length > 0 && latestRound.gates.every((g) => isAuditGateName(g.gateName));
  if (isAuditOnlyLatest && rounds.length >= 2) {
    const prevRound = rounds[rounds.length - 2]!;
    if (prevRound.treeOid === latestRound.treeOid) {
      for (const gate of prevRound.gates) {
        if (!isAuditGateName(gate.gateName) && !byName.has(gate.gateName)) {
          byName.set(gate.gateName, gate);
        }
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

  const itemRows = db
    .prepare(
      `SELECT obligation_id, kind, COALESCE(unit_id, 'workspace') AS unit_key, subject
       FROM obligations
       WHERE status = 'open'
       ORDER BY unit_key ASC, kind ASC, obligation_id ASC
       LIMIT ?`,
    )
    .all(MAX_OPEN_OBLIGATION_ITEMS) as RawRow[];

  const items: Stage4ObligationItem[] = itemRows.map((row) => ({
    id: asString(row['obligation_id']),
    kind: asString(row['kind']) || 'unknown',
    unitId: asString(row['unit_key']) || 'workspace',
    subject: asString(row['subject']),
  }));

  return { total, byUnit, byKind, items };
}

function matchRoundSession(
  explicitSessionId: string | undefined,
  startedAt: string,
  sessions: readonly SessionSummary[] | undefined,
): { readonly sessionId?: string; readonly sessionIndex?: number } {
  if (!sessions || sessions.length === 0) {
    return explicitSessionId !== undefined ? { sessionId: explicitSessionId } : {};
  }
  if (explicitSessionId) {
    const exact = sessions.find((s) => s.sessionId === explicitSessionId);
    if (exact) return { sessionId: exact.sessionId, sessionIndex: exact.index };
  }
  const tsMs = Date.parse(startedAt);
  if (!Number.isFinite(tsMs)) {
    return explicitSessionId !== undefined ? { sessionId: explicitSessionId } : {};
  }
  for (const s of sessions) {
    const startMs = Date.parse(s.startedAt);
    const endMs = s.endedAt ? Date.parse(s.endedAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(startMs) && tsMs >= startMs - 2_000 && tsMs <= endMs + 2_000) {
      return { sessionId: s.sessionId, sessionIndex: s.index };
    }
  }
  return explicitSessionId !== undefined ? { sessionId: explicitSessionId } : {};
}

function computeActiveStage4ElapsedMs(params: {
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly runStatus?: RunProcessStatus;
  readonly sessions?: readonly SessionSummary[];
  readonly gates: readonly InternalGateEntry[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocation?: Stage4InvocationSummary;
}): number {
  const { startedAt, updatedAt, sessions, gates, invocations, activeInvocation } = params;
  if (!startedAt || !updatedAt) return 0;
  const s4Start = Date.parse(startedAt);
  const s4End = Date.parse(updatedAt);
  if (!Number.isFinite(s4Start) || !Number.isFinite(s4End) || s4End <= s4Start) return 0;

  if (sessions && sessions.length > 0) {
    let total = 0;
    for (const session of sessions) {
      const sesStart = Date.parse(session.startedAt);
      const sesEnd = session.endedAt ? Date.parse(session.endedAt) : s4End;
      if (!Number.isFinite(sesStart) || !Number.isFinite(sesEnd)) continue;
      const overlapStart = Math.max(s4Start, sesStart);
      const overlapEnd = Math.min(s4End, sesEnd);
      if (overlapEnd > overlapStart) {
        total += overlapEnd - overlapStart;
      }
    }
    return total > 0 ? total : Math.max(0, s4End - s4Start);
  }

  // Fallback without explicit sessions: merge activity intervals & exclude >20m pause gaps
  const intervals: Array<[number, number]> = [];
  for (const g of gates) {
    const end = Date.parse(g.status.createdAt);
    if (Number.isFinite(end)) intervals.push([end - Math.max(0, g.durationMs), end]);
  }
  for (const inv of invocations) {
    const end = Date.parse(inv.createdAt);
    const start = inv.startedAt ? Date.parse(inv.startedAt) : end - Math.max(0, inv.durationMs ?? 0);
    if (Number.isFinite(end)) intervals.push([Number.isFinite(start) ? Math.min(start, end) : end, end]);
  }
  if (activeInvocation?.startedAt) {
    const activeStart = Date.parse(activeInvocation.startedAt);
    if (Number.isFinite(activeStart)) intervals.push([activeStart, Math.max(activeStart, s4End)]);
  }
  if (intervals.length === 0) return Math.max(0, s4End - s4Start);

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (params.runStatus === 'running') {
    const lastIntervalEnd = intervals.reduce((m, iv) => Math.max(m, iv[1]), s4Start);
    if (s4End > lastIntervalEnd && s4End - lastIntervalEnd <= PAUSE_GAP_THRESHOLD_MS) {
      intervals.push([lastIntervalEnd, s4End]);
    }
  }
  let clusterStart = intervals[0]![0];
  let clusterEnd = intervals[0]![1];
  let activeMs = 0;
  for (let i = 1; i < intervals.length; i += 1) {
    const [ivStart, ivEnd] = intervals[i]!;
    if (ivStart - clusterEnd > PAUSE_GAP_THRESHOLD_MS) {
      activeMs += Math.max(0, clusterEnd - clusterStart);
      clusterStart = ivStart;
      clusterEnd = ivEnd;
    } else if (ivEnd > clusterEnd) {
      clusterEnd = ivEnd;
    }
  }
  activeMs += Math.max(0, clusterEnd - clusterStart);
  return Math.min(activeMs, Math.max(0, s4End - s4Start));
}

function buildStage4Substeps(params: {
  readonly status: Stage4PhaseStatus;
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly rounds: readonly Stage4RoundView[];
  readonly latestGates: readonly Stage4GateStatus[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocation?: Stage4InvocationSummary;
  readonly openObligations: Stage4OpenObligationsSummary;
}): readonly Stage4SubstepSummary[] {
  const {
    status,
    runStatus,
    safePointNames,
    rounds,
    latestGates,
    invocations,
    activeInvocation,
    openObligations,
  } = params;
  const isRunning = runStatus === 'running';
  const isTerminalFail = runStatus === 'failed' || runStatus === 'stopped';
  const hasVerified = safePointNames.has('verified');
  const hasFinal = safePointNames.has('final');
  const latestRound = rounds[rounds.length - 1];
  const latestNonAuditPassed =
    latestRound !== undefined
    && latestRound.gates.filter((g) => !isAuditGateName(g.gateName)).every((g) => g.passed);
  const auditGate = latestGates.find((g) => isAuditGateName(g.gateName));

  const roleStats = (matcher: (role: string) => boolean): {
    readonly count: number;
    readonly anyOk: boolean;
    readonly anyFailed: boolean;
    readonly active: boolean;
    readonly durationMs: number;
  } => {
    const matched = invocations.filter((i) => matcher(i.role));
    const active = Boolean(activeInvocation && matcher(activeInvocation.role)) || matched.some((i) => i.status === 'running');
    return {
      count: matched.length,
      anyOk: matched.some((i) => i.status === 'ok'),
      anyFailed: matched.length > 0 && matched[matched.length - 1]!.status === 'failed',
      active,
      durationMs: matched.reduce((s, i) => s + (i.durationMs ?? 0), 0),
    };
  };

  const resolverDuration = invocations
    .filter((i) => i.role === 'resolver')
    .reduce((s, i) => s + (i.durationMs ?? 0), 0);
  const verifyGateDuration = rounds.reduce((s, r) => s + (r.verifyDurationMs ?? 0), 0);

  const verifyStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || latestNonAuditPassed
      ? 'done'
      : isRunning && (status === 'verifying' || status === 'resolving')
        ? 'active'
        : isTerminalFail && rounds.length > 0 && !latestNonAuditPassed
          ? 'failed'
          : 'pending';

  const auditorStats = roleStats((r) => r === 'auditor');
  const auditStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || (auditGate?.passed === true)
      ? 'done'
      : isRunning && (auditorStats.active || status === 'auditing')
        ? 'active'
        : isTerminalFail && (auditGate?.passed === false || auditorStats.anyFailed)
          ? 'failed'
          : 'pending';

  const obligationsStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || (verifyStatus === 'done' && auditStatus === 'done' && openObligations.total === 0)
      ? 'done'
      : verifyStatus === 'done' && auditStatus === 'done' && isRunning
        ? 'active'
        : verifyStatus === 'done' && auditStatus === 'done' && isTerminalFail && openObligations.total > 0
          ? 'failed'
          : 'pending';

  const e2eStats = roleStats((r) => r === 'e2e-tester' || r.includes('e2e'));
  const e2eStatus: Stage4SubstepSummary['status'] = e2eStats.active
    ? 'active'
    : e2eStats.anyOk
      ? 'done'
      : e2eStats.anyFailed && isTerminalFail
        ? 'failed'
        : hasFinal
          ? 'done'
          : 'pending';

  const docsStats = roleStats((r) => r === 'doc-writer' || r.includes('doc'));
  const docsStatus: Stage4SubstepSummary['status'] = docsStats.active
    ? 'active'
    : docsStats.anyOk
      ? 'done'
      : docsStats.anyFailed && isTerminalFail
        ? 'failed'
        : hasFinal
          ? 'done'
          : 'pending';

  const polishStats = roleStats((r) => r === 'refactorer' || r.includes('refactor') || r.includes('polish'));
  const polishStatus: Stage4SubstepSummary['status'] = polishStats.active
    ? 'active'
    : polishStats.anyOk
      ? 'done'
      : polishStats.anyFailed && isTerminalFail
        ? 'failed'
        : hasFinal
          ? 'done'
          : 'pending';

  const finalStatus: Stage4SubstepSummary['status'] =
    hasFinal || (status === 'passed' && runStatus === 'completed')
      ? 'done'
      : runStatus === 'failed'
        ? 'failed'
        : 'pending';

  return [
    { key: 'verify', label: 'Verification & Convergence', status: verifyStatus, durationMs: verifyGateDuration + resolverDuration },
    { key: 'cross-unit-audit', label: 'Cross-Unit Audit', status: auditStatus, durationMs: auditorStats.durationMs },
    { key: 'obligations', label: 'Obligations Closure', status: obligationsStatus, durationMs: 0 },
    { key: 'e2e', label: 'E2E Testing', status: e2eStatus, durationMs: e2eStats.durationMs },
    { key: 'docs', label: 'Documentation', status: docsStatus, durationMs: docsStats.durationMs },
    { key: 'polish', label: 'Idiomatic Polish', status: polishStatus, durationMs: polishStats.durationMs },
    { key: 'final', label: 'Final Safe Point', status: finalStatus, durationMs: 0 },
  ];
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
    const hasPassedAudit = latestGates.some((g) => isAuditGateName(g.gateName) && g.passed);
    return hasPassedAudit ? 'finalizing' : 'auditing';
  }

  return 'verifying';
}

function createMinimalStage4View(params: {
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly maxStage4Rounds?: number;
}): Stage4ProgressView {
  const status = resolveStage4Status({
    runStatus: params.runStatus,
    safePointNames: params.safePointNames,
    rounds: [],
    latestGates: [],
  });
  const openObligations: Stage4OpenObligationsSummary = { total: 0, byUnit: [], byKind: {}, items: [] };
  return {
    status,
    currentRound: 0,
    ...(params.maxStage4Rounds !== undefined ? { maxRounds: params.maxStage4Rounds } : {}),
    totalCostUsd: 0,
    totalDurationMs: 0,
    elapsedMs: 0,
    activeElapsedMs: 0,
    calendarElapsedMs: 0,
    currentSessionRound: 0,
    latestGates: [],
    rounds: [],
    openObligations,
    substeps: buildStage4Substeps({
      status,
      runStatus: params.runStatus,
      safePointNames: params.safePointNames,
      rounds: [],
      latestGates: [],
      invocations: [],
      openObligations,
    }),
    finalizationInvocations: [],
  };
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
  const minimalOrUndefined = (): Stage4ProgressView | undefined =>
    options.currentStage >= 4 || hasStage4SafePoint
      ? createMinimalStage4View({
          runStatus: options.runStatus,
          safePointNames,
          maxStage4Rounds: options.maxStage4Rounds,
        })
      : undefined;

  if (!(await fileExists(options.dbPath))) {
    return minimalOrUndefined();
  }

  let db: DatabaseSync | undefined;
  let gateEntries: InternalGateEntry[] = [];
  let invocations: Stage4InvocationSummary[] = [];
  let openObligations: Stage4OpenObligationsSummary = { total: 0, byUnit: [], byKind: {}, items: [] };
  let generation = 0;

  try {
    db = new DatabaseSync(options.dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');

    const metaRow = db.prepare('SELECT generation FROM run_meta LIMIT 1').get() as RawRow | undefined;
    if (!metaRow) {
      return minimalOrUndefined();
    }
    generation = asNumber(metaRow['generation']);

    const gateDurCol = hasColumn(db, 'gate_results', 'duration_ms') ? 'duration_ms' : '0 AS duration_ms';
    const gateSessCol = hasColumn(db, 'gate_results', 'session_id') ? 'session_id' : 'NULL AS session_id';

    const gateRows = db
      .prepare(
        `SELECT scope_id, gate_name, tree_oid, passed, findings_json, ${gateDurCol}, ${gateSessCol}, created_at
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
        `SELECT *
         FROM invocations
         WHERE generation = ?
           AND (stage = 4 OR CAST(stage AS TEXT) = 'stage4')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(generation) as RawRow[];

    gateEntries = gateRows.map((row) => {
      const { findingCount, findings } = parseStage4Findings(row['findings_json']);
      const sessionId = asOptionalString(row['session_id']);
      return {
        status: {
          gateName: asString(row['gate_name']),
          scopeId: asString(row['scope_id']) || 'verified',
          passed: asNumber(row['passed']) === 1,
          findingCount,
          findings,
          treeOid: asString(row['tree_oid']),
          createdAt: asString(row['created_at']),
        },
        durationMs: Math.max(0, asNumber(row['duration_ms'])),
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
    });

    invocations = invRows.map((row) => {
      const id = asOptionalString(row['id']);
      const pending = row['pending'] === 1;
      const model = asOptionalString(row['model']);
      const rawError = asOptionalString(row['error']);
      const durationMs = Math.max(0, asNumber(row['duration_ms']));
      const createdAt = asString(row['created_at']);
      const startedAt = computeInvocationStartedAt(createdAt, durationMs, asOptionalString(row['started_at']));
      return {
        ...(id !== undefined ? { id } : {}),
        role: asString(row['role']) || 'resolver',
        attempt: Math.max(1, asNumber(row['attempt']) || 1),
        status: pending ? 'unsettled' : mapInvocationStatus(asString(row['status'])),
        sessionId: asOptionalString(row['session_id']),
        ...(model !== undefined ? { model } : {}),
        ...(pending ? {} : { durationMs, costUsd: Math.max(0, asNumber(row['cost_usd'])) }),
        ...(rawError !== undefined ? { error: cleanAndTruncate(rawError, MAX_ERROR_CHARS) } : {}),
        startedAt,
        createdAt,
      };
    });

    const hasDbStage4Activity =
      gateEntries.length > 0 || invocations.length > 0 || options.currentStage >= 4 || hasStage4SafePoint;

    if (!hasDbStage4Activity) {
      return undefined;
    }

    openObligations = queryOpenObligations(db);
  } catch {
    return minimalOrUndefined();
  } finally {
    db?.close();
  }

  // O(1) log file presence check for Stage 4 invocations
  const agentsDir = join(resolve(options.stateDir), 'logs', 'agents');
  invocations = await Promise.all(
    invocations.map(async (inv) => {
      if (!inv.id) return inv;
      const hasLogFile = await fileExists(join(agentsDir, `${inv.id}.log`));
      return { ...inv, hasLogFile };
    }),
  );

  let latestGateAt: string | undefined;
  let latestGateMs = Number.NEGATIVE_INFINITY;
  for (const g of gateEntries) {
    const ms = Date.parse(g.status.createdAt);
    if (Number.isFinite(ms) && ms > latestGateMs) {
      latestGateMs = ms;
      latestGateAt = g.status.createdAt;
    }
  }

  let activeMeta: Stage4InvocationSummary | undefined;
  if (options.runStatus === 'running') {
    const completedIds = new Set(
      invocations.flatMap((inv) => inv.id && inv.status !== 'unsettled' ? [inv.id] : []),
    );
    let lockAcquiredAt: string | undefined;
    let lockPid: number | undefined = options.lockPid;
    if (options.lockAcquiredAt !== undefined) {
      lockAcquiredAt = options.lockAcquiredAt ?? undefined;
    } else {
      const inspected = await inspectRunLock(
        join(resolve(options.stateDir), 'run.lock'),
        options.isPidAlive ? { isPidAlive: options.isPidAlive } : undefined,
      );
      if (inspected.state === 'active') {
        lockAcquiredAt = asOptionalString(inspected.metadata.acquiredAt);
        if (lockPid === undefined && typeof inspected.metadata.pid === 'number') {
          lockPid = inspected.metadata.pid;
        }
      }
    }
    activeMeta = await findActiveStage4Meta(options.stateDir, {
      generation,
      completedIds,
      latestGateAt,
      lockAcquiredAt,
      lockPid,
      activeSessionId: options.activeSessionId,
      hostname: options.hostname,
      isPidAlive: options.isPidAlive,
    });
    invocations = invocations.map((inv) => inv.status === 'unsettled'
      && isPendingDispatchLive(inv.startedAt ?? inv.createdAt, inv.sessionId, options.activeSessionId, lockAcquiredAt)
      ? { ...inv, status: 'running', error: undefined } : inv);
    // A durable receipt wins over dispatch metadata even if its log still claims to be live.
    const metaReceipt = activeMeta && invocations.find((inv) => inv.id === activeMeta?.id);
    if (metaReceipt) activeMeta = metaReceipt.status === 'running' ? metaReceipt : undefined;
    activeMeta ??= invocations.findLast((inv) => inv.status === 'running');
    if (activeMeta?.id) invocations = invocations.filter((inv) => inv.id !== activeMeta?.id);
  }

  const mutableRounds = groupGatesIntoRounds(gateEntries);
  const completedResolvers = invocations.filter((inv) => inv.role === 'resolver');
  pairResolversWithRounds(mutableRounds, completedResolvers);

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

  const activeTs = activeInvocation ? (activeInvocation.startedAt ?? activeInvocation.createdAt) : undefined;
  if (
    activeInvocation?.role === 'resolver'
    && activeTs !== undefined
    && latestMutable
    && activeTs >= latestMutable.startedAt
    && (!latestMutable.resolver || activeTs >= latestMutable.resolver.createdAt)
  ) {
    latestMutable.resolver = activeInvocation;
    latestMutable.resolverAttempts += 1;
  }

  const rounds: Stage4RoundView[] = [];
  for (let idx = 0; idx < mutableRounds.length; idx += 1) {
    const r = mutableRounds[idx]!;
    const findingCount = r.gates.reduce((sum, g) => sum + g.findingCount, 0);
    const prevFindings = idx > 0 ? rounds[idx - 1]!.findingCount : undefined;
    const findingsDelta = prevFindings !== undefined ? findingCount - prevFindings : undefined;
    const sessionMatch = matchRoundSession(r.sessionId, r.startedAt, options.sessions);
    const spanMs = Math.max(0, Date.parse(r.lastGateAt) - Date.parse(r.startedAt));
    const verifyDurationMs = r.verifyDurationMs > 0 ? r.verifyDurationMs : spanMs;

    rounds.push({
      round: idx + 1,
      scopeId: r.scopeId,
      treeOid: r.treeOid,
      startedAt: r.startedAt,
      passed: r.gates.every((g) => g.passed),
      findingCount,
      gates: r.gates,
      ...(r.resolver !== undefined ? { resolver: r.resolver } : {}),
      ...(r.resolverAttempts > 1 ? { resolverAttempts: r.resolverAttempts } : {}),
      ...(sessionMatch.sessionId !== undefined ? { sessionId: sessionMatch.sessionId } : {}),
      ...(sessionMatch.sessionIndex !== undefined ? { sessionIndex: sessionMatch.sessionIndex } : {}),
      verifyDurationMs,
      ...(findingsDelta !== undefined ? { findingsDelta } : {}),
    });
  }

  const verifiedRounds = rounds.filter((r) => r.scopeId === 'verified');
  const currentRound = verifiedRounds.length;
  const latestSessionId =
    options.activeSessionId
    ?? rounds[rounds.length - 1]?.sessionId
    ?? options.sessions?.[options.sessions.length - 1]?.sessionId;
  const currentSessionRound = latestSessionId
    ? verifiedRounds.filter((r) => r.sessionId === latestSessionId).length
    : currentRound;

  const latestGates = buildLatestGates(mutableRounds);

  const totalCostUsd =
    Math.round(invocations.reduce((sum, inv) => sum + (inv.costUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const totalDurationMs = invocations.reduce((sum, inv) => sum + (inv.durationMs ?? 0), 0);

  const allTimestamps = [
    ...gateEntries.map((g) => g.status.createdAt),
    ...invocations.map((i) => i.createdAt),
    ...invocations.map((i) => i.startedAt ?? ''),
    ...(activeInvocation?.startedAt ? [activeInvocation.startedAt] : []),
  ].filter((t) => t.length > 0 && Number.isFinite(Date.parse(t)));

  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  if (allTimestamps.length > 0) {
    allTimestamps.sort();
    startedAt = allTimestamps[0];
    updatedAt = allTimestamps[allTimestamps.length - 1];
  }

  const nowMs = (options.now ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  const effectiveEndAt =
    options.runStatus === 'running' && startedAt !== undefined
      ? (updatedAt !== undefined && Date.parse(updatedAt) > nowMs ? updatedAt : nowIso)
      : updatedAt;

  const calendarElapsedMs =
    startedAt && effectiveEndAt
      ? Math.max(0, Date.parse(effectiveEndAt) - Date.parse(startedAt))
      : 0;
  const activeElapsedMs = computeActiveStage4ElapsedMs({
    startedAt,
    updatedAt: effectiveEndAt,
    runStatus: options.runStatus,
    sessions: options.sessions,
    gates: gateEntries,
    invocations,
    activeInvocation,
  });

  const status = resolveStage4Status({
    runStatus: options.runStatus,
    safePointNames,
    rounds,
    latestGates,
    activeInvocation,
  });

  const finalizationInvocations: Stage4InvocationSummary[] = [
    ...invocations.filter((inv) => inv.role !== 'resolver'),
    ...(activeInvocation && activeInvocation.role !== 'resolver' ? [activeInvocation] : []),
  ];

  const substeps = buildStage4Substeps({
    status,
    runStatus: options.runStatus,
    safePointNames,
    rounds,
    latestGates,
    invocations,
    activeInvocation,
    openObligations,
  });

  return {
    status,
    currentRound,
    ...(options.maxStage4Rounds !== undefined ? { maxRounds: options.maxStage4Rounds } : {}),
    totalCostUsd,
    totalDurationMs,
    elapsedMs: activeElapsedMs,
    activeElapsedMs,
    calendarElapsedMs,
    currentSessionRound,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    latestGates,
    rounds,
    ...(activeInvocation !== undefined ? { activeInvocation } : {}),
    openObligations,
    substeps,
    finalizationInvocations,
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
  const activeSafePoints = snapshot.safePoints.filter((sp) => sp.activeLine !== false);
  const stage4 = await loadStage4Progress({
    stateDir: options.stateDir,
    dbPath,
    currentStage: snapshot.currentStage,
    runStatus,
    safePoints: activeSafePoints,
    maxStage4Rounds: options.maxStage4Rounds,
    lockAcquiredAt: options.lockAcquiredAt,
    lockPid: options.lockPid,
    activeSessionId: options.activeSessionId,
    sessions: options.sessions ?? snapshot.sessions,
    hostname: options.hostname,
    isPidAlive: options.isPidAlive,
    now: options.now,
  });

  if (!stage4) return snapshot;

  const updatedAt =
    stage4.updatedAt && Date.parse(stage4.updatedAt) > Date.parse(snapshot.updatedAt)
      ? stage4.updatedAt
      : snapshot.updatedAt;
  const computedWall = Date.parse(updatedAt) - Date.parse(snapshot.startedAt);
  const wallTimeMs =
    snapshot.activeWallTimeMs !== undefined && snapshot.activeWallTimeMs > 0
      ? snapshot.activeWallTimeMs
      : Number.isFinite(computedWall)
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
