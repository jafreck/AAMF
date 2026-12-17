/**
 * HTTP route dispatch and API handlers for `MigrationVisualizerServer`.
 *
 * @module observability/server-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { readDiagnosticTail } from '../logging/diagnostic-file.js';
import { UnsupportedLedgerSchemaError } from '../workspace/run-ledger.js';
import { computeUnitScopedTaskGraphLayout } from './graph-layout.js';
import {
  UnreadableLedgerError,
  readRunLedger,
} from './ledger-availability.js';
import {
  loadEntityInspection,
  type InspectionEntityKind,
  type MigrationLogFilter,
} from './node-inspector.js';
import { readInvocationTranscript } from './inspector/transcript.js';
import type { ProgressSnapshot } from './progress-types.js';
import type { RunInvalidation } from './progress-types.js';
import type { LedgerPage } from '../workspace/ledger/types.js';
import {
  loadHistoryPayload,
  loadTimelinePayload,
  projectRunState,
} from './run-state-projector.js';
import { buildTelemetryFromSnapshot, writeSseFrame } from './server-sse.js';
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
  readonly clients: Set<ServerResponse>;
  readonly getCurrentSnapshot: () => ProgressSnapshot;
  readonly getCurrentPayload: () => VisualizerPayload;
  readonly getLastPayloadJson: () => string;
  readonly getInvalidation: () => RunInvalidation;
  readonly refreshSnapshot: () => Promise<void>;
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-AAMF-View-Version': '1',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function pageFromQuery(query?: URLSearchParams): LedgerPage | undefined {
  const offset = Number(query?.get('offset') ?? '0');
  const limit = Number(query?.get('limit') ?? '50');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) return undefined;
  return { offset, limit };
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
  if (!ctx.stateDir) {
    sendJson(res, 200, { state: 'absent', logs: [] });
    return;
  }
  const { level: selectedLevel, ...ids } = filter;
  const { records, ...search } = await readDiagnosticTail(join(ctx.stateDir, 'logs'), ids);
  const matching = records.filter(record => !selectedLevel || record.level === selectedLevel);
  sendJson(res, 200, { ...search, logs: matching.slice(0, limit).reverse(), limit, limited: matching.length > limit });
}

async function handleUnitLayoutRequest(
  ctx: VisualizerRouteContext,
  unitId: string,
  res: ServerResponse,
): Promise<void> {
  await ctx.refreshSnapshot();
  const snapshot = ctx.getCurrentSnapshot();
  const telemetry = buildTelemetryFromSnapshot(snapshot);
  const layout = await computeUnitScopedTaskGraphLayout(
    snapshot,
    unitId,
    telemetry ? { telemetry } : undefined,
  );
  sendJson(res, 200, { ...layout, runId: snapshot.runId, revision: snapshot.revision });
}

function serveRecordedView(
  ctx: VisualizerRouteContext,
  res: ServerResponse,
  load: (stateDir: string) => Promise<unknown>,
): void {
  if (!ctx.stateDir) {
    sendJson(res, 404, { error: 'No run is configured' });
    return;
  }
  void load(ctx.stateDir).then(payload => sendJson(res, 200, payload)).catch((error: unknown) => {
    if (!sendLedgerError(res, error)) sendJson(res, 500, { error: String(error) });
  });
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

  if (path === '/' || path === '/index.html' || path === '/api/snapshot') {
    void ctx.refreshSnapshot().then(() => {
      if (path === '/api/snapshot') {
        sendJson(res, 200, ctx.getLastPayloadJson());
        return;
      }
      const html = renderVisualizerPayloadHtml(ctx.getCurrentPayload(), ctx.getInvalidation().state === 'preview' ? {} : {
        liveEndpoint: '/api/events',
        pollEndpoint: '/api/snapshot',
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
    }).catch((error: unknown) => sendJson(res, 500, { error: String(error) }));
    return;
  }

  if (path === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    if (!writeSseFrame(res, `event: revision\ndata: ${JSON.stringify(ctx.getInvalidation())}\n\n`)) return;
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

  if (path === '/api/timeline' || path === '/api/history') {
    const page = pageFromQuery(query);
    if (!page) sendJson(res, 400, { error: 'Invalid page' });
    else serveRecordedView(ctx, res, dir => path === '/api/timeline'
      ? loadTimelinePayload(dir, {}, page) : loadHistoryPayload(dir, {}, page));
    return;
  }

  if (path === '/api/logs') {
    void handleLogsRequest(ctx, query, res);
    return;
  }

  const convergence = /^\/api\/convergence\/([45])$/.exec(path);
  if (convergence) {
    const page = pageFromQuery(query);
    if (!page || !ctx.stateDir) {
      sendJson(res, page ? 404 : 400, { error: page ? 'No run is configured' : 'Invalid page' });
      return;
    }
    void projectRunState(ctx.stateDir).then(snapshot => {
      const view = convergence[1] === '4' ? snapshot?.stage4 : snapshot?.stage5;
      const rounds = view?.rounds ?? [];
      const to = Math.max(0, rounds.length - page.offset);
      const from = Math.max(0, to - page.limit);
      sendJson(res, 200, {
        runId: snapshot?.runId, revision: snapshot?.revision, rounds: rounds.slice(from, to),
        nextRoundOffset: from > 0 ? page.offset + page.limit : undefined,
      });
    }).catch((error: unknown) => {
      if (!sendLedgerError(res, error)) sendJson(res, 500, { error: String(error) });
    });
    return;
  }

  const transcript = /^\/api\/evidence\/invocation\/([^/]+)$/.exec(path);
  if (transcript) {
    const root = ctx.stateDir;
    if (!root) {
      sendJson(res, 404, { error: 'No run is configured' });
      return;
    }
    let id: string;
    try {
      id = decodeURIComponent(transcript[1]!);
    } catch {
      sendJson(res, 400, { error: 'Invalid invocation ID encoding' });
      return;
    }
    const { availability, data } = readRunLedger(join(root, 'run.db'), ledger => ledger.getInvocation(id));
    if (availability.state === 'unreadable' || availability.state === 'unsupported') {
      sendLedgerError(res, availability.error);
    } else if (!data) {
      sendJson(res, 404, { error: 'Invocation not recorded' });
    } else {
      void readInvocationTranscript(root, data.transcriptPath).then(tail => sendJson(res, 200, tail));
    }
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
    void handleUnitLayoutRequest(ctx, unitId, res).catch((error: unknown) => sendJson(res, 500, { error: String(error) }));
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
    const page = pageFromQuery(query);
    if (!page) {
      sendJson(res, 400, { error: 'Invalid page' });
      return;
    }
    serveRecordedView(ctx, res, dir => loadEntityInspection(dir, rawKind as InspectionEntityKind, entityId, {
      invocationId, includePriorGenerations, ...page,
    }));
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}
