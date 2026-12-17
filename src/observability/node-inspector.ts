/**
 * Read-only node & entity inspection, O(1) live/historical agent output,
 * chronological execution traces, and exact runtime log filtering for the
 * AAMF migration visualizer.
 *
 * Reads strictly read-only from `<stateDir>/logs/agents/`, `<stateDir>/logs/migration.log`,
 * `<stateDir>/plan/`, `<stateDir>/run.lock`, and `<stateDir>/run.db` so inspecting
 * live or completed runs never acquires locks or disrupts an active migration.
 *
 * @module observability/node-inspector
 */

import { open, readdir, readFile, stat } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { formatAgentOutputStream } from '@cadre-dev/framework/runtime';
import type {
  FrozenPlan,
  GateFinding,
  GateResult,
  ObligationRecord,
  SafePointRecord,
  UnitCertificate,
} from '../spec/contracts.js';
import { evaluateObligationClosure, evaluateRunAssurance, type RunAssuranceEvaluation } from '../verification/index.js';
import { fileExists, readJson } from '../util/fs.js';
import {
  RunLedger,
  type ActivitySpanRow,
  type AttemptRow,
  type GateResultRow,
  type InvocationLedgerRow,
  type InvocationMetering,
  type RunSessionRow,
} from '../workspace/run-ledger.js';
import {
  inspectRunLock,
  isPidAlive,
  type RunLockInspection,
} from '../workspace/run-lock.js';
import { disambiguateUnitTaskLabels } from './graph-layout.js';
import { rethrowInspectionLedgerError } from './ledger-availability.js';
import type { ProgressSnapshot } from './progress.js';
import { resolveLifecycleStatus, unitEnteredGateAfterIntegration, latestIntegrationInvocationAt } from './lifecycle.js';
import { gateBelongsToStage } from './gate-attribution.js';

export { formatAgentOutputStream, formatAgentOutputStream as formatAgentOutputText };

export interface AgentLogMetaExtended {
  readonly id: string;
  readonly stage: string | number;
  readonly role: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: 'running' | 'ok' | 'failed' | 'cancelled';
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly inputTokens?: number;
  readonly cachedTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
  readonly error?: string;
  readonly logFile?: string;
  readonly sessionId?: string;
  readonly pid?: number;
  readonly hostname?: string;
  readonly generation?: number;
}

export interface AgentMetaFileEntry {
  readonly meta: AgentLogMetaExtended;
  readonly metaPath: string;
  readonly logPath: string;
  readonly mtimeMs: number;
}

