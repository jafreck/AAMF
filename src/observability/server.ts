import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { DomainError, id as idSchema, stopSchema, type DomainErrorCode } from '../contracts.ts';
import { lorePathForRun, readLoreCommunityDetail, readLoreCommunityGraph } from '../knowledge/index.ts';
import type { LoreRunState } from '../state/read-model.ts';
import type {
  ConfigDocument,
  ConfigSummary,
  ControlPlane,
  ControlStateResponse,
  ControlStatus,
  DashboardCapabilities,
  TaskCodeReader,
} from './model.ts';
import { createObservations } from './observations.ts';
import { clientBundleEtag, clientBundleJs, renderDashboardPage } from './page.ts';
import { createEventStreamHub } from './sse.ts';

const POSITIVE_INT = /^[1-9]\d*$/;
const NON_NEGATIVE_INT = /^(?:0|[1-9]\d*)$/;
const MAX_BODY_BYTES = 256 * 1024;

const READ_ONLY_STATUS: ControlStatus = {
  writable: false,
  managedActive: false,
  activeAction: null,
  lastError: null,
};

const targetSchema = z.union([
  idSchema,
  z.templateLiteral(['unit:', idSchema]),
  z.templateLiteral(['task:', idSchema]),
]);

const modelNameSchema = z.string().trim().min(1).refine(
  value => !value.startsWith('-') && !value.includes('\0'),
  'Invalid model name',
);

const preflightBodySchema = z.strictObject({
  skipIndex: z.boolean().optional(),
});

const startBodySchema = z.strictObject({
  until: stopSchema.optional(),
});

const retryPreviewBodySchema = z.strictObject({
  target: targetSchema,
});

const retryBodySchema = z.strictObject({
  target: targetSchema,
  until: stopSchema.optional(),
  model: modelNameSchema.optional(),
  guidance: z.array(z.string().trim().min(1)).optional(),
});

const replanBodySchema = z.strictObject({
  unitId: idSchema,
  reason: z.string().trim().min(1).optional(),
  guidance: z.array(z.string().trim().min(1)).optional(),
});

const guidanceBodySchema = z.strictObject({
  scope: z.enum(['global', 'unit', 'task']),
  targetId: z.string().trim().min(1).nullable().optional(),
  body: z.string().trim().min(1),
}).refine(
  value => value.scope === 'global' || Boolean(value.targetId),
  'targetId is required when scope is unit or task',
);

const guidanceToggleBodySchema = z.strictObject({
  active: z.boolean(),
});

const exportBodySchema = z.strictObject({
  source: z.string().trim().min(1).default('head'),
  ref: z.string().trim().min(1),
  expected: z.string().trim().min(1).optional(),
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (!res.headersSent) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
  }
  if (!res.writableEnded) {
    res.end(JSON.stringify(body));
  }
}

function safeLoreRead<T>(label: string, fn: () => T | null): T | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof DomainError) throw error;
    process.emitWarning(`Failed to read Lore ${label}: ${String(error)}`, { code: 'RAA_LORE_OVERVIEW' });
    return null;
  }
}

function loadLoreRunState(readState: () => LoreRunState): LoreRunState {
  try {
    return readState();
  } catch (error) {
    process.emitWarning(`Failed to read unit source ownership: ${String(error)}`, { code: 'RAA_UNIT_OWNERSHIP' });
    return { ownership: [], skippedPaths: [] };
  }
}

function safeLore(
  lorePath: string,
  state: LoreRunState,
  options: { readonly parentId?: string; readonly entryPoints?: readonly string[] } = {},
) {
  return safeLoreRead('community graph', () =>
    readLoreCommunityGraph(lorePath, {
      parentId: options.parentId,
      entryPoints: options.entryPoints,
      ownership: state.ownership,
      skippedPaths: state.skippedPaths,
    }),
  );
}

function safeLoreCommunityDetail(
  lorePath: string,
  state: LoreRunState,
  communityId: string,
  entryPoints?: readonly string[],
) {
  return safeLoreRead('community detail', () =>
    readLoreCommunityDetail(lorePath, communityId, {
      ownership: state.ownership,
      entryPoints,
    }),
  );
}

