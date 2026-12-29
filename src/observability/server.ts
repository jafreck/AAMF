import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { id as idSchema } from '../contracts.ts';
import { lorePathForRun, readLoreOverview } from '../knowledge/index.ts';
import type { ControlPlane, ControlStateResponse, ControlStatus, DashboardCapabilities } from './model.ts';
import { createObservations } from './observations.ts';
import { renderDashboardPage } from './page.ts';
import { createEventStreamHub } from './sse.ts';

const POSITIVE_INT = /^[1-9]\d*$/;
const MAX_BODY_BYTES = 256 * 1024;

const READ_ONLY_STATUS: ControlStatus = {
  writable: false,
  managedActive: false,
  activeAction: null,
  lastError: null,
};

const stopSchema = z.union([
  z.enum(['init', 'plan', 'skeleton', 'final']),
  z.templateLiteral(['unit:', idSchema]),
]);

const preflightBodySchema = z.strictObject({
  skipIndex: z.boolean().optional(),
});

const startBodySchema = z.strictObject({
  until: stopSchema.optional(),
});

const retryPreviewBodySchema = z.strictObject({
  target: z.string().trim().min(1),
});

const retryBodySchema = z.strictObject({
  target: z.string().trim().min(1),
  until: stopSchema.optional(),
  model: z.string().trim().min(1).optional(),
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
});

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

function safeLore(lorePath: string, entryPoints?: readonly string[]) {
  try {
    return readLoreOverview(lorePath, entryPoints);
  } catch (error) {
    process.emitWarning(`Failed to read Lore overview: ${String(error)}`, { code: 'RAA_LORE_OVERVIEW' });
    return null;
  }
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
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk as Buffer;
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
}

export async function serve(
  dbPath: string,
  port = 0,
  options: ServeOptions = {},
): Promise<Server> {
  const control = options.control;
  const token = randomBytes(24).toString('hex');
  const observations = createObservations(dbPath, {
    hasOracle: options.hasOracle,
    reviewMode: options.reviewMode,
  });
  const lorePath = lorePathForRun(dbPath);
  const eventStreams = createEventStreamHub(observations, 500);

  const currentControlState = (): ControlStateResponse => ({
    config: control?.configSummary() ?? null,
    status: control?.status() ?? READ_ONLY_STATUS,
  });

  const unsubscribeControl = control?.subscribe?.(() => {
    eventStreams.notifyControl(currentControlState());
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const { pathname } = url;

    if (method === 'GET') {
      if (pathname === '/') {
        const snapshot = observations.snapshot();
        const lore = safeLore(lorePath, options.entryPoints);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(renderDashboardPage(snapshot, lore, { ...currentControlState(), token }));
        return;
      }
      if (pathname === '/api/snapshot') {
        sendJson(res, 200, observations.snapshot());
        return;
      }
      if (pathname === '/api/lore') {
        sendJson(res, 200, safeLore(lorePath, options.entryPoints));
        return;
      }
      if (pathname === '/api/control') {
        sendJson(res, 200, currentControlState());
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
        if (!control) {
          sendJson(res, 501, { error: 'Task code inspection requires control plane mode' });
          return;
        }
        const rawTaskId = pathname.slice('/api/task/'.length, -'/code'.length);
        const taskId = decodeURIComponent(rawTaskId);
        if (!idSchema.safeParse(taskId).success) {
          sendJson(res, 400, { error: 'Invalid task id' });
          return;
        }
        try {
          const payload = await control.taskCode(taskId);
          sendJson(res, 200, payload);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, msg.startsWith('Unknown task:') ? 404 : 400, { error: msg });
        }
        return;
      }
      if (pathname.startsWith('/api/task/') && pathname.endsWith('/file')) {
        if (!control) {
          sendJson(res, 501, { error: 'Task code inspection requires control plane mode' });
          return;
        }
        const rawTaskId = pathname.slice('/api/task/'.length, -'/file'.length);
        const taskId = decodeURIComponent(rawTaskId);
        if (!idSchema.safeParse(taskId).success) {
          sendJson(res, 400, { error: 'Invalid task id' });
          return;
        }
        const side = url.searchParams.get('side');
        const filePath = url.searchParams.get('path');
        if ((side !== 'source' && side !== 'target') || !filePath) {
          sendJson(res, 400, { error: 'Expected side (source|target) and path query parameters' });
          return;
        }
        try {
          const payload = await control.taskCodeFile(taskId, side, filePath);
          sendJson(res, 200, payload);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, msg.startsWith('Unknown ') ? 404 : 400, { error: msg });
        }
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method === 'POST') {
      if (!isAllowedOrigin(req, server)) {
        sendJson(res, 403, { error: 'Forbidden origin or host' });
        return;
      }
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
        const status = await control.start(body);
        eventStreams.notifyControl(currentControlState());
        sendJson(res, 202, { config: control.configSummary(), status });
        return;
      }
      if (pathname === '/api/resume') {
        const body = parseBody(startBodySchema, rawBody);
        const status = await control.resume(body);
        eventStreams.notifyControl(currentControlState());
        sendJson(res, 202, { config: control.configSummary(), status });
        return;
      }
      if (pathname === '/api/cancel') {
        const status = await control.cancel();
        eventStreams.notifyControl(currentControlState());
        sendJson(res, 200, { config: control.configSummary(), status });
        return;
      }
      if (pathname === '/api/retry/preview') {
        const body = parseBody(retryPreviewBodySchema, rawBody);
        try {
          sendJson(res, 200, control.previewRetry(body.target));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (pathname === '/api/retry') {
        const body = parseBody(retryBodySchema, rawBody);
        const status = await control.retry(body.target, {
          until: body.until,
          model: body.model,
          guidance: body.guidance,
        });
        eventStreams.notifyControl(currentControlState());
        sendJson(res, 202, { config: control.configSummary(), status });
        return;
      }
      if (pathname === '/api/replan') {
        const body = parseBody(replanBodySchema, rawBody);
        const status = await control.replan(body.unitId, {
          reason: body.reason,
          guidance: body.guidance,
        });
        eventStreams.notifyControl(currentControlState());
        sendJson(res, 202, { config: control.configSummary(), status });
        return;
      }
      if (pathname === '/api/guidance') {
        const body = parseBody(guidanceBodySchema, rawBody);
        const record = await control.addGuidance(body);
        eventStreams.notifyControl(currentControlState());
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
        const record = await control.setGuidanceActive(guidanceId, body.active);
        eventStreams.notifyControl(currentControlState());
        sendJson(res, 200, record);
        return;
      }
      if (pathname === '/api/export') {
        const body = parseBody(exportBodySchema, rawBody);
        try {
          const record = await control.exportRef(body.source, { ref: body.ref, expected: body.expected });
          eventStreams.notifyControl(currentControlState());
          sendJson(res, 200, record);
        } catch (error) {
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
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes('already running') || message.includes('active') ? 409 : 500;
      sendJson(res, status, { error: message });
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
