/**
 * Live HTTP + Server-Sent Events (SSE) visualization server for AAMF
 * migrations.
 *
 * `aamf visualize` projects live or historical state read-only via
 * `RunStateProjector` (`run.db` + `run.lock` + `plan/` + `progress.json` +
 * `logs/agents/`), or previews an explicit plan.
 *
 * @module observability/visualizer-server
 */

import { existsSync, watch, type FSWatcher } from 'node:fs';
import {
  createServer,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join, resolve } from 'node:path';
import type { WideUnitModeThresholds } from '../analysis/index.js';
import type { TaskGraphLayout } from './graph-layout.js';
import type { ProgressSnapshot } from './progress.js';
import { projectRunStateWithAvailability } from './run-state-projector.js';
import { handleVisualizerRequest } from './server-routes.js';
import {
  WATCHED_STATE_DIRS,
  WATCH_DEBOUNCE_MS,
  computeSnapshotFingerprint,
  computeStateDirFingerprint,
  createWaitingSnapshot,
  loadSnapshotFromPlanFile,
  loadSnapshotFromStateDir,
  normalizeSnapshotWithPlan,
  openVisualizerInBrowser,
  type LoadSnapshotOptions,
} from './server-sse.js';
import {
  buildVisualizerPayload,
  createEmptyVisualizerPayload,
  type VisualizerPayload,
} from './visualizer-html.js';

export {
  createWaitingSnapshot,
  loadSnapshotFromPlanFile,
  loadSnapshotFromStateDir,
  normalizeSnapshotWithPlan,
  openVisualizerInBrowser,
  type LoadSnapshotOptions,
};

export const DEFAULT_VISUALIZER_HOST = '127.0.0.1';
export const DEFAULT_VISUALIZER_PORT = 4173;

export interface VisualizerServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface MigrationVisualizerServerOptions {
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
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly wideUnit?: WideUnitModeThresholds;
  /** Bind host (defaults to loopback `127.0.0.1`). */
  readonly host?: string;
  /** Bind port (`0` selects an available OS port; defaults to `4173`). */
  readonly port?: number;
  /** Poll fallback interval (ms) in watch mode (defaults to `500`). */
  readonly pollIntervalMs?: number;
  /** Refresh interval (ms) for unchanged running state or an unreadable ledger (defaults to `5000`). */
  readonly clockResyncIntervalMs?: number;
  /** SSE keep-alive heartbeat interval (ms) (defaults to `15000`). */
  readonly heartbeatIntervalMs?: number;
}

export class MigrationVisualizerServer {
  private readonly stateDir?: string;
  private readonly planPath?: string;
  private readonly projectName: string;
  private readonly maxWorkers?: number;
  private readonly maxConvergenceRounds?: number;
  private readonly wideUnitThresholds?: WideUnitModeThresholds;
  private readonly host: string;
  private readonly port: number;
  private readonly pollIntervalMs: number;
  private readonly clockResyncIntervalMs: number;
  private readonly heartbeatIntervalMs: number;

  private server?: Server;
  private address?: VisualizerServerAddress;
  private readonly fsWatchers = new Map<string, FSWatcher>();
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
    this.stateDir = options.stateDir ? resolve(options.stateDir) : undefined;
    this.planPath = options.planPath ? resolve(options.planPath) : undefined;
    this.projectName = options.projectName ?? 'migration';
    this.maxWorkers = options.maxWorkers;
    this.maxConvergenceRounds = options.maxConvergenceRounds;
    this.wideUnitThresholds = options.wideUnitThresholds ?? options.wideUnit;
    this.host = options.host ?? DEFAULT_VISUALIZER_HOST;
    this.port = options.port ?? DEFAULT_VISUALIZER_PORT;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.clockResyncIntervalMs = options.clockResyncIntervalMs ?? 5_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.currentSnapshot = this.withMaxWorkers(createWaitingSnapshot(this.projectName));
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