export interface AgentMetaLivenessContext {
  readonly lock: RunLockInspection;
  readonly activeSessionId?: string;
  readonly currentGeneration?: number;
  readonly completedIds?: ReadonlySet<string>;
  readonly localHostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface NodeInvocationDetail extends InvocationMetering {
  readonly id: string;
  readonly role: string;
  readonly stage: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: 'running' | 'unsettled' | 'ok' | 'failed' | 'cancelled';
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly error?: string;
  readonly hasLogFile: boolean;
  readonly generation?: number;
  readonly sessionId?: string;
}

export interface NodeAttemptDetail {
  readonly attemptId: string;
  readonly taskId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly generation?: number;
  readonly summary?: string;
  readonly commandOutput?: string;
  readonly findings: readonly GateFinding[];
}

export interface NodeGateDetail {
  readonly id?: string;
  readonly gateName: string;
  readonly scopeKind?: string;
  readonly scopeId: string;
  readonly passed: boolean;
  readonly createdAt: string;
  readonly generation?: number;
  readonly durationMs?: number;
  readonly sessionId?: string;
  readonly treeOid?: string;
  readonly findings: readonly GateFinding[];
}

export interface MigrationLogItem {
  readonly timestamp: string;
  readonly level: string;
  readonly source: string;
  readonly message: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly stage?: number;
}

export interface MigrationLogFilter {
  readonly level?: string;
  readonly stage?: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly tokens?: readonly string[];
}

export interface NodePlanMetadata {
  readonly description?: string;
  readonly sourceFiles: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly symbolNames: readonly string[];
  readonly acceptanceCriteria: readonly string[];
}

export interface ChronologicalTraceItem {
  readonly kind: 'invocation' | 'attempt' | 'gate' | 'span';
  readonly id: string;
  readonly parentSpanId?: string;
  readonly timestamp: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly status: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly generation?: number;
  readonly sessionId?: string;
  readonly role?: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly invocationId?: string;
  readonly costUsd?: number;
  readonly findingCount?: number;
}

export interface NodeDetailPayload {
  readonly mode: 'tasks' | 'units';
  readonly nodeId: string;
  readonly plan?: NodePlanMetadata;
  readonly invocations: readonly NodeInvocationDetail[];
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly logs: readonly MigrationLogItem[];
  readonly trace?: readonly ChronologicalTraceItem[];
}

export type InspectionEntityKind =
  | 'stage'
  | 'session'
  | 'unit'
  | 'task'
  | 'invocation'
  | 'safe-point';

export interface EntityInspectionOptions {
  readonly invocationId?: string;
  readonly includePriorGenerations?: boolean;
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface StageArtifactSummary {
  readonly name: string;
  readonly path: string;
  readonly exists: boolean;
  readonly summary?: Record<string, unknown>;
}

export interface UnitActivityBreakdown {
  readonly kind: string;
  readonly label: string;
  readonly count: number;
  readonly durationMs: number;
  readonly costUsd: number;
}

export interface EntityInspectionTaskItem {
  readonly taskId: string;
  readonly name: string;
  readonly status: string;
  readonly wipCompleted?: boolean;
}

export interface EntityInspectionPayload {
  readonly kind: InspectionEntityKind;
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly status?: string;
  readonly currentGeneration?: number;
  readonly summary?: Record<string, unknown>;
  readonly plan?: NodePlanMetadata;
  readonly invocations: readonly NodeInvocationDetail[];
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly spans: readonly ActivitySpanRow[];
  readonly trace: readonly ChronologicalTraceItem[];
  readonly logs: readonly MigrationLogItem[];
  readonly artifacts?: readonly StageArtifactSummary[];
  readonly breakdown?: readonly UnitActivityBreakdown[];
  readonly obligations?: readonly ObligationRecord[];
  readonly tasks?: readonly EntityInspectionTaskItem[];
  readonly safePoint?: SafePointRecord;
  readonly session?: RunSessionRow;
}

interface ProposalFileShape {
  readonly units?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly targetPath?: string;
    readonly sourceFiles?: readonly string[];
  }[];
}

const MAX_AGENT_LOG_CHARS = 64_000;
const MAX_AGENT_LOG_READ_BYTES = 512_000;
const MAX_COMMAND_OUTPUT_CHARS = 12_000;
const MAX_MIGRATION_LOG_TAIL_BYTES = 512_000;
const DEFAULT_RECENT_META_LIMIT = 24;
const LEGACY_META_LOCK_GRACE_MS = 2_000;
const PROGRESS_JSON_WIP_GRACE_MS = 5_000;

const REASONING_FRAGMENT_RE =
  /"type"\s*:\s*"(?:assistant\.)?reasoning(?:_delta)?"|"(?:encrypted_?[Cc]ontent|reasoningOpaque|reasoning_opaque)"\s*:/;
const JSONL_TAIL_FRAGMENT_RE =
  /(?:^,\s*"[A-Za-z0-9_]+":|^[^"{}]*"\s*[,:])[\s\S]*\}$/;
const LONG_BASE64_RUN_RE = /[A-Za-z0-9+/=_-]{256,}/;
const PURE_LONG_BASE64_RE = /^[A-Za-z0-9+/=_-]{4096,}$/;

const STAGE_TITLES: Readonly<Record<number, string>> = Object.freeze({
  0: 'Stage 0: Index & Baseline',
  1: 'Stage 1: Architect & Propose',
  2: 'Stage 2: Scaffold & Freeze DAG',
  3: 'Stage 3: Unit-Scoped DAG Build & Certification',
  4: 'Stage 4: Functional & Oracle Convergence',
  5: 'Stage 5: Cross-Unit Parity Audit & Finalization',
});

interface CachedDirListing {
  readonly token: string;
  readonly fileCount: number;
  readonly recentFiles: readonly string[];
}

interface CachedParsedMeta {
  readonly token: string;
  readonly entry: AgentMetaFileEntry;
}

const recentDirListingCache = new Map<string, CachedDirListing>();
const parsedMetaFileCache = new Map<string, CachedParsedMeta>();

export function clearAgentMetaCache(): void {
  recentDirListingCache.clear();
  parsedMetaFileCache.clear();
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTokenBoundaryRegex(token: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_:-])${escapeRegex(token)}(?![A-Za-z0-9_:-])`);
}

/**
 * Parse a stage value (`0..4`, `'0'..'4'`, `'stage0'..'stage4'`) into a numeric stage index.
 */
export function parseStageNumber(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    const match = /^(?:stage)?(\d+)$/.exec(trimmed);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return 0;
}

function formatStageTag(raw: unknown): string {
  if (typeof raw === 'string' && raw.startsWith('stage')) return raw;
  return `stage${parseStageNumber(raw)}`;
}

/**
 * Compute an invocation's start timestamp from an explicit `startedAt` column,
 * falling back to `createdAt - durationMs` for legacy ledgers.
 */
export function computeInvocationStartedAt(
  createdAt: string,
  durationMs: number,
  explicitStartedAt?: string,
): string {
  if (explicitStartedAt && explicitStartedAt.length > 0 && Number.isFinite(Date.parse(explicitStartedAt))) {
    return explicitStartedAt;
  }
  const endMs = Date.parse(createdAt);
  if (Number.isFinite(endMs)) {
    return new Date(endMs - Math.max(0, durationMs)).toISOString();
  }
  return createdAt;
}

/**
 * Format a USD cost truncated (not rounded up) to 2 decimal places.
 */
export function formatCostUsd(costUsd: number): string {
  const safe = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  const truncated = Math.floor((safe + 1e-9) * 100) / 100;
  return `$${truncated.toFixed(2)}`;
}

function tailText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(-maxChars), truncated: true };
}

function tailTextAtLineBoundary(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  if (maxChars <= 0) return { text: '', truncated: true };
  const sliced = text.slice(-maxChars);
  const firstNewline = sliced.indexOf('\n');
  if (firstNewline >= 0 && firstNewline < sliced.length - 1) {
    return { text: sliced.slice(firstNewline + 1), truncated: true };
  }
  return { text: sliced, truncated: true };
}

function tryParseJsonObject(trimmed: string): boolean {
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function isCorruptedJsonlFragment(trimmed: string): boolean {
  if (trimmed.length === 0) return false;
  const suspicious =
    REASONING_FRAGMENT_RE.test(trimmed)
    || PURE_LONG_BASE64_RE.test(trimmed)
    || (!trimmed.startsWith('{') && JSONL_TAIL_FRAGMENT_RE.test(trimmed))
    || (
      LONG_BASE64_RUN_RE.test(trimmed)
      && (trimmed.endsWith('}') || trimmed.includes('":"') || trimmed.includes('","'))
    );
  if (!suspicious) return false;
  return !tryParseJsonObject(trimmed);
}

function cleanAgentLogTailText(decoded: string, readTruncated: boolean): string {
  const lines = decoded.split(/\r?\n/);
  let startIdx = 0;
  if (readTruncated && lines.length > 0) {
    const firstTrimmed = lines[0]!.trim();
    if (!tryParseJsonObject(firstTrimmed)) {
      const hasSubsequentJsonl = lines.slice(1).some((l) => tryParseJsonObject(l.trim()));
      if (hasSubsequentJsonl || isCorruptedJsonlFragment(firstTrimmed)) {
        startIdx = 1;
      }
    }
  }
  const kept: string[] = [];
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (isCorruptedJsonlFragment(line.trim())) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

export interface CleanAgentOutputTail {
  readonly raw: string;
  readonly formatted: string;
  readonly truncated: boolean;
}

/**
 * Read a large tail window (up to 512 KB) from an agent JSONL/text log,
 * drop any mid-line truncated JSONL head fragment or corrupted encrypted
 * reasoning blob, format cleanly, and tail-cap both `formatted` and `raw`
 * to `maxFormattedChars` (default 64 KB) at line boundaries where possible.
 */
export async function readCleanAgentOutputTail(
  logPath: string,
  maxFormattedChars = MAX_AGENT_LOG_CHARS,
): Promise<CleanAgentOutputTail> {
  const limit = Number.isFinite(maxFormattedChars)
    ? Math.max(0, Math.floor(maxFormattedChars))
    : MAX_AGENT_LOG_CHARS;
  let handle;
  try {
    handle = await open(logPath, 'r');
    const fileStat = await handle.stat();
    const fileSize = fileStat.size;
    if (fileSize === 0) {
      return { raw: '', formatted: '', truncated: false };
    }
    if (limit === 0) {
      return { raw: '', formatted: '', truncated: true };
    }

    const maxReadBytes = Math.max(MAX_AGENT_LOG_READ_BYTES, limit);
    const readOffset = fileSize > maxReadBytes ? fileSize - maxReadBytes : 0;
    const bytesToRead = fileSize - readOffset;
    const buf = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        bytesToRead - totalRead,
        readOffset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    let startByte = 0;
    if (readOffset > 0) {
      // Skip up to 3 leading UTF-8 continuation bytes (10xxxxxx) if we started mid-codepoint.
      while (startByte < totalRead && startByte < 3 && (buf[startByte]! & 0xc0) === 0x80) {
        startByte += 1;
      }
    }
    let decoded = buf.subarray(startByte, totalRead).toString('utf-8');
    if (decoded.length > 0 && decoded.charCodeAt(0) >= 0xdc00 && decoded.charCodeAt(0) <= 0xdfff) {
      decoded = decoded.slice(1);
    }

    const readTruncated = readOffset > 0;
    const cleanedRaw = cleanAgentLogTailText(decoded, readTruncated);
    const fullFormatted = formatAgentOutputStream(cleanedRaw);
    const cappedFormatted = tailTextAtLineBoundary(fullFormatted, limit);
    const cappedRaw = tailTextAtLineBoundary(decoded, limit);
    return {
      raw: cappedRaw.text,
      formatted: cappedFormatted.text,
      truncated: readTruncated || cappedFormatted.truncated || cappedRaw.truncated,
    };
  } catch {
    return { raw: '', formatted: '', truncated: false };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readTailUtf8(filePath: string, maxBytes: number): Promise<string> {
  const buf = await readFile(filePath);
  if (buf.length <= maxBytes) return buf.toString('utf-8');
  return buf.subarray(buf.length - maxBytes).toString('utf-8');
}

function resolveContainedPath(baseDir: string, relPath: string): string | undefined {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath) || relPath.includes('\\')) {
    return undefined;
  }
  const base = resolve(baseDir);
  const candidate = resolve(base, relPath);
  const rel = relative(base, candidate);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  return candidate;
}

function isSafeInvocationId(id: string): boolean {
  return (
    id.length > 0
    && id !== '.'
    && id !== '..'
    && !id.includes('/')
    && !id.includes('\\')
    && !id.includes('\0')
  );
}

function parseMetaObject(
  raw: Record<string, unknown>,
  metaPath: string,
  agentsDir: string,
  mtimeMs: number,
): AgentMetaFileEntry | undefined {
  const id = asOptionalString(raw['id']);
  if (!id || !isSafeInvocationId(id)) return undefined;
  const statusRaw = asString(raw['status']);
  const status: AgentLogMetaExtended['status'] =
    statusRaw === 'running' || statusRaw === 'ok' || statusRaw === 'failed' || statusRaw === 'cancelled'
      ? statusRaw
      : 'failed';
  const stageRaw = raw['stage'];
  const stage: string | number =
    typeof stageRaw === 'number' || typeof stageRaw === 'string' ? stageRaw : 'stage0';
  const taskId = asOptionalString(raw['taskId']);
  const unitId = asOptionalString(raw['unitId']);
  const completedAt = asOptionalString(raw['completedAt']);
  const durationMs = asOptionalNumber(raw['durationMs']);
  const inputTokens = asOptionalNumber(raw['inputTokens']);
  const cachedTokens = asOptionalNumber(raw['cachedTokens']);
  const outputTokens = asOptionalNumber(raw['outputTokens']);
  const costUsd = asOptionalNumber(raw['costUsd']);
  const error = asOptionalString(raw['error']);
  const rawLogFile = asOptionalString(raw['logFile']);
  const containedLogFile = rawLogFile ? resolveContainedPath(agentsDir, rawLogFile) : undefined;
  const logFile = containedLogFile !== undefined ? rawLogFile : undefined;
  const sessionId = asOptionalString(raw['sessionId']);
  const pid = asOptionalNumber(raw['pid']);
  const metaHostname = asOptionalString(raw['hostname']);
  const generation = asOptionalNumber(raw['generation']);
  const startedAt = asOptionalString(raw['startedAt']) ?? new Date(mtimeMs).toISOString();

  const meta: AgentLogMetaExtended = {
    id,
    stage,
    role: asString(raw['role']) || 'agent',
    ...(taskId !== undefined ? { taskId } : {}),
    ...(unitId !== undefined ? { unitId } : {}),
    model: asString(raw['model']),
    attempt: Math.max(1, asOptionalNumber(raw['attempt']) ?? 1),
    status,
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(logFile !== undefined ? { logFile } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(metaHostname !== undefined ? { hostname: metaHostname } : {}),
    ...(generation !== undefined ? { generation } : {}),
  };

  const logPath = containedLogFile ?? resolveContainedPath(agentsDir, `${id}.log`);
  if (!logPath) return undefined;
  return { meta, metaPath, logPath, mtimeMs };
}

async function readParsedMetaFile(
  agentsDir: string,
  metaPath: string,
): Promise<AgentMetaFileEntry | undefined> {
  let st;
  try {
    st = await stat(metaPath, { bigint: true });
  } catch {
    parsedMetaFileCache.delete(metaPath);
    return undefined;
  }
  const token = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const cached = parsedMetaFileCache.get(metaPath);
  if (cached && cached.token === token) {
    return cached.entry;
  }
  try {
    const parsed = JSON.parse(await readFile(metaPath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const entry = parseMetaObject(parsed as Record<string, unknown>, metaPath, agentsDir, Number(st.mtimeMs));
    if (!entry) return undefined;
    if (parsedMetaFileCache.size >= 512) {
      const oldest = parsedMetaFileCache.keys().next().value;
      if (oldest !== undefined) parsedMetaFileCache.delete(oldest);
    }
    parsedMetaFileCache.set(metaPath, { token, entry });
    return entry;
  } catch {
    return undefined;
  }
}

/**
 * O(1) direct read of a single invocation's `.meta.json` by ID.
 */
export async function readAgentMetaById(
  agentsDir: string,
  invocationId: string,
): Promise<AgentMetaFileEntry | undefined> {
  if (!isSafeInvocationId(invocationId)) return undefined;
  const metaPath = resolveContainedPath(agentsDir, `${invocationId}.meta.json`);
  if (!metaPath) return undefined;
  return readParsedMetaFile(agentsDir, metaPath);
}

/**
 * Read only the newest `.meta.json` files from `<stateDir>/logs/agents/` using
 * a directory-mtime + per-file-mtime cache so repeated polls stay O(1) even
 * with 1,000+ historical invocation logs.
 */
export async function readRecentAgentMetaFiles(
  agentsDir: string,
  maxFiles = DEFAULT_RECENT_META_LIMIT,
): Promise<readonly AgentMetaFileEntry[]> {
  let dirStat;
  try {
    dirStat = await stat(agentsDir, { bigint: true });
  } catch {
    recentDirListingCache.delete(agentsDir);
    return [];
  }

  const token = `${dirStat.ino}:${dirStat.mtimeNs}:${dirStat.ctimeNs}`;
  let recentNames: readonly string[];
  const cachedListing = recentDirListingCache.get(agentsDir);
  if (cachedListing && cachedListing.token === token && cachedListing.recentFiles.length >= Math.min(maxFiles, cachedListing.fileCount)) {
    recentNames = cachedListing.recentFiles.slice(0, maxFiles);
  } else {
    let names: string[];
    try {
      names = (await readdir(agentsDir)).filter((f) => f.endsWith('.meta.json'));
    } catch {
      return [];
    }
    if (names.length === 0) {
      recentDirListingCache.set(agentsDir, {
        token,
        fileCount: 0,
        recentFiles: [],
      });
      return [];
    }
    const statList = await Promise.all(
      names.map(async (name) => {
        try {
          const st = await stat(join(agentsDir, name));
          return { name, mtimeMs: st.mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );
    const sorted = statList
      .filter((item): item is { name: string; mtimeMs: number } => item !== undefined)
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    const cacheLimit = Math.max(maxFiles, DEFAULT_RECENT_META_LIMIT);
    const topNames = sorted.slice(0, cacheLimit).map((item) => item.name);
    if (recentDirListingCache.size >= 64) {
      const oldest = recentDirListingCache.keys().next().value;
      if (oldest !== undefined) recentDirListingCache.delete(oldest);
    }
    recentDirListingCache.set(agentsDir, {
      token,
      fileCount: names.length,
      recentFiles: topNames,
    });
    recentNames = topNames.slice(0, maxFiles);
  }

  const parsed = await Promise.all(
    recentNames.map((name) => readParsedMetaFile(agentsDir, join(agentsDir, name))),
  );
  return parsed.filter((entry): entry is AgentMetaFileEntry => entry !== undefined);
}

/**
 * Determine whether an agent `.meta.json` marked `status === 'running'` is
 * authentically live right now, filtering out orphaned pre-crash / pre-resume
 * metadata files.
 */
export function isAgentMetaLive(
  meta: Pick<AgentLogMetaExtended, 'id' | 'status' | 'pid' | 'hostname' | 'sessionId' | 'startedAt' | 'generation'>,
  ctx: AgentMetaLivenessContext,
): boolean {
  if (meta.status !== 'running') return false;
  if (meta.id && ctx.completedIds?.has(meta.id)) return false;
  if (ctx.lock.state !== 'active') return false;

  if (
    ctx.currentGeneration !== undefined
    && typeof meta.generation === 'number'
    && meta.generation !== ctx.currentGeneration
  ) {
    return false;
  }

  const localHost = ctx.localHostname ?? osHostname();
  const checkPid = ctx.isPidAlive ?? isPidAlive;

  if (typeof meta.sessionId === 'string' && ctx.activeSessionId !== undefined) {
    if (meta.sessionId !== ctx.activeSessionId) return false;
  }

  if (typeof meta.pid === 'number') {
    const isRemote = typeof meta.hostname === 'string' && meta.hostname.length > 0 && meta.hostname !== localHost;
    if (!isRemote) {
      if (!checkPid(meta.pid)) return false;
      if (typeof ctx.lock.metadata.pid === 'number' && meta.pid !== ctx.lock.metadata.pid) {
        return false;
      }
    }
    return true;
  }

  if (typeof meta.sessionId === 'string') {
    return true;
  }

  // Legacy `.meta.json` (neither `pid` nor `sessionId`): cannot predate the current lock acquisition.
  const lockAcquiredAt = ctx.lock.metadata.acquiredAt;
  if (typeof lockAcquiredAt === 'string' && lockAcquiredAt.length > 0) {
    const lockMs = Date.parse(lockAcquiredAt);
    const metaMs = Date.parse(meta.startedAt);
    if (Number.isFinite(lockMs) && Number.isFinite(metaMs) && metaMs < lockMs - LEGACY_META_LOCK_GRACE_MS) {
      return false;
    }
  }

  return true;
}

/** A pending dispatch is live only when attributable to the current lock/session. */
export function isPendingDispatchLive(
  startedAt: string,
  sessionId: string | undefined,
  activeSessionId: string | undefined,
  lockAcquiredAt: string | undefined,
): boolean {
  if (sessionId && activeSessionId && sessionId !== activeSessionId) return false;
  return lockAcquiredAt
    ? Date.parse(startedAt) >= Date.parse(lockAcquiredAt)
    : Boolean(sessionId && sessionId === activeSessionId);
}

function mapLedgerInvocation(row: InvocationLedgerRow, hasLogFile: boolean, ctx: AgentMetaLivenessContext): NodeInvocationDetail {
  const startedAt = computeInvocationStartedAt(row.createdAt, row.durationMs, row.startedAt);
  const live = row.pending && ctx.lock.state === 'active'
    && (ctx.currentGeneration === undefined || ctx.currentGeneration === row.generation)
    && isPendingDispatchLive(startedAt, row.sessionId, ctx.activeSessionId, ctx.lock.metadata.acquiredAt);
  return {
    id: row.id,
    role: row.role,
    stage: `stage${row.stage}`,
    ...(row.taskId !== undefined ? { taskId: row.taskId } : {}),
    ...(row.unitId !== undefined ? { unitId: row.unitId } : {}),
    model: row.model,
    attempt: row.attempt,
    status: row.pending ? live ? 'running' : 'unsettled' : row.status,
    startedAt,
    ...(row.pending ? { pending: true } : { completedAt: row.createdAt, durationMs: row.durationMs }),
    requestedModel: row.requestedModel,
    cacheWriteTokens: row.cacheWriteTokens,
    usageStatus: row.usageStatus,
    usageByModel: row.usageByModel,
    inputTokens: row.inputTokens,
    cachedTokens: row.cachedTokens,
    outputTokens: row.outputTokens,
    costUsd: row.costUsd,
    ...(!live && row.error !== undefined ? { error: row.error } : {}),
    hasLogFile,
    generation: row.generation,
    ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
  };
}

function mapLedgerAttempt(row: AttemptRow): NodeAttemptDetail {
  let summary: string | undefined;
  let commandOutput: string | undefined;
  let findings: GateFinding[] = [];
  if (row.diagnostic) {
    const diag = row.diagnostic;
    if (typeof diag['summary'] === 'string') summary = diag['summary'];
    if (typeof diag['commandOutput'] === 'string') {
      commandOutput = tailText(diag['commandOutput'], MAX_COMMAND_OUTPUT_CHARS).text;
    }
    if (Array.isArray(diag['findings'])) {
      findings = diag['findings'] as GateFinding[];
    }
  }
  return {
    attemptId: row.attemptId,
    taskId: row.taskId,
    status: row.status,
    createdAt: row.createdAt,
    generation: row.generation,
    ...(summary !== undefined ? { summary } : {}),
    ...(commandOutput !== undefined ? { commandOutput } : {}),
    findings,
  };
}

function mapLedgerGate(row: GateResultRow): NodeGateDetail {
  return {
    id: row.id,
    gateName: row.gateName,
    scopeKind: row.scopeKind,
    scopeId: row.scopeId,
    passed: row.passed,
    createdAt: row.createdAt,
    generation: row.generation,
    durationMs: row.durationMs,
    ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
    treeOid: row.treeOid,
    findings: row.findings,
  };
}

function resolveActiveSessionIdFromLedger(
  sessions: readonly RunSessionRow[],
  lock: RunLockInspection,
  localHostname: string,
  checkPid: (pid: number) => boolean,
): string | undefined {
  if (lock.state !== 'active') return undefined;
  for (let i = sessions.length - 1; i >= 0; i -= 1) {
    const s = sessions[i]!;
    if (s.exitStatus !== 'running') continue;
    const isRemote = s.hostname.length > 0 && s.hostname !== localHostname;
    if (!isRemote && !checkPid(s.pid)) continue;
    if (typeof lock.metadata.pid === 'number' && !isRemote && s.pid !== lock.metadata.pid) continue;
    return s.sessionId;
  }
  return undefined;
}

function buildChronologicalTrace(params: {
  readonly invocations: readonly NodeInvocationDetail[];
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly spans: readonly ActivitySpanRow[];
}): readonly ChronologicalTraceItem[] {
  const items: ChronologicalTraceItem[] = [];
  const invocationById = new Map(params.invocations.map((i) => [i.id, i]));
  const waveWorkerInvocationIds = new Set<string>();
  for (const span of params.spans) {
    if (span.kind !== 'stage4-wave-worker') continue;
    const workerInvId =
      span.invocationId ?? (typeof span.meta?.['invocationId'] === 'string' ? span.meta['invocationId'] : undefined);
    if (workerInvId) waveWorkerInvocationIds.add(workerInvId);
  }
  const emittedInvocationIds = new Set<string>();

  for (const inv of params.invocations) {
    if (waveWorkerInvocationIds.has(inv.id)) continue;
    emittedInvocationIds.add(inv.id);
    const baseSubtitle = inv.model || inv.stage;
    const subtitle = inv.taskId
      ? (baseSubtitle ? `${inv.taskId} · ${baseSubtitle}` : inv.taskId)
      : baseSubtitle;
    items.push({
      kind: 'invocation',
      id: inv.id,
      timestamp: inv.startedAt,
      ...(inv.completedAt !== undefined ? { endedAt: inv.completedAt } : {}),
      ...(inv.durationMs !== undefined ? { durationMs: inv.durationMs } : {}),
      status: inv.status,
      title: `${inv.role} (attempt #${inv.attempt})`,
      subtitle,
      ...(inv.generation !== undefined ? { generation: inv.generation } : {}),
      ...(inv.sessionId !== undefined ? { sessionId: inv.sessionId } : {}),
      role: inv.role,
      ...(inv.taskId !== undefined ? { taskId: inv.taskId } : {}),
      ...(inv.unitId !== undefined ? { unitId: inv.unitId } : {}),
      invocationId: inv.id,
      costUsd: inv.costUsd,
    });
  }

  for (const att of params.attempts) {
    const subtitle = att.summary
      ? (att.summary.includes(att.taskId) ? att.summary : `${att.taskId} · ${att.summary}`)
      : att.taskId;
    items.push({
      kind: 'attempt',
      id: att.attemptId,
      timestamp: att.createdAt,
      status: att.status,
      title: `Attempt ${att.attemptId}`,
      subtitle,
      ...(att.generation !== undefined ? { generation: att.generation } : {}),
      taskId: att.taskId,
      findingCount: att.findings.length,
    });
  }

  for (const gate of params.gates) {
    const gateTaskId =
      gate.scopeKind === 'task' || (gate.scopeKind === undefined && gate.gateName.startsWith('task-'))
        ? gate.scopeId
        : undefined;
    const gateUnitId =
      gate.scopeKind === 'unit' || (gate.scopeKind === undefined && gate.gateName.startsWith('unit-'))
        ? gate.scopeId
        : undefined;
    items.push({
      kind: 'gate',
      id: gate.id ?? `${gate.gateName}:${gate.createdAt}`,
      timestamp: gate.createdAt,
      ...(gate.durationMs !== undefined ? { durationMs: gate.durationMs } : {}),
      status: gate.passed ? 'passed' : 'failed',
      title: gate.gateName,
      subtitle: gate.scopeId,
      ...(gate.generation !== undefined ? { generation: gate.generation } : {}),
      ...(gate.sessionId !== undefined ? { sessionId: gate.sessionId } : {}),
      ...(gateTaskId !== undefined ? { taskId: gateTaskId } : {}),
      ...(gateUnitId !== undefined ? { unitId: gateUnitId } : {}),
      findingCount: gate.findings.length,
    });
  }

  for (const span of params.spans) {
    if (span.kind !== 'stage4-wave-worker' && span.invocationId && emittedInvocationIds.has(span.invocationId)) continue;
    const metaInvocationId =
      span.invocationId ?? (typeof span.meta?.['invocationId'] === 'string' ? span.meta['invocationId'] : undefined);
    const linkedInv = metaInvocationId ? invocationById.get(metaInvocationId) : undefined;
    const metaCostUsd =
      typeof span.meta?.['costUsd'] === 'number' && Number.isFinite(span.meta['costUsd'])
        ? span.meta['costUsd']
        : linkedInv?.costUsd;
    const durationMs = span.durationMs ?? linkedInv?.durationMs;
    let subtitle = span.taskId ? `${span.taskId} · ${span.kind}` : span.kind;
    if (span.kind === 'stage4-wave') {
      const count = typeof span.meta?.['clusterCount'] === 'number' ? span.meta['clusterCount'] : undefined;
      subtitle = count !== undefined ? `stage4-wave · ${count} clusters` : 'stage4-wave';
    } else if (span.kind === 'stage4-wave-worker') {
      const families = Array.isArray(span.meta?.['families'])
        ? (span.meta['families'] as unknown[]).filter((f): f is string => typeof f === 'string')
        : [];
      const itemCount = typeof span.meta?.['itemCount'] === 'number' ? span.meta['itemCount'] : undefined;
      const parts: string[] = [];
      if (families.length > 0) parts.push(families.slice(0, 4).join(', '));
      if (itemCount !== undefined) parts.push(`${itemCount} item${itemCount === 1 ? '' : 's'}`);
      if (typeof span.meta?.['workerStatus'] === 'string') parts.push(span.meta['workerStatus']);
      subtitle = parts.length > 0 ? parts.join(' · ') : 'stage4-wave-worker';
    } else if (span.kind === 'stage4-wave-merge') {
      const promoted = typeof span.meta?.['promotedCount'] === 'number' ? span.meta['promotedCount'] : undefined;
      const skipped = typeof span.meta?.['skippedCount'] === 'number' ? span.meta['skippedCount'] : undefined;
      subtitle =
        promoted !== undefined
          ? `${promoted} promoted · ${skipped ?? 0} deferred`
          : span.status === 'running'
            ? 'merging & verifying…'
            : 'stage4-wave-merge';
    }
    items.push({
      kind: 'span',
      id: span.spanId,
      ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
      timestamp: span.startedAt,
      ...(span.endedAt !== undefined ? { endedAt: span.endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      status: span.status,
      title: span.label ?? span.kind,
      subtitle,
      generation: span.generation,
      ...(span.sessionId !== undefined ? { sessionId: span.sessionId } : {}),
      ...(span.taskId !== undefined ? { taskId: span.taskId } : {}),
      ...(span.unitId !== undefined ? { unitId: span.unitId } : {}),
      ...(metaInvocationId !== undefined ? { invocationId: metaInvocationId } : {}),
      ...(metaCostUsd !== undefined ? { costUsd: metaCostUsd } : {}),
    });
  }

  const kindOrder: Readonly<Record<ChronologicalTraceItem['kind'], number>> = {
    span: 0,
    invocation: 1,
    gate: 2,
    attempt: 3,
  };

  items.sort(
    (a, b) =>
      a.timestamp.localeCompare(b.timestamp)
      || kindOrder[a.kind] - kindOrder[b.kind]
      || a.id.localeCompare(b.id),
  );
  return items;
}

async function loadNodePlanMetadata(
  stateDir: string,
  mode: 'tasks' | 'units',
  nodeId: string,
): Promise<{ readonly plan?: NodePlanMetadata; readonly unitTaskIds: readonly string[]; readonly frozenPlan?: FrozenPlan }> {
  const frozenPath = join(stateDir, 'plan', 'frozen-plan.json');
  if (await fileExists(frozenPath)) {
    try {
      const frozen = await readJson<FrozenPlan>(frozenPath);
      if (mode === 'tasks') {
        const task = frozen.tasks.find((t) => t.id === nodeId);
        if (task) {
          return {
            plan: {
              description: task.description,
              sourceFiles: task.sourceFiles,
              ownedPaths: task.ownedPaths,
              symbolNames: task.symbolNames,
              acceptanceCriteria: task.acceptanceCriteria,
            },
            unitTaskIds: [nodeId],
            frozenPlan: frozen,
          };
        }
        const lifecyclePrefix = nodeId.startsWith('spine:')
          ? 'spine:'
          : nodeId.startsWith('integrate:')
            ? 'integrate:'
            : undefined;
        if (lifecyclePrefix) {
          const isSpine = lifecyclePrefix === 'spine:';
          const unit = frozen.units.find((u) => u.id === nodeId.slice(lifecyclePrefix.length));
          if (unit) {
            return {
              plan: {
                description: isSpine
                  ? `Step A (JIT Unit Spine): Author internal state/dispatch spine for wide unit "${unit.name}" against live compiled upstream APIs so parallel leaf tasks can implement concurrently.`
                  : `Step C (Final Unit Integration): Wire and clean up all internal seams across "${unit.targetPath}" after parallel leaf merges so the unit builds and passes all unit tests cohesively.`,
                sourceFiles: unit.sourceFiles.slice(0, 8),
                ownedPaths: [unit.targetPath],
                symbolNames: [],
                acceptanceCriteria: [
                  isSpine
                    ? `Unit "${unit.id}" compiles cleanly with internal state/dispatch spine ready for leaf tasks`
                    : `All leaf modules in "${unit.id}" are wired and pass unit tests`,
                ],
              },
              unitTaskIds: [nodeId],
              frozenPlan: frozen,
            };
          }
        }
      } else {
        const unit = frozen.units.find((u) => u.id === nodeId);
        const unitTasks = frozen.tasks.filter((t) => t.unitId === nodeId);
        if (unit) {
          return {
            plan: {
              description: `Compilation unit "${unit.name}" (${unit.targetPath})`,
              sourceFiles: unit.sourceFiles,
              ownedPaths: [unit.targetPath],
              symbolNames: [],
              acceptanceCriteria: [],
            },
            unitTaskIds: unitTasks.map((t) => t.id),
            frozenPlan: frozen,
          };
        }
      }
      return { unitTaskIds: mode === 'tasks' ? [nodeId] : [], frozenPlan: frozen };
    } catch {
      // Fall through to proposal check
    }
  }

  if (mode === 'units') {
    const proposalPath = join(stateDir, 'plan', 'architecture-proposal.json');
    if (await fileExists(proposalPath)) {
      try {
        const proposal = await readJson<ProposalFileShape>(proposalPath);
        const unit = proposal.units?.find((u) => u.id === nodeId);
        if (unit) {
          return {
            plan: {
              description: `Planned unit "${unit.name ?? unit.id}" (${unit.targetPath ?? unit.id})`,
              sourceFiles: unit.sourceFiles ?? [],
              ownedPaths: unit.targetPath ? [unit.targetPath] : [],
              symbolNames: [],
              acceptanceCriteria: [],
            },
            unitTaskIds: [],
          };
        }
      } catch {
        // Ignore unreadable proposal
      }
    }
  }

  return { unitTaskIds: mode === 'tasks' ? [nodeId] : [] };
}

/**
 * Load recent runtime log lines from `<stateDir>/logs/migration.log` with exact
 * structured field matching and word-boundary message matching.
 */
export async function loadRecentMigrationLogs(
  stateDir: string,
  limit = 120,
  filterOrTokens?: readonly string[] | MigrationLogFilter,
): Promise<readonly MigrationLogItem[]> {
  const logPath = join(resolve(stateDir), 'logs', 'migration.log');
  if (!(await fileExists(logPath))) return [];
  let raw: string;
  try {
    raw = await readTailUtf8(logPath, MAX_MIGRATION_LOG_TAIL_BYTES);
  } catch {
    return [];
  }

  const filter: MigrationLogFilter = Array.isArray(filterOrTokens)
    ? { tokens: filterOrTokens }
    : ((filterOrTokens as MigrationLogFilter | undefined) ?? {});

  const levelFilter = filter.level ? filter.level.trim().toLowerCase() : undefined;
  const stageFilter = filter.stage;
  const stageRegex = stageFilter !== undefined ? new RegExp(`\\bstage\\s*${stageFilter}\\b`, 'i') : undefined;
  const unitIdFilter = filter.unitId?.trim() || undefined;
  const unitRegex = unitIdFilter ? buildTokenBoundaryRegex(unitIdFilter) : undefined;
  const taskIdFilter = filter.taskId?.trim() || undefined;
  const taskRegex = taskIdFilter ? buildTokenBoundaryRegex(taskIdFilter) : undefined;
  const tokenMatchers = (filter.tokens ?? [])
    .filter((t) => t.length > 0)
    .map((tok) => ({ tok, regex: buildTokenBoundaryRegex(tok) }));

  const items: MigrationLogItem[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const entry = JSON.parse(trimmed) as Record<string, unknown>;
      const message = typeof entry['message'] === 'string' ? entry['message'] : '';
      const level = typeof entry['level'] === 'string' ? entry['level'] : 'info';
      const taskId = typeof entry['taskId'] === 'string' ? entry['taskId'] : undefined;
      const unitId = typeof entry['unitId'] === 'string' ? entry['unitId'] : undefined;
      const stage =
        typeof entry['stage'] === 'number' && Number.isFinite(entry['stage'])
          ? entry['stage']
          : undefined;

      if (levelFilter && level.toLowerCase() !== levelFilter) continue;
      if (stageFilter !== undefined) {
        const matchesStage = stage !== undefined ? stage === stageFilter : (stageRegex?.test(message) ?? false);
        if (!matchesStage) continue;
      }
      if (unitIdFilter) {
        const matchesUnit = unitId !== undefined ? unitId === unitIdFilter : (unitRegex?.test(message) ?? false);
        if (!matchesUnit) continue;
      }
      if (taskIdFilter) {
        const matchesTask = taskId !== undefined ? taskId === taskIdFilter : (taskRegex?.test(message) ?? false);
        if (!matchesTask) continue;
      }
      if (tokenMatchers.length > 0) {
        const matches = tokenMatchers.some(
          ({ tok, regex }) => taskId === tok || unitId === tok || regex.test(message),
        );
        if (!matches) continue;
      }

      items.push({
        timestamp: typeof entry['timestamp'] === 'string' ? entry['timestamp'] : '',
        level,
        source: typeof entry['source'] === 'string' ? entry['source'] : 'runtime',
        message,
        ...(taskId !== undefined ? { taskId } : {}),
        ...(unitId !== undefined ? { unitId } : {}),
        ...(stage !== undefined ? { stage } : {}),
      });
    } catch {
      // Skip partial/non-JSON tail line
    }
  }
  return items.slice(-Math.max(1, limit));
}

