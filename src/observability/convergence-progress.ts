/**
 * Generalized read-only convergence progress reconciliation for BOTH:
 *   - Stage 4 ("Functional & Oracle Convergence", `safe/oracle`)
 *   - Stage 5 ("Cross-Unit Parity Audit & Finalization", `safe/verified` -> `safe/final`)
 *
 * Reads strictly read-only from `<stateDir>/run.db` and active agent metadata
 * under `<stateDir>/logs/agents/`, with zero duplicated projector logic.
 *
 * @module observability/convergence-progress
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
  Stage4WaveSummary,
  Stage4WaveWorkerStatus,
  Stage4WaveWorkerSummary,
  Stage5WorkPackageBatchSummary,
  Stage5WorkPackageSummary,
} from './progress.js';

export type ConvergenceStage = 4 | 5;

export const STAGE4_LABEL = 'Stage 4: Functional & Oracle Convergence';
export const STAGE5_LABEL = 'Stage 5: Cross-Unit Parity Audit & Finalization';

const MAX_FINDINGS_PER_GATE = 5;
const MAX_FINDING_MESSAGE_CHARS = 300;
const MAX_ERROR_CHARS = 300;
const MAX_OPEN_OBLIGATION_ITEMS = 200;
const ROUND_CLUSTER_WINDOW_MS = 15_000;
const ROUND_SPAN_TOLERANCE_MS = 2_000;
const MAX_RECENT_META_FILES = 24;
const MAX_AGENTS_DIR_CACHE_ENTRIES = 64;
const PAUSE_GAP_THRESHOLD_MS = 20 * 60 * 1000;

type RawRow = Record<string, unknown>;

interface InternalGateEntry {
  readonly status: Stage4GateStatus;
  readonly durationMs: number;
  readonly sessionId?: string;
}

interface InternalConvergenceSpan {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  readonly label?: string;
  readonly invocationId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly status: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly meta?: Record<string, unknown>;
}

interface MutableRound {
  readonly scopeId: string;
  readonly treeOid: string;
  readonly startedAt: string;
  lastGateAt: string;
  readonly gates: Stage4GateStatus[];
  readonly gateNames: Set<string>;
  replacedGateNames?: Set<string>;
  verifyDurationMs: number;
  sessionId?: string;
  resolver?: Stage4InvocationSummary;
  resolverAttempts: number;
  wave?: Stage4WaveSummary;
  workPackageBatches?: Stage5WorkPackageBatchSummary[];
}

export interface ActiveConvergenceMetaFilter {
  readonly stage: ConvergenceStage;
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
  activeFilePaths: string[];
}

const agentsDirCache = new Map<string, AgentsDirCacheEntry>();

export interface LoadConvergenceProgressOptions {
  readonly stage: ConvergenceStage;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePoints: readonly SafePointSummary[];
  readonly maxConvergenceRounds?: number;
  readonly lockAcquiredAt?: string | null;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
}

export interface ReconcileConvergenceOptions {
  readonly stateDir: string;
  readonly dbPath?: string;
  readonly maxConvergenceRounds?: number;
  readonly lockAcquiredAt?: string | null;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
}

export interface ConvergenceGateRoundInput {
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly createdAt: string;
  readonly sessionId?: string;
}

function primaryScopeForStage(stage: ConvergenceStage): 'oracle' | 'verified' {
  return stage === 4 ? 'oracle' : 'verified';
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

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

function cleanAndTruncate(text: string, maxChars: number): string {
  const cleaned = stripVTControlCharacters(text).replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  try {
    return (
      db.prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table)
      !== undefined
    );
  } catch {
    return false;
  }
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as RawRow[];
    return rows.some((r) => asString(r['name']) === column);
  } catch {
    return false;
  }
}

function parseMetaJson(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseGateFindings(rawJson: unknown): {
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
      const line = asOptionalNumber(rec['line']);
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

function isDiffAuditGateName(gateName: string): boolean {
  return gateName === 'diff-audit' || gateName.endsWith('-diff-audit');
}

function isOracleGateName(gateName: string): boolean {
  return (
    gateName === 'oracle-verify'
    || gateName === 'oracle'
    || gateName.endsWith('-oracle')
    || gateName.endsWith('-synthesized-oracle')
  );
}

function canonicalGateRank(gateName: string): number {
  if (gateName.endsWith('-build')) return 0;
  if (gateName.endsWith('-lint')) return 1;
  if (gateName.endsWith('-test')) return 2;
  if (isOracleGateName(gateName)) return 3;
  if (isAuditGateName(gateName)) return 4;
  return 5;
}

function mapInvocationStatus(raw: string): Stage4InvocationSummary['status'] {
  if (raw === 'ok' || raw === 'failed' || raw === 'cancelled' || raw === 'running') {
    return raw;
  }
  return 'failed';
}

async function parseActiveMetaFile(
  filePath: string,
  fallbackMtimeMs: number,
  filter: ActiveConvergenceMetaFilter,
): Promise<Stage4InvocationSummary | undefined> {
  try {
    const meta = JSON.parse(await readFile(filePath, 'utf-8')) as Record<string, unknown>;
    if (meta['status'] !== 'running') return undefined;
    if (parseStageNumber(meta['stage']) !== filter.stage) return undefined;

    const id = asOptionalString(meta['id']);
    const startedAt = asOptionalString(meta['startedAt']) ?? new Date(fallbackMtimeMs).toISOString();
    const metaGeneration = asOptionalNumber(meta['generation']);
    const pid = asOptionalNumber(meta['pid']);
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
    const taskId = asOptionalString(meta['taskId']);
    const hasLogFile = await fileExists(filePath.replace(/\.meta\.json$/, '.log'));
    return {
      ...(id !== undefined ? { id } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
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

function storeAgentsDirCache(cacheKey: string, entry: AgentsDirCacheEntry): void {
  if (agentsDirCache.size >= MAX_AGENTS_DIR_CACHE_ENTRIES && !agentsDirCache.has(cacheKey)) {
    agentsDirCache.clear();
  }
  agentsDirCache.set(cacheKey, entry);
}

function compareInvocations(a: Stage4InvocationSummary, b: Stage4InvocationSummary): number {
  const aTs = a.startedAt ?? a.createdAt;
  const bTs = b.startedAt ?? b.createdAt;
  return aTs.localeCompare(bTs) || (a.id ?? '').localeCompare(b.id ?? '');
}

/**
 * Inspect newest `.meta.json` files under `<stateDir>/logs/agents/` with
 * directory `mtimeNs` caching and strict orphan filtering for `filter.stage`.
 */
