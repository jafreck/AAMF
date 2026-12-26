import { createServer, type Server } from 'node:http';
import { lorePathForRun, readLoreOverview } from '../knowledge/index.ts';
import { createObservations } from './observations.ts';
import { renderDashboardPage } from './page.ts';
import { attachEventStream } from './sse.ts';

function safeLore(lorePath: string) {
  try {
    return readLoreOverview(lorePath);
  } catch (error) {
    process.emitWarning(`Failed to read Lore overview: ${String(error)}`, { code: 'AAMF_LORE_OVERVIEW' });
    return null;
  }
}

export async function serve(dbPath: string, port = 0): Promise<Server> {
  const observations = createObservations(dbPath);
  const lorePath = lorePathForRun(dbPath);
  const activeStreams = new Set<() => void>();
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/') {
        const snapshot = observations.snapshot();
        const lore = safeLore(lorePath);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderDashboardPage(snapshot, lore, true));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(observations.snapshot()));
        return;
      }
      if (url.pathname === '/api/lore') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(safeLore(lorePath)));
        return;
      }
      if (url.pathname === '/api/events') {
        const closeStream = attachEventStream(res, observations, 500, () => {
          activeStreams.delete(closeStream);
        });
        activeStreams.add(closeStream);
        return;
      }
      if (url.pathname.startsWith('/api/attempt/')) {
        const id = Number(url.pathname.slice('/api/attempt/'.length));
        if (!Number.isInteger(id)) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Invalid attempt id' }));
          return;
        }
        const attempt = observations.attempt(id);
        if (!attempt) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Attempt not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(attempt));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    }
  });

  const originalClose = server.close.bind(server);
  server.close = function close(callback?: (err?: Error) => void) {
    for (const cleanup of activeStreams) cleanup();
    activeStreams.clear();
    const result = originalClose(callback);
    server.closeAllConnections();
    return result;
  };

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen());
  });
  return server;
}