async function resolveInvocationsWithLogs(params: {
  readonly agentsDir: string;
  readonly dbInvocations: readonly InvocationLedgerRow[];
  readonly recentMeta: readonly AgentMetaFileEntry[];
  readonly filterMeta: (meta: AgentLogMetaExtended) => boolean;
  readonly livenessCtx: AgentMetaLivenessContext;
}): Promise<{
  readonly invocations: readonly NodeInvocationDetail[];
  readonly logPathById: Map<string, string>;
}> {
  const { agentsDir, dbInvocations, recentMeta, filterMeta, livenessCtx } = params;
  const logPathById = new Map<string, string>();
  const mergedById = new Map<string, NodeInvocationDetail>();

  // O(1) direct existence checks for DB invocations
  await Promise.all(
    dbInvocations.map(async (row) => {
      const directLogPath = isSafeInvocationId(row.id)
        ? resolveContainedPath(agentsDir, `${row.id}.log`)
        : undefined;
      const hasDirectLog = directLogPath !== undefined && (await fileExists(directLogPath));
      if (hasDirectLog && directLogPath !== undefined) {
        logPathById.set(row.id, directLogPath);
      }
      mergedById.set(row.id, mapLedgerInvocation(row, hasDirectLog, livenessCtx));
    }),
  );

  // Merge recent meta entries (covers in-flight invocations and custom logFile paths)
  for (const { meta, logPath } of recentMeta) {
    if (!filterMeta(meta)) continue;
    const hasLog = await fileExists(logPath);
    if (hasLog) logPathById.set(meta.id, logPath);
    const existing = mergedById.get(meta.id);
    if (existing) {
      // Dispatch metadata may still contain the requested model and pre-settlement counters.
      mergedById.set(meta.id, { ...existing, hasLogFile: hasLog || existing.hasLogFile });
      continue;
    }

    mergedById.set(meta.id, {
      id: meta.id,
      role: meta.role,
      stage: formatStageTag(meta.stage),
      taskId: meta.taskId,
      unitId: meta.unitId,
      model: meta.model,
      attempt: meta.attempt,
      status: meta.status === 'running' && !isAgentMetaLive(meta, livenessCtx) ? 'cancelled' : meta.status,
      startedAt: meta.startedAt,
      completedAt: meta.completedAt,
      durationMs: meta.durationMs,
      inputTokens: meta.inputTokens ?? 0,
      cachedTokens: meta.cachedTokens ?? 0,
      outputTokens: meta.outputTokens ?? 0,
      costUsd: meta.costUsd ?? 0,
      error: meta.error,
      hasLogFile: hasLog,
      generation: meta.generation,
      sessionId: meta.sessionId,
    });
  }

  const invocations = [...mergedById.values()].sort(
    (a, b) => b.startedAt.localeCompare(a.startedAt) || b.attempt - a.attempt || b.id.localeCompare(a.id),
  );
  return { invocations, logPathById };
}

