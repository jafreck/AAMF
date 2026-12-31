import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { HttpBindings } from '@hono/node-server';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  JSONRPCMessageSchema,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { z } from 'zod';
import type { CheckResult, VerifyMcpOptions, VerifyMcpServer } from '../contracts.ts';
import {
  listFilesWithSize,
  normalizeComparablePath,
  openConfinedRead,
  resolveCanonicalPath,
} from '../fs.ts';
import {
  DEFAULT_MAX_JSON_BODY_BYTES,
  checkBearerAuth,
  listenLoopbackServer,
} from '../http.ts';
import { errorCode } from '../platform.ts';
import { sliceHeadUtf8 } from './index.ts';

const MAX_READ_BYTES = 64 * 1024;
const DEFAULT_LIMIT_LINES = 200;
const MAX_LIMIT_LINES = 500;
const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;
const MAX_LIST_DEPTH = 16;
const MAX_LIST_ENTRIES = 10_000;
const LINE_TRUNCATION_SUFFIX = '... [line truncated]';

export type { VerifyMcpOptions, VerifyMcpServer };

interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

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
  const stream = handle.createReadStream({ encoding: 'utf8', autoClose: false });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });

  let totalLines = 0;
  let matchedLines = 0;
  let returnedLines = 0;
  let truncated = false;
  let outputBytes = 0;
  const lines: string[] = [];
  const startMatch = options.offsetLine;
  const endMatch = options.offsetLine + options.limitLines - 1;

  try {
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
    reader.close();
    stream.destroy();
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

interface VerifyMcpRuntime {
  readonly allowedLogDirs: readonly string[];
  readonly defaultIncludeOracle: boolean;
  readonly progressIntervalMs: number;
  readonly runSerializedVerify: (
    verifyOptions: {
      readonly includeTest: boolean;
      readonly includeOracle: boolean;
      readonly includeLint: boolean;
      readonly oracleFilter?: string;
    },
    requestSignal?: AbortSignal,
  ) => Promise<CheckResult[]>;
  readonly waitIdle: () => Promise<void>;
}

function createVerifyMcpRuntime(options: VerifyMcpOptions): VerifyMcpRuntime {
  const allowedLogDirs: string[] = [];
  const rememberLogDir = (dir: string | undefined): void => {
    if (!dir) return;
    const normalized = resolve(dir);
    if (!allowedLogDirs.some(existing => normalizeComparablePath(existing) === normalizeComparablePath(normalized))) {
      allowedLogDirs.push(normalized);
    }
  };
  for (const dir of options.oracleLogDirs ?? []) rememberLogDir(dir);

  let activeVerify: Promise<void> | null = null;
  const waitWithAbort = (promise: Promise<void>, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
    return new Promise<void>((resolveWait, rejectWait) => {
      const onAbort = () => rejectWait(signal.reason ?? new Error('Aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(() => {
        signal.removeEventListener('abort', onAbort);
        resolveWait();
      });
    });
  };

  const runSerializedVerify = async (
    verifyOptions: {
      readonly includeTest: boolean;
      readonly includeOracle: boolean;
      readonly includeLint: boolean;
      readonly oracleFilter?: string;
    },
    requestSignal?: AbortSignal,
  ): Promise<CheckResult[]> => {
    const effectiveSignal = requestSignal
      ? AbortSignal.any([options.signal, requestSignal])
      : options.signal;
    while (activeVerify) {
      await waitWithAbort(activeVerify, effectiveSignal);
    }
    effectiveSignal.throwIfAborted();
    let release!: () => void;
    const current = new Promise<void>(resolveLock => {
      release = resolveLock;
    });
    activeVerify = current;
    try {
      const checks = await options.check({
        cwd: options.cwd,
        sourceRoot: options.sourceRoot,
        signal: effectiveSignal,
        scope: 'workspace',
        includeTest: verifyOptions.includeTest,
        includeOracle: verifyOptions.includeOracle,
        includeLint: verifyOptions.includeLint,
        oracleFilter: verifyOptions.oracleFilter,
      });
      for (const check of checks) rememberLogDir(check.logDir);
      return checks;
    } finally {
      if (activeVerify === current) activeVerify = null;
      release();
    }
  };

  return {
    allowedLogDirs,
    defaultIncludeOracle: options.includeOracle ?? true,
    progressIntervalMs: Math.max(10, options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS),
    runSerializedVerify,
    waitIdle: async () => {
      while (activeVerify) await activeVerify;
    },
  };
}

function createVerifyMcpServer(runtime: VerifyMcpRuntime, requestSignal?: AbortSignal): McpServer {
  const server = new McpServer(
    { name: 'raa-verify', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    'verify_workspace',
    {
      description: 'Run host-managed workspace verification checks (build, test, lint, and oracle) against the current target checkout.',
      inputSchema: verifyWorkspaceArgsSchema,
    },
    async (args, extra) => {
      const effectiveSignal = requestSignal
        ? AbortSignal.any([extra.signal, requestSignal])
        : extra.signal;
      const progressToken = extra._meta?.progressToken;
      let timer: ReturnType<typeof setInterval> | null = null;
      if (progressToken !== undefined) {
        let step = 0;
        const emitProgress = (message: string): void => {
          if (effectiveSignal.aborted) return;
          step += 1;
          void extra.sendNotification({
            method: 'notifications/progress',
            params: { progressToken, progress: step, message },
          }).catch((error: unknown) => {
            if (!effectiveSignal.aborted) {
              process.emitWarning(`Verify MCP progress notification failed: ${String(error)}`, {
                code: 'RAA_VERIFY_MCP_PROGRESS',
              });
            }
          });
        };
        emitProgress('Verification started');
        timer = setInterval(() => {
          emitProgress('Verification in progress');
        }, runtime.progressIntervalMs);
        timer.unref();
      }
      try {
        const checks = await runtime.runSerializedVerify({
          includeTest: args.includeTest ?? true,
          includeOracle: args.includeOracle ?? runtime.defaultIncludeOracle,
          includeLint: args.includeLint ?? true,
          oracleFilter: args.oracleFilter,
        }, effectiveSignal);
        const passed = checks.every(item => item.passed || item.severity !== 'hard');
        return toolTextResult({ passed, checks });
      } catch (error) {
        return toolTextResult(
          { error: error instanceof Error ? error.message : String(error) },
          true,
        );
      } finally {
        if (timer !== null) clearInterval(timer);
      }
    },
  );

  server.registerTool(
    'list_oracle_logs',
    {
      description: 'List files stored in the latest or specified oracle log directory.',
      inputSchema: listOracleLogsArgsSchema,
    },
    async args => {
      const dir = await resolveAllowedLogDir(runtime.allowedLogDirs, args.logDir);
      if (!dir) {
        return toolTextResult(
          { error: 'No permitted oracle log directory available', allowedLogDirs: runtime.allowedLogDirs },
          true,
        );
      }
      try {
        const files = await listFilesWithSize(dir, {
          maxDepth: MAX_LIST_DEPTH,
          maxEntries: MAX_LIST_ENTRIES,
        });
        return toolTextResult({ logDir: dir, files });
      } catch (error) {
        const code = errorCode(error);
        return toolTextResult(
          { error: code === 'ENOENT' ? `Oracle log directory not found: ${dir}` : (error instanceof Error ? error.message : String(error)) },
          true,
        );
      }
    },
  );

  server.registerTool(
    'read_oracle_log',
    {
      description: 'Read a line slice or filtered lines from a file in an oracle log directory. When truncated is true, totalLines and matchedLines are null because reading stopped early.',
      inputSchema: readOracleLogArgsSchema,
    },
    async args => {
      const dir = await resolveAllowedLogDir(runtime.allowedLogDirs, args.logDir);
      if (!dir) {
        return toolTextResult(
          { error: 'No permitted oracle log directory available', allowedLogDirs: runtime.allowedLogDirs },
          true,
        );
      }
      try {
        const sliced = await readSafeLogSlice(dir, args.file, {
          offsetLine: args.offsetLine ?? 1,
          limitLines: args.limitLines ?? DEFAULT_LIMIT_LINES,
          contains: args.contains,
        });
        return toolTextResult({ logDir: dir, file: args.file, ...sliced });
      } catch (error) {
        return toolTextResult(
          { error: error instanceof Error ? error.message : String(error) },
          true,
        );
      }
    },
  );

  return server;
}

export function createVerifyMcpHandler(
  options: VerifyMcpOptions,
): (rawRequest: unknown, requestSignal?: AbortSignal) => Promise<JsonRpcResponse | null> {
  const runtime = createVerifyMcpRuntime(options);
  return async (rawRequest, requestSignal) => {
    const parsed = JSONRPCMessageSchema.safeParse(rawRequest);
    if (!parsed.success) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      };
    }
    const message: JSONRPCMessage = parsed.data;
    const mcpServer = createVerifyMcpServer(runtime, requestSignal);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await mcpServer.connect(serverTransport);
      if (!isJSONRPCRequest(message)) {
        await clientTransport.start();
        await clientTransport.send(message);
        return null;
      }
      const responsePromise = new Promise<JsonRpcResponse>((resolveResponse, rejectResponse) => {
        clientTransport.onmessage = response => {
          if (isJSONRPCResultResponse(response) && response.id === message.id) {
            resolveResponse({ jsonrpc: '2.0', id: response.id, result: response.result });
          } else if (isJSONRPCErrorResponse(response) && response.id === message.id) {
            resolveResponse({
              jsonrpc: '2.0',
              id: response.id,
              error: { code: response.error.code, message: response.error.message },
            });
          }
        };
        clientTransport.onerror = rejectResponse;
      });
      await clientTransport.start();
      await clientTransport.send(message);
      return await responsePromise;
    } finally {
      await Promise.allSettled([clientTransport.close(), mcpServer.close()]);
    }
  };
}

