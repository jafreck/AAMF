import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { CheckResult, VerifyMcpOptions, VerifyMcpServer } from '../contracts.ts';
import { containsPath, errorCode, normalizeComparablePath } from '../platform.ts';
import { sliceHeadUtf8 } from './index.ts';

const PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const MAX_BODY_BYTES = 256 * 1024;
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

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'PayloadTooLargeError';
  }
}

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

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
    content: [{ type: 'text', text: JSON.stringify(payload) }],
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
  const canonical = await realpath(resolve(dir)).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return resolve(dir);
    throw error;
  });
  return normalizeComparablePath(canonical);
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
  if (
    !relFile
    || relFile.includes('\0')
    || relFile.includes('\\')
    || isAbsolute(relFile)
    || relFile.split('/').some(part => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`Invalid relative log path: ${relFile}`);
  }
  const canonicalRoot = await realpath(allowedDir);
  const candidate = resolve(canonicalRoot, relFile);
  if (!containsPath(canonicalRoot, candidate)) {
    throw new Error(`Path escapes oracle log directory: ${relFile}`);
  }
  const canonicalFile = await realpath(candidate);
  if (!containsPath(canonicalRoot, canonicalFile)) {
    throw new Error(`Symlink escapes oracle log directory: ${relFile}`);
  }
  const info = await lstat(canonicalFile);
  if (!info.isFile()) {
    throw new Error(`Log target is not a regular file: ${relFile}`);
  }

  const stream = createReadStream(canonicalFile, { encoding: 'utf8' });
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

function createVerifyMcpRuntime(
  options: VerifyMcpOptions,
): {
  readonly handleRpc: (rawRequest: unknown, requestSignal?: AbortSignal) => Promise<JsonRpcResponse | null>;
  readonly waitIdle: () => Promise<void>;
} {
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

  const handleRpc = async (
    rawRequest: unknown,
    requestSignal?: AbortSignal,
  ): Promise<JsonRpcResponse | null> => {
    const parsed = jsonRpcRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      };
    }
    const req = parsed.data;
    if (req.id === undefined) {
      return null;
    }
    const id = req.id;

    if (req.method === 'initialize') {
      const requestedVersion = typeof req.params?.protocolVersion === 'string'
        && SUPPORTED_PROTOCOL_VERSIONS.has(req.params.protocolVersion)
        ? req.params.protocolVersion
        : PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'raa-verify', version: '0.1.0' },
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
    }

    if (req.method === 'tools/call') {
      const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
      const rawArgs = req.params?.arguments ?? {};

      if (toolName === 'verify_workspace') {
        const args = verifyWorkspaceArgsSchema.safeParse(rawArgs);
        if (!args.success) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ error: args.error.message }, true),
          };
        }
        try {
          const checks = await runSerializedVerify({
            includeTest: args.data.includeTest ?? true,
            includeOracle: args.data.includeOracle ?? options.includeOracle ?? true,
            includeLint: args.data.includeLint ?? true,
            oracleFilter: args.data.oracleFilter,
          }, requestSignal);
          const passed = checks.every(item => item.passed || item.severity !== 'hard');
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ passed, checks }),
          };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult(
              { error: error instanceof Error ? error.message : String(error) },
              true,
            ),
          };
        }
      }

      if (toolName === 'list_oracle_logs') {
        const args = listOracleLogsArgsSchema.safeParse(rawArgs);
        if (!args.success) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ error: args.error.message }, true),
          };
        }
        const dir = await resolveAllowedLogDir(allowedLogDirs, args.data.logDir);
        if (!dir) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ error: 'No permitted oracle log directory available', allowedLogDirs }, true),
          };
        }
        try {
          const files = await listFilesRecursive(dir);
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ logDir: dir, files }),
          };
        } catch (error) {
          const code = errorCode(error);
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult(
              { error: code === 'ENOENT' ? `Oracle log directory not found: ${dir}` : (error instanceof Error ? error.message : String(error)) },
              true,
            ),
          };
        }
      }

      if (toolName === 'read_oracle_log') {
        const args = readOracleLogArgsSchema.safeParse(rawArgs);
        if (!args.success) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ error: args.error.message }, true),
          };
        }
        const dir = await resolveAllowedLogDir(allowedLogDirs, args.data.logDir);
        if (!dir) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ error: 'No permitted oracle log directory available', allowedLogDirs }, true),
          };
        }
        try {
          const sliced = await readSafeLogSlice(dir, args.data.file, {
            offsetLine: args.data.offsetLine ?? 1,
            limitLines: args.data.limitLines ?? DEFAULT_LIMIT_LINES,
            contains: args.data.contains,
          });
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ logDir: dir, file: args.data.file, ...sliced }),
          };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult(
              { error: error instanceof Error ? error.message : String(error) },
              true,
            ),
          };
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  };

  return {
    handleRpc,
    waitIdle: async () => {
      while (activeVerify) await activeVerify;
    },
  };
}