async function selectAndReadInvocationTail(
  invocations: readonly NodeInvocationDetail[],
  logPathById: ReadonlyMap<string, string>,
  requestedInvocationId?: string,
): Promise<{
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
}> {
  let selectedId =
    requestedInvocationId && (logPathById.has(requestedInvocationId) || invocations.some((i) => i.id === requestedInvocationId))
      ? requestedInvocationId
      : undefined;
  if (!selectedId) {
    const runningWithLog = invocations.find((i) => i.status === 'running' && i.hasLogFile);
    const latestWithLog = invocations.find((i) => i.hasLogFile);
    selectedId = runningWithLog?.id ?? latestWithLog?.id ?? invocations[0]?.id;
  }

  const logPath = selectedId ? logPathById.get(selectedId) : undefined;
  const tail = logPath
    ? await readCleanAgentOutputTail(logPath, MAX_AGENT_LOG_CHARS)
    : { raw: '', formatted: '', truncated: false };

  return {
    ...(selectedId !== undefined ? { selectedInvocationId: selectedId } : {}),
    outputFormatted: tail.formatted,
    outputRaw: tail.raw,
    outputTruncated: tail.truncated,
  };
}

/**
 * Load full live and historical details, invocations, gate results, agent
 * output stream, chronological trace, and filtered migration log entries for
 * a task or unit.
 */
