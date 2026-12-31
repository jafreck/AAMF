import { randomBytes } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { CheckResult, VerifyMcpOptions, VerifyMcpServer } from '../contracts.ts';
import { openConfinedRead, resolveCanonicalPath } from '../fs.ts';
import {
  checkBearerAuth,
  DEFAULT_MAX_JSON_BODY_BYTES,
  InvalidJsonBodyError,
  listenLoopbackServer,
  PayloadTooLargeError,
  readJsonBody,
  type ServerResponse,
} from '../http.ts';
import { errorCode, normalizeComparablePath } from '../platform.ts';
import { sliceHeadUtf8 } from './index.ts';

const MAX_READ_BYTES = 64 * 1024;
const DEFAULT_LIMIT_LINES = 200;
const MAX_LIMIT_LINES = 500;
const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;
const MAX_LIST_DEPTH = 16;
const MAX_LIST_ENTRIES = 10_000;
const LINE_TRUNCATION_SUFFIX = '... [line truncated]';

const verifyWorkspaceArgsSchema = z.strictObject({
  includeTest: z.boolean().optional().describe('Run target unit tests (default: true)'),
  includeOracle: z.boolean().optional().describe('Run the verification oracle when configured (default: true)'),
  includeLint: z.boolean().optional().describe('Run lint checks when configured (default: true)'),
  oracleFilter: z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/).optional().describe(
    'Optional oracle suite or case filter passed via RAA_ORACLE_FILTER for targeted iteration',
  ),
});

const listOracleLogsArgsSchema = z.strictObject({
  logDir: z.string().min(1).optional().describe('Known oracle log directory path (defaults to latest)'),
});

const readOracleLogArgsSchema = z.strictObject({
  file: z.string().min(1).describe('Relative path inside the oracle log directory'),
  logDir: z.string().min(1).optional().describe('Known oracle log directory path (defaults to latest)'),
  offsetLine: z.int().min(1).optional().describe('1-based start line (default: 1)'),
  limitLines: z.int().min(1).max(MAX_LIMIT_LINES).optional().describe('Maximum lines to return (default: 200)'),
  contains: z.string().optional().describe('Optional case-sensitive substring filter'),
});

function toolInputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _schema, ...json } = z.toJSONSchema(schema);
  return json;
}

const TOOL_DEFINITIONS = [
  {
    name: 'verify_workspace',
    description: 'Run host-managed workspace verification checks (build, test, lint, and oracle) against the current target checkout.',
    inputSchema: toolInputSchema(verifyWorkspaceArgsSchema),
  },
  {
    name: 'list_oracle_logs',
    description: 'List files stored in the latest or specified oracle log directory.',
    inputSchema: toolInputSchema(listOracleLogsArgsSchema),
  },
  {
    name: 'read_oracle_log',
    description: 'Read a line slice or filtered lines from a file in an oracle log directory. When truncated is true, totalLines and matchedLines are null because reading stopped early.',
    inputSchema: toolInputSchema(readOracleLogArgsSchema),
  },
] as const;

function toolTextResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

function truncateUtf8(text: string, maxBytes: number): string {
  const budget = Math.max(0, maxBytes - Buffer.byteLength(LINE_TRUNCATION_SUFFIX, 'utf8'));
  return `${sliceHeadUtf8(text, budget)}${LINE_TRUNCATION_SUFFIX}`;
}

async function listFilesRecursive(
  rootDir: string,
): Promise<readonly { readonly path: string; readonly bytes: number }[]> {
  const entries: { path: string; bytes: number }[] = [];
  async function walk(rel: string, depth: number): Promise<void> {
    if (depth > MAX_LIST_DEPTH || entries.length >= MAX_LIST_ENTRIES) return;
    const dir = rel ? join(rootDir, rel) : rootDir;
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (entries.length >= MAX_LIST_ENTRIES) break;
      const nextRel = rel ? posix.join(rel, dirent.name) : dirent.name;
      const fullPath = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(nextRel, depth + 1);
      } else if (dirent.isFile()) {
        const info = await lstat(fullPath);
        if (info.isFile()) {
          entries.push({ path: nextRel, bytes: info.size });
        }
      }
    }
  }
  await walk('', 0);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