function tokensMatch(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAllowedOrigin(req: IncomingMessage, server: Server): boolean {
  const address = server.address();
  const localPort = address && typeof address === 'object' ? address.port : null;
  if (localPort === null) return false;
  const host = req.headers.host;
  const suffix = localPort === 80 ? '' : `:${localPort}`;
  if (host !== `127.0.0.1${suffix}` && host !== `localhost${suffix}`) return false;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  return true;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large');
    }
    chunks.push(buf);
  }
  if (!total) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function parsePagination(url: URL): { readonly limit?: number; readonly offset?: number } | null {
  const rawLimit = url.searchParams.get('limit');
  const rawOffset = url.searchParams.get('offset');
  let limit: number | undefined;
  if (rawLimit !== null) {
    if (!POSITIVE_INT.test(rawLimit)) return null;
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit)) return null;
  }
  let offset: number | undefined;
  if (rawOffset !== null) {
    if (!NON_NEGATIVE_INT.test(rawOffset)) return null;
    offset = Number(rawOffset);
    if (!Number.isSafeInteger(offset)) return null;
  }
  return { limit, offset };
}

function optionalQueryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value && value.length > 0 ? value : undefined;
}

function decodeTaskId(rawTaskId: string): string {
  let taskId: string;
  try {
    taskId = decodeURIComponent(rawTaskId);
  } catch {
    throw new HttpError(400, 'Invalid task id');
  }
  if (!idSchema.safeParse(taskId).success) {
    throw new HttpError(400, 'Invalid task id');
  }
  return taskId;
}

const domainErrorStatus: Readonly<Record<DomainErrorCode, number>> = {
  bad_request: 400,
  not_found: 404,
  conflict: 409,
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function parseBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  return parsed.data;
}

export interface ServeOptions extends DashboardCapabilities {
  readonly entryPoints?: readonly string[];
  readonly control?: ControlPlane;
  readonly codeReader?: TaskCodeReader;
  readonly configSummary?: ConfigSummary;
  readonly configDocument?: ConfigDocument;
}