export async function loadNodeDetail(
  stateDir: string,
  mode: 'tasks' | 'units',
  nodeId: string,
  requestedInvocationId?: string,
  options?: { readonly includePriorGenerations?: boolean; readonly hostname?: string; readonly isPidAlive?: (pid: number) => boolean },
): Promise<NodeDetailPayload> {
  const resolvedDir = resolve(stateDir);
  const agentsDir = join(resolvedDir, 'logs', 'agents');
  const dbPath = join(resolvedDir, 'run.db');
  const includePrior = options?.includePriorGenerations ?? true;

  const [{ plan, unitTaskIds }, lock, recentMeta] = await Promise.all([
    loadNodePlanMetadata(resolvedDir, mode, nodeId),
    inspectRunLock(join(resolvedDir, 'run.lock'), {
      hostname: options?.hostname,
      isPidAlive: options?.isPidAlive,
    }),
    readRecentAgentMetaFiles(agentsDir),
  ]);

  let dbInvocations: InvocationLedgerRow[] = [];
  let attempts: NodeAttemptDetail[] = [];
  let gates: NodeGateDetail[] = [];
  let spans: ActivitySpanRow[] = [];
  let currentGeneration: number | undefined;
  let activeSessionId: string | undefined;
  const allCompletedIds = new Set<string>();

  if (await fileExists(dbPath)) {
    let ledger: RunLedger | undefined;
    try {
      ledger = new RunLedger(dbPath, { readOnly: true });
      const meta = ledger.getRunMeta();
      currentGeneration = meta?.generation;
      const sessions = ledger.listSessions();
      activeSessionId = resolveActiveSessionIdFromLedger(
        sessions,
        lock,
        options?.hostname ?? osHostname(),
        options?.isPidAlive ?? isPidAlive,
      );

      const allInv = ledger.listInvocations();
      for (const inv of allInv) if (!inv.pending) allCompletedIds.add(inv.id);

      const genOk = (g: number): boolean => includePrior || currentGeneration === undefined || g === currentGeneration;

      dbInvocations = allInv.filter(
        (inv) =>
          genOk(inv.generation)
          && (mode === 'tasks' ? inv.taskId === nodeId : inv.unitId === nodeId),
      );

      const taskIds = unitTaskIds.length > 0 ? unitTaskIds : mode === 'tasks' ? [nodeId] : [];
      const taskIdSet = new Set(taskIds);
      if (taskIds.length > 0) {
        const rawAttempts =
          taskIds.length === 1
            ? ledger.listAttempts(taskIds[0]!)
            : ledger.listAttempts().filter((a) => taskIdSet.has(a.taskId));
        attempts = rawAttempts
          .filter((a) => genOk(a.generation))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 25)
          .map(mapLedgerAttempt);
      }

      const scopeIds = new Set([nodeId, ...taskIds]);
      gates = ledger
        .listGateResults()
        .filter((g) => genOk(g.generation) && scopeIds.has(g.scopeId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 30)
        .map(mapLedgerGate);

      spans = ledger
        .listSpans(mode === 'tasks' ? { taskId: nodeId } : { unitId: nodeId })
        .filter((s) => genOk(s.generation));
    } catch (error) {
      rethrowInspectionLedgerError(dbPath, error);
    } finally {
      ledger?.close();
    }
  }

  const livenessCtx: AgentMetaLivenessContext = {
    lock,
    ...(activeSessionId !== undefined ? { activeSessionId } : {}),
    ...(currentGeneration !== undefined ? { currentGeneration } : {}),
    completedIds: allCompletedIds,
    ...(options?.hostname !== undefined ? { localHostname: options.hostname } : {}),
    ...(options?.isPidAlive !== undefined ? { isPidAlive: options.isPidAlive } : {}),
  };

  const { invocations, logPathById } = await resolveInvocationsWithLogs({
    agentsDir,
    dbInvocations,
    recentMeta,
    filterMeta: (meta) => {
      if (!includePrior && currentGeneration !== undefined && typeof meta.generation === 'number' && meta.generation !== currentGeneration) {
        return false;
      }
      return mode === 'tasks' ? meta.taskId === nodeId : meta.unitId === nodeId;
    },
    livenessCtx,
  });

  const output = await selectAndReadInvocationTail(invocations, logPathById, requestedInvocationId);
  const matchTokens = mode === 'tasks' ? [nodeId] : [nodeId, ...unitTaskIds];
  const logs = await loadRecentMigrationLogs(resolvedDir, 80, matchTokens);
  const trace = buildChronologicalTrace({ invocations, attempts, gates, spans });

  return {
    mode,
    nodeId,
    ...(plan !== undefined ? { plan } : {}),
    invocations,
    ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
    outputFormatted: output.outputFormatted,
    outputRaw: output.outputRaw,
    outputTruncated: output.outputTruncated,
    attempts,
    gates,
    logs,
    trace,
  };
}

function classifyUnitActivityKind(
  item: { readonly role?: string; readonly taskId?: string; readonly spanKind?: string },
): { readonly kind: string; readonly label: string } {
  if (item.spanKind) {
    if (item.spanKind === 'unit-gate-det') return { kind: 'unit-gate-det', label: 'Unit Deterministic Gates' };
    if (item.spanKind === 'unit-gate-audit' || item.spanKind === 'unit-audit-shard') {
      return { kind: 'unit-gate-audit', label: 'Unit Semantic Audit' };
    }
    if (item.spanKind === 'unit-resolver') return { kind: 'resolver', label: 'Unit Resolver' };
    if (item.spanKind === 'unit-wip-health') return { kind: 'unit-wip-health', label: 'WIP Health Checks' };
    if (item.spanKind === 'api-evolution') return { kind: 'api-evolution', label: 'API Evolution' };
    if (item.spanKind === 'unit-publish') return { kind: 'unit-publish', label: 'Unit Publish' };
  }
  const role = item.role ?? 'agent';
  if (item.taskId?.startsWith('spine:')) return { kind: 'spine', label: 'JIT Unit Spine' };
  if (item.taskId?.startsWith('integrate:')) return { kind: 'integrate', label: 'Final Unit Integration' };
  if (role === 'implementer') return { kind: 'implementer', label: 'Implementer' };
  if (role === 'auditor') {
    return item.taskId
      ? { kind: 'task-audit', label: 'Task Audit' }
      : { kind: 'unit-gate-audit', label: 'Unit Semantic Audit' };
  }
  if (role === 'resolver') return { kind: 'resolver', label: 'Unit Resolver' };
  if (role === 'api-evolver' || role === 'evolution') {
    return { kind: 'api-evolution', label: 'API Evolution' };
  }
  return { kind: role, label: role };
}

