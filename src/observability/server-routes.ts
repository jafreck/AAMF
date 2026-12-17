/**
 * HTTP route dispatch and API handlers for `MigrationVisualizerServer`.
 *
 * @module observability/server-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import type { WideUnitModeThresholds } from '../analysis/index.js';
import { UnsupportedLedgerSchemaError } from '../workspace/run-ledger.js';
import { computeUnitScopedTaskGraphLayout, type TaskGraphLayout } from './graph-layout.js';
import {
  UnreadableLedgerError,
  readLedgerAvailability,
  throwIfLedgerFailed,
} from './ledger-availability.js';
import {
  loadEntityInspection,
  loadNodeDetail,
  loadRecentMigrationLogs,
  type EntityInspectionPayload,
  type InspectionEntityKind,
  type MigrationLogFilter,
} from './node-inspector.js';
import type { ProgressSnapshot } from './progress.js';
import {
  loadHistoryPayload,
  loadTimelinePayload,
  type HistoryPayload,
  type TimelinePayload,
} from './run-state-projector.js';
import { buildTelemetryFromSnapshot } from './server-sse.js';
import { renderVisualizerPayloadHtml, type VisualizerPayload } from './visualizer-html.js';

const VALID_INSPECT_KINDS: ReadonlySet<string> = new Set<InspectionEntityKind>([
  'stage',
  'session',
  'unit',
  'task',
  'invocation',
  'safe-point',
]);

export interface VisualizerRouteContext {
  readonly stateDir?: string;
  readonly projectName: string;
  readonly maxConvergenceRounds?: number;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly clients: Set<ServerResponse>;
  readonly unitLayoutCache: Map<string, TaskGraphLayout>;
  readonly getCurrentSnapshot: () => ProgressSnapshot;
  readonly getCurrentPayload: () => VisualizerPayload;
  readonly getLastPayloadJson: () => string;
  readonly getLastStateJson: () => string;
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function requireAvailableLedger(stateDir?: string): void {
  if (stateDir) throwIfLedgerFailed(readLedgerAvailability(resolve(stateDir, 'run.db')));
}

function sendLedgerError(res: ServerResponse, error: unknown): boolean {
  if (!(error instanceof UnreadableLedgerError || error instanceof UnsupportedLedgerSchemaError)) {
    return false;
  }
  sendJson(res, 503, {
    error: error.message,
    ledgerState: error instanceof UnsupportedLedgerSchemaError ? 'unsupported' : 'unreadable',
  });
  return true;
}

async function handleLogsRequest(
  ctx: VisualizerRouteContext,
  query: URLSearchParams | undefined,
  res: ServerResponse,
): Promise<void> {
  const rawLimit = query?.get('limit');
  const parsedLimit = rawLimit ? Number(rawLimit) : 150;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(1000, Math.max(1, Math.trunc(parsedLimit)))
    : 150;
  const level = query?.get('level') || undefined;
  const rawStage = query?.get('stage');
  const parsedStage =
    rawStage !== null && rawStage !== undefined && rawStage !== '' ? Number(rawStage) : undefined;
  const stage =
    parsedStage !== undefined && Number.isFinite(parsedStage)
      ? Math.trunc(parsedStage)
      : undefined;
  const unitId = query?.get('unitId') || undefined;
  const taskId = query?.get('taskId') || undefined;

  const filter: MigrationLogFilter = {
    ...(level !== undefined ? { level } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(unitId !== undefined ? { unitId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
  };
  const hasFilter = Object.keys(filter).length > 0;
  const logs = ctx.stateDir
    ? await loadRecentMigrationLogs(ctx.stateDir, limit, hasFilter ? filter : undefined)
    : [];
  sendJson(res, 200, { logs });
}

async function handleUnitLayoutRequest(
  ctx: VisualizerRouteContext,
  unitId: string,
  res: ServerResponse,
): Promise<void> {
  const cached = ctx.unitLayoutCache.get(unitId);
  if (cached) {
    sendJson(res, 200, cached);
    return;
  }
  const snapshot = ctx.getCurrentSnapshot();
  const telemetry = buildTelemetryFromSnapshot(snapshot);
  const layout = await computeUnitScopedTaskGraphLayout(
    snapshot,
    unitId,
    telemetry ? { telemetry } : undefined,
  );
  ctx.unitLayoutCache.set(unitId, layout);
  sendJson(res, 200, layout);
}

async function handleInspectRequest(
  ctx: VisualizerRouteContext,
  kind: InspectionEntityKind,
  id: string,
  invocationId: string | undefined,
  includePriorGenerations: boolean,
  res: ServerResponse,
): Promise<void> {
  try {
    requireAvailableLedger(ctx.stateDir);
    const payload: EntityInspectionPayload = ctx.stateDir
      ? await loadEntityInspection(ctx.stateDir, kind, id, {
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
  } catch (error) {
    if (!sendLedgerError(res, error)) throw error;
  }
}

async function handleTimelineRequest(
  ctx: VisualizerRouteContext,
  res: ServerResponse,
): Promise<void> {
  try {
    const snap = ctx.getCurrentSnapshot();
    const payload: TimelinePayload = ctx.stateDir
      ? await loadTimelinePayload(ctx.stateDir, {
          fallbackProjectName: ctx.projectName,
          maxConvergenceRounds: ctx.maxConvergenceRounds,
          wideUnitThresholds: ctx.wideUnitThresholds,
        })
      : {
          runId: snap.runId,
          generation: snap.generation ?? 0,
          activeWallTimeMs: snap.activeWallTimeMs ?? snap.wallTimeMs,
          calendarSpanMs: snap.calendarSpanMs ?? snap.wallTimeMs,
          pausedTimeMs: snap.pausedTimeMs ?? 0,
          totalComputeMs: snap.totalComputeMs ?? 0,
          totalGateMs: snap.totalGateMs ?? 0,
          sessions: snap.sessions ?? [],
          pauseGaps: [],
          stages: snap.stages ?? [],
          units: [],
          breakdownByRole: [],
          breakdownByModel: [],
          breakdownByStage: [],
        };
    sendJson(res, 200, payload);
  } catch (error) {
    if (!sendLedgerError(res, error)) throw error;
  }
}

async function handleHistoryRequest(
  ctx: VisualizerRouteContext,
  res: ServerResponse,
): Promise<void> {
  try {
    const snap = ctx.getCurrentSnapshot();
    const payload: HistoryPayload = ctx.stateDir
      ? await loadHistoryPayload(ctx.stateDir, {
          fallbackProjectName: ctx.projectName,
          maxConvergenceRounds: ctx.maxConvergenceRounds,
          wideUnitThresholds: ctx.wideUnitThresholds,
        })
      : {
          runId: snap.runId,
          generation: snap.generation ?? 0,
          sessions: snap.sessions ?? [],
          safePoints: snap.safePoints,
          invocations: [],
          obligations: {
            counts: { open: 0, discharged: 0, waived: 0, unverified: 0, total: 0 },
            items: [],
          },
          failures: [],
        };
    sendJson(res, 200, payload);
  } catch (error) {
    if (!sendLedgerError(res, error)) throw error;
  }
}

async function handleNodeDetailRequest(
  ctx: VisualizerRouteContext,
  mode: 'tasks' | 'units',
  nodeId: string,
  invocationId: string | undefined,
  res: ServerResponse,
): Promise<void> {
  try {
    requireAvailableLedger(ctx.stateDir);
    const detail = ctx.stateDir
      ? await loadNodeDetail(ctx.stateDir, mode, nodeId, invocationId)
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
  } catch (error) {
    if (!sendLedgerError(res, error)) throw error;
  }
}

export function handleVisualizerRequest(
  ctx: VisualizerRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
): void {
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
    const html = renderVisualizerPayloadHtml(ctx.getCurrentPayload(), {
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
    sendJson(res, 200, ctx.getLastPayloadJson());
    return;
  }

  if (path === '/api/state') {
    sendJson(res, 200, ctx.getLastStateJson());
    return;
  }

  if (path === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    res.write(`event: snapshot\ndata: ${ctx.getLastPayloadJson()}\n\n`);
    ctx.clients.add(res);
    req.on('close', () => {
      ctx.clients.delete(res);
    });
    return;
  }

  if (path === '/health') {
    sendJson(res, 200, { ok: true, clients: ctx.clients.size });
    return;
  }

  if (path === '/api/timeline') {
    void handleTimelineRequest(ctx, res);
    return;
  }

  if (path === '/api/history') {
    void handleHistoryRequest(ctx, res);
    return;
  }

  if (path === '/api/logs') {
    void handleLogsRequest(ctx, query, res);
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
    void handleUnitLayoutRequest(ctx, unitId, res);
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
    void handleInspectRequest(
      ctx,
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
    void handleNodeDetailRequest(ctx, mode, nodeId, invocationId, res);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}
