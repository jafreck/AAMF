import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { DomainError, id as idSchema, stopSchema, type DomainErrorCode } from '../contracts.ts';
import {
  DEFAULT_MAX_JSON_BODY_BYTES,
  checkBearerAuth,
  listenLoopbackServer,
  tokensMatch,
} from '../http.ts';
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
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;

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

const domainErrorStatus = {
  bad_request: 400,
  not_found: 404,
  conflict: 409,
} as const satisfies Record<DomainErrorCode, 400 | 404 | 409>;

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

function isAllowedOrigin(req: IncomingMessage): boolean {
  const localPort = req.socket.localPort;
  if (typeof localPort !== 'number') return false;
  const host = req.headers.host;
  const suffix = localPort === 80 ? '' : `:${localPort}`;
  if (host !== `127.0.0.1${suffix}` && host !== `localhost${suffix}`) return false;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  return true;
}

function parsePagination(c: Context): { readonly limit?: number; readonly offset?: number } {
  const rawLimit = c.req.query('limit');
  const rawOffset = c.req.query('offset');
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (!POSITIVE_INT.test(rawLimit)) {
      throw new HTTPException(400, { message: 'Invalid pagination parameters' });
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit)) {
      throw new HTTPException(400, { message: 'Invalid pagination parameters' });
    }
  }
  let offset: number | undefined;
  if (rawOffset !== undefined) {
    if (!NON_NEGATIVE_INT.test(rawOffset)) {
      throw new HTTPException(400, { message: 'Invalid pagination parameters' });
    }
    offset = Number(rawOffset);
    if (!Number.isSafeInteger(offset)) {
      throw new HTTPException(400, { message: 'Invalid pagination parameters' });
    }
  }
  return { limit, offset };
}

function optionalQueryParam(c: Context, name: string): string | undefined {
  const value = c.req.query(name);
  return value && value.length > 0 ? value : undefined;
}

function parsePositiveIntId(rawId: string, errorMessage: string): number {
  const parsed = POSITIVE_INT.test(rawId) ? Number(rawId) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new HTTPException(400, { message: errorMessage });
  }
  return parsed;
}

function parseTaskId(rawTaskId: string): string {
  if (!idSchema.safeParse(rawTaskId).success) {
    throw new HTTPException(400, { message: 'Invalid task id' });
  }
  return rawTaskId;
}