  private async applyPayload(snapshot: ProgressSnapshot, emitSse: boolean): Promise<void> {
    const normalized = this.withMaxWorkers(snapshot);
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
  private broadcast(snapshot: ProgressSnapshot): void {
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
    if (this.planPath) {
      initialSnapshot = await loadSnapshotFromPlanFile(
        this.planPath,
        this.projectName,
        this.wideUnitThresholds,
      );
    } else if (this.stateDir) {
      this.lastDiskRefreshAtMs = Date.now();
      const result = await projectRunStateWithAvailability(this.stateDir, {
        fallbackProjectName: this.projectName,
        maxConvergenceRounds: this.maxConvergenceRounds,
        wideUnitThresholds: this.wideUnitThresholds,
      });
      if (result.ledger.state === 'unreadable' || result.ledger.state === 'unsupported') {
        throw result.ledger.error;
      }
      initialSnapshot =
        result.snapshot
        ?? (result.degradation
          ? { ...this.currentSnapshot, ledgerDegradation: result.degradation }
          : this.currentSnapshot);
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

    const routeCtx = {
      ...(this.stateDir !== undefined ? { stateDir: this.stateDir } : {}),
      projectName: this.projectName,
      ...(this.maxConvergenceRounds !== undefined
        ? { maxConvergenceRounds: this.maxConvergenceRounds }
        : {}),
      ...(this.wideUnitThresholds !== undefined
        ? { wideUnitThresholds: this.wideUnitThresholds }
        : {}),
      clients: this.clients,
      unitLayoutCache: this.unitLayoutCache,
      getCurrentSnapshot: () => this.currentSnapshot,
      getCurrentPayload: () => this.currentPayload,
      getLastPayloadJson: () => this.lastPayloadJson,
      getLastStateJson: () => this.lastStateJson,
    };

    const server = createServer((req, res) => {
      handleVisualizerRequest(routeCtx, req, res);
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
    for (const watcher of this.fsWatchers.values()) watcher.close();
    this.fsWatchers.clear();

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
      for (const rel of WATCHED_STATE_DIRS) {
        if (this.fsWatchers.has(rel)) continue;
        const path = join(dir, rel);
        if (!existsSync(path)) continue;
        try {
          const watcher = watch(path, (_eventType, filename) => {
            if (
              rel !== ''
              || !filename
              || [
                'progress.json',
                'run.db',
                'run.db-wal',
                'run.lock',
                'plan',
                'logs',
                'stage4-diagnostics',
              ].includes(filename.toString())
            ) {
              scheduleWatchRefresh();
            }
          });
          this.fsWatchers.set(rel, watcher);
          watcher.on('error', () => {
            watcher.close();
            if (this.fsWatchers.get(rel) === watcher) this.fsWatchers.delete(rel);
          });
        } catch {
          // Fallback polling continues cleanly if OS watchers are unavailable
        }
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
        if (
          this.currentSnapshot.runStatus !== 'running'
          && this.currentSnapshot.ledgerDegradation?.state !== 'unreadable'
        ) {
          return;
        }
        if (now - this.lastDiskRefreshAtMs < this.clockResyncIntervalMs) {
          return;
        }
      }

      this.lastDiskFingerprint = fingerprint;
      this.lastDiskRefreshAtMs = now;
      const result = await projectRunStateWithAvailability(dir, {
        fallbackProjectName: this.projectName,
        maxConvergenceRounds: this.maxConvergenceRounds,
        wideUnitThresholds: this.wideUnitThresholds,
      });
      const ledgerFailed =
        result.ledger.state === 'unreadable' || result.ledger.state === 'unsupported';
      const next =
        result.snapshot
        ?? (ledgerFailed
          ? this.currentSnapshot
          : result.degradation || this.currentSnapshot.ledgerDegradation
            ? createWaitingSnapshot(this.projectName)
            : undefined);
      if (next) {
        const degraded = result.degradation
          ? { ...next, ledgerDegradation: result.degradation }
          : next;
        this.broadcast(degraded);
      }
    } finally {
      this.refreshInFlight = false;
      if (this.refreshPending) {
        this.refreshPending = false;
        void this.refreshFromDisk();
      }
    }
  }
}
