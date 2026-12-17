/**
 * Read-only agent output tail cleaning, mtime-cached agent metadata scanning,
 * and live-agent liveness checks.
 *
 * @module observability/inspector/agent-output
 */

import { open, readdir, readFile, stat } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { formatAgentOutputStream } from "@cadre-dev/framework/runtime";
import { isPidAlive, type RunLockInspection } from "../../workspace/run-lock.js";
import { formatCostUsd } from "../visualizer-ui/format.js";
import {
  DEFAULT_RECENT_META_LIMIT,
  JSONL_TAIL_FRAGMENT_RE,
  LEGACY_META_LOCK_GRACE_MS,
  LONG_BASE64_RUN_RE,
  MAX_AGENT_LOG_CHARS,
  MAX_AGENT_LOG_READ_BYTES,
  PURE_LONG_BASE64_RE,
  REASONING_FRAGMENT_RE,
  type AgentLogMetaExtended,
  type AgentMetaFileEntry,
  type CleanAgentOutputTail,
} from "./types.js";

export interface AgentMetaLivenessContext {
  readonly lock: RunLockInspection;
  readonly activeSessionId?: string;
  readonly currentGeneration?: number;
  readonly completedIds?: ReadonlySet<string>;
  readonly localHostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
}

export { formatAgentOutputStream, formatAgentOutputStream as formatAgentOutputText, formatCostUsd };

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


export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}


export function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}


export function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}


export function parseStageNumber(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    const match = /^(?:stage)?(\d+)$/.exec(trimmed);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return 0;
}


export function formatStageTag(raw: unknown): string {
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

export function tailText(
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


export async function readTailUtf8(filePath: string, maxBytes: number): Promise<string> {
  const buf = await readFile(filePath);
  if (buf.length <= maxBytes) return buf.toString('utf-8');
  return buf.subarray(buf.length - maxBytes).toString('utf-8');
}


export function resolveContainedPath(baseDir: string, relPath: string): string | undefined {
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

export function isSafeInvocationId(id: string): boolean {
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

