import { createServer, type Server, type ServerResponse } from 'node:http';
import { lorePathForRun, readLoreOverview } from '../knowledge/index.ts';
import type { DashboardCapabilities } from './model.ts';
import { createObservations } from './observations.ts';
import { renderDashboardPage } from './page.ts';
import { createEventStreamHub } from './sse.ts';

const POSITIVE_INT = /^[1-9]\d*$/;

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
    process.emitWarning(`Failed to read Lore overview: ${String(error)}`, { code: 'AAMF_LORE_OVERVIEW' });
    return null;
  }
}

export interface ServeOptions extends DashboardCapabilities {
  readonly entryPoints?: readonly string[];
}

export async function serve(
  dbPath: string,
  port = 0,
  options: ServeOptions = {},
): Promise<Server> {
  const observations = createObservations(dbPath, {
    hasOracle: options.hasOracle,
    reviewMode: options.reviewMode,
  });
  const lorePath = lorePathForRun(dbPath);
  const eventStreams = createEventStreamHub(observations, 500);
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/') {
        const snapshot = observations.snapshot();
        const lore = safeLore(lorePath, options.entryPoints);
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
        sendJson(res, 200, safeLore(lorePath, options.entryPoints));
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
