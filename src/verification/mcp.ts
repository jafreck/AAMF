import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { z } from 'zod';
import type { CheckResult, VerifyMcpOptions, VerifyMcpServer } from '../contracts.ts';
import { containsPath, errorCode } from '../platform.ts';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_READ_BYTES = 64 * 1024;
const DEFAULT_LIMIT_LINES = 200;
const MAX_LIMIT_LINES = 500;
const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;

export type { VerifyMcpOptions, VerifyMcpServer };

interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const verifyWorkspaceArgsSchema = z.strictObject({
  includeBuild: z.boolean().optional(),
  includeTest: z.boolean().optional(),
  includeOracle: z.boolean().optional(),
  includeLint: z.boolean().optional(),
  oracleFilter: z.string().regex(/^[A-Za-z0-9_.:/,-]{1,2048}$/).optional(),
  oracleMode: z.enum(['default', 'final']).optional(),
});

const listOracleLogsArgsSchema = z.strictObject({
  logDir: z.string().min(1).optional(),
});

const readOracleLogArgsSchema = z.strictObject({
  file: z.string().min(1),
  logDir: z.string().min(1).optional(),
  offsetLine: z.int().min(1).optional(),
  limitLines: z.int().min(1).max(MAX_LIMIT_LINES).optional(),
  contains: z.string().optional(),
});