export async function findActiveConvergenceMetas(
  stateDir: string,
  filter: ActiveConvergenceMetaFilter,
): Promise<readonly Stage4InvocationSummary[]> {
  const agentsDir = join(resolve(stateDir), 'logs', 'agents');
  const cacheBucket = `${agentsDir}#stage${filter.stage}`;
  let dirMtimeNs: bigint;
  try {
    dirMtimeNs = (await stat(agentsDir, { bigint: true })).mtimeNs;
  } catch {
    agentsDirCache.delete(cacheBucket);
    return [];
  }

  const filterKey = [
    filter.stage,
    filter.generation,
    filter.lockAcquiredAt ?? '',
    filter.lockPid ?? '',
    filter.activeSessionId ?? '',
    filter.hostname ?? '',
    filter.latestGateAt ?? '',
  ].join('|');

  const cached = agentsDirCache.get(cacheBucket);
  if (cached && cached.dirMtimeNs === dirMtimeNs && cached.filterKey === filterKey) {
    if (cached.activeFilePaths.length === 0) return [];
    const refreshed = await Promise.all(
      cached.activeFilePaths.map(async (filePath) => {
        try {
          const fileStat = await stat(filePath);
          const parsed = await parseActiveMetaFile(filePath, fileStat.mtimeMs, filter);
          return parsed ? { filePath, parsed } : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    const valid = refreshed.filter(
      (item): item is { filePath: string; parsed: Stage4InvocationSummary } => item !== undefined,
    );
    valid.sort((a, b) => compareInvocations(a.parsed, b.parsed));
    cached.activeFilePaths = valid.map((item) => item.filePath);
    return valid.map((item) => item.parsed);
  }

  let names: string[];
  try {
    names = (await readdir(agentsDir)).filter((f) => f.endsWith('.meta.json'));
  } catch {
    agentsDirCache.delete(cacheBucket);
    return [];
  }
  if (names.length === 0) {
    storeAgentsDirCache(cacheBucket, { dirMtimeNs, filterKey, activeFilePaths: [] });
    return [];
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

  const parsedEntries = await Promise.all(
    newest.map(async (item) => {
      const parsed = await parseActiveMetaFile(item.fullPath, item.mtimeMs, filter);
      return parsed ? { filePath: item.fullPath, parsed } : undefined;
    }),
  );

  const active = parsedEntries
    .filter((item): item is { filePath: string; parsed: Stage4InvocationSummary } => item !== undefined)
    .sort((a, b) => compareInvocations(a.parsed, b.parsed));

  storeAgentsDirCache(cacheBucket, {
    dirMtimeNs,
    filterKey,
    activeFilePaths: active.map((item) => item.filePath),
  });
  return active.map((item) => item.parsed);
}

function groupGatesIntoRounds(entries: readonly InternalGateEntry[]): MutableRound[] {
  const rounds: MutableRound[] = [];

  for (const entry of entries) {
    const gate = entry.status;
    if (isDiffAuditGateName(gate.gateName)) continue;
    const current = rounds[rounds.length - 1];
    const gateMs = Date.parse(gate.createdAt);
    const prevMs = current ? Date.parse(current.lastGateAt) : Number.NaN;
    const withinWindow =
      Number.isFinite(gateMs)
      && Number.isFinite(prevMs)
      && Math.abs(gateMs - prevMs) <= ROUND_CLUSTER_WINDOW_MS;

    const sameTreeAndScope =
      current !== undefined
      && current.treeOid === gate.treeOid
      && current.scopeId === gate.scopeId;

    const canMergeIntoCurrent =
      sameTreeAndScope
      && !current.gateNames.has(gate.gateName)
      && (withinWindow || isAuditGateName(gate.gateName));

    const canReplaceColdCertGate =
      sameTreeAndScope
      && (current.scopeId === 'oracle'
        || current.scopeId === 'verified'
        || current.scopeId === 'final'
        || current.scopeId.startsWith('final-'))
      && !isAuditGateName(gate.gateName)
      && current.gateNames.has(gate.gateName)
      && current.sessionId === entry.sessionId
      && (current.replacedGateNames !== undefined
        ? !current.replacedGateNames.has(gate.gateName)
        : current.gates.length > 0 && current.gates.every((g) => g.passed));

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
    } else if (canReplaceColdCertGate) {
      const existingIdx = current.gates.findIndex((g) => g.gateName === gate.gateName);
      if (existingIdx >= 0) current.gates[existingIdx] = gate;
      else current.gates.push(gate);
      current.replacedGateNames ??= new Set<string>();
      current.replacedGateNames.add(gate.gateName);
      current.verifyDurationMs += entry.durationMs;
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

/**
 * Count distinct convergence rounds for `scopeId` (`'oracle'` in Stage 4,
 * `'verified'` in Stage 5) using the exact same round-grouping rules as the
 * convergence progress projector.
 */
export function countConvergenceRounds(
  gates: readonly ConvergenceGateRoundInput[],
  scopeId = 'oracle',
): number {
  const entries: InternalGateEntry[] = gates
    .filter((g) => g.scopeId === scopeId)
    .map((g) => ({
      status: {
        gateName: g.gateName,
        scopeId: g.scopeId,
        passed: g.passed,
        findingCount: 0,
        findings: [],
        treeOid: g.treeOid,
        createdAt: g.createdAt,
      },
      durationMs: 0,
      ...(g.sessionId !== undefined ? { sessionId: g.sessionId } : {}),
    }));
  return groupGatesIntoRounds(entries).length;
}

function findCoveringRoundSpan(
  round: Pick<MutableRound, 'scopeId' | 'startedAt' | 'sessionId'>,
  primaryScope: string,
  roundSpans: readonly InternalConvergenceSpan[],
): InternalConvergenceSpan | undefined {
  if (round.scopeId !== primaryScope || roundSpans.length === 0) return undefined;

  const spansToSearch =
    round.sessionId !== undefined
      ? roundSpans.filter((sp) => sp.sessionId === undefined || sp.sessionId === round.sessionId)
      : roundSpans;
  if (spansToSearch.length === 0) return undefined;

  const roundStartMs = Date.parse(round.startedAt);
  let strictMatch: InternalConvergenceSpan | undefined;
  let strictWidth = Number.POSITIVE_INFINITY;
  let strictStartDelta = Number.POSITIVE_INFINITY;
  for (const sp of spansToSearch) {
    const spStartMs = Date.parse(sp.startedAt);
    const spEndMs = sp.endedAt ? Date.parse(sp.endedAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(roundStartMs) && Number.isFinite(spStartMs)) {
      if (roundStartMs >= spStartMs && roundStartMs <= spEndMs) {
        const width = Number.isFinite(spEndMs) ? Math.max(0, spEndMs - spStartMs) : Number.POSITIVE_INFINITY;
        const startDelta = roundStartMs - spStartMs;
        const isBetter =
          strictMatch === undefined
          || width < strictWidth
          || (width === Number.POSITIVE_INFINITY && strictWidth === Number.POSITIVE_INFINITY && startDelta < strictStartDelta);
        if (isBetter) {
          strictMatch = sp;
          strictWidth = width;
          strictStartDelta = startDelta;
        }
      }
    } else if (sp.startedAt <= round.startedAt && (!sp.endedAt || round.startedAt <= sp.endedAt)) {
      if (strictMatch === undefined) strictMatch = sp;
    }
  }
  if (strictMatch !== undefined) return strictMatch;

  if (!Number.isFinite(roundStartMs)) return undefined;
  let nearestMatch: InternalConvergenceSpan | undefined;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const sp of spansToSearch) {
    const spStartMs = Date.parse(sp.startedAt);
    if (!Number.isFinite(spStartMs)) continue;
    const spEndMs = sp.endedAt ? Date.parse(sp.endedAt) : Number.POSITIVE_INFINITY;
    const distance =
      roundStartMs < spStartMs
        ? spStartMs - roundStartMs
        : roundStartMs > spEndMs
          ? roundStartMs - spEndMs
          : 0;
    if (distance <= ROUND_SPAN_TOLERANCE_MS && distance < nearestDistance) {
      nearestMatch = sp;
      nearestDistance = distance;
    }
  }
  return nearestMatch;
}

function findLastAttemptResetIndex(
  primaryRounds: readonly Stage4RoundView[],
  primaryRoundSpans: readonly (InternalConvergenceSpan | undefined)[],
): number {
  let lastAttempt: number | undefined;
  let lastResetIdx = 0;
  for (let i = 0; i < primaryRounds.length; i += 1) {
    const round = primaryRounds[i]!;
    const span = primaryRoundSpans[i];
    const spanAttempt =
      asOptionalNumber(span?.meta?.['sessionAttempt'])
      ?? asOptionalNumber(span?.meta?.['attempt']);
    const attempt = spanAttempt ?? round.resolver?.attempt;
    if (attempt === undefined) continue;
    if (lastAttempt !== undefined && (attempt < lastAttempt || (attempt === 1 && lastAttempt === 1))) {
      lastResetIdx = i;
    }
    lastAttempt = attempt;
  }
  return lastResetIdx;
}

function computeCurrentSessionRound(params: {
  readonly primaryRounds: readonly Stage4RoundView[];
  readonly primaryRoundSpans: readonly (InternalConvergenceSpan | undefined)[];
  readonly roundSpans: readonly InternalConvergenceSpan[];
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly lockAcquiredAt?: string;
  readonly runStatus: RunProcessStatus;
}): number {
  const {
    primaryRounds,
    primaryRoundSpans,
    roundSpans,
    activeSessionId,
    sessions,
    lockAcquiredAt,
    runStatus,
  } = params;
  const total = primaryRounds.length;
  if (total === 0) return 0;

  const latestRound = primaryRounds[total - 1]!;
  const latestSpan = primaryRoundSpans[total - 1];
  const latestSessionId =
    activeSessionId
    ?? latestRound.sessionId
    ?? sessions?.[sessions.length - 1]?.sessionId;

  const latestSpanSessionAttempt = asOptionalNumber(latestSpan?.meta?.['sessionAttempt']);
  if (latestSpanSessionAttempt !== undefined && latestSpanSessionAttempt >= 1) {
    const spanSessionId = latestSpan?.sessionId ?? latestRound.sessionId;
    if (activeSessionId && spanSessionId && spanSessionId !== activeSessionId) {
      return 0;
    }
    return Math.floor(latestSpanSessionAttempt);
  }

  if (latestSessionId) {
    const inLatestSession: Stage4RoundView[] = [];
    const inLatestSessionSpans: (InternalConvergenceSpan | undefined)[] = [];
    for (let i = 0; i < total; i += 1) {
      if (primaryRounds[i]!.sessionId === latestSessionId) {
        inLatestSession.push(primaryRounds[i]!);
        inLatestSessionSpans.push(primaryRoundSpans[i]);
      }
    }
    if (inLatestSession.length < total) {
      if (inLatestSession.length === 0) return 0;
      const resetIdx = findLastAttemptResetIndex(inLatestSession, inLatestSessionSpans);
      return inLatestSession.length - resetIdx;
    }
  }

  const resetIdx = findLastAttemptResetIndex(primaryRounds, primaryRoundSpans);
  if (resetIdx > 0) return total - resetIdx;

  if (runStatus === 'running' && lockAcquiredAt !== undefined) {
    const lockMs = Date.parse(lockAcquiredAt);
    if (Number.isFinite(lockMs)) {
      const sinceLock = primaryRounds.filter((r) => {
        const ts = Date.parse(r.startedAt);
        return Number.isFinite(ts) && ts >= lockMs - 2_000;
      }).length;
      if (sinceLock > 0 && sinceLock < total) return sinceLock;
      if (sinceLock === 0) {
        const hasLiveRoundSpanSinceLock = roundSpans.some((sp) => {
          const ts = Date.parse(sp.startedAt);
          return Number.isFinite(ts) && ts >= lockMs - 2_000;
        });
        if (hasLiveRoundSpanSinceLock) return 0;
      }
    }
  }

  return total;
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

function attachStage5WorkPackages(
  rounds: MutableRound[],
  spans: readonly InternalConvergenceSpan[],
  invocations: readonly Stage4InvocationSummary[],
  activeInvocations: readonly Stage4InvocationSummary[],
): void {
  const packagesByBatch = new Map<MutableRound, Map<number, Map<string, Stage5WorkPackageSummary>>>();
  const candidates = [...invocations, ...activeInvocations];
  const invocationsById = new Map(
    candidates.flatMap((inv) => (inv.id ? [[inv.id, inv] as const] : [])),
  );
  const invocationsByTask = new Map<string, Stage4InvocationSummary[]>();
  for (const inv of candidates) {
    if (!inv.taskId) continue;
    const list = invocationsByTask.get(inv.taskId) ?? [];
    list.push(inv);
    invocationsByTask.set(inv.taskId, list);
  }

  for (const span of spans) {
    if (span.kind !== 'stage5-resolver') continue;
    const roundIndex = rounds.findLastIndex((round) => round.startedAt <= span.startedAt);
    if (roundIndex < 0) continue;

    const meta = span.meta ?? {};
    const workPackageId = asOptionalString(meta['workPackageId']);
    if (!workPackageId) continue;
    const index = Math.max(0, asNumber(meta['workPackageIndex']));
    const total = Math.max(index + 1, asNumber(meta['totalWorkPackages']));
    const roundNumber = asOptionalNumber(meta['round']);
    const taskId =
      span.taskId
      ?? (roundNumber !== undefined
        ? `stage5-wp-${workPackageId}-r${roundNumber}`
        : undefined);
    const matchingInvocations = taskId ? invocationsByTask.get(taskId) ?? [] : [];
    const invocation =
      (span.invocationId ? invocationsById.get(span.invocationId) : undefined)
      ?? [...matchingInvocations].sort(compareInvocations).at(-1);
    const status: Stage5WorkPackageSummary['status'] =
      span.status === 'running'
        ? 'running'
        : span.status === 'failed'
          ? 'failed'
          : span.status === 'cancelled'
            ? 'cancelled'
            : 'completed';
    const title = asOptionalString(meta['title']) ?? span.label ?? workPackageId;
    const workPackage: Stage5WorkPackageSummary = {
      workPackageId,
      index,
      total,
      title,
      status,
      startedAt: span.startedAt,
      ...(invocation?.id !== undefined ? { invocationId: invocation.id } : {}),
      ...(invocation?.status !== undefined ? { resolverStatus: invocation.status } : {}),
      ...(invocation?.model !== undefined ? { model: invocation.model } : {}),
      ...(span.durationMs !== undefined ? { durationMs: span.durationMs } : {}),
      ...(invocation?.costUsd !== undefined ? { costUsd: invocation.costUsd } : {}),
      ...(invocation?.error ?? asOptionalString(meta['error'])
        ? { error: invocation?.error ?? asOptionalString(meta['error']) }
        : {}),
    };
    const target = rounds[roundIndex]!;
    const batchAttempt = roundNumber ?? 0;
    const byAttempt =
      packagesByBatch.get(target) ?? new Map<number, Map<string, Stage5WorkPackageSummary>>();
    const workPackages = byAttempt.get(batchAttempt) ?? new Map<string, Stage5WorkPackageSummary>();
    const existing = workPackages.get(workPackageId);
    if (!existing || existing.startedAt <= workPackage.startedAt) {
      workPackages.set(workPackageId, workPackage);
    }
    byAttempt.set(batchAttempt, workPackages);
    packagesByBatch.set(target, byAttempt);
  }

  for (const [round, byAttempt] of packagesByBatch) {
    round.workPackageBatches = [...byAttempt.entries()]
      .sort(([a], [b]) => a - b)
      .map(([attempt, packagesById]) => ({
        attempt,
        workPackages: [...packagesById.values()].sort(
          (a, b) => a.index - b.index || a.workPackageId.localeCompare(b.workPackageId),
        ),
      }));
  }
}

function isTerminalWaveOutcomeStatus(value: unknown): value is Exclude<Stage4WaveWorkerStatus, 'running' | 'completed'> {
  return (
    value === 'merged'
    || value === 'conflicted'
    || value === 'regressed'
    || value === 'no-edits'
    || value === 'failed'
  );
}

function isConvergenceSpanLive(
  span: InternalConvergenceSpan,
  isRunLive: boolean,
  activeSessionId: string | undefined,
  lockAcquiredAt: string | undefined,
): boolean {
  if (!isRunLive || span.status !== 'running') return false;
  if (span.sessionId && activeSessionId) {
    return span.sessionId === activeSessionId;
  }
  if ((!span.sessionId || !activeSessionId) && lockAcquiredAt) {
    const spanMs = Date.parse(span.startedAt);
    const lockMs = Date.parse(lockAcquiredAt);
    if (Number.isFinite(spanMs) && Number.isFinite(lockMs) && spanMs < lockMs) {
      return false;
    }
  }
  return true;
}

function buildWaveSummaryFromSpans(params: {
  readonly waveSpan: InternalConvergenceSpan;
  readonly workerSpans: readonly InternalConvergenceSpan[];
  readonly mergeSpan?: InternalConvergenceSpan;
  readonly isWaveLive: boolean;
  readonly invocationsById: ReadonlyMap<string, Stage4InvocationSummary>;
  readonly activeResolvers: readonly Stage4InvocationSummary[];
}): Stage4WaveSummary {
  const { waveSpan, workerSpans, mergeSpan, isWaveLive, invocationsById, activeResolvers } = params;

  const outcomeByClusterId = new Map<string, Record<string, unknown>>();
  const outcomeByIndex = new Map<number, Record<string, unknown>>();
  const rawOutcomes = mergeSpan?.meta?.['outcomes'];
  if (Array.isArray(rawOutcomes)) {
    for (const item of rawOutcomes) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const cid = asOptionalString(rec['clusterId']);
      const cidx = asOptionalNumber(rec['clusterIndex']);
      if (cid) outcomeByClusterId.set(cid, rec);
      if (cidx !== undefined) outcomeByIndex.set(cidx, rec);
    }
  }

  const sortedWorkerSpans = [...workerSpans].sort((a, b) => {
    const aIdx = asOptionalNumber(a.meta?.['clusterIndex']) ?? Number.MAX_SAFE_INTEGER;
    const bIdx = asOptionalNumber(b.meta?.['clusterIndex']) ?? Number.MAX_SAFE_INTEGER;
    return aIdx - bIdx || a.startedAt.localeCompare(b.startedAt);
  });

  const claimedActiveIndices = new Set<number>();
  const workers: Stage4WaveWorkerSummary[] = [];

  if (sortedWorkerSpans.length > 0) {
    for (let i = 0; i < sortedWorkerSpans.length; i += 1) {
      const ws = sortedWorkerSpans[i]!;
      const meta = ws.meta ?? {};
      const clusterIndex = asOptionalNumber(meta['clusterIndex']) ?? i;
      const clusterId = asOptionalString(meta['clusterId']) ?? `cluster-${clusterIndex + 1}`;
      const label = asOptionalString(meta['label']) ?? ws.label ?? clusterId;
      const families = asStringArray(meta['families']);
      const itemCount = Math.max(0, asNumber(meta['itemCount']));
      const targetUnits = asStringArray(meta['targetUnits']);
      const mergeOutcome = outcomeByClusterId.get(clusterId) ?? outcomeByIndex.get(clusterIndex);

      let invocationId =
        ws.invocationId
        ?? asOptionalString(meta['invocationId'])
        ?? asOptionalString(mergeOutcome?.['invocationId']);
      let matchedInv = invocationId ? invocationsById.get(invocationId) : undefined;

      if (!matchedInv && ws.status === 'running' && isWaveLive) {
        const candidateIdx = activeResolvers.findIndex(
          (inv, idx) => !claimedActiveIndices.has(idx) && (!inv.id || !invocationId || inv.id === invocationId),
        );
        if (candidateIdx >= 0) {
          claimedActiveIndices.add(candidateIdx);
          matchedInv = activeResolvers[candidateIdx]!;
          invocationId ??= matchedInv.id;
        }
      }

      const rawMergeStatus = mergeOutcome?.['status'];
      const rawWorkerStatus = meta['workerStatus'];
      let status: Stage4WaveWorkerStatus;
      if (isTerminalWaveOutcomeStatus(rawMergeStatus)) status = rawMergeStatus;
      else if (ws.status === 'running') status = isWaveLive ? 'running' : 'failed';
      else if (ws.status === 'failed' || ws.status === 'cancelled' || rawWorkerStatus === 'failed') status = 'failed';
      else if (rawWorkerStatus === 'no-edits') status = 'no-edits';
      else status = 'completed';

      const durationMs =
        asOptionalNumber(mergeOutcome?.['durationMs'])
        ?? asOptionalNumber(meta['durationMs'])
        ?? matchedInv?.durationMs
        ?? ws.durationMs;
      const costUsd =
        asOptionalNumber(mergeOutcome?.['costUsd'])
        ?? asOptionalNumber(meta['costUsd'])
        ?? matchedInv?.costUsd;
      const model =
        asOptionalString(mergeOutcome?.['model'])
        ?? asOptionalString(meta['model'])
        ?? matchedInv?.model;
      const startedAt = matchedInv?.startedAt ?? ws.startedAt;
      const completedAt = ws.endedAt ?? (matchedInv && matchedInv.status !== 'running' ? matchedInv.createdAt : undefined);
      const summary = asOptionalString(mergeOutcome?.['summary']) ?? asOptionalString(meta['summary']);
      const rawError =
        asOptionalString(mergeOutcome?.['error'])
        ?? asOptionalString(meta['error'])
        ?? matchedInv?.error;
      const error = rawError ? cleanAndTruncate(rawError, MAX_ERROR_CHARS) : undefined;

      workers.push({
        clusterId,
        clusterIndex,
        label,
        families,
        itemCount,
        targetUnits,
        status,
        ...(invocationId !== undefined ? { invocationId } : {}),
        ...(durationMs !== undefined ? { durationMs: Math.max(0, durationMs) } : {}),
        ...(costUsd !== undefined ? { costUsd: Math.max(0, costUsd) } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(error !== undefined ? { error } : {}),
      });
    }
  } else if (Array.isArray(waveSpan.meta?.['clusters'])) {
    const rawClusters = waveSpan.meta['clusters'] as unknown[];
    for (let i = 0; i < rawClusters.length; i += 1) {
      const item = rawClusters[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const clusterIndex = asOptionalNumber(rec['clusterIndex']) ?? i;
      const clusterId = asOptionalString(rec['clusterId']) ?? `cluster-${clusterIndex + 1}`;
      const label = asOptionalString(rec['label']) ?? clusterId;
      const matchedInv = isWaveLive ? activeResolvers[i] : undefined;
      workers.push({
        clusterId,
        clusterIndex,
        label,
        families: asStringArray(rec['families']),
        itemCount: Math.max(0, asNumber(rec['itemCount'])),
        targetUnits: asStringArray(rec['targetUnits']),
        status: waveSpan.status === 'running'
          ? (isWaveLive ? 'running' : 'failed')
          : waveSpan.status === 'ok'
            ? 'completed'
            : 'failed',
        ...(matchedInv?.id !== undefined ? { invocationId: matchedInv.id } : {}),
        ...(matchedInv?.model !== undefined ? { model: matchedInv.model } : {}),
        startedAt: matchedInv?.startedAt ?? waveSpan.startedAt,
      });
    }
  }

  let mergeStatus: Stage4WaveSummary['mergeStatus'];
  if (mergeSpan) {
    if (mergeSpan.status === 'running' && isWaveLive) mergeStatus = 'merging';
    else if (mergeSpan.status === 'ok') mergeStatus = 'completed';
    else mergeStatus = 'failed';
  } else if (waveSpan.status === 'ok') {
    mergeStatus = 'completed';
  } else if (isWaveLive) {
    mergeStatus = 'pending';
  } else {
    mergeStatus = 'failed';
  }

  const runningCount = workers.filter((w) => w.status === 'running').length;
  const promotedCount =
    asOptionalNumber(mergeSpan?.meta?.['promotedCount'])
    ?? workers.filter((w) => w.status === 'merged').length;
  const skippedCount =
    asOptionalNumber(mergeSpan?.meta?.['skippedCount'])
    ?? workers.filter((w) => w.status === 'conflicted' || w.status === 'regressed').length;
  const clusterCount = Math.max(workers.length, asNumber(waveSpan.meta?.['clusterCount']));

  return { clusterCount, runningCount, promotedCount, skippedCount, mergeStatus, workers };
}

function attachWavesToRounds(params: {
  readonly stage: ConvergenceStage;
  readonly rounds: MutableRound[];
  readonly spans: readonly InternalConvergenceSpan[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
  readonly isSpanLive: (span: InternalConvergenceSpan) => boolean;
}): void {
  const { stage, rounds, spans, invocations, activeInvocations, isSpanLive } = params;
  if (stage !== 4 || rounds.length === 0) return;

  const invocationsById = new Map<string, Stage4InvocationSummary>();
  for (const inv of invocations) if (inv.id) invocationsById.set(inv.id, inv);
  for (const inv of activeInvocations) if (inv.id) invocationsById.set(inv.id, inv);
  const activeResolvers = activeInvocations.filter((inv) => inv.role === 'resolver');

  const waveSpans = spans.filter((sp) => sp.kind === 'stage4-wave');
  const workerSpansByParent = new Map<string, InternalConvergenceSpan[]>();
  const mergeSpanByParent = new Map<string, InternalConvergenceSpan>();

  for (const sp of spans) {
    if (!sp.parentSpanId) continue;
    if (sp.kind === 'stage4-wave-worker') {
      const list = workerSpansByParent.get(sp.parentSpanId) ?? [];
      list.push(sp);
      workerSpansByParent.set(sp.parentSpanId, list);
    } else if (sp.kind === 'stage4-wave-merge') {
      mergeSpanByParent.set(sp.parentSpanId, sp);
    }
  }

  for (const waveSpan of waveSpans) {
    const waveTs = waveSpan.startedAt;
    const waveTree = asOptionalString(waveSpan.meta?.['verifiedTree']);
    let matchedIdx = -1;
    for (let i = 0; i < rounds.length; i += 1) {
      const round = rounds[i]!;
      const nextRound = rounds[i + 1];
      if (round.startedAt <= waveTs && (!nextRound || waveTs <= nextRound.startedAt)) {
        matchedIdx = i;
      }
    }
    if (matchedIdx < 0 && waveTree) {
      matchedIdx = rounds.findLastIndex((r) => r.treeOid === waveTree);
    }
    if (matchedIdx < 0) continue;

    const target = rounds[matchedIdx]!;
    const isLatestRound = matchedIdx === rounds.length - 1;
    const isWaveLive = isLatestRound && isSpanLive(waveSpan);
    target.wave = buildWaveSummaryFromSpans({
      waveSpan,
      workerSpans: workerSpansByParent.get(waveSpan.spanId) ?? [],
      mergeSpan: mergeSpanByParent.get(waveSpan.spanId),
      isWaveLive,
      invocationsById,
      activeResolvers: isWaveLive ? activeResolvers : [],
    });
  }

  const latestRound = rounds[rounds.length - 1]!;
  if (!latestRound.wave && activeResolvers.length > 1) {
    const roundActive = activeResolvers.filter(
      (inv) => (inv.startedAt ?? inv.createdAt) >= latestRound.startedAt,
    );
    if (roundActive.length > 1) {
      latestRound.wave = {
        clusterCount: roundActive.length,
        runningCount: roundActive.length,
        promotedCount: 0,
        skippedCount: 0,
        mergeStatus: 'pending',
        workers: roundActive.map((inv, idx) => ({
          clusterId: `worker-${idx + 1}`,
          clusterIndex: idx,
          label: `Worker ${idx + 1}`,
          families: [],
          itemCount: 0,
          targetUnits: [],
          status: 'running',
          ...(inv.id !== undefined ? { invocationId: inv.id } : {}),
          ...(inv.model !== undefined ? { model: inv.model } : {}),
          ...(inv.startedAt !== undefined ? { startedAt: inv.startedAt } : {}),
        })),
      };
    }
  }
}

function buildLatestGates(rounds: readonly MutableRound[]): readonly Stage4GateStatus[] {
  if (rounds.length === 0) return [];
  const latestRound = rounds[rounds.length - 1]!;
  const byName = new Map<string, Stage4GateStatus>();
  for (const gate of latestRound.gates) byName.set(gate.gateName, gate);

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
    .map(([unitId, data]) => ({ unitId, count: data.count, byKind: data.byKind }))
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

function computeActiveElapsedMs(params: {
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly runStatus?: RunProcessStatus;
  readonly sessions?: readonly SessionSummary[];
  readonly gates: readonly InternalGateEntry[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
}): number {
  const { startedAt, updatedAt, sessions, gates, invocations, activeInvocations } = params;
  if (!startedAt || !updatedAt) return 0;
  const sStart = Date.parse(startedAt);
  const sEnd = Date.parse(updatedAt);
  if (!Number.isFinite(sStart) || !Number.isFinite(sEnd) || sEnd <= sStart) return 0;

  if (sessions && sessions.length > 0) {
    let total = 0;
    for (const session of sessions) {
      const sesStart = Date.parse(session.startedAt);
      const sesEnd = session.endedAt ? Date.parse(session.endedAt) : sEnd;
      if (!Number.isFinite(sesStart) || !Number.isFinite(sesEnd)) continue;
      const overlapStart = Math.max(sStart, sesStart);
      const overlapEnd = Math.min(sEnd, sesEnd);
      if (overlapEnd > overlapStart) total += overlapEnd - overlapStart;
    }
    return total > 0 ? total : Math.max(0, sEnd - sStart);
  }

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
  for (const activeInv of activeInvocations) {
    if (activeInv.startedAt) {
      const activeStart = Date.parse(activeInv.startedAt);
      if (Number.isFinite(activeStart)) intervals.push([activeStart, Math.max(activeStart, sEnd)]);
    }
  }
  if (intervals.length === 0) return Math.max(0, sEnd - sStart);

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (params.runStatus === 'running') {
    const lastIntervalEnd = intervals.reduce((m, iv) => Math.max(m, iv[1]), sStart);
    if (sEnd > lastIntervalEnd && sEnd - lastIntervalEnd <= PAUSE_GAP_THRESHOLD_MS) {
      intervals.push([lastIntervalEnd, sEnd]);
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
  return Math.min(activeMs, Math.max(0, sEnd - sStart));
}

function buildConvergenceSubsteps(params: {
  readonly stage: ConvergenceStage;
  readonly status: Stage4PhaseStatus;
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly rounds: readonly Stage4RoundView[];
  readonly latestGates: readonly Stage4GateStatus[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
  readonly openObligations: Stage4OpenObligationsSummary;
}): readonly Stage4SubstepSummary[] {
  const {
    stage,
    status,
    runStatus,
    safePointNames,
    rounds,
    latestGates,
    invocations,
    activeInvocations,
    openObligations,
  } = params;
  const isRunning = runStatus === 'running';
  const isTerminalFail = runStatus === 'failed' || runStatus === 'stopped';
  const latestRound = rounds[rounds.length - 1];
  const resolverDuration = invocations
    .filter((i) => i.role === 'resolver' || i.role === 'architect')
    .reduce((s, i) => s + (i.durationMs ?? 0), 0);
  const verifyGateDuration = rounds.reduce((s, r) => s + (r.verifyDurationMs ?? 0), 0);

  if (stage === 4) {
    const hasOracle = safePointNames.has('oracle') || safePointNames.has('verified') || safePointNames.has('final');
    const latestPassed = latestRound !== undefined && latestRound.passed;
    const detGates = latestGates.filter((g) => !isOracleGateName(g.gateName) && !isAuditGateName(g.gateName));
    const detPassed = detGates.length > 0 && detGates.every((g) => g.passed);
    const diffAuditorDuration = invocations
      .filter((i) => i.role === 'auditor')
      .reduce((s, i) => s + (i.durationMs ?? 0), 0);

    const detStatus: Stage4SubstepSummary['status'] =
      hasOracle || latestPassed || detPassed
        ? 'done'
        : isRunning && (status === 'verifying' || status === 'resolving')
          ? 'active'
          : isTerminalFail && detGates.some((g) => !g.passed)
            ? 'failed'
            : 'pending';
    const oracleStatus: Stage4SubstepSummary['status'] =
      hasOracle || latestPassed
        ? 'done'
        : isRunning && (status === 'verifying' || status === 'resolving' || status === 'auditing')
          ? 'active'
          : isTerminalFail && rounds.length > 0 && !latestPassed
            ? 'failed'
            : 'pending';
    const safeOracleStatus: Stage4SubstepSummary['status'] =
      hasOracle || (status === 'passed' && runStatus === 'completed')
        ? 'done'
        : isTerminalFail && !hasOracle
          ? 'failed'
          : 'pending';

    return [
      { key: 'verify', label: 'Build, Lint & Test', status: detStatus, durationMs: verifyGateDuration },
      { key: 'oracle', label: 'Oracle Convergence', status: oracleStatus, durationMs: resolverDuration + diffAuditorDuration },
      { key: 'safe-oracle', label: 'Oracle Safe Point', status: safeOracleStatus, durationMs: 0 },
    ];
  }

  const hasVerified = safePointNames.has('verified');
  const hasFinal = safePointNames.has('final');
  const nonAuditGates = latestRound
    ? latestRound.gates.filter((g) => !isAuditGateName(g.gateName))
    : [];
  const latestNonAuditPassed =
    nonAuditGates.length > 0 && nonAuditGates.every((g) => g.passed);
  const auditGate = latestGates.find((g) => isAuditGateName(g.gateName));

  const roleStats = (matcher: (role: string) => boolean): {
    readonly count: number;
    readonly anyOk: boolean;
    readonly anyFailed: boolean;
    readonly active: boolean;
    readonly durationMs: number;
  } => {
    const matched = invocations.filter((i) => matcher(i.role));
    const active =
      activeInvocations.some((a) => matcher(a.role)) || matched.some((i) => i.status === 'running');
    return {
      count: matched.length,
      anyOk: matched.some((i) => i.status === 'ok'),
      anyFailed: matched.length > 0 && matched[matched.length - 1]!.status === 'failed',
      active,
      durationMs: matched.reduce((s, i) => s + (i.durationMs ?? 0), 0),
    };
  };

  const auditorStats = roleStats((r) => r === 'auditor');
  const auditStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || (auditGate?.passed === true)
      ? 'done'
      : isRunning && (auditorStats.active || status === 'auditing')
        ? 'active'
        : isTerminalFail && (auditGate?.passed === false || auditorStats.anyFailed)
          ? 'failed'
          : 'pending';

  const verifyStatus: Stage4SubstepSummary['status'] =
    hasVerified || hasFinal || latestNonAuditPassed
      ? 'done'
      : isRunning && (status === 'verifying' || status === 'resolving')
        ? 'active'
        : isTerminalFail && rounds.length > 0 && !latestNonAuditPassed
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
    { key: 'cross-unit-audit', label: 'Cross-Unit Audit', status: auditStatus, durationMs: auditorStats.durationMs + resolverDuration },
    { key: 'verify', label: 'Oracle Guard & Cold Verify', status: verifyStatus, durationMs: verifyGateDuration },
    { key: 'obligations', label: 'Obligations Closure', status: obligationsStatus, durationMs: 0 },
    { key: 'e2e', label: 'E2E Testing', status: e2eStatus, durationMs: e2eStats.durationMs },
    { key: 'docs', label: 'Documentation', status: docsStatus, durationMs: docsStats.durationMs },
    { key: 'polish', label: 'Idiomatic Polish', status: polishStatus, durationMs: polishStats.durationMs },
    { key: 'final', label: 'Final Safe Point', status: finalStatus, durationMs: 0 },
  ];
}

function resolveConvergenceStatus(params: {
  readonly stage: ConvergenceStage;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly rounds: readonly Stage4RoundView[];
  readonly latestGates: readonly Stage4GateStatus[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
}): Stage4PhaseStatus {
  const { stage, currentStage, runStatus, safePointNames, rounds, latestGates, activeInvocations } = params;
  const latestRound = rounds[rounds.length - 1];
  const latestPassed = latestRound !== undefined && latestRound.passed;

  if (stage === 4) {
    if (
      safePointNames.has('oracle')
      || safePointNames.has('verified')
      || safePointNames.has('final')
      || currentStage >= 5
      || (runStatus === 'completed' && (rounds.length === 0 || latestPassed))
    ) {
      return 'passed';
    }
    if (runStatus === 'failed' || runStatus === 'stopped') {
      return 'failed';
    }
    if (activeInvocations.length > 0) {
      if (activeInvocations.some((inv) => inv.role === 'resolver' || inv.role === 'architect')) {
        return 'resolving';
      }
      if (activeInvocations.some((inv) => inv.role === 'auditor')) return 'auditing';
    }
    if (
      latestRound?.wave
      && (latestRound.wave.runningCount > 0 || latestRound.wave.mergeStatus === 'merging')
    ) {
      return 'resolving';
    }
    return latestPassed ? 'passed' : 'verifying';
  }

  if (safePointNames.has('final') || (runStatus === 'completed' && (rounds.length === 0 || latestPassed))) {
    return 'passed';
  }
  if (runStatus === 'failed' || runStatus === 'stopped') {
    if (runStatus === 'stopped' && safePointNames.has('verified') && latestPassed) {
      return 'passed';
    }
    return 'failed';
  }
  if (activeInvocations.length > 0) {
    if (activeInvocations.some((inv) => inv.role === 'resolver' || inv.role === 'architect')) {
      return 'resolving';
    }
    if (activeInvocations.some((inv) => inv.role === 'auditor')) return 'auditing';
    return 'finalizing';
  }
  if (safePointNames.has('verified')) return 'finalizing';
  if (latestPassed) {
    const hasPassedAudit = latestGates.some((g) => isAuditGateName(g.gateName) && g.passed);
    return hasPassedAudit ? 'finalizing' : 'auditing';
  }
  return 'verifying';
}

function createMinimalView(params: {
  readonly stage: ConvergenceStage;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePointNames: ReadonlySet<string>;
  readonly maxConvergenceRounds?: number;
}): Stage4ProgressView {
  const status = resolveConvergenceStatus({
    stage: params.stage,
    currentStage: params.currentStage,
    runStatus: params.runStatus,
    safePointNames: params.safePointNames,
    rounds: [],
    latestGates: [],
    activeInvocations: [],
  });
  const openObligations: Stage4OpenObligationsSummary = { total: 0, byUnit: [], byKind: {}, items: [] };
  return {
    status,
    currentRound: 0,
    ...(params.maxConvergenceRounds !== undefined ? { maxRounds: params.maxConvergenceRounds } : {}),
    totalCostUsd: 0,
    totalDurationMs: 0,
    elapsedMs: 0,
    activeElapsedMs: 0,
    calendarElapsedMs: 0,
    currentSessionRound: 0,
    latestGates: [],
    rounds: [],
    activeInvocations: [],
    openObligations,
    substeps: buildConvergenceSubsteps({
      stage: params.stage,
      status,
      runStatus: params.runStatus,
      safePointNames: params.safePointNames,
      rounds: [],
      latestGates: [],
      invocations: [],
      activeInvocations: [],
      openObligations,
    }),
    finalizationInvocations: [],
  };
}

/**
 * Query `<stateDir>/run.db` strictly read-only to construct a live
 * `Stage4ProgressView` for either Stage 4 (`stage: 4`) or Stage 5 (`stage: 5`).
 */
export async function loadConvergenceProgress(
  options: LoadConvergenceProgressOptions,
): Promise<Stage4ProgressView | undefined> {
  const { stage } = options;
  const primaryScope = primaryScopeForStage(stage);
  const safePointNames = new Set(options.safePoints.map((sp) => sp.name));
  const hasStageSafePoint =
    stage === 4
      ? safePointNames.has('oracle')
      : safePointNames.has('verified') || safePointNames.has('final');

  const minimalOrUndefined = (): Stage4ProgressView | undefined =>
    options.currentStage >= stage || hasStageSafePoint
      ? createMinimalView({
          stage,
          currentStage: options.currentStage,
          runStatus: options.runStatus,
          safePointNames,
          maxConvergenceRounds: options.maxConvergenceRounds,
        })
      : undefined;

  if (!(await fileExists(options.dbPath))) {
    return minimalOrUndefined();
  }

  let db: DatabaseSync | undefined;
  let gateEntries: InternalGateEntry[] = [];
  let invocations: Stage4InvocationSummary[] = [];
  let stageSpans: InternalConvergenceSpan[] = [];
  let openObligations: Stage4OpenObligationsSummary = { total: 0, byUnit: [], byKind: {}, items: [] };
  let generation = 0;

  try {
    db = new DatabaseSync(options.dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');

    const metaRow = db.prepare('SELECT generation FROM run_meta LIMIT 1').get() as RawRow | undefined;
    if (!metaRow) return minimalOrUndefined();
    generation = asNumber(metaRow['generation']);

    const gateDurCol = hasColumn(db, 'gate_results', 'duration_ms') ? 'duration_ms' : '0 AS duration_ms';
    const gateSessCol = hasColumn(db, 'gate_results', 'session_id') ? 'session_id' : 'NULL AS session_id';

    const gateWhere =
      stage === 4
        ? `(id LIKE 'stage4:%' OR (scope_kind = 'workspace' AND id NOT LIKE 'stage5:%') OR (scope_kind = 'stage' AND scope_id = 'oracle' AND id NOT LIKE 'stage5:%'))`
        : `(
             id LIKE 'stage5:%'
             OR (scope_kind = 'stage' AND id NOT LIKE 'stage4:%' AND scope_id NOT IN ('stage0', 'stage1', 'stage2', 'stage3', 'oracle'))
           )`;

    const gateRows = db
      .prepare(
        `SELECT scope_id, gate_name, tree_oid, passed, findings_json, ${gateDurCol}, ${gateSessCol}, created_at
         FROM gate_results
         WHERE generation = ? AND ${gateWhere}
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(generation) as RawRow[];

    const stageTag = `stage${stage}`;
    const invRows = db
      .prepare(
        `SELECT *
         FROM invocations
         WHERE generation = ?
           AND (stage = ? OR CAST(stage AS TEXT) = ?)
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(generation, stage, stageTag) as RawRow[];

    const spanSessCol =
      hasTable(db, 'activity_spans') && hasColumn(db, 'activity_spans', 'session_id')
        ? 'session_id'
        : 'NULL AS session_id';
    const spanTaskCol =
      hasTable(db, 'activity_spans') && hasColumn(db, 'activity_spans', 'task_id')
        ? 'task_id'
        : 'NULL AS task_id';
    const spanKinds =
      stage === 4
        ? `'stage4-round', 'stage4-wave', 'stage4-wave-worker', 'stage4-wave-merge', 'stage4-resolver', 'stage4-merge-resolve', 'stage4-diff-audit'`
        : `'stage5-round', 'stage5-resolver', 'stage5-merge-resolve', 'stage5-audit', 'stage5-audit-shard', 'stage5-e2e', 'stage5-docs', 'stage5-polish'`;
    const spanRows = hasTable(db, 'activity_spans')
      ? (db
          .prepare(
            `SELECT span_id, parent_span_id, kind, label, invocation_id, ${spanTaskCol}, ${spanSessCol}, status, started_at, ended_at, duration_ms, meta_json
             FROM activity_spans
             WHERE generation = ?
               AND stage = ?
               AND kind IN (${spanKinds})
             ORDER BY started_at ASC, rowid ASC`,
          )
          .all(generation, stage) as RawRow[])
      : [];

    gateEntries = gateRows.map((row) => {
      const { findingCount, findings } = parseGateFindings(row['findings_json']);
      const sessionId = asOptionalString(row['session_id']);
      return {
        status: {
          gateName: asString(row['gate_name']),
          scopeId: asString(row['scope_id']) || primaryScope,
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
      const taskId = asOptionalString(row['task_id']);
      const pending = row['pending'] === 1;
      const model = asOptionalString(row['model']);
      const rawError = asOptionalString(row['error']);
      const durationMs = Math.max(0, asNumber(row['duration_ms']));
      const createdAt = asString(row['created_at']);
      const startedAt = computeInvocationStartedAt(createdAt, durationMs, asOptionalString(row['started_at']));
      return {
        ...(id !== undefined ? { id } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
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

    stageSpans = spanRows.map((row) => {
      const parentSpanId = asOptionalString(row['parent_span_id']);
      const label = asOptionalString(row['label']);
      const invocationId = asOptionalString(row['invocation_id']);
      const taskId = asOptionalString(row['task_id']);
      const sessionId = asOptionalString(row['session_id']);
      const endedAt = asOptionalString(row['ended_at']);
      const durationMs = asOptionalNumber(row['duration_ms']);
      const meta = parseMetaJson(row['meta_json']);
      return {
        spanId: asString(row['span_id']),
        ...(parentSpanId !== undefined ? { parentSpanId } : {}),
        kind: asString(row['kind']),
        ...(label !== undefined ? { label } : {}),
        ...(invocationId !== undefined ? { invocationId } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        status: asString(row['status']) || 'running',
        startedAt: asString(row['started_at']),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(durationMs !== undefined ? { durationMs: Math.max(0, durationMs) } : {}),
        ...(meta !== undefined ? { meta } : {}),
      };
    });

    const hasDbActivity =
      gateEntries.length > 0
      || invocations.length > 0
      || stageSpans.length > 0
      || options.currentStage >= stage
      || hasStageSafePoint;

    if (!hasDbActivity) return undefined;
    openObligations = queryOpenObligations(db);
  } catch {
    return minimalOrUndefined();
  } finally {
    db?.close();
  }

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
    if (isDiffAuditGateName(g.status.gateName)) continue;
    const ms = Date.parse(g.status.createdAt);
    if (Number.isFinite(ms) && ms > latestGateMs) {
      latestGateMs = ms;
      latestGateAt = g.status.createdAt;
    }
  }

  let activeInvocations: Stage4InvocationSummary[] = [];
  let lockAcquiredAt: string | undefined;
  if (options.runStatus === 'running') {
    const completedIds = new Set(
      invocations.flatMap((inv) => (inv.id && inv.status !== 'unsettled' ? [inv.id] : [])),
    );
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
    const activeMetas = await findActiveConvergenceMetas(options.stateDir, {
      stage,
      generation,
      completedIds,
      latestGateAt,
      lockAcquiredAt,
      lockPid,
      activeSessionId: options.activeSessionId,
      hostname: options.hostname,
      isPidAlive: options.isPidAlive,
    });
    invocations = invocations.map((inv) =>
      inv.status === 'unsettled'
      && isPendingDispatchLive(inv.startedAt ?? inv.createdAt, inv.sessionId, options.activeSessionId, lockAcquiredAt)
        ? { ...inv, status: 'running', error: undefined }
        : inv,
    );

    const invById = new Map(invocations.flatMap((inv) => (inv.id ? [[inv.id, inv] as const] : [])));
    const activeById = new Map<string, Stage4InvocationSummary>();
    const anonymousActive: Stage4InvocationSummary[] = [];
    for (const meta of activeMetas) {
      if (meta.id) {
        const receipt = invById.get(meta.id);
        if (receipt) {
          if (receipt.status === 'running') {
            activeById.set(meta.id, {
              ...receipt,
              hasLogFile: Boolean(meta.hasLogFile || receipt.hasLogFile),
            });
          }
        } else {
          activeById.set(meta.id, meta);
        }
      } else {
        anonymousActive.push(meta);
      }
    }
    for (const inv of invocations) {
      if (inv.status === 'running' && inv.id && !activeById.has(inv.id)) {
        activeById.set(inv.id, inv);
      }
    }
    activeInvocations = [...activeById.values(), ...anonymousActive].sort(compareInvocations);
    if (activeById.size > 0) {
      invocations = invocations.filter((inv) => !inv.id || !activeById.has(inv.id));
    }
  }

  const mutableRounds = groupGatesIntoRounds(gateEntries);
  const completedResolvers = invocations.filter((inv) => inv.role === 'resolver');
  pairResolversWithRounds(mutableRounds, completedResolvers);

  const latestMutable = mutableRounds[mutableRounds.length - 1];
  const latestMutableFailed =
    latestMutable !== undefined && latestMutable.gates.some((g) => !g.passed);

  const isRunLive = options.runStatus === 'running';
  const isSpanLive = (span: InternalConvergenceSpan): boolean =>
    isConvergenceSpanLive(span, isRunLive, options.activeSessionId, lockAcquiredAt);

  if (
    activeInvocations.length === 0
    && isRunLive
    && options.currentStage === stage
    && latestMutable
    && latestMutableFailed
    && !(stage === 4 && stageSpans.some((sp) => sp.kind === 'stage4-wave-merge' && isSpanLive(sp)))
  ) {
    const hasCompletedAfter = invocations.some((inv) => inv.createdAt >= latestMutable.lastGateAt);
    if (!hasCompletedAfter) {
      activeInvocations = [
        {
          role: 'resolver',
          attempt: completedResolvers.length + 1,
          status: 'running',
          startedAt: latestMutable.lastGateAt,
          createdAt: latestMutable.lastGateAt,
        },
      ];
    }
  }

  attachWavesToRounds({
    stage,
    rounds: mutableRounds,
    spans: stageSpans,
    invocations,
    activeInvocations,
    isSpanLive,
  });

  const activeInvocation: Stage4InvocationSummary | undefined =
    activeInvocations[activeInvocations.length - 1];
  const activeResolvers = activeInvocations.filter((inv) => inv.role === 'resolver');
  const latestActiveResolver = activeResolvers[activeResolvers.length - 1];
  const activeTs = latestActiveResolver
    ? (latestActiveResolver.startedAt ?? latestActiveResolver.createdAt)
    : undefined;
  if (
    latestActiveResolver
    && activeTs !== undefined
    && latestMutable
    && activeTs >= latestMutable.startedAt
    && (!latestMutable.resolver || activeTs >= latestMutable.resolver.createdAt)
  ) {
    latestMutable.resolver = latestActiveResolver;
    if (!latestMutable.wave) {
      latestMutable.resolverAttempts += activeResolvers.length;
    }
  }

  if (stage === 5) {
    attachStage5WorkPackages(mutableRounds, stageSpans, invocations, activeInvocations);
  }

  const roundSpanKind = stage === 4 ? 'stage4-round' : 'stage5-round';
  const roundSpans = stageSpans.filter((sp) => sp.kind === roundSpanKind);
  const rounds: Stage4RoundView[] = [];
  const primaryRounds: Stage4RoundView[] = [];
  const primaryRoundSpans: (InternalConvergenceSpan | undefined)[] = [];
  for (let idx = 0; idx < mutableRounds.length; idx += 1) {
    const r = mutableRounds[idx]!;
    const findingCount = r.gates.reduce((sum, g) => sum + g.findingCount, 0);
    const prevFindings = idx > 0 ? rounds[idx - 1]!.findingCount : undefined;
    const findingsDelta = prevFindings !== undefined ? findingCount - prevFindings : undefined;
    const coveringSpan = findCoveringRoundSpan(r, primaryScope, roundSpans);
    const effectiveSessionId = r.sessionId ?? coveringSpan?.sessionId ?? r.resolver?.sessionId;
    const sessionMatch = matchRoundSession(effectiveSessionId, r.startedAt, options.sessions);
    const spanMs = Math.max(0, Date.parse(r.lastGateAt) - Date.parse(r.startedAt));
    const verifyDurationMs = r.verifyDurationMs > 0 ? r.verifyDurationMs : spanMs;

    const roundView: Stage4RoundView = {
      round: idx + 1,
      scopeId: r.scopeId,
      treeOid: r.treeOid,
      startedAt: r.startedAt,
      passed: r.gates.every((g) => g.passed),
      findingCount,
      gates: r.gates,
      ...(r.resolver !== undefined ? { resolver: r.resolver } : {}),
      ...(!r.wave && r.resolverAttempts > 1 ? { resolverAttempts: r.resolverAttempts } : {}),
      ...(r.wave !== undefined ? { wave: r.wave } : {}),
      ...(r.workPackageBatches !== undefined ? { workPackageBatches: r.workPackageBatches } : {}),
      ...(sessionMatch.sessionId !== undefined ? { sessionId: sessionMatch.sessionId } : {}),
      ...(sessionMatch.sessionIndex !== undefined ? { sessionIndex: sessionMatch.sessionIndex } : {}),
      verifyDurationMs,
      ...(findingsDelta !== undefined ? { findingsDelta } : {}),
    };
    rounds.push(roundView);
    if (roundView.scopeId === primaryScope) {
      primaryRounds.push(roundView);
      primaryRoundSpans.push(coveringSpan);
    }
  }

  const currentRound = primaryRounds.length;
  const currentSessionRound = computeCurrentSessionRound({
    primaryRounds,
    primaryRoundSpans,
    roundSpans,
    activeSessionId: options.activeSessionId,
    sessions: options.sessions,
    lockAcquiredAt,
    runStatus: options.runStatus,
  });

  const latestGates = buildLatestGates(mutableRounds);
  const totalCostUsd =
    Math.round(invocations.reduce((sum, inv) => sum + (inv.costUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const totalDurationMs = invocations.reduce((sum, inv) => sum + (inv.durationMs ?? 0), 0);

  const allTimestamps = [
    ...gateEntries.map((g) => g.status.createdAt),
    ...invocations.map((i) => i.createdAt),
    ...invocations.map((i) => i.startedAt ?? ''),
    ...activeInvocations.map((i) => i.startedAt ?? i.createdAt),
    ...stageSpans.map((sp) => sp.startedAt),
    ...stageSpans.map((sp) => sp.endedAt ?? ''),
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
    options.runStatus === 'running' && options.currentStage === stage && startedAt !== undefined
      ? (updatedAt !== undefined && Date.parse(updatedAt) > nowMs ? updatedAt : nowIso)
      : updatedAt;

  const calendarElapsedMs =
    startedAt && effectiveEndAt
      ? Math.max(0, Date.parse(effectiveEndAt) - Date.parse(startedAt))
      : 0;
  const activeElapsedMs = computeActiveElapsedMs({
    startedAt,
    updatedAt: effectiveEndAt,
    runStatus: options.runStatus,
    sessions: options.sessions,
    gates: gateEntries,
    invocations,
    activeInvocations,
  });

  const status = resolveConvergenceStatus({
    stage,
    currentStage: options.currentStage,
    runStatus: options.runStatus,
    safePointNames,
    rounds,
    latestGates,
    activeInvocations,
  });

  const auditShardLabelsByInvocationId = new Map(
    stageSpans.flatMap((span) => {
      if (span.kind !== 'stage5-audit-shard' || !span.invocationId) return [];
      const meta = span.meta ?? {};
      const shardId = asOptionalString(meta['shardId']);
      if (!shardId) return [];
      const discoveryPass = asOptionalNumber(meta['discoveryPass']);
      const auditAttempt = asOptionalNumber(meta['attempt']);
      const contextLabel = [
        asOptionalString(meta['scopeLabel']),
        shardId,
        discoveryPass !== undefined ? `pass ${discoveryPass}` : undefined,
        auditAttempt !== undefined ? `audit attempt ${auditAttempt}` : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(' · ');
      return [[span.invocationId, contextLabel] as const];
    }),
  );
  const withAuditShardLabel = (inv: Stage4InvocationSummary): Stage4InvocationSummary => {
    const contextLabel = inv.id ? auditShardLabelsByInvocationId.get(inv.id) : undefined;
    return contextLabel ? { ...inv, contextLabel } : inv;
  };
  const finalizationInvocations: Stage4InvocationSummary[] = [
    ...invocations.filter((inv) => inv.role !== 'resolver'),
    ...activeInvocations.filter((inv) => inv.role !== 'resolver'),
  ].map(withAuditShardLabel);

  const substeps = buildConvergenceSubsteps({
    stage,
    status,
    runStatus: options.runStatus,
    safePointNames,
    rounds,
    latestGates,
    invocations,
    activeInvocations,
    openObligations,
  });

  return {
    status,
    currentRound,
    ...(options.maxConvergenceRounds !== undefined ? { maxRounds: options.maxConvergenceRounds } : {}),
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
    activeInvocations,
    openObligations,
    substeps,
    finalizationInvocations,
  };
}

/**
 * Reconcile BOTH live Stage 4 (`snapshot.stage4`) and Stage 5 (`snapshot.stage5`)
 * telemetry from `run.db` onto a `ProgressSnapshot`.
 */
export async function reconcileConvergenceSnapshots(
  snapshot: ProgressSnapshot,
  options: ReconcileConvergenceOptions,
): Promise<ProgressSnapshot> {
  if (snapshot.runId === 'waiting' || snapshot.runId === 'plan-preview') {
    return snapshot;
  }

  const dbPath = options.dbPath ?? join(resolve(options.stateDir), 'run.db');
  const runStatus: RunProcessStatus = snapshot.runStatus ?? 'running';
  const activeSafePoints = snapshot.safePoints.filter((sp) => sp.activeLine !== false);
  const shared = {
    stateDir: options.stateDir,
    dbPath,
    currentStage: snapshot.currentStage,
    runStatus,
    safePoints: activeSafePoints,
    maxConvergenceRounds: options.maxConvergenceRounds,
    lockAcquiredAt: options.lockAcquiredAt,
    lockPid: options.lockPid,
    activeSessionId: options.activeSessionId,
    sessions: options.sessions ?? snapshot.sessions,
    hostname: options.hostname,
    isPidAlive: options.isPidAlive,
    now: options.now,
  };

  const [stage4, stage5] = await Promise.all([
    loadConvergenceProgress({ ...shared, stage: 4 }),
    loadConvergenceProgress({ ...shared, stage: 5 }),
  ]);

  if (!stage4 && !stage5) return snapshot;

  let updatedAt = snapshot.updatedAt;
  for (const view of [stage4, stage5]) {
    if (view?.updatedAt && Date.parse(view.updatedAt) > Date.parse(updatedAt)) {
      updatedAt = view.updatedAt;
    }
  }
  const computedWall = Date.parse(updatedAt) - Date.parse(snapshot.startedAt);
  const wallTimeMs =
    snapshot.activeWallTimeMs !== undefined && snapshot.activeWallTimeMs > 0
      ? snapshot.activeWallTimeMs
      : Number.isFinite(computedWall)
        ? Math.max(snapshot.wallTimeMs, computedWall)
        : snapshot.wallTimeMs;

  const currentStage = stage5
    ? Math.max(snapshot.currentStage, 5)
    : stage4
      ? Math.max(snapshot.currentStage, 4)
      : snapshot.currentStage;
  const stageLabel =
    stage5 && snapshot.currentStage < 5
      ? STAGE5_LABEL
      : stage4 && snapshot.currentStage < 4
        ? STAGE4_LABEL
        : snapshot.stageLabel;

  const activeConvergenceCount =
    (stage4?.activeInvocations.length ?? 0) + (stage5?.activeInvocations.length ?? 0);
  const activeWorkers =
    runStatus === 'running'
      ? Math.max(snapshot.activeWorkers, activeConvergenceCount)
      : snapshot.activeWorkers;

  return {
    ...snapshot,
    currentStage,
    stageLabel,
    activeWorkers,
    updatedAt,
    wallTimeMs,
    ...(stage4 !== undefined ? { stage4 } : {}),
    ...(stage5 !== undefined ? { stage5 } : {}),
  };
}
