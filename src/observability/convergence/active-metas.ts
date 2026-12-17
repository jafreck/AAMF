/**
 * Active agent metadata discovery and mtime-cached scanning for Stage 4/5
 * convergence progress projection.
 *
 * @module observability/convergence/active-metas
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileExists } from "../../util/fs.js";
import {
  isAgentMetaLive,
  parseStageNumber,
  type AgentMetaLivenessContext,
} from "../node-inspector.js";
import type { Stage4InvocationSummary } from "../progress-types.js";
import {
  MAX_AGENTS_DIR_CACHE_ENTRIES,
  MAX_RECENT_META_FILES,
  asNumber,
  asOptionalNumber,
  asOptionalString,
  asString,
  type ActiveConvergenceMetaFilter,
} from "./progress-types.js";

interface AgentsDirCacheEntry {
  readonly dirMtimeNs: bigint;
  readonly filterKey: string;
  activeFilePaths: string[];
}

const agentsDirCache = new Map<string, AgentsDirCacheEntry>();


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

export function compareInvocations(a: Stage4InvocationSummary, b: Stage4InvocationSummary): number {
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