const TOOL_DEFINITIONS = [
  {
    name: 'verify_workspace',
    description: 'Run host-managed workspace verification checks (build, test, lint, and oracle) against the current target checkout.',
    inputSchema: {
      type: 'object',
      properties: {
        includeBuild: { type: 'boolean', description: 'Run target workspace build before tests/oracle (default: true)' },
        includeTest: { type: 'boolean', description: 'Run target unit tests (default: true)' },
        includeOracle: { type: 'boolean', description: 'Run the verification oracle when configured (default: true)' },
        includeLint: { type: 'boolean', description: 'Run lint checks when configured (default: true)' },
        oracleFilter: {
          type: 'string',
          description: 'Optional oracle suite or case filter passed via RAA_ORACLE_FILTER for targeted iteration',
        },
        oracleMode: {
          type: 'string',
          enum: ['default', 'final'],
          description: 'Oracle verification mode: default (fast iteration) or final (full release gate when configured)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_oracle_logs',
    description: 'List files stored in the latest or specified oracle log directory.',
    inputSchema: {
      type: 'object',
      properties: {
        logDir: { type: 'string', description: 'Known oracle log directory path (defaults to latest)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_oracle_log',
    description: 'Read a line slice or filtered lines from a file in an oracle log directory.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Relative path inside the oracle log directory' },
        logDir: { type: 'string', description: 'Known oracle log directory path (defaults to latest)' },
        offsetLine: { type: 'integer', minimum: 1, description: '1-based start line (default: 1)' },
        limitLines: { type: 'integer', minimum: 1, maximum: MAX_LIMIT_LINES, description: 'Maximum lines to return (default: 200)' },
        contains: { type: 'string', description: 'Optional case-sensitive substring filter' },
      },
      required: ['file'],
      additionalProperties: false,
    },
  },
] as const;

function toolTextResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function listFilesRecursive(
  rootDir: string,
): Promise<readonly { readonly path: string; readonly bytes: number }[]> {
  const entries: { path: string; bytes: number }[] = [];
  async function walk(rel: string): Promise<void> {
    const dir = rel ? join(rootDir, rel) : rootDir;
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      const nextRel = rel ? posix.join(rel, dirent.name) : dirent.name;
      if (dirent.isDirectory()) {
        await walk(nextRel);
      } else if (dirent.isFile()) {
        const info = await stat(join(rootDir, nextRel));
        entries.push({ path: nextRel, bytes: info.size });
      }
    }
  }
  await walk('');
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

function resolveAllowedLogDir(
  allowedDirs: readonly string[],
  requested: string | undefined,
): string | undefined {
  if (allowedDirs.length === 0) return undefined;
  if (requested === undefined) return allowedDirs.at(-1);
  const normalized = resolve(requested);
  return allowedDirs.find(dir => dir === normalized);
}

async function readSafeLogFile(
  allowedDir: string,
  relFile: string,
): Promise<string> {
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
  return readFile(canonicalFile, 'utf8');
}

function sliceLogContent(
  text: string,
  options: { readonly offsetLine: number; readonly limitLines: number; readonly contains?: string },
) {
  const rawLines = text.length === 0 ? [] : text.split(/\r?\n/);
  const matched = options.contains !== undefined
    ? rawLines.filter(line => line.includes(options.contains!))
    : rawLines;
  const startIndex = Math.max(0, options.offsetLine - 1);
  const selected = matched.slice(startIndex, startIndex + options.limitLines);
  let output = '';
  let returnedLines = 0;
  let truncated = startIndex + selected.length < matched.length;
  for (const line of selected) {
    const next = returnedLines === 0 ? line : `${output}\n${line}`;
    if (Buffer.byteLength(next, 'utf8') > MAX_READ_BYTES) {
      truncated = true;
      break;
    }
    output = next;
    returnedLines += 1;
  }
  return {
    totalLines: rawLines.length,
    matchedLines: matched.length,
    offsetLine: options.offsetLine,
    returnedLines,
    truncated,
    content: output,
  };
}

function createVerifyMcpRuntime(
  options: VerifyMcpOptions,
): {
  readonly handleRpc: (rawRequest: unknown) => Promise<JsonRpcResponse | null>;
  readonly waitIdle: () => Promise<void>;
} {
  const allowedLogDirs: string[] = [];
  const rememberLogDir = (dir: string | undefined): void => {
    if (!dir) return;
    const normalized = resolve(dir);
    if (!allowedLogDirs.includes(normalized)) allowedLogDirs.push(normalized);
  };
  for (const dir of options.oracleLogDirs ?? []) rememberLogDir(dir);

  let verifyChain: Promise<void> = Promise.resolve();
  const runSerializedVerify = async (verifyOptions: {
    readonly includeBuild: boolean;
    readonly includeTest: boolean;
    readonly includeOracle: boolean;
    readonly includeLint: boolean;
    readonly oracleFilter?: string;
    readonly oracleMode?: 'default' | 'final';
  }): Promise<CheckResult[]> => {
    let release!: () => void;
    const prev = verifyChain;
    verifyChain = new Promise<void>(resolveLock => {
      release = resolveLock;
    });
    await prev;
    try {
      const checks = await options.check({
        cwd: options.cwd,
        sourceRoot: options.sourceRoot,
        signal: options.signal,
        scope: 'workspace',
        includeBuild: verifyOptions.includeBuild,
        includeTest: verifyOptions.includeTest,
        includeOracle: verifyOptions.includeOracle,
        includeLint: verifyOptions.includeLint,
        oracleFilter: verifyOptions.oracleFilter,
        oracleMode: verifyOptions.oracleMode,
        serviceSession: options.serviceSession,
      });
      for (const check of checks) rememberLogDir(check.logDir);
      return checks;
    } finally {
      release();
    }
  };

  const handleRpc = async (rawRequest: unknown): Promise<JsonRpcResponse | null> => {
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
            includeBuild: args.data.includeBuild ?? true,
            includeTest: args.data.includeTest ?? true,
            includeOracle: args.data.includeOracle ?? options.includeOracle ?? true,
            includeLint: args.data.includeLint ?? true,
            oracleFilter: args.data.oracleFilter,
            oracleMode: args.data.oracleMode,
          });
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
        const dir = resolveAllowedLogDir(allowedLogDirs, args.data.logDir);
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
        const dir = resolveAllowedLogDir(allowedLogDirs, args.data.logDir);
        if (!dir) {
          return {
            jsonrpc: '2.0',
            id,
            result: toolTextResult({ error: 'No permitted oracle log directory available', allowedLogDirs }, true),
          };
        }
        try {
          const text = await readSafeLogFile(dir, args.data.file);
          const sliced = sliceLogContent(text, {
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
      await verifyChain;
    },
  };
}

export function createVerifyMcpHandler(
  options: VerifyMcpOptions,
): (rawRequest: unknown) => Promise<JsonRpcResponse | null> {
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
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectBody(new Error('Invalid JSON body'));
      }
    });
    req.on('error', rejectBody);
  });
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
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
          const stopTimer = (): void => clearInterval(timer);
          res.once('close', stopTimer);
          try {
            const response = await handleRpc(body);
            if (response !== null) writeSseEvent(res, response);
          } finally {
            res.off('close', stopTimer);
            clearInterval(timer);
            if (!res.writableEnded) res.end();
          }
          return;
        }
        const response = await handleRpc(body);
        if (response === null) {
          res.writeHead(202).end();
          return;
        }
        writeJson(res, 200, response);
      })
      .catch(error => {
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        writeJson(res, 400, {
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
    endpoint: { url, headers },
    close: async () => {
      if (closed) return;
      closed = true;
      options.signal.removeEventListener('abort', onParentAbort);
      mcpAbort.abort(new Error('Verify MCP server closed'));
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await Promise.all([
        new Promise<void>(resolveClose => server.close(() => resolveClose())),
        waitIdle(),
      ]);
    },
  };
}
