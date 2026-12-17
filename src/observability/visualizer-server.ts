/**
 * Live HTTP + Server-Sent Events (SSE) visualization server for AAMF
 * migrations.
 *
 * Operates in two synchronized modes:
 * - **Embedded mode** (`aamf run --visualize` / `aamf resume --visualize`):
 *   subscribes directly to `ProgressReporter` for zero-latency live streaming,
 *   enriching read-only telemetry from `run.db` when `stateDir` is configured.
 * - **Standalone watch mode** (`aamf visualize -c <config>`): projects live
 *   state read-only via `RunStateProjector` (`run.db` + `run.lock` + `plan/` +
 *   `progress.json` + `logs/agents/`).
 *
 * @module observability/visualizer-server
 */

import { spawn } from 'node:child_process';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join, resolve } from 'node:path';
import type { FrozenPlan } from '../spec/contracts.js';
import { fileExists, readJson } from '../util/fs.js';
import type { InspectRunLockOptions } from '../workspace/run-lock.js';
import {
  computeUnitScopedTaskGraphLayout,
  type GraphLayoutTelemetry,
  type TaskGraphLayout,
} from './graph-layout.js';
import {
  loadEntityInspection,
  loadNodeDetail,
  loadRecentMigrationLogs,
  type EntityInspectionPayload,
  type InspectionEntityKind,
  type MigrationLogFilter,
} from './node-inspector.js';
import type {
  ProgressReporter,
  ProgressSnapshot,
  TaskProgressEntry,
  UnitProgressEntry,
} from './progress.js';
import { normalizeSnapshotMetering } from './progress.js';
import {
  buildPlanPreviewSnapshot,
  loadHistoryPayload,
  loadTimelinePayload,
  projectRunState,
  type HistoryPayload,
  type PlanPreviewFile,
  type TimelinePayload,
} from './run-state-projector.js';
import { reconcileConvergenceSnapshots } from './convergence/progress.js';
import {
  buildVisualizerPayload,
  createEmptyVisualizerPayload,
  renderVisualizerPayloadHtml,
  type VisualizerPayload,
} from './visualizer-html.js';

export const DEFAULT_VISUALIZER_HOST = '127.0.0.1';
export const DEFAULT_VISUALIZER_PORT = 4173;

const WATCH_DEBOUNCE_MS = 50;

const WATCHED_STATE_REL_PATHS: readonly string[] = [
  'run.db',
  'run.db-wal',
  'progress.json',
  'run.lock',
  join('plan', 'frozen-plan.json'),
  join('plan', 'architecture-proposal.json'),
  join('logs', 'agents'),
  'stage4-diagnostics',
];

async function statToken(filePath: string, ignoreZeroByte = false): Promise<string> {
  try {
    const info = await stat(filePath, { bigint: true });
    if (ignoreZeroByte && info.size === 0n) return '-';
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return '-';
  }
}

async function computeStateDirFingerprint(
  stateDir: string,
  activeAgentIds: readonly string[],
): Promise<string> {
  const entries: Array<readonly [path: string, ignoreZeroByte: boolean]> =
    WATCHED_STATE_REL_PATHS.map((rel) => [join(stateDir, rel), rel === 'run.db-wal'] as const);
  if (activeAgentIds.length > 0) {
    const sortedIds = [...new Set(activeAgentIds)].sort();
    for (const id of sortedIds) {
      entries.push([join(stateDir, 'logs', 'agents', `${id}.meta.json`), false]);
    }
  }
  const tokens = await Promise.all(entries.map(([p, ignoreZero]) => statToken(p, ignoreZero)));
  return tokens.join('|');
}

const VALID_INSPECT_KINDS: ReadonlySet<string> = new Set<InspectionEntityKind>([
  'stage',
  'session',
  'unit',
  'task',
  'invocation',
  'safe-point',
]);

export interface VisualizerServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface MigrationVisualizerServerOptions {
  /** In-process reporter for zero-latency embedded live streaming. */
  readonly reporter?: ProgressReporter;
  /** Migration state directory containing `progress.json`, `run.db`, and `plan/frozen-plan.json`. */
  readonly stateDir?: string;
  /** Optional explicit `frozen-plan.json` or `architecture-proposal.json` path to preview before running. */
  readonly planPath?: string;
  /** Project display name used before any snapshot exists on disk. */
  readonly projectName?: string;
  /** Configured worker concurrency cap displayed alongside active workers. */
  readonly maxWorkers?: number;
  /** Configured Stage 4 & Stage 5 convergence round cap (`spec.verification.maxConvergenceRounds`). */
  readonly maxConvergenceRounds?: number;
  /** Bind host (defaults to loopback `127.0.0.1`). */
  readonly host?: string;
  /** Bind port (`0` selects an available OS port; defaults to `4173`). */
  readonly port?: number;
  /** Poll fallback interval (ms) in watch mode (defaults to `500`). */
  readonly pollIntervalMs?: number;
  /** Periodic SSE clock resync interval (ms) while running with unchanged state (defaults to `5000`). */
  readonly clockResyncIntervalMs?: number;
  /** SSE keep-alive heartbeat interval (ms) (defaults to `15000`). */
  readonly heartbeatIntervalMs?: number;
}