function computeUnitBreakdown(
  invocations: readonly NodeInvocationDetail[],
  gates: readonly NodeGateDetail[],
  spans: readonly ActivitySpanRow[],
): readonly UnitActivityBreakdown[] {
  const buckets = new Map<string, { label: string; count: number; durationMs: number; costUsd: number }>();
  const add = (kind: string, label: string, durationMs: number, costUsd: number): void => {
    const existing = buckets.get(kind) ?? { label, count: 0, durationMs: 0, costUsd: 0 };
    existing.count += 1;
    existing.durationMs += Math.max(0, durationMs);
    existing.costUsd += Math.max(0, costUsd);
    buckets.set(kind, existing);
  };

  for (const inv of invocations) {
    const { kind, label } = classifyUnitActivityKind({ role: inv.role, taskId: inv.taskId });
    add(kind, label, inv.durationMs ?? 0, inv.costUsd);
  }

  for (const gate of gates) {
    if ((gate.durationMs ?? 0) > 0) {
      const isUnitGate = gate.gateName.startsWith('unit-');
      add(
        isUnitGate ? 'unit-gate-det' : 'task-gate',
        isUnitGate ? 'Unit Deterministic Gates' : 'Task Verification Gates',
        gate.durationMs ?? 0,
        0,
      );
    }
  }

  // Include non-invocation spans that have recorded durations (e.g. unit-wip-health, api-evolution, unit-publish)
  for (const span of spans) {
    if (span.invocationId || span.kind === 'unit' || span.kind === 'stage') continue;
    if (span.kind === 'unit-gate-det' && buckets.has('unit-gate-det')) continue;
    if (span.kind === 'unit-gate-audit' && buckets.has('unit-gate-audit')) continue;
    const { kind, label } = classifyUnitActivityKind({ spanKind: span.kind });
    add(kind, label, span.durationMs ?? 0, 0);
  }

  return [...buckets.entries()]
    .map(([kind, b]) => ({
      kind,
      label: b.label,
      count: b.count,
      durationMs: Math.round(b.durationMs),
      costUsd: Math.round(b.costUsd * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.durationMs - a.durationMs || b.costUsd - a.costUsd || a.kind.localeCompare(b.kind));
}

async function loadStageArtifacts(stateDir: string, stage: number): Promise<readonly StageArtifactSummary[]> {
  interface ArtifactCandidate {
    readonly name: string;
    readonly relPath: string;
    readonly fallbackRelPath?: string;
  }
  const candidates: ArtifactCandidate[] =
    stage === 0
      ? [
          {
            name: 'source-summary.json',
            relPath: join('analysis', 'source-summary.json'),
            fallbackRelPath: join('plan', 'source-summary.json'),
          },
          { name: 'file-sccs.json', relPath: join('analysis', 'file-sccs.json') },
        ]
      : stage === 1
        ? [
            { name: 'architecture-proposal.json', relPath: join('plan', 'architecture-proposal.json') },
            { name: 'architecture.md', relPath: join('plan', 'architecture.md') },
            { name: 'patterns.md', relPath: join('plan', 'patterns.md') },
            { name: 'charter.md', relPath: join('plan', 'charter.md') },
            { name: 'boundary-review.json', relPath: join('plan', 'boundary-review.json') },
          ]
        : stage === 2
          ? [
              { name: 'frozen-plan.json', relPath: join('plan', 'frozen-plan.json') },
              { name: 'parallel-width.json', relPath: join('plan', 'parallel-width.json') },
            ]
          : stage === 5
            ? [
                { name: 'report.json', relPath: join('reports', 'report.json') },
                { name: 'report.md', relPath: join('reports', 'report.md') },
              ]
            : [];

  return Promise.all(
    candidates.map(async ({ name, relPath, fallbackRelPath }): Promise<StageArtifactSummary> => {
      let resolvedRelPath = relPath;
      let fullPath = join(stateDir, resolvedRelPath);
      let exists = await fileExists(fullPath);
      if (!exists && fallbackRelPath !== undefined) {
        const fallbackFull = join(stateDir, fallbackRelPath);
        if (await fileExists(fallbackFull)) {
          resolvedRelPath = fallbackRelPath;
          fullPath = fallbackFull;
          exists = true;
        }
      }
      if (!exists || !name.endsWith('.json')) {
        return { name, path: resolvedRelPath, exists };
      }
      try {
        const parsed = await readJson<Record<string, unknown>>(fullPath);
        const summary: Record<string, unknown> = {};
        if (Array.isArray(parsed['units'])) summary['units'] = parsed['units'].length;
        if (Array.isArray(parsed['tasks'])) summary['tasks'] = parsed['tasks'].length;
        if (Array.isArray(parsed['files'])) summary['files'] = parsed['files'].length;
        if (Array.isArray(parsed['sccs'])) summary['sccs'] = parsed['sccs'].length;
        if (typeof parsed['totalLines'] === 'number') summary['totalLines'] = parsed['totalLines'];
        if (typeof parsed['effectiveParallelWidth'] === 'number') {
          summary['effectiveParallelWidth'] = parsed['effectiveParallelWidth'];
        }
        if (typeof parsed['planHash'] === 'string') {
          summary['planHash'] = parsed['planHash'].slice(0, 12);
        }
        if (typeof parsed['assuranceLevel'] === 'string') {
          summary['assuranceLevel'] = parsed['assuranceLevel'];
        }
        return {
          name,
          path: resolvedRelPath,
          exists: true,
          ...(Object.keys(summary).length > 0 ? { summary } : {}),
        };
      } catch {
        return { name, path: resolvedRelPath, exists: true };
      }
    }),
  );
}

/**
 * Unified read-only entity inspector supporting all 6 visualizer entity kinds:
 * `stage`, `session`, `unit`, `task`, `invocation`, and `safe-point`.
 */
async function readTrustedProgressSnapshot(
  resolvedDir: string,
  runMeta: { readonly runId: string; readonly updatedAt: string } | undefined,
  currentGeneration: number | undefined,
): Promise<ProgressSnapshot | undefined> {
  const progressPath = join(resolvedDir, 'progress.json');
  if (!(await fileExists(progressPath))) return undefined;
  try {
    const progressJson = await readJson<ProgressSnapshot>(progressPath);
    const progressSameRun =
      runMeta === undefined
      || progressJson.runId === runMeta.runId
      || progressJson.runId === 'waiting';
    const gen = currentGeneration ?? 0;
    const progressGenOk =
      gen === 0
        ? progressJson.generation === undefined || progressJson.generation === 0
        : progressJson.generation === gen;
    const progressUpdatedMs = progressJson.updatedAt ? Date.parse(progressJson.updatedAt) : Number.NaN;
    const metaUpdatedMs = runMeta?.updatedAt ? Date.parse(runMeta.updatedAt) : Number.NaN;
    const canTrust =
      progressSameRun
      && progressGenOk
      && (gen === 0
        || (Number.isFinite(progressUpdatedMs)
          && (!Number.isFinite(metaUpdatedMs) || progressUpdatedMs >= metaUpdatedMs - PROGRESS_JSON_WIP_GRACE_MS)));
    return canTrust ? progressJson : undefined;
  } catch {
    return undefined;
  }
}

export async function loadEntityInspection(
  stateDir: string,
  kind: InspectionEntityKind,
  id: string,
  opts: EntityInspectionOptions = {},
): Promise<EntityInspectionPayload> {
  const resolvedDir = resolve(stateDir);
  const agentsDir = join(resolvedDir, 'logs', 'agents');
  const dbPath = join(resolvedDir, 'run.db');
  const includePrior = opts.includePriorGenerations ?? true;

  if (kind === 'unit' || kind === 'task') {
    const mode = kind === 'unit' ? 'units' : 'tasks';
    const detail = await loadNodeDetail(resolvedDir, mode, id, opts.invocationId, {
      includePriorGenerations: includePrior,
      hostname: opts.hostname,
      isPidAlive: opts.isPidAlive,
    });

    let currentGeneration: number | undefined;
    let spans: ActivitySpanRow[] = [];
    let obligations: ObligationRecord[] | undefined;
    let tasks: EntityInspectionTaskItem[] | undefined;
    let status: string | undefined;
    let summary: Record<string, unknown> | undefined;

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        const runMeta = ledger.getRunMeta();
        currentGeneration = runMeta?.generation;
        const genOk = (g: number): boolean => includePrior || currentGeneration === undefined || g === currentGeneration;
        spans = ledger
          .listSpans(kind === 'task' ? { taskId: id } : { unitId: id })
          .filter((s) => genOk(s.generation));

        if (kind === 'unit') {
          const unitRow = ledger.getUnit(id);
          status = unitRow?.cert?.status ?? unitRow?.status;
          obligations = ledger.listObligations({ unitId: id });
          const unitTasks = ledger.listTasks({ unitId: id });
          const frozenPath = join(resolvedDir, 'plan', 'frozen-plan.json');
          const planTasksById = new Map<string, FrozenPlan['tasks'][number]>();
          let unitName = id;
          if (await fileExists(frozenPath)) {
            try {
              const fp = await readJson<FrozenPlan>(frozenPath);
              const fpUnit = fp.units.find((u) => u.id === id);
              if (fpUnit?.name) unitName = fpUnit.name;
              for (const t of fp.tasks) planTasksById.set(t.id, t);
            } catch {
              // Ignore unreadable plan
            }
          }

          const unitPublished = status === 'certified' || status === 'provisional';
          const progressIntegratedTaskIds = new Set<string>();
          if (!unitPublished) {
            const progressJson = await readTrustedProgressSnapshot(resolvedDir, runMeta, currentGeneration);
            for (const pt of progressJson?.tasks ?? []) {
              if (pt.status === 'integrated') {
                progressIntegratedTaskIds.add(pt.taskId);
              }
            }
          }

          const disambiguatedNames = disambiguateUnitTaskLabels(
            unitTasks.map((t) => {
              const pt = planTasksById.get(t.taskId);
              const ownedPaths = pt?.ownedPaths && pt.ownedPaths.length > 0 ? pt.ownedPaths : t.ownedPaths;
              return {
                taskId: t.taskId,
                name: pt?.name ?? t.taskId,
                ...(ownedPaths.length > 0 ? { ownedPaths } : {}),
              };
            }),
            unitName,
          );
          tasks = unitTasks.map((t) => {
            const isWipIntegrated =
              t.status === 'pending' && (Boolean(t.wipCompleted) || progressIntegratedTaskIds.has(t.taskId));
            const effectiveStatus = isWipIntegrated ? 'integrated' : t.status;
            const wipCompleted =
              effectiveStatus === 'integrated'
                ? isWipIntegrated
                : Boolean(t.wipCompleted);
            const rawName = planTasksById.get(t.taskId)?.name ?? t.taskId;
            return {
              taskId: t.taskId,
              name: disambiguatedNames.get(t.taskId) ?? rawName,
              status: effectiveStatus,
              ...(wipCompleted ? { wipCompleted: true } : {}),
            };
          });
          const safePoints = ledger.listSafePoints();
          const finalSp =
            safePoints.find((sp) => sp.name === 'final')
            ?? safePoints.find((sp) => sp.name === 'verified')
            ?? safePoints[safePoints.length - 1];
          const expectedTreeOid = finalSp?.treeOid ?? unitRow?.cert?.treeOid;
          const unitClosure = evaluateObligationClosure({
            obligations,
            ...(expectedTreeOid ? { expectedTreeOid } : {}),
            ...(unitRow?.cert ? { unitCertificates: [unitRow.cert] } : {}),
            safePoints,
          });
          summary = {
            unitVersion: unitRow?.unitVersion ?? 0,
            targetPath: unitRow?.targetPath,
            invocations: detail.invocations.length,
            costUsd: Math.round(detail.invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000,
            computeMs: detail.invocations.reduce((s, i) => s + (i.durationMs ?? 0), 0),
            gateMs: detail.gates.reduce((s, g) => s + (g.durationMs ?? 0), 0),
            obligationClosed: unitClosure.closed,
            openObligations: unitClosure.open,
            mismatchedObligations: unitClosure.mismatchedTreeIds.length,
          };
        } else {
          const taskRow = ledger.getTask(id);
          const isSpine = id.startsWith('spine:');
          const isIntegrate = id.startsWith('integrate:');
          const isLifecycle = isSpine || isIntegrate;
          const resolvedUnitId =
            taskRow?.unitId ?? (isLifecycle ? id.slice(id.indexOf(':') + 1) : detail.invocations[0]?.unitId);
          const hasRunningInvocation = detail.invocations.some((i) => i.status === 'running');

          const progressJson = await readTrustedProgressSnapshot(resolvedDir, runMeta, currentGeneration);
          const progressTaskStatus =
            (isLifecycle ? progressJson?.lifecycleTasks?.[id] : undefined)
            ?? progressJson?.tasks?.find((t) => t.taskId === id)?.status;

          let wipCompleted = false;
          if (taskRow) {
            if (taskRow.status === 'integrated') {
              status = 'integrated';
            } else if (taskRow.status === 'failed') {
              status = 'failed';
            } else if (taskRow.status === 'running' && (await inspectRunLock(join(resolvedDir, 'run.lock'), {
              hostname: opts.hostname, isPidAlive: opts.isPidAlive,
            })).state === 'active') {
              status = 'running';
            } else if (Boolean(taskRow.wipCompleted) || progressTaskStatus === 'integrated') {
              status = 'integrated';
              wipCompleted = true;
            } else if (hasRunningInvocation) {
              status = 'running';
            } else {
              status = taskRow.status;
            }
          } else if (isLifecycle && resolvedUnitId) {
            const owningUnit = ledger.getUnit(resolvedUnitId);
            const unitDone =
              owningUnit?.status === 'certified'
              || owningUnit?.status === 'provisional'
              || owningUnit?.cert?.status === 'certified'
              || owningUnit?.cert?.status === 'provisional';
            const currentGenSpans = spans.filter((s) => currentGeneration === undefined || s.generation === currentGeneration);
            const gen = currentGeneration ?? 0;
            const unitTasks = ledger.listTasks({ unitId: resolvedUnitId })
              .filter((t) => !t.taskId.startsWith('spine:') && !t.taskId.startsWith('integrate:'));
            const progressIntegrated = new Set((progressJson?.tasks ?? [])
              .filter((t) => t.status === 'integrated').map((t) => t.taskId));
            const integrated = (t: typeof unitTasks[number]): boolean =>
              t.status === 'integrated' || Boolean(t.wipCompleted) || (t.status === 'pending' && progressIntegrated.has(t.taskId));
            const invocations = ledger.listInvocations().filter((i) => i.generation === gen);
            const latestIntegrateAt = latestIntegrationInvocationAt(resolvedUnitId, invocations);
            const enteredGate = unitEnteredGateAfterIntegration(resolvedUnitId, latestIntegrateAt,
              ledger.listGateResults({ scopeKind: 'unit', scopeId: resolvedUnitId, generation: gen }),
              invocations, ledger.listSpans({ unitId: resolvedUnitId }).filter((s) => s.generation === gen));
            status = resolveLifecycleStatus({
              kind: isSpine ? 'spine' : 'integrate',
              unitDone,
              live: hasRunningInvocation || currentGenSpans.some((s) => s.status === 'running'),
              spans: currentGenSpans.filter((s) => s.taskId === id && (s.kind === 'spine' || s.kind === 'integrate')),
              progressStatus: progressTaskStatus,
              trustProgressRunning: progressTaskStatus === 'running' && (await inspectRunLock(join(resolvedDir, 'run.lock'), {
                hostname: opts.hostname, isPidAlive: opts.isPidAlive,
              })).state === 'active',
              anyLeafStarted: unitTasks.some((t) => t.status !== 'pending' || Boolean(t.wipCompleted) || progressIntegrated.has(t.taskId)),
              allLeavesIntegrated: unitTasks.length > 0 && unitTasks.every(integrated),
              enteredUnitGate: enteredGate,
            }) ?? 'pending';
          } else if (hasRunningInvocation) {
            status = 'running';
          }

          summary = {
            unitId: resolvedUnitId,
            wipCompleted,
            invocations: detail.invocations.length,
            attempts: detail.attempts.length,
            costUsd: Math.round(detail.invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000,
            computeMs: detail.invocations.reduce((s, i) => s + (i.durationMs ?? 0), 0),
          };
        }
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const breakdown = kind === 'unit' ? computeUnitBreakdown(detail.invocations, detail.gates, spans) : undefined;
    return {
      kind,
      id,
      title: kind === 'unit' ? `Unit ${id}` : `Task ${id}`,
      ...(detail.plan?.description !== undefined ? { subtitle: detail.plan.description } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(detail.plan !== undefined ? { plan: detail.plan } : {}),
      invocations: detail.invocations,
      ...(detail.selectedInvocationId !== undefined ? { selectedInvocationId: detail.selectedInvocationId } : {}),
      outputFormatted: detail.outputFormatted,
      outputRaw: detail.outputRaw,
      outputTruncated: detail.outputTruncated,
      attempts: detail.attempts,
      gates: detail.gates,
      spans,
      trace: detail.trace ?? [],
      logs: detail.logs,
      ...(breakdown !== undefined ? { breakdown } : {}),
      ...(obligations !== undefined ? { obligations } : {}),
      ...(tasks !== undefined ? { tasks } : {}),
    };
  }

  const lock = await inspectRunLock(join(resolvedDir, 'run.lock'), {
    hostname: opts.hostname,
    isPidAlive: opts.isPidAlive,
  });

  if (kind === 'invocation') {
    let dbRow: InvocationLedgerRow | undefined;
    let currentGeneration: number | undefined;
    let activeSessionId: string | undefined;
    let spans: ActivitySpanRow[] = [];
    const allCompletedIds = new Set<string>();

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        currentGeneration = ledger.getRunMeta()?.generation;
        activeSessionId = resolveActiveSessionIdFromLedger(
          ledger.listSessions(),
          lock,
          opts.hostname ?? osHostname(),
          opts.isPidAlive ?? isPidAlive,
        );
        const allInv = ledger.listInvocations();
        for (const inv of allInv) {
          if (!inv.pending) allCompletedIds.add(inv.id);
          if (inv.id === id) dbRow = inv;
        }
        spans = ledger.listSpans().filter((s) => s.invocationId === id);
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const directMeta = await readAgentMetaById(agentsDir, id);
    const livenessCtx: AgentMetaLivenessContext = {
      lock,
      ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      completedIds: allCompletedIds,
      ...(opts.hostname !== undefined ? { localHostname: opts.hostname } : {}),
      ...(opts.isPidAlive !== undefined ? { isPidAlive: opts.isPidAlive } : {}),
    };

    const { invocations, logPathById } = await resolveInvocationsWithLogs({
      agentsDir,
      dbInvocations: dbRow ? [dbRow] : [],
      recentMeta: directMeta ? [directMeta] : [],
      filterMeta: (m) => m.id === id,
      livenessCtx,
    });
    const output = await selectAndReadInvocationTail(invocations, logPathById, id);
    const chosen = invocations[0];
    const logTokens = [id, chosen?.taskId, chosen?.unitId].filter((v): v is string => Boolean(v));
    const logs = logTokens.length > 0 ? await loadRecentMigrationLogs(resolvedDir, 60, logTokens) : [];
    const trace = buildChronologicalTrace({ invocations, attempts: [], gates: [], spans });

    return {
      kind: 'invocation',
      id,
      title: chosen ? `${chosen.role} · ${chosen.stage}` : `Invocation ${id}`,
      ...(chosen?.model ? { subtitle: chosen.model } : {}),
      ...(chosen?.status !== undefined ? { status: chosen.status } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      ...(chosen
        ? {
            summary: {
              role: chosen.role,
              stage: chosen.stage,
              model: chosen.model,
              attempt: chosen.attempt,
              durationMs: chosen.durationMs,
              usageStatus: chosen.status === 'running' ? 'pending' : chosen.usageStatus ?? 'unknown',
              requestedModel: chosen.requestedModel,
              meteredModels: Object.keys(chosen.usageByModel ?? {}),
              costUsd: chosen.costUsd,
              inputTokens: chosen.inputTokens,
              cachedTokens: chosen.cachedTokens,
              cacheWriteTokens: chosen.cacheWriteTokens,
              outputTokens: chosen.outputTokens,
              ...(chosen.taskId !== undefined ? { taskId: chosen.taskId } : {}),
              ...(chosen.unitId !== undefined ? { unitId: chosen.unitId } : {}),
              ...(chosen.sessionId !== undefined ? { sessionId: chosen.sessionId } : {}),
              ...(chosen.generation !== undefined ? { generation: chosen.generation } : {}),
              ...(chosen.error !== undefined ? { error: chosen.error } : {}),
            },
          }
        : {}),
      invocations,
      ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
      outputFormatted: output.outputFormatted,
      outputRaw: output.outputRaw,
      outputTruncated: output.outputTruncated,
      attempts: [],
      gates: [],
      spans,
      trace,
      logs,
    };
  }

  if (kind === 'safe-point') {
    let safePoint: SafePointRecord | undefined;
    let currentGeneration: number | undefined;
    let gates: NodeGateDetail[] = [];

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        currentGeneration = ledger.getRunMeta()?.generation;
        safePoint = ledger.getSafePoint(id);
        if (safePoint) {
          const spTree = safePoint.treeOid;
          gates = ledger
            .listGateResults()
            .filter((g) => g.treeOid === spTree)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 30)
            .map(mapLedgerGate);
        }
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const certifiedCount = safePoint?.unitCerts.filter((c) => c.status === 'certified').length ?? 0;
    const provisionalCount = safePoint?.unitCerts.filter((c) => c.status === 'provisional').length ?? 0;
    const trace = buildChronologicalTrace({ invocations: [], attempts: [], gates, spans: [] });

    return {
      kind: 'safe-point',
      id,
      title: `Safe Point: ${id}`,
      ...(safePoint ? { subtitle: `${safePoint.kind} · gen ${safePoint.generation}` } : {}),
      ...(safePoint ? { status: safePoint.kind } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      ...(safePoint
        ? {
            summary: {
              name: safePoint.name,
              kind: safePoint.kind,
              generation: safePoint.generation,
              commitOid: safePoint.commitOid,
              treeOid: safePoint.treeOid,
              createdAt: safePoint.createdAt,
              unitCertCount: safePoint.unitCerts.length,
              certifiedUnits: certifiedCount,
              provisionalUnits: provisionalCount,
            },
          }
        : {}),
      invocations: [],
      outputFormatted: '',
      outputRaw: '',
      outputTruncated: false,
      attempts: [],
      gates,
      spans: [],
      trace,
      logs: await loadRecentMigrationLogs(resolvedDir, 40, [id]),
      ...(safePoint !== undefined ? { safePoint } : {}),
    };
  }

  if (kind === 'stage') {
    const stageNum = parseStageNumber(id);
    const recentMeta = await readRecentAgentMetaFiles(agentsDir);
    let dbInvocations: InvocationLedgerRow[] = [];
    let gates: NodeGateDetail[] = [];
    let spans: ActivitySpanRow[] = [];
    let currentGeneration: number | undefined;
    let activeSessionId: string | undefined;
    let stage5Assurance: RunAssuranceEvaluation | undefined;
    const allCompletedIds = new Set<string>();

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        currentGeneration = ledger.getRunMeta()?.generation;
        activeSessionId = resolveActiveSessionIdFromLedger(
          ledger.listSessions(),
          lock,
          opts.hostname ?? osHostname(),
          opts.isPidAlive ?? isPidAlive,
        );
        const genOk = (g: number): boolean => includePrior || currentGeneration === undefined || g === currentGeneration;
        const allInv = ledger.listInvocations();
        for (const inv of allInv) if (!inv.pending) allCompletedIds.add(inv.id);
        dbInvocations = allInv.filter((inv) => inv.stage === stageNum && genOk(inv.generation));
        const allLedgerGates = ledger.listGateResults();
        gates = allLedgerGates
          .filter((g) => genOk(g.generation) && gateBelongsToStage(g, stageNum))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 50)
          .map(mapLedgerGate);
        spans = ledger.listSpans({ stage: stageNum }).filter((s) => genOk(s.generation));
        if (stageNum === 5 && currentGeneration !== undefined) {
          const safePoints = ledger.listSafePoints();
          const finalSp =
            safePoints.find((sp) => sp.name === 'final')
            ?? safePoints.find((sp) => sp.name === 'verified')
            ?? safePoints[safePoints.length - 1];
          const unitCertificates: UnitCertificate[] = ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);
          const genGates: GateResult[] = allLedgerGates
            .filter((g) => g.generation === currentGeneration)
            .map((row) => ({
              gateName: row.gateName,
              tier: 3,
              passed: row.passed,
              treeOid: row.treeOid,
              durationMs: row.durationMs,
              findings: row.findings,
              ...(row.evidence !== undefined ? { evidence: row.evidence } : {}),
              ...(row.deferred ? { deferred: true } : {}),
              ...(row.deferralReason !== undefined ? { deferralReason: row.deferralReason } : {}),
            }));
          stage5Assurance = evaluateRunAssurance({
            finalTreeOid: finalSp?.treeOid ?? '',
            gateResults: genGates,
            obligations: ledger.listObligations(),
            unitCertificates,
            safePoints,
          });
        }
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const livenessCtx: AgentMetaLivenessContext = {
      lock,
      ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      completedIds: allCompletedIds,
      ...(opts.hostname !== undefined ? { localHostname: opts.hostname } : {}),
      ...(opts.isPidAlive !== undefined ? { isPidAlive: opts.isPidAlive } : {}),
    };

    const [{ invocations, logPathById }, artifacts, logs] = await Promise.all([
      resolveInvocationsWithLogs({
        agentsDir,
        dbInvocations,
        recentMeta,
        filterMeta: (m) =>
          parseStageNumber(m.stage) === stageNum
          && (includePrior || currentGeneration === undefined || m.generation === undefined || m.generation === currentGeneration),
        livenessCtx,
      }),
      loadStageArtifacts(resolvedDir, stageNum),
      loadRecentMigrationLogs(resolvedDir, 100, { stage: stageNum }),
    ]);

    const output = await selectAndReadInvocationTail(invocations, logPathById, opts.invocationId);
    const trace = buildChronologicalTrace({ invocations, attempts: [], gates, spans });
    const costUsd = Math.round(invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000;
    const computeMs = invocations.reduce((s, i) => s + (i.durationMs ?? 0), 0);
    const gateMs = gates.reduce((s, g) => s + (g.durationMs ?? 0), 0);

    return {
      kind: 'stage',
      id: String(stageNum),
      title: STAGE_TITLES[stageNum] ?? `Stage ${stageNum}`,
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      summary: {
        stage: stageNum,
        invocations: invocations.length,
        activeInvocations: invocations.filter((i) => i.status === 'running').length,
        costUsd,
        computeMs,
        gateMs,
        gates: gates.length,
        spans: spans.length,
        ...(stage5Assurance !== undefined
          ? {
              assuranceLevel: stage5Assurance.level,
              obligationClosed: stage5Assurance.closure.closed,
              openObligations: stage5Assurance.closure.open,
              mismatchedObligations: stage5Assurance.closure.mismatchedTreeIds.length,
            }
          : {}),
      },
      invocations,
      ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
      outputFormatted: output.outputFormatted,
      outputRaw: output.outputRaw,
      outputTruncated: output.outputTruncated,
      attempts: [],
      gates,
      spans,
      trace,
      logs,
      artifacts,
    };
  }

  // kind === 'session'
  const recentMeta = await readRecentAgentMetaFiles(agentsDir);
  let session: RunSessionRow | undefined;
  let currentGeneration: number | undefined;
  let activeSessionId: string | undefined;
  let dbInvocations: InvocationLedgerRow[] = [];
  let gates: NodeGateDetail[] = [];
  let spans: ActivitySpanRow[] = [];
  const allCompletedIds = new Set<string>();

  if (await fileExists(dbPath)) {
    let ledger: RunLedger | undefined;
    try {
      ledger = new RunLedger(dbPath, { readOnly: true });
      currentGeneration = ledger.getRunMeta()?.generation;
      const sessions = ledger.listSessions();
      activeSessionId = resolveActiveSessionIdFromLedger(
        sessions,
        lock,
        opts.hostname ?? osHostname(),
        opts.isPidAlive ?? isPidAlive,
      );
      session = sessions.find((s) => s.sessionId === id);

      const allInv = ledger.listInvocations();
      for (const inv of allInv) if (!inv.pending) allCompletedIds.add(inv.id);

      const sessionStart = session?.startedAt;
      const sessionEnd = session?.endedAt ?? (session?.exitStatus === 'running' ? undefined : session?.lastHeartbeatAt);
      const inWindow = (ts: string): boolean => {
        if (!sessionStart) return false;
        if (ts < sessionStart) return false;
        if (sessionEnd && ts > sessionEnd) return false;
        return true;
      };

      dbInvocations = allInv.filter(
        (inv) => inv.sessionId === id || (inv.sessionId === undefined && inWindow(inv.createdAt)),
      );
      gates = ledger
        .listGateResults()
        .filter((g) => g.sessionId === id || (g.sessionId === undefined && inWindow(g.createdAt)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 50)
        .map(mapLedgerGate);
      spans = ledger.listSpans({ sessionId: id });
    } catch (error) {
      rethrowInspectionLedgerError(dbPath, error);
    } finally {
      ledger?.close();
    }
  }

  const livenessCtx: AgentMetaLivenessContext = {
    lock,
    ...(activeSessionId !== undefined ? { activeSessionId } : {}),
    ...(currentGeneration !== undefined ? { currentGeneration } : {}),
    completedIds: allCompletedIds,
    ...(opts.hostname !== undefined ? { localHostname: opts.hostname } : {}),
    ...(opts.isPidAlive !== undefined ? { isPidAlive: opts.isPidAlive } : {}),
  };

  const { invocations, logPathById } = await resolveInvocationsWithLogs({
    agentsDir,
    dbInvocations,
    recentMeta,
    filterMeta: (m) => m.sessionId === id,
    livenessCtx,
  });
  const output = await selectAndReadInvocationTail(invocations, logPathById, opts.invocationId);
  const trace = buildChronologicalTrace({ invocations, attempts: [], gates, spans });

  const allLogs = await loadRecentMigrationLogs(resolvedDir, 400);
  const sessionLogs = session
    ? allLogs
        .filter((l) => {
          if (!l.timestamp) return false;
          if (l.timestamp < session.startedAt) return false;
          const end = session.endedAt ?? (session.exitStatus === 'running' ? undefined : session.lastHeartbeatAt);
          if (end && l.timestamp > end) return false;
          return true;
        })
        .slice(-100)
    : [];

  const durationMs = session
    ? Math.max(
        0,
        Date.parse(session.endedAt ?? (session.sessionId === activeSessionId ? new Date().toISOString() : session.lastHeartbeatAt))
          - Date.parse(session.startedAt),
      )
    : 0;

  return {
    kind: 'session',
    id,
    title: session ? `Session ${session.command} (PID ${session.pid})` : `Session ${id}`,
    ...(session?.exitReason !== undefined ? { subtitle: session.exitReason } : {}),
    ...(session !== undefined ? { status: session.sessionId === activeSessionId ? 'running' : session.exitStatus === 'running' ? 'crashed' : session.exitStatus } : {}),
    ...(currentGeneration !== undefined ? { currentGeneration } : {}),
    ...(session
      ? {
          summary: {
            sessionId: session.sessionId,
            generation: session.generation,
            pid: session.pid,
            hostname: session.hostname,
            command: session.command,
            ...(session.fromSafePoint !== undefined ? { fromSafePoint: session.fromSafePoint } : {}),
            startedAt: session.startedAt,
            lastHeartbeatAt: session.lastHeartbeatAt,
            ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
            durationMs,
            exitStatus: session.sessionId === activeSessionId ? 'running' : session.exitStatus === 'running' ? 'crashed' : session.exitStatus,
            ...(session.exitReason !== undefined ? { exitReason: session.exitReason } : {}),
            mergeWaitMs: session.mergeWaitMs,
            rebaseRetries: session.rebaseRetries,
            discardedCandidates: session.discardedCandidates,
            invocations: invocations.length,
            costUsd: Math.round(invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000,
          },
        }
      : {}),
    invocations,
    ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
    outputFormatted: output.outputFormatted,
    outputRaw: output.outputRaw,
    outputTruncated: output.outputTruncated,
    attempts: [],
    gates,
    spans,
    trace,
    logs: sessionLogs,
    ...(session !== undefined ? { session } : {}),
  };
}