export async function startVerifyMcpServer(options: VerifyMcpOptions): Promise<VerifyMcpServer> {
  const token = randomBytes(32).toString('hex');
  const expectedToken = Buffer.from(token, 'utf8');
  const mcpAbort = new AbortController();
  const onParentAbort = (): void => {
    mcpAbort.abort(options.signal.reason);
  };
  if (options.signal.aborted) {
    mcpAbort.abort(options.signal.reason);
  } else {
    options.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const runtime = createVerifyMcpRuntime({ ...options, signal: mcpAbort.signal });
  const sockets = new Set<Socket>();

  const app = new Hono<{ Bindings: HttpBindings }>();

  app.use('/mcp', async (c, next) => {
    if (!checkBearerAuth(c.req.header('authorization'), expectedToken)) {
      return c.body(null, 401);
    }
    await next();
  });

  app.delete('/mcp', c => c.body(null, 204));

  app.post('/mcp', async c => {
    const acceptsSse = (c.req.header('accept') ?? '').toLowerCase().includes('text/event-stream');
    const headers = new Headers(c.req.raw.headers);
    headers.set('accept', 'application/json, text/event-stream');
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const normalizedReq = new Request(c.req.raw, { headers });
    const requestAbort = new AbortController();
    const mcpServer = createVerifyMcpServer(runtime, requestAbort.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: !acceptsSse,
      maxRequestBodySize: DEFAULT_MAX_JSON_BODY_BYTES,
      keepAliveMs: runtime.progressIntervalMs,
    });
    const outgoing = c.env.outgoing;
    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      outgoing.off('close', onClose);
      void Promise.allSettled([transport.close(), mcpServer.close()]);
    };
    const onClose = (): void => {
      if (!outgoing.writableEnded) {
        requestAbort.abort(new Error('Verify MCP client disconnected'));
      }
      cleanup();
    };
    outgoing.once('close', onClose);
    try {
      await mcpServer.connect(transport);
      return await transport.handleRequest(normalizedReq);
    } catch (error) {
      cleanup();
      throw error;
    }
  });

  app.all('/mcp', c => c.body(null, 405, { allow: 'POST, DELETE' }));
  app.notFound(c => c.body(null, 404));

  let server;
  try {
    server = await listenLoopbackServer(app.fetch);
  } catch (error) {
    options.signal.removeEventListener('abort', onParentAbort);
    throw error;
  }

  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    options.signal.removeEventListener('abort', onParentAbort);
    server.close();
    throw new Error('Verify MCP server failed to bind TCP port');
  }

  const url = `http://127.0.0.1:${addr.port}/mcp`;
  const headers: Readonly<Record<string, string>> = { Authorization: `Bearer ${token}` };
  let closed = false;

  return {
    url,
    headers,
    close: async () => {
      if (closed) return;
      closed = true;
      options.signal.removeEventListener('abort', onParentAbort);
      mcpAbort.abort(new Error('Verify MCP server closed'));
      const serverClosed = new Promise<void>(resolveClose => server.close(() => resolveClose()));
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await Promise.all([serverClosed, runtime.waitIdle()]);
    },
  };
}
