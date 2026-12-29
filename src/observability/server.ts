import { statSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { path, type ClusterGraph } from '../contracts.ts';
import { lorePathForRun, readLoreClusterGraph } from '../knowledge/index.ts';
import { createObservations } from './observations.ts';
import { renderDashboardPage } from './page.ts';
import { createEventStreamHub } from './sse.ts';

const POSITIVE_INT = /^[1-9]\d*$/;
const MAX_LORE_CACHE_ENTRIES = 64;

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

function parseLorePrefix(rawPrefix: string | null): { readonly ok: true; readonly prefix?: string } | { readonly ok: false } {
  if (rawPrefix === null || rawPrefix === '' || rawPrefix === '.') {
    return { ok: true, prefix: undefined };
  }
  if (rawPrefix.trim() !== rawPrefix || rawPrefix.startsWith('/')) {
    return { ok: false };
  }
  const normalized = rawPrefix.replace(/\/+$/, '');
  const parsed = path.safeParse(normalized);
  if (!parsed.success) return { ok: false };
  return { ok: true, prefix: parsed.data };
}

function createLoreReader(lorePath: string, entryPoints?: readonly string[]) {
  const cache = new Map<string, ClusterGraph | null>();
  return (prefix?: string): ClusterGraph | null => {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(lorePath);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        cache.clear();
        return null;
      }
      process.emitWarning(`Failed to stat Lore database: ${String(error)}`, { code: 'RAA_LORE_CLUSTER_GRAPH' });
      return null;
    }
    const key = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}:${prefix ?? ''}`;
    if (cache.has(key)) return cache.get(key) ?? null;
    try {
      const graph = readLoreClusterGraph(lorePath, { entryPoints, prefix });
      if (cache.size >= MAX_LORE_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, graph);
      return graph;
    } catch (error) {
      process.emitWarning(`Failed to read Lore cluster graph: ${String(error)}`, { code: 'RAA_LORE_CLUSTER_GRAPH' });
      return null;
    }
  };
}

export async function serve(
  dbPath: string,
  port = 0,
  options: { readonly entryPoints?: readonly string[] } = {},
): Promise<Server> {
  const observations = createObservations(dbPath);
  const lorePath = lorePathForRun(dbPath);
  const readLore = createLoreReader(lorePath, options.entryPoints);
  const eventStreams = createEventStreamHub(observations, 500);
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/') {
        const snapshot = observations.snapshot();
        const lore = readLore();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(renderDashboardPage(snapshot, lore, true));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        sendJson(res, 200, observations.snapshot());
        return;
      }
      if (url.pathname === '/api/lore') {
        const parsedPrefix = parseLorePrefix(url.searchParams.get('prefix'));
        if (!parsedPrefix.ok) {
          sendJson(res, 400, { error: 'Invalid Lore prefix' });
          return;
        }
        sendJson(res, 200, readLore(parsedPrefix.prefix));
        return;
      }
      if (url.pathname === '/api/events') {
        eventStreams.attach(res);
        return;
      }
      if (url.pathname.startsWith('/api/attempt/')) {
        const rawId = url.pathname.slice('/api/attempt/'.length);
        const id = POSITIVE_INT.test(rawId) ? Number(rawId) : Number.NaN;
        if (!Number.isSafeInteger(id)) {
          sendJson(res, 400, { error: 'Invalid attempt id' });
          return;
        }
        const attempt = observations.attempt(id);
        if (!attempt) {
          sendJson(res, 404, { error: 'Attempt not found' });
          return;
        }
        sendJson(res, 200, attempt);
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  const originalClose = server.close.bind(server);
  server.close = function close(callback?: (err?: Error) => void) {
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
