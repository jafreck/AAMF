/**
 * Live HTTP + Server-Sent Events (SSE) visualization server for AAMF
 * migrations.
 *
 * The run ledger publishes revision invalidations; clients request a new
 * summary at the advertised revision. An explicit plan preview is static.
 *
 * @module observability/visualizer-server
 */

import {
  createServer,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join, resolve } from 'node:path';
import type { WideUnitModeThresholds } from '../analysis/index.js';
import { readRunInvalidation } from './ledger-availability.js';
import type { ProgressSnapshot } from './progress-types.js';
import type { RunInvalidation } from './progress-types.js';
import { projectRunStateWithAvailability } from './run-state-projector.js';
import { handleVisualizerRequest } from './server-routes.js';
import {
  createWaitingSnapshot,
  loadSnapshotFromPlanFile,
  loadSnapshotFromStateDir,
  openVisualizerInBrowser,
  writeSseFrame,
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
  /** Migration state directory containing `run.db` and optional evidence. */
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
  /** Committed revision polling interval (ms; defaults to `500`). */
  readonly pollIntervalMs?: number;
  /** Refresh interval (ms) for unchanged running state or an unreadable ledger (defaults to `5000`). */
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
  private readonly heartbeatIntervalMs: number;

  private server?: Server;
  private address?: VisualizerServerAddress;
  private pollTimer?: ReturnType<typeof setInterval>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private refreshInFlight?: Promise<void>;
  private lastInvalidation = '';

  private readonly clients = new Set<ServerResponse>();
  private currentSnapshot: ProgressSnapshot;
  private currentPayload: VisualizerPayload;
  private lastPayloadJson = '';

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
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.currentSnapshot = this.withMaxWorkers(createWaitingSnapshot(this.projectName));
    this.currentPayload = createEmptyVisualizerPayload(this.currentSnapshot);
    this.lastPayloadJson = JSON.stringify(this.currentPayload);
  }

  private withMaxWorkers(snapshot: ProgressSnapshot): ProgressSnapshot {
    if (snapshot.revision !== undefined || this.maxWorkers === undefined || snapshot.maxWorkers !== undefined) {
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

  private async applyPayload(snapshot: ProgressSnapshot): Promise<void> {
    const recorded = (stage: ProgressSnapshot['stage4']): ProgressSnapshot['stage4'] => stage && ({
      ...stage, rounds: stage.rounds.slice(-30), latestGates: stage.latestGates.slice(-50),
      nextRoundOffset: stage.rounds.length > 30 ? 30 : undefined,
      openObligations: { ...stage.openObligations, items: undefined },
    });
    const normalized = this.withMaxWorkers({
      ...snapshot,
      sessions: snapshot.sessions?.slice(-20),
      stage4: recorded(snapshot.stage4),
      stage5: recorded(snapshot.stage5),
    });
    const payload = await buildVisualizerPayload(normalized);
    const payloadJson = JSON.stringify(payload);
    if (payloadJson === this.lastPayloadJson) return;

    this.currentSnapshot = normalized;
    this.currentPayload = payload;
    this.lastPayloadJson = payloadJson;

  }

  private getInvalidation(): RunInvalidation {
    if (this.planPath) return { state: 'preview' };
    return this.stateDir ? readRunInvalidation(join(this.stateDir, 'run.db')) : { state: 'absent' };
  }

  private broadcastInvalidation(): void {
    const data = JSON.stringify(this.getInvalidation());
    if (data === this.lastInvalidation) return;
    this.lastInvalidation = data;
    const frame = `event: revision\ndata: ${data}\n\n`;
    for (const res of [...this.clients]) {
      if (res.writableEnded || res.destroyed) {
        this.clients.delete(res);
        continue;
      }
      if (!writeSseFrame(res, frame)) this.clients.delete(res);
    }
  }

  /**
   * Start listening for HTTP + SSE connections and attach live telemetry hooks.
   */
  async start(): Promise<VisualizerServerAddress> {
    if (this.address) return this.address;

    if (this.planPath) {
      await this.applyPayload(await loadSnapshotFromPlanFile(
        this.planPath,
        this.projectName,
        this.wideUnitThresholds,
      ));
    } else {
      await this.refreshSnapshot();
    }

    const routeCtx = {
      ...(this.stateDir !== undefined && !this.planPath ? { stateDir: this.stateDir } : {}),
      clients: this.clients,
      getCurrentSnapshot: () => this.currentSnapshot,
      getCurrentPayload: () => this.currentPayload,
      getLastPayloadJson: () => this.lastPayloadJson,
      getInvalidation: () => this.getInvalidation(),
      refreshSnapshot: () => this.refreshSnapshot(),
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
        } else if (!writeSseFrame(res, ': ping\n\n')) {
          this.clients.delete(res);
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
    if (this.stateDir && !this.planPath) {
      this.lastInvalidation = JSON.stringify(this.getInvalidation());
      this.pollTimer = setInterval(() => {
        if (this.clients.size > 0) this.broadcastInvalidation();
      }, this.pollIntervalMs);
      this.pollTimer.unref();
    }

    return this.address;
  }

  /**
   * Stop watching, disconnect all SSE clients, and close the HTTP server.
   */
  async close(): Promise<void> {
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

  private async refreshSnapshot(): Promise<void> {
    const dir = this.stateDir;
    if (!dir || this.planPath) return;
    if (this.refreshInFlight) return this.refreshInFlight;
    const marker = this.getInvalidation();
    if (marker.state === 'ready' && !this.currentSnapshot.ledgerDegradation
      && marker.runId === this.currentSnapshot.runId && marker.revision === this.currentSnapshot.revision) return;
    this.refreshInFlight = (async () => {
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
            || this.currentSnapshot.runId !== 'waiting'
            ? createWaitingSnapshot(this.projectName)
            : undefined);
      if (next) {
        const degraded = result.degradation
          ? { ...next, ledgerDegradation: result.degradation }
          : next;
        await this.applyPayload(degraded);
      }
    })().finally(() => { this.refreshInFlight = undefined; });
    return this.refreshInFlight;
  }
}