export function createVerifyMcpHandler(
  options: VerifyMcpOptions,
): (rawRequest: unknown, requestSignal?: AbortSignal) => Promise<JsonRpcResponse | null> {
  return createVerifyMcpRuntime(options).handleRpc;
}

function checkBearerAuth(header: string | undefined, expectedToken: Buffer): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const candidate = Buffer.from(header.slice('Bearer '.length), 'utf8');
  return candidate.length === expectedToken.length && timingSafeEqual(candidate, expectedToken);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejected = true;
        chunks.length = 0;
        req.pause();
        rejectBody(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectBody(new Error('Invalid JSON body'));
      }
    });
    req.on('error', error => {
      if (!rejected) rejectBody(error);
    });
  });
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
  });
  res.end(body);
}

function extractProgressToken(body: unknown): string | number | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const params = 'params' in body ? (body as { params?: unknown }).params : undefined;
  if (typeof params !== 'object' || params === null) return undefined;
  const meta = '_meta' in params ? (params as { _meta?: unknown })._meta : undefined;
  if (typeof meta !== 'object' || meta === null) return undefined;
  const token = 'progressToken' in meta ? (meta as { progressToken?: unknown }).progressToken : undefined;
  return typeof token === 'string' || typeof token === 'number' ? token : undefined;
}

function isVerifyWorkspaceCall(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (record.jsonrpc !== '2.0' || record.id === undefined || record.method !== 'tools/call') return false;
  return typeof record.params === 'object'
    && record.params !== null
    && (record.params as { name?: unknown }).name === 'verify_workspace';
}

function writeSseEvent(res: ServerResponse, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
}

function writeSseKeepalive(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(': keepalive\n\n');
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
  const { handleRpc, waitIdle } = createVerifyMcpRuntime({ ...options, signal: mcpAbort.signal });
  const progressIntervalMs = Math.max(10, options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS);
  const sockets = new Set<Socket>();

  const server = createServer((req, res) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (!checkBearerAuth(req.headers.authorization, expectedToken)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' }).end();
      return;
    }
    const acceptsSse = String(req.headers.accept ?? '').toLowerCase().includes('text/event-stream');
    void readJsonBody(req)
      .then(async body => {
        if (acceptsSse && isVerifyWorkspaceCall(body)) {
          const progressToken = extractProgressToken(body);
          const requestAbort = new AbortController();
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          let step = 0;
          const sendHeartbeat = (message: string): void => {
            if (progressToken === undefined) {
              writeSseKeepalive(res);
              return;
            }
            step += 1;
            writeSseEvent(res, {
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: step, message },
            });
          };
          sendHeartbeat('Verification started');
          const timer = setInterval(() => {
            sendHeartbeat('Verification in progress');
          }, progressIntervalMs);
          timer.unref();
          const onDisconnect = (): void => {
            clearInterval(timer);
            if (!res.writableEnded) {
              requestAbort.abort(new Error('Verify MCP client disconnected'));
            }
          };
          res.once('close', onDisconnect);
          try {
            const response = await handleRpc(body, requestAbort.signal);
            if (response !== null) writeSseEvent(res, response);
          } finally {
            res.off('close', onDisconnect);
            clearInterval(timer);
            if (!res.writableEnded && !res.destroyed) res.end();
          }
          return;
        }
        const requestAbort = new AbortController();
        const onDisconnect = (): void => {
          if (!res.writableEnded) {
            requestAbort.abort(new Error('Verify MCP client disconnected'));
          }
        };
        res.once('close', onDisconnect);
        try {
          const response = await handleRpc(body, requestAbort.signal);
          if (response === null) {
            res.writeHead(202).end();
            return;
          }
          writeJson(res, 200, response);
        } finally {
          res.off('close', onDisconnect);
        }
      })
      .catch(error => {
        if (res.headersSent) {
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }
        const status = error instanceof PayloadTooLargeError ? 413 : 400;
        writeJson(res, status, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: error instanceof Error ? error.message : String(error) },
        });
      });
  });

  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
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
      await Promise.all([serverClosed, waitIdle()]);
    },
  };
}