export interface LoadSnapshotOptions extends InspectRunLockOptions {
  /** Configured Stage 4 & Stage 5 convergence round cap (`spec.verification.maxConvergenceRounds`). */
  readonly maxConvergenceRounds?: number;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

/**
 * Create a clean placeholder snapshot when the visualizer starts before the
 * migration has written its first progress snapshot.
 */
export function createWaitingSnapshot(
  projectName = 'migration',
  now: () => number = () => Date.now(),
): ProgressSnapshot {
  const iso = new Date(now()).toISOString();
  return {
    projectName,
    runId: 'waiting',
    runStatus: 'waiting',
    currentStage: 0,
    stageLabel: 'Waiting for migration run to start',
    startedAt: iso,
    updatedAt: iso,
    wallTimeMs: 0,
    activeWorkers: 0,
    tasksTotal: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
    tasksRunning: 0,
    unitsTotal: 0,
    unitsCertified: 0,
    unitsProvisional: 0,
    effectiveParallelWidth: 0,
    serializationRatio: 0,
    invocations: 0,
    ...normalizeSnapshotMetering({ invocations: 0 }),
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
    costUsd: 0,
    mergeQueueWaitMs: 0,
    rebaseRetries: 0,
    discardedCandidates: 0,
    safePoints: [],
    units: [],
    tasks: [],
  };
}

/**
 * Normalize a `ProgressSnapshot` loaded from disk, filling in any missing
 * dependency or metadata fields from `FrozenPlan` when available.
 */
export function normalizeSnapshotWithPlan(
  raw: ProgressSnapshot,
  plan?: FrozenPlan,
): ProgressSnapshot {
  const planUnits = new Map(plan?.units.map((u) => [u.id, u]) ?? []);
  const planTasks = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);

  const units: UnitProgressEntry[] = (raw.units ?? []).map((u) => {
    const pu = planUnits.get(u.unitId);
    const targetPath = u.targetPath ?? pu?.targetPath;
    return {
      unitId: u.unitId,
      name: u.name || pu?.name || u.unitId,
      ...(targetPath !== undefined ? { targetPath } : {}),
      dependsOn: Array.isArray(u.dependsOn) && u.dependsOn.length > 0
        ? [...u.dependsOn]
        : [...(pu?.dependsOn ?? [])],
      status: u.status,
      totalTasks: u.totalTasks,
      completedTasks: u.completedTasks,
    };
  });

  const tasks: TaskProgressEntry[] = (raw.tasks ?? []).map((t) => {
    const pt = planTasks.get(t.taskId);
    const difficulty = t.difficulty ?? pt?.difficulty;
    const estimatedLines = t.estimatedLines ?? pt?.estimatedLines;
    return {
      taskId: t.taskId,
      unitId: t.unitId,
      name: t.name || pt?.name || t.taskId,
      dependsOn: Array.isArray(t.dependsOn) && t.dependsOn.length > 0
        ? [...t.dependsOn]
        : [...(pt?.dependsOn ?? [])],
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(estimatedLines !== undefined ? { estimatedLines } : {}),
      status: t.status,
      ...(t.wipCompleted !== undefined ? { wipCompleted: t.wipCompleted } : {}),
      ...(t.lastError !== undefined ? { lastError: t.lastError } : {}),
    };
  });

  const unitsProvisional =
    raw.unitsProvisional ?? units.filter((u) => u.status === 'provisional').length;

  return {
    ...raw,
    ...normalizeSnapshotMetering(raw),
    unitsProvisional,
    units,
    tasks,
  };
}

/**
 * Load a pre-migration visualization snapshot directly from a `frozen-plan.json`
 * or `architecture-proposal.json` file so operators can inspect the full plan
 * before starting Stage 3 execution.
 */
export async function loadSnapshotFromPlanFile(
  planPath: string,
  projectName = 'migration',
): Promise<ProgressSnapshot> {
  const resolvedPath = resolve(planPath);
  const raw = await readJson<PlanPreviewFile>(resolvedPath);
  return buildPlanPreviewSnapshot(raw, projectName);
}

/**
 * Load the latest authoritative `ProgressSnapshot` from an AAMF state directory
 * via `projectRunState` (strictly read-only).
 */