async function canonicalKey(dir: string): Promise<string> {
  return normalizeComparablePath(await resolveCanonicalPath(dir, { allowUnresolvable: true }));
}

async function resolveAllowedLogDir(
  allowedDirs: readonly string[],
  requested: string | undefined,
): Promise<string | undefined> {
  if (allowedDirs.length === 0) return undefined;
  if (requested === undefined) return allowedDirs.at(-1);
  const directKey = normalizeComparablePath(requested);
  for (const dir of allowedDirs) {
    if (normalizeComparablePath(dir) === directKey) return dir;
  }
  const requestedCanonical = await canonicalKey(requested);
  for (const dir of allowedDirs) {
    if (await canonicalKey(dir) === requestedCanonical) return dir;
  }
  return undefined;
}

async function readSafeLogSlice(
  allowedDir: string,
  relFile: string,
  options: { readonly offsetLine: number; readonly limitLines: number; readonly contains?: string },
) {
  const handle = await openConfinedRead(allowedDir, relFile);
  let stream: ReturnType<typeof handle.createReadStream> | undefined;
  let reader: ReturnType<typeof createInterface> | undefined;

  let totalLines = 0;
  let matchedLines = 0;
  let returnedLines = 0;
  let truncated = false;
  let outputBytes = 0;
  const lines: string[] = [];
  const startMatch = options.offsetLine;
  const endMatch = options.offsetLine + options.limitLines - 1;

  try {
    stream = handle.createReadStream({ encoding: 'utf8', autoClose: false });
    reader = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const rawLine of reader) {
      totalLines += 1;
      if (options.contains !== undefined && !rawLine.includes(options.contains)) continue;
      matchedLines += 1;
      if (matchedLines < startMatch) continue;
      if (matchedLines > endMatch) {
        truncated = true;
        break;
      }
      const formatted = options.contains !== undefined ? `L${totalLines}: ${rawLine}` : rawLine;
      const separatorBytes = returnedLines === 0 ? 0 : 1;
      const lineBytes = Buffer.byteLength(formatted, 'utf8');
      if (outputBytes + separatorBytes + lineBytes > MAX_READ_BYTES) {
        truncated = true;
        if (returnedLines === 0) {
          const clipped = truncateUtf8(formatted, MAX_READ_BYTES);
          lines.push(clipped);
          outputBytes = Buffer.byteLength(clipped, 'utf8');
          returnedLines = 1;
        }
        break;
      }
      lines.push(formatted);
      outputBytes += separatorBytes + lineBytes;
      returnedLines += 1;
    }
  } finally {
    reader?.close();
    stream?.destroy();
    await handle.close();
  }

  return {
    totalLines: truncated ? null : totalLines,
    matchedLines: truncated ? null : matchedLines,
    offsetLine: options.offsetLine,
    returnedLines,
    truncated,
    content: lines.join('\n'),
  };
}

function requestHasProgressToken(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const params = 'params' in body ? body.params : undefined;
  if (!params || typeof params !== 'object') return false;
  const meta = '_meta' in params ? params._meta : undefined;
  if (!meta || typeof meta !== 'object') return false;
  const token = 'progressToken' in meta ? meta.progressToken : undefined;
  return typeof token === 'string' || typeof token === 'number';
}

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

export interface VerifyMcpSession {
  createServer(options?: { readonly requestSignal?: AbortSignal; readonly emitProgress?: boolean }): Server;
  waitIdle(): Promise<void>;
}