async function parseJsonBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HTTPException(400, { message: 'Invalid JSON body' });
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HTTPException(400, {
      message: parsed.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    });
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

  const requireControl = (): ControlPlane => {
    if (!control) {
      throw new HTTPException(501, { message: 'Dashboard is running in read-only mode' });
    }
    return control;
  };

  const requireCodeReader = (): TaskCodeReader => {
    if (!codeReader) {
      throw new HTTPException(501, { message: 'Task code inspection is unavailable' });
    }
    return codeReader;
  };

  const app = new Hono<{ Bindings: HttpBindings }>();

  app.use('*', async (c, next) => {
    if (!isAllowedOrigin(c.env.incoming)) {
      return c.json({ error: 'Forbidden origin or host' }, 403, NO_STORE_HEADERS);
    }
    if (c.req.method !== 'GET' && c.req.method !== 'POST') {
      return c.body(null, 405, { allow: 'GET, POST', ...NO_STORE_HEADERS });
    }
    await next();
  });

  app.post(
    '*',
    async (c, next) => {
      const authorized = tokensMatch(token, c.req.header('x-raa-token'))
        || checkBearerAuth(c.req.header('authorization'), token);
      if (!authorized) {
        return c.json({ error: 'Invalid session token' }, 403, NO_STORE_HEADERS);
      }
      if (!control) {
        return c.json({ error: 'Dashboard is running in read-only mode' }, 501, NO_STORE_HEADERS);
      }
      await next();
    },
    bodyLimit({
      maxSize: DEFAULT_MAX_JSON_BODY_BYTES,
      onError: c => c.json({ error: 'Request body too large' }, 413, NO_STORE_HEADERS),
    }),
  );

  app.get('/', c => {
    const { snapshot, loreState } = observations.snapshotWithLoreState();
    const lore = safeLore(lorePath, loreState, { entryPoints: options.entryPoints });
    return c.html(renderDashboardPage(snapshot, lore, { ...currentControlState(), token }), 200, NO_STORE_HEADERS);
  });

  app.get('/app.js', c => {
    if (c.req.header('if-none-match') === clientBundleEtag) {
      return c.body(null, 304, { etag: clientBundleEtag, 'cache-control': 'no-cache' });
    }
    return c.body(clientBundleJs, 200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      etag: clientBundleEtag,
    });
  });

  app.get('/api/summary', c => c.json(observations.summary(), 200, NO_STORE_HEADERS));

  app.get('/api/units', c => {
    const pagination = parsePagination(c);
    const status = optionalQueryParam(c, 'status');
    return c.json(observations.unitsPage({ status, ...pagination }), 200, NO_STORE_HEADERS);
  });

  app.get('/api/attempts', c => {
    const pagination = parsePagination(c);
    const unitId = optionalQueryParam(c, 'unit');
    const taskId = optionalQueryParam(c, 'task');
    const status = optionalQueryParam(c, 'status');
    return c.json(observations.attemptsPage({ unitId, taskId, status, ...pagination }), 200, NO_STORE_HEADERS);
  });

  app.get('/api/snapshot', c => c.json(observations.snapshot(), 200, NO_STORE_HEADERS));

  app.get('/api/lore', c => {
    const rawParent = c.req.query('parent');
    if (rawParent !== undefined && !idSchema.safeParse(rawParent).success) {
      throw new HTTPException(400, { message: 'Invalid parent community id' });
    }
    return c.json(
      safeLore(lorePath, loadLoreRunState(() => observations.loreRunState()), {
        parentId: rawParent,
        entryPoints: options.entryPoints,
      }),
      200,
      NO_STORE_HEADERS,
    );
  });

  app.get('/api/lore/community', c => {
    const rawId = c.req.query('id');
    if (!rawId || !idSchema.safeParse(rawId).success) {
      throw new HTTPException(400, { message: 'Invalid community id' });
    }
    return c.json(
      safeLoreCommunityDetail(lorePath, loadLoreRunState(() => observations.loreRunState()), rawId, options.entryPoints),
      200,
      NO_STORE_HEADERS,
    );
  });

  app.get('/api/control', c => c.json(currentControlState(), 200, NO_STORE_HEADERS));

  app.get('/api/config', c => {
    const doc = resolvedConfigDocument();
    if (!doc) {
      throw new HTTPException(404, { message: 'Configuration document is unavailable' });
    }
    return c.json(doc, 200, NO_STORE_HEADERS);
  });

  app.get('/api/events', c => {
    eventStreams.attach(c.env.outgoing);
    return RESPONSE_ALREADY_SENT;
  });

  app.get('/api/attempt/', c => c.json({ error: 'Invalid attempt id' }, 400, NO_STORE_HEADERS));

  app.get('/api/attempt/:id', c => {
    const attemptId = parsePositiveIntId(c.req.param('id'), 'Invalid attempt id');
    const attempt = observations.attempt(attemptId);
    if (!attempt) {
      throw new HTTPException(404, { message: 'Attempt not found' });
    }
    return c.json(attempt, 200, NO_STORE_HEADERS);
  });

  app.get('/api/task/:taskId/code', async c => {
    const reader = requireCodeReader();
    const taskId = parseTaskId(c.req.param('taskId'));
    return c.json(await reader.taskCode(taskId), 200, NO_STORE_HEADERS);
  });

  app.get('/api/task/:taskId/file', async c => {
    const reader = requireCodeReader();
    const taskId = parseTaskId(c.req.param('taskId'));
    const side = c.req.query('side');
    const filePath = c.req.query('path');
    if ((side !== 'source' && side !== 'target') || !filePath) {
      throw new HTTPException(400, { message: 'Expected side (source|target) and path query parameters' });
    }
    return c.json(await reader.taskCodeFile(taskId, side, filePath), 200, NO_STORE_HEADERS);
  });

  app.post('/api/preflight', async c => {
    const body = await parseJsonBody(c, preflightBodySchema);
    return c.json(await requireControl().preflight(body.skipIndex), 200, NO_STORE_HEADERS);
  });

  app.post('/api/run', async c => {
    const body = await parseJsonBody(c, startBodySchema);
    const status = await runControlMutation(() => requireControl().start(body));
    return c.json(controlResponse(status), 202, NO_STORE_HEADERS);
  });

  app.post('/api/resume', async c => {
    const body = await parseJsonBody(c, startBodySchema);
    const status = await runControlMutation(() => requireControl().resume(body));
    return c.json(controlResponse(status), 202, NO_STORE_HEADERS);
  });

  app.post('/api/cancel', async c => {
    await parseJsonBody(c, z.unknown());
    const status = await runControlMutation(() => requireControl().cancel());
    return c.json(controlResponse(status), 200, NO_STORE_HEADERS);
  });

  app.post('/api/retry/preview', async c => {
    const body = await parseJsonBody(c, retryPreviewBodySchema);
    return c.json(requireControl().previewRetry(body.target), 200, NO_STORE_HEADERS);
  });

  app.post('/api/retry', async c => {
    const body = await parseJsonBody(c, retryBodySchema);
    const status = await runControlMutation(() => requireControl().retry(body.target, {
      until: body.until,
      model: body.model,
      guidance: body.guidance,
    }));
    return c.json(controlResponse(status), 202, NO_STORE_HEADERS);
  });

  app.post('/api/replan', async c => {
    const body = await parseJsonBody(c, replanBodySchema);
    const status = await runControlMutation(() => requireControl().replan(body.unitId, {
      reason: body.reason,
      guidance: body.guidance,
    }));
    return c.json(controlResponse(status), 202, NO_STORE_HEADERS);
  });

  app.post('/api/guidance', async c => {
    const body = await parseJsonBody(c, guidanceBodySchema);
    const record = await runControlMutation(() => requireControl().addGuidance(body));
    return c.json(record, 201, NO_STORE_HEADERS);
  });

  app.post('/api/guidance/:id/toggle', async c => {
    const guidanceId = parsePositiveIntId(c.req.param('id'), 'Invalid guidance id');
    const body = await parseJsonBody(c, guidanceToggleBodySchema);
    const record = await runControlMutation(() => requireControl().setGuidanceActive(guidanceId, body.active));
    return c.json(record, 200, NO_STORE_HEADERS);
  });

  app.post('/api/export', async c => {
    const body = await parseJsonBody(c, exportBodySchema);
    try {
      const record = await runControlMutation(() =>
        requireControl().exportRef(body.source, { ref: body.ref, expected: body.expected }),
      );
      return c.json(record, 200, NO_STORE_HEADERS);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new HTTPException(400, { message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.notFound(c => c.json({ error: 'Not found' }, 404, NO_STORE_HEADERS));

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return c.json({ error: error.message }, error.status, NO_STORE_HEADERS);
    }
    if (error instanceof DomainError) {
      return c.json({ error: error.message }, domainErrorStatus[error.code], NO_STORE_HEADERS);
    }
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, 500, NO_STORE_HEADERS);
  });

  let server: Server;
  try {
    server = await listenLoopbackServer(app.fetch, { port });
  } catch (error) {
    unsubscribeControl?.();
    throw error;
  }

  const originalClose = server.close.bind(server);
  server.close = function close(callback?: (err?: Error) => void) {
    unsubscribeControl?.();
    control?.dispose?.();
    eventStreams.closeAll();
    const result = originalClose(callback);
    server.closeAllConnections();
    return result;
  };

  return server;
}