export async function loadSnapshotFromStateDir(
  stateDir: string,
  fallbackProjectName = 'migration',
  options: LoadSnapshotOptions = {},
): Promise<ProgressSnapshot | undefined> {
  return projectRunState(stateDir, {
    ...options,
    fallbackProjectName,
  });
}

/**
 * Best-effort cross-platform browser launcher for `aamf visualize --open`.
 */
export function openVisualizerInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
): boolean {
  try {
    const [cmd, args]: [string, string[]] =
      platform === 'darwin'
        ? ['open', [url]]
        : platform === 'win32'
          ? ['cmd', ['/c', 'start', '', url]]
          : ['xdg-open', [url]];
    const child = spawnFn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function buildTelemetryFromSnapshot(snapshot: ProgressSnapshot): GraphLayoutTelemetry | undefined {
  if (!snapshot.taskTelemetry && !snapshot.unitTelemetry) return undefined;
  return {
    ...(snapshot.taskTelemetry !== undefined ? { tasks: snapshot.taskTelemetry } : {}),
    ...(snapshot.unitTelemetry !== undefined ? { units: snapshot.unitTelemetry } : {}),
  };
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function computeSnapshotFingerprint(snapshot: ProgressSnapshot, topologyHash: string): string {
  const {
    updatedAt: _updatedAt,
    wallTimeMs: _wallTimeMs,
    activeWallTimeMs: _activeWallTimeMs,
    calendarSpanMs: _calendarSpanMs,
    pausedTimeMs: _pausedTimeMs,
    stage4,
    stage5,
    activeAgents,
    sessions,
    stages,
    unitTelemetry,
    taskTelemetry,
    ...rest
  } = snapshot;

  const runningTaskIds = new Set(
    snapshot.tasks.filter((t) => t.status === 'running').map((t) => t.taskId),
  );
  const activeUnitIds = new Set(
    snapshot.units.filter((u) => u.status === 'in-progress').map((u) => u.unitId),
  );

  const stripVolatileConvergence = (view: ProgressSnapshot['stage4']) => {
    if (!view) return undefined;
    const {
      elapsedMs: _e,
      activeElapsedMs: _ae,
      calendarElapsedMs: _ce,
      ...vRest
    } = view;
    return vRest;
  };
  const stableStage4 = stripVolatileConvergence(stage4);
  const stableStage5 = stripVolatileConvergence(stage5);

  const stableAgents = activeAgents?.map(({ elapsedMs: _em, ...aRest }) => aRest);
  const stableSessions = sessions?.map(({ durationMs: _dm, ...sRest }) => sRest);
  const stableStages = stages?.map(({ activeDurationMs: _ad, substeps, ...stRest }) => ({
    ...stRest,
    substeps: substeps.map((sub) =>
      sub.status === 'running'
        ? { kind: sub.kind, label: sub.label, status: sub.status, count: sub.count }
        : sub,
    ),
  }));

  const stableUnitTelemetry = unitTelemetry
    ? Object.fromEntries(
        Object.entries(unitTelemetry).map(([uid, tel]) => {
          if (activeUnitIds.has(uid) || tel.activePhase !== undefined) {
            const { activeWallMs: _aw, ...tRest } = tel;
            return [uid, tRest];
          }
          return [uid, tel];
        }),
      )
    : undefined;

  const stableTaskTelemetry = taskTelemetry
    ? Object.fromEntries(
        Object.entries(taskTelemetry).map(([tid, tel]) => {
          if (runningTaskIds.has(tid)) {
            const { durationMs: _dm, ...tRest } = tel;
            return [tid, tRest];
          }
          return [tid, tel];
        }),
      )
    : undefined;

  return JSON.stringify({
    topologyHash,
    snapshot: {
      ...rest,
      ...(stableStage4 !== undefined ? { stage4: stableStage4 } : {}),
      ...(stableStage5 !== undefined ? { stage5: stableStage5 } : {}),
      ...(stableAgents !== undefined ? { activeAgents: stableAgents } : {}),
      ...(stableSessions !== undefined ? { sessions: stableSessions } : {}),
      ...(stableStages !== undefined ? { stages: stableStages } : {}),
      ...(stableUnitTelemetry !== undefined ? { unitTelemetry: stableUnitTelemetry } : {}),
      ...(stableTaskTelemetry !== undefined ? { taskTelemetry: stableTaskTelemetry } : {}),
    },
  });
}

export class MigrationVisualizerServer {
  private readonly reporter?: ProgressReporter;
  private readonly stateDir?: string;
  private readonly planPath?: string;
  private readonly projectName: string;
  private readonly maxWorkers?: number;
  private readonly maxConvergenceRounds?: number;
  private readonly host: string;
  private readonly port: number;
  private readonly pollIntervalMs: number;
  private readonly clockResyncIntervalMs: number;
  private readonly heartbeatIntervalMs: number;

  private server?: Server;
  private address?: VisualizerServerAddress;
  private unsubscribe?: () => void;
  private fsWatcher?: FSWatcher;
  private pollTimer?: ReturnType<typeof setInterval>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private watchDebounceTimer?: ReturnType<typeof setTimeout>;
  private refreshInFlight = false;
  private refreshPending = false;
  private lastDiskFingerprint?: string;
  private lastDiskRefreshAtMs = 0;
  private broadcastQueue: Promise<void> = Promise.resolve();

  private readonly clients = new Set<ServerResponse>();
  private readonly unitLayoutCache = new Map<string, TaskGraphLayout>();
  private currentSnapshot: ProgressSnapshot;
  private currentPayload: VisualizerPayload;
  private lastPayloadJson = '';
  private lastStateJson = '';
  private lastBroadcastFingerprint = '';
  private lastBroadcastAtMs = 0;
  private lastTopologyHash = '';

  constructor(options: MigrationVisualizerServerOptions = {}) {
    this.reporter = options.reporter;
    this.stateDir = options.stateDir ? resolve(options.stateDir) : undefined;
    this.planPath = options.planPath ? resolve(options.planPath) : undefined;
    this.projectName = options.projectName ?? 'migration';
    this.maxWorkers = options.maxWorkers;
    this.maxConvergenceRounds = options.maxConvergenceRounds;
    this.host = options.host ?? DEFAULT_VISUALIZER_HOST;
    this.port = options.port ?? DEFAULT_VISUALIZER_PORT;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.clockResyncIntervalMs = options.clockResyncIntervalMs ?? 5_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.currentSnapshot = this.withMaxWorkers(
      options.reporter
        ? options.reporter.getSnapshot()
        : createWaitingSnapshot(this.projectName),
    );
    this.currentPayload = createEmptyVisualizerPayload(this.currentSnapshot);
    this.lastPayloadJson = JSON.stringify(this.currentPayload);
    this.lastStateJson = JSON.stringify({
      topologyHash: this.currentPayload.topologyHash,
      snapshot: this.currentSnapshot,
    });
    this.lastTopologyHash = this.currentPayload.topologyHash;
    this.lastBroadcastFingerprint = computeSnapshotFingerprint(
      this.currentSnapshot,
      this.currentPayload.topologyHash,
    );
    this.lastBroadcastAtMs = Date.now();
  }

  private withMaxWorkers(snapshot: ProgressSnapshot): ProgressSnapshot {
    if (this.maxWorkers === undefined || snapshot.maxWorkers !== undefined) {
      return snapshot;
    }
    return { ...snapshot, maxWorkers: this.maxWorkers };
  }

  getAddress(): VisualizerServerAddress | undefined {
    return this.address;
  }

  getCurrentSnapshot(): ProgressSnapshot {
    return this.currentSnapshot;
  }

  private async enrichEmbeddedSnapshot(snapshot: ProgressSnapshot): Promise<ProgressSnapshot> {
    if (!this.reporter || !this.stateDir) return snapshot;
    const resolvedMaxRounds =
      this.maxConvergenceRounds ?? snapshot.stage5?.maxRounds ?? snapshot.stage4?.maxRounds;
    const dbPath = join(this.stateDir, 'run.db');
    if (await fileExists(dbPath)) {
      const projected = await projectRunState(this.stateDir, {
        fallbackProjectName: this.projectName,
        expectedLedgerRunId: snapshot.runId,
        maxConvergenceRounds: resolvedMaxRounds,
        embeddedRunStatus: snapshot.runStatus ?? 'running',
      });
      if (projected) {
        const projectedTaskById = new Map(projected.tasks.map((t) => [t.taskId, t]));
        const mergedTasks: TaskProgressEntry[] = snapshot.tasks.map((t) => {
          const pt = projectedTaskById.get(t.taskId);
          if (!pt) return t;
          if (pt.wipCompleted) {
            return t.wipCompleted ? t : { ...t, wipCompleted: true };
          }
          if (t.wipCompleted && pt.status === 'integrated' && !pt.wipCompleted) {
            const { wipCompleted: _cleared, ...rest } = t;
            return rest;
          }
          return t;
        });

        const mergedLifecycle =
          snapshot.lifecycleTasks || projected.lifecycleTasks
            ? { ...(projected.lifecycleTasks ?? {}), ...(snapshot.lifecycleTasks ?? {}) }
            : undefined;

        return {
          ...snapshot,
          invocations: projected.invocations,
          inputTokens: projected.inputTokens,
          cachedTokens: projected.cachedTokens,
          outputTokens: projected.outputTokens,
          cacheHitRate: projected.cacheHitRate,
          costUsd: projected.costUsd,
          ...normalizeSnapshotMetering(projected),
          ...(projected.generation !== undefined ? { generation: projected.generation } : {}),
          ...(projected.activeWallTimeMs !== undefined ? { activeWallTimeMs: projected.activeWallTimeMs } : {}),
          ...(projected.calendarSpanMs !== undefined ? { calendarSpanMs: projected.calendarSpanMs } : {}),
          ...(projected.pausedTimeMs !== undefined ? { pausedTimeMs: projected.pausedTimeMs } : {}),
          ...(projected.totalComputeMs !== undefined ? { totalComputeMs: projected.totalComputeMs } : {}),
          ...(projected.totalGateMs !== undefined ? { totalGateMs: projected.totalGateMs } : {}),
          ...(projected.sessionCount !== undefined ? { sessionCount: projected.sessionCount } : {}),
          ...(projected.sessions !== undefined ? { sessions: projected.sessions } : {}),
          ...(projected.activeAgents !== undefined ? { activeAgents: projected.activeAgents } : {}),
          ...(projected.stages !== undefined ? { stages: projected.stages } : {}),
          ...(projected.tasksPublished !== undefined ? { tasksPublished: projected.tasksPublished } : {}),
          ...(projected.tasksWipCompleted !== undefined ? { tasksWipCompleted: projected.tasksWipCompleted } : {}),
          mergeQueueWaitMs: Math.max(snapshot.mergeQueueWaitMs, projected.mergeQueueWaitMs),
          rebaseRetries: Math.max(snapshot.rebaseRetries, projected.rebaseRetries),
          discardedCandidates: Math.max(snapshot.discardedCandidates, projected.discardedCandidates),
          ...(projected.safePoints.length > 0 ? { safePoints: projected.safePoints } : {}),
          tasks: mergedTasks,
          ...(mergedLifecycle !== undefined ? { lifecycleTasks: mergedLifecycle } : {}),
          ...(projected.unitTelemetry !== undefined ? { unitTelemetry: projected.unitTelemetry } : {}),
          ...(projected.taskTelemetry !== undefined ? { taskTelemetry: projected.taskTelemetry } : {}),
          ...(projected.stage4 !== undefined ? { stage4: projected.stage4 } : {}),
          ...(projected.stage5 !== undefined ? { stage5: projected.stage5 } : {}),
        };
      }
      return snapshot;
    }
    if (snapshot.currentStage >= 4) {
      if (snapshot.stage4 === undefined || (snapshot.currentStage >= 5 && snapshot.stage5 === undefined)) {
        return reconcileConvergenceSnapshots(snapshot, {
          stateDir: this.stateDir,
          maxConvergenceRounds: resolvedMaxRounds,
        });
      }
      if (resolvedMaxRounds !== undefined) {
        const nextStage4 =
          snapshot.stage4 && snapshot.stage4.maxRounds === undefined
            ? { ...snapshot.stage4, maxRounds: resolvedMaxRounds }
            : snapshot.stage4;
        const nextStage5 =
          snapshot.stage5 && snapshot.stage5.maxRounds === undefined
            ? { ...snapshot.stage5, maxRounds: resolvedMaxRounds }
            : snapshot.stage5;
        if (nextStage4 !== snapshot.stage4 || nextStage5 !== snapshot.stage5) {
          return {
            ...snapshot,
            ...(nextStage4 !== undefined ? { stage4: nextStage4 } : {}),
            ...(nextStage5 !== undefined ? { stage5: nextStage5 } : {}),
          };
        }
      }
    }
    return snapshot;
  }

  private async applyPayload(snapshot: ProgressSnapshot, emitSse: boolean): Promise<void> {
    let normalized = this.withMaxWorkers(snapshot);
    normalized = await this.enrichEmbeddedSnapshot(normalized);
    const payload = await buildVisualizerPayload(normalized);
    const payloadJson = JSON.stringify(payload);
    if (payloadJson === this.lastPayloadJson) return;

    const fingerprint = computeSnapshotFingerprint(normalized, payload.topologyHash);
    const structuralChanged = fingerprint !== this.lastBroadcastFingerprint;

    this.currentSnapshot = normalized;
    this.currentPayload = payload;
    this.lastPayloadJson = payloadJson;
    this.lastStateJson = JSON.stringify({
      topologyHash: payload.topologyHash,
      snapshot: normalized,
    });
    if (structuralChanged || payload.topologyHash !== this.lastTopologyHash) {
      this.unitLayoutCache.clear();
    }
    this.lastTopologyHash = payload.topologyHash;

    if (!emitSse) {
      this.lastBroadcastFingerprint = fingerprint;
      this.lastBroadcastAtMs = Date.now();
      return;
    }

    const now = Date.now();
    const periodicResync =
      normalized.runStatus === 'running'
      && now - this.lastBroadcastAtMs >= this.clockResyncIntervalMs;
    if (!structuralChanged && !periodicResync) return;

    this.lastBroadcastFingerprint = fingerprint;
    this.lastBroadcastAtMs = now;

    const frame = `event: snapshot\ndata: ${payloadJson}\n\n`;
    for (const res of [...this.clients]) {
      if (res.writableEnded || res.destroyed) {
        this.clients.delete(res);
        continue;
      }
      res.write(frame);
    }
  }

  /**
   * Push a new snapshot to all connected SSE clients (deduplicating identical
   * payloads and preserving FIFO order across async ELK layout passes).
   */
  broadcast(snapshot: ProgressSnapshot): void {
    this.broadcastQueue = this.broadcastQueue
      .then(() => this.applyPayload(snapshot, true))
      .catch(() => undefined);
  }

  /**
   * Start listening for HTTP + SSE connections and attach live telemetry hooks.
   */
  async start(): Promise<VisualizerServerAddress> {
    if (this.address) return this.address;

    let watchStateDir = false;
    let initialSnapshot = this.currentSnapshot;
    if (this.reporter) {
      initialSnapshot = this.reporter.getSnapshot();
      this.unsubscribe = this.reporter.subscribe((snap) => this.broadcast(snap));
    } else if (this.planPath) {
      initialSnapshot = await loadSnapshotFromPlanFile(this.planPath, this.projectName);
    } else if (this.stateDir) {
      this.lastDiskRefreshAtMs = Date.now();
      initialSnapshot =
        (await loadSnapshotFromStateDir(this.stateDir, this.projectName, {
          maxConvergenceRounds: this.maxConvergenceRounds,
        }))
        ?? this.currentSnapshot;
      const activeIds = (initialSnapshot.activeAgents ?? [])
        .map((a) => a.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      this.lastDiskFingerprint = await computeStateDirFingerprint(this.stateDir, activeIds);
      watchStateDir = true;
    }
    await this.applyPayload(initialSnapshot, false);
    if (watchStateDir) {
      this.attachStateDirWatch();
    }

    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(this.port, this.host, () => {
        server.off('error', rejectPromise);
        resolvePromise();
      });
    });

    const bound = server.address();
    const actualPort = typeof bound === 'object' && bound ? bound.port : this.port;
    const hostForUrl = this.host.includes(':') ? `[${this.host}]` : this.host;
    this.address = {
      host: this.host,
      port: actualPort,
      url: `http://${hostForUrl}:${actualPort}`,
    };

    this.heartbeatTimer = setInterval(() => {
      for (const res of [...this.clients]) {
        if (res.writableEnded || res.destroyed) {
          this.clients.delete(res);
        } else {
          res.write(': ping\n\n');
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    return this.address;
  }

  /**
   * Stop watching, disconnect all SSE clients, and close the HTTP server.
   */
  async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;

    this.fsWatcher?.close();
    this.fsWatcher = undefined;

    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }

    for (const res of [...this.clients]) {
      res.end();
    }
    this.clients.clear();

    const server = this.server;
    this.server = undefined;
    this.address = undefined;
    if (server) {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    }
  }

  private attachStateDirWatch(): void {
    const dir = this.stateDir;
    if (!dir) return;

    const scheduleWatchRefresh = (): void => {
      if (this.watchDebounceTimer) return;
      this.watchDebounceTimer = setTimeout(() => {
        this.watchDebounceTimer = undefined;
        void this.refreshFromDisk();
      }, WATCH_DEBOUNCE_MS);
      this.watchDebounceTimer.unref();
    };

    const tryWatch = (): void => {
      if (this.fsWatcher || !existsSync(dir)) return;
      try {
        this.fsWatcher = watch(dir, (_eventType, filename) => {
          if (
            !filename
            || filename === 'progress.json'
            || filename === 'run.db'
            || filename === 'run.db-wal'
            || filename === 'run.lock'
          ) {
            scheduleWatchRefresh();
          }
        });
        this.fsWatcher.on('error', () => {
          this.fsWatcher?.close();
          this.fsWatcher = undefined;
        });
      } catch {
        // Fallback polling continues cleanly if OS watchers are unavailable
      }
    };

    tryWatch();
    this.pollTimer = setInterval(() => {
      tryWatch();
      void this.refreshFromDisk();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  private async refreshFromDisk(): Promise<void> {
    const dir = this.stateDir;
    if (!dir) return;
    if (this.refreshInFlight) {
      this.refreshPending = true;
      return;
    }
    this.refreshInFlight = true;
    try {
      const activeIds = (this.currentSnapshot.activeAgents ?? [])
        .map((a) => a.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      const fingerprint = await computeStateDirFingerprint(dir, activeIds);
      const now = Date.now();
      const unchanged =
        this.lastDiskFingerprint !== undefined && fingerprint === this.lastDiskFingerprint;

      if (unchanged) {
        if (this.currentSnapshot.runStatus !== 'running') {
          return;
        }
        if (now - this.lastDiskRefreshAtMs < this.clockResyncIntervalMs) {
          return;
        }
      }

      this.lastDiskFingerprint = fingerprint;
      this.lastDiskRefreshAtMs = now;
      const next = await loadSnapshotFromStateDir(dir, this.projectName, {
        maxConvergenceRounds: this.maxConvergenceRounds,
      });
      if (next) {
        const nextActiveIds = (next.activeAgents ?? [])
          .map((a) => a.id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (
          nextActiveIds.length !== activeIds.length
          || nextActiveIds.some((id, i) => id !== activeIds[i])
        ) {
          this.lastDiskFingerprint = await computeStateDirFingerprint(dir, nextActiveIds);
        }
        this.broadcast(next);
      }
    } finally {
      this.refreshInFlight = false;
      if (this.refreshPending) {
        this.refreshPending = false;
        void this.refreshFromDisk();
      }
    }
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const path = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const query = qIdx >= 0 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : undefined;

    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    if (path === '/' || path === '/index.html') {
      const html = renderVisualizerPayloadHtml(this.currentPayload, {
        liveEndpoint: '/api/events',
        pollEndpoint: '/api/snapshot',
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (path === '/api/snapshot') {
      sendJson(res, 200, this.lastPayloadJson);
      return;
    }

    if (path === '/api/state') {
      sendJson(res, 200, this.lastStateJson);
      return;
    }

    if (path === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.flushHeaders();
      res.write(`event: snapshot\ndata: ${this.lastPayloadJson}\n\n`);
      this.clients.add(res);
      req.on('close', () => {
        this.clients.delete(res);
      });
      return;
    }

    if (path === '/health') {
      sendJson(res, 200, { ok: true, clients: this.clients.size });
      return;
    }

    if (path === '/api/timeline') {
      void this.handleTimelineRequest(res);
      return;
    }

    if (path === '/api/history') {
      void this.handleHistoryRequest(res);
      return;
    }

    if (path === '/api/logs') {
      void this.handleLogsRequest(query, res);
      return;
    }

    const unitLayoutMatch = /^\/api\/layout\/unit\/(.+)$/.exec(path);
    if (unitLayoutMatch) {
      let unitId: string;
      try {
        unitId = decodeURIComponent(unitLayoutMatch[1]!);
      } catch {
        sendJson(res, 400, { error: 'Invalid unit ID encoding' });
        return;
      }
      void this.handleUnitLayoutRequest(unitId, res);
      return;
    }

    const inspectMatch = /^\/api\/inspect\/([^/]+)\/(.+)$/.exec(path);
    if (inspectMatch) {
      const rawKind = inspectMatch[1]!;
      if (!VALID_INSPECT_KINDS.has(rawKind)) {
        sendJson(res, 400, { error: `Invalid inspection entity kind: ${rawKind}` });
        return;
      }
      let entityId: string;
      try {
        entityId = decodeURIComponent(inspectMatch[2]!);
      } catch {
        sendJson(res, 400, { error: 'Invalid entity ID encoding' });
        return;
      }
      const invocationId = query?.get('invocation') || undefined;
      const includePriorParam = query?.get('includePriorGenerations');
      const includePriorGenerations = includePriorParam === 'false' ? false : true;
      void this.handleInspectRequest(
        rawKind as InspectionEntityKind,
        entityId,
        invocationId,
        includePriorGenerations,
        res,
      );
      return;
    }

    const nodeMatch = /^\/api\/node\/(tasks|units)\/(.+)$/.exec(path);
    if (nodeMatch) {
      const mode = nodeMatch[1] as 'tasks' | 'units';
      let nodeId: string;
      try {
        nodeId = decodeURIComponent(nodeMatch[2]!);
      } catch {
        sendJson(res, 400, { error: 'Invalid node ID encoding' });
        return;
      }
      const invocationId = query?.get('invocation') || undefined;
      void this.handleNodeDetailRequest(mode, nodeId, invocationId, res);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  private async handleLogsRequest(query: URLSearchParams | undefined, res: ServerResponse): Promise<void> {
    const rawLimit = query?.get('limit');
    const parsedLimit = rawLimit ? Number(rawLimit) : 150;
    const limit = Number.isFinite(parsedLimit) ? Math.min(1000, Math.max(1, Math.trunc(parsedLimit))) : 150;
    const level = query?.get('level') || undefined;
    const rawStage = query?.get('stage');
    const parsedStage = rawStage !== null && rawStage !== undefined && rawStage !== '' ? Number(rawStage) : undefined;
    const stage = parsedStage !== undefined && Number.isFinite(parsedStage) ? Math.trunc(parsedStage) : undefined;
    const unitId = query?.get('unitId') || undefined;
    const taskId = query?.get('taskId') || undefined;

    const filter: MigrationLogFilter = {
      ...(level !== undefined ? { level } : {}),
      ...(stage !== undefined ? { stage } : {}),
      ...(unitId !== undefined ? { unitId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    };
    const hasFilter = Object.keys(filter).length > 0;
    const logs = this.stateDir
      ? await loadRecentMigrationLogs(this.stateDir, limit, hasFilter ? filter : undefined)
      : [];
    sendJson(res, 200, { logs });
  }

  private async handleUnitLayoutRequest(unitId: string, res: ServerResponse): Promise<void> {
    const cached = this.unitLayoutCache.get(unitId);
    if (cached) {
      sendJson(res, 200, cached);
      return;
    }
    const telemetry = buildTelemetryFromSnapshot(this.currentSnapshot);
    const layout = await computeUnitScopedTaskGraphLayout(
      this.currentSnapshot,
      unitId,
      telemetry ? { telemetry } : undefined,
    );
    this.unitLayoutCache.set(unitId, layout);
    sendJson(res, 200, layout);
  }

  private async handleInspectRequest(
    kind: InspectionEntityKind,
    id: string,
    invocationId: string | undefined,
    includePriorGenerations: boolean,
    res: ServerResponse,
  ): Promise<void> {
    const payload: EntityInspectionPayload = this.stateDir
      ? await loadEntityInspection(this.stateDir, kind, id, {
          ...(invocationId !== undefined ? { invocationId } : {}),
          includePriorGenerations,
        })
      : {
          kind,
          id,
          title: `${kind} ${id}`,
          invocations: [],
          outputFormatted: '',
          outputRaw: '',
          outputTruncated: false,
          attempts: [],
          gates: [],
          spans: [],
          trace: [],
          logs: [],
        };
    sendJson(res, 200, payload);
  }

  private async handleTimelineRequest(res: ServerResponse): Promise<void> {
    const payload: TimelinePayload = this.stateDir
      ? await loadTimelinePayload(this.stateDir, {
          fallbackProjectName: this.projectName,
          maxConvergenceRounds: this.maxConvergenceRounds,
        })
      : {
          runId: this.currentSnapshot.runId,
          generation: this.currentSnapshot.generation ?? 0,
          activeWallTimeMs: this.currentSnapshot.activeWallTimeMs ?? this.currentSnapshot.wallTimeMs,
          calendarSpanMs: this.currentSnapshot.calendarSpanMs ?? this.currentSnapshot.wallTimeMs,
          pausedTimeMs: this.currentSnapshot.pausedTimeMs ?? 0,
          totalComputeMs: this.currentSnapshot.totalComputeMs ?? 0,
          totalGateMs: this.currentSnapshot.totalGateMs ?? 0,
          sessions: this.currentSnapshot.sessions ?? [],
          pauseGaps: [],
          stages: this.currentSnapshot.stages ?? [],
          units: [],
          breakdownByRole: [],
          breakdownByModel: [],
          breakdownByStage: [],
        };
    sendJson(res, 200, payload);
  }

  private async handleHistoryRequest(res: ServerResponse): Promise<void> {
    const payload: HistoryPayload = this.stateDir
      ? await loadHistoryPayload(this.stateDir, {
          fallbackProjectName: this.projectName,
          maxConvergenceRounds: this.maxConvergenceRounds,
        })
      : {
          runId: this.currentSnapshot.runId,
          generation: this.currentSnapshot.generation ?? 0,
          sessions: this.currentSnapshot.sessions ?? [],
          safePoints: this.currentSnapshot.safePoints,
          invocations: [],
          obligations: {
            counts: { open: 0, discharged: 0, waived: 0, unverified: 0, total: 0 },
            items: [],
          },
          failures: [],
        };
    sendJson(res, 200, payload);
  }

  private async handleNodeDetailRequest(
    mode: 'tasks' | 'units',
    nodeId: string,
    invocationId: string | undefined,
    res: ServerResponse,
  ): Promise<void> {
    const detail = this.stateDir
      ? await loadNodeDetail(this.stateDir, mode, nodeId, invocationId)
      : {
        mode,
        nodeId,
        invocations: [],
        outputFormatted: '',
        outputRaw: '',
        outputTruncated: false,
        attempts: [],
        gates: [],
        logs: [],
        trace: [],
      };
    sendJson(res, 200, detail);
  }
}