export function createVerifyMcpSession(options: VerifyMcpOptions): VerifyMcpSession {
  const allowedLogDirs: string[] = [];
  const rememberLogDir = (dir: string | undefined): void => {
    if (!dir) return;
    const normalized = resolve(dir);
    if (!allowedLogDirs.some(existing => normalizeComparablePath(existing) === normalizeComparablePath(normalized))) {
      allowedLogDirs.push(normalized);
    }
  };
  for (const dir of options.oracleLogDirs ?? []) rememberLogDir(dir);

  let verifyQueue: Promise<void> = Promise.resolve();
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;

  async function runSerializedVerify<T>(
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const waitTurn = verifyQueue;
    let release!: () => void;
    const myTurn = new Promise<void>(resolveTurn => {
      release = resolveTurn;
    });
    const nextQueue = waitTurn.then(() => myTurn);
    verifyQueue = nextQueue;
    let abortedWhileWaiting = false;
    try {
      await new Promise<void>((resolveWait, rejectWait) => {
        const onAbort = () => {
          abortedWhileWaiting = true;
          rejectWait(signal.reason ?? new Error('Verification aborted'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        waitTurn.then(
          () => {
            signal.removeEventListener('abort', onAbort);
            resolveWait();
          },
          () => {
            signal.removeEventListener('abort', onAbort);
            resolveWait();
          },
        );
      });
      signal.throwIfAborted();
      return await fn();
    } finally {
      if (abortedWhileWaiting) {
        void waitTurn.finally(release);
      } else {
        release();
      }
    }
  }

  function createServer(
    callOptions: { readonly requestSignal?: AbortSignal; readonly emitProgress?: boolean } = {},
  ): Server {
    const server = new Server(
      { name: 'raa-verify', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...TOOL_DEFINITIONS],
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const toolName = request.params.name;
      const rawArgs = request.params.arguments ?? {};

      if (toolName === 'verify_workspace') {
        const args = verifyWorkspaceArgsSchema.safeParse(rawArgs);
        if (!args.success) {
          return toolTextResult({ error: args.error.message }, true);
        }
        const signals = [options.signal, callOptions.requestSignal, extra.signal].filter(
          (sig): sig is AbortSignal => Boolean(sig),
        );
        const combinedSignal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
        const progressToken = callOptions.emitProgress ? request.params._meta?.progressToken : undefined;
        let tick = 0;
        let timer: ReturnType<typeof setInterval> | undefined;
        if (progressToken !== undefined) {
          timer = setInterval(() => {
            tick += 1;
            void extra.sendNotification({
              method: 'notifications/progress',
              params: {
                progressToken,
                progress: tick,
                message: 'verify_workspace running',
              },
            }).catch(() => undefined);
          }, progressIntervalMs);
          timer.unref?.();
        }
        try {
          const checks: readonly CheckResult[] = await runSerializedVerify(combinedSignal, () => options.check({
            cwd: options.cwd,
            sourceRoot: options.sourceRoot,
            scope: 'workspace',
            includeTest: args.data.includeTest ?? true,
            includeOracle: args.data.includeOracle ?? true,
            includeLint: args.data.includeLint ?? true,
            oracleFilter: args.data.oracleFilter,
            signal: combinedSignal,
          }));
          for (const check of checks) rememberLogDir(check.logDir);
          const passed = checks.every(check => check.passed || check.severity === 'advisory');
          return toolTextResult({
            passed,
            checks: checks.map(check => ({
              name: check.name,
              passed: check.passed,
              severity: check.severity,
              exitCode: check.exitCode,
              durationMs: check.durationMs,
              output: check.output,
              ...(check.logDir ? { logDir: check.logDir } : {}),
            })),
            allowedLogDirs: [...allowedLogDirs],
          });
        } catch (error) {
          return toolTextResult(
            { error: error instanceof Error ? error.message : String(error) },
            true,
          );
        } finally {
          if (timer) clearInterval(timer);
        }
      }

      if (toolName === 'list_oracle_logs') {
        const args = listOracleLogsArgsSchema.safeParse(rawArgs);
        if (!args.success) {
          return toolTextResult({ error: args.error.message }, true);
        }
        const dir = await resolveAllowedLogDir(allowedLogDirs, args.data.logDir);
        if (!dir) {
          return toolTextResult({ error: 'No permitted oracle log directory available', allowedLogDirs }, true);
        }
        try {
          const files = await listFilesRecursive(dir);
          return toolTextResult({ logDir: dir, files });
        } catch (error) {
          const code = errorCode(error);
          return toolTextResult(
            { error: code === 'ENOENT' ? `Oracle log directory not found: ${dir}` : (error instanceof Error ? error.message : String(error)) },
            true,
          );
        }
      }

      if (toolName === 'read_oracle_log') {
        const args = readOracleLogArgsSchema.safeParse(rawArgs);
        if (!args.success) {
          return toolTextResult({ error: args.error.message }, true);
        }
        const dir = await resolveAllowedLogDir(allowedLogDirs, args.data.logDir);
        if (!dir) {
          return toolTextResult({ error: 'No permitted oracle log directory available', allowedLogDirs }, true);
        }
        try {
          const sliced = await readSafeLogSlice(dir, args.data.file, {
            offsetLine: args.data.offsetLine ?? 1,
            limitLines: args.data.limitLines ?? DEFAULT_LIMIT_LINES,
            contains: args.data.contains,
          });
          return toolTextResult({ logDir: dir, file: args.data.file, ...sliced });
        } catch (error) {
          return toolTextResult(
            { error: error instanceof Error ? error.message : String(error) },
            true,
          );
        }
      }

      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
    });

    return server;
  }

  return {
    createServer,
    waitIdle: () => verifyQueue.catch(() => undefined),
  };
}

export async function startVerifyMcpServer(options: VerifyMcpOptions): Promise<VerifyMcpServer> {
  const token = randomBytes(24).toString('hex');
  const serverClosed = new AbortController();
  const runtimeSignal = AbortSignal.any([options.signal, serverClosed.signal]);
  const session = createVerifyMcpSession({ ...options, signal: runtimeSignal });
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;

  const server = await listenLoopbackServer((req, res) => {
    void (async () => {
      const pathName = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathName !== '/mcp') {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      if (!checkBearerAuth(req.headers.authorization, token)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' });
        res.end();
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req, { maxBytes: DEFAULT_MAX_JSON_BODY_BYTES });
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: error.message });
          return;
        }
        if (error instanceof InvalidJsonBodyError) {
          sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
          return;
        }
        throw error;
      }

      if (res.destroyed || res.closed) return;

      const accept = req.headers.accept ?? '';
      const acceptsSse = accept.includes('text/event-stream');
      const hasProgressToken = requestHasProgressToken(parsedBody);
      req.headers.accept = 'application/json, text/event-stream';

      const requestAbort = new AbortController();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: !acceptsSse,
        ...(acceptsSse && !hasProgressToken ? { keepAliveMs: progressIntervalMs } : {}),
      });
      const mcpServer = session.createServer({
        requestSignal: requestAbort.signal,
        emitProgress: acceptsSse,
      });

      let cleaned = false;
      const cleanup = async (): Promise<void> => {
        if (cleaned) return;
        cleaned = true;
        await Promise.allSettled([transport.close(), mcpServer.close()]);
      };

      let resolveDisconnect!: () => void;
      const disconnected = new Promise<void>(resolveWait => {
        resolveDisconnect = resolveWait;
      });

      const onClose = () => {
        if (!res.writableEnded) {
          requestAbort.abort(new Error('Client disconnected'));
          resolveDisconnect();
          void cleanup();
        }
      };
      res.once('close', onClose);

      try {
        await mcpServer.connect(transport);
        await Promise.race([
          transport.handleRequest(req, res, parsedBody),
          disconnected,
        ]);
      } finally {
        res.off('close', onClose);
        await cleanup();
      }
    })().catch(error => {
      sendJson(res, 500, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    });
  });

  const address = server.address();
  if (!address || typeof address !== 'object') {
    server.close();
    throw new Error('Failed to bind verify MCP server');
  }

  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    headers: { authorization: `Bearer ${token}` },
    async close() {
      if (closed) return;
      closed = true;
      serverClosed.abort(new Error('Verify MCP server closed'));
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
      await session.waitIdle();
    },
  };
}