export async function serve(
  dbPath: string,
  port = 0,
  options: ServeOptions = {},
): Promise<Server> {
  const control = options.control;
  const codeReader = options.codeReader ?? control;
  const canReadCode = Boolean(codeReader);
  const token = randomBytes(24).toString('hex');
  const observations = createObservations(dbPath, {
    hasOracle: options.hasOracle,
    reviewMode: options.reviewMode,
  });
  const lorePath = lorePathForRun(dbPath);
  const eventStreams = createEventStreamHub(observations, 500);

  const resolvedConfigSummary = (): ConfigSummary | null =>
    control?.configSummary() ?? options.configSummary ?? null;
  const resolvedConfigDocument = (): ConfigDocument | null =>
    control?.configDocument() ?? options.configDocument ?? null;

  const currentControlState = (): ControlStateResponse => ({
    config: resolvedConfigSummary(),
    status: control?.status() ?? READ_ONLY_STATUS,
    canReadCode,
  });

  const controlResponse = (status: ControlStatus): ControlStateResponse => ({
    config: resolvedConfigSummary(),
    status,
    canReadCode,
  });

  let controlBroadcastCount = 0;
  const unsubscribeControl = control?.subscribe?.(() => {
    controlBroadcastCount++;
    eventStreams.notifyControl(currentControlState());
  });

  const runControlMutation = async <T>(action: () => Promise<T>): Promise<T> => {
    const before = controlBroadcastCount;
    const result = await action();
    if (controlBroadcastCount === before) {
      eventStreams.notifyControl(currentControlState());
    }
    return result;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isAllowedOrigin(req, server)) {
      sendJson(res, 403, { error: 'Forbidden origin or host' });
      return;
    }

    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const { pathname } = url;

    if (method === 'GET') {
      if (pathname === '/') {
        const { snapshot, loreState } = observations.snapshotWithLoreState();
        const lore = safeLore(lorePath, loreState, { entryPoints: options.entryPoints });
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(renderDashboardPage(snapshot, lore, { ...currentControlState(), token }));
        return;
      }
      if (pathname === '/app.js') {
        if (req.headers['if-none-match'] === clientBundleEtag) {
          res.writeHead(304, { etag: clientBundleEtag, 'cache-control': 'no-cache' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          etag: clientBundleEtag,
        });
        res.end(clientBundleJs);
        return;
      }
      if (pathname === '/api/summary') {
        sendJson(res, 200, observations.summary());
        return;
      }
      if (pathname === '/api/units') {
        const pagination = parsePagination(url);
        if (!pagination) {
          sendJson(res, 400, { error: 'Invalid pagination parameters' });
          return;
        }
        const status = optionalQueryParam(url, 'status');
        sendJson(res, 200, observations.unitsPage({ status, ...pagination }));
        return;
      }
      if (pathname === '/api/attempts') {
        const pagination = parsePagination(url);
        if (!pagination) {
          sendJson(res, 400, { error: 'Invalid pagination parameters' });
          return;
        }
        const unitId = optionalQueryParam(url, 'unit');
        const taskId = optionalQueryParam(url, 'task');
        const status = optionalQueryParam(url, 'status');
        sendJson(res, 200, observations.attemptsPage({ unitId, taskId, status, ...pagination }));
        return;
      }
      if (pathname === '/api/snapshot') {
        sendJson(res, 200, observations.snapshot());
        return;
      }
      if (pathname === '/api/lore') {
        const rawParent = url.searchParams.get('parent');
        if (rawParent !== null && !idSchema.safeParse(rawParent).success) {
          sendJson(res, 400, { error: 'Invalid parent community id' });
          return;
        }
        sendJson(res, 200, safeLore(lorePath, loadLoreRunState(() => observations.loreRunState()), {
          parentId: rawParent ?? undefined,
          entryPoints: options.entryPoints,
        }));
        return;
      }
      if (pathname === '/api/lore/community') {
        const rawId = url.searchParams.get('id');
        if (!rawId || !idSchema.safeParse(rawId).success) {
          sendJson(res, 400, { error: 'Invalid community id' });
          return;
        }
        sendJson(
          res,
          200,
          safeLoreCommunityDetail(lorePath, loadLoreRunState(() => observations.loreRunState()), rawId, options.entryPoints),
        );
        return;
      }
      if (pathname === '/api/control') {
        sendJson(res, 200, currentControlState());
        return;
      }
      if (pathname === '/api/config') {
        const doc = resolvedConfigDocument();
        if (!doc) {
          sendJson(res, 404, { error: 'Configuration document is unavailable' });
          return;
        }
        sendJson(res, 200, doc);
        return;
      }
      if (pathname === '/api/events') {
        eventStreams.attach(res);
        return;
      }
      if (pathname.startsWith('/api/attempt/')) {
        const rawId = pathname.slice('/api/attempt/'.length);
        const attemptId = POSITIVE_INT.test(rawId) ? Number(rawId) : Number.NaN;
        if (!Number.isSafeInteger(attemptId)) {
          sendJson(res, 400, { error: 'Invalid attempt id' });
          return;
        }
        const attempt = observations.attempt(attemptId);
        if (!attempt) {
          sendJson(res, 404, { error: 'Attempt not found' });
          return;
        }
        sendJson(res, 200, attempt);
        return;
      }
      if (pathname.startsWith('/api/task/') && pathname.endsWith('/code')) {
        if (!codeReader) {
          sendJson(res, 501, { error: 'Task code inspection is unavailable' });
          return;
        }
        const taskId = decodeTaskId(pathname.slice('/api/task/'.length, -'/code'.length));
        const payload = await codeReader.taskCode(taskId);
        sendJson(res, 200, payload);
        return;
      }
      if (pathname.startsWith('/api/task/') && pathname.endsWith('/file')) {
        if (!codeReader) {
          sendJson(res, 501, { error: 'Task code inspection is unavailable' });
          return;
        }
        const taskId = decodeTaskId(pathname.slice('/api/task/'.length, -'/file'.length));
        const side = url.searchParams.get('side');
        const filePath = url.searchParams.get('path');
        if ((side !== 'source' && side !== 'target') || !filePath) {
          sendJson(res, 400, { error: 'Expected side (source|target) and path query parameters' });
          return;
        }
        const payload = await codeReader.taskCodeFile(taskId, side, filePath);
        sendJson(res, 200, payload);
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method === 'POST') {
      const headerToken = typeof req.headers['x-raa-token'] === 'string' ? req.headers['x-raa-token'] : undefined;
      if (!tokensMatch(token, headerToken)) {
        sendJson(res, 403, { error: 'Invalid session token' });
        return;
      }
      if (!control) {
        sendJson(res, 501, { error: 'Dashboard is running in read-only mode' });
        return;
      }

      const rawBody = await readJsonBody(req);

      if (pathname === '/api/preflight') {
        const body = parseBody(preflightBodySchema, rawBody);
        sendJson(res, 200, await control.preflight(body.skipIndex));
        return;
      }
      if (pathname === '/api/run') {
        const body = parseBody(startBodySchema, rawBody);
        const status = await runControlMutation(() => control.start(body));
        sendJson(res, 202, controlResponse(status));
        return;
      }
      if (pathname === '/api/resume') {
        const body = parseBody(startBodySchema, rawBody);
        const status = await runControlMutation(() => control.resume(body));
        sendJson(res, 202, controlResponse(status));
        return;
      }
      if (pathname === '/api/cancel') {
        const status = await runControlMutation(() => control.cancel());
        sendJson(res, 200, controlResponse(status));
        return;
      }
      if (pathname === '/api/retry/preview') {
        const body = parseBody(retryPreviewBodySchema, rawBody);
        sendJson(res, 200, control.previewRetry(body.target));
        return;
      }
      if (pathname === '/api/retry') {
        const body = parseBody(retryBodySchema, rawBody);
        const status = await runControlMutation(() => control.retry(body.target, {
          until: body.until,
          model: body.model,
          guidance: body.guidance,
        }));
        sendJson(res, 202, controlResponse(status));
        return;
      }
      if (pathname === '/api/replan') {
        const body = parseBody(replanBodySchema, rawBody);
        const status = await runControlMutation(() => control.replan(body.unitId, {
          reason: body.reason,
          guidance: body.guidance,
        }));
        sendJson(res, 202, controlResponse(status));
        return;
      }
      if (pathname === '/api/guidance') {
        const body = parseBody(guidanceBodySchema, rawBody);
        const record = await runControlMutation(() => control.addGuidance(body));
        sendJson(res, 201, record);
        return;
      }
      if (pathname.startsWith('/api/guidance/') && pathname.endsWith('/toggle')) {
        const rawId = pathname.slice('/api/guidance/'.length, -'/toggle'.length);
        const guidanceId = POSITIVE_INT.test(rawId) ? Number(rawId) : Number.NaN;
        if (!Number.isSafeInteger(guidanceId)) {
          sendJson(res, 400, { error: 'Invalid guidance id' });
          return;
        }
        const body = parseBody(guidanceToggleBodySchema, rawBody);
        const record = await runControlMutation(() => control.setGuidanceActive(guidanceId, body.active));
        sendJson(res, 200, record);
        return;
      }
      if (pathname === '/api/export') {
        const body = parseBody(exportBodySchema, rawBody);
        try {
          const record = await runControlMutation(() => control.exportRef(body.source, { ref: body.ref, expected: body.expected }));
          sendJson(res, 200, record);
        } catch (error) {
          if (error instanceof DomainError) throw error;
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    res.writeHead(405, { allow: 'GET, POST', 'cache-control': 'no-store' });
    res.end();
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(error => {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      if (error instanceof DomainError) {
        sendJson(res, domainErrorStatus[error.code], { error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: message });
    });
  });

  const originalClose = server.close.bind(server);
  server.close = function close(callback?: (err?: Error) => void) {
    unsubscribeControl?.();
    control?.dispose?.();
    eventStreams.closeAll();
    const result = originalClose(callback);
    server.closeAllConnections();
    return result;
  };

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      unsubscribeControl?.();
      rejectListen(error);
    };
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolveListen();
    });
  });
  return server;
}
